<script setup lang="ts">
/**
 * 字幕面板：导入 .srt/.vtt，或把文字轨上的片段按时间顺序列出来，一条一条改。
 *
 * 字幕就是文字片段，没有另造一种对象——这样它照样能有动画、关键帧、淡入淡出，
 * 时间线上也看得见摸得着。这一屏只是换个「按句子改词」的视角：
 * 在时间线上一段一段点着改词太慢，成片的字幕是一长串，列表更好用。
 *
 * 语音识别走本机 whisper.cpp：素材不出本机，程序与模型由用户自己选。
 */
import { computed, ref, watch } from "vue";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import { addTextBatch, addTextClip, findClip, mutate, project, removeClip, sourceOffset, uid, ui } from "../project";
import { SUBTITLE_BASE, SUBTITLE_STYLES, TEXT_IN_ANIMS, TEXT_OUT_ANIMS, type SubtitleStylePreset } from "../presets";
import { engine, timecode } from "../session";
import { isShell, pickSubtitleFile } from "../media/localFiles";
import { assetById } from "../media/library";
import {
  loadAsrConfig,
  pickAsrSource,
  pickWhisperExe,
  pickWhisperModel,
  saveAsrConfig,
  transcribeWithWhisper,
} from "../media/asr";
import {
  buildSrt,
  parseSubtitleText,
  planSubtitleSplit,
  subtitleCues,
  type ParsedCue,
  type SplitPlanItem,
} from "../subtitles";
import type { Clip, TextAnimation } from "../types";

const { success: alertSuccess, error: alertError, warning: alertWarning } = useAlert();
const { open: openConfirm } = useConfirm();

interface Row {
  clip: Clip;
  index: number;
}

/** 双语模式：每条字幕多一行译文；切走再回来保持上次的选择 */
const BILINGUAL_KEY = "xinguo-video-bilingual";
const bilingual = ref(localStorage.getItem(BILINGUAL_KEY) === "1");
watch(bilingual, (on) => {
  try {
    localStorage.setItem(BILINGUAL_KEY, on ? "1" : "0");
  } catch {
    // 存不下只影响下次默认状态
  }
});

/** 文字轨上的所有片段，按开始时间排；标注形状没有台词，不列进字幕 */
const rows = computed<Row[]>(() => {
  const out: Row[] = [];
  project.tracks
    .filter((t) => t.kind === "text")
    .forEach((t) => t.clips.forEach((c) => { if (c.text) out.push({ clip: c, index: 0 }); }));
  out.sort((a, b) => a.clip.start - b.clip.start);
  return out.map((r, i) => ({ ...r, index: i + 1 }));
});

/** 播放头落在哪一条字幕上，列表里高亮出来 */
const activeId = computed(() => {
  const t = ui.playhead;
  const hit = rows.value.find((r) => t >= r.clip.start && t < r.clip.start + r.clip.duration);
  return hit?.clip.id ?? "";
});

/** 批量套样式时以「当前选中/最后点过」的那条为准，没有选中就取第一条 */
const styleSource = computed(() => {
  const all = rows.value.map((r) => r.clip);
  return all.find((c) => c.id === ui.selectedClipId) ?? all[0] ?? null;
});

/**
 * 模板标签的选中态：只比外观字段，不比文字内容/折行设置，
 * 这样手动改词不会把模板的选中状态带偏。
 */
const PRESET_STYLE_KEYS = [
  "fontSize",
  "fontFamily",
  "bold",
  "italic",
  "underline",
  "color",
  "strokeColor",
  "strokeWidth",
  "background",
  "padding",
  "radius",
  "align",
  "letterSpacing",
  "lineHeight",
  "shadow",
  "gradientOn",
  "gradientFrom",
  "gradientTo",
  "glowColor",
  "glowSize",
  "depth",
  "depthColor",
] as const;
const activePresetId = computed(() => {
  const src = styleSource.value?.text as unknown as Record<string, unknown> | undefined;
  if (!src) return "";
  const hit = SUBTITLE_STYLES.find((p) => {
    const style = p.style as unknown as Record<string, unknown>;
    return PRESET_STYLE_KEYS.every((k) => src[k] === style[k]);
  });
  return hit?.id ?? "";
});

/**
 * 字幕成片是一长串，一条条去改字号/颜色太慢：
 * 先在右侧把一条调到满意，再一键套到文字轨上所有字幕（文字内容各自保留）。
 */
function applyStyleToAll() {
  const src = styleSource.value?.text;
  if (!src) return;
  if (rows.value.length < 2) return alertWarning("至少要有两条字幕才用得上批量样式");
  mutate(() => {
    for (const row of rows.value) {
      if (!row.clip.text) continue;
      row.clip.text = { ...src, text: row.clip.text.text };
    }
  });
  alertSuccess(`已把这条的样式套到全部 ${rows.value.length} 条字幕`);
}

/** 字幕模板：一键换外观，每一条的文字和译文都保留 */
function applyPreset(preset: SubtitleStylePreset) {
  if (!rows.value.length) return alertWarning("先加一条字幕，再套模板");
  mutate(() => {
    for (const row of rows.value) {
      if (!row.clip.text) continue;
      row.clip.text = { ...preset.style, text: row.clip.text.text };
    }
  });
  alertSuccess(`已把「${preset.name}」套到 ${rows.value.length} 条字幕`);
}

/* ------------------------------------------------------- 排版（逐字/字数/位置） */

const KARAOKE_KEY = "xinguo-video-karaoke-color";
const karaokeColor = ref(localStorage.getItem(KARAOKE_KEY) || "#ffe066");
const karaokeOn = computed(() => rows.value.some((r) => !!r.clip.karaoke));
const maxChars = ref(0);
watch(
  rows,
  (list) => {
    maxChars.value = list[0]?.clip.text?.maxChars ?? 0;
  },
  { immediate: true }
);

