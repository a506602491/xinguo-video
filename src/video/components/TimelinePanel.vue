<script setup lang="ts">
/**
 * 时间线：标尺 + 轨道 + 片段块，全部用像素绝对定位。
 *
 * 换算只有一个：像素 = 秒 × ui.zoom。zoom 由右下角滑杆改（Ctrl+滚轮也行），
 * 横向滚动位置记在 ui.scrollLeft，左侧轨道头和标尺跟着它一起滚，两边才不会错位。
 *
 * 拖动一律「按下时 captureOnce、松手时 commitCapture」：中间改几十次只算一步撤销，
 * 否则拖一下片段要按几十次 Ctrl+Z 才回得来。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { DRAG_ASSET_MIME, assetById, assetUsable } from "../media/library";
import {
  addAssetClip,
  addAdjustmentClip,
  addClipGainPoint,
  addMarker,
  addTrack,
  captureOnce,
  closeGaps,
  commitCapture,
  copyClip,
  createCompound,
  clearRange,
  clipSpan,
  detachAudio,
  displayTracks,
  dissolveCompound,
  dragSelection,
  dropCapture,
  duplicateClip,
  duplicateSelected,
  duration as projectDuration,
  exportRange,
  setInPoint,
  setOutPoint,
  FREEZE_DURATION,
  freezeAtPlayhead,
  expandGroups,
  findClip,
  groupSelection,
  hasClipboard,
  moveClip,
  moveTrack,
  pasteClip,
  patchTrack,
  project,
  redo,
  removeClip,
  removeSelected,
  removeClipGainPoint,
  removeMarker,
  removeTrack,
  renameMarker,
  rippleDeleteClip,
  rollClip,
  selectClip,
  selectedClip,
  selectedClips,
  selectionCount,
  selectionOrigins,
  setClipFade,
  setClipGainPoint,
  slideClip,
  slipClip,
  snapTimeInfo,
  sortedMarkers,
  splitAllAtPlayhead,
  splitClip,
  trimClip,
  ui,
  undo,
  ungroupSelection,
  canUndo,
  canRedo,
  type SelectionOrigin,
} from "../project";
import { alignSelectedByWaveform } from "../audio/align";
import { transitionByType } from "../presets";
import FilmStrip from "./FilmStrip.vue";
import { engine, timecode } from "../session";
import type { Clip, Marker, MediaAsset, Track, TrackKind } from "../types";

const LANE_H = 56;
const HEAD_W = 210;
const RULER_H = 26;
/** 时间线右边留这么长的空白，方便把片段往后拖 */
const TAIL_SEC = 20;

const { success: alertSuccess, error: alertError } = useAlert();

const scrollEl = ref<HTMLDivElement | null>(null);
const headsEl = ref<HTMLDivElement | null>(null);
const lanesEl = ref<HTMLDivElement | null>(null);

/* ------------------------------------------------------------------ 右键菜单 */

const ctxMenu = reactive({ open: false, x: 0, y: 0, clipId: "", trackId: "" });

function openClipMenu(e: MouseEvent, clip: Clip) {
  e.preventDefault();
  e.stopPropagation();
  if (!ui.selectedClipIds.includes(clip.id)) selectClip(clip.id);
  // 菜单按视口定位，贴边时往里收，别让下面几项跑到屏幕外
  ctxMenu.x = Math.min(e.clientX, Math.max(8, window.innerWidth - 230));
  ctxMenu.y = Math.min(e.clientY, Math.max(8, window.innerHeight - 480));
  ctxMenu.clipId = clip.id;
  ctxMenu.trackId = clip.trackId;
  ctxMenu.open = true;
}

function closeMenu() {
  ctxMenu.open = false;
}

function onWindowPointerDown() {
  if (ctxMenu.open) closeMenu();
}

function onMenuKey(e: KeyboardEvent) {
  if (e.key === "Escape") closeMenu();
}

function menuSplit() {
  splitClip(ctxMenu.clipId, ui.playhead);
  closeMenu();
}

function menuSplitAll() {
  splitAllAtPlayhead();
  closeMenu();
}

function menuDuplicate() {
  duplicateClip(ctxMenu.clipId);
  closeMenu();
}

function menuCopy() {
  copyClip(ctxMenu.clipId);
  closeMenu();
}

function menuPaste() {
  pasteClip({ trackId: ctxMenu.trackId });
  closeMenu();
}

function menuRippleDelete() {
  rippleDeleteClip(ctxMenu.clipId);
  closeMenu();
}

function menuRemove() {
  removeClip(ctxMenu.clipId);
  closeMenu();
}

function menuCloseGaps() {
  closeGaps(ctxMenu.trackId);
  closeMenu();
}

function menuGroup() {
  if (groupSelection()) alertSuccess(`已把 ${selectionCount.value} 段编成一组`);
  closeMenu();
}

function menuUngroup() {
  if (ungroupSelection()) alertSuccess("已取消编组");
  closeMenu();
}

function menuCompound() {
  if (createCompound()) alertSuccess("已合成复合片段");
  closeMenu();
}

function menuDissolve() {
  if (dissolveCompound(ctxMenu.clipId)) alertSuccess("已拆开复合片段");
  closeMenu();
}

/** 调整层放在右键的那条视频轨上；音频/文字轨不接受调整层，退回第一条视频轨 */
function menuAddAdjustment() {
  const lane = displayTracks.value.find((t) => t.id === ctxMenu.trackId);
  const trackId = lane?.kind === "video" ? lane.id : undefined;
  const clip = addAdjustmentClip(ui.playhead, trackId);
  closeMenu();
  if (clip) alertSuccess(`已在 ${timecode(clip.start)} 加了一段 5 秒调整层`);
  else alertError("这条轨道锁着，放不了调整层");
}

function menuAlignByWaveform() {
  closeMenu();
  const res = alignSelectedByWaveform();
  if (res.moved) {
    const dir = res.offset >= 0 ? "往后" : "往前";
    alertSuccess(`已按波形对齐 ${res.moved} 段，平均${dir}挪了 ${Math.abs(res.offset).toFixed(2)} 秒`);
  } else {
    alertError(res.reason || "没能对齐");
  }
}

function menuAddMarker() {
  const m = addMarker();
  ui.selectedMarkerId = m.id;
  alertSuccess(`已在 ${timecode(m.time)} 打了标记`);
  closeMenu();
}

/** 定格：在播放头切一刀，把这一帧变成 3 秒静帧插进去，本轨后面整体后移 */
function menuFreeze() {
  const c = selectedClip.value;
  closeMenu();
  if (!c?.assetId) return alertError("这一段没有画面，定格不了");
  if (assetById(c.assetId)?.kind === "image") return alertError("图片本身就是静帧，不用再定格");
  const frozen = freezeAtPlayhead();
  if (frozen) alertSuccess(`已插入 ${FREEZE_DURATION} 秒定格`);
  else alertError("把播放头移到这一段里，再点定格");
}

/** 右键里能分离出声音的片段：有音轨的视频，且没分离过、不是定格/倒放/复合 */
const canDetach = computed(() => {
  const c = selectedClip.value;
  if (!c || c.kind !== "video" || !c.assetId || c.audioDetached || c.freeze || c.reverse || c.compoundId) return false;
  return !!assetById(c.assetId)?.hasAudio;
});

function menuDetachAudio() {
  const c = selectedClip.value;
  closeMenu();
  if (!c) return;
  if (!assetById(c.assetId)?.hasAudio) return alertError("这段素材本身没有音轨，没有可分离的声音");
  if (detachAudio(c.id)) alertSuccess("已把声音分离到音频轨，视频这一段以后不出声");
  else alertError("分离不了这一段");
}

/** 轨道音量滑杆：一串 input 合成一步撤销，和拖片段一个口径 */
let trackVolTimer: ReturnType<typeof setTimeout> | null = null;

function onTrackVolume(track: Track, e: Event) {
  const raw = Number((e.target as HTMLInputElement).value);
  const value = Math.max(0, Math.min(2, Number.isFinite(raw) ? raw : 1));
  if (!trackVolTimer) captureOnce();
  patchTrack(track.id, { volume: value });
  if (trackVolTimer) clearTimeout(trackVolTimer);
  trackVolTimer = setTimeout(() => {
    trackVolTimer = null;
    commitCapture();
  }, 700);
}

function onPaste() {
  pasteClip();
}

/* ------------------------------------------------------------------ 入点 / 出点 */

const rangeStartX = computed(() => exportRange.value.start * ui.zoom);
const rangeWidth = computed(() => Math.max(1, (exportRange.value.end - exportRange.value.start) * ui.zoom));

const contentWidth = computed(() => Math.max(900, (projectDuration.value + TAIL_SEC) * ui.zoom));
const lanesHeight = computed(() => Math.max(1, displayTracks.value.length) * LANE_H);

/* ------------------------------------------------------------------ 标尺 */

const RULER_STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];

/** 挑一个刻度间距：让相邻两个大刻度至少隔 70px，太密了数字会叠在一起 */
const rulerStep = computed(() => {
  for (const s of RULER_STEPS) if (s * ui.zoom >= 70) return s;
  return RULER_STEPS[RULER_STEPS.length - 1];
});

