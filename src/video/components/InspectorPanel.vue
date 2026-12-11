<script setup lang="ts">
/**
 * 右边属性面板（v2）：选中一段就改这段，什么都没选就改工程本身。
 *
 * 这里的改动不走 mutate（那会一次一步撤销），而是「一串改动合成一步」：
 * 拖一个滑杆会连着触发几十次 input，第一次进来时 captureOnce 存下改之前的样子，
 * 停手 700ms 后 commitCapture 压一次栈。于是拖一下 = 一步撤销，和剪映的手感一致。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { assetById, assetUsable, assets } from "../media/library";
import {
  ADJUST_PRESETS,
  AUDIO_EQS,
  BLEND_MODES,
  CLIP_IN_ANIMS,
  CLIP_OUT_ANIMS,
  FILTERS,
  TEXT_IN_ANIMS,
  TEXT_OUT_ANIMS,
  TRANSITIONS,
  VOICES,
  audioEqById,
} from "../presets";
import CurveEditor from "./CurveEditor.vue";
import EaseBezier from "./EaseBezier.vue";
import { customFonts, fontBusy, fontChoices, fontGroups, importCustomFonts, removeCustomFont } from "../media/fonts";
import { pushRecent, recentTools } from "../recentTools";
import { allLuts, importLut } from "../render/lut";
import { drawScopes } from "../render/scopes";
import { drawFrame } from "../render/composite";
import { ensurePersonModel, personError, personState, retryPersonModel } from "../render/person";
import {
  MAX_MASKS,
  DEFAULT_WM_BOX,
  addMarker,
  addMarkersAt,
  addMask,
  captureOnce,
  clearEraseStrokes,
  clearMasks,
  clearMosaicStrokes,
  clearSelection,
  commitCapture,
  compoundById,
  compoundDuration,
  clipSpan,
  copyAttrs,
  copySelected,
  createCompound,
  dissolveCompound,
  detachAudio,
  duplicateSelected,
  findClip,
  FREEZE_DURATION,
  freezeAtPlayhead,
  groupSelection,
  hasAttrClipboard,
  hasClipboard,
  hasKeyAt,
  localAtSource,
  MAX_TRANSITION,
  mutate,
  pasteClip,
  patchClip,
  patchMask,
  patchShape,
  patchText,
  pasteAttrs,
  project,
  removeKeyframe,
  removeMarker,
  removeMask,
  removeSelected,
  removeSilenceRanges,
  renameMarker,
  replaceClipAsset,
  replaceKeyframes,
  resetGrade,
  rippleDeleteClip,
  seek,
  selectedClip,
  selectedClips,
  selectionCount,
  setClipAnalysis,
  setClipLut,
  setGainCurve,
  setGradeCurve,
  setHsl,
  setKeyEase,
  setKeyHandle,
  setKeyframe,
  setLutMix,
  setMask,
  setReverse,
  setSpeedCurve,
  sourceTimeAt,
  setTextAnim,
  setTransition,
  setTransitionDuration,
  sortedMarkers,
  splitClipAtLocals,
  splitSelectedAtPlayhead,
  toggleHsl,
  ui,
  ungroupSelection,
} from "../project";
import { engine, seconds } from "../session";
import { analyzeStabilize, analyzeTrack, autoFrameKeys } from "../analysis/video";
import { decodeAssetAudio, detectBeats, detectSilence } from "../audio/analysis";
import type {
  BlendMode,
  Clip,
  ClipMask,
  CurvePoint,
  GradeCurves,
  KeyedProp,
  Keyframe,
  MaskKeyedProp,
  MaskKind,
  MaskShape,
  MatteBg,
  Project,
  ShapeStyle,
  TextAnimation,
  TextStyle,
  Track,
  TrackBox,
  TransitionKind,
  WmMode,
} from "../types";
import { RESOLUTIONS } from "../types";

const { success: alertSuccess, warning: alertWarning, error: alertError } = useAlert();

const clip = computed(() => selectedClip.value);
const isText = computed(() => clip.value?.kind === "text");
const isShape = computed(() => !!clip.value?.shape);
const isVisual = computed(() => clip.value?.kind === "video");
const hasAsset = computed(() => !!clip.value?.assetId);
const asset = computed(() => (clip.value?.assetId ? assetById(clip.value.assetId) : undefined));
/** 复合片段里有没有会出声的素材（含嵌套）：外层的音量和包络要靠它才谈得上 */
const compoundHasAudio = computed(() => {
  const c = clip.value;
  const comp = c?.compoundId ? compoundById(c.compoundId) : undefined;
  if (!comp) return false;
  const scan = (tracks: Track[]): boolean =>
    tracks.some(
      (t) =>
        !t.muted &&
        t.clips.some((k) => {
          if (k.freeze || k.reverse || k.audioDetached) return false;
          if (k.compoundId) {
            const inner = compoundById(k.compoundId);
            return !!inner && scan(inner.tracks);
          }
          return k.kind === "audio" || (!!k.assetId && !!assetById(k.assetId)?.hasAudio);
        })
    );
  return scan(comp.tracks);
});

/** 这一段有没有声音：音频轨一定有，视频看源文件有没有音轨；定格是静帧，没有声音 */
const hasAudio = computed(() => {
  const c = clip.value;
  if (!c) return false;
  if (c.freeze) return false;
  // 声音已经分离到音频轨：这一段本身不再出声，音量滑杆改了也没效果
  if (c.audioDetached) return false;
  if (c.compoundId) return compoundHasAudio.value;
  return c.kind === "audio" || (!!asset.value && asset.value.hasAudio);
});

/** 播放头在这一段里的位置（秒），关键帧按它打点 */
const localTime = computed(() => {
  const c = clip.value;
  if (!c) return 0;
  return Math.max(0, Math.min(c.duration, ui.playhead - c.start));
});

const maxFade = computed(() => Math.max(0.1, (clip.value?.duration ?? 1) / 2));

/** 变声只对真的有声音的片段开放 */
const canVoice = computed(() => {
  const c = clip.value;
  if (!c || c.freeze || c.compoundId || c.adjustment || c.kind === "text") return false;
  return c.kind === "audio" || !!asset.value?.hasAudio;
});

/* ---------------------------------------------------------- 替换素材 */

const replaceOpen = ref(false);
const replaceSearch = ref("");
const replaceCandidates = computed(() => {
  const c = clip.value;
  if (!c) return [];
  const wantAudio = c.kind === "audio";
  const q = replaceSearch.value.trim().toLowerCase();
  return assets
    .filter((a) => (a.kind === "audio") === wantAudio && a.id !== c.assetId && assetUsable(a))
    .filter((a) => !q || a.name.toLowerCase().includes(q));
});

function onReplace(a: { id: string }) {
  const c = clip.value;
  if (!c) return;
  const target = assets.find((x) => x.id === a.id);
  if (!target || !assetUsable(target)) return;
  if (!replaceClipAsset(c.id, target)) {
    alertError("这个素材和当前片段对不上（音频片段只能换音频）");
    return;
  }
  ui.selectedAssetId = target.id;
  replaceOpen.value = false;
  replaceSearch.value = "";
  alertSuccess(`已换成「${target.name}」，位置与属性都保留`);
}

/* ---------------------------------------------------------- 改片段 */

let commitTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleCommit() {
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = setTimeout(() => {
    commitTimer = null;
    commitCapture();
  }, 700);
}

// 收尾还压在 700ms 里就离开编辑器：先把这一步落栈，别把旧快照留到下一次打开
onBeforeUnmount(() => {
  if (!commitTimer) return;
  clearTimeout(commitTimer);
  commitTimer = null;
  commitCapture();
});

function sanitizeTiming(c: Clip, patch: Partial<Clip>): Partial<Clip> {
  const next = { ...patch };
  const a = c.assetId ? assetById(c.assetId) : undefined;
  const comp = c.compoundId ? compoundById(c.compoundId) : undefined;
  const sourceLength = comp ? compoundDuration(comp) : a && a.kind !== "image" ? a.duration : 0;
  const speed = Number.isFinite(next.speed) ? Math.max(0.05, Math.min(8, next.speed!)) : c.speed || 1;
  if (next.sourceIn !== undefined && Number.isFinite(next.sourceIn)) {
    const maxIn = sourceLength > 0 ? Math.max(0, sourceLength - clipSpan(c)) : Infinity;
    next.sourceIn = Math.max(0, Math.min(maxIn, next.sourceIn));
  }
  if (next.duration !== undefined || next.sourceIn !== undefined) {
    let maxDuration = c.kind === "text" || c.freeze ? 24 * 3600 : a?.kind === "image" ? 3600 : Infinity;
    if (sourceLength > 0) maxDuration = Math.min(maxDuration, Math.max(0.1, (sourceLength - (next.sourceIn ?? c.sourceIn)) / speed));
    const wanted = Number.isFinite(next.duration) ? next.duration! : c.duration;
    next.duration = Math.max(0.1, Math.min(maxDuration, wanted));
  }
  return next;
}

function edit(patch: Partial<Clip>) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  patchClip(c.id, sanitizeTiming(c, patch));
  scheduleCommit();
}

/** AI 人像抠像三种抠像互斥：开它就关掉泛洪和绿幕，并顺手把模型预热起来 */
function toggleAiMatte() {
  const c = clip.value;
  if (!c) return;
  if (c.aiMatte) {
    edit({ aiMatte: false });
    return;
  }
  edit({ aiMatte: true, autoMatte: false, chromaOn: false });
  if (personState.value !== "ready") void ensurePersonModel().catch(() => {});
}

function editText(patch: Partial<TextStyle>) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  patchText(c.id, patch);
  scheduleCommit();
}

/** 字体列表太长，按名字筛一遍；最近用过的字体单列在最上面 */
const fontQuery = ref("");
const recentFonts = computed(() =>
  recentTools.font.flatMap((r) => {
    const f = fontChoices.value.find((x) => x.family === r.id);
    return f ? [f] : [];
  }),
);
const fontGroupsFiltered = computed(() => {
  const q = fontQuery.value.trim().toLowerCase();
  if (!q) return fontGroups.value;
  return fontGroups.value
    .map((g) => ({ name: g.name, fonts: g.fonts.filter((f) => f.label.toLowerCase().includes(q) || f.family.toLowerCase().includes(q)) }))
    .filter((g) => g.fonts.length);
});
function onPickFont(family: string) {
  editText({ fontFamily: family });
  const f = fontChoices.value.find((x) => x.family === family);
  if (f) pushRecent("font", f.family, f.label, f.group || "常用");
}

function editAnim(patch: Partial<TextAnimation>) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setTextAnim(c.id, patch);
  scheduleCommit();
}

function editShape(patch: Partial<ShapeStyle>) {
  const c = clip.value;
  if (!c?.shape) return;
  captureOnce();
  patchShape(c.id, patch);
  scheduleCommit();
}