/** 逐字高亮：进度按每条字幕的时长均分到字上，所有字幕一起开关 */
function toggleKaraoke() {
  if (!rows.value.length) return alertWarning("先加一条字幕，再开逐字高亮");
  const on = !karaokeOn.value;
  mutate(() => {
    for (const row of rows.value) {
      if (!row.clip.text) continue;
      if (on) row.clip.karaoke = { color: karaokeColor.value };
      else delete row.clip.karaoke;
    }
  });
}

function setKaraokeColor(color: string) {
  karaokeColor.value = color;
  try {
    localStorage.setItem(KARAOKE_KEY, color);
  } catch {
    // 存不下只影响下次默认颜色
  }
  if (!karaokeOn.value) return;
  mutate(() => {
    for (const row of rows.value) if (row.clip.karaoke) row.clip.karaoke.color = color;
  });
}

function applyMaxChars(raw: string) {
  const n = Math.max(0, Math.min(80, Math.round(Number(raw) || 0)));
  maxChars.value = n;
  mutate(() => {
    for (const row of rows.value) {
      if (!row.clip.text) continue;
      if (n) row.clip.text.maxChars = n;
      else delete row.clip.text.maxChars;
    }
  });
}

const SAFE_POS = [
  { id: "bottom", name: "底部", y: 0.86 },
  { id: "center", name: "居中", y: 0.5 },
  { id: "top", name: "顶部", y: 0.14 },
] as const;

const posId = computed(() => {
  const y = rows.value[0]?.clip.y ?? 0.86;
  return y > 0.7 ? "bottom" : y < 0.3 ? "top" : "center";
});

/** 安全区位置：成片字幕别贴边，三档直接改所有字幕的纵向位置 */
function applyPosition(y: number) {
  if (!rows.value.length) return;
  mutate(() => {
    for (const row of rows.value) row.clip.y = y;
  });
}

function editText(id: string, text: string) {
  const found = findClip(id);
  if (!found?.clip.text) return;
  found.clip.text.text = text;
  project.updatedAt = Date.now();
}

function editSubline(id: string, text: string) {
  const found = findClip(id);
  if (!found?.clip.text) return;
  const value = text.trim();
  if (value) found.clip.subline = value;
  else delete found.clip.subline;
  project.updatedAt = Date.now();
}

/** 译文 SRT：先按时间码找同一条，时间对不上时若条数一致就按顺序对 */
async function onImportTranslation() {
  if (!rows.value.length) return alertWarning("还没有字幕可以贴译文");
  try {
    const picked = await pickSubtitleFile();
    if (!picked) return;
    const cues = parseSubtitleText(picked.text);
    if (!cues.length) return alertWarning("这份译文里没读到句子");
    const sameCount = cues.length === rows.value.length;
    const jobs = rows.value
      .map((row) => {
        const near = cues.find((c) => Math.abs(c.start - row.clip.start) <= 1.5);
        const cue = near ?? (sameCount ? cues[row.index - 1] : undefined);
        return cue ? { clip: row.clip, text: cue.text } : null;
      })
      .filter((x): x is { clip: Clip; text: string } => !!x);
    if (!jobs.length) return alertWarning("译文时间码和现有字幕对不上；条数一致时会按顺序自动对");
    mutate(() => {
      for (const job of jobs) job.clip.subline = job.text;
    });
    bilingual.value = true;
    alertSuccess(`已贴入 ${jobs.length} 条译文（${picked.name}）`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "译文字幕导入失败");
  }
}

function goTo(clip: Clip) {
  engine.pause();
  engine.seek(clip.start + 0.001);
  ui.selectedClipId = clip.id;
}

function onAdd() {
  const clip = addTextClip({ ...SUBTITLE_BASE, text: "新的字幕" });
  alertSuccess(`已加在第 ${timecode(clip.start)}，改词就在下面这条`);
}

async function onRemove(clip: Clip) {
  const ok = await openConfirm({
    title: "删掉这条字幕",
    message: `「${(clip.text?.text || "").slice(0, 30)}」这一段会从时间线上删掉。确定吗？`,
    confirmText: "删掉",
  });
  if (!ok) return;
  removeClip(clip.id);
}

/** 整段挪时间：改起点，时长不动 */
function shift(clip: Clip, delta: number) {
  mutate(() => {
    clip.start = Math.max(0, clip.start + delta);
  });
}

/** 把这条字幕的时长改成刚好接到下一条开头 */
function fitToNext(row: Row) {
  const next = rows.value.find((r) => r.index === row.index + 1);
  if (!next) return;
  mutate(() => {
    row.clip.duration = Math.max(0.2, next.clip.start - row.clip.start);
  });
}

/* ------------------------------------------------- 批量：勾选 / 偏移 / 规整 / 动画 / 断句 */

const clampNum = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const batchOpen = ref(false);

/** 勾选的字幕 id：批量操作只作用于勾选的这几条，一条没勾就作用于全部 */
const picked = ref<string[]>([]);
const isPicked = (id: string) => picked.value.includes(id);
function togglePick(id: string) {
  picked.value = isPicked(id) ? picked.value.filter((x) => x !== id) : [...picked.value, id];
}
function pickAll() {
  picked.value = rows.value.map((r) => r.clip.id);
}
function pickNone() {
  picked.value = [];
}
// 字幕被删掉后别把 id 留在勾选里
watch(rows, (list) => {
  const alive = new Set(list.map((r) => r.clip.id));
  if (picked.value.some((id) => !alive.has(id))) picked.value = picked.value.filter((id) => alive.has(id));
});

const scopedRows = computed<Row[]>(() => {
  const set = new Set(picked.value);
  return set.size ? rows.value.filter((r) => set.has(r.clip.id)) : rows.value;
});
const scopeLabel = computed(() => (picked.value.length ? `已选 ${picked.value.length} 条` : "全部字幕"));