const rulerTicks = computed(() => {
  const step = rulerStep.value;
  const total = projectDuration.value + TAIL_SEC;
  const out: { x: number; label: string; major: boolean }[] = [];
  const count = Math.ceil(total / step);
  for (let i = 0; i <= count; i++) {
    const t = i * step;
    const label =
      t >= 60 ? `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}` : `${t.toFixed(step < 1 ? 1 : 0)}s`;
    out.push({ x: t * ui.zoom, label, major: i % 5 === 0 || step >= 1 });
  }
  return out;
});

/* ------------------------------------------------------------------ 片段外观 */

function clipStyle(clip: Clip) {
  return {
    left: `${clip.start * ui.zoom}px`,
    width: `${Math.max(6, clip.duration * ui.zoom)}px`,
  };
}

/** 时间线可视宽度：胶片按它决定画可视区附近的哪几格 */
const viewportW = ref(900);

/**
 * 波形：按片段真正用到的素材区间取峰值，画成镜像折线。
 * 采样密度跟着像素走（最多吃满缓存桶数），放大后不会变成几根粗线；
 * 变速曲线、倒放、裁剪都通过 clipSpan + sourceIn 换算，始终对齐轨道上的画面。
 */
function wavePoints(clip: Clip, asset: MediaAsset | undefined, width: number, height: number): string {
  const peaks = asset?.peaks ?? [];
  if (!peaks.length || !asset || asset.duration <= 0 || width <= 4) return "";
  const span = clipSpan(clip);
  if (span <= 0) return "";
  const from = clip.sourceIn;
  const to = clip.sourceIn + span;
  const n = Math.max(2, Math.min(peaks.length, Math.ceil(width / 2), 1600));
  const h = Math.max(4, height);
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const ratio = i / (n - 1);
    // 倒放时画面从素材尾部往头走，波形也跟着反过来才对得上
    const source = clip.reverse ? to - span * ratio : from + span * ratio;
    const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor((source / asset.duration) * peaks.length)));
    const v = Math.max(0.02, Math.min(1, peaks[idx] ?? 0));
    const x = ratio * width;
    pts.push(`${x.toFixed(1)},${(h / 2 - (v * h) / 2).toFixed(1)}`);
    pts.push(`${x.toFixed(1)},${(h / 2 + (v * h) / 2).toFixed(1)}`);
  }
  return pts.join(" ");
}

/* ------------------------------------------- 片段上的音量包络 / 淡入淡出把手 */

const CLIP_H = LANE_H - 6;

/** 有声音可以调包络的片段：音频轨、带音频的视频、复合片段；文字/调整层没有声音 */
function envCapable(clip: Clip): boolean {
  if (clip.adjustment || clip.kind === "text") return false;
  if (clip.kind === "audio" || clip.compoundId) return true;
  return !!assetById(clip.assetId)?.hasAudio;
}

/** 0~2 的增益映射到片段高度：1 = 中线，2 = 顶，0 = 底（与属性面板的包络编辑器同口径） */
function envY(v: number): number {
  return CLIP_H - (Math.max(0, Math.min(2, v)) / 2) * CLIP_H;
}

function envVisible(clip: Clip): boolean {
  return envCapable(clip) && clip.gainKeys.length > 0;
}

/** 包络折线：首尾按第一个/最后一个点向两侧延伸，和 curveValue 的取值方式一致 */
function envPolyline(clip: Clip, width: number): string {
  const keys = clip.gainKeys;
  if (!keys.length || width <= 4) return "";
  const pts = [`0,${envY(keys[0].v).toFixed(1)}`];
  for (const p of keys) pts.push(`${(p.x * width).toFixed(1)},${envY(p.v).toFixed(1)}`);
  pts.push(`${width.toFixed(1)},${envY(keys[keys.length - 1].v).toFixed(1)}`);
  return pts.join(" ");
}