const num = (v: unknown, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const dbText = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;

/* ---------------------------------------------------------- 自定义字体 */

async function onImportFonts() {
  if (fontBusy.value) return;
  try {
    const { ok, failed } = await importCustomFonts();
    if (ok) alertSuccess(`已导入 ${ok} 个字体，在「字体」下拉里选`);
    if (failed.length) alertError(`这几个没导进来：${failed.join("；")}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入字体失败");
  }
}

async function onRemoveFont(id: string, label: string) {
  await removeCustomFont(id);
  alertSuccess(`已把「${label}」移出字体列表（你原来的字体文件不会被删）`);
}

/** 主音量：和顶栏那颗同口径，拉离 0 就自动解除静音 */
function setPreviewVolume(v: unknown) {
  ui.previewVolume = Math.max(0, Math.min(1, num(v, 1)));
  if (ui.previewVolume > 0) ui.previewMuted = false;
}

/* ---------------------------------------------------------- 智能抠像 / 画面分析 */

const MATTE_BG_OPTIONS: { id: MatteBg; label: string; hint: string }[] = [
  { id: "none", label: "透明", hint: "只抠掉背景，下面轨道的内容会露出来（画中画/换底图用）" },
  { id: "color", label: "纯色", hint: "用指定颜色垫在主体后面，证件照换底色那种" },
  { id: "blur", label: "虚化", hint: "把原背景模糊，主体保持清晰" },
];

/** 正在跑的分析：同时只跑一个，按钮按它禁用，避免连点卡死 */
const analyzing = ref<"" | "stab" | "track" | "beat" | "beatSplit" | "silence">("");
const beatGap = ref(0.28);
const silenceDb = ref(-38);
const silenceMin = ref(0.35);

const errText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

async function onAnalyzeStabilize() {
  const c = clip.value;
  const a = asset.value;
  if (!c || !a || analyzing.value) return;
  analyzing.value = "stab";
  try {
    const res = await analyzeStabilize(c, a);
    if (clip.value?.id !== c.id) return;
    if (!res) return alertError("取不到足够的画面，这一段分析不了（可能太短或解不出来）");
    setClipAnalysis(c.id, { stabPath: res.path, stabOn: true });
    alertSuccess(`防抖分析完成：${res.frames} 帧，已按 ${Math.round((c.stabStrength ?? 0.8) * 100)}% 强度开启`);
  } catch (e) {
    alertError(errText(e, "防抖分析失败"));
  } finally {
    analyzing.value = "";
  }
}

async function onAnalyzeTrack() {
  const c = clip.value;
  const a = asset.value;
  if (!c || !a || analyzing.value) return;
  analyzing.value = "track";
  try {
    const res = await analyzeTrack(c, a, c.trackBox);
    if (clip.value?.id !== c.id) return;
    if (!res) return alertError("取不到足够的画面，这一段跟踪不了");
    setClipAnalysis(c.id, { trackPath: res.path });
    alertSuccess(`主体跟踪完成：${res.frames} 帧，马赛克会跟着主体走`);
  } catch (e) {
    alertError(errText(e, "主体跟踪失败"));
  } finally {
    analyzing.value = "";
  }
}

function onAutoFrame() {
  const c = clip.value;
  const a = asset.value;
  if (!c || !a) return;
  const keys = autoFrameKeys(c, a, c.trackBox, c.trackPath, project.width, project.height);
  replaceKeyframes(c.id, keys);
  alertSuccess("已按主体自动构图：主体居中、放大到画面 60% 高");
}

function editBox(patch: Partial<TrackBox>) {
  const c = clip.value;
  if (!c) return;
  edit({ trackBox: { ...c.trackBox, ...patch } });
}

/** 解一次音频，节拍点/切分/静音三个入口共用 */
async function decodeForAnalysis(a = asset.value): Promise<AudioBuffer | null> {
  if (!a?.hasAudio) {
    alertError("这一段没有音轨，做不了节拍/静音分析");
    return null;
  }
  return await decodeAssetAudio(a);
}

/** 素材时间 → 片段内秒数；倒放时方向相反也要能对上 */
function toLocals(c: Clip, sourceTimes: number[]): number[] {
  const out: number[] = [];
  for (const t of sourceTimes) {
    const local = localAtSource(c, t);
    if (local !== null) out.push(local);
  }
  return out;
}

async function onBeat(kind: "marks" | "split") {
  const c = clip.value;
  if (!c || analyzing.value) return;
  analyzing.value = kind === "split" ? "beatSplit" : "beat";
  try {
    const buf = await decodeForAnalysis(asset.value);
    if (!buf || clip.value?.id !== c.id) return;
    const beats = detectBeats(buf, { minGap: beatGap.value });
    if (!beats.length) return alertWarning("没听出明显节拍，把「节拍间隔」调小一点再试");
    const locals = toLocals(c, beats);
    if (!locals.length) return alertWarning("节拍点都落在这一段用到的时间之外");
    if (kind === "split") {
      const id = c.id;
      const n = splitClipAtLocals(id, locals);
      if (n) alertSuccess(`已按 ${n} 个节拍点切开`);
      else alertWarning("节拍点离片段边界太近，没有可切的");
    } else {
      const n = addMarkersAt(locals.map((l) => c.start + l), "节拍");
      alertSuccess(`已在 ${n} 个节拍点打上标记`);
    }
  } catch (e) {
    alertError(errText(e, "节拍分析失败"));
  } finally {
    analyzing.value = "";
  }
}

async function onRemoveSilence() {
  const c = clip.value;
  if (!c || analyzing.value) return;
  analyzing.value = "silence";
  try {
    const buf = await decodeForAnalysis(asset.value);
    if (!buf || clip.value?.id !== c.id) return;
    const a = sourceTimeAt(c, 0);
    const b = sourceTimeAt(c, c.duration);
    const ranges = detectSilence(buf, {
      from: Math.min(a, b),
      to: Math.max(a, b),
      thresholdDb: silenceDb.value,
      minSilence: silenceMin.value,
    });
    if (!ranges.length) return alertWarning("没有检测到足够长的静音段，可以把阈值调高一点再试");
    const locals = ranges
      .map((r) => {
        const x = localAtSource(c, r.start);
        const y = localAtSource(c, r.end);
        return x === null || y === null ? null : { start: Math.min(x, y), end: Math.max(x, y) };
      })
      .filter((r): r is { start: number; end: number } => !!r);
    if (!locals.length) return alertWarning("静音段都落在这一段用到的时间之外");
    const res = removeSilenceRanges(c.id, locals);
    if (!res.removed) return alertWarning("静音段贴着片段边界，没法单独删除");
    alertSuccess(`已删掉 ${res.removed} 段静音，本轨后面的片段前移，省下 ${seconds(res.saved)}`);
  } catch (e) {
    alertError(errText(e, "静音分析失败"));
  } finally {
    analyzing.value = "";
  }
}

/** 变速：保持素材区间不变，时间线长度按倍速缩/伸（与 project.setSpeed 同口径） */
function applySpeed(value: number) {
  const c = clip.value;
  if (!c) return;
  const span = Math.max(0.05, c.duration * (c.speed || 1));
  const next = Math.min(4, Math.max(0.25, value));
  patchClip(c.id, sanitizeTiming(c, { speed: next, duration: Math.max(0.1, span / next) }));
}

function onSpeed(value: number) {
  captureOnce();
  applySpeed(value);
  scheduleCommit();
}

function onSpeedPreset(value: number) {
  captureOnce();
  applySpeed(value);
  commitCapture();
}

/* ---------------------------------------------------------- 定格 / 蒙版 */

function onFreeze() {
  const frozen = freezeAtPlayhead();
  if (frozen) alertSuccess(`已插入 ${FREEZE_DURATION} 秒定格`);
  else alertError("把播放头移到这一段里（要有画面），再点定格");
}

const MASK_KINDS: { id: MaskKind; label: string }[] = [
  { id: "none", label: "无" },
  { id: "rect", label: "矩形" },
  { id: "circle", label: "椭圆" },
  { id: "linear", label: "线性" },
];

function onMaskKind(id: MaskKind) {
  edit({ maskKind: id });
}

/* ---------------------------------------------------------- 叠加蒙版（多块 / 路径 / 画笔） */

const MASK_SHAPES: { id: MaskShape; label: string }[] = [
  { id: "rect", label: "矩形" },
  { id: "ellipse", label: "椭圆" },
  { id: "linear", label: "线性" },
  { id: "path", label: "自由路径" },
  { id: "brush", label: "画笔" },
];

const maskShapeLabels: Record<MaskShape, string> = {
  rect: "矩形",
  ellipse: "椭圆",
  linear: "线性",
  path: "自由路径",
  brush: "画笔",
};

/** 属性面板里正在调参数的那块蒙版；没选就是第一块 */
const maskSelId = ref("");
const editMask = computed(() => {
  const list = clip.value?.masks ?? [];
  return list.find((m) => m.id === maskSelId.value) ?? list[0] ?? null;
});

watch(
  () => clip.value?.id,
  () => {
    maskSelId.value = "";
  }
);

function onAddMask(shape: MaskShape) {
  const c = clip.value;
  if (!c) return;
  const id = addMask(c.id, shape);
  if (!id) {
    alertWarning(`一条片段最多叠 ${MAX_MASKS} 块蒙版`);
    return;
  }
  maskSelId.value = id;
  // 路径/画笔要直接在画布上落点，加完就进编辑
  if (shape === "path" || shape === "brush") {
    ui.maskEdit = id;
    ui.maskBrush = shape === "brush";
    ui.mosaicPaint = false;
    ui.erasePaint = false;
  }
}

function onPickMask(mask: ClipMask) {
  maskSelId.value = mask.id;
}

/** 画布上画这块：路径点一下加一个点，画笔按住拖 */
function onEditMaskOnCanvas(mask: ClipMask) {
  if (mask.shape !== "path" && mask.shape !== "brush") return;
  if (ui.maskEdit === mask.id) {
    ui.maskEdit = "";
    return;
  }
  maskSelId.value = mask.id;
  ui.maskEdit = mask.id;
  ui.maskBrush = mask.shape === "brush";
  ui.mosaicPaint = false;
  ui.erasePaint = false;
}

/** 手绘马赛克与蒙版画布编辑互斥：两层都盖在画布上，同时开指针会打架 */
function onToggleMosaicPaint() {
  const next = !ui.mosaicPaint;
  if (next) {
    ui.maskEdit = "";
    ui.erasePaint = false;
  }
  ui.mosaicPaint = next;
}

/** 智能消除同理：和蒙版/马赛克编辑互斥，一层画布上只留一支笔 */
function onToggleErasePaint() {
  const next = !ui.erasePaint;
  if (next) {
    ui.maskEdit = "";
    ui.mosaicPaint = false;
  }
  ui.erasePaint = next;
}

/* ---------------------------------------------------------- 去除水印 */

const WM_MODE_CHOICES: { id: WmMode; label: string; hint: string }[] = [
  { id: "blur", label: "模糊", hint: "把框里的画面糊掉，水印淡到看不清；背景细节也会一起糊" },
  { id: "mosaic", label: "马赛克", hint: "压成格子，能明显看出是刻意遮住的" },
  { id: "inpaint", label: "修复", hint: "拿四周像素往里补；纯色墙、天空、桌面最好，复杂纹理会糊" },
];

/** 去水印框选和画布上的其它拖动工具互斥 */
function onToggleWmEdit() {
  const next = !ui.wmEdit;
  if (next) {
    ui.maskEdit = "";
    ui.mosaicPaint = false;
    ui.erasePaint = false;
    ui.cropMode = false;
  }
  ui.wmEdit = next;
}

/** 水印跟踪：拿当前水印框当模板，逐帧找回它的位置 */
async function onTrackWatermark() {
  const c = clip.value;
  const a = asset.value;
  if (!c || !a || analyzing.value) return;
  analyzing.value = "track";
  try {
    const res = await analyzeTrack(c, a, c.wmBox);
    if (clip.value?.id !== c.id) return;
    if (!res) return alertError("取不到足够的画面，这一段跟踪不了");
    setClipAnalysis(c.id, { wmPath: res.path });
    alertSuccess(`水印跟踪完成：${res.frames} 帧，处理区域会跟着水印走`);
  } catch (e) {
    alertError(errText(e, "水印跟踪失败"));
  } finally {
    analyzing.value = "";
  }
}

function onResetWatermark() {
  const c = clip.value;
  if (!c) return;
  edit({ wmOn: false, wmPath: [], wmBox: { ...DEFAULT_WM_BOX }, wmStrength: 0.5, wmMode: "blur" });
}

function onMaskSlider(mask: ClipMask, patch: Partial<ClipMask>) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  // 这一刻已经有对应属性的关键帧时，拖滑杆同步改关键帧的值，画面才跟手
  const keys = { ...(mask.keys ?? {}) };
  let keyed = false;
  const eps = 1 / (project.fps * 2);
  for (const item of MASK_KEY_PROPS) {
    const v = patch[item.prop];
    if (typeof v !== "number") continue;
    const list = keys[item.prop];
    if (!list?.length) continue;
    const copy = list.map((k) => ({ ...k }));
    const hit = copy.find((k) => Math.abs(k.t - localTime.value) < eps);
    if (!hit) continue;
    hit.v = v;
    keys[item.prop] = copy;
    keyed = true;
  }
  patchMask(c.id, mask.id, keyed ? { ...patch, keys } : patch);
  scheduleCommit();
}

/* ---------------------------------------------------------- 叠加蒙版的关键帧 */

const MASK_KEY_PROPS: { prop: MaskKeyedProp; label: string }[] = [
  { prop: "x", label: "水平位置" },
  { prop: "y", label: "垂直位置" },
  { prop: "w", label: "宽" },
  { prop: "h", label: "高" },
  { prop: "rotate", label: "角度" },
  { prop: "feather", label: "羽化" },
  { prop: "expand", label: "扩展" },
];

/** 蒙版某一属性在这一刻的值：有关键帧就线性插值，否则用静态值 */
function maskValueAt(mask: ClipMask, prop: MaskKeyedProp, t: number): number {
  const base = Number(mask[prop] ?? 0);
  const list = mask.keys?.[prop];
  if (!list?.length) return base;
  if (t <= list[0].t) return list[0].v;
  const last = list[list.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 0; i < list.length - 1; i++) {
    const a = list[i];
    const b = list[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      return a.v + (b.v - a.v) * ((t - a.t) / span);
    }
  }
  return base;
}

function maskHasKeyAt(mask: ClipMask, prop: MaskKeyedProp, t: number): boolean {
  return (mask.keys?.[prop] ?? []).some((k) => Math.abs(k.t - t) < 1 / (project.fps * 2));
}

function maskKeyCount(mask: ClipMask): number {
  return MASK_KEY_PROPS.reduce((n, item) => n + (mask.keys?.[item.prop]?.length ?? 0), 0);
}

/** 在当前播放头给这块蒙版的某个属性打/删关键帧 */
function toggleMaskKey(mask: ClipMask, prop: MaskKeyedProp) {
  const c = clip.value;
  if (!c) return;
  const t = localTime.value;
  const eps = 1 / (project.fps * 2);
  const keys = { ...(mask.keys ?? {}) };
  const list = (keys[prop] ?? []).map((k) => ({ ...k }));
  const idx = list.findIndex((k) => Math.abs(k.t - t) < eps);
  captureOnce();
  if (idx >= 0) list.splice(idx, 1);
  else list.push({ t, v: maskValueAt(mask, prop, t), ease: "linear" });
  if (list.length) keys[prop] = list.sort((a, b) => a.t - b.t);
  else delete keys[prop];
  patchMask(c.id, mask.id, { keys });
  scheduleCommit();
}

function onMaskSwitch(mask: ClipMask, patch: Partial<ClipMask>) {
  const c = clip.value;
  if (!c) return;
  setMask(c.id, mask.id, patch);
}

function onRemoveMask(mask: ClipMask) {
  const c = clip.value;
  if (!c) return;
  if (ui.maskEdit === mask.id) ui.maskEdit = "";
  if (maskSelId.value === mask.id) maskSelId.value = "";
  removeMask(c.id, mask.id);
}

function onClearMasks() {
  const c = clip.value;
  if (!c) return;
  if (ui.maskEdit) ui.maskEdit = "";
  maskSelId.value = "";
  clearMasks(c.id);
}

/* ---------------------------------------------------------- 调色：LUT / 曲线 / HSL / 示波器 */

const luts = ref(allLuts());
const lutInput = ref<HTMLInputElement | null>(null);

function onLut(id: string) {
  const c = clip.value;
  if (!c) return;
  setClipLut(c.id, id);
}

function onLutFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const meta = importLut(String(reader.result ?? ""), file.name.replace(/\.cube$/i, ""));
    if (!meta) {
      alertError("这不是 3D .cube LUT（只认 3D，17~64 阶）");
      return;
    }
    luts.value = allLuts();
    const c = clip.value;
    if (c) setClipLut(c.id, meta.id);
    alertSuccess(`已导入并套用 LUT「${meta.name}」`);
  };
  reader.onerror = () => alertError("读不了这个文件");
  reader.readAsText(file);
}

function onLutMix(value: number) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setLutMix(c.id, Math.max(0, Math.min(1, value)));
  scheduleCommit();
}

function onGradeCurve(channel: keyof GradeCurves, points: CurvePoint[]) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setGradeCurve(c.id, channel, points);
  scheduleCommit();
}

function onHsl(patch: Partial<Clip["hsl"]>) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setHsl(c.id, patch);
  scheduleCommit();
}

function onHslToggle(on: boolean) {
  const c = clip.value;
  if (!c) return;
  toggleHsl(c.id, on);
}

function onResetGrade() {
  const c = clip.value;
  if (!c) return;
  resetGrade(c.id);
  alertSuccess("LUT、曲线和 HSL 二级调色都复位了");
}

/* ---------------------------------------------------------- 示波器 */

const showScopes = ref(false);
const scopeCanvas = ref<HTMLCanvasElement | null>(null);
let scopeTimer: ReturnType<typeof setTimeout> | null = null;

const GRADE_CURVES: { channel: keyof GradeCurves; label: string; color: string }[] = [
  { channel: "r", label: "红", color: "#ff6b6b" },
  { channel: "g", label: "绿", color: "#5ad07a" },
  { channel: "b", label: "蓝", color: "#6f8fe8" },
  { channel: "l", label: "亮度", color: "#e8e8f2" },
];

/**
 * 抓一帧当前画面算示波器：按 480 宽合成一张小图再采样，
 * 4K 工程也不必整幅扫一遍。只在面板展开时按需跑。
 */
function paintScopes() {
  const target = scopeCanvas.value;
  if (!target || !showScopes.value) return;
  const sources = engine.sourcesAt(ui.playhead);
  if (!sources.size) {
    drawScopes(target, null);
    return;
  }
  const k = 480 / Math.max(1, project.width);
  const off = document.createElement("canvas");
  off.width = Math.max(2, Math.round(project.width * k));
  off.height = Math.max(2, Math.round(project.height * k));
  const ctx = off.getContext("2d", { alpha: false });
  if (!ctx) return;
  drawFrame(ctx, ui.playhead, sources);
  drawScopes(target, off);
}

function scheduleScopes() {
  if (!showScopes.value) return;
  if (scopeTimer) clearTimeout(scopeTimer);
  scopeTimer = setTimeout(() => {
    scopeTimer = null;
    paintScopes();
  }, 220);
}

watch(showScopes, (on) => {
  if (on) nextTick(() => scheduleScopes());
});
watch(() => [ui.playhead, project.updatedAt, project.width, project.height], scheduleScopes);

onBeforeUnmount(() => {
  if (scopeTimer) clearTimeout(scopeTimer);
});

/* ---------------------------------------------------------- 慢动作补帧 */

const canSmooth = computed(() => {
  const c = clip.value;
  return !!c && c.kind === "video" && !!c.assetId && asset.value?.kind !== "image" && !c.compoundId && !c.adjustment;
});

/* ---------------------------------------------------------- 音频分离 / 处理 */

const canDetach = computed(() => {
  const c = clip.value;
  return !!c && isVisual.value && hasAsset.value && !c.compoundId && !c.freeze && !c.reverse && !c.audioDetached;
});

function onDetachAudio() {
  const c = clip.value;
  if (!c) return;
  if (!asset.value?.hasAudio) {
    alertWarning("这个素材本身没有音轨，没有可分离的声音");
    return;
  }
  if (detachAudio(c.id)) alertSuccess("已把声音分离到音频轨；视频这一段以后不出声，音量/淡入淡出改在音频轨上那段调");
  else alertError("分离不了这一段，可能已经分离过或这段是倒放/定格");
}

const eqHint = computed(() => audioEqById(clip.value?.eq ?? "none").hint);

/* ---------------------------------------------------------- 关键帧 */

/**
 * 能打关键帧的属性。除了位置/缩放/旋转/不透明度，裁剪四边、蒙版宽高与位置、
 * 调色滑条和暗角也都能动；这些量渲染时逐帧 sampleProp 采样，框与画面一起变。
 */
const KEY_GROUPS: {
  title: string;
  scope: "all" | "asset" | "color";
  props: { prop: KeyedProp; label: string }[];
}[] = [
  {
    title: "画面变换",
    scope: "all",
    props: [
      { prop: "x", label: "水平位置" },
      { prop: "y", label: "垂直位置" },
      { prop: "scale", label: "缩放" },
      { prop: "rotate", label: "旋转" },
      { prop: "opacity", label: "不透明度" },
    ],
  },
  {
    title: "裁剪",
    scope: "asset",
    props: [
      { prop: "cropL", label: "左边裁掉" },
      { prop: "cropT", label: "上边裁掉" },
      { prop: "cropR", label: "右边裁掉" },
      { prop: "cropB", label: "下边裁掉" },
    ],
  },
  {
    title: "蒙版",
    scope: "asset",
    props: [
      { prop: "maskW", label: "蒙版宽" },
      { prop: "maskH", label: "蒙版高" },
      { prop: "maskX", label: "蒙版水平位置" },
      { prop: "maskY", label: "蒙版垂直位置" },
    ],
  },
  {
    title: "调色",
    scope: "color",
    props: [
      { prop: "brightness", label: "亮度" },
      { prop: "contrast", label: "对比度" },
      { prop: "saturation", label: "饱和度" },
      { prop: "hue", label: "色相" },
      { prop: "blur", label: "模糊" },
      { prop: "vignette", label: "暗角" },
    ],
  },
];

/** 裁剪/蒙版只对真画面（视频/图片）有意义，调色对文字不适用；调整层没有自己的画面，位置/缩放开关键帧没意义 */
const keyGroups = computed(() =>
  KEY_GROUPS.filter((g) => {
    if (g.scope === "asset") return isVisual.value && hasAsset.value;
    if (g.scope === "color") return !isText.value;
    if (clip.value?.adjustment) return false;
    return true;
  })
);

const EASES: { value: Keyframe["ease"]; label: string }[] = [
  { value: "linear", label: "匀速" },
  { value: "ease", label: "缓入缓出" },
  { value: "easeIn", label: "慢起" },
  { value: "easeOut", label: "慢收" },
  { value: "bezier", label: "自定义" },
];

/** 关键帧属性 → 中文名，自定义缓动的标题上要用 */
const PROP_LABELS: Record<string, string> = {};
for (const group of KEY_GROUPS) for (const item of group.props) PROP_LABELS[item.prop] = item.label;

function keyCount(c: Clip | null): number {
  if (!c) return 0;
  return KEY_GROUPS.reduce(
    (n, g) => n + g.props.reduce((m, p) => m + (c.keys[p.prop]?.length ?? 0), 0),
    0
  );
}

function toggleKey(prop: KeyedProp) {
  const c = clip.value;
  if (!c) return;
  if (hasKeyAt(c, prop, localTime.value)) removeKeyframe(c.id, prop, localTime.value);
  else setKeyframe(c.id, prop, localTime.value);
}

/** 正在调自定义缓动的是哪条属性；切了播放头或换了属性就自动收起 */
const bezierProp = ref<KeyedProp | "">("");

const bezierKey = computed(() => {
  const c = clip.value;
  const prop = bezierProp.value;
  if (!c || !prop) return null;
  const key = (c.keys[prop] ?? []).find((x) => Math.abs(x.t - localTime.value) < 1 / (project.fps * 2));
  return key && key.ease === "bezier" ? { prop, key } : null;
});

function onEase(prop: KeyedProp, value: string) {
  const c = clip.value;
  if (!c) return;
  mutate(() => setKeyEase(c.id, prop, localTime.value, value as Keyframe["ease"]));
  if (value === "bezier") bezierProp.value = prop;
}

function onEaseHandle(value: [number, number, number, number]) {
  const c = clip.value;
  const target = bezierKey.value;
  if (!c || !target) return;
  captureOnce();
  setKeyHandle(c.id, target.prop, localTime.value, value);
  scheduleCommit();
}

/* ---------------------------------------------------------- 转场 / 调色 */

function onTransition(value: string) {
  const c = clip.value;
  if (!c) return;
  if (value === "none") {
    setTransition(c.id, "none");
    return;
  }
  const found = findClip(c.id);
  const hasPrev = !!found && found.track.clips.some((x) => x.id !== c.id && x.start + x.duration <= c.start + 0.001);
  if (!hasPrev) {
    alertWarning("这一段前面没有别的片段，转场接不上");
    return;
  }
  setTransition(c.id, value as TransitionKind);
}

function onTransitionDuration(value: number) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setTransitionDuration(c.id, value);
  scheduleCommit();
}

function applyAdjust(preset: (typeof ADJUST_PRESETS)[number]) {
  edit({
    brightness: preset.brightness,
    contrast: preset.contrast,
    saturation: preset.saturation,
    hue: preset.hue,
    blur: preset.blur,
    vignette: preset.vignette,
  });
}

/* ---------------------------------------------------------- 操作 */

function onSplit() {
  if (splitSelectedAtPlayhead()) alertSuccess("已从播放头切成两段");
  else alertError("播放头不在这段里面，先把播放头移到要切的位置");
}

function onDuplicate() {
  if (duplicateSelected()) alertSuccess("已复制到这一段后面");
  else alertError("没有选中的片段");
}

function onCopy() {
  if (copySelected()) alertSuccess("已拷贝这一段，Ctrl+V 粘到播放头");
  else alertWarning("先在时间线上选一段");
}

function onPaste() {
  const pasted = pasteClip();
  if (pasted) alertSuccess(`已粘贴到 ${seconds(pasted.start)}`);
  else alertWarning("剪贴板里还没有片段");
}

function onCopyAttrs() {
  if (copyAttrs()) alertSuccess("已复制这一段的调色/特效/变换等属性");
  else alertWarning("先在时间线上选一段");
}

function onPasteAttrs() {
  if (pasteAttrs()) alertSuccess("属性已套到这一段");
  else alertWarning("还没复制过属性，先选一段点「复制属性」");
}

function onRippleDelete() {
  const c = clip.value;
  if (c && rippleDeleteClip(c.id)) alertSuccess("已删掉这一段，后面的片段前移补齐");
}

function onDelete() {
  if (removeSelected()) alertSuccess("已删掉这一段");
}

/* ---------------------------------------------------------- 裁剪 / 混合 */

const CROP_RATIOS = [
  { id: "free", label: "自由" },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "9:16", label: "9:16", ratio: 9 / 16 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "3:4", label: "3:4", ratio: 3 / 4 },
];

const cropKey = (edge: "cropL" | "cropT" | "cropR" | "cropB") => Math.round((clip.value?.[edge] ?? 0) * 100);

/** 单边裁剪 0~45%，左右（上下）加起来不超过 90%，别把画面裁成负的 */
function onCrop(edge: "cropL" | "cropT" | "cropR" | "cropB", percent: number) {
  const c = clip.value;
  if (!c) return;
  const pair = edge === "cropL" || edge === "cropR" ? (edge === "cropL" ? c.cropR : c.cropL) : edge === "cropT" ? c.cropB : c.cropT;
  const value = Math.min(0.45, Math.max(0, 0.9 - pair), Math.max(0, percent / 100));
  const patch: Partial<Clip> = {};
  patch[edge] = value;
  edit(patch);
}

/** 按目标宽高比从源画面正中裁一块；裁完再用缩放/填充方式摆到画布上 */
function onCropRatio(ratio?: number) {
  const c = clip.value;
  if (!c) return;
  if (!ratio) {
    edit({ cropL: 0, cropT: 0, cropR: 0, cropB: 0 });
    return;
  }
  const a = asset.value;
  if (!a?.width || !a?.height) {
    alertWarning("读不到这个素材的尺寸，先用下面四条滑杆裁");
    return;
  }
  const src = a.width / a.height;
  if (src > ratio) {
    const keep = ratio / src;
    edit({ cropL: (1 - keep) / 2, cropR: (1 - keep) / 2, cropT: 0, cropB: 0 });
  } else if (src < ratio) {
    const keep = src / ratio;
    edit({ cropT: (1 - keep) / 2, cropB: (1 - keep) / 2, cropL: 0, cropR: 0 });
  } else {
    edit({ cropL: 0, cropT: 0, cropR: 0, cropB: 0 });
  }
}

/* ---------------------------------------------------------- 工程设置 */

const FPS_OPTIONS = [24, 25, 30, 50, 60];

function patchProject(patch: Partial<Project>) {
  mutate(() => Object.assign(project, patch));
}

/** 拖滑杆用：一串改动合成一步撤销，和片段的 edit 一个口径 */
function editProject(patch: Partial<Project>) {
  captureOnce();
  Object.assign(project, patch);
  scheduleCommit();
}

const resolutionValue = computed(() => `${project.width}x${project.height}`);

/** 预设之外用户可能改过尺寸，那也要能在下拉里看到当前值 */
const resolutionOptions = computed(() => {
  const list = RESOLUTIONS.map((r) => ({ value: `${r.width}x${r.height}`, label: `${r.label} ${r.width}×${r.height}` }));
  return list.some((o) => o.value === resolutionValue.value)
    ? list
    : [{ value: resolutionValue.value, label: `当前 ${project.width}×${project.height}` }, ...list];
});

/**
 * 换画布尺寸不动已有片段的数值：位置本来就是比例值，会自己跟着走。
 * 但字号与模糊是按 1080 高等比换算的，高度一变看起来就不同——提醒一句，不偷偷改用户的数。
 */
function onResolution(value: string) {
  const [w, h] = value.split("x").map((n) => num(n));
  if (!w || !h) return;
  const heightChanged = project.height !== h;
  const hasClips = project.tracks.some((t) => t.clips.length);
  patchProject({ width: w, height: h });
  if (heightChanged && hasClips) {
    alertWarning("画布高度变了：文字字号和模糊是按 1080 高等比换算的，看起来会和原来不一样");
  }
}

const aligns: { value: "left" | "center" | "right"; icon: string; label: string }[] = [
  { value: "left", icon: "mdi-format-align-left", label: "左对齐" },
  { value: "center", icon: "mdi-format-align-center", label: "居中" },
  { value: "right", icon: "mdi-format-align-right", label: "右对齐" },
];

const speedPresets = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/* ---------------------------------------------------------- 倒放 / 速度曲线 / 包络 */

const hasSpeedCurve = computed(() => !!clip.value?.speedKeys?.length);
const hasGain = computed(() => !!clip.value?.gainKeys?.length);

const SPEED_CURVES: { id: string; label: string; points: CurvePoint[] | null }[] = [
  { id: "off", label: "匀速", points: null },
  { id: "rampUp", label: "慢起加速", points: [{ x: 0, v: 0.5 }, { x: 1, v: 2 }] },
  { id: "rampDown", label: "快到慢", points: [{ x: 0, v: 2 }, { x: 1, v: 0.5 }] },
  { id: "slowMiddle", label: "中段慢放", points: [{ x: 0, v: 1 }, { x: 0.35, v: 0.4 }, { x: 0.65, v: 0.4 }, { x: 1, v: 1 }] },
];

function onSpeedCurve(points: CurvePoint[]) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setSpeedCurve(c.id, points);
  scheduleCommit();
}

function onSpeedCurvePreset(points: CurvePoint[] | null) {
  const c = clip.value;
  if (!c) return;
  setSpeedCurve(c.id, points);
}

/** 「自定义」：先按当前倍速铺一条直线，曲线编辑器一出来就能拖 */
function onCustomSpeedCurve() {
  const c = clip.value;
  if (!c || hasSpeedCurve.value) return;
  setSpeedCurve(c.id, [
    { x: 0, v: c.speed },
    { x: 1, v: c.speed },
  ]);
}

function onGainCurve(points: CurvePoint[]) {
  const c = clip.value;
  if (!c) return;
  captureOnce();
  setGainCurve(c.id, points);
  scheduleCommit();
}

const GAIN_PRESETS: { label: string; points: CurvePoint[] }[] = [
  { label: "淡入", points: [{ x: 0, v: 0 }, { x: 1, v: 1 }] },
  { label: "淡出", points: [{ x: 0, v: 1 }, { x: 1, v: 0 }] },
  { label: "中段轻", points: [{ x: 0, v: 1 }, { x: 0.5, v: 0.35 }, { x: 1, v: 1 }] },
];

function onGainPreset(points: CurvePoint[]) {
  const c = clip.value;
  if (!c) return;
  setGainCurve(c.id, points);
}

/** 「自定义」：先在 100% 上铺一条直线 */
function onCustomGain() {
  const c = clip.value;
  if (!c || hasGain.value) return;
  onGainCurve([
    { x: 0, v: 1 },
    { x: 1, v: 1 },
  ]);
}

function onReverse(next: boolean) {
  const c = clip.value;
  if (!c) return;
  setReverse(c.id, next);
  if (next) alertSuccess("这一段倒放；倒放片段不带声音");
}

/* ---------------------------------------------------------- 多选 / 编组 / 复合 */

function onGroup() {
  if (groupSelection()) alertSuccess(`已把 ${selectionCount.value} 段编成一组；以后点其中任一段就是整组`);
  else alertWarning("至少要选两段才能编组");
}

function onUngroup() {
  if (ungroupSelection()) alertSuccess("已拆开编组");
}

function onCompound() {
  const made = createCompound();
  if (made) alertSuccess("已合成复合片段；双击进去编辑暂未开放，需要时用「拆开」还原");
  else alertWarning("至少选两段才能合成");
}

function onDissolve() {
  const c = clip.value;
  if (!c?.compoundId) return;
  if (dissolveCompound(c.id)) alertSuccess("已拆开复合片段，内部片段铺回时间线");
  else alertError("拆不开这一段");
}

const compoundName = computed(() => {
  const id = clip.value?.compoundId;
  return id ? compoundById(id)?.name ?? "复合片段" : "";
});

/* ---------------------------------------------------------- 工程：标记 / ducking */

function onAddMarker() {
  const m = addMarker();
  alertSuccess(`已在 ${seconds(m.time)} 打了一个标记「${m.label}」`);
}

function onDeleteMarker(id: string) {
  removeMarker(id);
}

function onRenameMarker(id: string, value: string) {
  renameMarker(id, value);
}

function onSeekMarker(time: number) {
  seek(time);
}

function editDucking(patch: Partial<Project["ducking"]>) {
  captureOnce();
  Object.assign(project.ducking, patch);
  scheduleCommit();
}


const transitionValue = computed(() => clip.value?.transition?.type ?? "none");
</script>

<template>
  <div class="inspector">
    <!-- 没选中片段：改工程本身 -->
    <template v-if="!clip">
      <div class="ins-head">
        <v-icon icon="mdi-cog-outline" size="15"></v-icon>
        <span>工程设置</span>
      </div>
      <div class="ins-body">
        <!-- <p class="ins-tip">在时间线上点一段就能改它的属性。下面是这条工程本身的设置。</p> -->

        <div class="field proj-row">
          <label>工程名</label>
          <input
            class="text-input"
            type="text"
            :value="project.name"
            @change="patchProject({ name: ($event.target as HTMLInputElement).value || '未命名剪辑' })"
          />
        </div>

        <div class="field proj-row">
          <label>画布尺寸</label>
          <select class="select" :value="resolutionValue" @change="onResolution(($event.target as HTMLSelectElement).value)">
            <option v-for="r in resolutionOptions" :key="r.value" :value="r.value">{{ r.label }}</option>
          </select>
        </div>

        <div class="field proj-row">
          <label>帧率</label>
          <select class="select" :value="project.fps" @change="patchProject({ fps: num(($event.target as HTMLSelectElement).value, 30) })">
            <option v-for="f in FPS_OPTIONS" :key="f" :value="f">{{ f }} fps</option>
          </select>
        </div>

        <div class="field proj-row">
          <label>空白处底色</label>
          <div class="color-row">
            <input type="color" :value="project.background" @input="patchProject({ background: ($event.target as HTMLInputElement).value })" />
            <span class="color-val">{{ project.background }}</span>
          </div>
        </div>

        <div class="field proj-row">
          <label>空白处填充</label>
          <div class="seg">
            <button
              type="button"
              class="seg-btn"
              :class="{ on: project.backgroundFill === 'color' }"
              @click="patchProject({ backgroundFill: 'color' })"
            >
              纯色
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ on: project.backgroundFill === 'blur' }"
              title="拿最下面那层画面铺满画布再模糊，竖屏里放横屏素材不会两边发黑"
              @click="patchProject({ backgroundFill: 'blur' })"
            >
              模糊铺满
            </button>
          </div>
        </div>

        <div v-if="project.backgroundFill === 'blur'" class="field proj-row">
          <label>模糊强度 {{ project.backgroundBlur }}</label>
          <input
            class="range"
            type="range"
            min="0"
            max="60"
            step="1"
            :value="project.backgroundBlur"
            @input="editProject({ backgroundBlur: num(($event.target as HTMLInputElement).value, 24) })"
          />
        </div>

        <div class="field proj-row">
          <label>预览音量 {{ Math.round(ui.previewVolume * 100) }}%</label>
          <input
            class="range"
            type="range"
            min="0"
            max="1"
            step="0.05"
            :value="ui.previewVolume"
            @input="setPreviewVolume(($event.target as HTMLInputElement).value)"
          />
        </div>

        <!-- 音频 ducking -->
        <section class="sec">
          <h5>音频闪避（ducking）</h5>
          <p class="sec-note">
            有人说话时把音频轨上的音乐压下去，人声结束后慢慢回来。只压音频轨，视频原声不压。
          </p>
          <div class="chips">
            <button
              type="button"
              class="chip"
              :class="{ on: project.ducking.enabled }"
              @click="editDucking({ enabled: !project.ducking.enabled })"
            >
              <v-icon :icon="project.ducking.enabled ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ project.ducking.enabled ? "已开启" : "关闭" }}
            </button>
          </div>
          <template v-if="project.ducking.enabled">
            <div class="field">
              <label>压低到 {{ Math.round((1 - project.ducking.amount) * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0.05"
                max="0.95"
                step="0.05"
                :value="project.ducking.amount"
                @input="editDucking({ amount: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
            <div class="field">
              <label>进出过渡 {{ project.ducking.ramp.toFixed(2) }}s</label>
              <input
                class="range"
                type="range"
                min="0.05"
                max="1.5"
                step="0.05"
                :value="project.ducking.ramp"
                @input="editDucking({ ramp: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
          </template>
        </section>

        <!-- 音频接缝 -->
        <section class="sec">
          <h5>音频接缝自动淡化</h5>
          <p class="sec-note">
            首尾相接的两段声音在接缝处各自动淡 0.12 秒，避免「咔」一下；预览和导出都按同一份包络。
          </p>
          <div class="chips">
            <button
              type="button"
              class="chip"
              :class="{ on: project.autoCrossfade }"
              @click="patchProject({ autoCrossfade: !project.autoCrossfade })"
            >
              <v-icon :icon="project.autoCrossfade ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ project.autoCrossfade ? "已开启" : "关闭" }}
            </button>
          </div>
        </section>

        <!-- 标记点 -->
        <section class="sec">
          <h5>
            标记点
            <em v-if="project.markers.length">{{ project.markers.length }} 个</em>
          </h5>
          <p class="sec-note">标记点挂在时间轴上，快捷键 M 在播放头处打一个；双击时间轴上的旗子可以改名。</p>
          <div class="chips">
            <button type="button" class="chip" @click="onAddMarker">
              <v-icon icon="mdi-flag-plus-outline" size="14"></v-icon> 在播放头打点
            </button>
          </div>
          <div v-if="sortedMarkers.length" class="marker-list">
            <div v-for="m in sortedMarkers" :key="m.id" class="marker-row">
              <button type="button" class="marker-time" title="跳到这个标记" @click="onSeekMarker(m.time)">
                {{ seconds(m.time) }}
              </button>
              <input
                class="marker-label"
                type="text"
                :value="m.label"
                @change="onRenameMarker(m.id, ($event.target as HTMLInputElement).value)"
              />
              <button type="button" class="marker-del" title="删掉这个标记" @click="onDeleteMarker(m.id)">
                <v-icon icon="mdi-close" size="13"></v-icon>
              </button>
            </div>
          </div>
          <p v-else class="sec-note">还没有标记点。</p>
        </section>
      </div>
    </template>

    <!-- 多选：只给整组操作，不把单段属性混进来 -->
    <template v-else-if="selectionCount > 1">
      <div class="ins-head">
        <v-icon icon="mdi-select-group" size="15"></v-icon>
        <span>选中了 {{ selectionCount }} 段</span>
        <button type="button" class="ins-close" title="取消选中" @click="clearSelection">
          <v-icon icon="mdi-close" size="14"></v-icon>
        </button>
      </div>
      <div class="ins-body">
        <p class="ins-tip">
          多选时整组一起拖动、复制、删除。要改单段的属性，按住 Ctrl 再点一次取消其余选中。
        </p>
        <div class="chips">
          <button type="button" class="chip" @click="onGroup">
            <v-icon icon="mdi-group" size="14"></v-icon> 编成一组
          </button>
          <button type="button" class="chip" @click="onUngroup">
            <v-icon icon="mdi-ungroup" size="14"></v-icon> 取消编组
          </button>
          <button type="button" class="chip" title="把选中的几段合成一个片段，时间线上只留一段" @click="onCompound">
            <v-icon icon="mdi-package-variant-closed" size="14"></v-icon> 合成复合片段
          </button>
        </div>
        <div class="chips">
          <button type="button" class="chip" @click="onSplit">
            <v-icon icon="mdi-content-cut" size="14"></v-icon> 分割
          </button>
          <button type="button" class="chip" @click="onDuplicate">
            <v-icon icon="mdi-content-copy" size="14"></v-icon> 复制
          </button>
          <button type="button" class="chip" @click="onCopy">
            <v-icon icon="mdi-content-duplicate" size="14"></v-icon> 拷贝
          </button>
          <button type="button" class="chip" :disabled="!hasClipboard" @click="onPaste">
            <v-icon icon="mdi-content-paste" size="14"></v-icon> 粘贴
          </button>
          <button type="button" class="chip danger" @click="onDelete">
            <v-icon icon="mdi-delete-outline" size="14"></v-icon> 删除
          </button>
        </div>
        <section class="sec">
          <h5>选中的片段</h5>
          <p class="sec-note">
            {{ selectedClips.map((c) => seconds(c.start)).join("、") }}
          </p>
        </section>
      </div>
    </template>

    <template v-else>
      <div class="ins-head">
        <v-icon
          :icon="
            clip.adjustment
              ? 'mdi-tune-variant'
              : clip.compoundId
                ? 'mdi-package-variant-closed'
                : isText
                  ? clip.sticker
                    ? 'mdi-emoticon-outline'
                    : 'mdi-format-text'
                  : hasAsset
                    ? 'mdi-filmstrip'
                    : 'mdi-alert-outline'
          "
          size="15"
        ></v-icon>
        <span>{{
          clip.adjustment
            ? "调整层"
            : clip.compoundId
              ? compoundName
              : isText
                ? clip.sticker
                  ? "贴纸"
                  : "文字片段"
                : "片段属性"
        }}</span>
        <button type="button" class="ins-close" title="取消选中" @click="clearSelection">
          <v-icon icon="mdi-close" size="14"></v-icon>
        </button>
      </div>

      <div class="ins-body">
        <p v-if="clip.adjustment" class="sec-note" style="margin: 0 0 8px">
          调整层本身没有画面，只把下面所有层叠好的结果整体过一遍调色（LUT / 曲线 / HSL / 亮度等）。拉长这一段的时长就覆盖更长的区间。
        </p>

        <!-- 时间 -->
        <section class="sec">
          <h5>时间</h5>
          <div class="grid2">
            <div class="field">
              <label>起点</label>
              <input
                class="num-input"
                type="number"
                step="0.1"
                min="0"
                :value="clip.start.toFixed(2)"
                @change="edit({ start: Math.max(0, num(($event.target as HTMLInputElement).value)) })"
              />
            </div>
            <div class="field">
              <label>时长</label>
              <input
                class="num-input"
                type="number"
                step="0.1"
                min="0.1"
                :value="clip.duration.toFixed(2)"
                @change="edit({ duration: Math.max(0.1, num(($event.target as HTMLInputElement).value, 1)) })"
              />
            </div>
          </div>
          <p class="sec-note">时长 {{ seconds(clip.duration) }}；起点到 {{ seconds(clip.start) }}</p>
          <div v-if="hasAsset" class="field">
            <label>素材入点</label>
            <input
              class="num-input"
              type="number"
              step="0.1"
              min="0"
              :value="clip.sourceIn.toFixed(2)"
              @change="edit({ sourceIn: Math.max(0, num(($event.target as HTMLInputElement).value)) })"
            />
          </div>
          <div v-if="hasAsset && !clip.compoundId && !clip.adjustment" class="field">
            <label>素材</label>
            <div class="replace-row">
              <span class="replace-name" :title="asset?.name">{{ asset?.name || "（找不到这个素材）" }}</span>
              <button type="button" class="chip" @click="replaceOpen = !replaceOpen">
                <v-icon icon="mdi-swap-horizontal" size="14"></v-icon> 替换
              </button>
            </div>
            <div v-if="replaceOpen" class="replace-box">
              <input v-model="replaceSearch" class="replace-search" type="text" placeholder="搜索素材名" />
              <div class="replace-list">
                <button v-for="a in replaceCandidates" :key="a.id" type="button" class="replace-item" @click="onReplace(a)">
                  {{ a.name }}
                </button>
                <p v-if="!replaceCandidates.length" class="replace-empty">素材库里没有同类素材可换</p>
              </div>
              <p class="replace-note">只换素材，位置、时长、裁剪、滤镜与关键帧都留着；新素材更短时这一段会跟着收短。</p>
            </div>
          </div>
          <p v-if="clip.freeze" class="sec-note">定格静帧：画面停在入点这一帧，不带声音。</p>
          <div class="chips">
            <button type="button" class="chip" title="在播放头处切开 (S)" @click="onSplit">
              <v-icon icon="mdi-content-cut" size="14"></v-icon> 分割
            </button>
            <button type="button" class="chip" title="复制一份接在这一段后面 (Ctrl+D)" @click="onDuplicate">
              <v-icon icon="mdi-content-copy" size="14"></v-icon> 复制一份
            </button>
            <button type="button" class="chip" title="拷贝到剪贴板 (Ctrl+C)" @click="onCopy">
              <v-icon icon="mdi-content-duplicate" size="14"></v-icon> 拷贝
            </button>
            <button
              type="button"
              class="chip"
              :disabled="!hasClipboard"
              title="粘贴到播放头 (Ctrl+V)"
              @click="onPaste"
            >
              <v-icon icon="mdi-content-paste" size="14"></v-icon> 粘贴
            </button>
            <button
              type="button"
              class="chip"
              title="只复制画面/声音属性：变换、调色、特效、蒙版、抠像、音频处理与进出场动画 (Ctrl+Alt+C)"
              @click="onCopyAttrs"
            >
              <v-icon icon="mdi-content-copy" size="14"></v-icon> 复制属性
            </button>
            <button
              type="button"
              class="chip"
              :disabled="!hasAttrClipboard"
              title="把复制过的属性套到这一段，不动物料、位置和时长 (Ctrl+Alt+V)"
              @click="onPasteAttrs"
            >
              <v-icon icon="mdi-format-paint" size="14"></v-icon> 粘贴属性
            </button>
            <button type="button" class="chip danger" title="删掉这一段 (Del)" @click="onDelete">
              <v-icon icon="mdi-delete-outline" size="14"></v-icon> 删除
            </button>
            <button
              type="button"
              class="chip danger"
              title="删掉这一段，后面的片段前移补齐空档 (Shift+Del)"
              @click="onRippleDelete"
            >
              <v-icon icon="mdi-delete-sweep-outline" size="14"></v-icon> 波纹删除
            </button>
            <button
              v-if="isVisual && hasAsset && asset?.kind !== 'image' && !clip.freeze"
              type="button"
              class="chip accent"
              title="把播放头这一帧定格成 3 秒静帧，本轨后面的片段整体后移"
              @click="onFreeze"
            >
              <v-icon icon="mdi-camera" size="14"></v-icon> 定格 {{ FREEZE_DURATION }} 秒
            </button>
            <button v-if="clip.freeze" type="button" class="chip on" title="恢复成会动的画面" @click="edit({ freeze: false })">
              <v-icon icon="mdi-play-circle-outline" size="14"></v-icon> 取消定格
            </button>
          </div>
        </section>

        <!-- 进出场动画：只对画面片段有意义，文字层有自己的文字动画 -->
        <section v-if="isVisual && !clip.adjustment" class="sec">
          <h5>进出场动画</h5>
          <div class="field">
            <label>入场</label>
            <div class="chips" style="margin-top: 0">
              <button
                v-for="a in CLIP_IN_ANIMS"
                :key="a.id"
                type="button"
                class="chip"
                :class="{ on: (clip.animIn || 'none') === a.id }"
                @click="edit({ animIn: a.id })"
              >
                {{ a.name }}
              </button>
            </div>
          </div>
          <div class="field">
            <label>出场</label>
            <div class="chips" style="margin-top: 0">
              <button
                v-for="a in CLIP_OUT_ANIMS"
                :key="a.id"
                type="button"
                class="chip"
                :class="{ on: (clip.animOut || 'none') === a.id }"
                @click="edit({ animOut: a.id })"
              >
                {{ a.name }}
              </button>
            </div>
          </div>
          <div class="field">
            <label>动画时长 {{ clip.animDuration.toFixed(1) }}s</label>
            <input
              class="range"
              type="range"
              min="0.1"
              max="2"
              step="0.1"
              :value="clip.animDuration"
              @input="edit({ animDuration: num(($event.target as HTMLInputElement).value, 0.4) })"
            />
          </div>
          <p class="sec-note">入场从片段开头、出场到片段结尾各占这么久；预览和导出一致。</p>
        </section>

        <!-- 声音与速度 -->
        <section v-if="!isText && !clip.freeze && !clip.adjustment" class="sec">
          <h5>
            速度与声音
            <em v-if="hasSpeedCurve">曲线变速</em>
            <em v-if="clip.reverse">倒放</em>
          </h5>

          <div v-if="isVisual && hasAsset && asset?.kind !== 'image' && !clip.compoundId" class="chips" style="margin-top: 0; margin-bottom: 7px">
            <button
              type="button"
              class="chip"
              :class="{ on: clip.reverse }"
              title="倒着放；倒放片段预览和导出都不出声"
              @click="onReverse(!clip.reverse)"
            >
              <v-icon icon="mdi-rewind-outline" size="14"></v-icon> 倒放
            </button>
            <button
              v-if="canDetach"
              type="button"
              class="chip"
              title="把这一段的声音挪到单独的音频轨，视频和声音以后分开调、分开删"
              @click="onDetachAudio"
            >
              <v-icon icon="mdi-content-duplicate" size="14"></v-icon> 分离音频
            </button>
            <button
              v-if="canSmooth"
              type="button"
              class="chip"
              :class="{ on: clip.smooth }"
              title="导出时把相邻两帧各叠一半；0.25~0.5 倍速慢动作不再一顿一顿（预览里看不到这个效果）"
              @click="edit({ smooth: !clip.smooth })"
            >
              <v-icon icon="mdi-motion" size="14"></v-icon> 慢动作补帧
            </button>
          </div>

          <p v-if="clip.reverse && hasAudio" class="sec-note">
            这一段倒放：预览和导出都不带声音；想保留声音可以先「分离音频」再单独处理。
          </p>

          <p v-if="clip.compoundId" class="sec-note">
            复合片段按内部时间线整体变速、淡化：这里的倍速、淡入淡出和音量包络会作用到里面所有素材；降噪、EQ 和变声仍要拆开后在内部片段上改。
          </p>

          <div class="field">
            <div class="chips" style="margin-top: 0">
              <button
                v-for="c in SPEED_CURVES"
                :key="c.id"
                type="button"
                class="chip"
                :class="{ on: c.points ? false : !hasSpeedCurve }"
                @click="onSpeedCurvePreset(c.points)"
              >
                {{ c.label }}
              </button>
              <button
                v-if="!hasSpeedCurve"
                type="button"
                class="chip"
                title="在当前倍速上铺一条直线，再拖点自己调"
                @click="onCustomSpeedCurve"
              >
                <v-icon icon="mdi-chart-bell-curve-cumulative" size="14"></v-icon> 自定义
              </button>
            </div>
          </div>

          <div v-if="hasSpeedCurve" class="field">
            <p class="sec-note">
              曲线变速：点越高这一段越快。平均 {{ clip.speed.toFixed(2) }}×，时长 {{ seconds(clip.duration) }}。
              拖圆点改值，双击空白加点，Alt+单击删点。
            </p>
            <CurveEditor
              :points="clip.speedKeys"
              :min="0.25"
              :max="4"
              :fallback="clip.speed"
              :format="(v: number) => `${v.toFixed(2)}×`"
              @update="onSpeedCurve"
              @commit="commitCapture"
            />
          </div>

          <div v-else class="field">
            <label>倍速 {{ clip.speed.toFixed(2) }}×</label>
            <input
              class="range"
              type="range"
              min="0.25"
              max="4"
              step="0.05"
              :value="clip.speed"
              @input="onSpeed(num(($event.target as HTMLInputElement).value, 1))"
            />
            <div class="chips">
              <button
                v-for="s in speedPresets"
                :key="s"
                type="button"
                class="chip"
                :class="{ on: Math.abs(clip.speed - s) < 0.001 }"
                @click="onSpeedPreset(s)"
              >
                {{ s }}×
              </button>
            </div>
          </div>

          <template v-if="hasAudio">
            <div class="field">
              <label>音量 {{ Math.round(clip.volume * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="2"
                step="0.05"
                :value="clip.volume"
                @input="edit({ volume: num(($event.target as HTMLInputElement).value, 1) })"
              />
            </div>
            <div class="grid2">
              <div class="field">
                <label>淡入 {{ clip.fadeIn.toFixed(1) }}s</label>
                <input
                  class="range"
                  type="range"
                  min="0"
                  :max="maxFade.toFixed(2)"
                  step="0.1"
                  :value="clip.fadeIn"
                  @input="edit({ fadeIn: num(($event.target as HTMLInputElement).value) })"
                />
              </div>
              <div class="field">
                <label>淡出 {{ clip.fadeOut.toFixed(1) }}s</label>
                <input
                  class="range"
                  type="range"
                  min="0"
                  :max="maxFade.toFixed(2)"
                  step="0.1"
                  :value="clip.fadeOut"
                  @input="edit({ fadeOut: num(($event.target as HTMLInputElement).value) })"
                />
              </div>
            </div>

            <div class="field">
              <div class="chips" style="margin-top: 0">
                <button
                  v-if="!hasGain"
                  type="button"
                  class="chip"
                  title="用曲线控制这一段每一处响多大声"
                  @click="onCustomGain"
                >
                  <v-icon icon="mdi-chart-timeline-variant-shimmer" size="14"></v-icon> 加音量包络
                </button>
                <button v-for="p in GAIN_PRESETS" :key="p.label" type="button" class="chip" @click="onGainPreset(p.points)">
                  {{ p.label }}
                </button>
                <button v-if="hasGain" type="button" class="chip" title="回到一直按上面的音量" @click="onGainCurve([])">
                  <v-icon icon="mdi-restore" size="14"></v-icon> 取消包络
                </button>
              </div>
              <CurveEditor
                v-if="hasGain"
                :points="clip.gainKeys"
                :min="0"
                :max="2"
                :fallback="1"
                color="#5fbf8b"
                :format="(v: number) => `${Math.round(v * 100)}%`"
                @update="onGainCurve"
                @commit="commitCapture"
              />
              <p class="sec-note">包络是在音量滑杆的基础上再乘一条曲线；人声忽大忽小、配乐收尾都能用。</p>
            </div>

            <template v-if="!clip.compoundId">
            <div class="field">
              <label>降噪 {{ Math.round((clip.denoise ?? 0) * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.05"
                :value="clip.denoise ?? 0"
                title="压掉底噪与人声间的嘶声；预览用高通/低通加门限近似，导出用频谱降噪"
                @input="edit({ denoise: num(($event.target as HTMLInputElement).value) })"
              />
            </div>

            <div class="field">
              <div class="chips" style="margin-top: 0">
                <button
                  type="button"
                  class="chip"
                  :class="{ on: clip.normalize }"
                  title="把这一段整体响度拉到目标 LUFS，几段素材凑在一起不会忽大忽小"
                  @click="edit({ normalize: !clip.normalize })"
                >
                  <v-icon :icon="clip.normalize ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
                  响度归一化
                </button>
              </div>
              <div v-if="clip.normalize" class="field" style="margin-top: 6px">
                <label>目标响度 {{ (clip.normTarget ?? -16).toFixed(0) }} LUFS</label>
                <input
                  class="range"
                  type="range"
                  min="-24"
                  max="-9"
                  step="1"
                  :value="clip.normTarget ?? -16"
                  title="导出用 loudnorm 拉到这个目标；预览按同一目标做自动增益近似"
                  @input="edit({ normTarget: num(($event.target as HTMLInputElement).value) })"
                />
              </div>
            </div>

            <div class="field">
              <label>音色 EQ</label>
              <div class="chips" style="margin-top: 0">
                <button
                  v-for="e in AUDIO_EQS"
                  :key="e.id"
                  type="button"
                  class="chip"
                  :class="{ on: (clip.eq ?? 'none') === e.id }"
                  :title="e.hint"
                  @click="edit({ eq: e.id })"
                >
                  {{ e.name }}
                </button>
              </div>
              <p class="sec-note">
                {{ eqHint }}。EQ 与压缩预览/导出用同一组参数；降噪和响度归一化在预览里是近似链路，导出分别用 afftdn / loudnorm。
              </p>
            </div>

            <div class="field">
              <label>三段均衡</label>
              <div class="field">
                <label>低频 200Hz {{ dbText(clip.eqLow) }}</label>
                <input
                  class="range"
                  type="range"
                  min="-12"
                  max="12"
                  step="0.5"
                  :value="clip.eqLow"
                  @input="edit({ eqLow: num(($event.target as HTMLInputElement).value, 0) })"
                />
              </div>
              <div class="field">
                <label>中频 1kHz {{ dbText(clip.eqMid) }}</label>
                <input
                  class="range"
                  type="range"
                  min="-12"
                  max="12"
                  step="0.5"
                  :value="clip.eqMid"
                  @input="edit({ eqMid: num(($event.target as HTMLInputElement).value, 0) })"
                />
              </div>
              <div class="field">
                <label>高频 6kHz {{ dbText(clip.eqHigh) }}</label>
                <input
                  class="range"
                  type="range"
                  min="-12"
                  max="12"
                  step="0.5"
                  :value="clip.eqHigh"
                  @input="edit({ eqHigh: num(($event.target as HTMLInputElement).value, 0) })"
                />
              </div>
              <p class="sec-note">
                在预设 EQ 之后再叠一层细调；预览和导出用同一组频率（200Hz / 1kHz / 6kHz）。
              </p>
            </div>

            <div class="field">
              <label>动态压缩</label>
              <div class="chips" style="margin-top: 0">
                <button
                  type="button"
                  class="chip"
                  :class="{ on: clip.compOn }"
                  title="把过响的部分压下去，人声更贴、忽大忽小更少；预览和导出都是压缩器"
                  @click="edit({ compOn: !clip.compOn })"
                >
                  <v-icon :icon="clip.compOn ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
                  {{ clip.compOn ? "已开启" : "关闭" }}
                </button>
                <button
                  v-if="clip.compOn"
                  type="button"
                  class="chip"
                  title="回到默认阈值 / 压缩比 / 启动 / 释放"
                  @click="edit({ compThreshold: -18, compRatio: 3, compAttack: 10, compRelease: 200 })"
                >
                  <v-icon icon="mdi-restore" size="14"></v-icon> 复位
                </button>
              </div>
            </div>
            <template v-if="clip.compOn">
              <div class="field">
                <label>阈值 {{ Math.round(clip.compThreshold) }} dB</label>
                <input
                  class="range"
                  type="range"
                  min="-60"
                  max="0"
                  step="1"
                  :value="clip.compThreshold"
                  @input="edit({ compThreshold: num(($event.target as HTMLInputElement).value, -18) })"
                />
              </div>
              <div class="field">
                <label>压缩比 {{ clip.compRatio.toFixed(1) }} : 1</label>
                <input
                  class="range"
                  type="range"
                  min="1"
                  max="20"
                  step="0.5"
                  :value="clip.compRatio"
                  @input="edit({ compRatio: num(($event.target as HTMLInputElement).value, 3) })"
                />
              </div>
              <div class="field">
                <label>启动 {{ Math.round(clip.compAttack) }} ms</label>
                <input
                  class="range"
                  type="range"
                  min="1"
                  max="200"
                  step="1"
                  :value="clip.compAttack"
                  @input="edit({ compAttack: num(($event.target as HTMLInputElement).value, 10) })"
                />
              </div>
              <div class="field">
                <label>释放 {{ Math.round(clip.compRelease) }} ms</label>
                <input
                  class="range"
                  type="range"
                  min="10"
                  max="1000"
                  step="10"
                  :value="clip.compRelease"
                  @input="edit({ compRelease: num(($event.target as HTMLInputElement).value, 200) })"
                />
              </div>
            </template>

            <div v-if="canVoice" class="field">
              <label>变声</label>
              <div class="chips" style="margin-top: 0">
                <button
                  v-for="v in VOICES"
                  :key="v.id || 'none'"
                  type="button"
                  class="chip"
                  :class="{ on: (clip.voice || '') === v.id }"
                  :title="v.hint"
                  @click="edit({ voice: v.id })"
                >
                  {{ v.name }}
                </button>
              </div>
              <p class="sec-note">变声只改音高、不改时长；预览里听到的还是原声，导出混音时才处理。</p>
            </div>

            <!-- 自动卡点 / 静音段 -->
            <div class="field">
              <label>自动卡点</label>
              <div class="chips" style="margin-top: 0">
                <button
                  type="button"
                  class="chip"
                  :disabled="analyzing !== ''"
                  title="按这一段的音频能量找出重音，在时间线上打标记"
                  @click="onBeat('marks')"
                >
                  <v-icon :icon="analyzing === 'beat' ? 'mdi-loading mdi-spin' : 'mdi-flag-plus-outline'" size="14"></v-icon>
                  {{ analyzing === "beat" ? "分析中…" : "按节拍打点" }}
                </button>
                <button
                  type="button"
                  class="chip"
                  :disabled="analyzing !== ''"
                  title="在每个重音处把这一段切开，方便逐拍加转场/变速"
                  @click="onBeat('split')"
                >
                  <v-icon :icon="analyzing === 'beatSplit' ? 'mdi-loading mdi-spin' : 'mdi-content-cut'" size="14"></v-icon>
                  {{ analyzing === "beatSplit" ? "切分中…" : "按节拍切分" }}
                </button>
              </div>
              <label style="margin-top: 7px">节拍最小间隔 {{ beatGap.toFixed(2) }}s</label>
              <input v-model.number="beatGap" class="range" type="range" min="0.12" max="1" step="0.02" />
            </div>

            <div class="field">
              <label>删除静音段</label>
              <div class="grid2">
                <div class="field">
                  <label>静音阈值 {{ silenceDb }} dB</label>
                  <input v-model.number="silenceDb" class="range" type="range" min="-60" max="-15" step="1" />
                </div>
                <div class="field">
                  <label>最短 {{ silenceMin.toFixed(2) }}s</label>
                  <input v-model.number="silenceMin" class="range" type="range" min="0.15" max="2" step="0.05" />
                </div>
              </div>
              <div class="chips" style="margin-top: 0">
                <button
                  type="button"
                  class="chip"
                  :disabled="analyzing !== ''"
                  title="把足够长的静音整段删掉，本轨后面的片段前移补齐"
                  @click="onRemoveSilence"
                >
                  <v-icon :icon="analyzing === 'silence' ? 'mdi-loading mdi-spin' : 'mdi-weather-windy'" size="14"></v-icon>
                  {{ analyzing === "silence" ? "分析中…" : "删除静音段" }}
                </button>
              </div>
              <p class="sec-note">节拍与静音都在本机分析，切分/删除会改时间线，可以先撤销不满意的一次。</p>
            </div>
            </template>
          </template>
          <p v-else class="sec-note">
            {{ clip.audioDetached ? "这段的声音已分离到音频轨，音量/淡入淡出改在音频轨上那一段调。" : "这段没有声音，音量和淡入淡出不适用。" }}
          </p>
        </section>

        <!-- 绿幕抠像 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId" class="sec">
          <h5>绿幕抠像</h5>
          <div class="chips" style="margin-top: 0">
            <button type="button" class="chip" :class="{ on: clip.chromaOn }" @click="edit({ chromaOn: !clip.chromaOn, autoMatte: false })">
              <v-icon :icon="clip.chromaOn ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ clip.chromaOn ? "已开启" : "关闭" }}
            </button>
            <button
              v-if="clip.chromaOn"
              type="button"
              class="chip"
              title="回到默认的纯绿色"
              @click="edit({ chromaColor: '#00ff00', chromaSimilarity: 0.35, chromaSmoothness: 0.12, chromaSpill: 0.25 })"
            >
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位
            </button>
          </div>
          <template v-if="clip.chromaOn">
            <div class="field">
              <label>要抠掉的颜色</label>
              <div class="color-row">
                <input type="color" :value="clip.chromaColor" @input="edit({ chromaColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.chromaColor }}</span>
              </div>
            </div>
            <div class="field">
              <label>相似度 {{ Math.round(clip.chromaSimilarity * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.chromaSimilarity"
                @input="edit({ chromaSimilarity: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
            <div class="field">
              <label>边缘柔和 {{ Math.round(clip.chromaSmoothness * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.chromaSmoothness"
                @input="edit({ chromaSmoothness: num(($event.target as HTMLInputElement).value, 0.12) })"
              />
            </div>
            <div class="field">
              <label>去溢色 {{ Math.round(clip.chromaSpill * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.chromaSpill"
                @input="edit({ chromaSpill: num(($event.target as HTMLInputElement).value, 0.25) })"
              />
            </div>
            <p class="sec-note">
              按 YCbCr 的色度差抠，边缘做柔和过渡，绿边还会去溢色。预览按长边 1280 处理；导出走同一套算法，分辨率更高时会略慢。
            </p>
          </template>
        </section>

        <!-- 智能抠像 / 换背景 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId" class="sec">
          <h5>智能抠像 / 换背景</h5>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :class="{ on: clip.aiMatte }"
              title="本机人像分割模型逐帧抠人，复杂背景、多人也能用；首次开启要载入模型（不联网）"
              @click="toggleAiMatte"
            >
              <v-icon :icon="clip.aiMatte ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              AI 人像
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: clip.autoMatte }"
              title="从画面四周估背景色，再把和边框连通的背景区域抠掉；适合纯色墙、虚化背景、白底商品"
              @click="edit({ autoMatte: !clip.autoMatte, chromaOn: false, aiMatte: false })"
            >
              <v-icon :icon="clip.autoMatte ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ clip.autoMatte ? "已开启" : "关闭" }}
            </button>
            <button
              v-if="clip.autoMatte"
              type="button"
              class="chip"
              title="回到默认容差与羽化"
              @click="edit({ matteTolerance: 0.35, matteFeather: 0.25, matteBg: 'none', matteBlur: 16 })"
            >
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位
            </button>
          </div>
          <template v-if="clip.aiMatte">
            <p v-if="personState === 'loading'" class="sec-note">正在载入人像模型，首次约几秒…</p>
            <p v-else-if="personState === 'failed'" class="sec-note">
              人像模型载入失败：{{ personError }}
              <button type="button" class="chip" style="margin-left: 4px" @click="retryPersonModel">重试</button>
            </p>
            <p v-else class="sec-note">
              本机模型逐帧分割人像，不联网。预览播放时掩码约 12fps 刷新，导出逐帧全算。
            </p>
          </template>
          <template v-if="clip.autoMatte || clip.aiMatte">
            <div v-if="clip.autoMatte" class="field">
              <label>背景容差 {{ Math.round(clip.matteTolerance * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.matteTolerance"
                @input="edit({ matteTolerance: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
            <div class="field">
              <label>边缘羽化 {{ Math.round(clip.matteFeather * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.matteFeather"
                @input="edit({ matteFeather: num(($event.target as HTMLInputElement).value, 0.25) })"
              />
            </div>
            <div class="field">
              <label>背景怎么填</label>
              <div class="chips" style="margin-top: 0">
                <button
                  v-for="m in MATTE_BG_OPTIONS"
                  :key="m.id"
                  type="button"
                  class="chip"
                  :class="{ on: clip.matteBg === m.id }"
                  :title="m.hint"
                  @click="edit({ matteBg: m.id })"
                >
                  {{ m.label }}
                </button>
              </div>
            </div>
            <div v-if="clip.matteBg === 'color'" class="field">
              <label>背景色</label>
              <div class="color-row">
                <input type="color" :value="clip.matteColor" @input="edit({ matteColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.matteColor }}</span>
              </div>
            </div>
            <div v-if="clip.matteBg === 'blur'" class="field">
              <label>背景虚化 {{ Math.round(clip.matteBlur) }}px</label>
              <input
                class="range"
                type="range"
                min="0"
                max="60"
                step="1"
                :value="clip.matteBlur"
                @input="edit({ matteBlur: num(($event.target as HTMLInputElement).value, 16) })"
              />
            </div>
            <p v-if="clip.autoMatte" class="sec-note">
              背景色取画面四周的中位数，只抠和边框连通的那一片，主体身上相近的颜色不会被误伤。
              纯色/虚化背景效果最好，复杂背景请改用 AI 人像或绿幕。
            </p>
            <p v-else class="sec-note">羽化对 AI 人像的掩码边缘生效；背景色/虚化/原背景放大都照常可用。</p>
          </template>
        </section>

        <!-- 美颜 / 美体 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId && !clip.adjustment" class="sec">
          <h5>美颜 / 美体</h5>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :disabled="!clip.beautySmooth && !clip.beautyWhite && !clip.beautyRosy && !clip.slimBody && !clip.longLegs"
              title="回到不修饰的原样"
              @click="edit({ beautySmooth: 0, beautyWhite: 0, beautyRosy: 0, slimBody: 0, longLegs: 0 })"
            >
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位
            </button>
          </div>
          <div class="field">
            <label>磨皮 {{ Math.round(clip.beautySmooth * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.beautySmooth"
              @input="edit({ beautySmooth: num(($event.target as HTMLInputElement).value, 0) })"
            />
          </div>
          <div class="field">
            <label>美白 {{ Math.round(clip.beautyWhite * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.beautyWhite"
              @input="edit({ beautyWhite: num(($event.target as HTMLInputElement).value, 0) })"
            />
          </div>
          <div class="field">
            <label>红润 {{ Math.round(clip.beautyRosy * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.beautyRosy"
              @input="edit({ beautyRosy: num(($event.target as HTMLInputElement).value, 0) })"
            />
          </div>
          <div class="field">
            <label>瘦身 {{ Math.round(clip.slimBody * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.slimBody"
              @input="edit({ slimBody: num(($event.target as HTMLInputElement).value, 0) })"
            />
          </div>
          <div class="field">
            <label>长腿 {{ Math.round(clip.longLegs * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.longLegs"
              @input="edit({ longLegs: num(($event.target as HTMLInputElement).value, 0) })"
            />
          </div>
          <p class="sec-note">
            本机近似：磨皮/美白/红润按肤色阈值圈出皮肤再柔化提亮，瘦身把画面横向往中间挤、长腿把下半段纵向拉长。
            没有用人像分割模型，画面里所有人会一起变，逆光或偏黄的光线也可能带上背景；预览按长边 960 处理，导出分辨率更高时略慢。
          </p>
        </section>

        <!-- 画面稳定 / 主体跟踪 -->
        <section v-if="clip.kind === 'video' && hasAsset && !clip.compoundId && !clip.adjustment" class="sec">
          <h5>画面稳定 / 主体跟踪</h5>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :class="{ on: clip.stabOn }"
              :disabled="analyzing !== '' || clip.freeze"
              title="逐帧估位移并反向补偿；分析在本机做，几秒钟"
              @click="onAnalyzeStabilize"
            >
              <v-icon :icon="analyzing === 'stab' ? 'mdi-loading mdi-spin' : 'mdi-video-stabilization'" size="14"></v-icon>
              {{ analyzing === "stab" ? "分析中…" : "分析防抖" }}
            </button>
            <button
              v-if="clip.stabPath.length"
              type="button"
              class="chip"
              title="丢掉分析结果"
              @click="setClipAnalysis(clip.id, { stabPath: [], stabOn: false })"
            >
              <v-icon icon="mdi-restore" size="14"></v-icon> 清除
            </button>
            <button
              v-if="clip.stabOn"
              type="button"
              class="chip"
              :class="{ on: clip.stabOn }"
              title="不重算，只临时关掉对比效果"
              @click="edit({ stabOn: false })"
            >
              关闭防抖
            </button>
          </div>
          <div v-if="clip.stabPath.length" class="field">
            <label>防抖强度 {{ Math.round(clip.stabStrength * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.stabStrength"
              @input="edit({ stabStrength: num(($event.target as HTMLInputElement).value, 0.8) })"
            />
          </div>
          <p v-else class="sec-note">分析后按画面位移反向补偿，手持拍摄的晃动会明显变稳；只补偿平移，不处理旋转。</p>

          <div class="field">
            <label>主体框（中心 {{ Math.round(clip.trackBox.x * 100) }}% / {{ Math.round(clip.trackBox.y * 100) }}%）</label>
            <div class="grid2">
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.trackBox.x"
                title="主体框水平中心"
                @input="editBox({ x: num(($event.target as HTMLInputElement).value, 0.5) })"
              />
              <input
                class="range"
                type="range"
                min="0"
                max="1"
                step="0.01"
                :value="clip.trackBox.y"
                title="主体框垂直中心"
                @input="editBox({ y: num(($event.target as HTMLInputElement).value, 0.5) })"
              />
            </div>
            <div class="grid2">
              <input
                class="range"
                type="range"
                min="0.02"
                max="1"
                step="0.01"
                :value="clip.trackBox.w"
                title="主体框宽度"
                @input="editBox({ w: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
              <input
                class="range"
                type="range"
                min="0.02"
                max="1"
                step="0.01"
                :value="clip.trackBox.h"
                title="主体框高度"
                @input="editBox({ h: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
          </div>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :disabled="analyzing !== '' || clip.freeze"
              title="从第一帧的主体框开始，逐帧找最像的位置"
              @click="onAnalyzeTrack"
            >
              <v-icon :icon="analyzing === 'track' ? 'mdi-loading mdi-spin' : 'mdi-crosshairs-gps'" size="14"></v-icon>
              {{ analyzing === "track" ? "跟踪中…" : "跟踪主体" }}
            </button>
            <button type="button" class="chip" :disabled="clip.freeze" title="把主体钉在画面中央并放大到 60% 高，写 x/y/缩放关键帧" @click="onAutoFrame">
              <v-icon icon="mdi-crop-free" size="14"></v-icon> 自动构图
            </button>
            <button v-if="clip.trackPath.length" type="button" class="chip" title="丢掉跟踪轨迹" @click="setClipAnalysis(clip.id, { trackPath: [] })">
              <v-icon icon="mdi-restore" size="14"></v-icon> 清除轨迹
            </button>
            <button type="button" class="chip" :class="{ on: clip.mosaicOn }" title="主体框里打马赛克，位置跟着跟踪轨迹走" @click="edit({ mosaicOn: !clip.mosaicOn })">
              <v-icon :icon="clip.mosaicOn ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon> 马赛克跟随
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: clip.maskTrack }"
              :disabled="!clip.maskTrack && (!clip.trackPath.length || (!clip.masks.length && clip.maskKind === 'none'))"
              title="叠加蒙版跟着跟踪轨迹平移；先跟踪主体，再到蒙版面板调形状"
              @click="edit({ maskTrack: !clip.maskTrack })"
            >
              <v-icon :icon="clip.maskTrack ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon> 蒙版跟随
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: ui.mosaicPaint }"
              title="在预览画布上按住拖，画到哪糊到哪；跟踪框漏掉的东西用它补"
              @click="onToggleMosaicPaint"
            >
              <v-icon icon="mdi-brush" size="14"></v-icon> 手绘马赛克
            </button>
            <button v-if="clip.mosaicStrokes.length" type="button" class="chip" title="丢掉所有手绘笔画" @click="clearMosaicStrokes(clip.id)">
              <v-icon icon="mdi-eraser" size="14"></v-icon> 清除手绘（{{ clip.mosaicStrokes.length }}）
            </button>
          </div>
          <div v-if="clip.mosaicOn || clip.mosaicStrokes.length" class="field">
            <label>马赛克强度 {{ Math.round(clip.mosaicStrength * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.mosaicStrength"
              @input="edit({ mosaicStrength: num(($event.target as HTMLInputElement).value, 0.4) })"
            />
          </div>
          <div v-if="ui.mosaicPaint || clip.mosaicStrokes.length" class="field">
            <label>笔刷粗细 {{ Math.round(ui.mosaicBrush * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0.01"
              max="0.2"
              step="0.005"
              :value="ui.mosaicBrush"
              @input="ui.mosaicBrush = num(($event.target as HTMLInputElement).value, 0.06)"
            />
          </div>
          <p v-if="ui.mosaicPaint" class="sec-note">在预览上按住拖，松手记一步撤销；再点一次「手绘马赛克」退出。手绘位置固定在画布上，不跟主体走。</p>
          <p v-if="clip.trackPath.length" class="sec-note">已跟踪 {{ clip.trackPath.length }} 个点；马赛克和自动构图都用这条轨迹。</p>
          <p v-if="clip.maskTrack" class="sec-note">
            蒙版跟随只补平移（轨迹约每 0.2 秒一个采样点，中间线性插值）；跟丢时保持上一次位置，片段旋转/缩放时可能出现偏移。
          </p>
        </section>

        <!-- 智能消除：涂抹修复 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId && !clip.adjustment" class="sec">
          <h5>智能消除</h5>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :class="{ on: ui.erasePaint }"
              title="在预览画布上按住拖，把要去掉的东西涂掉，松手后自动补背景"
              @click="onToggleErasePaint"
            >
              <v-icon icon="mdi-auto-fix" size="14"></v-icon> {{ ui.erasePaint ? "结束涂抹" : "涂抹消除" }}
            </button>
            <button v-if="clip.eraseStrokes.length" type="button" class="chip" title="丢掉所有消除笔画" @click="clearEraseStrokes(clip.id)">
              <v-icon icon="mdi-eraser" size="14"></v-icon> 清除（{{ clip.eraseStrokes.length }}）
            </button>
          </div>
          <div v-if="ui.erasePaint || clip.eraseStrokes.length" class="field">
            <label>笔刷粗细 {{ Math.round(ui.eraseBrush * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0.02"
              max="0.2"
              step="0.005"
              :value="ui.eraseBrush"
              @input="ui.eraseBrush = num(($event.target as HTMLInputElement).value, 0.08)"
            />
          </div>
          <p v-if="ui.erasePaint" class="sec-note">在预览上按住拖，松手记一步撤销；再点一次「结束涂抹」退出。笔画固定在画布上，背景是按住四周像素往里补的，墙面/天空/桌面这类平的地方效果好，人脸和文字会糊。</p>
        </section>

        <!-- 去除水印：框选 + 跟踪，糊 / 马赛克 / 修复三种处理 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId && !clip.adjustment" class="sec">
          <h5>去除水印</h5>
          <div class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :class="{ on: clip.wmOn }"
              title="这一段是否处理水印框里的画面"
              @click="edit({ wmOn: !clip.wmOn })"
            >
              <v-icon :icon="clip.wmOn ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ clip.wmOn ? "已开启" : "开启" }}
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: ui.wmEdit }"
              title="在预览画面上按住拉一个框，框住水印"
              @click="onToggleWmEdit"
            >
              <v-icon icon="mdi-selection-drag" size="14"></v-icon> {{ ui.wmEdit ? "结束框选" : "画面上框水印" }}
            </button>
            <button v-if="clip.wmPath.length" type="button" class="chip" title="丢掉水印跟踪轨迹，框回到固定位置" @click="setClipAnalysis(clip.id, { wmPath: [] })">
              <v-icon icon="mdi-restore" size="14"></v-icon> 清除跟踪
            </button>
            <button type="button" class="chip" title="关掉去水印并把框复位到右下角" @click="onResetWatermark">
              <v-icon icon="mdi-backup-restore" size="14"></v-icon> 复位
            </button>
          </div>
          <div class="field">
            <label>处理方式</label>
            <div class="chips" style="margin-top: 4px">
              <button
                v-for="m in WM_MODE_CHOICES"
                :key="m.id"
                type="button"
                class="chip"
                :class="{ on: clip.wmMode === m.id }"
                :title="m.hint"
                @click="edit({ wmMode: m.id, wmOn: true })"
              >
                {{ m.label }}
              </button>
            </div>
          </div>
          <div class="field">
            <label>强度 {{ Math.round(clip.wmStrength * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :value="clip.wmStrength"
              @input="edit({ wmStrength: num(($event.target as HTMLInputElement).value, 0.5) })"
            />
          </div>
          <div v-if="asset?.kind === 'video'" class="chips" style="margin-top: 0">
            <button
              type="button"
              class="chip"
              :disabled="analyzing !== ''"
              title="拿当前水印框当模板，逐帧找回它的位置；适用于会动的水印"
              @click="onTrackWatermark"
            >
              <v-icon :icon="analyzing === 'track' ? 'mdi-loading mdi-spin' : 'mdi-crosshairs-gps'" size="14"></v-icon>
              {{ analyzing === "track" ? "跟踪中…" : "跟踪水印" }}
            </button>
          </div>
          <p v-if="clip.wmPath.length" class="sec-note">已跟踪 {{ clip.wmPath.length }} 个点；处理区域会跟着水印走。重新拉框会清掉这条轨迹。</p>
          <p class="sec-note">框按素材画面存，画面缩放、旋转、裁剪后仍然对得上。修复是用四周像素往里补，纯色背景效果最好；水印压在复杂纹理或人脸上时会留糊痕，必要时改用模糊/马赛克。</p>
        </section>

        <!-- 编组 / 复合片段 -->
        <section v-if="clip.groupId || clip.compoundId" class="sec">
          <h5>所属</h5>
          <template v-if="clip.compoundId">
            <p class="sec-note">这一段是复合片段「{{ compoundName }}」，里面是几段拼好的画面；整段一起移动、裁剪。</p>
            <div class="chips" style="margin-top: 0">
              <button type="button" class="chip" title="把里面的片段铺回时间线" @click="onDissolve">
                <v-icon icon="mdi-package-variant" size="14"></v-icon> 拆开复合片段
              </button>
            </div>
          </template>
          <template v-else>
            <p class="sec-note">这一段在一个编组里：点任一段会选中整组，拖动一起走。</p>
            <div class="chips" style="margin-top: 0">
              <button type="button" class="chip" @click="onUngroup">
                <v-icon icon="mdi-ungroup" size="14"></v-icon> 取消编组
              </button>
            </div>
          </template>
        </section>

        <!-- 变换 -->
        <section v-if="!clip.adjustment" class="sec">
          <h5>画面变换</h5>
          <div v-if="!isText" class="field">
            <label>填充方式</label>
            <div class="seg">
              <button type="button" class="seg-btn" :class="{ on: clip.fit === 'contain' }" @click="edit({ fit: 'contain' })">
                完整显示
              </button>
              <button type="button" class="seg-btn" :class="{ on: clip.fit === 'cover' }" @click="edit({ fit: 'cover' })">
                铺满裁边
              </button>
            </div>
          </div>
          <div v-if="isVisual" class="field">
            <label>混合模式</label>
            <select
              class="select"
              :value="clip.blend || 'normal'"
              title="这一段和下面图层怎么叠；画中画做滤色/正片叠底时用"
              @change="edit({ blend: ($event.target as HTMLSelectElement).value as BlendMode })"
            >
              <option v-for="b in BLEND_MODES" :key="b.id" :value="b.id">{{ b.name }}</option>
            </select>
          </div>
          <div class="field">
            <label>水平位置 {{ Math.round(clip.x * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-0.5"
              max="1.5"
              step="0.005"
              :value="clip.x"
              @input="edit({ x: num(($event.target as HTMLInputElement).value, 0.5) })"
            />
          </div>
          <div class="field">
            <label>垂直位置 {{ Math.round(clip.y * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-0.5"
              max="1.5"
              step="0.005"
              :value="clip.y"
              @input="edit({ y: num(($event.target as HTMLInputElement).value, 0.5) })"
            />
          </div>
          <div class="field">
            <label>缩放 {{ clip.scale.toFixed(2) }}×</label>
            <input
              class="range"
              type="range"
              min="0.05"
              max="4"
              step="0.01"
              :value="clip.scale"
              @input="edit({ scale: num(($event.target as HTMLInputElement).value, 1) })"
            />
          </div>
          <div class="field">
            <label>旋转 {{ clip.rotate.toFixed(0) }}°</label>
            <input
              class="range"
              type="range"
              min="-180"
              max="180"
              step="1"
              :value="clip.rotate"
              @input="edit({ rotate: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>不透明度 {{ Math.round(clip.opacity * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.01"
              :value="clip.opacity"
              @input="edit({ opacity: num(($event.target as HTMLInputElement).value, 1) })"
            />
          </div>
          <div class="chips">
            <button type="button" class="chip" :class="{ on: clip.flipH }" @click="edit({ flipH: !clip.flipH })">
              <v-icon icon="mdi-flip-horizontal" size="14"></v-icon> 水平翻转
            </button>
            <button type="button" class="chip" :class="{ on: clip.flipV }" @click="edit({ flipV: !clip.flipV })">
              <v-icon icon="mdi-flip-vertical" size="14"></v-icon> 垂直翻转
            </button>
            <button
              type="button"
              class="chip"
              title="位置、缩放、旋转、不透明度回到默认"
              @click="edit({ x: 0.5, y: 0.5, scale: 1, rotate: 0, opacity: 1 })"
            >
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位
            </button>
          </div>
        </section>

        <!-- 裁剪 -->
        <section v-if="isVisual && hasAsset" class="sec">
          <h5>裁剪画面</h5>
          <p class="sec-note">
            只取源画面中的这一块，位置和缩放仍按裁完的那块算。裁成别的比例后，用上面的缩放或「铺满裁边」把它摆满画布。
          </p>
          <div class="chips">
            <button
              v-for="r in CROP_RATIOS"
              :key="r.id"
              type="button"
              class="chip"
              @click="onCropRatio(r.ratio)"
            >
              {{ r.label }}
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: ui.cropMode }"
              title="在预览画布上直接拖四边和四角裁剪，选好比例再拖"
              @click="ui.cropMode = !ui.cropMode"
            >
              <v-icon icon="mdi-crop" size="14"></v-icon> {{ ui.cropMode ? "退出画布裁剪" : "画布上拖裁剪" }}
            </button>
          </div>
          <div class="grid2">
            <div class="field">
              <label>左边裁掉 {{ cropKey('cropL') }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="45"
                step="1"
                :value="cropKey('cropL')"
                @input="onCrop('cropL', num(($event.target as HTMLInputElement).value))"
              />
            </div>
            <div class="field">
              <label>右边裁掉 {{ cropKey('cropR') }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="45"
                step="1"
                :value="cropKey('cropR')"
                @input="onCrop('cropR', num(($event.target as HTMLInputElement).value))"
              />
            </div>
          </div>
          <div class="grid2">
            <div class="field">
              <label>上边裁掉 {{ cropKey('cropT') }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="45"
                step="1"
                :value="cropKey('cropT')"
                @input="onCrop('cropT', num(($event.target as HTMLInputElement).value))"
              />
            </div>
            <div class="field">
              <label>下边裁掉 {{ cropKey('cropB') }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="45"
                step="1"
                :value="cropKey('cropB')"
                @input="onCrop('cropB', num(($event.target as HTMLInputElement).value))"
              />
            </div>
          </div>
          <button type="button" class="chip" @click="edit({ cropL: 0, cropT: 0, cropR: 0, cropB: 0 })">
            <v-icon icon="mdi-restore" size="14"></v-icon> 取消裁剪
          </button>
        </section>

        <!-- 圆角 / 边框 -->
        <section v-if="isVisual && hasAsset" class="sec">
          <h5>圆角 / 边框</h5>
          <p class="sec-note">画中画小窗常用：圆角按画面短边算，边框画在圆角内侧；和蒙版、转场可以叠加。</p>
          <div class="field">
            <label>圆角 {{ Math.round(clip.radius * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="50"
              step="1"
              :value="Math.round(clip.radius * 100)"
              @input="edit({ radius: num(($event.target as HTMLInputElement).value, 0) / 100 })"
            />
          </div>
          <div class="grid2">
            <div class="field">
              <label>边框粗细 {{ clip.borderWidth }} px</label>
              <input
                class="range"
                type="range"
                min="0"
                max="24"
                step="1"
                :value="clip.borderWidth"
                @input="edit({ borderWidth: num(($event.target as HTMLInputElement).value, 0) })"
              />
            </div>
            <div class="field">
              <label>边框颜色</label>
              <div class="color-row">
                <input type="color" :value="clip.borderColor" @input="edit({ borderColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.borderColor }}</span>
              </div>
            </div>
          </div>
          <div class="chips" style="margin-top: 0">
            <button type="button" class="chip" @click="edit({ radius: 0.06, borderWidth: 4, borderColor: '#ffffff' })">小圆角白边</button>
            <button type="button" class="chip" @click="edit({ radius: 0.12, borderWidth: 0 })">大圆角</button>
            <button type="button" class="chip" @click="edit({ radius: 0, borderWidth: 0 })">
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位
            </button>
          </div>
        </section>

        <!-- 蒙版 -->
        <section v-if="isVisual && hasAsset" class="sec">
          <h5>基础蒙版（单块）</h5>
          <p v-if="clip.masks.length" class="sec-note">
            这条片段已经有下面的叠加蒙版，这块基础蒙版暂时不生效；要单独用就先把叠加蒙版清掉。
          </p>
          <div class="chips">
            <button
              v-for="m in MASK_KINDS"
              :key="m.id"
              type="button"
              class="chip"
              :class="{ on: (clip.maskKind || 'none') === m.id }"
              @click="onMaskKind(m.id)"
            >
              {{ m.label }}
            </button>
          </div>
          <template v-if="clip.maskKind !== 'none'">
            <div class="grid2">
              <div class="field">
                <label>宽 {{ Math.round(clip.maskW * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="5"
                  max="100"
                  step="1"
                  :value="Math.round(clip.maskW * 100)"
                  @input="edit({ maskW: Math.max(0.05, num(($event.target as HTMLInputElement).value, 70) / 100) })"
                />
              </div>
              <div class="field">
                <label>高 {{ Math.round(clip.maskH * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="5"
                  max="100"
                  step="1"
                  :value="Math.round(clip.maskH * 100)"
                  @input="edit({ maskH: Math.max(0.05, num(($event.target as HTMLInputElement).value, 70) / 100) })"
                />
              </div>
            </div>
            <div class="grid2">
              <div class="field">
                <label>水平位置 {{ Math.round((clip.maskX ?? 0) * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="-50"
                  max="50"
                  step="1"
                  :value="Math.round((clip.maskX ?? 0) * 100)"
                  @input="edit({ maskX: Math.max(-0.5, Math.min(0.5, num(($event.target as HTMLInputElement).value) / 100)) })"
                />
              </div>
              <div class="field">
                <label>垂直位置 {{ Math.round((clip.maskY ?? 0) * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="-50"
                  max="50"
                  step="1"
                  :value="Math.round((clip.maskY ?? 0) * 100)"
                  @input="edit({ maskY: Math.max(-0.5, Math.min(0.5, num(($event.target as HTMLInputElement).value) / 100)) })"
                />
              </div>
            </div>
            <div class="field">
              <label>蒙版角度 {{ clip.maskRotate }}°</label>
              <input
                class="range"
                type="range"
                min="-180"
                max="180"
                step="1"
                :value="clip.maskRotate"
                @input="edit({ maskRotate: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div class="field">
              <label>羽化 {{ Math.round(clip.maskFeather * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="100"
                step="1"
                :value="Math.round(clip.maskFeather * 100)"
                @input="edit({ maskFeather: Math.max(0, Math.min(1, num(($event.target as HTMLInputElement).value) / 100)) })"
              />
            </div>
            <button type="button" class="chip" @click="edit({ maskW: 0.7, maskH: 0.7, maskRotate: 0, maskFeather: 0.1 })">
              <v-icon icon="mdi-restore" size="14"></v-icon> 复位蒙版
            </button>
          </template>
        </section>

        <!-- 叠加蒙版：多块形状 / 自由路径 / 画笔 -->
        <section v-if="isVisual && hasAsset && !clip.compoundId" class="sec">
          <h5>
            叠加蒙版
            <em v-if="clip.masks.length">{{ clip.masks.length }}/{{ MAX_MASKS }}</em>
          </h5>
          <p class="sec-note">
            可以叠好几块：按列表顺序相加，「挖掉」会从前面已加的区域里减掉。有的叠加蒙版时，上面的基础蒙版不再生效。
          </p>
          <div class="chips">
            <button
              v-for="s in MASK_SHAPES"
              :key="s.id"
              type="button"
              class="chip"
              :disabled="clip.masks.length >= MAX_MASKS"
              @click="onAddMask(s.id)"
            >
              <v-icon :icon="s.id === 'brush' ? 'mdi-brush' : s.id === 'path' ? 'mdi-vector-polyline' : 'mdi-shape-outline'" size="14"></v-icon>
              {{ s.label }}
            </button>
            <button v-if="clip.masks.length" type="button" class="chip danger" @click="onClearMasks">
              <v-icon icon="mdi-delete-sweep-outline" size="14"></v-icon> 清掉全部
            </button>
          </div>

          <div v-if="clip.masks.length" class="mask-list">
            <div
              v-for="(m, i) in clip.masks"
              :key="m.id"
              class="mask-row"
              :class="{ on: editMask?.id === m.id }"
            >
              <button type="button" class="mask-pick" @click="onPickMask(m)">
                {{ i + 1 }}. {{ maskShapeLabels[m.shape] }}
                <em v-if="m.op === 'subtract'">挖掉</em>
                <em v-if="m.inverted">反相</em>
                <em v-if="m.points.length">{{ m.points.length }} 点</em>
                <em v-if="maskKeyCount(m)">{{ maskKeyCount(m) }} 关键帧</em>
              </button>
              <button type="button" class="mask-del" title="删掉这块蒙版" @click="onRemoveMask(m)">×</button>
            </div>
          </div>

          <template v-if="editMask">
            <div class="chips">
              <button
                v-if="editMask.shape === 'path' || editMask.shape === 'brush'"
                type="button"
                class="chip"
                :class="{ on: ui.maskEdit === editMask.id }"
                @click="onEditMaskOnCanvas(editMask)"
              >
                <v-icon icon="mdi-cursor-default-click-outline" size="14"></v-icon>
                {{ ui.maskEdit === editMask.id ? "结束画布编辑" : "在画布上画" }}
              </button>
              <button
                v-if="editMask.shape === 'path' || editMask.shape === 'brush'"
                type="button"
                class="chip"
                :disabled="!editMask.points.length"
                @click="onMaskSwitch(editMask, { points: [] })"
              >
                <v-icon icon="mdi-eraser" size="14"></v-icon> 清空重画
              </button>
              <button type="button" class="chip" :class="{ on: editMask.op === 'subtract' }" @click="onMaskSwitch(editMask, { op: editMask.op === 'subtract' ? 'add' : 'subtract' })">
                <v-icon icon="mdi-minus-circle-outline" size="14"></v-icon> 挖掉
              </button>
              <button type="button" class="chip" :class="{ on: editMask.inverted }" @click="onMaskSwitch(editMask, { inverted: !editMask.inverted })">
                <v-icon icon="mdi-flip-to-back" size="14"></v-icon> 反相
              </button>
            </div>
            <div class="field">
              <label>羽化 {{ Math.round(editMask.feather * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="100"
                step="1"
                :value="Math.round(editMask.feather * 100)"
                @input="onMaskSlider(editMask, { feather: num(($event.target as HTMLInputElement).value) / 100 })"
              />
            </div>
            <div v-if="editMask.shape !== 'linear'" class="field">
              <label>扩展 {{ Math.round((editMask.expand ?? 0) * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="-30"
                max="50"
                step="1"
                :value="Math.round((editMask.expand ?? 0) * 100)"
                @input="onMaskSlider(editMask, { expand: num(($event.target as HTMLInputElement).value) / 100 })"
              />
            </div>
            <div v-if="editMask.shape !== 'path' && editMask.shape !== 'brush'" class="grid2">
              <div class="field">
                <label>水平位置 {{ Math.round(editMask.x * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="-50"
                  max="150"
                  step="1"
                  :value="Math.round(editMask.x * 100)"
                  @input="onMaskSlider(editMask, { x: num(($event.target as HTMLInputElement).value) / 100 })"
                />
              </div>
              <div class="field">
                <label>垂直位置 {{ Math.round(editMask.y * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="-50"
                  max="150"
                  step="1"
                  :value="Math.round(editMask.y * 100)"
                  @input="onMaskSlider(editMask, { y: num(($event.target as HTMLInputElement).value) / 100 })"
                />
              </div>
            </div>
            <div v-if="editMask.shape !== 'path' && editMask.shape !== 'brush'" class="grid2">
              <div class="field">
                <label>宽 {{ Math.round(editMask.w * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="1"
                  max="150"
                  step="1"
                  :value="Math.round(editMask.w * 100)"
                  @input="onMaskSlider(editMask, { w: Math.max(0.01, num(($event.target as HTMLInputElement).value) / 100) })"
                />
              </div>
              <div class="field">
                <label>高 {{ Math.round(editMask.h * 100) }}%</label>
                <input
                  class="range"
                  type="range"
                  min="1"
                  max="150"
                  step="1"
                  :value="Math.round(editMask.h * 100)"
                  @input="onMaskSlider(editMask, { h: Math.max(0.01, num(($event.target as HTMLInputElement).value) / 100) })"
                />
              </div>
            </div>
            <div class="field">
              <label>角度 {{ editMask.rotate }}°</label>
              <input
                class="range"
                type="range"
                min="-180"
                max="180"
                step="1"
                :value="editMask.rotate"
                @input="onMaskSlider(editMask, { rotate: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div v-if="editMask.shape === 'brush'" class="field">
              <label>画笔大小 {{ Math.round(editMask.brush * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="1"
                max="30"
                step="1"
                :value="Math.round(editMask.brush * 100)"
                @input="onMaskSlider(editMask, { brush: num(($event.target as HTMLInputElement).value) / 100 })"
              />
            </div>
            <div class="key-group">这块蒙版的关键帧（{{ maskKeyCount(editMask) }}）</div>
            <div class="chips">
              <button
                v-for="item in MASK_KEY_PROPS"
                :key="item.prop"
                type="button"
                class="chip"
                :class="{ on: maskHasKeyAt(editMask, item.prop, localTime) }"
                :title="maskHasKeyAt(editMask, item.prop, localTime) ? '删掉这一刻的关键帧' : '在这一刻记下当前值'"
                @click="toggleMaskKey(editMask, item.prop)"
              >
                <v-icon icon="mdi-diamond-stone" size="12"></v-icon>
                {{ item.label }}
              </button>
            </div>
            <p class="sec-note">
              点亮某一项会在当前播放头记一个值，再点一次删掉；两个关键帧之间自动过渡，和片段关键帧同一套播放头口径。
            </p>
            <p v-if="editMask.shape === 'path' || editMask.shape === 'brush'" class="sec-note">
              点「在画布上画」后：路径一次点一个点，至少 3 个点可以闭合；画笔按住拖出要保留的区域。
            </p>
            <div v-else class="sec-note">矩形 / 椭圆 / 线性蒙版按上面的大小、位置和角度摆放。</div>
          </template>
        </section>

        <!-- 关键帧 -->
        <section class="sec">
          <h5>
            关键帧
            <em v-if="keyCount(clip)">已打 {{ keyCount(clip) }} 个</em>
          </h5>
          <p class="sec-note">
            把播放头移到想让它变化的时间点，点菱形就在这一刻记下当前值；两个点之间自动过渡。
            当前播放头在这一段的 {{ localTime.toFixed(2) }} 秒处。
          </p>
          <template v-for="g in keyGroups" :key="g.title">
            <div class="key-group">{{ g.title }}</div>
            <div v-for="k in g.props" :key="k.prop" class="key-row">
              <button
                type="button"
                class="key-diamond"
                :class="{ on: hasKeyAt(clip, k.prop, localTime) }"
                :title="hasKeyAt(clip, k.prop, localTime) ? '删掉这一刻的关键帧' : '在这一刻打一个关键帧'"
                @click="toggleKey(k.prop)"
              >
                <v-icon icon="mdi-diamond-stone" size="14"></v-icon>
              </button>
              <span class="key-label">{{ k.label }}</span>
              <select
                v-if="hasKeyAt(clip, k.prop, localTime)"
                class="select mini"
                :value="(clip.keys[k.prop] ?? []).find((x) => Math.abs(x.t - localTime) < 1 / (project.fps * 2))?.ease ?? 'linear'"
                @change="onEase(k.prop, ($event.target as HTMLSelectElement).value)"
              >
                <option v-for="e in EASES" :key="e.value" :value="e.value">{{ e.label }}</option>
              </select>
              <span v-else class="key-none">没打点</span>
            </div>
          </template>
          <EaseBezier
            v-if="bezierKey"
            :value="bezierKey.key.handle ?? [0.25, 0.1, 0.25, 1]"
            @input="onEaseHandle"
            @commit="commitCapture"
          />
          <p v-if="bezierKey" class="sec-note">{{ PROP_LABELS[bezierKey.prop] }}：手柄可以拖出回弹，松手记一步撤销。</p>
        </section>

        <!-- 调色 -->
        <section v-if="!isText" class="sec">
          <h5>调色</h5>
          <div class="field">
            <label>滤镜</label>
            <select class="select" :value="clip.filter || 'none'" @change="edit({ filter: ($event.target as HTMLSelectElement).value })">
              <option v-for="f in FILTERS" :key="f.id" :value="f.id">{{ f.name }}</option>
            </select>
          </div>
          <div class="field">
            <label>一键风格</label>
            <div class="chips">
              <button v-for="p in ADJUST_PRESETS" :key="p.id" type="button" class="chip" @click="applyAdjust(p)">
                {{ p.name }}
              </button>
            </div>
          </div>
          <div class="field">
            <label>亮度 {{ clip.brightness >= 0 ? "+" : "" }}{{ Math.round(clip.brightness * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-1"
              max="1"
              step="0.02"
              :value="clip.brightness"
              @input="edit({ brightness: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>对比度 {{ clip.contrast >= 0 ? "+" : "" }}{{ Math.round(clip.contrast * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-1"
              max="1"
              step="0.02"
              :value="clip.contrast"
              @input="edit({ contrast: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>饱和度 {{ clip.saturation >= 0 ? "+" : "" }}{{ Math.round(clip.saturation * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-1"
              max="1"
              step="0.02"
              :value="clip.saturation"
              @input="edit({ saturation: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>色相 {{ clip.hue }}°</label>
            <input
              class="range"
              type="range"
              min="-180"
              max="180"
              step="1"
              :value="clip.hue"
              @input="edit({ hue: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>色温 {{ clip.temperature >= 0 ? "+" : "" }}{{ Math.round(clip.temperature * 100) }}%（正暖 / 负冷）</label>
            <input
              class="range"
              type="range"
              min="-1"
              max="1"
              step="0.02"
              :value="clip.temperature"
              @input="edit({ temperature: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>色调 {{ clip.tint >= 0 ? "+" : "" }}{{ Math.round(clip.tint * 100) }}%（正品红 / 负绿）</label>
            <input
              class="range"
              type="range"
              min="-1"
              max="1"
              step="0.02"
              :value="clip.tint"
              @input="edit({ tint: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>锐化 {{ Math.round(clip.sharpen * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.02"
              :value="clip.sharpen"
              @input="edit({ sharpen: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>模糊 {{ clip.blur }}px</label>
            <input
              class="range"
              type="range"
              min="0"
              max="40"
              step="1"
              :value="clip.blur"
              @input="edit({ blur: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>暗角 {{ Math.round(clip.vignette * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.02"
              :value="clip.vignette"
              @input="edit({ vignette: num(($event.target as HTMLInputElement).value) })"
            />
          </div>

          <div class="key-group">LUT</div>
          <div class="field">
            <label>风格 LUT</label>
            <select class="select" :value="clip.lut" @change="onLut(($event.target as HTMLSelectElement).value)">
              <option value="">不用 LUT</option>
              <option v-for="l in luts" :key="l.id" :value="l.id">{{ l.name }}{{ l.builtin ? "（内置）" : "" }}</option>
            </select>
          </div>
          <div class="chips">
            <button type="button" class="chip" title="只认 3D .cube（17~64 阶）；导入后存在本机，下次还能选" @click="lutInput?.click()">
              <v-icon icon="mdi-file-upload-outline" size="14"></v-icon> 导入 .cube
            </button>
            <input ref="lutInput" class="hidden-file" type="file" accept=".cube,text/plain" @change="onLutFile" />
          </div>
          <div v-if="clip.lut" class="field">
            <label>LUT 强度 {{ Math.round(clip.lutMix * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="0"
              max="1"
              step="0.01"
              :value="clip.lutMix"
              @input="onLutMix(num(($event.target as HTMLInputElement).value, 1))"
            />
          </div>

          <div class="key-group">RGB / 亮度曲线</div>
          <p class="sec-note">双击加点，往上拉变亮、往下拉变暗；没点的通道保持原样。四条曲线依次作用在 LUT 之后。</p>
          <div v-for="cv in GRADE_CURVES" :key="cv.channel" class="field">
            <label>{{ cv.label }}</label>
            <CurveEditor
              :points="clip.curves[cv.channel]"
              :min="0"
              :max="1"
              :color="cv.color"
              diagonal
              @update="onGradeCurve(cv.channel, $event)"
              @commit="commitCapture"
            />
          </div>

          <div class="key-group">HSL 二级调色</div>
          <div class="chips">
            <button type="button" class="chip" :class="{ on: clip.hsl.on }" @click="onHslToggle(!clip.hsl.on)">
              <v-icon :icon="clip.hsl.on ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
              {{ clip.hsl.on ? "已开启" : "关闭" }}
            </button>
          </div>
          <template v-if="clip.hsl.on">
            <div class="field">
              <label>目标色相 {{ Math.round(clip.hsl.hue) }}°</label>
              <input
                class="range hue-range"
                type="range"
                min="0"
                max="360"
                step="1"
                :value="clip.hsl.hue"
                @input="onHsl({ hue: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div class="field">
              <label>影响范围 ±{{ Math.round(clip.hsl.range) }}°</label>
              <input
                class="range"
                type="range"
                min="2"
                max="180"
                step="1"
                :value="clip.hsl.range"
                @input="onHsl({ range: num(($event.target as HTMLInputElement).value, 30) })"
              />
            </div>
            <div class="field">
              <label>饱和度 {{ clip.hsl.saturation >= 0 ? "+" : "" }}{{ Math.round(clip.hsl.saturation * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="-1"
                max="1"
                step="0.02"
                :value="clip.hsl.saturation"
                @input="onHsl({ saturation: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div class="field">
              <label>明度 {{ clip.hsl.luminance >= 0 ? "+" : "" }}{{ Math.round(clip.hsl.luminance * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="-1"
                max="1"
                step="0.02"
                :value="clip.hsl.luminance"
                @input="onHsl({ luminance: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <p class="sec-note">只动目标色相附近的颜色，比如把天空的青蓝单独提饱和，别的颜色不受影响。</p>
          </template>

          <div class="key-group">示波器</div>
          <div class="chips">
            <button type="button" class="chip" :class="{ on: showScopes }" @click="showScopes = !showScopes">
              <v-icon icon="mdi-chart-scatter-plot" size="14"></v-icon> RGB 波形 / 矢量图
            </button>
          </div>
          <canvas v-show="showScopes" ref="scopeCanvas" class="scope-canvas" width="320" height="160"></canvas>
          <p v-if="showScopes" class="sec-note">左半边是 RGB 波形（看曝光和偏色），右半边是矢量图（看饱和度落在哪）；展开时按需抓一帧计算。</p>

          <button type="button" class="chip" style="margin-bottom: 6px" @click="onResetGrade">
            <v-icon icon="mdi-restore" size="14"></v-icon> 复位 LUT / 曲线 / HSL
          </button>
          <button
            type="button"
            class="chip"
            @click="edit({ filter: 'none', brightness: 0, contrast: 0, saturation: 0, hue: 0, temperature: 0, tint: 0, sharpen: 0, blur: 0, vignette: 0 })"
          >
            <v-icon icon="mdi-restore" size="14"></v-icon> 调色恢复原样
          </button>
        </section>

        <!-- 转场 -->
        <section v-if="!clip.adjustment" class="sec">
          <h5>与上一段的转场</h5>
          <div class="field">
            <label>类型</label>
            <select class="select" :value="transitionValue" @change="onTransition(($event.target as HTMLSelectElement).value)">
              <option v-for="t in TRANSITIONS" :key="t.type" :value="t.type">{{ t.name }}</option>
            </select>
          </div>
          <div v-if="clip.transition" class="field">
            <label>时长 {{ clip.transition.duration.toFixed(1) }}s</label>
            <input
              class="range"
              type="range"
              min="0.1"
              :max="MAX_TRANSITION"
              step="0.1"
              :value="clip.transition.duration"
              @input="onTransitionDuration(num(($event.target as HTMLInputElement).value, 0.6))"
            />
            <p class="sec-note">转场那一段的时长从上一段的出点之后借，上一段留的余量不够就会短一截。</p>
          </div>
        </section>

        <!-- 标注形状 -->
        <section v-if="isShape && clip.shape" class="sec">
          <h5>标注形状</h5>
          <div class="grid2">
            <div class="field">
              <label>填充色</label>
              <div class="color-row">
                <input
                  type="color"
                  :value="clip.shape.fill || '#ff3b30'"
                  @input="editShape({ fill: ($event.target as HTMLInputElement).value })"
                />
                <span class="color-val">{{ clip.shape.fill || "无填充" }}</span>
              </div>
            </div>
            <div class="field">
              <label>描边色</label>
              <div class="color-row">
                <input
                  type="color"
                  :value="clip.shape.stroke"
                  @input="editShape({ stroke: ($event.target as HTMLInputElement).value })"
                />
                <span class="color-val">{{ clip.shape.stroke }}</span>
              </div>
            </div>
          </div>
          <div class="chips">
            <button type="button" class="chip" :class="{ on: !clip.shape.fill }" @click="editShape({ fill: '' })">
              无填充
            </button>
          </div>
          <div class="grid2">
            <div class="field">
              <label>盒宽 {{ Math.round(clip.shape.w * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="2"
                max="100"
                step="1"
                :value="clip.shape.w * 100"
                @input="editShape({ w: num(($event.target as HTMLInputElement).value, 40) / 100 })"
              />
            </div>
            <div class="field">
              <label>盒高 {{ Math.round(clip.shape.h * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="2"
                max="100"
                step="1"
                :value="clip.shape.h * 100"
                @input="editShape({ h: num(($event.target as HTMLInputElement).value, 22) / 100 })"
              />
            </div>
          </div>
          <div class="field">
            <label>描边宽 {{ clip.shape.strokeWidth }}px</label>
            <input
              class="range"
              type="range"
              min="0"
              max="40"
              step="1"
              :value="clip.shape.strokeWidth"
              @input="editShape({ strokeWidth: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>虚线间隔 {{ clip.shape.dash }}（0 为实线）</label>
            <input
              class="range"
              type="range"
              min="0"
              max="60"
              step="1"
              :value="clip.shape.dash"
              @input="editShape({ dash: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div v-if="clip.shape.kind === 'rect'" class="field">
            <label>圆角 {{ Math.round(clip.shape.radius * 100) }}</label>
            <input
              class="range"
              type="range"
              min="0"
              max="50"
              step="1"
              :value="clip.shape.radius * 100"
              @input="editShape({ radius: num(($event.target as HTMLInputElement).value) / 100 })"
            />
          </div>
          <div v-if="clip.shape.kind === 'line' || clip.shape.kind === 'arrow'" class="field">
            <label>弯曲 {{ Math.round(clip.shape.curve * 100) }}%</label>
            <input
              class="range"
              type="range"
              min="-100"
              max="100"
              step="5"
              :value="clip.shape.curve * 100"
              @input="editShape({ curve: num(($event.target as HTMLInputElement).value) / 100 })"
            />
          </div>
          <div v-if="clip.shape.kind === 'arrow'" class="field">
            <label>箭头大小 {{ clip.shape.head }}px</label>
            <input
              class="range"
              type="range"
              min="0"
              max="160"
              step="2"
              :value="clip.shape.head"
              @input="editShape({ head: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <p class="sec-note">
            形状和文字共用一个图层：位置、缩放、旋转、关键帧、进出场动画、转场都在上方通用面板里；拖预览四角改整体大小。
          </p>
        </section>

        <!-- 文字 -->
        <section v-if="isText && clip.text" class="sec">
          <h5>{{ clip.sticker ? "贴纸" : "文字内容" }}</h5>
          <div class="field">
            <textarea
              class="text-area"
              rows="3"
              :value="clip.text.text"
              @input="editText({ text: ($event.target as HTMLTextAreaElement).value })"
            ></textarea>
          </div>
          <div class="field">
            <label>字号（按 1080 高）{{ clip.text.fontSize }}</label>
            <input
              class="range"
              type="range"
              min="12"
              max="320"
              step="1"
              :value="clip.text.fontSize"
              @input="editText({ fontSize: num(($event.target as HTMLInputElement).value, 72) })"
            />
          </div>
          <div class="field">
            <label>字体</label>
            <input
              v-model="fontQuery"
              class="text-input"
              type="search"
              placeholder="搜字体，如 思源 / 黑体"
              style="margin-bottom: 5px"
            />
            <select class="select" :value="clip.text.fontFamily" @change="onPickFont(($event.target as HTMLSelectElement).value)">
              <optgroup v-if="!fontQuery.trim() && recentFonts.length" label="最近使用">
                <option v-for="f in recentFonts" :key="`recent-${f.family}`" :value="f.family" :style="{ fontFamily: f.family }">{{ f.label }}</option>
              </optgroup>
              <optgroup v-for="g in fontGroupsFiltered" :key="g.name" :label="g.name">
                <option v-for="f in g.fonts" :key="f.family" :value="f.family" :style="{ fontFamily: f.family }">{{ f.label }}</option>
              </optgroup>
            </select>
            <p v-if="fontQuery.trim() && !fontGroupsFiltered.length" class="sec-note">没有匹配的字体，换个词试试，或者导入自己的字体文件。</p>
            <div class="chips" style="margin-top: 5px">
              <button type="button" class="chip" :disabled="fontBusy" @click="onImportFonts">
                <v-icon icon="mdi-format-font" size="14"></v-icon> {{ fontBusy ? "导入中…" : "导入字体…" }}
              </button>
              <button
                v-for="f in customFonts"
                :key="f.id"
                type="button"
                class="chip"
                :title="`把「${f.label}」从字体列表移出（不删你原来的文件）`"
                @click="onRemoveFont(f.id, f.label)"
              >
                {{ f.label }} <v-icon icon="mdi-close" size="12"></v-icon>
              </button>
            </div>
            <p class="sec-note">
              系统字体里没有的字形，或想统一成某个字体，就导入自己的 ttf/otf/woff；只拷进本机缓存，不上传。
              华文/方正那几款要系统装过（中文补充包或 Office）才会生效，没装会退回默认字体。
            </p>
          </div>
          <div class="chips">
            <button type="button" class="chip" :class="{ on: clip.text.bold }" @click="editText({ bold: !clip.text!.bold })">
              <v-icon icon="mdi-format-bold" size="14"></v-icon> 粗体
            </button>
            <button type="button" class="chip" :class="{ on: clip.text.italic }" @click="editText({ italic: !clip.text!.italic })">
              <v-icon icon="mdi-format-italic" size="14"></v-icon> 斜体
            </button>
            <button type="button" class="chip" :class="{ on: clip.text.underline }" @click="editText({ underline: !clip.text!.underline })">
              <v-icon icon="mdi-format-underline" size="14"></v-icon> 下划线
            </button>
            <button type="button" class="chip" :class="{ on: clip.text.shadow }" @click="editText({ shadow: !clip.text!.shadow })">
              <v-icon icon="mdi-box-shadow" size="14"></v-icon> 阴影
            </button>
          </div>
          <div class="chips">
            <button
              v-for="a in aligns"
              :key="a.value"
              type="button"
              class="chip"
              :class="{ on: clip.text.align === a.value }"
              @click="editText({ align: a.value })"
            >
              <v-icon :icon="a.icon" size="14"></v-icon> {{ a.label }}
            </button>
          </div>
          <div class="grid2">
            <div class="field">
              <label>字色</label>
              <div class="color-row">
                <input type="color" :value="clip.text.color" @input="editText({ color: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.color }}</span>
              </div>
            </div>
            <div class="field">
              <label>描边色</label>
              <div class="color-row">
                <input type="color" :value="clip.text.strokeColor" @input="editText({ strokeColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.strokeColor }}</span>
              </div>
            </div>
          </div>
          <div class="field">
            <label>描边宽 {{ clip.text.strokeWidth }}px</label>
            <input
              class="range"
              type="range"
              min="0"
              max="40"
              step="1"
              :value="clip.text.strokeWidth"
              @input="editText({ strokeWidth: num(($event.target as HTMLInputElement).value) })"
            />
          </div>
          <div class="field">
            <label>底色</label>
            <div class="color-row">
              <input
                type="color"
                :value="clip.text.background.startsWith('#') ? clip.text.background : '#000000'"
                @input="editText({ background: ($event.target as HTMLInputElement).value })"
              />
              <span class="color-val">{{ clip.text.background || "不铺底色" }}</span>
              <button type="button" class="chip" @click="editText({ background: '' })">清掉</button>
            </div>
          </div>
          <div class="grid2">
            <div class="field">
              <label>底色圆角 {{ clip.text.radius }}px</label>
              <input
                class="range"
                type="range"
                min="0"
                max="60"
                step="1"
                :value="clip.text.radius"
                @input="editText({ radius: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div class="field">
              <label>底色留白 {{ Math.round(clip.text.padding * 100) }}%</label>
              <input
                class="range"
                type="range"
                min="0"
                max="1.2"
                step="0.05"
                :value="clip.text.padding"
                @input="editText({ padding: num(($event.target as HTMLInputElement).value, 0.35) })"
              />
            </div>
          </div>
          <div class="grid2">
            <div class="field">
              <label>字距 {{ clip.text.letterSpacing }}px</label>
              <input
                class="range"
                type="range"
                min="-5"
                max="30"
                step="1"
                :value="clip.text.letterSpacing"
                @input="editText({ letterSpacing: num(($event.target as HTMLInputElement).value) })"
              />
            </div>
            <div class="field">
              <label>行距 {{ clip.text.lineHeight.toFixed(2) }}</label>
              <input
                class="range"
                type="range"
                min="0.9"
                max="2.4"
                step="0.05"
                :value="clip.text.lineHeight"
                @input="editText({ lineHeight: num(($event.target as HTMLInputElement).value, 1.35) })"
              />
            </div>
          </div>

          <h5 style="margin-top: 12px">花字效果</h5>
          <div class="chips">
            <button
              type="button"
              class="chip"
              :class="{ on: clip.text.gradientOn }"
              @click="editText({ gradientOn: !clip.text!.gradientOn })"
            >
              <v-icon icon="mdi-gradient-horizontal" size="14"></v-icon> 渐变填充
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: clip.text.glowSize > 0 }"
              @click="editText({ glowSize: clip.text!.glowSize > 0 ? 0 : 14 })"
            >
              <v-icon icon="mdi-white-balance-sunny" size="14"></v-icon> 外发光
            </button>
            <button
              type="button"
              class="chip"
              :class="{ on: clip.text.depth > 0 }"
              @click="editText({ depth: clip.text!.depth > 0 ? 0 : 6 })"
            >
              <v-icon icon="mdi-layers-outline" size="14"></v-icon> 立体厚度
            </button>
          </div>
          <div v-if="clip.text.gradientOn" class="grid2">
            <div class="field">
              <label>渐变起</label>
              <div class="color-row">
                <input type="color" :value="clip.text.gradientFrom" @input="editText({ gradientFrom: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.gradientFrom }}</span>
              </div>
            </div>
            <div class="field">
              <label>渐变到</label>
              <div class="color-row">
                <input type="color" :value="clip.text.gradientTo" @input="editText({ gradientTo: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.gradientTo }}</span>
              </div>
            </div>
          </div>
          <div v-if="clip.text.glowSize > 0" class="grid2">
            <div class="field">
              <label>发光色</label>
              <div class="color-row">
                <input type="color" :value="clip.text.glowColor" @input="editText({ glowColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.glowColor }}</span>
              </div>
            </div>
            <div class="field">
              <label>发光大小 {{ clip.text.glowSize }}</label>
              <input
                class="range"
                type="range"
                min="1"
                max="48"
                step="1"
                :value="clip.text.glowSize"
                @input="editText({ glowSize: num(($event.target as HTMLInputElement).value, 14) })"
              />
            </div>
          </div>
          <div v-if="clip.text.depth > 0" class="grid2">
            <div class="field">
              <label>厚度色</label>
              <div class="color-row">
                <input type="color" :value="clip.text.depthColor" @input="editText({ depthColor: ($event.target as HTMLInputElement).value })" />
                <span class="color-val">{{ clip.text.depthColor }}</span>
              </div>
            </div>
            <div class="field">
              <label>厚度 {{ clip.text.depth }}</label>
              <input
                class="range"
                type="range"
                min="1"
                max="24"
                step="1"
                :value="clip.text.depth"
                @input="editText({ depth: num(($event.target as HTMLInputElement).value, 6) })"
              />
            </div>
          </div>
          <p class="sec-note">花字全部用画布现画（渐变、发光、多层偏移），不引外部素材；预览和导出结果一致。</p>
        </section>

        <!-- 文字动画 -->
        <section v-if="isText && clip.textAnim" class="sec">
          <h5>出场动画</h5>
          <div class="grid2">
            <div class="field">
              <label>进场</label>
              <select
                class="select"
                :value="clip.textAnim.in"
                @change="editAnim({ in: ($event.target as HTMLSelectElement).value as TextAnimation['in'] })"
              >
                <option v-for="a in TEXT_IN_ANIMS" :key="a.id" :value="a.id">{{ a.name }}</option>
              </select>
            </div>
            <div class="field">
              <label>出场</label>
              <select
                class="select"
                :value="clip.textAnim.out"
                @change="editAnim({ out: ($event.target as HTMLSelectElement).value as TextAnimation['out'] })"
              >
                <option v-for="a in TEXT_OUT_ANIMS" :key="a.id" :value="a.id">{{ a.name }}</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label>动画时长 {{ clip.textAnim.duration.toFixed(1) }}s</label>
            <input
              class="range"
              type="range"
              min="0.1"
              max="2"
              step="0.1"
              :value="clip.textAnim.duration"
              @input="editAnim({ duration: num(($event.target as HTMLInputElement).value, 0.4) })"
            />
          </div>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: #191922;
  border-left: 1px solid #333344;
  color: #e8e8f0;
}
.ins-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 8px 10px;
  border-bottom: 1px solid #333344;
  background: #232330;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.2px;
  color: #e8e8f0;
}
.ins-close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #777788;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.ins-close:hover {
  background: #2f2f40;
  color: #fff;
}
.ins-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}
.ins-tip {
  font-size: 11px;
  line-height: 1.7;
  color: #777788;
  margin-bottom: 12px;
}
.sec {
  border-top: 1px solid #333344;
  padding: 10px 0;
}
.sec:first-child {
  border-top: none;
  padding-top: 2px;
}
.sec h5 {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.4px;
  color: #e8e8f0;
  margin-bottom: 8px;
  line-height: 1.5;
}
.sec h5 em {
  font-style: normal;
  font-weight: 400;
  font-size: 10px;
  color: #ffd166;
}
.sec-note {
  font-size: 10px;
  line-height: 1.6;
  color: #777788;
  margin: 4px 0 6px;
}
.field {
  margin-bottom: 10px;
}
.field > label {
  display: block;
  font-size: 11px;
  color: #9999aa;
  margin-bottom: 6px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}
/* 工程设置：固定宽度标签 + 控件，一行一项，行距均匀 */
.field.proj-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.field.proj-row > label {
  flex: 0 0 78px;
  margin-bottom: 0;
  white-space: nowrap;
  line-height: 1.5;
}
.field.proj-row > .text-input,
.field.proj-row > .select,
.field.proj-row > .range,
.field.proj-row > .color-row {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}
.field.proj-row > .seg {
  flex: 1 1 auto;
  min-width: 0;
}
.field.proj-row > .range {
  width: 0;
}
.grid2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
/* 替换素材：素材名 + 按钮，展开后在面板里直接挑同类素材 */
.replace-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.replace-name {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: #c3c3d6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.replace-box {
  margin-top: 6px;
  padding: 6px;
  border: 1px solid #333344;
  border-radius: 7px;
  background: #232330;
}
.replace-search {
  width: 100%;
  padding: 5px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 11px;
  outline: none;
  transition: border-color 0.2s ease, background 0.2s ease;
}
.replace-search:hover {
  border-color: #4a4a5e;
}
.replace-search:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.replace-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 150px;
  overflow-y: auto;
  margin-top: 5px;
}
.replace-item {
  padding: 4px 7px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #cfcede;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.replace-item:hover {
  background: #2f2f40;
  color: #fff;
}
.replace-empty {
  margin: 4px 0;
  font-size: 10px;
  color: #7d7d94;
}
.replace-note {
  margin: 5px 0 0;
  font-size: 10px;
  line-height: 1.5;
  color: #7d7d94;
}
.range {
  width: 100%;
  accent-color: #7b42f5;
}
.num-input,
.text-input,
.select,
.text-area {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 12px;
  font-family: inherit;
  transition: border-color 0.2s ease, background 0.2s ease, box-shadow 0.2s ease;
}
.num-input:hover,
.text-input:hover,
.select:hover,
.text-area:hover {
  border-color: #4a4a5e;
}
.num-input:focus,
.text-input:focus,
.select:focus,
.text-area:focus {
  outline: none;
  border-color: #7b42f5;
  background: #2f2f40;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
/* 不写 option 的配色，Windows 上弹出的是白底 + 继承来的浅色字，等于看不见选项 */
.select option {
  background: #232330;
  color: #e8e8f0;
}
.num-input {
  font-variant-numeric: tabular-nums;
}
.text-area {
  resize: vertical;
  line-height: 1.6;
}
.select.mini {
  width: auto;
  padding: 2px 5px;
  font-size: 11px;
}
.color-row {
  display: flex;
  align-items: center;
  gap: 7px;
}
.color-row input[type="color"] {
  width: 30px;
  height: 24px;
  padding: 0;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  cursor: pointer;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}
.color-row input[type="color"]:hover {
  border-color: #4a4a5e;
}
.color-row input[type="color"]:focus {
  outline: none;
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.color-val {
  font-size: 10px;
  color: #9999aa;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 5px;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.chip:hover:not(:disabled) {
  background: #2f2f40;
  border-color: #4a4a5e;
  color: #e8e8f0;
}
.chip:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.chip.on {
  background: rgba(123, 66, 245, 0.18);
  border-color: #7b42f5;
  color: #ede7ff;
}
/* 删除 / 波纹删除：红色警示按钮 */
.chip.danger {
  border-color: rgba(229, 78, 94, 0.45);
  background: rgba(229, 78, 94, 0.1);
  color: #ff8a96;
}
.chip.danger:hover:not(:disabled) {
  background: rgba(229, 78, 94, 0.18);
  border-color: #e54e5e;
  color: #ffb3ba;
}
/* 定格：品牌紫强调按钮 */
.chip.accent {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
}
.chip.accent:hover:not(:disabled) {
  background: #8c5cff;
  border-color: #8c5cff;
  color: #fff;
}
.seg {
  display: flex;
  border: 1px solid #333344;
  border-radius: 7px;
  overflow: hidden;
}
.seg-btn {
  flex: 1;
  padding: 5px;
  border: none;
  background: #2b2b38;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.seg-btn:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.seg-btn.on {
  background: rgba(123, 66, 245, 0.2);
  color: #ede7ff;
}
.key-group {
  margin: 7px 0 2px;
  font-size: 10px;
  color: #6f6f86;
  letter-spacing: 0.5px;
}
.key-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3px 0;
}
.key-diamond {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #777788;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.key-diamond:hover {
  background: #2f2f40;
  color: #ffd166;
  border-color: #4a4a5e;
}
.key-diamond.on {
  background: rgba(255, 209, 102, 0.14);
  border-color: #ffd166;
  color: #ffe6a8;
}
.key-label {
  font-size: 11px;
  color: #9999aa;
  flex: 1;
}
.key-none {
  font-size: 10px;
  color: #777788;
}
.hidden-file {
  display: none;
}
.mask-list {
  margin: 7px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mask-row {
  display: flex;
  align-items: center;
  gap: 4px;
}
.mask-pick {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mask-pick em {
  font-style: normal;
  font-size: 10px;
  color: #777788;
}
.mask-row.on .mask-pick {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mask-del {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #777788;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mask-del:hover {
  background: rgba(229, 78, 94, 0.16);
  color: #ff8a96;
  border-color: #e54e5e;
}
.scope-canvas {
  display: block;
  width: 100%;
  margin: 6px 0 2px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #191922;
}
.hue-range {
  accent-color: #b07cff;
}
.marker-list {
  margin-top: 7px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.marker-row {
  display: flex;
  align-items: center;
  gap: 5px;
}
.marker-time {
  flex: 0 0 auto;
  min-width: 52px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #2b2b38;
  color: #ffd166;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease;
}
.marker-time:hover {
  background: #2f2f40;
  border-color: #4a4a5e;
}
.marker-label {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 7px;
  border: 1px solid #2e2e39;
  border-radius: 5px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 11px;
  font-family: inherit;
}
.marker-del {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #777788;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.marker-del:hover {
  background: rgba(229, 78, 94, 0.16);
  color: #ff8a96;
}
</style>
