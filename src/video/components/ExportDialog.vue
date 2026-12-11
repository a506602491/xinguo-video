<script setup lang="ts">
/**
 * 导出弹窗：选分辨率/帧率/画质档，挑落盘位置，然后逐帧编码交给 ffmpeg 封装。
 *
 * 导出期间整屏不许再编辑，也不许再播一遍预览——引擎是同一个，两边同时 seek 会互相抢，
 * 编出来的帧就错了。所以这里把 exporting.running 置起来，index.vue 据此禁用工具条与时间线。
 *
 * 码率档位是按 1080p30 给的基准值，换分辨率/帧率时等比缩放：不然 720p 用 14M 只是白占体积，
 * 4K 用 4M 又会糊成一片。缩放结果在界面上如实写出来，不写「预计文件多大」这种保证书。
 */
import { computed, ref, watch } from "vue";
import { save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ffmpegInfo, type FfmpegInfo } from "../../api/videoExport";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import {
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  GIF_FPS,
  GIF_MAX_SIDE,
  PLATFORM_PRESETS,
  type AudioExportFormat,
  type ExportAspectFit,
  type ExportFormat,
  type PlatformPreset,
} from "../presets";
import { usedAssetIds, duration as projectDuration, exportRange, project, ui } from "../project";
import { assets, assetMissing } from "../media/library";
import { engine, exporting, fileSize, timecode } from "../session";
import {
  ExportCancelled,
  exportProject,
  suggestFileName,
  type CancellationToken,
  type ExportProgress,
  type ExportResult,
  type SubtitleMode,
  type VideoEncodeMode,
} from "../export/exporter";
import { enqueueExport } from "../export/exportQueue";
import { coverPathFor, exportCoverToFile, type CoverFormat, type CoverRequest, type CoverResult } from "../export/cover";
import { probeEncoder, type HardwarePref } from "../export/encoder";
import { dirOfPath, ensureExportDir, joinPath, rememberExportDir, resolveExportDir } from "../export/exportDir";
import { subtitleCues } from "../subtitles";
import { isShell } from "../media/localFiles";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", v: boolean): void }>();

const { success: alertSuccess, error: alertError } = useAlert();
const { open: openConfirm } = useConfirm();

/**
 * 导出前把用到的素材扫一遍：断链、预览解不开的素材在成片里会变成黑屏/静音，
 * 先一次性列出来让用户决定，别等导完才发现中间缺了几秒。
 * 纯音频导出只关心有声音的素材，缺一张图片不该拦。
 */
async function confirmBrokenAssets(): Promise<boolean> {
  const used = new Set(usedAssetIds());
  const broken = assets.filter(
    (a) => used.has(a.id) && (assetMissing(a) || !!a.decodeError) && !(isAudio.value && a.kind === "image")
  );
  if (!broken.length) return true;
  const names = broken.slice(0, 6).map((a) => a.name).join("、");
  const more = broken.length > 6 ? ` 等 ${broken.length} 个` : "";
  return openConfirm({
    title: "有素材读不出来",
    message: `这 ${broken.length} 个素材文件找不到或解不开：${names}${more}。导出后对应区间会是黑屏或静音，确定继续吗？`,
    confirmText: "继续导出",
    cancelText: "先处理素材",
  });
}

const info = ref<FfmpegInfo | null>(null);
const outPath = ref("");
/** 这次导出该往哪个目录落；空表示浏览器预览（没有本机文件系统） */
const exportDir = ref("");
const width = ref(project.width);
const height = ref(project.height);
const fps = ref(project.fps);
const presetId = ref("medium");
const customBitrateOn = ref(false);
const customMbps = ref(8);
const format = ref<ExportFormat>("mp4");
const audioFormat = ref<AudioExportFormat>("m4a");
const subtitleMode = ref<SubtitleMode>("burn");
const encodeMode = ref<VideoEncodeMode>("hardware");
const HW_KEY = "xinguo-video-encode-accel";
function readHwPref(): HardwarePref {
  try {
    const v = localStorage.getItem(HW_KEY);
    if (v === "hardware" || v === "software" || v === "auto") return v;
  } catch {
    // 读不到就按自动
  }
  return "auto";
}
const hwPref = ref<HardwarePref>(readHwPref());
function setHwPref(v: HardwarePref) {
  hwPref.value = v;
  try {
    localStorage.setItem(HW_KEY, v);
  } catch {
    // 记不住偏好只是下次回到自动，不影响导出
  }
}
const probe = ref<{ hardware: boolean; software: boolean } | null>(null);
let probeSeq = 0;

/** 平台预设：点一下带出分辨率/帧率/码率/音频码率/画幅适配；手改任一项就退回手动模式 */
const platformId = ref("");
const platform = computed(() => PLATFORM_PRESETS.find((p) => p.id === platformId.value) ?? null);
const aspectFit = ref<ExportAspectFit>("native");
const FIT_OPTIONS: { id: ExportAspectFit; name: string; hint: string }[] = [
  { id: "native", name: "按画布重排", hint: "和以前一样" },
  { id: "contain", name: "等比留边", hint: "整帧都看得到" },
  { id: "cover", name: "裁满", hint: "铺满画面，边缘裁掉" },
  { id: "blur", name: "模糊填充", hint: "留边处用画面模糊垫底" },
];

/** 封面：导完成片后顺带截一张指定帧，存成 JPG/PNG */
const coverOn = ref(false);
const coverTime = ref(0);
const coverFormat = ref<CoverFormat>("jpg");
const coverQuality = ref(92);
const coverMaxSide = ref(0);
const coverResult = ref<CoverResult | null>(null);
const coverError = ref("");
const coverBusy = ref(false);