interface FadeDrag {
  clipId: string;
  side: "in" | "out";
  startX: number;
  value: number;
}
interface EnvDrag {
  clipId: string;
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

const fadeDrag = ref<FadeDrag | null>(null);
const envDrag = ref<EnvDrag | null>(null);

function onFadeDown(e: PointerEvent, clip: Clip, side: "in" | "out") {
  if (e.button !== 0) return;
  e.stopPropagation();
  const track = displayTracks.value.find((t) => t.id === clip.trackId);
  if (track?.locked || clip.duration <= 0) return;
  captureOnce();
  fadeDrag.value = {
    clipId: clip.id,
    side,
    startX: e.clientX,
    value: side === "in" ? clip.fadeIn : clip.fadeOut,
  };
}

function onFadeMove(e: PointerEvent) {
  const d = fadeDrag.value;
  if (!d) return;
  const dt = (e.clientX - d.startX) / ui.zoom;
  setClipFade(d.clipId, d.side, d.value + (d.side === "in" ? dt : -dt));
}

function onGainDown(e: PointerEvent, clip: Clip, index: number) {
  if (e.button !== 0) return;
  e.stopPropagation();
  const track = displayTracks.value.find((t) => t.id === clip.trackId);
  if (track?.locked) return;
  const svg = (e.currentTarget as SVGElement).ownerSVGElement;
  const rect = (svg ?? (e.currentTarget as Element)).getBoundingClientRect();
  captureOnce();
  envDrag.value = {
    clipId: clip.id,
    index,
    left: rect.left,
    top: rect.top,
    width: Math.max(1, rect.width),
    height: Math.max(1, rect.height),
  };
}

function onGainMove(e: PointerEvent) {
  const d = envDrag.value;
  if (!d) return;
  const x = (e.clientX - d.left) / d.width;
  const v = (1 - (e.clientY - d.top) / d.height) * 2;
  setClipGainPoint(d.clipId, d.index, x, v);
}

/** Shift + 双击片段：在指针位置补一个 0dB 包络点，随后可以上下拖 */
function onClipDblClick(e: MouseEvent, clip: Clip) {
  if (e.shiftKey && envCapable(clip)) {
    e.stopPropagation();
    e.preventDefault();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(1, rect.width);
    addClipGainPoint(clip.id, x, 1);
    return;
  }
  selectClip(clip.id);
}

const SHAPE_NAMES: Record<string, string> = { rect: "矩形框", ellipse: "椭圆圈", line: "直线", arrow: "箭头", freehand: "手绘" };

const clipLabel = (clip: Clip) => {
  if (clip.adjustment) return "调整层";
  if (clip.shape) return SHAPE_NAMES[clip.shape.kind] || "标注";
  if (clip.kind === "text") return (clip.text?.text || "文字").split("\n")[0].slice(0, 30);
  const name = assetById(clip.assetId)?.name || "素材缺失";
  return clip.multicam ? `${name} · 机位 ${clip.multicam.angle + 1}` : name;
};

const isBroken = (clip: Clip) => clip.kind !== "text" && !clip.adjustment && !assetById(clip.assetId);

const clipColor = (track: Track, clip?: Clip) =>
  clip?.adjustment
    ? "#6d4ea8"
    : track.kind === "text"
      ? "#7c5cff"
      : track.kind === "audio"
        ? "#0ea5a3"
        : "#2f6fed";

/* ------------------------------------------------------------------ 拖动 */

type DragMode = "none" | "playhead" | "move" | "trimStart" | "trimEnd" | "slip" | "slide" | "rollStart" | "rollEnd";
const dragMode = ref<DragMode>("none");
let dragClipId = "";
let dragStartX = 0;
let dragStartY = 0;
let dragOrigStart = 0;
let dragOrigDuration = 0;
let dragOrigSourceIn = 0;
let dragTrackId = "";
let dragStartLane = -1;
let dragOrigins: SelectionOrigin[] = [];
let dragModifier = false;
let dragAsset: MediaAsset | undefined;
let moved = false;
/** 正在做专业编辑手势的片段 id：模板据此加一圈提示描边 */
const dragEditId = ref("");
/** 跟手的小标签：滑移 / 滑动 / 滚动时显示实际位移了多少帧 */
const edgeHint = reactive({ show: false, label: "", frames: 0, x: 0, y: 0 });

function timeAt(clientX: number): number {
  const rect = scrollEl.value?.getBoundingClientRect();
  if (!rect) return 0;
  return Math.max(0, (clientX - rect.left + (scrollEl.value?.scrollLeft ?? 0)) / ui.zoom);
}

/** 吸附并顺手记下吸到了哪条线：时间线上画一条竖线，让人知道是跟谁对齐的 */
function snapWithGuide(t: number, ignoreId: string | string[] = ""): number {
  const hit = snapTimeInfo(t, ignoreId);
  ui.snapLine = hit.kind ? hit.line : -1;
  ui.snapKind = hit.kind;
  return hit.time;
}

function clearSnapGuide() {
  ui.snapLine = -1;
  ui.snapKind = "";
}

const SNAP_KIND_LABEL: Record<string, string> = {
  origin: "起点",
  playhead: "播放头",
  marker: "标记",
  range: "入点/出点",
  clip: "片段边缘",
};
const snapLabel = computed(() => SNAP_KIND_LABEL[ui.snapKind] ?? "");

/** 指针落在第几条显示轨道上；落在空白处返回 -1 */
function laneIndexAt(clientY: number): number {
  const rect = lanesEl.value?.getBoundingClientRect();
  if (!rect) return -1;
  return Math.floor((clientY - rect.top) / LANE_H);
}

function onRulerDown(e: PointerEvent) {
  if (e.button !== 0) return;
  closeMenu();
  dragMode.value = "playhead";
  engine.pause();
  seekTo(timeAt(e.clientX));
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onClipDown(e: PointerEvent, clip: Clip, mode: DragMode) {
  if (e.button !== 0) return;
  closeMenu();
  const track = displayTracks.value.find((t) => t.id === clip.trackId);
  if (track?.locked) return;
  e.stopPropagation();
  dragModifier = e.ctrlKey || e.metaKey || e.shiftKey;
  if (mode === "move") {
    if (e.ctrlKey || e.metaKey) selectClip(clip.id, { additive: true });
    else if (e.shiftKey) selectClip(clip.id, { range: true });
    else if (!ui.selectedClipIds.includes(clip.id)) selectClip(clip.id);
  } else {
    // 拖两端只改这一段，多选时也先收敛到它，免得缩错对象
    selectClip(clip.id);
  }
  // Alt 是专业编辑手势的修饰键：拖本体 = 滑移内容，Alt+Shift 拖本体 = 滑动；
  // 拖两端时 Alt = 滚动剪辑点。原有点击/框选/普通拖动完全不受影响。
  let real: DragMode = mode;
  if (e.altKey) {
    if (mode === "move") real = e.shiftKey ? "slide" : "slip";
    else if (mode === "trimStart") real = "rollStart";
    else if (mode === "trimEnd") real = "rollEnd";
  }
  dragMode.value = real;
  dragEditId.value = real === "slip" || real === "slide" || real === "rollStart" || real === "rollEnd" ? clip.id : "";
  dragClipId = clip.id;
  dragTrackId = clip.trackId;
  dragStartLane = displayTracks.value.findIndex((t) => t.id === clip.trackId);
  dragOrigins = mode === "move" && selectionCount.value > 1 ? selectionOrigins() : [];
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  dragOrigStart = clip.start;
  dragOrigDuration = clip.duration;
  dragOrigSourceIn = clip.sourceIn;
  dragAsset = clip.assetId ? assetById(clip.assetId) : undefined;
  moved = false;
  captureOnce();
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

const assetOfClip = (c: Clip) => (c.assetId ? assetById(c.assetId) : undefined);

/** 手势提示：跟着指针走，显示实际挪了多少帧（被边界夹住时也真实） */
function showEdgeHint(e: PointerEvent, label: string, seconds: number) {
  edgeHint.show = true;
  edgeHint.label = label;
  edgeHint.frames = Math.round(seconds * project.fps);
  edgeHint.x = Math.max(8, Math.min(window.innerWidth - 160, e.clientX + 14));
  edgeHint.y = Math.max(8, e.clientY - 36);
}

function onDragMove(e: PointerEvent) {
  if (marqueeStart) {
    updateMarquee(e);
    return;
  }
  if (fadeDrag.value) {
    onFadeMove(e);
    return;
  }
  if (envDrag.value) {
    onGainMove(e);
    return;
  }
  if (dragMode.value === "none") return;
  if (dragMode.value === "playhead") {
    seekTo(timeAt(e.clientX));
    return;
  }
  const dt = (e.clientX - dragStartX) / ui.zoom;
  if (Math.abs(e.clientX - dragStartX) > 2 || Math.abs(e.clientY - dragStartY) > 2) moved = true;
  if (dragMode.value === "move") {
    const target = snapWithGuide(Math.max(0, dragOrigStart + dt), dragClipId);
    if (dragOrigins.length > 1) {
      const idx = laneIndexAt(e.clientY);
      const laneDelta = idx >= 0 && dragStartLane >= 0 ? idx - dragStartLane : 0;
      dragSelection(dragOrigins, target - dragOrigStart, laneDelta);
    } else {
      const idx = laneIndexAt(e.clientY);
      const lane = idx >= 0 ? displayTracks.value[idx] : undefined;
      const clip = selectedClip.value;
      const kind = clip?.kind;
      const trackId = lane && kind && lane.kind === kind && !lane.locked ? lane.id : dragTrackId;
      moveClip(dragClipId, trackId, target);
    }
  } else if (dragMode.value === "trimStart") {
    trimClip(dragClipId, "start", snapWithGuide(dragOrigStart + dt, dragClipId));
  } else if (dragMode.value === "trimEnd") {
    trimClip(dragClipId, "end", snapWithGuide(dragOrigStart + dragOrigDuration + dt, dragClipId), dragAsset);
  } else if (dragMode.value === "slip") {
    const current = findClip(dragClipId)?.clip;
    if (current) {
      // 目标入点按绝对时间算，拖到素材头/尾被夹住后还能往回拖
      slipClip(dragClipId, dragOrigSourceIn + dt - current.sourceIn, assetOfClip(current));
      showEdgeHint(e, "滑移内容", current.sourceIn - dragOrigSourceIn);
      clearSnapGuide();
    }
  } else if (dragMode.value === "slide") {
    const current = findClip(dragClipId)?.clip;
    if (current) {
      const target = snapWithGuide(Math.max(0, dragOrigStart + dt), dragClipId);
      slideClip(dragClipId, target - current.start, assetOfClip);
      showEdgeHint(e, "滑动片段", current.start - dragOrigStart);
    }
  } else if (dragMode.value === "rollStart" || dragMode.value === "rollEnd") {
    const edge = dragMode.value === "rollStart" ? "start" : "end";
    const base = edge === "start" ? dragOrigStart : dragOrigStart + dragOrigDuration;
    const current = findClip(dragClipId)?.clip;
    if (current) {
      // 公共边界本身也是邻居的边：吸附时要同时忽略两边，否则会被旧位置吸住
      const track = displayTracks.value.find((t) => t.id === current.trackId);
      const sorted = track ? [...track.clips].sort((a, b) => a.start - b.start) : [];
      const i = sorted.findIndex((c) => c.id === dragClipId);
      const nb = edge === "start" ? sorted[i - 1] : sorted[i + 1];
      const ignore = nb ? [dragClipId, nb.id] : [dragClipId];
      const target = snapWithGuide(base + dt, ignore);
      rollClip(dragClipId, edge, target, assetOfClip);
      const now = edge === "start" ? current.start : current.start + current.duration;
      showEdgeHint(e, "滚动剪辑点", now - base);
    }
  }
}

function onDragEnd() {
  if (marqueeStart) {
    endMarquee();
    return;
  }
  if (fadeDrag.value || envDrag.value) {
    fadeDrag.value = null;
    envDrag.value = null;
    commitCapture();
    return;
  }
  if (dragMode.value === "none") return;
  clearSnapGuide();
  const mode = dragMode.value;
  const clickedId = dragClipId;
  const wasDrag = mode !== "playhead";
  dragMode.value = "none";
  dragClipId = "";
  dragEditId.value = "";
  edgeHint.show = false;
  dragAsset = undefined;
  if (wasDrag) {
    if (moved) commitCapture();
    else {
      dropCapture();
      // 只是点了一下（没拖、没按修饰键）：多选收敛到这一段
      if (mode === "move" && !dragModifier && clickedId && ui.selectedClipIds.length > 1) selectClip(clickedId);
    }
  }
  dragOrigins = [];
  dragStartLane = -1;
  dragModifier = false;
}

/* ------------------------------------------------------- 从素材库拖进来 */

const dropLaneId = ref("");

function onLanesDragOver(e: DragEvent) {
  if (!e.dataTransfer?.types.includes(DRAG_ASSET_MIME)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  const idx = laneIndexAt(e.clientY);
  dropLaneId.value = idx >= 0 ? displayTracks.value[idx]?.id ?? "" : "";
}

function onLanesDragLeave() {
  dropLaneId.value = "";
}

function onLanesDrop(e: DragEvent) {
  const id = e.dataTransfer?.getData(DRAG_ASSET_MIME);
  dropLaneId.value = "";
  if (!id) return;
  e.preventDefault();
  const asset = assetById(id);
  if (!asset || !assetUsable(asset)) return;
  const idx = laneIndexAt(e.clientY);
  const track = idx >= 0 ? displayTracks.value[idx] : undefined;
  if (track?.kind === "text") return;
  // 视频素材拖到音频轨：只把声音铺上去，画面不进这条轨
  const audioOnly = track?.kind === "audio" && asset.kind !== "audio";
  if (audioOnly && !asset.hasAudio) return;
  addAssetClip(asset, {
    at: Math.max(0, timeAt(e.clientX)),
    trackId: track && !audioOnly ? track.id : undefined,
    audioOnly,
  });
}

function seekTo(t: number) {
  engine.seek(Math.max(0, Math.min(t, projectDuration.value)));
}

/* ------------------------------------------------------------ 框选 */

interface MarqueeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const marquee = ref<MarqueeRect | null>(null);
let marqueeStart: { x: number; y: number } | null = null;
/** 按住 Ctrl/Shift 框选是往现有选中里加，否则先清空再框 */
let marqueeAdditive = false;
let marqueeBase: string[] = [];

function lanePoint(e: PointerEvent): { x: number; y: number } | null {
  const lanes = lanesEl.value;
  if (!lanes) return null;
  const rect = lanes.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
    y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
  };
}

function onLaneDown(e: PointerEvent) {
  // 空白处按下：既取消选中，也开始框选（拖动时才真的画出框）
  if (e.button !== 0) return;
  closeMenu();
  const p = lanePoint(e);
  if (!p) return;
  marqueeStart = p;
  marqueeAdditive = e.ctrlKey || e.metaKey || e.shiftKey;
  marqueeBase = marqueeAdditive ? [...ui.selectedClipIds] : [];
  marquee.value = { x: p.x, y: p.y, w: 0, h: 0 };
  if (!marqueeAdditive) selectClip("");
}

function updateMarquee(e: PointerEvent) {
  if (!marqueeStart) return;
  const p = lanePoint(e);
  if (!p) return;
  const left = Math.min(marqueeStart.x, p.x);
  const top = Math.min(marqueeStart.y, p.y);
  const w = Math.abs(p.x - marqueeStart.x);
  const h = Math.abs(p.y - marqueeStart.y);
  marquee.value = { x: left, y: top, w, h };
  if (w < 3 && h < 3) return;
  const ids = new Set(marqueeBase);
  displayTracks.value.forEach((track, laneIdx) => {
    const laneTop = laneIdx * LANE_H;
    // 轨道行与框在纵向有交叠，再看片段在横向是否碰上
    if (laneTop + LANE_H < top || laneTop > top + h) return;
    for (const clip of track.clips) {
      const x1 = clip.start * ui.zoom;
      const x2 = (clip.start + clip.duration) * ui.zoom;
      if (x2 >= left && x1 <= left + w) ids.add(clip.id);
    }
  });
  const list = expandGroups([...ids]);
  ui.selectedClipIds = list;
  ui.selectedClipId = list.length ? list[list.length - 1] : "";
}

function endMarquee() {
  marqueeStart = null;
  marquee.value = null;
  marqueeBase = [];
  marqueeAdditive = false;
}

/* ------------------------------------------------------------------ 标记点 */

const editingMarkerId = ref("");
const editingMarkerLabel = ref("");

function onMarkerClick(e: MouseEvent, m: Marker) {
  if (e.altKey) {
    removeMarker(m.id);
    return;
  }
  ui.selectedMarkerId = m.id;
  seekTo(m.time);
}

function startMarkerRename(m: Marker) {
  editingMarkerId.value = m.id;
  editingMarkerLabel.value = m.label;
}

function focusMarkerInput(el: unknown) {
  const input = el as HTMLInputElement | null;
  if (input && document.activeElement !== input) {
    input.focus();
    input.select();
  }
}

function finishMarkerRename() {
  if (!editingMarkerId.value) return;
  renameMarker(editingMarkerId.value, editingMarkerLabel.value);
  editingMarkerId.value = "";
}

function cancelMarkerRename() {
  editingMarkerId.value = "";
}

function onAddMarker() {
  const m = addMarker();
  ui.selectedMarkerId = m.id;
  alertSuccess(`已在 ${timecode(m.time)} 打了标记「${m.label}」`);
}

const selectedHasGroup = computed(() => selectedClips.value.some((c) => !!c.groupId));
const selectedIsCompound = computed(() => !!selectedClip.value?.compoundId);

/* ------------------------------------------------------------------ 操作 */

function onSplit() {
  const clip = selectedClip.value;
  if (!clip) return;
  const at = ui.playhead;
  if (at <= clip.start || at >= clip.start + clip.duration) return;
  splitClip(clip.id, at);
}

function onDuplicate() {
  if (selectionCount.value > 1) duplicateSelected();
  else if (selectedClip.value) duplicateClip(selectedClip.value.id);
}

function onRemove() {
  if (selectionCount.value > 1) removeSelected();
  else if (selectedClip.value) removeClip(selectedClip.value.id);
}

function onAddTrack(kind: TrackKind) {
  addTrack(kind);
}

function onRemoveTrack(track: Track) {
  removeTrack(track.id);
}

const zoomIn = () => { ui.zoom = Math.min(600, ui.zoom * 1.25); };
const zoomOut = () => { ui.zoom = Math.max(5, ui.zoom / 1.25); };
const zoomFit = () => {
  const w = (scrollEl.value?.clientWidth ?? 900) - 20;
  ui.zoom = Math.max(5, Math.min(600, w / Math.max(1, projectDuration.value)));
};

function onWheel(e: WheelEvent) {
  const el = scrollEl.value;
  if (!el) return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const before = timeAt(e.clientX);
    ui.zoom = Math.max(5, Math.min(600, ui.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    // 缩放要围着鼠标那个时间点，否则一放大就找不到刚才在看的地方
    void nextTick(() => {
      const rect = el.getBoundingClientRect();
      el.scrollLeft = Math.max(0, before * ui.zoom - (e.clientX - rect.left));
      // 缩放是围绕鼠标位置改的，不是用户想甩开播放头
      followScrollLeft = el.scrollLeft;
    });
    return;
  }
  // 轨道多到装不下时，滚轮先用来上下看轨道；Shift+滚轮或触控板横滑仍然横着走时间线
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    e.preventDefault();
    el.scrollLeft += e.deltaX || e.deltaY;
    return;
  }
  if (el.scrollHeight > el.clientHeight + 1) {
    // 指针停在左边轨道头上时，原生滚轮滚不到 .tl-scroll，这里手动带着它滚
    e.preventDefault();
    el.scrollTop += e.deltaY;
    return;
  }
  e.preventDefault();
  el.scrollLeft += e.deltaY;
}

/** 上一次替播放头滚到的位置：滚到别的值就说明是用户自己在拖，自动跟随先让开 */
let followScrollLeft = -1;
/** 用户手动滚过时间线后暂停自动跟随，否则播放中每帧都被拽回播放头，永远滚不到两头 */
let followPaused = false;
/** 上一帧播放头：一次跳半秒以上是 seek 过来的，重新开始跟随 */
let lastPlayhead = 0;

function onScroll() {
  const el = scrollEl.value;
  if (!el) return;
  // 播放中用户拖滚动条/滚轮：让出自动跟随，别一边拖一边被拉回播放头
  if (Math.abs(el.scrollLeft - followScrollLeft) > 1) followPaused = true;
  ui.scrollLeft = el.scrollLeft;
  // 轨道头和时间线横向一起滚，纵向也得对齐，否则多轨时标题和片段会错位
  if (headsEl.value && Math.abs(headsEl.value.scrollTop - el.scrollTop) > 0.5) {
    headsEl.value.scrollTop = el.scrollTop;
  }
  if (ctxMenu.open) closeMenu();
}

/** 播放头跑出可视区就跟着滚，否则播一会儿画面就看不见了 */
watch(
  () => ui.playhead,
  (t) => {
    const el = scrollEl.value;
    if (Math.abs(t - lastPlayhead) > 0.5) followPaused = false;
    lastPlayhead = t;
    if (!el || !ui.playing || followPaused) return;
    const x = t * ui.zoom;
    if (x < el.scrollLeft + 40 || x > el.scrollLeft + el.clientWidth - 80) {
      el.scrollLeft = Math.max(0, x - el.clientWidth * 0.35);
      // 浏览器可能把它夹到最右，读回来记下真实值，否则下一次 scroll 会被当成用户拖动
      followScrollLeft = el.scrollLeft;
    }
  }
);

watch(
  () => ui.playing,
  (p) => {
    if (!p) return;
    // 每次开始播放都从「跟着播放头」起步；记下当前位置，别把上一轮拖动的余波当成新的手动滚动
    followPaused = false;
    followScrollLeft = scrollEl.value ? scrollEl.value.scrollLeft : -1;
  }
);

watch(
  () => ui.scrollLeft,
  (v) => {
    const el = scrollEl.value;
    if (el && Math.abs(el.scrollLeft - v) > 1) el.scrollLeft = v;
  }
);

let vpObserver: ResizeObserver | null = null;

onMounted(() => {
  if (scrollEl.value) {
    scrollEl.value.scrollLeft = ui.scrollLeft;
    followScrollLeft = scrollEl.value.scrollLeft;
    viewportW.value = scrollEl.value.clientWidth || 900;
    vpObserver = new ResizeObserver(() => {
      viewportW.value = scrollEl.value?.clientWidth || 900;
    });
    vpObserver.observe(scrollEl.value);
  }
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd);
  window.addEventListener("pointercancel", onDragEnd);
  window.addEventListener("pointerdown", onWindowPointerDown);
  window.addEventListener("keydown", onMenuKey);
});

onBeforeUnmount(() => {
  // 轨道音量还压在 700ms 里就离开：先把这一步落栈
  if (trackVolTimer) {
    clearTimeout(trackVolTimer);
    trackVolTimer = null;
    commitCapture();
  }
  vpObserver?.disconnect();
  vpObserver = null;
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragEnd);
  window.removeEventListener("pointercancel", onDragEnd);
  window.removeEventListener("pointerdown", onWindowPointerDown);
  window.removeEventListener("keydown", onMenuKey);
});

const playheadX = computed(() => ui.playhead * ui.zoom);
const trackKinds: { kind: TrackKind; label: string; icon: string }[] = [
  { kind: "video", label: "视频轨", icon: "mdi-filmstrip" },
  { kind: "audio", label: "音频轨", icon: "mdi-waveform" },
  { kind: "text", label: "文字轨", icon: "mdi-format-text" },
];
</script>

<template>
  <div class="timeline" @wheel="onWheel">
    <div class="tl-toolbar">
      <!-- 顶栏已经有撤销/重做和时间码；窗口窄的时候这一组先藏起来，别把时间线工具挤到换行 -->
      <div class="tb-group tb-dup">
        <button type="button" class="tb-btn" :disabled="!canUndo" title="撤销 (Ctrl+Z)" @click="undo">
          <v-icon icon="mdi-undo" size="16"></v-icon>
        </button>
        <button type="button" class="tb-btn" :disabled="!canRedo" title="重做 (Ctrl+Y)" @click="redo">
          <v-icon icon="mdi-redo" size="16"></v-icon>
        </button>
      </div>
      <div class="tb-group">
        <button type="button" class="tb-btn" :disabled="!selectedClip" title="在播放头处分割 (S)" @click="onSplit">
          <v-icon icon="mdi-content-cut" size="16"></v-icon>
          分割
        </button>
        <button type="button" class="tb-btn" :disabled="!selectedClip" title="复制一份接在后面 (Ctrl+D)" @click="onDuplicate">
          <v-icon icon="mdi-content-copy" size="16"></v-icon>
          复制
        </button>
        <button type="button" class="tb-btn" :disabled="!hasClipboard" title="粘贴到播放头 (Ctrl+V)" @click="onPaste">
          <v-icon icon="mdi-content-paste" size="16"></v-icon>
          粘贴
        </button>
        <button type="button" class="tb-btn danger" :disabled="!selectedClip" title="删除片段 (Del)" @click="onRemove">
          <v-icon icon="mdi-trash-can-outline" size="16"></v-icon>
          删除
        </button>
        <button type="button" class="tb-btn" title="在播放头处打标记 (M)" @click="onAddMarker">
          <v-icon icon="mdi-flag-plus-outline" size="16"></v-icon>
          标记
        </button>
      </div>
      <div class="tb-group">
        <button
          type="button"
          class="tb-btn"
          :class="{ on: ui.inPoint >= 0 }"
          title="把入点设在播放头 (I)：导出只导这一截"
          @click="setInPoint(ui.playhead)"
        >
          <v-icon icon="mdi-arrow-collapse-right" size="16"></v-icon>
          入点
        </button>
        <button
          type="button"
          class="tb-btn"
          :class="{ on: ui.outPoint >= 0 }"
          title="把出点设在播放头 (O)"
          @click="setOutPoint(ui.playhead)"
        >
          <v-icon icon="mdi-arrow-collapse-left" size="16"></v-icon>
          出点
        </button>
        <button type="button" class="tb-btn" :disabled="!exportRange.active" title="清掉入点出点，回到导整条" @click="clearRange()">
          <v-icon icon="mdi-restore" size="16"></v-icon>
          清范围
        </button>
      </div>
      <span class="tb-time">{{ timecode(ui.playhead) }} / {{ timecode(projectDuration) }}</span>
      <span v-if="exportRange.active" class="tb-range">
        导出 {{ timecode(exportRange.start) }} → {{ timecode(exportRange.end) }}
      </span>
      <div class="tb-spacer"></div>
      <div class="tb-group">
        <button
          type="button"
          class="tb-btn"
          :class="{ on: ui.snap }"
          title="吸附到播放头和其它片段的边缘"
          @click="ui.snap = !ui.snap"
        >
          <v-icon icon="mdi-magnet" size="16"></v-icon>
          吸附
        </button>
        <v-menu location="top start" :close-on-content-click="true">
          <template #activator="{ props }">
            <button type="button" class="tb-btn" v-bind="props" title="加一条轨道">
              <v-icon icon="mdi-plus" size="16"></v-icon>
              轨道
            </button>
          </template>
          <v-list density="compact" class="tl-menu">
            <v-list-item v-for="k in trackKinds" :key="k.kind" @click="onAddTrack(k.kind)">
              <v-list-item-title class="tl-menu-item">
                <v-icon :icon="k.icon" size="15"></v-icon>
                加一条{{ k.label }}
              </v-list-item-title>
            </v-list-item>
          </v-list>
        </v-menu>
      </div>
      <div class="tb-group zoom">
        <button type="button" class="tb-btn icon-only" title="缩小时间线" @click="zoomOut">
          <v-icon icon="mdi-minus" size="16"></v-icon>
        </button>
        <input
          v-model.number="ui.zoom"
          class="zoom-slider"
          type="range"
          min="5"
          max="600"
          step="1"
          title="时间线比例（也可以 Ctrl+滚轮）"
        />
        <button type="button" class="tb-btn icon-only" title="放大时间线" @click="zoomIn">
          <v-icon icon="mdi-plus" size="16"></v-icon>
        </button>
        <button type="button" class="tb-btn" title="缩到刚好放下整条时间线" @click="zoomFit">
          <v-icon icon="mdi-arrow-expand-horizontal" size="16"></v-icon>
          全览
        </button>
      </div>
    </div>