/** 字幕就是文字轨上的片段：批量改了起点/时长后按时间重排，时间线与字幕列表保持一致 */
function sortTextTracks() {
  for (const t of project.tracks) if (t.kind === "text") t.clips.sort((a, b) => a.start - b.start);
}

const shiftDir = ref<"forward" | "back">("forward");
const shiftSec = ref(0.5);

/** 整体偏移：提前/延后；勾选了就只挪选中的那些，改动可撤销 */
function applyShift() {
  const list = scopedRows.value;
  if (!list.length) return alertWarning("先加一条字幕");
  const amount = clampNum(Math.abs(Number(shiftSec.value) || 0), 0, 600);
  if (!(amount > 0)) return alertWarning("填一个大于 0 的偏移秒数");
  const delta = shiftDir.value === "forward" ? amount : -amount;
  mutate(() => {
    for (const row of list) row.clip.start = Math.max(0, Number((row.clip.start + delta).toFixed(3)));
    sortTextTracks();
  });
  alertSuccess(`${scopeLabel.value}已${delta > 0 ? "延后" : "提前"} ${amount}s`);
}

const uniformDur = ref(2);
const gapSec = ref(0.1);

/** 统一时长：只改时长，文案、样式、译文都不动 */
function applyUniformDuration() {
  const list = scopedRows.value;
  if (!list.length) return alertWarning("先加一条字幕");
  const dur = clampNum(Number(uniformDur.value) || 0, 0.2, 600);
  mutate(() => {
    for (const row of list) row.clip.duration = dur;
    sortTextTracks();
  });
  alertSuccess(`${scopeLabel.value}时长统一为 ${dur}s`);
}

/** 间隔规整：按原顺序从第一条起顺排，保持各自时长与内容，只重新算起点 */
function applyUniformGap(chain = false) {
  const list = scopedRows.value;
  if (!list.length) return alertWarning("先加一条字幕");
  const gap = chain ? 0 : clampNum(Number(gapSec.value) || 0, 0, 60);
  mutate(() => {
    let cursor = list[0].clip.start;
    for (const row of list) {
      row.clip.start = Number(cursor.toFixed(3));
      cursor += row.clip.duration + gap;
    }
    sortTextTracks();
  });
  alertSuccess(chain ? `${scopeLabel.value}已首尾相接` : `${scopeLabel.value}间隔统一为 ${gap}s`);
}

const animIn = ref<TextAnimation["in"]>("fade");
const animOut = ref<TextAnimation["out"]>("fade");
const animDur = ref(0.4);
const animStrength = ref(1);

/**
 * 字幕动画：写进每条字幕的 textAnim，预览和导出烧录都走 drawTextLayer 同一份绘制，
 * 所以两边表现一致；时长是进出场各占的秒数，强度放大位移/弹跳/闪烁幅度。
 */
function applyAnim() {
  const list = scopedRows.value;
  if (!list.length) return alertWarning("先加一条字幕");
  const duration = clampNum(Number(animDur.value) || 0.4, 0.1, 3);
  const strength = clampNum(Number(animStrength.value) || 1, 0.2, 2);
  mutate(() => {
    for (const row of list) row.clip.textAnim = { in: animIn.value, out: animOut.value, duration, strength };
  });
  alertSuccess(`${scopeLabel.value}已套用动画（时长 ${duration}s · 强度 ${strength}）`);
}

const splitMax = ref(16);
const splitMaxDur = ref(6);
const splitTidy = ref(true);
const splitPlan = ref<SplitPlanItem[]>([]);

/** 断句预览：只算不改，确认后再落盘 */
function previewSplit() {
  const list = scopedRows.value;
  if (!list.length) return alertWarning("先加一条字幕");
  const maxChars = clampNum(Math.round(Number(splitMax.value) || 16), 4, 60);
  const maxDuration = clampNum(Number(splitMaxDur.value) || 0, 0, 60);
  const plan = planSubtitleSplit(
    list.map((r) => ({
      clipId: r.clip.id,
      start: r.clip.start,
      duration: r.clip.duration,
      text: r.clip.text?.text ?? "",
      subline: r.clip.subline,
    })),
    { maxChars, minDuration: 0.6, maxDuration, tidy: splitTidy.value }
  ).filter((p) => p.changed);
  if (!plan.length) {
    splitPlan.value = [];
    return alertWarning(`没有需要断句的字幕（每段不超过 ${maxChars} 字）`);
  }
  splitPlan.value = plan;
}

/** 应用断句：每条字幕的起止时间不变，内部按字数比例分时；原来的文案一个字不丢 */
function applySplit() {
  const plan = splitPlan.value;
  if (!plan.length) return;
  let added = 0;
  mutate(() => {
    for (const item of plan) {
      const found = findClip(item.clipId);
      if (!found) continue;
      const clip = found.clip;
      const track = found.track;
      const style = clip.text;
      if (!style) continue;
      // 预览之后文案又被改过：这条跳过，免得断句结果把新改的词盖掉
      if (style.text.trim() !== item.original.trim()) continue;
      const [head, ...rest] = item.pieces;
      if (!head) continue;
      style.text = head.text;
      clip.start = Number(head.start.toFixed(3));
      clip.duration = Number(head.duration.toFixed(3));
      if (head.subline) clip.subline = head.subline;
      else delete clip.subline;
      for (const piece of rest) {
        // 深拷贝一份样式/动画/关键帧，只换 id、文字与时间
        const copy: Clip = JSON.parse(JSON.stringify(clip)) as Clip;
        copy.id = uid("clip");
        copy.trackId = track.id;
        copy.start = Number(piece.start.toFixed(3));
        copy.duration = Number(piece.duration.toFixed(3));
        if (copy.text) copy.text.text = piece.text;
        if (piece.subline) copy.subline = piece.subline;
        else delete copy.subline;
        track.clips.push(copy);
        added++;
      }
    }
    sortTextTracks();
  });
  splitPlan.value = [];
  alertSuccess(`已断句，新增 ${added} 条字幕；可 Ctrl+Z 撤销`);
}