async function refreshProbe() {
  if (isAudio.value) {
    probe.value = null;
    return;
  }
  const seq = ++probeSeq;
  const res = await probeEncoder(width.value, height.value, outFps.value, bitrate.value);
  if (seq === probeSeq) probe.value = res;
}

// const probeText = computed(() => {
//   if (isAudio.value) return "";
//   if (!encoderSupported()) return "这个 WebView 里没有 WebCodecs，视频和 GIF 都导不了；纯音频导出不受影响。";
//   if (!probe.value) return "正在检测这台机器的编码器…";
//   if (probe.value.hardware) return "检测到硬件编码（NVENC / QSV / AMF 由显卡驱动决定），优先硬件会明显更快。";
//   if (probe.value.software) return "这台机器没有可用的硬件编码器，选「优先硬件」会自动回退到软件编码。";
//   return "当前分辨率下没有可用的 H.264 编码器，建议降到 1080P 再试。";
// });

/** 视频/GIF 在探测结果出来且两档都没有时直接不许开始，别等点了才报错 */
const envBlocked = computed(() => !isAudio.value && !!probe.value && !probe.value.hardware && !probe.value.software);
const useRange = ref(false);
const background = ref(false);
const running = ref(false);
const progress = ref<ExportProgress>({ phase: "准备中", frame: 0, totalFrames: 0, percent: 0, fpsNow: 0, etaSec: -1, ffmpegTime: 0 });
const result = ref<ExportResult | null>(null);
const errorMsg = ref("");
let token: CancellationToken = { cancelled: false };
/** 这次导出里出现过的说明（例如硬件编码失败退回软件），保持到结束 */
let fallbackNote = "";

const RES_CHOICES: { label: string; w: number; h: number }[] = [
  { label: "1080P 1920×1080", w: 1920, h: 1080 },
  { label: "720P 1280×720", w: 1280, h: 720 },
  { label: "4K 3840×2160", w: 3840, h: 2160 },
  { label: "竖屏 1080×1920", w: 1080, h: 1920 },
  { label: "方形 1080×1080", w: 1080, h: 1080 },
];

const resolutionValue = computed(() => `${width.value}x${height.value}`);

const formatOpt = computed(() => EXPORT_FORMATS.find((f) => f.id === format.value) ?? EXPORT_FORMATS[0]);
const isAudio = computed(() => format.value === "audio");
const isGif = computed(() => format.value === "gif");

/** 只导入点–出点之间那一段；没设范围时就是整条 */
const activeRange = computed(() =>
  useRange.value ? { start: exportRange.value.start, end: exportRange.value.end } : undefined
);
const outputSeconds = computed(() => activeRange.value ? activeRange.value.end - activeRange.value.start : projectDuration.value);
const outFps = computed(() => (isGif.value ? GIF_FPS : fps.value));
const subtitleCount = computed(() => subtitleCues(project, activeRange.value).length);

/** GIF 会先缩到长边 720，弹窗里显示的就是成片尺寸，别让人以为导出了 4K 动图 */
const gifSize = computed(() => {
  const scale = Math.min(1, GIF_MAX_SIDE / Math.max(1, width.value, height.value));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { w: even(width.value), h: even(height.value) };
});

function onResolution(value: string) {
  platformId.value = "";
  if (value === "project") {
    width.value = project.width;
    height.value = project.height;
    return;
  }
  const [w, h] = value.split("x").map((n) => Number(n) || 0);
  if (w && h) {
    width.value = w;
    height.value = h;
  }
}

/** 手改帧率就不算「用某个平台的预设」了，码率回到画质档 */
function onFps(value: number) {
  fps.value = Math.max(1, Number(value) || 30);
  platformId.value = "";
}

function pickQuality(id: string) {
  platformId.value = "";
  presetId.value = id;
  customBitrateOn.value = false;
}

function applyPlatform(p: PlatformPreset) {
  platformId.value = p.id;
  width.value = p.width;
  height.value = p.height;
  fps.value = p.fps;
  aspectFit.value = p.fit;
  customBitrateOn.value = false;
}

function pickFormat(id: ExportFormat) {
  if (running.value || format.value === id) return;
  format.value = id;
  // GIF 里放不了字幕轨，别让上一次选的软字幕留到这次导出时再报错
  if (id === "gif" && subtitleMode.value === "soft") subtitleMode.value = "burn";
  // GIF/纯音频没有画面编码这回事，别把上一次选的两遍/HEVC 带进队列
  if (id === "gif" || id === "audio") encodeMode.value = "hardware";
  // 后缀变了，文件名跟着换，免得把 mp4 写成 .gif
  regenerateOutPath();
}

function outExt() {
  return isAudio.value ? audioFormat.value : formatOpt.value.ext;
}

/** 目录已知就顺手把文件名填好，用户打开弹窗直接能开始导出 */
function regenerateOutPath() {
  outPath.value = exportDir.value ? joinPath(exportDir.value, suggestFileName(outExt())) : "";
}

/** 默认目录：上次换过的优先，否则是「视频」目录下的 Xinguo剪辑/（没有就建） */
async function prepareDefaultPath() {
  if (!isShell()) return;
  const dir = await resolveExportDir().catch(() => "");
  if (!props.open || !dir) return;
  exportDir.value = dir;
  regenerateOutPath();
}