    <div class="tl-body">
      <div ref="headsEl" class="tl-heads" :style="{ width: `${HEAD_W}px` }">
        <div class="tl-corner" :style="{ height: `${RULER_H}px` }">
          <span>{{ project.width }}×{{ project.height }}</span>
          <span>{{ project.fps }}fps</span>
        </div>
        <div
          v-for="(track, i) in displayTracks"
          :key="track.id"
          class="tl-head"
          :class="{ locked: track.locked }"
          :style="{ height: `${LANE_H}px` }"
        >
          <div class="th-top">
            <span class="th-name" :style="{ borderColor: clipColor(track) }">{{ track.name }}</span>
            <span class="th-btns">
              <button
                type="button"
                class="th-btn"
                :class="{ on: !track.hidden }"
                :title="track.hidden ? '显示这一轨' : '隐藏这一轨'"
                @click="patchTrack(track.id, { hidden: !track.hidden })"
              >
                <v-icon :icon="track.hidden ? 'mdi-eye-off-outline' : 'mdi-eye-outline'" size="14"></v-icon>
              </button>
              <button
                v-if="track.kind !== 'text'"
                type="button"
                class="th-btn"
                :class="{ on: !track.muted }"
                :title="track.muted ? '取消静音' : '静音这一轨'"
                @click="patchTrack(track.id, { muted: !track.muted })"
              >
                <v-icon :icon="track.muted ? 'mdi-volume-off' : 'mdi-volume-high'" size="14"></v-icon>
              </button>
              <button
                v-if="track.kind !== 'text'"
                type="button"
                class="th-btn"
                :class="{ on: track.solo }"
                title="独奏：只听这一轨（可以几条一起开），其它轨静音"
                @click="patchTrack(track.id, { solo: !track.solo })"
              >
                <v-icon icon="mdi-headphones" size="14"></v-icon>
              </button>
              <button
                type="button"
                class="th-btn"
                :class="{ on: track.locked }"
                :title="track.locked ? '解锁这一轨' : '锁定这一轨'"
                @click="patchTrack(track.id, { locked: !track.locked })"
              >
                <v-icon :icon="track.locked ? 'mdi-lock-outline' : 'mdi-lock-open-variant-outline'" size="14"></v-icon>
              </button>
              <button type="button" class="th-btn" title="上移一层" :disabled="i === 0" @click="moveTrack(track.id, 1)">
                <v-icon icon="mdi-arrow-up" size="14"></v-icon>
              </button>
              <button type="button" class="th-btn" title="下移一层" :disabled="i === displayTracks.length - 1" @click="moveTrack(track.id, -1)">
                <v-icon icon="mdi-arrow-down" size="14"></v-icon>
              </button>
              <button type="button" class="th-btn danger" title="删掉这一轨（连上面的片段）" @click="onRemoveTrack(track)">
                <v-icon icon="mdi-close" size="14"></v-icon>
              </button>
            </span>
          </div>
          <div v-if="track.kind !== 'text'" class="th-vol">
            <v-icon icon="mdi-volume-low" size="12"></v-icon>
            <input
              type="range"
              min="0"
              max="2"
              step="0.05"
              :value="track.volume"
              :title="`轨道音量 ${Math.round(track.volume * 100)}%：和片段自己的音量相乘`"
              @input="onTrackVolume(track, $event)"
            />
            <span>{{ Math.round(track.volume * 100) }}%</span>
          </div>
        </div>
        <!-- 时间线那条横向滚动条会占掉底部十几像素；补一块等高空白，滚到底时两侧轨道才对得上 -->
        <div class="tl-head-pad"></div>
      </div>