/* ------------------------------------------------------------ 语音识别 */

const asr = ref(loadAsrConfig());
// 第一次用还没有配置，直接把这一段展开，别让人去找「语音识别」折叠在哪
const asrOpen = ref(!asr.value.exe || !asr.value.model);
const asrBusy = ref(false);
const asrNote = ref("");
const nameOf = (p: string) => p.replace(/\\/g, "/").split("/").pop() || p;
const exeName = computed(() => (asr.value.exe ? nameOf(asr.value.exe) : ""));
const modelName = computed(() => (asr.value.model ? nameOf(asr.value.model) : ""));
const asrReady = computed(() => !!asr.value.exe && !!asr.value.model);

/** 第一次用只引导这一次：先挑程序，接着挑模型，两个都记住 */
async function onSetupAsr() {
  try {
    if (!asr.value.exe) {
      const exe = await pickWhisperExe();
      if (!exe) return;
      asr.value = { ...asr.value, exe };
      saveAsrConfig(asr.value);
    }
    if (!asr.value.model) {
      const model = await pickWhisperModel();
      if (!model) return;
      asr.value = { ...asr.value, model };
      saveAsrConfig(asr.value);
    }
    alertSuccess("识别配置好了，之后选中片段点一下就出字幕");
  } catch (e) {
    alertError(e instanceof Error ? e.message : "配置失败");
  }
}

async function onPickExe() {
  try {
    const path = await pickWhisperExe();
    if (!path) return;
    asr.value = { ...asr.value, exe: path };
    saveAsrConfig(asr.value);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "选 whisper 程序失败");
  }
}

async function onPickModel() {
  try {
    const path = await pickWhisperModel();
    if (!path) return;
    asr.value = { ...asr.value, model: path };
    saveAsrConfig(asr.value);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "选 whisper 模型失败");
  }
}

function persistAsr() {
  saveAsrConfig(asr.value);
}

function ensureAsrReady(): boolean {
  if (asrReady.value) return true;
  asrOpen.value = true;
  const missing = !asr.value.exe && !asr.value.model
    ? "whisper 程序和 ggml 模型"
    : !asr.value.exe
      ? "whisper 程序"
      : "ggml 模型";
  alertWarning(`还差${missing}没选：点「一键设置」按提示走一遍就行`);
  return false;
}

interface AsrJob {
  start: number;
  duration: number;
  text: string;
}

async function runAsr(sourcePath: string, map: (cues: ParsedCue[]) => AsrJob[]) {
  asrBusy.value = true;
  asrNote.value = "准备中…";
  try {
    const cues = await transcribeWithWhisper(asr.value, sourcePath, (text) => (asrNote.value = text));
    const jobs = map(cues);
    if (!jobs.length) return alertWarning("识别到句子了，但都落在选中片段的时间范围之外");
    const n = addTextBatch(jobs.map((j) => ({ ...j, style: SUBTITLE_BASE })));
    if (n) alertSuccess(`已识别并加入 ${n} 条字幕`);
    else alertWarning("没有加到时间线上");
  } catch (e) {
    alertError(e instanceof Error ? e.message : "语音识别失败");
  } finally {
    asrBusy.value = false;
    asrNote.value = "";
  }
}

/** 识别时间线上选中的那一段：字幕按片段在时间线上的位置落进去 */
function onRunSelected() {
  if (!isShell()) return alertWarning("语音识别只在桌面版可用");
  if (!ensureAsrReady()) return;
  const found = ui.selectedClipId ? findClip(ui.selectedClipId) : null;
  const clip = found && found.clip.kind !== "text" && found.clip.assetId ? found.clip : null;
  if (!clip) return alertWarning("先在时间线上选中一段有声音的视频/音频，或点「识别文件…」");
  const asset = assetById(clip.assetId);
  if (!asset?.path) return alertWarning("这个素材没有本机路径，重新导入一次再识别");
  const inPoint = sourceOffset(clip, 0);
  const outPoint = sourceOffset(clip, clip.duration);
  void runAsr(asset.path, (cues) =>
    cues
      .filter((c) => c.start >= inPoint - 0.05 && c.start < outPoint)
      .map((c) => ({
        start: clip.start + Math.max(0, c.start - inPoint),
        duration: Math.max(0.3, Math.min(c.duration, outPoint - c.start)),
        text: c.text,
      }))
  );
}

/** 识别一个还没铺到时间线上的文件：字幕从播放头开始排 */
async function onRunFile() {
  if (!isShell()) return alertWarning("语音识别只在桌面版可用");
  if (!ensureAsrReady()) return;
  try {
    const path = await pickAsrSource();
    if (!path) return;
    const base = ui.playhead;
    await runAsr(path, (cues) => cues.map((c) => ({ start: base + c.start, duration: c.duration, text: c.text })));
  } catch (e) {
    alertError(e instanceof Error ? e.message : "选择文件失败");
  }
}

/* ------------------------------------------------------------ 字幕文件 */

async function onImportSubtitle() {
  try {
    const picked = await pickSubtitleFile();
    if (!picked) return;
    const cues = parseSubtitleText(picked.text, ui.playhead);
    if (!cues.length) return alertWarning("这份字幕里没读到句子");
    const n = addTextBatch(cues.map((c) => ({ start: c.start, duration: c.duration, text: c.text, style: SUBTITLE_BASE })));
    if (n) alertSuccess(`已导入 ${n} 条字幕（${picked.name}）`);
    else alertWarning("这份字幕里没读到句子");
  } catch (e) {
    alertError(e instanceof Error ? e.message : "字幕导入失败");
  }
}