/** 用户可能把记住的目录删了，导出前再确认一次 */
async function ensureDirForExport(): Promise<boolean> {
  const dir = exportDir.value || dirOfPath(outPath.value);
  if (!dir || !isShell()) return true;
  try {
    await ensureExportDir(dir);
    return true;
  } catch (e) {
    alertError(e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** 码率按分辨率与帧率等比缩放，基准是 1080p30；勾了自定义就按用户填的 Mbps */
const bitrate = computed(() => {
  if (customBitrateOn.value) {
    const mbps = Number.isFinite(customMbps.value) ? customMbps.value : 8;
    return Math.max(500_000, Math.min(100_000_000, Math.round(Math.max(0.5, mbps) * 1_000_000)));
  }
  // 平台预设自带目标码率：它已经按自己的画幅定好了，不再二次缩放
  if (platform.value) return platform.value.bitrate;
  const base = EXPORT_PRESETS.find((p) => p.id === presetId.value)?.bitrate ?? 8_000_000;
  const scale = (width.value * height.value) / (1920 * 1080);
  const fpsScale = Math.max(0.6, Math.min(2, fps.value / 30));
  // 编码器要求偶数尺寸，码率取整到 100k 便于阅读
  return Math.max(800_000, Math.round((base * scale * fpsScale) / 100_000) * 100_000);
});

const audioBitrate = computed(() => platform.value?.audioBitrate ?? 192_000);

const encodeLabel = computed(() =>
  encodeMode.value === "hardware" ? "硬件 H.264" : encodeMode.value === "x264-2pass" ? "两遍 H.264" : "HEVC 10-bit"
);

const estMB = computed(() => {
  const sec = outputSeconds.value;
  if (isGif.value) return 0;
  const kbps = isAudio.value ? audioBitrate.value : bitrate.value + audioBitrate.value;
  return (kbps / 8) * sec / 1024 / 1024;
});

const totalFrames = computed(() => (isAudio.value ? 0 : Math.max(1, Math.ceil(outputSeconds.value * outFps.value))));

const coverPreviewPath = computed(() => (outPath.value ? coverPathFor(outPath.value, coverFormat.value) : ""));

function coverRequest(): CoverRequest {
  return {
    time: Math.max(0, Math.min(projectDuration.value, Number(coverTime.value) || 0)),
    format: coverFormat.value,
    quality: Math.max(0.3, Math.min(1, coverQuality.value / 100)),
    maxSide: coverMaxSide.value,
    aspectFit: aspectFit.value,
  };
}

/** 只存封面：不动成片，直接截当前指定帧写到成片同目录 */
async function onExportCoverOnly() {
  if (!outPath.value) {
    alertError("请先选择导出位置，封面会存到成片同目录");
    return;
  }
  if (!(await ensureDirForExport())) return;
  coverBusy.value = true;
  coverResult.value = null;
  coverError.value = "";
  try {
    coverResult.value = await exportCoverToFile({ outPath: outPath.value, engine, cover: coverRequest() });
    alertSuccess(`封面已保存到 ${coverResult.value.outPath}`);
  } catch (e) {
    coverError.value = e instanceof Error ? e.message : String(e);
    alertError(`封面没存下来：${coverError.value}`);
  } finally {
    coverBusy.value = false;
  }
}

watch([width, height, fps, format, customBitrateOn, customMbps, presetId], () => {
  if (props.open) void refreshProbe();
});

// 纯音频换 M4A/MP3 时后缀也得跟着换
watch(audioFormat, () => {
  if (props.open && isAudio.value) regenerateOutPath();
});

const canStart = computed(
  () =>
    !!outPath.value &&
    !running.value &&
    projectDuration.value > 0 &&
    !envBlocked.value
);

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    result.value = null;
    errorMsg.value = "";
    width.value = project.width;
    height.value = project.height;
    fps.value = project.fps;
    subtitleMode.value = "burn";
    encodeMode.value = "hardware";
    customBitrateOn.value = false;
    platformId.value = "";
    aspectFit.value = "native";
    coverOn.value = false;
    coverResult.value = null;
    coverError.value = "";
    coverBusy.value = false;
    coverTime.value = Math.min(
      Math.max(0, ui.playhead),
      Math.max(0, projectDuration.value - 1 / Math.max(1, project.fps))
    );
    useRange.value = exportRange.value.active;
    void prepareDefaultPath();
    void refreshProbe();
    if (!info.value) {
      info.value = await ffmpegInfo().catch(() => ({ available: false, path: "", version: "", hint: "取不到 ffmpeg 信息" }));
    }
  }
);

function close() {
  if (running.value) {
    token.cancelled = true;
    return;
  }
  emit("update:open", false);
}

async function onPickPath() {
  if (!isShell()) {
    alertError("浏览器不支持");
    return;
  }
  const ext = outExt();
  const picked = await save({
    title: "导出到",
    defaultPath: outPath.value || suggestFileName(ext),
    filters: [{ name: formatOpt.value.name, extensions: [ext] }],
  });
  if (!picked) return;
  outPath.value = picked;
  const dir = dirOfPath(picked);
  if (dir) {
    exportDir.value = dir;
    rememberExportDir(dir);
  }
}

/** 导出：按当前参数交给 ffmpeg / 编码器 */
async function onStart() {
  if (!canStart.value) return;
  if (!(await ensureDirForExport())) return;
  if (!(await confirmBrokenAssets())) return;
  const cover = !isAudio.value && coverOn.value ? coverRequest() : undefined;
  if (background.value) {
    const job = enqueueExport({
      outPath: outPath.value,
      width: width.value,
      height: height.value,
      fps: fps.value,
      bitrate: bitrate.value,
      format: format.value,
      audioFormat: audioFormat.value,
      subtitleMode: subtitleMode.value,
      encodeMode: encodeMode.value,
      hardware: hwPref.value,
      aspectFit: aspectFit.value,
      audioBitrate: audioBitrate.value,
      range: activeRange.value,
      cover,
    });
    alertSuccess(
      `已加入后台队列「${job.name}」，可以接着剪；进度在顶栏的队列按钮里看${cover ? "，导完会同时保存封面" : ""}`
    );
    emit("update:open", false);
    return;
  }
  running.value = true;
  exporting.running = true;
  exporting.percent = 0;
  exporting.phase = "准备中";
  exporting.note = "";
  fallbackNote = "";
  result.value = null;
  coverResult.value = null;
  coverError.value = "";
  errorMsg.value = "";
  token = { cancelled: false };
  engine.pause();
  try {
    const res = await exportProject({
      outPath: outPath.value,
      width: width.value,
      height: height.value,
      fps: fps.value,
      bitrate: bitrate.value,
      format: format.value,
      audioFormat: audioFormat.value,
      subtitleMode: subtitleMode.value,
      encodeMode: encodeMode.value,
      hardware: hwPref.value,
      aspectFit: aspectFit.value,
      audioBitrate: audioBitrate.value,
      range: activeRange.value,
      engine,
      token,
      onProgress: (p) => {
        progress.value = p;
        exporting.percent = p.percent;
        exporting.phase = p.phase;
        // 回退提示留到这次导出结束，别被下一帧的剩余时间覆盖掉
        if (p.note) fallbackNote = p.note;
        exporting.note = fallbackNote || (p.etaSec >= 0 ? `约还剩 ${Math.ceil(p.etaSec)} 秒` : "");
      },
    });
    result.value = res;
    // 成片已经落地，封面失败只记一条说明，不把这次导出判成失败
    if (cover) {
      try {
        coverResult.value = await exportCoverToFile({ outPath: res.outPath, engine, cover });
      } catch (e) {
        coverError.value = e instanceof Error ? e.message : String(e);
      }
    }
    exporting.phase = "完成";
    exporting.percent = 1;
  } catch (e) {
    if (e instanceof ExportCancelled) {
      errorMsg.value = "已取消，半成品文件已删掉";
    } else {
      errorMsg.value = e instanceof Error ? e.message : String(e);
    }
  } finally {
    running.value = false;
    exporting.running = false;
    exporting.note = "";
  }
}

async function onReveal() {
  if (!result.value) return;
  try {
    await revealItemInDir(result.value.outPath);
  } catch {
    alertError("打不开所在文件夹，路径是：" + result.value.outPath);
  }
}
</script>

<template>
  <v-dialog :model-value="open" max-width="560" persistent @update:model-value="close">
    <v-card class="export-card" rounded="lg">
      <v-card-title class="ex-title">
        <v-icon icon="mdi-file-video-outline" size="18"></v-icon>
        导出视频
        <button type="button" class="ex-close" @click="close">
          <v-icon icon="mdi-close" size="18"></v-icon>
        </button>
      </v-card-title>

      <v-card-text class="ex-body">
        <div v-if="info && !info.available" class="ex-warn">
          <v-icon icon="mdi-alert-circle-outline" size="15"></v-icon>
          <span>{{ info.hint || "没找到 ffmpeg，导出不了" }}</span>
        </div>

        <template v-if="!result">
          <div class="ex-field">
            <label>导出成</label>
            <div class="ex-formats">
              <button
                v-for="f in EXPORT_FORMATS"
                :key="f.id"
                type="button"
                class="ex-format"
                :class="{ on: format === f.id }"
                :disabled="running"
                @click="pickFormat(f.id)"
              >
                <b>{{ f.name }}</b>
                <span>{{ f.hint }}</span>
              </button>
            </div>
          </div>

          <div v-if="isAudio" class="ex-field">
            <label>音频格式</label>
            <div class="ex-chips">
              <button type="button" class="ex-chip" :class="{ on: audioFormat === 'm4a' }" :disabled="running" @click="audioFormat = 'm4a'">
                M4A · AAC 192k
              </button>
              <button type="button" class="ex-chip" :class="{ on: audioFormat === 'mp3' }" :disabled="running" @click="audioFormat = 'mp3'">
                MP3 · 192k
              </button>
            </div>
          </div>

          <template v-else>
            <div class="ex-field">
              <label>平台预设</label>
              <div class="ex-chips">
                <button
                  v-for="p in PLATFORM_PRESETS"
                  :key="p.id"
                  type="button"
                  class="ex-chip"
                  :class="{ on: platformId === p.id }"
                  :disabled="running"
                  @click="applyPlatform(p)"
                >
                  {{ p.name }} <i>{{ p.hint }}</i>
                </button>
              </div>
            </div>

            <div class="ex-field">
              <label>分辨率</label>
              <div class="ex-row">
                <select class="ex-select" :value="resolutionValue" :disabled="running" @change="onResolution(($event.target as HTMLSelectElement).value)">
                  <option value="project">跟工程一致 {{ project.width }}×{{ project.height }}</option>
                  <option v-for="r in RES_CHOICES" :key="r.label" :value="`${r.w}x${r.h}`">{{ r.label }}</option>
                </select>
                <select
                  v-if="!isGif"
                  class="ex-select small"
                  :value="fps"
                  :disabled="running"
                  @change="onFps(Number(($event.target as HTMLSelectElement).value))"
                >
                  <option v-for="f in [24, 25, 30, 50, 60]" :key="f" :value="f">{{ f }} fps</option>
                </select>
              </div>
              <p v-if="isGif" class="ex-hint">GIF 固定按 {{ GIF_FPS }}fps 取帧、长边缩到 {{ GIF_MAX_SIDE }}，成片 {{ gifSize.w }}×{{ gifSize.h }}</p>
            </div>

            <div class="ex-field">
              <label>画幅适配</label>
              <div class="ex-chips">
                <button
                  v-for="f in FIT_OPTIONS"
                  :key="f.id"
                  type="button"
                  class="ex-chip"
                  :class="{ on: aspectFit === f.id }"
                  :disabled="running"
                  @click="aspectFit = f.id"
                >
                  {{ f.name }} <i>{{ f.hint }}</i>
                </button>
              </div>
            </div>
          </template>

          <div v-if="!isAudio && !isGif" class="ex-field">
            <label>画质</label>
            <div class="ex-presets">
              <button
                v-for="p in EXPORT_PRESETS"
                :key="p.id"
                type="button"
                class="ex-preset"
                :class="{ on: !customBitrateOn && !platform && presetId === p.id }"
                :disabled="running"
                @click="pickQuality(p.id)"
              >
                <b>{{ p.name }}</b>
                <span>{{ p.hint }}</span>
              </button>
            </div>
            <div class="ex-row ex-bitrate-row">
              <button
                type="button"
                class="ex-chip"
                :class="{ on: customBitrateOn }"
                :disabled="running"
                @click="customBitrateOn = !customBitrateOn"
              >
                自定义码率 <i>{{ customBitrateOn ? "按 Mbps 给编码器" : "覆盖上面这档" }}</i>
              </button>
              <template v-if="customBitrateOn">
                <input
                  class="ex-input"
                  type="number"
                  min="0.5"
                  max="100"
                  step="0.5"
                  :value="customMbps"
                  :disabled="running"
                  @input="customMbps = Number(($event.target as HTMLInputElement).value)"
                />
                <span class="ex-unit">Mbps</span>
              </template>
            </div>
          </div>

          <div v-if="!isAudio && !isGif" class="ex-field">
            <label>编码方式</label>
            <div class="ex-chips">
              <button
                type="button"
                class="ex-chip"
                :class="{ on: encodeMode === 'hardware' }"
                :disabled="running"
                @click="encodeMode = 'hardware'"
              >
                硬件 H.264 <i>最快，兼容最好</i>
              </button>
              <button
                type="button"
                class="ex-chip"
                :class="{ on: encodeMode === 'x264-2pass' }"
                :disabled="running"
                @click="encodeMode = 'x264-2pass'"
              >
                两遍 H.264 <i>同码率画质更稳</i>
              </button>
              <button
                type="button"
                class="ex-chip"
                :class="{ on: encodeMode === 'hevc10' }"
                :disabled="running"
                @click="encodeMode = 'hevc10'"
              >
                HEVC 10-bit <i>体积更小，老设备可能打不开</i>
              </button>
            </div>
            <!-- <p v-if="encodeMode === 'hardware'" class="ex-hint">画面由本机硬件编码，编完直接封装，这是最快的一档。</p>
            <p v-else-if="encodeMode === 'x264-2pass'" class="ex-hint">
              先按高码率编一份中间片，再用 libx264 分两遍压到目标码率：第一遍只统计画面复杂度，第二遍才真正编。体积和硬件档差不多，暗部与快速运动更干净，但整片要多过两遍软件编码，慢很多。
            </p>
            <p v-else class="ex-hint">
              用 libx265 把成片重编成 10-bit HEVC：渐变更少色带、同画质体积更小。画布本身是 8-bit SDR，这里只加深色深，不写 HDR 元数据，所以不是 HDR 成片；部分老播放器和设备不支持 HEVC。
            </p> -->

            <div class="ex-accel">
              <span class="ex-accel-label">加速</span>
              <div class="ex-chips">
                <button
                  type="button"
                  class="ex-chip"
                  :class="{ on: hwPref === 'auto' }"
                  :disabled="running"
                  @click="setHwPref('auto')"
                >
                  自动
                </button>
                <button
                  type="button"
                  class="ex-chip"
                  :class="{ on: hwPref === 'hardware' }"
                  :disabled="running"
                  @click="setHwPref('hardware')"
                >
                  优先硬件 <i>NVENC / QSV / AMF</i>
                </button>
                <button
                  type="button"
                  class="ex-chip"
                  :class="{ on: hwPref === 'software' }"
                  :disabled="running"
                  @click="setHwPref('software')"
                >
                  只用软件 <i>驱动不兼容时用</i>
                </button>
              </div>
            </div>
            <!-- <p class="ex-hint ex-probe" :class="{ warn: probe && !probe.hardware && hwPref === 'hardware' }">{{ probeText }}</p>
            <p v-if="hwPref === 'hardware'" class="ex-hint">
              硬件编码失败（驱动拒绝或编到一半崩掉）会自动改用软件整片重来一次，进度会从 0 重新算。
            </p> -->
          </div>

          <div v-if="!isAudio" class="ex-field">
            <label>字幕{{ subtitleCount ? ` · ${subtitleCount} 条` : "" }}</label>
            <div class="ex-chips">
              <button
                type="button"
                class="ex-chip"
                :class="{ on: subtitleMode === 'burn' }"
                :disabled="running"
                @click="subtitleMode = 'burn'"
              >
                烧进画面 <i>谁打开都能看到</i>
              </button>
              <button
                type="button"
                class="ex-chip"
                :class="{ on: subtitleMode === 'soft' }"
                :disabled="running || !subtitleCount || isGif"
                @click="subtitleMode = 'soft'"
              >
                软字幕 <i>可开关的字幕轨</i>
              </button>
              <button
                type="button"
                class="ex-chip"
                :class="{ on: subtitleMode === 'none' }"
                :disabled="running"
                @click="subtitleMode = 'none'"
              >
                不导出
              </button>
            </div>
            <!-- <p v-if="!subtitleCount" class="ex-hint">时间线上还没有字幕；去「字幕」面板加几条或导入 SRT 后再来选软字幕。</p>
            <p v-else-if="isGif && subtitleMode === 'soft'" class="ex-hint">GIF 没有字幕轨：切回 GIF 时已改回烧进画面。</p>
            <p v-else-if="isGif" class="ex-hint">GIF 没有字幕轨，只能把字幕烧进画面，或者不导出。</p>
            <p v-else-if="subtitleMode === 'soft'" class="ex-hint">
              文字轨不画进画面，封成 MP4/MOV 字幕轨；播放器里能开能关，剪辑软件里也能直接改。
            </p>
            <p v-else-if="subtitleMode === 'burn'" class="ex-hint">字幕直接画进每一帧，谁打开都能看到，但成片里关不掉。</p>
            <p v-else class="ex-hint">时间线上的文字片段不会出现在成片里，工程本身不受影响。</p> -->
          </div>

          <div class="ex-field">
            <label>导出范围</label>
            <div class="ex-row">
              <button
                type="button"
                class="ex-chip"
                :class="{ on: useRange && exportRange.active }"
                :disabled="running || !exportRange.active"
                @click="useRange = !useRange"
              >
                {{ useRange && exportRange.active ? "只导入点–出点" : "整条时间线" }}
              </button>
              <span v-if="useRange && exportRange.active" class="ex-range">
                {{ timecode(exportRange.start) }} – {{ timecode(exportRange.end) }}
              </span>
            </div>
            <!-- <p v-if="!exportRange.active" class="ex-hint">在时间线上按 I 设入点、O 设出点，就能只导中间那一段</p> -->
          </div>

          <div v-if="!isAudio" class="ex-field">
            <label>封面图</label>
            <div class="ex-chips">
              <button type="button" class="ex-chip" :class="{ on: !coverOn }" :disabled="running" @click="coverOn = false">
                不导出封面
              </button>
              <button type="button" class="ex-chip" :class="{ on: coverOn }" :disabled="running" @click="coverOn = true">
                导出完成后附一张封面 <i>JPG / PNG</i>
              </button>
            </div>
            <template v-if="coverOn">
              <div class="ex-row ex-cover-row">
                <input
                  class="ex-input"
                  type="number"
                  min="0"
                  step="0.1"
                  :disabled="running"
                  :value="coverTime"
                  @input="coverTime = Number(($event.target as HTMLInputElement).value)"
                />
                <span class="ex-unit">秒 · {{ timecode(coverTime) }}</span>
                <button type="button" class="ex-chip" :disabled="running" @click="coverTime = ui.playhead">用播放头</button>
              </div>
              <div class="ex-row ex-cover-row">
                <div class="ex-chips">
                  <button
                    type="button"
                    class="ex-chip"
                    :class="{ on: coverFormat === 'jpg' }"
                    :disabled="running"
                    @click="coverFormat = 'jpg'"
                  >
                    JPG
                  </button>
                  <button
                    type="button"
                    class="ex-chip"
                    :class="{ on: coverFormat === 'png' }"
                    :disabled="running"
                    @click="coverFormat = 'png'"
                  >
                    PNG
                  </button>
                </div>
                <select
                  class="ex-select"
                  :disabled="running"
                  :value="coverMaxSide"
                  @change="coverMaxSide = Number(($event.target as HTMLSelectElement).value)"
                >
                  <option :value="0">跟工程一致 {{ project.width }}×{{ project.height }}</option>
                  <option :value="1920">长边 1920</option>
                  <option :value="1080">长边 1080</option>
                  <option :value="720">长边 720</option>
                </select>
                <template v-if="coverFormat === 'jpg'">
                  <input
                    class="ex-quality"
                    type="range"
                    min="50"
                    max="100"
                    step="1"
                    :disabled="running"
                    :value="coverQuality"
                    @input="coverQuality = Number(($event.target as HTMLInputElement).value)"
                  />
                  <span class="ex-unit">质量 {{ coverQuality }}</span>
                </template>
              </div>
              <p class="ex-hint">封面存到 {{ coverPreviewPath || "成片同目录" }}</p>
              <div class="ex-row ex-cover-row">
                <button type="button" class="ex-chip" :disabled="running || coverBusy" @click="onExportCoverOnly">
                  {{ coverBusy ? "正在存封面…" : "只存这张封面" }}
                </button>
                <span v-if="coverResult" class="ex-range" :title="coverResult.outPath">
                  已保存 · {{ coverResult.width }}×{{ coverResult.height }} · {{ fileSize(coverResult.size) }}
                </span>
                <span v-else-if="coverError && !result" class="ex-error">{{ coverError }}</span>
              </div>
            </template>
          </div>

          <div class="ex-field">
            <label>导出方式</label>
            <div class="ex-chips">
              <button
                type="button"
                class="ex-chip"
                :class="{ on: !background }"
                :disabled="running"
                @click="background = false"
              >
                前台导出 <i>导出时不能编辑</i>
              </button>
              <button type="button" class="ex-chip" :class="{ on: background }" :disabled="running" @click="background = true">
                后台队列 <i>导完接着剪</i>
              </button>
            </div>
            <!-- <p v-if="background" class="ex-hint">
              用排队这一刻的工程快照去导，排队期间继续改工程不会影响这一份；任务一条条跑，进度在顶栏的队列里看。
            </p> -->
          </div>

          <div class="ex-field">
            <label>存储路径</label>
            <div class="ex-row">
              <span class="ex-path" :title="outPath">{{ outPath || "请选择导出路径" }}</span>
              <v-btn size="small" variant="tonal" color="#4a67b4" rounded="pill" :disabled="running" @click="onPickPath">
                {{ outPath ? "换一个" : "选择位置" }}
              </v-btn>
            </div>
            <!-- <p class="ex-hint">默认存到「视频」目录下的 Xinguo剪辑（没有会自动建）。换过位置后会记住这个目录，下次导出还从这里开始。</p> -->
          </div>

          <!-- <p v-if="envBlocked" class="ex-error">
            这台环境编不了视频：WebView 没有 WebCodecs，或当前分辨率被编码器拒绝。降到 1080P 再试，或把格式换成纯音频。
          </p>
          <p v-if="!isAudio && hdrCount" class="ex-hint">
            工程里有 {{ hdrCount }} 个 HDR 素材：画布预览与成片都按 SDR（8-bit）输出，颜色以预览为准，原片不会被改动。
          </p> -->
          <div class="ex-summary">
            <template>
              <span>时长 {{ timecode(outputSeconds) }}</span>
              <template v-if="isAudio">
                <span>{{ audioFormat === "mp3" ? "MP3" : "AAC" }} {{ (audioBitrate / 1000).toFixed(0) }} kbps</span>
                <span>大概 {{ estMB.toFixed(0) }} MB</span>
              </template>
              <template v-else-if="isGif">
                <span>{{ gifSize.w }}×{{ gifSize.h }} @ {{ GIF_FPS }}fps</span>
                <span>无声循环</span>
                <span>{{ totalFrames }} 帧</span>
              </template>
              <template v-else>
                <span>{{ width }}×{{ height }} @ {{ fps }}fps</span>
                <span>码率 {{ (bitrate / 1_000_000).toFixed(1) }} Mbps</span>
                <span v-if="platform">音轨 {{ (audioBitrate / 1000).toFixed(0) }} kbps</span>
                <span>{{ encodeLabel }}</span>
                <span>{{ totalFrames }} 帧</span>
                <span>大概 {{ estMB.toFixed(0) }} MB</span>
              </template>
            </template>
          </div>
          <!-- <p class="ex-note">
            <template v-if="isAudio">音轨由 ffmpeg 直接从源文件混，不经过浏览器，也不会碰源文件本身。</template>
            <template v-else-if="encodeMode === 'x264-2pass'">
              声音在中间片里已经混好，两遍转码只碰画面，不会再压一遍音轨。<span v-if="isGif">GIF 没有声音，导出完会丢掉音轨。</span>
            </template>
            <template v-else-if="encodeMode === 'hevc10'">
              音轨由 ffmpeg 从源文件直接混，和重编后的画面一起封进 HEVC。<span v-if="isGif">GIF 没有声音，导出完会丢掉音轨。</span>
            </template>
            <template v-else>视频由本机硬件编码成 H.264，音轨由 ffmpeg 从源文件直接混，不经过浏览器，所以不会有二次转码的损失。<span v-if="isGif">GIF 没有声音，导出完会丢掉音轨。</span></template>
            导出是逐帧精确取画，速度和片子长度差不多量级，不是实时。
          </p> -->

          <div v-if="running" class="ex-progress">
            <div class="ex-bar">
              <i :style="{ width: `${Math.round(progress.percent * 100)}%` }"></i>
            </div>
            <div class="ex-progress-text">
              <span>{{ progress.phase }} {{ Math.round(progress.percent * 100) }}%</span>
              <span v-if="progress.totalFrames > 0">{{ progress.frame }}/{{ progress.totalFrames }} 帧</span>
              <span v-if="progress.fpsNow > 0">{{ progress.fpsNow.toFixed(1) }} fps</span>
              <span v-if="progress.etaSec >= 0">还剩约 {{ Math.ceil(progress.etaSec) }} 秒</span>
            </div>
          </div>
          <p v-if="errorMsg" class="ex-error">{{ errorMsg }}</p>
        </template>

        <template v-else>
          <div class="ex-done">
            <v-icon icon="mdi-check-circle-outline" size="34" color="#4ade80"></v-icon>
            <h4>导出完成</h4>
            <p class="ex-path done" :title="result.outPath">{{ result.outPath }}</p>
            <div class="ex-summary">
              <span v-if="!isAudio">{{ result.frames }} 帧</span>
              <span>耗时 {{ result.seconds.toFixed(1) }} 秒</span>
              <span>{{ fileSize(result.size) }}</span>
            </div>
            <div v-if="coverResult" class="ex-cover-done">
              <span class="ex-cover-label">封面</span>
              <span class="ex-path done" :title="coverResult.outPath">{{ coverResult.outPath }}</span>
              <span class="ex-range">{{ coverResult.width }}×{{ coverResult.height }} · {{ fileSize(coverResult.size) }}</span>
            </div>
            <p v-else-if="coverError" class="ex-error">封面没存下来：{{ coverError }}</p>
          </div>
        </template>
      </v-card-text>

      <v-card-actions class="ex-actions">
        <template v-if="result">
          <v-btn size="small" variant="tonal" color="#4a67b4" rounded="pill" @click="onReveal">打开所在文件夹</v-btn>
          <v-spacer></v-spacer>
          <v-btn size="small" variant="flat" color="#4a67b4" rounded="pill" @click="emit('update:open', false)">完成</v-btn>
        </template>
        <template v-else>
          <v-btn size="small" variant="text" rounded="pill" @click="close">
            {{ running ? "取消导出" : "关闭" }}
          </v-btn>
          <v-spacer></v-spacer>
          <v-btn size="small" variant="flat" color="#4a67b4" rounded="pill" :loading="running" :disabled="!canStart || (info ? !info.available : false)" @click="onStart">
            {{ running ? "导出中" : background ? "加入后台队列" : "开始导出" }}
          </v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.export-card {
  background: #1b1b22;
  color: #d6d6e0;
}
.ex-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px !important;
  font-size: 14px !important;
  border-bottom: 1px solid #26262f;
}
.ex-close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #8b8ba2;
  cursor: pointer;
}
.ex-close:hover {
  background: #2b2b37;
  color: #fff;
}
.ex-body {
  padding: 12px 14px !important;
}
.ex-warn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  margin-bottom: 10px;
  border-radius: 7px;
  background: rgba(125, 51, 72, 0.32);
  color: #ffc9d6;
  font-size: 12px;
}
.ex-field {
  margin-bottom: 12px;
}
.ex-field > label {
  display: block;
  font-size: 11px;
  color: #9a9ab0;
  margin-bottom: 5px;
}
.ex-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ex-select {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #1d1d26;
  color: #e2e2f0;
  font-size: 12px;
}
/* 同上：不写 option 配色，Windows 弹出的下拉列表会是白底浅字 */
.ex-select option {
  background: #1d1d26;
  color: #e2e2f0;
}
.ex-select.small {
  flex: 0 0 92px;
}
.ex-bitrate-row {
  margin-top: 6px;
}
.ex-input {
  width: 84px;
  padding: 5px 8px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #1d1d26;
  color: #e2e2f0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.ex-input:disabled {
  opacity: 0.5;
}
.ex-unit {
  font-size: 11px;
  color: #9a9ab0;
}
.ex-presets {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}
.ex-formats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
}
.ex-preset,
.ex-format {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px;
  border: 1px solid #2e2e39;
  border-radius: 8px;
  background: #1d1d26;
  color: #cfcede;
  cursor: pointer;
  text-align: left;
}
.ex-preset:disabled,
.ex-format:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ex-preset b,
.ex-format b {
  font-size: 12px;
  font-weight: 600;
}
.ex-preset span,
.ex-format span {
  font-size: 10px;
  line-height: 1.5;
  color: #8b8ba2;
}
.ex-preset.on,
.ex-format.on {
  border-color: #ffd166;
  background: #2e2a1c;
}
.ex-preset.on b,
.ex-format.on b {
  color: #ffe6a8;
}
.ex-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ex-chip {
  padding: 5px 10px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #1d1d26;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
}
.ex-chip i {
  font-style: normal;
  color: #7d7d94;
  margin-left: 2px;
}
.ex-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ex-chip.on {
  border-color: #ffd166;
  background: #2e2a1c;
  color: #ffe6a8;
}
.ex-chip.on i {
  color: #c9b978;
}
.ex-hint {
  margin-top: 5px;
  font-size: 10px;
  line-height: 1.6;
  color: #7d7d94;
}
.ex-accel {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px dashed #2c2c38;
}
.ex-accel-label {
  font-size: 10px;
  color: #8b8ba2;
  white-space: nowrap;
}
.ex-probe.warn {
  color: #d8b46a;
}
.ex-range {
  font-size: 11px;
  color: #9a9ab0;
  font-variant-numeric: tabular-nums;
}
.ex-path {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: #b8b8cc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-variant-numeric: tabular-nums;
}
.ex-path.done {
  flex: none;
  text-align: center;
  white-space: normal;
  word-break: break-all;
}
.ex-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 8px 0;
  border-top: 1px solid #26262f;
  font-size: 11px;
  color: #9a9ab0;
  font-variant-numeric: tabular-nums;
}
.ex-note {
  font-size: 10px;
  line-height: 1.7;
  color: #7d7d94;
}
.ex-progress {
  margin-top: 10px;
}
.ex-bar {
  height: 7px;
  border-radius: 999px;
  background: #26262f;
  overflow: hidden;
}
.ex-bar i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #4a67b4, #7aa2ff);
  transition: width 0.2s linear;
}
.ex-progress-text {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-top: 6px;
  font-size: 11px;
  color: #9a9ab0;
  font-variant-numeric: tabular-nums;
}
.ex-error {
  margin-top: 8px;
  font-size: 11px;
  line-height: 1.7;
  color: #ff9db1;
  word-break: break-all;
}
.ex-done {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 10px 0 4px;
  text-align: center;
}
.ex-done h4 {
  font-size: 15px;
  color: #e2e2f0;
}
.ex-actions {
  padding: 8px 14px 12px !important;
  border-top: 1px solid #26262f;
}

/* 封面：帧位置、格式与质量 */
.ex-cover-row {
  margin-top: 7px;
  flex-wrap: wrap;
}
.ex-cover-row .ex-select {
  flex: 0 0 auto;
  max-width: 210px;
}
.ex-quality {
  width: 96px;
  accent-color: #4a67b4;
}
.ex-cover-done {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px dashed #2c2c38;
  font-size: 11px;
  color: #9a9ab0;
  flex-wrap: wrap;
}
.ex-cover-label {
  padding: 1px 7px;
  border-radius: 999px;
  background: #2e2a1c;
  color: #ffe6a8;
  font-size: 10px;
}
.ex-cover-done .ex-path.done {
  text-align: left;
  max-width: 100%;
}
</style>