      <div ref="scrollEl" class="tl-scroll" @scroll="onScroll">
        <div class="tl-inner" :style="{ width: `${contentWidth}px` }">
          <div
            class="tl-ruler"
            :style="{ height: `${RULER_H}px` }"
            @pointerdown="onRulerDown"
          >
            <div
              v-if="exportRange.active"
              class="range-band"
              :style="{ left: `${rangeStartX}px`, width: `${rangeWidth}px` }"
              title="导出范围：入点到出点"
            ></div>
            <span
              v-for="(t, i) in rulerTicks"
              :key="i"
              class="tick"
              :class="{ major: t.major }"
              :style="{ left: `${t.x}px` }"
            >
              <i></i>
              <b v-if="t.major">{{ t.label }}</b>
            </span>
            <button
              v-for="m in sortedMarkers"
              :key="m.id"
              type="button"
              class="marker"
              :class="{ active: ui.selectedMarkerId === m.id }"
              :style="{ left: `${m.time * ui.zoom}px` }"
              :title="`${m.label} · ${timecode(m.time)}（单击跳转，双击改名，Alt+单击删除）`"
              @pointerdown.stop
              @click.stop="onMarkerClick($event, m)"
              @dblclick.stop="startMarkerRename(m)"
            >
              <v-icon icon="mdi-flag" size="13"></v-icon>
              <input
                v-if="editingMarkerId === m.id"
                :ref="focusMarkerInput"
                v-model="editingMarkerLabel"
                class="marker-edit"
                type="text"
                @pointerdown.stop
                @click.stop
                @keydown.enter.stop="finishMarkerRename"
                @keydown.esc.stop="cancelMarkerRename"
                @blur="finishMarkerRename"
              />
            </button>
          </div>