async function onExportSubtitle() {
  if (!subtitleCues(project).length) return alertWarning("还没有带文字的字幕可导出");
  const body = buildSrt(project);
  const base = (project.name || "字幕").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
  try {
    if (isShell()) {
      const path = await save({
        title: "导出字幕",
        defaultPath: `${base}.srt`,
        filters: [{ name: "SRT 字幕", extensions: ["srt"] }],
      });
      if (!path) return;
      await writeFile(path, new TextEncoder().encode(body));
      alertSuccess(`字幕已导出到 ${path}`);
      return;
    }
    const url = URL.createObjectURL(new Blob([body], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${base}.srt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    alertSuccess("字幕已开始下载");
  } catch (e) {
    alertError(e instanceof Error ? e.message : "字幕导出失败");
  }
}
</script>

<template>
  <div class="sub-panel">
    <div class="sp-head">
      <v-btn size="small" color="#7B42F5" variant="flat" rounded="lg" @click="onAdd">
        <v-icon icon="mdi-plus" size="16" start></v-icon>
        加一条
      </v-btn>
      <span class="sp-head-right">
        <button
          type="button"
          class="sp-export"
          title="把当前选中这条字幕的字体、字号、颜色、描边等样式，套到下面所有字幕上（文字内容各自保留）"
          @click="applyStyleToAll"
        >
          <v-icon icon="mdi-palette-swatch-outline" size="14"></v-icon>
          套用样式
        </button>
        <span class="sp-count">{{ rows.length }} 条</span>
        <button type="button" class="sp-export" title="把文字轨上的字幕导出成 SRT 文件" @click="onExportSubtitle">
          <v-icon icon="mdi-file-export-outline" size="14"></v-icon>
          SRT
        </button>
      </span>
    </div>

    <button type="button" class="sp-import" @click="onImportSubtitle">
      <v-icon icon="mdi-upload-outline" size="16"></v-icon>
      导入 SRT / VTT 字幕文件
    </button>

    <div class="sp-tpl">
      <span class="sp-tpl-label">模板</span>
      <button
        v-for="t in SUBTITLE_STYLES"
        :key="t.id"
        type="button"
        class="sp-tpl-chip"
        :class="{ on: activePresetId === t.id }"
        :title="`套用「${t.name}」到全部字幕，文字内容不改`"
        @click="applyPreset(t)"
      >
        {{ t.name }}
      </button>
      <label class="sp-bi" title="每条字幕加一行译文，画在主文字下方">
        <input v-model="bilingual" type="checkbox" />
        双语
      </label>
    </div>
    <div class="sp-layout">
      <label class="sp-bi" title="已唱到的字换成高亮色，进度按这条字幕的时长均分">
        <input type="checkbox" :checked="karaokeOn" @change="toggleKaraoke" />
        逐字高亮
      </label>
      <input
        v-if="karaokeOn"
        type="color"
        class="sp-color"
        :value="karaokeColor"
        title="高亮颜色"
        @input="setKaraokeColor(($event.target as HTMLInputElement).value)"
      />
      <label class="sp-num" title="每行最多几个字，0 = 按画面宽度自动折行">
        每行
        <input
          type="number"
          min="0"
          max="80"
          :value="maxChars"
          @change="applyMaxChars(($event.target as HTMLInputElement).value)"
        />
        字
      </label>
      <span class="sp-pos">
        <button
          v-for="p in SAFE_POS"
          :key="p.id"
          type="button"
          :class="{ on: posId === p.id }"
          :title="`把所有字幕挪到画面${p.name}`"
          @click="applyPosition(p.y)"
        >
          {{ p.name }}
        </button>
      </span>
    </div>
    <button v-if="bilingual" type="button" class="sp-import sp-import-sub" @click="onImportTranslation">
      <v-icon icon="mdi-translate" size="16"></v-icon>
      导入译文 SRT（按时间码对上现有字幕）
    </button>

    <div class="sp-batch">
      <button type="button" class="sp-batch-head" @click="batchOpen = !batchOpen">
        <v-icon icon="mdi-tune-variant" size="14"></v-icon>
        <span>批量与动画</span>
        <span class="sp-batch-tag">{{ scopeLabel }}</span>
        <v-icon :icon="batchOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'" size="14" class="sp-batch-caret"></v-icon>
      </button>
      <div v-if="batchOpen" class="sp-batch-body">
        <div class="sp-batch-pick">
          <button type="button" class="sp-mini" @click="pickAll">全选</button>
          <button type="button" class="sp-mini" @click="pickNone">清空</button>
          <span class="sp-batch-hint">勾选列表左侧的框只调这几条；不勾就是全部</span>
        </div>

        <div class="sp-batch-block">
          <span class="sp-batch-title">整体偏移</span>
          <div class="sp-batch-row">
            <span class="sp-seg">
              <button type="button" :class="{ on: shiftDir === 'back' }" @click="shiftDir = 'back'">提前</button>
              <button type="button" :class="{ on: shiftDir === 'forward' }" @click="shiftDir = 'forward'">延后</button>
            </span>
            <label class="sp-num">
              <input v-model.number="shiftSec" type="number" min="0.1" max="600" step="0.1" />
              秒
            </label>
            <button type="button" class="sp-apply" @click="applyShift">应用</button>
          </div>
          <p class="sp-batch-hint">字幕就是文字轨上的片段，改完两边同步；Ctrl+Z 可撤销。</p>
        </div>

        <div class="sp-batch-block">
          <span class="sp-batch-title">时间规整</span>
          <div class="sp-batch-row">
            <label class="sp-num">
              统一时长
              <input v-model.number="uniformDur" type="number" min="0.2" max="600" step="0.1" />
              秒
            </label>
            <button type="button" class="sp-apply" @click="applyUniformDuration">应用</button>
          </div>
          <div class="sp-batch-row">
            <label class="sp-num">
              统一间隔
              <input v-model.number="gapSec" type="number" min="0" max="60" step="0.1" />
              秒
            </label>
            <button type="button" class="sp-apply" @click="applyUniformGap(false)">顺排</button>
            <button type="button" class="sp-apply" @click="applyUniformGap(true)">首尾相接</button>
          </div>
          <p class="sp-batch-hint">只改时间，每条文案、样式、译文都保留。</p>
        </div>

        <div class="sp-batch-block">
          <span class="sp-batch-title">字幕动画</span>
          <div class="sp-batch-row">
            <select v-model="animIn" class="sp-asr-lang sp-anim" title="入场动画">
              <option v-for="a in TEXT_IN_ANIMS" :key="a.id" :value="a.id">入场 · {{ a.name }}</option>
            </select>
            <select v-model="animOut" class="sp-asr-lang sp-anim" title="出场动画">
              <option v-for="a in TEXT_OUT_ANIMS" :key="a.id" :value="a.id">出场 · {{ a.name }}</option>
            </select>
          </div>
          <div class="sp-batch-row">
            <label class="sp-num">
              时长
              <input v-model.number="animDur" type="number" min="0.1" max="3" step="0.1" />
              秒
            </label>
            <label class="sp-num">
              强度
              <input v-model.number="animStrength" type="number" min="0.2" max="2" step="0.1" />
            </label>
            <button type="button" class="sp-apply" @click="applyAnim">应用</button>
          </div>
          <p class="sp-batch-hint">预览与导出烧录共用同一份绘制，两条路径表现一致。</p>
        </div>

        <div class="sp-batch-block">
          <span class="sp-batch-title">自动断句</span>
          <div class="sp-batch-row">
            <label class="sp-num">
              每段
              <input v-model.number="splitMax" type="number" min="4" max="60" step="1" />
              字
            </label>
            <label class="sp-num">
              最长
              <input v-model.number="splitMaxDur" type="number" min="0" max="60" step="0.5" />
              秒
            </label>
            <label class="sp-bi sp-bi-inline">
              <input v-model="splitTidy" type="checkbox" />
              清理标点
            </label>
            <button type="button" class="sp-apply" @click="previewSplit">预览</button>
          </div>
          <div v-if="splitPlan.length" class="sp-split">
            <div v-for="item in splitPlan" :key="item.clipId" class="sp-split-item">
              <div class="sp-split-head">
                <span class="sp-split-badge">{{ item.pieces.length }} 段</span>
                <span class="sp-split-origin">{{ item.original }}</span>
              </div>
              <div v-for="(p, i) in item.pieces" :key="i" class="sp-split-piece">
                <span class="sp-time">{{ timecode(p.start) }} → {{ timecode(p.start + p.duration) }}</span>
                <span class="sp-split-txt">{{ p.text }}</span>
              </div>
            </div>
            <div class="sp-batch-row">
              <button type="button" class="sp-apply" @click="applySplit">应用断句</button>
              <button type="button" class="sp-mini" @click="splitPlan = []">取消</button>
            </div>
          </div>
          <p class="sp-batch-hint">按标点、每段字数与最长时长切分；整句起止时间不变，只拆内部。</p>
        </div>
      </div>
    </div>

    <div class="sp-asr">
      <button type="button" class="sp-asr-head" @click="asrOpen = !asrOpen">
        <v-icon icon="mdi-microphone-message" size="14"></v-icon>
        <span>语音识别</span>
        <span class="sp-asr-tag">本机 · 不上传</span>
        <v-icon :icon="asrOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'" size="14" class="sp-asr-caret"></v-icon>
      </button>
      <div v-if="asrOpen" class="sp-asr-body">
        <div v-if="!asrReady" class="sp-asr-setup">
          <!-- <p class="sp-asr-lead">第一次用要先指定两个本机文件，只需一次，之后一直记住：</p>
          <ol class="sp-asr-steps">
            <li>whisper 程序：whisper.cpp 发布包里的 whisper-cli.exe（旧版叫 main.exe）</li>
            <li>识别模型：ggml-*.bin；中文建议 ggml-medium 或 ggml-large-v3，英文小模型就够</li>
          </ol> -->
          <button type="button" class="sp-import" :disabled="asrBusy" @click="onSetupAsr">
            <v-icon icon="mdi-cog-outline" size="16"></v-icon>
            一键设置：先选程序，再选模型
          </button>
        </div>
        <div class="sp-asr-row">
          <button type="button" class="sp-export sp-asr-file" :title="asr.exe || '还没选'" @click="onPickExe">
            {{ exeName || "选 whisper 程序…" }}
          </button>
          <button type="button" class="sp-export sp-asr-file" :title="asr.model || '还没选'" @click="onPickModel">
            {{ modelName || "选 ggml 模型…" }}
          </button>
        </div>
        <div class="sp-asr-row">
          <select v-model="asr.language" class="sp-asr-lang" @change="persistAsr">
            <option value="auto">自动识别语言</option>
            <option value="zh">中文</option>
            <option value="en">英文</option>
            <option value="ja">日文</option>
          </select>
          <button type="button" class="sp-export" :disabled="asrBusy || !isShell()" @click="onRunSelected">
            {{ asrBusy ? "识别中…" : "识别选中片段" }}
          </button>
          <button type="button" class="sp-export" :disabled="asrBusy || !isShell()" @click="onRunFile">识别文件…</button>
        </div>
        <p class="sp-asr-note">
          {{
            asrBusy
              ? asrNote
              : isShell()
                ? "用本机 whisper.cpp 识别，素材不出本机；程序和模型只记路径，不复制、不上传。"
                : "只在桌面版可用：浏览器里拿不到本机程序和素材路径。"
          }}
        </p>
      </div>
    </div>

    <div v-if="!rows.length" class="sp-empty">
      <v-icon icon="mdi-subtitles-outline" size="30"></v-icon>
      <p>暂无字幕</p>
      <span>点击上方【加一条】新建字幕，或导入SRT/VTT字幕文件</span>
    </div>

    <div class="sp-list">
      <div
        v-for="row in rows"
        :key="row.clip.id"
        class="sp-item"
        :class="{ active: activeId === row.clip.id, selected: ui.selectedClipId === row.clip.id }"
      >
        <div class="sp-row1">
          <input
            type="checkbox"
            class="sp-pick"
            :checked="isPicked(row.clip.id)"
            title="勾选后批量偏移 / 规整 / 动画 / 断句只作用于选中的字幕"
            @change="togglePick(row.clip.id)"
          />
          <button type="button" class="sp-no" title="跳到这条字幕" @click="goTo(row.clip)">{{ row.index }}</button>
          <span class="sp-time">{{ timecode(row.clip.start) }} → {{ timecode(row.clip.start + row.clip.duration) }}</span>
          <span class="sp-acts">
            <button type="button" class="sp-btn" title="往前挪 0.5 秒" @click="shift(row.clip, -0.5)">
              <v-icon icon="mdi-arrow-left" size="13"></v-icon>
            </button>
            <button type="button" class="sp-btn" title="往后挪 0.5 秒" @click="shift(row.clip, 0.5)">
              <v-icon icon="mdi-arrow-right" size="13"></v-icon>
            </button>
            <button v-if="row.index < rows.length" type="button" class="sp-btn" title="时长接到下一条开头" @click="fitToNext(row)">
              <v-icon icon="mdi-arrow-expand-right" size="13"></v-icon>
            </button>
            <button type="button" class="sp-btn danger" title="删掉这条" @click="onRemove(row.clip)">
              <v-icon icon="mdi-close" size="13"></v-icon>
            </button>
          </span>
        </div>
        <textarea
          class="sp-text"
          rows="2"
          :value="row.clip.text?.text ?? ''"
          placeholder="这一句写什么"
          @input="editText(row.clip.id, ($event.target as HTMLTextAreaElement).value)"
          @focus="ui.selectedClipId = row.clip.id"
        ></textarea>
        <textarea
          v-if="bilingual"
          class="sp-text sp-sub"
          rows="1"
          :value="row.clip.subline ?? ''"
          placeholder="第二行译文（留空就不显示）"
          @input="editSubline(row.clip.id, ($event.target as HTMLTextAreaElement).value)"
          @focus="ui.selectedClipId = row.clip.id"
        ></textarea>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sub-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
  min-height: 0;
  padding: 10px;
}
.sp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sp-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.sp-count {
  font-size: 11px;
  color: #9999aa;
}
.sp-export {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  letter-spacing: 0.2px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-export:hover {
  border-color: #7b42f5;
  background: #2f2f40;
  color: #fff;
}
.sp-import {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  border: 1px solid #333344;
  border-radius: 7px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-import:hover {
  border-color: #7b42f5;
  background: #2f2f40;
  color: #fff;
}
.sp-import-sub {
  height: 26px;
  border-style: solid;
  border-color: #333344;
  font-size: 10px;
}
.sp-tpl {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}
.sp-tpl-label {
  font-size: 10px;
  color: #9999aa;
  margin-right: 2px;
}
.sp-tpl-chip {
  height: 24px;
  padding: 0 10px;
  border: 1px solid #333344;
  border-radius: 999px;
  background: #2b2b38;
  color: #9999aa;
  font-size: 10.5px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-tpl-chip:hover {
  border-color: #4a4a5e;
  background: #2f2f40;
  color: #e8e8f0;
}
.sp-tpl-chip.on {
  border-color: #7b42f5;
  background: #7b42f5;
  color: #fff;
}
.sp-bi {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  user-select: none;
}
.sp-bi input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: #7b42f5;
}
.sp-layout {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.sp-layout .sp-bi {
  margin-left: 0;
}
.sp-color {
  width: 24px;
  height: 20px;
  padding: 0;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  cursor: pointer;
}
.sp-color:focus-visible {
  outline: none;
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.sp-num {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #9999aa;
  font-size: 11px;
}
.sp-num input {
  width: 44px;
  height: 22px;
  padding: 0 5px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 11px;
  outline: none;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.sp-num input:hover {
  border-color: #4a4a5e;
}
.sp-num input:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.sp-pos {
  display: inline-flex;
  border: 1px solid #333344;
  border-radius: 6px;
  overflow: hidden;
}
.sp-pos button {
  height: 22px;
  padding: 0 8px;
  border: 0;
  background: #2b2b38;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.sp-pos button + button {
  border-left: 1px solid #333344;
}
.sp-pos button:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.sp-pos button.on {
  background: #7b42f5;
  color: #fff;
}
.sp-export:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sp-asr {
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
  overflow: hidden;
}
.sp-asr-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 0;
  background: transparent;
  color: #e8e8f0;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease;
}
.sp-asr-head:hover {
  background: #2f2f40;
}
.sp-asr-tag {
  margin-left: 2px;
  padding: 1px 6px;
  border: 1px solid rgba(95, 191, 139, 0.35);
  border-radius: 5px;
  background: rgba(95, 191, 139, 0.14);
  color: #8fd3b1;
  font-size: 9px;
}
.sp-asr-caret {
  margin-left: auto;
  color: #9999aa;
  transition: color 0.2s ease;
}
.sp-asr-head:hover .sp-asr-caret {
  color: #7b42f5;
}
.sp-asr-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 9px 10px;
}
.sp-asr-row {
  display: flex;
  gap: 5px;
}
.sp-asr-row .sp-export {
  flex: 1;
  justify-content: center;
  min-width: 0;
}
.sp-asr-file {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  display: inline-block;
  line-height: 24px;
}
.sp-asr-lang {
  flex: 0 0 100px;
  height: 26px;
  padding: 0 5px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  outline: none;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.sp-asr-lang:hover {
  border-color: #4a4a5e;
}
.sp-asr-lang:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.sp-asr-setup {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px dashed #333344;
  border-radius: 7px;
  background: #2b2b38;
}
.sp-asr-lead {
  margin: 0;
  color: #cfcede;
  font-size: 10px;
  line-height: 1.6;
}
.sp-asr-steps {
  margin: 0;
  padding-left: 16px;
  color: #9999aa;
  font-size: 10px;
  line-height: 1.7;
}
.sp-asr-note {
  margin: 0;
  color: #777788;
  font-size: 10px;
  line-height: 1.6;
}
.sp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 36px 16px;
  color: #777788;
  text-align: center;
}
.sp-empty p {
  margin: 0;
  font-size: 13px;
  color: #e8e8f0;
}
.sp-empty span {
  max-width: 230px;
  font-size: 11px;
  line-height: 1.7;
  color: #777788;
}
.sp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sp-item {
  border: 1px solid #333344;
  border-radius: 8px;
  background: #2b2b38;
  padding: 7px 8px;
  transition: border-color 0.2s ease, background 0.2s ease;
}
.sp-item:hover {
  border-color: #4a4a5e;
}
.sp-item.selected {
  border-color: #7b42f5;
}
.sp-item.active {
  background: rgba(123, 66, 245, 0.12);
}
.sp-row1 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.sp-no {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 4px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #232330;
  color: #9999aa;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: border-color 0.2s ease, color 0.2s ease;
}
.sp-no:hover {
  color: #fff;
  border-color: #7b42f5;
}
.sp-time {
  font-size: 10px;
  color: #9999aa;
  font-variant-numeric: tabular-nums;
}
.sp-acts {
  margin-left: auto;
  display: flex;
  gap: 4px;
}
.sp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #232330;
  color: #9999aa;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-btn:hover {
  color: #fff;
  background: #2f2f40;
  border-color: #4a4a5e;
}
.sp-btn.danger:hover {
  background: rgba(229, 78, 94, 0.18);
  border-color: #e54e5e;
  color: #ffb3ba;
}
.sp-text {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #232330;
  color: #e8e8f0;
  font-size: 12px;
  line-height: 1.6;
  font-family: inherit;
  resize: vertical;
  outline: none;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.sp-text:hover {
  border-color: #4a4a5e;
}
.sp-text:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.sp-sub {
  margin-top: 5px;
  color: #9999aa;
  font-size: 11px;
  line-height: 1.5;
  resize: none;
}

/* ------------------------------------------------ 批量与动画 */

.sp-pick {
  width: 13px;
  height: 13px;
  margin: 0;
  accent-color: #7b42f5;
  cursor: pointer;
}
.sp-batch {
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
  overflow: hidden;
}
.sp-batch-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 0;
  background: transparent;
  color: #e8e8f0;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease;
}
.sp-batch-head:hover {
  background: #2f2f40;
}
.sp-batch-tag {
  margin-left: 2px;
  padding: 1px 6px;
  border: 1px solid rgba(123, 66, 245, 0.4);
  border-radius: 5px;
  background: rgba(123, 66, 245, 0.16);
  color: #b79bfa;
  font-size: 9px;
}
.sp-batch-caret {
  margin-left: auto;
  color: #9999aa;
  transition: color 0.2s ease;
}
.sp-batch-head:hover .sp-batch-caret {
  color: #7b42f5;
}
.sp-batch-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0 9px 10px;
}
.sp-batch-pick {
  display: flex;
  align-items: center;
  gap: 5px;
}
.sp-mini {
  height: 22px;
  padding: 0 8px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #9999aa;
  font-size: 10px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-mini:hover {
  border-color: #4a4a5e;
  background: #2f2f40;
  color: #e8e8f0;
}
.sp-batch-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px dashed #333344;
  border-radius: 7px;
  background: #2b2b38;
}
.sp-batch-title {
  color: #e8e8f0;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.2px;
}
.sp-batch-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sp-seg {
  display: inline-flex;
  border: 1px solid #333344;
  border-radius: 6px;
  overflow: hidden;
}
.sp-seg button {
  height: 22px;
  padding: 0 8px;
  border: 0;
  background: #232330;
  color: #9999aa;
  font-size: 10.5px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.sp-seg button + button {
  border-left: 1px solid #333344;
}
.sp-seg button:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.sp-seg button.on {
  background: #7b42f5;
  color: #fff;
}
.sp-apply {
  height: 22px;
  padding: 0 9px;
  border: 1px solid rgba(123, 66, 245, 0.55);
  border-radius: 6px;
  background: rgba(123, 66, 245, 0.18);
  color: #cbb6ff;
  font-size: 10.5px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.sp-apply:hover {
  border-color: #7b42f5;
  background: #7b42f5;
  color: #fff;
}
.sp-batch-hint {
  margin: 0;
  color: #777788;
  font-size: 10px;
  line-height: 1.6;
}
.sp-anim {
  flex: 1 1 0;
  min-width: 0;
}
.sp-bi-inline {
  margin-left: 0;
  font-size: 10.5px;
}
.sp-split {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sp-split-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #232330;
}
.sp-split-head {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}
.sp-split-badge {
  flex: 0 0 auto;
  padding: 1px 5px;
  border: 1px solid rgba(123, 66, 245, 0.4);
  border-radius: 5px;
  background: rgba(123, 66, 245, 0.16);
  color: #b79bfa;
  font-size: 9px;
}
.sp-split-origin {
  color: #9999aa;
  font-size: 10px;
  line-height: 1.6;
  word-break: break-all;
}
.sp-split-piece {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding-left: 2px;
}
.sp-split-txt {
  color: #e8e8f0;
  font-size: 11px;
  line-height: 1.6;
  word-break: break-all;
}
</style>