          <div
            ref="lanesEl"
            class="tl-lanes"
            :style="{ height: `${lanesHeight}px` }"
            @pointerdown="onLaneDown"
            @dragover="onLanesDragOver"
            @dragleave="onLanesDragLeave"
            @drop="onLanesDrop"
          >
            <div
              v-for="track in displayTracks"
              :key="track.id"
              class="tl-lane"
              :class="{ hidden: track.hidden, locked: track.locked, drop: dropLaneId === track.id }"
              :style="{ height: `${LANE_H}px` }"
            >
              <template v-for="clip in track.clips" :key="clip.id">
                <div
                  class="clip"
                  :class="{
                    selected: ui.selectedClipIds.includes(clip.id),
                    primary: ui.selectedClipId === clip.id,
                    broken: isBroken(clip),
                    text: clip.kind === 'text',
                    audio: track.kind === 'audio',
                    adjustment: clip.adjustment,
                    'edge-edit': dragEditId === clip.id,
                  }"
                  :style="{ ...clipStyle(clip), '--clip-color': clipColor(track, clip) }"
                  @pointerdown="onClipDown($event, clip, 'move')"
                  @dblclick="onClipDblClick($event, clip)"
                  @contextmenu.prevent="openClipMenu($event, clip)"
                >
                  <span class="handle left" @pointerdown.stop="onClipDown($event, clip, 'trimStart')"></span>

                  <div class="clip-body">
                    <template v-if="clip.kind === 'text'">
                      <span class="clip-text">{{ clipLabel(clip) }}</span>
                    </template>
                    <template v-else-if="assetById(clip.assetId)?.kind === 'audio'">
                      <svg class="wave" :width="Math.max(6, clip.duration * ui.zoom)" :height="LANE_H - 16" preserveAspectRatio="none">
                        <polyline
                          :points="wavePoints(clip, assetById(clip.assetId), Math.max(6, clip.duration * ui.zoom), LANE_H - 16)"
                          fill="rgba(255,255,255,0.32)"
                          stroke="rgba(255,255,255,0.75)"
                          stroke-width="0.6"
                        />
                      </svg>
                    </template>
                    <template v-else>
                      <FilmStrip v-if="!clip.adjustment" :clip="clip" :vpw="viewportW" />
                      <!-- 带音频的视频段在胶片底部压一条窄波形：既看得清口型位置，又不挡缩略图 -->
                      <svg
                        v-if="!clip.adjustment && !clip.audioDetached && assetById(clip.assetId)?.hasAudio && assetById(clip.assetId)?.peaks.length"
                        class="wave wave-video"
                        :width="Math.max(6, clip.duration * ui.zoom)"
                        height="14"
                        preserveAspectRatio="none"
                      >
                        <polyline
                          :points="wavePoints(clip, assetById(clip.assetId), Math.max(6, clip.duration * ui.zoom), 14)"
                          fill="rgba(255,255,255,0.22)"
                          stroke="rgba(255,255,255,0.7)"
                          stroke-width="0.6"
                        />
                      </svg>
                    </template>
                    <!-- 音量包络：圆点拖动改值，右键删除，Shift+双击片段加点；预览与导出共用同一条曲线 -->
                    <svg
                      v-if="envVisible(clip)"
                      class="gain-env"
                      :width="Math.max(6, clip.duration * ui.zoom)"
                      :height="CLIP_H"
                      preserveAspectRatio="none"
                    >
                      <polyline :points="envPolyline(clip, Math.max(6, clip.duration * ui.zoom))" />
                      <circle
                        v-for="(p, i) in clip.gainKeys"
                        :key="i"
                        :cx="p.x * Math.max(6, clip.duration * ui.zoom)"
                        :cy="envY(p.v)"
                        r="3.5"
                        @pointerdown.stop="onGainDown($event, clip, i)"
                        @contextmenu.stop.prevent="removeClipGainPoint(clip.id, i)"
                      >
                        <title>拖动调音量 · 右键删除</title>
                      </circle>
                    </svg>
                    <span v-if="clip.fadeIn > 0" class="fade in" :style="{ width: `${Math.min(50, ((clip.fadeIn / clip.duration) * 100))}%` }"></span>
                    <span v-if="clip.fadeOut > 0" class="fade out" :style="{ width: `${Math.min(50, ((clip.fadeOut / clip.duration) * 100))}%` }"></span>
                  </div>

                  <!-- 选中的有声片段才露淡入淡出把手，避免平时把轨道塞满小圆点 -->
                  <template v-if="ui.selectedClipId === clip.id && envCapable(clip) && clip.duration > 0.05">
                    <span
                      class="fade-grip in"
                      :style="{ left: `${Math.max(5, clip.fadeIn * ui.zoom)}px` }"
                      title="拖动设置淡入"
                      @pointerdown.stop="onFadeDown($event, clip, 'in')"
                    ></span>
                    <span
                      class="fade-grip out"
                      :style="{ right: `${Math.max(5, clip.fadeOut * ui.zoom)}px` }"
                      title="拖动设置淡出"
                      @pointerdown.stop="onFadeDown($event, clip, 'out')"
                    ></span>
                  </template>

                  <span class="clip-name">{{ clipLabel(clip) }}</span>
                  <span
                    v-if="clip.reverse || clip.speedKeys.length || clip.compoundId || clip.groupId || clip.audioDetached || clip.denoise > 0 || clip.normalize || (clip.eq && clip.eq !== 'none')"
                    class="clip-flags"
                  >
                    <span v-if="clip.reverse" class="flag" title="倒放">倒</span>
                    <span v-if="clip.speedKeys.length" class="flag" title="速度曲线">曲</span>
                    <span v-if="clip.compoundId" class="flag" title="复合片段">复合</span>
                    <span v-if="clip.groupId" class="flag" title="编组">组</span>
                    <span v-if="clip.audioDetached" class="flag" title="声音已分离到音频轨，这一段不再出声">分离</span>
                    <span
                      v-else-if="clip.denoise > 0 || clip.normalize || (clip.eq && clip.eq !== 'none')"
                      class="flag"
                      title="带降噪 / 响度归一化 / EQ，导出混音时处理"
                    >
                      音效
                    </span>
                  </span>
                  <span v-if="clip.freeze" class="freeze-badge" title="定格静帧">定格</span>
                  <span v-if="clip.adjustment" class="adj-badge" title="调整层：只把调色作用在它下面的所有层上">调整</span>
                  <span v-if="clip.transition && clip.transition.type !== 'none'" class="trans-badge" :title="`与上一段之间有${transitionByType(clip.transition.type).name}转场`">
                    <v-icon icon="mdi-swap-horizontal-bold" size="12"></v-icon>
                  </span>
                  <span v-if="Object.keys(clip.keys).length" class="key-badge" title="这一段带了关键帧">
                    <v-icon icon="mdi-key-variant" size="12"></v-icon>
                  </span>
                  <span v-if="clip.effects.length" class="fx-badge" title="这一段带了动态特效">
                    <v-icon icon="mdi-auto-fix" size="12"></v-icon>
                  </span>
                  <span v-if="(clip.speed || 1) !== 1" class="speed-badge">{{ clip.speed.toFixed(2) }}×</span>
                  <span v-if="isBroken(clip)" class="broken-badge">素材缺失</span>

                  <span class="handle right" @pointerdown.stop="onClipDown($event, clip, 'trimEnd')"></span>
                </div>
              </template>
            </div>

            <div class="playhead" :style="{ left: `${playheadX}px`, height: `${lanesHeight + RULER_H}px` }">
              <span class="ph-flag">{{ timecode(ui.playhead) }}</span>
            </div>
            <div
              v-if="ui.snapLine >= 0"
              class="snap-guide"
              :style="{ left: `${ui.snapLine * ui.zoom}px`, height: `${lanesHeight + RULER_H}px` }"
            >
              <span class="snap-tag">{{ snapLabel }}</span>
            </div>
            <div
              v-if="marquee"
              class="tl-marquee"
              :style="{
                left: `${marquee.x}px`,
                top: `${marquee.y}px`,
                width: `${marquee.w}px`,
                height: `${marquee.h}px`,
              }"
            ></div>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="ctxMenu.open"
      class="ctx-menu"
      :style="{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }"
      @pointerdown.stop
      @contextmenu.prevent.stop
    >
      <button type="button" class="ctx-item" @click="menuSplit">
        <v-icon icon="mdi-content-cut" size="15"></v-icon>
        <span>在播放头分割</span>
        <em>S</em>
      </button>
      <button type="button" class="ctx-item" @click="menuSplitAll">
        <v-icon icon="mdi-content-cut" size="15"></v-icon>
        <span>分割所有轨道</span>
        <em>Ctrl+B</em>
      </button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item" @click="menuDuplicate">
        <v-icon icon="mdi-content-copy" size="15"></v-icon>
        <span>复制一份接在后面</span>
        <em>Ctrl+D</em>
      </button>
      <button type="button" class="ctx-item" @click="menuCopy">
        <v-icon icon="mdi-content-duplicate" size="15"></v-icon>
        <span>拷贝</span>
        <em>Ctrl+C</em>
      </button>
      <button type="button" class="ctx-item" :disabled="!hasClipboard" @click="menuPaste">
        <v-icon icon="mdi-content-paste" size="15"></v-icon>
        <span>粘贴到播放头</span>
        <em>Ctrl+V</em>
      </button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item" @click="menuFreeze">
        <v-icon icon="mdi-camera" size="15"></v-icon>
        <span>定格（{{ FREEZE_DURATION }} 秒）</span>
      </button>
      <button v-if="canDetach" type="button" class="ctx-item" @click="menuDetachAudio">
        <v-icon icon="mdi-content-duplicate" size="15"></v-icon>
        <span>分离音频到音频轨</span>
      </button>
      <div class="ctx-sep"></div>
      <button v-if="selectionCount > 1" type="button" class="ctx-item" @click="menuGroup">
        <v-icon icon="mdi-group" size="15"></v-icon>
        <span>编成一组</span>
        <em>Ctrl+G</em>
      </button>
      <button v-if="selectedHasGroup" type="button" class="ctx-item" @click="menuUngroup">
        <v-icon icon="mdi-ungroup" size="15"></v-icon>
        <span>取消编组</span>
        <em>Ctrl+Shift+G</em>
      </button>
      <button v-if="selectionCount > 1" type="button" class="ctx-item" @click="menuCompound">
        <v-icon icon="mdi-package-variant-closed" size="15"></v-icon>
        <span>合成复合片段</span>
      </button>
      <button v-if="selectedIsCompound" type="button" class="ctx-item" @click="menuDissolve">
        <v-icon icon="mdi-package-variant" size="15"></v-icon>
        <span>拆开复合片段</span>
      </button>
      <button type="button" class="ctx-item" @click="menuAddAdjustment">
        <v-icon icon="mdi-tune-vertical" size="15"></v-icon>
        <span>在播放头加调整层（5 秒）</span>
      </button>
      <button v-if="selectionCount > 1" type="button" class="ctx-item" @click="menuAlignByWaveform">
        <v-icon icon="mdi-waveform" size="15"></v-icon>
        <span>按波形对齐所选片段</span>
      </button>
      <div class="ctx-sep"></div>
      <button type="button" class="ctx-item" @click="menuAddMarker">
        <v-icon icon="mdi-flag-plus-outline" size="15"></v-icon>
        <span>在播放头打标记</span>
        <em>M</em>
      </button>
      <button type="button" class="ctx-item" @click="menuCloseGaps">
        <v-icon icon="mdi-arrow-collapse-horizontal" size="15"></v-icon>
        <span>本轨收起空隙</span>
      </button>
      <button type="button" class="ctx-item danger" @click="menuRippleDelete">
        <v-icon icon="mdi-delete-sweep-outline" size="15"></v-icon>
        <span>波纹删除</span>
        <em>Shift+Del</em>
      </button>
      <button type="button" class="ctx-item danger" @click="menuRemove">
        <v-icon icon="mdi-trash-can-outline" size="15"></v-icon>
        <span>删除</span>
        <em>Del</em>
      </button>
    </div>
    <!-- 专业编辑手势（Alt 拖动 / Alt 拖剪辑点）时跟手的提示，普通拖动不显示 -->
    <div
      v-if="edgeHint.show"
      class="edge-hint"
      :style="{ left: `${edgeHint.x}px`, top: `${edgeHint.y}px` }"
    >
      {{ edgeHint.label }}
      <b>{{ edgeHint.frames > 0 ? `+${edgeHint.frames}` : edgeHint.frames }}f</b>
    </div>
  </div>
</template>

<style scoped>
.timeline {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: #191922;
  border-top: 1px solid #333344;
  color: #e8e8f0;
  user-select: none;
}

/* ------------------------------------------------------------ 工具条 */
.tl-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 10px;
  border-bottom: 1px solid #333344;
  background: #232330;
  flex: 0 0 auto;
}
.tb-group {
  display: flex;
  align-items: center;
  gap: 4px;
}
.tb-group.zoom {
  gap: 6px;
}
.tb-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.tb-btn:hover:not(:disabled) {
  background: #2f2f40;
  border-color: #4a4a5e;
  color: #e8e8f0;
}
.tb-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}
.tb-btn.on {
  background: rgba(123, 66, 245, 0.18);
  border-color: #7b42f5;
  color: #ede7ff;
}
.tb-btn.danger:hover:not(:disabled) {
  background: rgba(229, 78, 94, 0.18);
  border-color: #e54e5e;
  color: #ffb3ba;
}
.tb-btn.icon-only {
  padding: 0 6px;
}
.tb-time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: #9999aa;
  padding-left: 4px;
  white-space: nowrap;
}
.tb-range {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: #7fd6a8;
  white-space: nowrap;
}
@media (max-width: 900px) {
  .tb-dup,
  .tb-time,
  .tb-range {
    display: none;
  }
}
.tb-spacer {
  flex: 1;
}
.zoom-slider {
  width: 96px;
  accent-color: #7b42f5;
}

/* ------------------------------------------------------------ 主体 */
.tl-body {
  display: flex;
  flex: 1;
  min-height: 0;
}
.tl-heads {
  flex: 0 0 auto;
  border-right: 1px solid #333344;
  background: #232330;
  overflow: hidden;
}
.tl-corner {
  position: sticky;
  top: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  padding: 0 8px;
  font-size: 10px;
  color: #777788;
  background: #232330;
  border-bottom: 1px solid #333344;
  font-variant-numeric: tabular-nums;
}
.tl-head {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: 2px 6px 2px 8px;
  border-bottom: 1px solid #333344;
  background: #232330;
  transition: background 0.2s ease;
}
.tl-head:hover {
  background: #2f2f40;
}
.tl-head.locked {
  opacity: 0.6;
}
.th-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
}
.th-vol {
  display: flex;
  align-items: center;
  gap: 3px;
  width: 100%;
  color: #777788;
  font-size: 9px;
  font-variant-numeric: tabular-nums;
}
.th-vol input {
  flex: 1;
  min-width: 0;
  height: 10px;
  margin: 0;
  accent-color: #7b42f5;
}
.th-vol span {
  flex: 0 0 auto;
  width: 27px;
  text-align: right;
}
.tl-head-pad {
  height: 15px;
}
.th-name {
  font-size: 11px;
  color: #c9c9dc;
  border-left: 2px solid transparent;
  padding-left: 5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 52px;
}
.th-btns {
  display: flex;
  align-items: center;
  gap: 1px;
}
.th-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 19px;
  height: 19px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: #777788;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.th-btn:hover:not(:disabled) {
  background: #2f2f40;
  color: #e8e8f0;
}
.th-btn.on {
  color: #b39bff;
}
.th-btn.danger:hover {
  background: rgba(229, 78, 94, 0.18);
  color: #ffb3ba;
}
.th-btn:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.tl-scroll {
  flex: 1;
  min-width: 0;
  /* 轨道多于可视高度时要能上下滚；横滚仍在同一格里 */
  overflow: auto;
  position: relative;
}
.tl-inner {
  position: relative;
}
.tl-ruler {
  position: sticky;
  top: 0;
  z-index: 4;
  border-bottom: 1px solid #333344;
  background: #232330;
  cursor: text;
}
.range-band {
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 0;
  border-left: 2px solid #5fbf8b;
  border-right: 2px solid #5fbf8b;
  background: rgba(95, 191, 139, 0.16);
  pointer-events: none;
}
.tick {
  position: absolute;
  top: 0;
  height: 100%;
  pointer-events: none;
}
.tick i {
  position: absolute;
  left: 0;
  bottom: 0;
  width: 1px;
  height: 6px;
  background: #3a3a48;
}
.tick.major i {
  height: 10px;
  background: #4a4a5c;
}
.tick b {
  position: absolute;
  left: 4px;
  top: 3px;
  font-size: 10px;
  font-weight: 500;
  color: #777788;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.marker {
  position: absolute;
  top: 2px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 18px;
  padding: 0 3px;
  border: none;
  border-radius: 3px;
  background: rgba(255, 209, 102, 0.16);
  color: #ffd166;
  cursor: pointer;
  transform: translateX(-2px);
}
.marker:hover,
.marker.active {
  background: rgba(255, 209, 102, 0.32);
  color: #ffe6a8;
}
.marker-edit {
  width: 108px;
  height: 18px;
  padding: 0 4px;
  border: 1px solid #ffd166;
  border-radius: 3px;
  background: #1d1d26;
  color: #ffe6a8;
  font-size: 11px;
  font-family: inherit;
}

.tl-lanes {
  position: relative;
}
.tl-lane {
  position: relative;
  border-bottom: 1px solid #2a2a38;
  background-image: linear-gradient(90deg, rgba(255, 255, 255, 0.028) 1px, transparent 1px);
  background-size: 60px 100%;
}
.tl-lane.hidden {
  opacity: 0.45;
}
.tl-lane.locked {
  background-color: rgba(255, 255, 255, 0.02);
}
.tl-lane.drop {
  background-color: rgba(123, 66, 245, 0.16);
  outline: 1px dashed #7b42f5;
  outline-offset: -2px;
}
.tl-marquee {
  position: absolute;
  z-index: 4;
  border: 1px solid #7b42f5;
  background: rgba(123, 66, 245, 0.16);
  pointer-events: none;
}

/* ------------------------------------------------------------ 片段 */
.clip {
  position: absolute;
  top: 3px;
  bottom: 3px;
  border-radius: 6px;
  overflow: hidden;
  background: color-mix(in srgb, var(--clip-color) 34%, #232330);
  border: 1px solid color-mix(in srgb, var(--clip-color) 62%, transparent);
  cursor: grab;
}
.clip:active {
  cursor: grabbing;
}
.clip.selected {
  border-color: #7b42f5;
  z-index: 3;
}
.clip.selected.primary {
  box-shadow: 0 0 0 1px rgba(123, 66, 245, 0.55);
}
.clip-flags {
  position: absolute;
  right: 3px;
  top: 2px;
  z-index: 2;
  display: inline-flex;
  gap: 2px;
  pointer-events: none;
}
.clip-flags .flag {
  display: inline-flex;
  align-items: center;
  height: 13px;
  padding: 0 3px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.55);
  color: #ffe6a8;
  font-size: 9px;
  line-height: 1;
}
.clip.broken {
  background: repeating-linear-gradient(45deg, rgba(229, 78, 94, 0.16) 0 8px, rgba(229, 78, 94, 0.07) 8px 16px);
  border-color: rgba(229, 78, 94, 0.5);
}
.clip-body {
  position: absolute;
  inset: 0;
  overflow: hidden;
}
.wave {
  position: absolute;
  left: 0;
  top: 8px;
  display: block;
}
.wave-video {
  top: auto;
  bottom: 0;
  opacity: 0.85;
  background: linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.35));
  pointer-events: none;
}
.gain-env {
  position: absolute;
  left: 0;
  top: 0;
  display: block;
  overflow: visible;
  pointer-events: none;
  z-index: 3;
}
.gain-env polyline {
  fill: none;
  stroke: #ffd166;
  stroke-width: 1.4;
  vector-effect: non-scaling-stroke;
}
.gain-env circle {
  pointer-events: all;
  cursor: ns-resize;
  fill: #7b42f5;
  stroke: #fff;
  stroke-width: 1.2;
}
.fade-grip {
  position: absolute;
  top: 3px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #f4f0ff;
  border: 2px solid #7b42f5;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
  z-index: 6;
  cursor: ew-resize;
}
.fade-grip.in {
  transform: translateX(-50%);
}
.fade-grip.out {
  transform: translateX(50%);
}
.fade-grip:hover {
  background: #fff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45), 0 0 6px rgba(123, 66, 245, 0.85);
}
.clip-text {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  padding: 0 8px;
  font-size: 12px;
  color: #f0ecff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.clip-name {
  position: absolute;
  left: 6px;
  top: 2px;
  max-width: calc(100% - 12px);
  font-size: 10px;
  color: rgba(255, 255, 255, 0.92);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
.clip.text .clip-name {
  display: none;
}
.fade {
  position: absolute;
  top: 0;
  bottom: 0;
  pointer-events: none;
}
.fade.in {
  left: 0;
  background: linear-gradient(90deg, rgba(0, 0, 0, 0.85), transparent);
}
.fade.out {
  right: 0;
  background: linear-gradient(270deg, rgba(0, 0, 0, 0.85), transparent);
}
.handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 7px;
  z-index: 4;
  cursor: ew-resize;
}
.handle.left {
  left: 0;
}
.handle.right {
  right: 0;
}
.handle::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 2px;
  width: 3px;
  height: 16px;
  margin-top: -8px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.55);
  opacity: 0;
}
.clip:hover .handle::after,
.clip.selected .handle::after {
  opacity: 1;
}
.trans-badge,
.key-badge,
.fx-badge,
.speed-badge,
.freeze-badge,
.broken-badge {
  position: absolute;
  bottom: 2px;
  display: inline-flex;
  align-items: center;
  height: 14px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9px;
  color: #fff;
  background: rgba(0, 0, 0, 0.55);
  pointer-events: none;
}
.trans-badge {
  left: 3px;
}
.key-badge {
  left: 22px;
}
.fx-badge {
  left: 41px;
  background: #7a4b1c;
}
.speed-badge {
  right: 3px;
  font-variant-numeric: tabular-nums;
}
.freeze-badge {
  /* 定格片段同时也能挂转场（转场徽标在 3px），错开一格别叠在一起 */
  left: 60px;
  background: #7b42f5;
}
.adj-badge {
  position: absolute;
  bottom: 2px;
  left: 3px;
  display: inline-flex;
  align-items: center;
  height: 14px;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9px;
  color: #fff;
  background: #6d4ea8;
  pointer-events: none;
}
.clip.adjustment .clip-body {
  background-image: repeating-linear-gradient(45deg, rgba(255, 255, 255, 0.06) 0 6px, transparent 6px 12px);
}
/* 素材缺失：柔和红底 + 图标文字提示，不做大块刺眼红底 */
.broken-badge {
  left: 50%;
  transform: translateX(-50%);
  gap: 2px;
  border: 1px solid rgba(229, 78, 94, 0.42);
  background: rgba(229, 78, 94, 0.2);
  color: #ffc9d0;
}
.broken-badge::before {
  content: "⚠";
  font-size: 9px;
  line-height: 1;
}

/* ------------------------------------------------------------ 播放头 */
.playhead {
  position: absolute;
  top: -26px;
  width: 1px;
  background: #7b42f5;
  pointer-events: none;
  z-index: 6;
}
.ph-flag {
  position: absolute;
  top: 0;
  left: 0;
  transform: translateX(-1px);
  padding: 1px 5px;
  border-radius: 0 4px 4px 0;
  background: #7b42f5;
  color: #fff;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
/* 吸附提示线：拖片段/拖边时短暂出现，告诉用户这条边是跟谁对齐的 */
.snap-guide {
  position: absolute;
  top: -26px;
  width: 1px;
  border-left: 1px dashed #ffd166;
  pointer-events: none;
  z-index: 5;
}
.snap-tag {
  position: absolute;
  top: 1px;
  left: 2px;
  padding: 0 4px;
  border-radius: 3px;
  background: #4a3d16;
  color: #ffe6a8;
  font-size: 9px;
  white-space: nowrap;
}

/* 专业编辑手势：正在被 slip / slide / roll 的片段描一圈，跟手标签标出帧数 */
.clip.edge-edit {
  box-shadow: inset 0 0 0 1.5px #ffd166, 0 0 0 1px rgba(0, 0, 0, 0.5);
  z-index: 4;
}
.edge-hint {
  position: fixed;
  z-index: 3000;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(25, 25, 34, 0.95);
  border: 1px solid #ffd166;
  color: #ffe6a8;
  font-size: 11px;
  line-height: 1.3;
  pointer-events: none;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
}
.edge-hint b {
  margin-left: 4px;
  color: #fff;
  font-weight: 600;
}

.tl-menu {
  font-size: 13px;
}
.tl-menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

/* ------------------------------------------------------------ 右键菜单 */
.ctx-menu {
  position: fixed;
  z-index: 60;
  display: flex;
  flex-direction: column;
  min-width: 214px;
  padding: 4px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}
.ctx-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #e8e8f0;
  font-size: 12px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.ctx-item:hover:not(:disabled) {
  background: #2f2f40;
  color: #fff;
}
.ctx-item:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.ctx-item span {
  flex: 1;
}
.ctx-item em {
  font-style: normal;
  font-size: 10px;
  color: #9999aa;
  font-variant-numeric: tabular-nums;
}
.ctx-item.danger {
  color: #ff8a96;
}
.ctx-item.danger:hover:not(:disabled) {
  background: rgba(229, 78, 94, 0.18);
  color: #ffb3ba;
}
.ctx-sep {
  height: 1px;
  margin: 4px 6px;
  background: #333344;
}
</style>
