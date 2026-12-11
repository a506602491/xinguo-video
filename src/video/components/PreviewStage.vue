<script setup lang="ts">
/**
 * 预览画布：合成器画出来的那一帧就贴在这里。
 *
 * 画布分辨率 = 工程分辨率 × 预览档（1 / 1÷2 / 1÷4），显示时用 CSS 等比缩到容器里。
 * 预览和导出用的是同一份 drawFrame、同一套比例坐标，所见即所得；预览档只降像素数，
 * 导出永远按工程分辨率重画，所以看到的位置和成片一致。
 *
 * 重画时机是「按需」而不是常驻 rAF：播放时由引擎每帧回调，停下时只在播放头/工程变化后补几帧。
 * 补几帧是因为暂停后 seek 到的那一帧解码要时间，只画一次经常是黑的。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { DRAG_ASSET_MIME, assetById, assetUsable, onPreviewSourceChange } from "../media/library";
import {
  addAssetClip,
  addEraseStroke,
  addMosaicStroke,
  addShapeClip,
  appendErasePoint,
  appendMaskPoint,
  appendMosaicPoint,
  captureOnce,
  closeMaskPath,
  commitCapture,
  dropCapture,
  duration,
  findClip,
  patchClip,
  project,
  selectClip,
  selectedClip,
  ui,
  visibleClips,
  visibleDeep,
} from "../project";
import { drawEmpty, drawFrame, sourceSize, visualBox, type SourceMap } from "../render/composite";
import { samplePath } from "../analysis/path";
import type { Clip, ShapeKind, ShapePoint } from "../types";
import { engine } from "../session";
import { matchShortcut, shortcutGuard } from "../shortcuts";

const stageRef = ref<HTMLDivElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);
/** 画布在容器里的实际位置（CSS 缩放后），选框按它换算；画完一帧就加一，让选框重算 */
const canvasRect = ref({ left: 0, top: 0, w: 0, h: 0 });
const paintTick = ref(0);
let ctx: CanvasRenderingContext2D | null = null;
let pending = 0;
const redrawTimers: ReturnType<typeof setTimeout>[] = [];
let offPreview: (() => void) | null = null;
let resizeObs: ResizeObserver | null = null;

/** 预览分辨率档只缩画布像素数，不缩坐标：合成器按画布宽高算，比例坐标不受影响 */
const canvasW = computed(() => Math.max(2, Math.round(project.width * ui.previewQuality)));
const canvasH = computed(() => Math.max(2, Math.round(project.height * ui.previewQuality)));

/**
 * 播放头下的素材还在转预览副本 / 转失败了：画布上盖一句实话。
 * 不盖的话用户只看到黑屏，会以为整屏坏了；这里说清楚是哪份素材、转到多少、失败了怎么重试。
 */
const proxyNotice = computed(() => {
  for (const v of visibleClips(ui.playhead)) {
    const asset = v.clip.assetId ? assetById(v.clip.assetId) : undefined;
    if (!asset || asset.kind === "image") continue;
    if (asset.proxyState === "pending") {
      return { state: "pending" as const, name: asset.name, percent: Math.round(asset.proxyPercent), message: "" };
    }
    if (asset.decodeError) {
      return { state: "failed" as const, name: asset.name, percent: 0, message: asset.decodeError };
    }
    if (asset.proxyState === "failed") {
      return { state: "failed" as const, name: asset.name, percent: 0, message: asset.proxyError || "转码失败" };
    }
  }
  return null;
});

const isEmptyProject = computed(() => duration.value <= 0);

let sourceMissRetry = 0;
let sourceSeekAt = Number.NaN;
let sourceRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** 新 seek 必须重新计等待次数，并取消上一次 seek 还没执行的补帧。 */
function resetSourceRetry() {
  sourceMissRetry = 0;
  if (sourceRetryTimer !== null) {
    clearTimeout(sourceRetryTimer);
    const i = redrawTimers.indexOf(sourceRetryTimer);
    if (i >= 0) redrawTimers.splice(i, 1);
    sourceRetryTimer = null;
  }
}

/** 画一帧当前播放头上的画面 */
function draw() {
  if (!ctx) return;
  if (!Object.is(sourceSeekAt, ui.playhead)) {
    sourceSeekAt = ui.playhead;
    resetSourceRetry();
  }
  // 裁剪模式画的是「还没裁过的源画面」，和裁剪框对齐；不然框量的是全幅、底下却是裁完的结果
  const cropSrc = ui.cropMode ? cropSourceForDraw() : null;
  if (cropSrc) {
    const W = ctx.canvas.width;
    const H = ctx.canvas.height;
    const { w, h } = sourceSize(cropSrc);
    if (w && h) {
      ctx.save();
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, W, H);
      const k = Math.min(W / w, H / h);
      ctx.drawImage(cropSrc as CanvasImageSource, (W - w * k) / 2, (H - h * k) / 2, w * k, h * k);
      ctx.restore();
    }
  } else if (holdingOriginal.value) {
    drawOriginal(ctx);
  } else if (!visibleClips(ui.playhead).length) {
    drawEmpty(ctx);
  } else {
    const sources = engine.sourcesAt(ui.playhead);
    // 图片/视频还没解出来时先留住上一帧；播放和暂停都等待，避免新 seek 的第一拍闪成空画面。
    // 重试有上限，真正缺源时仍会画出可用的字幕/下层，不会永远卡住。
    const missing = missingMediaSources(sources);
    if (sourceMissRetry < 6 && missing) {
      scheduleSourceRetry();
      return;
    }
    if (!missing) sourceMissRetry = 0;
    drawFrame(ctx, ui.playhead, sources, undefined, "preview");
  }
  if (ui.showSafe) drawSafe(ctx);
  // 选框要等这一帧的源真的解出来才量得出大小，画完补一拍让它重算
  paintTick.value++;
}

/** 顶层有画面的片段这一帧没拿到源；暂停时多半是元素还在 seek */
function missingMediaSources(sources: SourceMap): boolean {
  return visibleDeep(ui.playhead).some(
    (v) => v.depth === 0 && v.clip.assetId && v.clip.kind !== "text" && v.track.kind !== "text" && !sources.get(v.key)
  );
}

/** 定时补一帧；执行后把自己从列表里摘掉，长时间剪辑时列表不会只增不减 */
function laterRedraw(ms: number) {
  const t = setTimeout(() => {
    const i = redrawTimers.indexOf(t);
    if (i >= 0) redrawTimers.splice(i, 1);
    if (!ui.playing) drawSoon();
  }, ms);
  redrawTimers.push(t);
}

function scheduleSourceRetry() {
  // 播放时引擎会连续回调 draw；只挂一个 120ms 定时器计次数，不能几帧就把 720ms 等待额度耗光。
  if (sourceRetryTimer !== null) return;
  const t = setTimeout(() => {
    const i = redrawTimers.indexOf(t);
    if (i >= 0) redrawTimers.splice(i, 1);
    if (sourceRetryTimer === t) sourceRetryTimer = null;
    sourceMissRetry++;
    drawSoon();
  }, 120);
  sourceRetryTimer = t;
  redrawTimers.push(t);
}

/* ------------------------------------------------ 长按对比原片 */

const HOLD_MS = 350;
const HOLD_MOVE = 5;
const holdingOriginal = ref(false);
let holdTimer: ReturnType<typeof setTimeout> | null = null;
let holdFrom = { x: 0, y: 0 };

/**
 * 只画最上面那段视频/图片的原始画面：跳过调色、特效、蒙版、字幕、形状和变换。
 * 取不到源（例如顶层是复合片段）就退回正常合成，至少不会闪黑。
 */
function drawOriginal(c: CanvasRenderingContext2D) {
  const W = c.canvas.width;
  const H = c.canvas.height;
  c.save();
  c.fillStyle = "#000000";
  c.fillRect(0, 0, W, H);
  const sources = engine.sourcesAt(ui.playhead);
  const list = visibleDeep(ui.playhead).filter((v) => v.depth === 0 && v.track.kind === "video" && !v.track.hidden);
  let drawn = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const src = sources.get(list[i].key);
    if (!src) continue;
    const { w, h } = sourceSize(src);
    if (!w || !h) continue;
    const k = Math.min(W / w, H / h);
    c.drawImage(src as CanvasImageSource, (W - w * k) / 2, (H - h * k) / 2, w * k, h * k);
    drawn = true;
    break;
  }
  c.restore();
  if (!drawn) drawFrame(ctx!, ui.playhead, engine.sourcesAt(ui.playhead), undefined, "preview");
}

function stopHold() {
  if (holdTimer) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
  if (!holdingOriginal.value) return;
  holdingOriginal.value = false;
  drawSoon();
}

function beginHold(e: PointerEvent) {
  if (e.button !== 0) return;
  if (ui.cropMode || ui.maskEdit || ui.shapeTool || ui.mosaicPaint) return;
  holdFrom = { x: e.clientX, y: e.clientY };
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = setTimeout(() => {
    holdTimer = null;
    holdingOriginal.value = true;
    draw();
  }, HOLD_MS);
}

function trackHoldMove(e: PointerEvent) {
  if (holdingOriginal.value) {
    if (Math.hypot(e.clientX - holdFrom.x, e.clientY - holdFrom.y) > HOLD_MOVE * 2) stopHold();
    return;
  }
  if (!holdTimer) return;
  if (Math.hypot(e.clientX - holdFrom.x, e.clientY - holdFrom.y) > HOLD_MOVE) {
    clearTimeout(holdTimer);
    holdTimer = null;
  }
}

/** 安全框：三分线 + 居中标线，摆位时用；只画在预览上，导出画面里没有 */
function drawSafe(c: CanvasRenderingContext2D) {
  const { width: w, height: h } = c.canvas;
  c.save();
  c.strokeStyle = "rgba(255,255,255,0.34)";
  c.lineWidth = Math.max(1, w / 1200);
  c.setLineDash([w / 140, w / 180]);
  for (let i = 1; i <= 2; i++) {
    c.beginPath();
    c.moveTo((w * i) / 3, 0);
    c.lineTo((w * i) / 3, h);
    c.stroke();
    c.beginPath();
    c.moveTo(0, (h * i) / 3);
    c.lineTo(w, (h * i) / 3);
    c.stroke();
  }
  c.setLineDash([]);
  c.strokeStyle = "rgba(255,255,255,0.5)";
  c.beginPath();
  c.moveTo(w / 2 - w / 40, h / 2);
  c.lineTo(w / 2 + w / 40, h / 2);
  c.moveTo(w / 2, h / 2 - h / 40);
  c.lineTo(w / 2, h / 2 + h / 40);
  c.stroke();
  c.restore();
}

function drawSoon() {
  if (pending) cancelAnimationFrame(pending);
  pending = requestAnimationFrame(() => {
    pending = 0;
    draw();
  });
}

/** 暂停状态下补几帧：等解码到位，别让画面停在黑屏上 */
function drawSettled() {
  drawSoon();
  for (const ms of [90, 240, 600]) laterRedraw(ms);
}

/**
 * 预览源换了以后多等一会儿：副本刚转好时文件大、解码器还没起来，
 * 只补 600ms 容易还是黑的。播放头/工程没动的时候没有别的时机再画，这里必须多补几次。
 */
function drawAfterSourceChange() {
  sourceSeekAt = ui.playhead;
  resetSourceRetry();
  drawSoon();
  for (const ms of [80, 200, 400, 800, 1500, 2600, 4000]) laterRedraw(ms);
}

function syncCanvasSize() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  if (canvas.width !== canvasW.value || canvas.height !== canvasH.value) {
    canvas.width = canvasW.value;
    canvas.height = canvasH.value;
  }
  // 模板上已经绑了 :width/:height，首次进来这两个值就是对的；context 必须每次都取，
  // 否则挂载后 ctx 一直是 null，画布上什么都不画（改尺寸会把 context 状态清掉，重取也顺带补上）
  ctx = canvas.getContext("2d", { alpha: false });
  drawSettled();
  // 画布的 CSS 尺寸要等这一轮布局完才定，下一帧再量
  requestAnimationFrame(measureCanvasRect);
}

/* ------------------------------------------------------- 选中框与手柄 */

function measureCanvasRect() {
  const canvas = canvasRef.value;
  const stage = stageRef.value;
  if (!canvas || !stage) return;
  const cr = canvas.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  canvasRect.value = { left: cr.left - sr.left, top: cr.top - sr.top, w: cr.width, h: cr.height };
}

/** 选中片段这一帧在屏幕上的框；播放中不显示（一整条跟着跑的手柄没法拖） */
const selBox = computed(() => {
  paintTick.value;
  const c = selectedClip.value;
  const rect = canvasRect.value;
  if (!c || ui.playing || !rect.w || ui.playhead < c.start || ui.playhead >= c.start + c.duration) return null;
  const src = c.assetId ? engine.sourcesAt(ui.playhead).get(c.id) : undefined;
  // 停在转场中间时画面还带着位移/缩放/旋转，选框得用同一条可见条目算，否则框会跟画面错开
  const view = visibleClips(ui.playhead).find((x) => x.clip.id === c.id);
  const box = visualBox(c, canvasW.value, canvasH.value, src, ui.playhead - c.start, view);
  if (!box || !box.w || !box.h) return null;
  // 画布坐标 → 显示坐标，等比所以横竖一个比例
  const s = rect.w / canvasW.value;
  return {
    left: rect.left + box.cx * s - (box.w * s) / 2,
    top: rect.top + box.cy * s - (box.h * s) / 2,
    width: box.w * s,
    height: box.h * s,
    rotate: box.rotate,
  };
});

/* ------------------------------------------------------- 画布内裁剪 */

const CROP_RATIOS = [
  { id: "free", label: "自由", ratio: 0 },
  { id: "9:16", label: "9:16", ratio: 9 / 16 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "3:4", label: "3:4", ratio: 3 / 4 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "2.35:1", label: "2.35:1", ratio: 2.35 },
];

/** 选中的比例：拖动时锁住长宽比，点「自由」才松开 */
const cropRatio = ref(0);
const MIN_CROP = 0.06;

/** 裁剪模式要显示哪一份源：只有视频/图片片段有可裁的画面 */
function cropSourceForDraw(): HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement | null {
  const c = selectedClip.value;
  if (!c || c.kind === "text" || !c.assetId) return null;
  if (ui.playhead < c.start || ui.playhead >= c.start + c.duration) return null;
  return engine.sourcesAt(ui.playhead).get(c.id) ?? null;
}

/** 源画面在画布上的完整矩形（还没裁过），裁剪框按它摆 */
const cropEditor = computed(() => {
  paintTick.value;
  const c = selectedClip.value;
  const rect = canvasRect.value;
  if (!c || !ui.cropMode || !rect.w || !rect.h) return null;
  const src = cropSourceForDraw();
  if (!src) return null;
  const { w: sw, h: sh } = sourceSize(src);
  if (!sw || !sh) return null;
  const k = Math.min(rect.w / canvasW.value, rect.h / canvasH.value);
  const baseW = sw * k;
  const baseH = sh * k;
  const baseLeft = rect.left + (rect.w - baseW) / 2;
  const baseTop = rect.top + (rect.h - baseH) / 2;
  const l = Math.max(0, Math.min(1, c.cropL));
  const t = Math.max(0, Math.min(1, c.cropT));
  const r = Math.max(0, Math.min(1, c.cropR));
  const b = Math.max(0, Math.min(1, c.cropB));
  return {
    left: baseLeft + baseW * l,
    top: baseTop + baseH * t,
    width: Math.max(1, baseW * (1 - l - r)),
    height: Math.max(1, baseH * (1 - t - b)),
    baseW,
    baseH,
    srcW: sw,
    srcH: sh,
  };
});

type CropEdge = "l" | "r" | "t" | "b" | "tl" | "tr" | "bl" | "br";
const CROP_EDGES: CropEdge[] = ["tl", "tr", "bl", "br", "l", "r", "t", "b"];
const cropDrag = ref<CropEdge | "">("");

interface CropGrab {
  clipId: string;
  edge: CropEdge;
  startX: number;
  startY: number;
  l: number;
  t: number;
  r: number;
  b: number;
  baseW: number;
  baseH: number;
  ratio: number;
  srcAspect: number;
}

let cropGrab: CropGrab | null = null;

function clampCrop(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function startCropDrag(e: PointerEvent, edge: CropEdge) {
  const c = selectedClip.value;
  const ed = cropEditor.value;
  if (!c || !ed) return;
  e.preventDefault();
  e.stopPropagation();
  cropGrab = {
    clipId: c.id,
    edge,
    startX: e.clientX,
    startY: e.clientY,
    l: c.cropL,
    t: c.cropT,
    r: c.cropR,
    b: c.cropB,
    baseW: ed.baseW,
    baseH: ed.baseH,
    ratio: cropRatio.value,
    srcAspect: ed.srcW / ed.srcH,
  };
  cropDrag.value = edge;
  captureOnce();
  window.addEventListener("pointermove", onCropMove);
  window.addEventListener("pointerup", onCropUp);
  window.addEventListener("pointercancel", onCropCancel);
}

/**
 * 拖动裁剪柄。锁了比例时以对边/对角为锚点：
 * 宽高分数满足 w/h = 目标比 / 源比，拖一条边另一条边自己跟着长或缩。
 */
function onCropMove(e: PointerEvent) {
  const g = cropGrab;
  if (!g) return;
  const dx = (e.clientX - g.startX) / Math.max(1, g.baseW);
  const dy = (e.clientY - g.startY) / Math.max(1, g.baseH);
  const startW = 1 - g.l - g.r;
  const startH = 1 - g.t - g.b;
  const movesX = g.edge.includes("l") || g.edge.includes("r");
  const movesY = g.edge.includes("t") || g.edge.includes("b");

  let w = startW;
  let h = startH;
  if (g.ratio > 0) {
    // 宽分数 = k × 高分数
    const k = g.ratio / g.srcAspect;
    const dw = g.edge.includes("l") ? startW - dx : startW + dx;
    const dh = g.edge.includes("t") ? startH - dy : startH + dy;
    if (movesX && !movesY) w = dw;
    else if (movesY && !movesX) h = dh;
    else w = Math.max(dw, dh * k);
    const maxW = g.edge.includes("l") ? 1 - g.r : g.edge.includes("r") ? 1 - g.l : 1;
    const maxH = g.edge.includes("t") ? 1 - g.b : g.edge.includes("b") ? 1 - g.t : 1;
    w = Math.max(MIN_CROP, Math.min(w, maxW, maxH * k));
    h = w / k;
    if (h < MIN_CROP) {
      h = MIN_CROP;
      w = h * k;
    }
  } else {
    if (g.edge.includes("l")) w = startW - dx;
    else if (g.edge.includes("r")) w = startW + dx;
    if (g.edge.includes("t")) h = startH - dy;
    else if (g.edge.includes("b")) h = startH + dy;
    w = Math.max(MIN_CROP, Math.min(w, 1));
    h = Math.max(MIN_CROP, Math.min(h, 1));
  }

  const left = g.edge.includes("l") ? 1 - g.r - w : g.edge.includes("r") ? g.l : (1 - w) / 2;
  const top = g.edge.includes("t") ? 1 - g.b - h : g.edge.includes("b") ? g.t : (1 - h) / 2;
  const l = clampCrop(left);
  const t = clampCrop(top);
  patchClip(g.clipId, {
    cropL: l,
    cropT: t,
    cropR: clampCrop(1 - l - w),
    cropB: clampCrop(1 - t - h),
  });
}

function endCropDrag(commit: boolean) {
  if (!cropGrab) return;
  cropGrab = null;
  cropDrag.value = "";
  if (commit) commitCapture();
  else dropCapture();
  window.removeEventListener("pointermove", onCropMove);
  window.removeEventListener("pointerup", onCropUp);
  window.removeEventListener("pointercancel", onCropCancel);
}

function onCropUp() {
  endCropDrag(true);
}

function onCropCancel() {
  endCropDrag(false);
}

/** 按目标比例从画面正中裁一块，和属性面板里的比例按钮同口径 */
function applyCropRatio(ratio: number) {
  const c = selectedClip.value;
  const ed = cropEditor.value;
  if (!c || !ed) return;
  cropRatio.value = ratio;
  if (!ratio) return;
  const srcAspect = ed.srcW / ed.srcH;
  let l = 0;
  let t = 0;
  let r = 0;
  let b = 0;
  if (srcAspect > ratio) {
    const keep = ratio / srcAspect;
    l = r = (1 - keep) / 2;
  } else if (srcAspect < ratio) {
    const keep = srcAspect / ratio;
    t = b = (1 - keep) / 2;
  }
  captureOnce();
  patchClip(c.id, { cropL: l, cropT: t, cropR: r, cropB: b });
  commitCapture();
}

function resetCrop() {
  const c = selectedClip.value;
  cropRatio.value = 0;
  if (!c) return;
  captureOnce();
  patchClip(c.id, { cropL: 0, cropT: 0, cropR: 0, cropB: 0 });
  commitCapture();
}

/* ------------------------------------------------------- 路径 / 画笔蒙版 */

/**
 * 只在「正在编辑的蒙版」是路径或画笔时才铺这一层：
 * 路径点一下加一个点，画笔按住拖一条线。点都按画布比例存（0~1），
 * 所以预览档降到 1/4 也不用换算，成片和这里看到的是同一块区域。
 */
const editingMask = computed(() => {
  const c = selectedClip.value;
  if (!c || !ui.maskEdit) return null;
  const mask = c.masks.find((m) => m.id === ui.maskEdit);
  if (!mask) return null;
  return mask.shape === "path" || mask.shape === "brush" ? mask : null;
});

const maskLayerStyle = computed(() => {
  const rect = canvasRect.value;
  return { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.w}px`, height: `${rect.h}px` };
});

const maskPolyline = computed(() =>
  (editingMask.value?.points ?? []).map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(" ")
);

let maskPainting = false;

function maskPointFromEvent(e: PointerEvent): { x: number; y: number } | null {
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
}

function onMaskDown(e: PointerEvent) {
  const mask = editingMask.value;
  const c = selectedClip.value;
  if (!mask || !c) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  e.preventDefault();
  e.stopPropagation();
  captureOnce();
  appendMaskPoint(c.id, mask.id, p);
  maskPainting = true;
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onMaskMove(e: PointerEvent) {
  if (!maskPainting) return;
  const mask = editingMask.value;
  const c = selectedClip.value;
  // 路径是逐点画多边形，拖动不连线；画笔才边拖边记
  if (!mask || !c || mask.shape !== "brush") return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  appendMaskPoint(c.id, mask.id, p);
}

function onMaskUp(e: PointerEvent) {
  if (!maskPainting) return;
  maskPainting = false;
  commitCapture();
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
}

function finishMaskEdit() {
  if (maskPainting) endMaskPainting(false);
  ui.maskEdit = "";
}

/** 闭合路径：把最后一个点去掉，合成器对 ≥3 个点的路径会自动首尾相连 */
function closeEditingPath() {
  const mask = editingMask.value;
  const c = selectedClip.value;
  if (!mask || !c) return;
  closeMaskPath(c.id, mask.id);
}

function endMaskPainting(commit: boolean) {
  if (!maskPainting) return;
  maskPainting = false;
  if (commit) commitCapture();
  else dropCapture();
}

/* ------------------------------------------------------- 手绘马赛克 */

/** 手绘笔画按画布比例存，画在画布层上；和「马赛克跟随」可以同时用 */
const mosaicStrokes = computed(() => selectedClip.value?.mosaicStrokes ?? []);

let mosaicPainting = false;
let mosaicStrokeId = "";

function onMosaicDown(e: PointerEvent) {
  const c = selectedClip.value;
  if (!c || !ui.mosaicPaint) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  e.preventDefault();
  e.stopPropagation();
  captureOnce();
  mosaicStrokeId = addMosaicStroke(c.id, ui.mosaicBrush);
  if (!mosaicStrokeId) {
    dropCapture();
    return;
  }
  appendMosaicPoint(c.id, mosaicStrokeId, p);
  mosaicPainting = true;
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onMosaicMove(e: PointerEvent) {
  if (!mosaicPainting) return;
  const c = selectedClip.value;
  if (!c) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  appendMosaicPoint(c.id, mosaicStrokeId, p);
}

function onMosaicUp(e: PointerEvent) {
  if (!mosaicPainting) return;
  mosaicPainting = false;
  mosaicStrokeId = "";
  commitCapture();
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
}

function endMosaicPainting(commit: boolean) {
  if (!mosaicPainting) return;
  mosaicPainting = false;
  mosaicStrokeId = "";
  if (commit) commitCapture();
  else dropCapture();
}

/* ------------------------------------------------------- 智能消除 */

/** 消除笔画同样按画布比例存；合成器按笔画围出的区域补背景 */
const eraseStrokes = computed(() => selectedClip.value?.eraseStrokes ?? []);

let erasePainting = false;
let eraseStrokeId = "";

function onEraseDown(e: PointerEvent) {
  const c = selectedClip.value;
  if (!c || !ui.erasePaint) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  e.preventDefault();
  e.stopPropagation();
  captureOnce();
  eraseStrokeId = addEraseStroke(c.id, ui.eraseBrush);
  if (!eraseStrokeId) {
    dropCapture();
    return;
  }
  appendErasePoint(c.id, eraseStrokeId, p);
  erasePainting = true;
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onEraseMove(e: PointerEvent) {
  if (!erasePainting) return;
  const c = selectedClip.value;
  if (!c) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  appendErasePoint(c.id, eraseStrokeId, p);
}

function onEraseUp(e: PointerEvent) {
  if (!erasePainting) return;
  erasePainting = false;
  eraseStrokeId = "";
  commitCapture();
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
}

function endErasePainting(commit: boolean) {
  if (!erasePainting) return;
  erasePainting = false;
  eraseStrokeId = "";
  if (commit) commitCapture();
  else dropCapture();
}

/* ------------------------------------------------------- 去水印框选 */

/** 水印框这一帧在屏幕上的位置：跟画面同一套缩放/旋转/跟踪 */
const wmEditor = computed(() => {
  paintTick.value;
  const c = selectedClip.value;
  const rect = canvasRect.value;
  if (!c || (!ui.wmEdit && !c.wmOn) || !rect.w) return null;
  if (ui.playhead < c.start || ui.playhead >= c.start + c.duration) return null;
  const src = c.assetId ? engine.sourcesAt(ui.playhead).get(c.id) : undefined;
  if (!src) return null;
  const view = visibleClips(ui.playhead).find((x) => x.clip.id === c.id);
  const vb = visualBox(c, canvasW.value, canvasH.value, src, ui.playhead - c.start, view);
  if (!vb || !vb.w || !vb.h) return null;
  const { w: sw, h: sh } = sourceSize(src);
  if (!sw || !sh) return null;
  const l = clampCrop(c.cropL);
  const t = clampCrop(c.cropT);
  const r = clampCrop(c.cropR);
  const b = clampCrop(c.cropB);
  const cw = Math.max(1, sw * (1 - l - r));
  const ch = Math.max(1, sh * (1 - t - b));
  const scale = vb.w / cw;
  const pt = c.wmPath.length ? samplePath(c.wmPath, (ui.playhead - c.start) / Math.max(0.001, c.duration)) : null;
  const cx = clampCrop(pt ? pt.x : c.wmBox.x) * sw;
  const cy = clampCrop(pt ? pt.y : c.wmBox.y) * sh;
  // 源坐标 → 片段本地坐标 → 画布坐标；翻转/旋转和合成器里画这段时同一套
  let dx = (cx - sw * l - cw / 2) * scale;
  let dy = (cy - sh * t - ch / 2) * scale;
  if (c.flipH) dx = -dx;
  if (c.flipV) dy = -dy;
  const rad = (vb.rotate * Math.PI) / 180;
  const ox = Math.cos(rad) * dx - Math.sin(rad) * dy;
  const oy = Math.sin(rad) * dx + Math.cos(rad) * dy;
  const s = rect.w / canvasW.value;
  const wpx = c.wmBox.w * sw * scale * s;
  const hpx = c.wmBox.h * sh * scale * s;
  return {
    left: rect.left + (vb.cx + ox) * s - wpx / 2,
    top: rect.top + (vb.cy + oy) * s - hpx / 2,
    width: Math.max(6, wpx),
    height: Math.max(6, hpx),
    rotate: vb.rotate,
  };
});

/** 正在拖的草稿框（画布内像素）；松手后才换算成素材比例存进片段 */
const wmDraft = ref<{ left: number; top: number; width: number; height: number } | null>(null);
let wmDrawing = false;
let wmStartCanvas = { x: 0, y: 0 };
let wmStartCss = { x: 0, y: 0 };

/** .mask-edit-layer 已经按画布原点定位过，框放在层里要减掉这一截，否则会整体偏移出画面 */
const wmEditorLayer = computed(() => {
  const b = wmEditor.value;
  if (!b) return null;
  const rect = canvasRect.value;
  return { ...b, left: b.left - rect.left, top: b.top - rect.top };
});

/** 指针 → 画布坐标，夹在画面里：拖到画面外也只会停在边缘，不会框到视频框外面 */
function wmCanvasPoint(e: PointerEvent): { x: number; y: number } | null {
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  const cx = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const cy = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
  return {
    x: (cx / rect.width) * canvasW.value,
    y: (cy / rect.height) * canvasH.value,
  };
}

/** 指针 → 画布左上角为原点的显示像素（草稿框和 .mask-edit-layer 同一套坐标） */
function wmCssPoint(e: PointerEvent): { x: number; y: number } | null {
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  return {
    x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
    y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
  };
}

/** 画布坐标反算回素材比例：和合成器里的变换互逆，(0,0) 是素材左上角 */
function wmSourcePoint(canvasX: number, canvasY: number): { x: number; y: number } | null {
  const c = selectedClip.value;
  if (!c?.assetId) return null;
  const src = engine.sourcesAt(ui.playhead).get(c.id);
  if (!src) return null;
  const view = visibleClips(ui.playhead).find((x) => x.clip.id === c.id);
  const vb = visualBox(c, canvasW.value, canvasH.value, src, ui.playhead - c.start, view);
  if (!vb || !vb.w) return null;
  const { w: sw, h: sh } = sourceSize(src);
  if (!sw || !sh) return null;
  const l = clampCrop(c.cropL);
  const t = clampCrop(c.cropT);
  const r = clampCrop(c.cropR);
  const b = clampCrop(c.cropB);
  const cw = Math.max(1, sw * (1 - l - r));
  const ch = Math.max(1, sh * (1 - t - b));
  const scale = vb.w / cw;
  const dx = canvasX - vb.cx;
  const dy = canvasY - vb.cy;
  const rad = (vb.rotate * Math.PI) / 180;
  let ox = dx * Math.cos(rad) + dy * Math.sin(rad);
  let oy = -dx * Math.sin(rad) + dy * Math.cos(rad);
  if (c.flipH) ox = -ox;
  if (c.flipV) oy = -oy;
  return {
    x: (ox / scale + cw / 2 + sw * l) / sw,
    y: (oy / scale + ch / 2 + sh * t) / sh,
  };
}

function onWmDown(e: PointerEvent) {
  const c = selectedClip.value;
  const p = wmCanvasPoint(e);
  const css = wmCssPoint(e);
  if (!c || !p || !css) return;
  e.preventDefault();
  e.stopPropagation();
  captureOnce();
  wmDrawing = true;
  wmStartCanvas = p;
  wmStartCss = css;
  wmDraft.value = { left: wmStartCss.x, top: wmStartCss.y, width: 0, height: 0 };
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onWmMove(e: PointerEvent) {
  if (!wmDrawing) return;
  const p = wmCssPoint(e);
  if (!p) return;
  wmDraft.value = {
    left: Math.min(wmStartCss.x, p.x),
    top: Math.min(wmStartCss.y, p.y),
    width: Math.abs(p.x - wmStartCss.x),
    height: Math.abs(p.y - wmStartCss.y),
  };
}

function endWmDraw(commit: boolean, e: PointerEvent | null) {
  if (!wmDrawing) return;
  wmDrawing = false;
  wmDraft.value = null;
  if (!commit) {
    dropCapture();
    return;
  }
  const c = selectedClip.value;
  const p = e ? wmCanvasPoint(e) : null;
  const a = wmSourcePoint(wmStartCanvas.x, wmStartCanvas.y);
  const b = p ? wmSourcePoint(p.x, p.y) : null;
  if (!c || !a || !b) {
    dropCapture();
    return;
  }
  const x0 = Math.max(0, Math.min(1, Math.min(a.x, b.x)));
  const x1 = Math.max(0, Math.min(1, Math.max(a.x, b.x)));
  const y0 = Math.max(0, Math.min(1, Math.min(a.y, b.y)));
  const y1 = Math.max(0, Math.min(1, Math.max(a.y, b.y)));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 0.005 || h < 0.005) {
    dropCapture();
    return;
  }
  // 重画一个新框：旧轨迹按旧位置算的，直接丢掉
  patchClip(c.id, { wmBox: { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w, h }, wmPath: [], wmOn: true });
  commitCapture();
}

function onWmUp(e: PointerEvent) {
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
  endWmDraw(true, e);
}

function onWmCancel(e: PointerEvent) {
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
  endWmDraw(false, null);
}

/* ------------------------------------------- 已存水印框：直接拖动 / 拉角 */

/**
 * 不在框选模式时，画面上那个虚线水印框自己吃指针：按住框内拖位置，拉四角改大小。
 * 以前框不吃指针，一拖就落到画面上，变成拖整段视频——水印框却纹丝不动。
 * 改动只写 wmBox；框按素材比例存，拖出画面也会夹回画面内。
 */
type WmCorner = "tl" | "tr" | "bl" | "br";
const wmBoxDrag = ref<"" | "move" | WmCorner>("");
let wmBoxGrab: {
  clipId: string;
  mode: "move" | WmCorner;
  from: { x: number; y: number };
  box: Clip["wmBox"];
  /** 拉角时不动的那只角（素材比例坐标） */
  anchor: { x: number; y: number };
} | null = null;

/** 指针 → 画布坐标（不夹取）：框要能跟着指针走，夹取在素材比例里做 */
function wmCanvasRaw(e: PointerEvent): { x: number; y: number } | null {
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  return {
    x: ((e.clientX - rect.left) / rect.width) * canvasW.value,
    y: ((e.clientY - rect.top) / rect.height) * canvasH.value,
  };
}

function clampRatio(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function startWmBoxDrag(e: PointerEvent, mode: "move" | WmCorner) {
  const c = selectedClip.value;
  const raw = wmCanvasRaw(e);
  const at = raw ? wmSourcePoint(raw.x, raw.y) : null;
  if (!c || !at) return;
  e.preventDefault();
  e.stopPropagation();
  const box = { ...c.wmBox };
  wmBoxGrab = {
    clipId: c.id,
    mode,
    from: at,
    box,
    anchor: {
      x: mode === "tl" || mode === "bl" ? box.x + box.w / 2 : box.x - box.w / 2,
      y: mode === "tl" || mode === "tr" ? box.y + box.h / 2 : box.y - box.h / 2,
    },
  };
  wmBoxDrag.value = mode;
  captureOnce();
  window.addEventListener("pointermove", onWmBoxMove);
  window.addEventListener("pointerup", onWmBoxUp);
  window.addEventListener("pointercancel", onWmBoxCancel);
}

function onWmBoxMove(e: PointerEvent) {
  const g = wmBoxGrab;
  if (!g) return;
  const raw = wmCanvasRaw(e);
  const at = raw ? wmSourcePoint(raw.x, raw.y) : null;
  if (!at) return;
  if (g.mode === "move") {
    patchClip(g.clipId, {
      wmBox: {
        x: clampRatio(g.box.x + at.x - g.from.x, g.box.w / 2, 1 - g.box.w / 2),
        y: clampRatio(g.box.y + at.y - g.from.y, g.box.h / 2, 1 - g.box.h / 2),
        w: g.box.w,
        h: g.box.h,
      },
      // 框挪了，旧轨迹是按旧位置算的，留着会让处理区域错位
      wmPath: [],
    });
    return;
  }
  const sx = clampRatio(at.x, 0, 1);
  const sy = clampRatio(at.y, 0, 1);
  const w = Math.abs(sx - g.anchor.x);
  const h = Math.abs(sy - g.anchor.y);
  // 太小就停在上一帧，别做出一个点不中的框
  if (w < 0.01 || h < 0.01) return;
  patchClip(g.clipId, {
    wmBox: { x: (g.anchor.x + sx) / 2, y: (g.anchor.y + sy) / 2, w, h },
    wmPath: [],
  });
}

function endWmBoxDrag(commit: boolean) {
  if (!wmBoxGrab) return;
  wmBoxGrab = null;
  wmBoxDrag.value = "";
  if (commit) commitCapture();
  else dropCapture();
  window.removeEventListener("pointermove", onWmBoxMove);
  window.removeEventListener("pointerup", onWmBoxUp);
  window.removeEventListener("pointercancel", onWmBoxCancel);
}

function onWmBoxUp() {
  endWmBoxDrag(true);
}

function onWmBoxCancel() {
  endWmBoxDrag(false);
}

/* ------------------------------------------------------- 标注图层（框/箭头/线/手绘） */

const SHAPE_LABELS: Record<ShapeKind, string> = {
  rect: "矩形",
  ellipse: "椭圆",
  line: "直线",
  arrow: "箭头",
  freehand: "手绘",
};

interface ShapeDraft {
  kind: ShapeKind;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  points: ShapePoint[];
}

const shapeDraft = ref<ShapeDraft | null>(null);

const shapeDraftBox = computed(() => {
  const d = shapeDraft.value;
  if (!d) return null;
  return {
    left: Math.min(d.x0, d.x1) * 100,
    top: Math.min(d.y0, d.y1) * 100,
    w: Math.abs(d.x1 - d.x0) * 100,
    h: Math.abs(d.y1 - d.y0) * 100,
  };
});

const shapeDraftLine = computed(() => {
  const d = shapeDraft.value;
  if (!d) return "";
  const pts = d.kind === "freehand" ? d.points : [
    { x: d.x0, y: d.y0 },
    { x: d.x1, y: d.y1 },
  ];
  return pts.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(" ");
});

function onShapeDown(e: PointerEvent) {
  if (!ui.shapeTool) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  e.preventDefault();
  e.stopPropagation();
  engine.pause();
  shapeDraft.value = {
    kind: ui.shapeTool,
    x0: p.x,
    y0: p.y,
    x1: p.x,
    y1: p.y,
    points: [{ x: p.x, y: p.y }],
  };
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onShapeMove(e: PointerEvent) {
  const d = shapeDraft.value;
  if (!d) return;
  const p = maskPointFromEvent(e);
  if (!p) return;
  d.x1 = p.x;
  d.y1 = p.y;
  if (d.kind === "freehand") {
    const last = d.points[d.points.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) > 0.002) d.points.push({ x: p.x, y: p.y });
  }
}

function onShapeUp(e: PointerEvent) {
  const d = shapeDraft.value;
  shapeDraft.value = null;
  (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  if (!d) return;
  // 框/椭圆按拖出来的矩形；线/箭头/手绘按包围盒，起点终点换成盒内比例，落在哪就画在哪
  const pts = d.kind === "freehand" ? d.points : [
    { x: d.x0, y: d.y0 },
    { x: d.x1, y: d.y1 },
  ];
  let left = Math.min(...pts.map((p) => p.x));
  let top = Math.min(...pts.map((p) => p.y));
  let right = Math.max(...pts.map((p) => p.x));
  let bottom = Math.max(...pts.map((p) => p.y));
  if (right - left < 0.012 && bottom - top < 0.012) return;
  if (right - left < 0.02) {
    const mid = (left + right) / 2;
    left = mid - 0.01;
    right = mid + 0.01;
  }
  if (bottom - top < 0.02) {
    const mid = (top + bottom) / 2;
    top = mid - 0.01;
    bottom = mid + 0.01;
  }
  const w = right - left;
  const h = bottom - top;
  const norm = pts.map((p) => ({ x: (p.x - left) / w, y: (p.y - top) / h }));
  addShapeClip(d.kind, {
    at: ui.playhead,
    x: left + w / 2,
    y: top + h / 2,
    shape: d.kind === "rect" || d.kind === "ellipse" ? { w, h } : { w, h, points: norm },
  });
}

function cancelShapeDraft() {
  shapeDraft.value = null;
}


const boxDrag = ref<"" | "scale" | "rotate">("");
const CORNERS = ["tl", "tr", "bl", "br"] as const;

interface BoxGrab {
  mode: "scale" | "rotate";
  clipId: string;
  cx: number;
  cy: number;
  dist: number;
  angle: number;
  scale: number;
  rotate: number;
}

let grab: BoxGrab | null = null;

function cornerCenter(): { x: number; y: number } | null {
  const box = selBox.value;
  const stage = stageRef.value;
  if (!box || !stage) return null;
  const sr = stage.getBoundingClientRect();
  return { x: sr.left + box.left + box.width / 2, y: sr.top + box.top + box.height / 2 };
}

function startBoxDrag(e: PointerEvent, mode: "scale" | "rotate") {
  const c = selectedClip.value;
  const center = cornerCenter();
  if (!c || !center) return;
  e.preventDefault();
  e.stopPropagation();
  const dx = e.clientX - center.x;
  const dy = e.clientY - center.y;
  grab = {
    mode,
    clipId: c.id,
    cx: center.x,
    cy: center.y,
    dist: Math.max(1, Math.hypot(dx, dy)),
    angle: (Math.atan2(dy, dx) * 180) / Math.PI,
    scale: c.scale,
    rotate: c.rotate,
  };
  boxDrag.value = mode;
  captureOnce();
  window.addEventListener("pointermove", onBoxMove);
  window.addEventListener("pointerup", onBoxUp);
  window.addEventListener("pointercancel", onBoxCancel);
}

/** 拖柄期间指针会离开小方块，统一听 window，别绑在手柄上 */
function onBoxMove(e: PointerEvent) {
  if (!grab) return;
  const c = findClip(grab.clipId);
  if (!c) return;
  if (grab.mode === "scale") {
    const dist = Math.hypot(e.clientX - grab.cx, e.clientY - grab.cy);
    const next = Math.max(0.05, Math.min(4, (grab.scale * dist) / grab.dist));
    patchClip(grab.clipId, { scale: Number(next.toFixed(3)) });
  } else {
    const deg = grab.rotate + ((Math.atan2(e.clientY - grab.cy, e.clientX - grab.cx) * 180) / Math.PI - grab.angle);
    patchClip(grab.clipId, { rotate: snapAngle(deg) });
  }
}

/** 转回 -180~180，靠近正放/横放/倒放时吸一下，手抖也能停在整角度 */
function snapAngle(deg: number): number {
  let d = (((deg % 360) + 540) % 360) - 180;
  for (const target of [0, 90, -90, 180]) {
    if (Math.abs(d - target) < 3) {
      d = target;
      break;
    }
  }
  return Math.round(d);
}

function endBoxDrag(commit: boolean) {
  if (!grab) return;
  grab = null;
  boxDrag.value = "";
  if (commit) commitCapture();
  else dropCapture();
  window.removeEventListener("pointermove", onBoxMove);
  window.removeEventListener("pointerup", onBoxUp);
  window.removeEventListener("pointercancel", onBoxCancel);
}

function onBoxUp() {
  endBoxDrag(true);
}

function onBoxCancel() {
  endBoxDrag(false);
}

/* ------------------------------------------------------- 画布上直接拖片段 */

const dragging = ref(false);
let dragStart = { x: 0, y: 0, cx: 0, cy: 0 };
/** 拖动开始时选中的框（画布坐标）与可吸附的参考位置，整段拖动期间不变 */
let dragBox: { cx: number; cy: number; w: number; h: number; rotate: number } | null = null;
let snapTargets: { x: number[]; y: number[] } | null = null;
/** 正在显示的对齐参考线；坐标是舞台内像素 */
const dragGuides = ref<{ key: string; axis: "x" | "y"; at: number }[]>([]);

/**
 * 拖动时的吸附：框的左边/中线/右边对齐画布中线、三分线、边缘，或其它片段的框。
 * 返回吸附后的位置（0~1 比例坐标），并把命中的参考线记到 dragGuides。
 */
function snapDrag(x: number, y: number): { x: number; y: number } {
  dragGuides.value = [];
  if (!dragBox || !snapTargets) return { x, y };
  const W = canvasW.value;
  const H = canvasH.value;
  const rect = canvasRect.value;
  if (!rect.w) return { x, y };
  // 阈值按屏幕像素算：工程分辨率再高，手感都是 7px 以内吸上去
  const threshold = (7 * W) / rect.w;
  const cos = Math.abs(Math.cos((dragBox.rotate * Math.PI) / 180));
  const sin = Math.abs(Math.sin((dragBox.rotate * Math.PI) / 180));
  // 旋转后的外接框：对齐看的是画面上实际占的边，不是没转之前的框
  const boxW = dragBox.w * cos + dragBox.h * sin;
  const boxH = dragBox.w * sin + dragBox.h * cos;
  const cx = dragBox.cx + (x - dragStart.cx) * W;
  const cy = dragBox.cy + (y - dragStart.cy) * H;

  const align = (center: number, size: number, targets: number[]) => {
    let best = { delta: Infinity, at: 0 };
    for (const off of [-size / 2, 0, size / 2]) {
      for (const target of targets) {
        const delta = target - (center + off);
        if (Math.abs(delta) < Math.abs(best.delta)) best = { delta, at: target };
      }
    }
    if (!Number.isFinite(best.delta) || Math.abs(best.delta) > threshold) return { value: center, at: null as number | null };
    return { value: center + best.delta, at: best.at };
  };
  const ax = align(cx, boxW, snapTargets.x);
  const ay = align(cy, boxH, snapTargets.y);
  if (ax.at !== null) dragGuides.value.push({ key: `x${ax.at.toFixed(1)}`, axis: "x", at: rect.left + ax.at * (rect.w / W) });
  if (ay.at !== null) dragGuides.value.push({ key: `y${ay.at.toFixed(1)}`, axis: "y", at: rect.top + ay.at * (rect.h / H) });
  return {
    x: dragStart.cx + (ax.value - dragBox.cx) / W,
    y: dragStart.cy + (ay.value - dragBox.cy) / H,
  };
}

/**
 * 画布上命中最上层的片段：水印、贴图这类覆盖层不用回时间线找，直接在画面上点就能选中，
 * 之后拖动/四角缩放都只作用于这一段，不会带着底下主视频一起动。
 * 位置和大小和画出来的画面同一套算法（visualBox），旋转过的框按局部坐标判断。
 */
function topClipAt(px: number, py: number): Clip | null {
  const at = ui.playhead;
  const sources = engine.sourcesAt(at);
  const list = visibleClips(at);
  const rect = canvasRect.value;
  const pad = rect.w ? (4 * canvasW.value) / rect.w : 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const v = list[i];
    const c = v.clip;
    if (v.track.locked) continue;
    if (at < c.start || at >= c.start + c.duration) continue;
    const box = visualBox(c, canvasW.value, canvasH.value, sources.get(c.id), at - c.start, v);
    if (!box || !box.w || !box.h) continue;
    const rad = (-box.rotate * Math.PI) / 180;
    const dx = px - box.cx;
    const dy = py - box.cy;
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
    const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
    if (Math.abs(lx) <= box.w / 2 + pad && Math.abs(ly) <= box.h / 2 + pad) return c;
  }
  return null;
}

function onPointerDown(e: PointerEvent) {
  beginHold(e);
  if (ui.cropMode || ui.maskEdit) return;
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return;
  // 先按点中的那一段选上：点水印就选水印，点主视频就选主视频，拖动的始终是被点的图层
  const hit = topClipAt(
    ((e.clientX - rect.left) / rect.width) * canvasW.value,
    ((e.clientY - rect.top) / rect.height) * canvasH.value
  );
  if (hit && hit.id !== ui.selectedClipId) selectClip(hit.id);
  const clip = selectedClip.value;
  if (!clip) return;
  const at = ui.playhead;
  if (at < clip.start || at >= clip.start + clip.duration) return;
  dragging.value = true;
  dragStart = { x: e.clientX, y: e.clientY, cx: clip.x, cy: clip.y };
  dragGuides.value = [];
  // 参考位置只在按下时算一次：拖动期间播放头不动，其它片段的框也不会变
  const W = canvasW.value;
  const H = canvasH.value;
  const sources = engine.sourcesAt(at);
  const view = visibleClips(at).find((v) => v.clip.id === clip.id);
  const box = visualBox(clip, W, H, sources.get(clip.id), at - clip.start, view);
  dragBox = box ? { cx: box.cx, cy: box.cy, w: box.w, h: box.h, rotate: box.rotate } : null;
  snapTargets = {
    x: [0, W / 2, W, W / 3, (W * 2) / 3],
    y: [0, H / 2, H, H / 3, (H * 2) / 3],
  };
  for (const v of visibleClips(at)) {
    if (v.clip.id === clip.id || v.track.kind === "audio") continue;
    const b = visualBox(v.clip, W, H, sources.get(v.clip.id), at - v.clip.start, v);
    if (!b || !b.w || !b.h) continue;
    snapTargets.x.push(b.cx - b.w / 2, b.cx, b.cx + b.w / 2);
    snapTargets.y.push(b.cy - b.h / 2, b.cy, b.cy + b.h / 2);
  }
  captureOnce();
  (e.target as HTMLElement).setPointerCapture(e.pointerId);
}

function onPointerMove(e: PointerEvent) {
  trackHoldMove(e);
  if (!dragging.value) return;
  const clip = selectedClip.value;
  const rect = canvasRef.value?.getBoundingClientRect();
  if (!clip || !rect || !rect.width) return;
  // 画布是等比缩到容器里的，位移要按显示比例换算回工程坐标（0~1 的比例值）
  const dx = (e.clientX - dragStart.x) / rect.width;
  const dy = (e.clientY - dragStart.y) / rect.height;
  const next = snapDrag(
    Math.max(-1, Math.min(2, dragStart.cx + dx)),
    Math.max(-1, Math.min(2, dragStart.cy + dy))
  );
  patchClip(clip.id, {
    x: Math.max(-1, Math.min(2, next.x)),
    y: Math.max(-1, Math.min(2, next.y)),
  });
}

function onPointerUp(e: PointerEvent) {
  stopHold();
  if (!dragging.value) return;
  dragging.value = false;
  dragGuides.value = [];
  dragBox = null;
  snapTargets = null;
  commitCapture();
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
}

/** 触控/窗口失焦导致的取消：这一下不算数，别把半截拖动压进撤销栈 */
function onPointerCancel(e: PointerEvent) {
  stopHold();
  if (!dragging.value) return;
  dragging.value = false;
  dragGuides.value = [];
  dragBox = null;
  snapTargets = null;
  dropCapture();
  (e.target as HTMLElement).releasePointerCapture?.(e.pointerId);
}

/* ------------------------------------------------------- 滚轮缩放 / 拖入素材 */

let wheelTimer: ReturnType<typeof setTimeout> | null = null;

function onWheel(e: WheelEvent) {
  if (ui.cropMode || ui.wmEdit) return;
  const clip = selectedClip.value;
  if (!clip) return;
  e.preventDefault();
  captureOnce();
  const step = e.deltaY < 0 ? 0.05 : -0.05;
  const next = Math.max(0.05, Math.min(4, clip.scale + step));
  patchClip(clip.id, { scale: Number(next.toFixed(2)) });
  if (wheelTimer) clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => {
    wheelTimer = null;
    commitCapture();
  }, 450);
}

function onDragOver(e: DragEvent) {
  if (!e.dataTransfer?.types.includes(DRAG_ASSET_MIME)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
}

function onDrop(e: DragEvent) {
  const id = e.dataTransfer?.getData(DRAG_ASSET_MIME);
  if (!id) return;
  e.preventDefault();
  const asset = assetById(id);
  if (!asset || !assetUsable(asset)) return;
  addAssetClip(asset, { at: ui.playhead });
  drawSettled();
}

/* ------------------------------------------------------- 全屏预览 */

const isFullscreen = ref(false);

function syncFullscreen() {
  isFullscreen.value = !!stageRef.value && document.fullscreenElement === stageRef.value;
}

async function toggleFullscreen() {
  const el = stageRef.value;
  if (!el) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await el.requestFullscreen();
  } catch {
    // WebView 里个别版本会拒绝全屏请求，保持原样即可，不打断播放
  }
  syncFullscreen();
}

/** F（或用户改成的键）：全屏 / 退出全屏；输入框里打字时不抢键 */
function onFullscreenKey(e: KeyboardEvent) {
  if (shortcutGuard.blocked || e.isComposing) return;
  if (matchShortcut(e) !== "fullscreen") return;
  const el = e.target as HTMLElement | null;
  const tag = el?.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select" || el?.isContentEditable) return;
  e.preventDefault();
  void toggleFullscreen();
}

onMounted(() => {
  syncCanvasSize();
  engine.setFrameCallback(() => drawSoon());
  // 容器尺寸一变，画布显示位置跟着变，选框也要跟着走
  const ro = new ResizeObserver(() => measureCanvasRect());
  if (stageRef.value) ro.observe(stageRef.value);
  if (canvasRef.value) ro.observe(canvasRef.value);
  resizeObs = ro;
  window.addEventListener("resize", measureCanvasRect);
  // 预览副本转好（或重连换了文件）时，引擎里还挂着旧的 <video>，必须丢掉重建，否则一直黑着
  offPreview = onPreviewSourceChange((assetId) => {
    engine.invalidateAsset(assetId);
    engine.seek(ui.playhead);
    drawAfterSourceChange();
  });
  window.addEventListener("keydown", onFullscreenKey);
  document.addEventListener("fullscreenchange", syncFullscreen);
});

onBeforeUnmount(() => {
  if (pending) cancelAnimationFrame(pending);
  window.removeEventListener("keydown", onFullscreenKey);
  document.removeEventListener("fullscreenchange", syncFullscreen);
  if (document.fullscreenElement === stageRef.value) void document.exitFullscreen().catch(() => {});
  // 滚轮缩放还压在 450ms 里就离开：先把这一步落栈，别把旧快照留到下一次打开
  if (wheelTimer) {
    clearTimeout(wheelTimer);
    wheelTimer = null;
    commitCapture();
  }
  for (const t of redrawTimers) clearTimeout(t);
  redrawTimers.length = 0;
  sourceRetryTimer = null;
  resizeObs?.disconnect();
  resizeObs = null;
  window.removeEventListener("resize", measureCanvasRect);
  endBoxDrag(false);
  endCropDrag(false);
  endMaskPainting(false);
  endMosaicPainting(false);
  endErasePainting(false);
  endWmDraw(false, null);
  endWmBoxDrag(false);
  offPreview?.();
  offPreview = null;
  engine.setFrameCallback(() => {});
});

watch(() => [project.width, project.height], syncCanvasSize);
watch(() => ui.previewQuality, syncCanvasSize);
watch(() => ui.playhead, () => {
  sourceSeekAt = ui.playhead;
  resetSourceRetry();
  if (!ui.playing) drawSettled();
});
// 暂停后补画：暂停前挂着的那一拍可能画在 seek 途中（只有字幕没有画面），停下后再补几帧
watch(() => ui.playing, (on) => { if (!on) drawSettled(); });
watch(() => ui.showSafe, () => drawSoon());
watch(project, () => drawSettled(), { deep: true });

// 进裁剪模式先停下播放：一边跑一边拖框对不上，框也不会跟着走
watch(
  () => ui.cropMode,
  (on) => {
    if (!on) endCropDrag(false);
    else engine.pause();
    cropRatio.value = 0;
    drawSoon();
  }
);

// 换了选中片段，比例锁回到「自由」——上一段的 9:16 不该管到这一段的拖动
watch(
  () => selectedClip.value?.id,
  () => {
    cropRatio.value = 0;
    endCropDrag(false);
    endMaskPainting(false);
    endMosaicPainting(false);
    endErasePainting(false);
    endWmDraw(false, null);
    const c = selectedClip.value;
    if (ui.maskEdit && !c?.masks.some((m) => m.id === ui.maskEdit)) ui.maskEdit = "";
  }
);

// 画蒙版时也停下来：一边播一边画，点落在哪一帧都对不上
watch(
  () => ui.maskEdit,
  (on) => {
    if (!on) endMaskPainting(false);
    else engine.pause();
  }
);

// 手绘马赛克同理：先停住画面，免得笔还没抬起来画面就跑了
watch(
  () => ui.mosaicPaint,
  (on) => {
    if (!on) endMosaicPainting(false);
    else engine.pause();
  }
);

// 消除笔同理：画面得停住，补背景用的四周像素才对得上
watch(
  () => ui.erasePaint,
  (on) => {
    if (!on) endErasePainting(false);
    else engine.pause();
  }
);

// 去水印框选：进模式先停画面，退出时把没画完的草稿丢掉
watch(
  () => ui.wmEdit,
  (on) => {
    if (!on) endWmDraw(false, null);
    else engine.pause();
  }
);

// 画布上同时只留一种「拖框/涂抹」工具，别的模式一开就把去水印框选收掉
watch(
  () => ui.cropMode || !!ui.maskEdit || ui.mosaicPaint || ui.erasePaint || !!ui.shapeTool,
  (busy) => {
    if (busy) ui.wmEdit = false;
  }
);

// 标注工具：进入时停住画面，退出时把没画完的草稿丢掉
watch(
  () => ui.shapeTool,
  (on) => {
    if (!on) cancelShapeDraft();
    else {
      engine.pause();
      ui.cropMode = false;
    }
  }
);
</script>

<template>
  <div ref="stageRef" class="preview-stage" :class="{ dragging, full: isFullscreen }">
    <canvas
      ref="canvasRef"
      class="preview-canvas"
      :width="canvasW"
      :height="canvasH"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @wheel.prevent="onWheel"
      @dragover="onDragOver"
      @drop="onDrop"
      @dblclick="toggleFullscreen"
    ></canvas>

    <div v-if="holdingOriginal" class="hold-badge">
      <v-icon icon="mdi-image-outline" size="13"></v-icon>
      原片
    </div>

    <!-- 标注工具：在画面上拖出框/箭头/线，手绘则按住涂；画完直接成为文字轨上的一个图层 -->
    <div
      v-if="ui.shapeTool"
      class="shape-layer"
      :style="maskLayerStyle"
      @pointerdown="onShapeDown"
      @pointermove="onShapeMove"
      @pointerup="onShapeUp"
      @pointercancel="onShapeUp"
    >
      <svg v-if="shapeDraft" class="shape-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
        <template v-if="shapeDraft.kind === 'rect' && shapeDraftBox">
          <rect
            :x="shapeDraftBox.left"
            :y="shapeDraftBox.top"
            :width="Math.max(0.2, shapeDraftBox.w)"
            :height="Math.max(0.2, shapeDraftBox.h)"
            fill="none"
            stroke="#ff3b30"
            stroke-width="1.6"
            vector-effect="non-scaling-stroke"
          />
        </template>
        <template v-else-if="shapeDraft.kind === 'ellipse' && shapeDraftBox">
          <ellipse
            :cx="shapeDraftBox.left + shapeDraftBox.w / 2"
            :cy="shapeDraftBox.top + shapeDraftBox.h / 2"
            :rx="Math.max(0.1, shapeDraftBox.w / 2)"
            :ry="Math.max(0.1, shapeDraftBox.h / 2)"
            fill="none"
            stroke="#ff3b30"
            stroke-width="1.6"
            vector-effect="non-scaling-stroke"
          />
        </template>
        <polyline
          v-else-if="shapeDraftLine"
          :points="shapeDraftLine"
          fill="none"
          stroke="#ff3b30"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="crop-bar shape-bar" @pointerdown.stop>
        <span class="crop-title">{{ SHAPE_LABELS[ui.shapeTool] }}</span>
        <span class="shape-hint">在画面上按住拖出位置，可连续添加</span>
        <button type="button" class="crop-chip done" @pointerdown.stop @click="ui.shapeTool = ''">完成</button>
      </div>
    </div>

    <button
      type="button"
      class="stage-fs"
      :title="isFullscreen ? '退出全屏（F / Esc）' : '全屏预览（F，或双击画面）'"
      @click="toggleFullscreen"
    >
      <v-icon :icon="isFullscreen ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'" size="18"></v-icon>
    </button>

    <!-- 拖动对齐参考线：吸到画布中线/三分线/边缘或别的片段框时亮一下 -->
    <div v-if="dragGuides.length" class="snap-guides">
      <span
        v-for="g in dragGuides"
        :key="g.key"
        class="snap-line"
        :class="g.axis === 'x' ? 'v' : 'h'"
        :style="
          g.axis === 'x'
            ? { left: `${g.at}px`, top: `${canvasRect.top}px`, height: `${canvasRect.h}px` }
            : { top: `${g.at}px`, left: `${canvasRect.left}px`, width: `${canvasRect.w}px` }
        "
      ></span>
    </div>

    <!-- 选中框：框本身不吃指针，画布上照旧能拖动；四角缩放手柄和顶上圆点旋转手柄才吃 -->
    <div
      v-if="selBox && !ui.cropMode"
      class="sel-box"
      :style="{
        left: `${selBox.left}px`,
        top: `${selBox.top}px`,
        width: `${selBox.width}px`,
        height: `${selBox.height}px`,
        transform: `rotate(${selBox.rotate}deg)`,
      }"
    >
      <span class="sel-frame"></span>
      <span
        v-for="corner in CORNERS"
        :key="corner"
        class="sel-h"
        :class="corner"
        :style="{ transform: `rotate(${-selBox.rotate}deg)` }"
        :title="`拖角缩放（${Math.round((selectedClip?.scale ?? 1) * 100)}%）`"
        @pointerdown="startBoxDrag($event, 'scale')"
      ></span>
      <span class="sel-rot" title="拖动旋转" @pointerdown="startBoxDrag($event, 'rotate')"></span>
    </div>

    <!-- 画布裁剪：底下铺的是没裁过的整幅源画面，框外压暗；拖四边/四角改裁剪，比例可锁 -->
    <div v-if="cropEditor" class="crop-layer">
      <div
        class="crop-box"
        :style="{
          left: `${cropEditor.left}px`,
          top: `${cropEditor.top}px`,
          width: `${cropEditor.width}px`,
          height: `${cropEditor.height}px`,
        }"
      >
        <span
          v-for="edge in CROP_EDGES"
          :key="edge"
          class="crop-h"
          :class="edge"
          :title="cropRatio ? '按锁定比例裁剪' : '拖动裁剪'"
          @pointerdown="startCropDrag($event, edge)"
        ></span>
        <span class="crop-grid v1"></span>
        <span class="crop-grid v2"></span>
        <span class="crop-grid h1"></span>
        <span class="crop-grid h2"></span>
      </div>
      <div class="crop-bar">
        <span class="crop-title">裁剪</span>
        <button
          v-for="r in CROP_RATIOS"
          :key="r.id"
          type="button"
          class="crop-chip"
          :class="{ on: cropRatio === r.ratio }"
          @click="applyCropRatio(r.ratio)"
        >
          {{ r.label }}
        </button>
        <button type="button" class="crop-chip" @click="resetCrop">
          <v-icon icon="mdi-restore" size="13"></v-icon> 复位
        </button>
        <button type="button" class="crop-chip done" @click="ui.cropMode = false">完成</button>
      </div>
    </div>

    <!-- 路径/画笔蒙版：按画布比例铺一层，点一下加点、画笔按住拖 -->
    <div v-if="editingMask" class="mask-edit-layer" :style="maskLayerStyle">
      <div
        class="mask-capture"
        @pointerdown="onMaskDown"
        @pointermove="onMaskMove"
        @pointerup="onMaskUp"
        @pointercancel="onMaskUp"
      ></div>
      <svg class="mask-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline
          v-if="editingMask.points.length >= 2"
          :points="maskPolyline"
          fill="none"
          stroke="#7aa2ff"
          stroke-width="1.5"
          vector-effect="non-scaling-stroke"
        />
        <circle
          v-for="(p, i) in editingMask.shape === 'path' ? editingMask.points : []"
          :key="i"
          :cx="p.x * 100"
          :cy="p.y * 100"
          r="0.9"
          fill="#ffffff"
          stroke="#4a67b4"
          stroke-width="1.5"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="mask-bar">
        <span class="mask-tip">
          {{ editingMask.shape === "brush" ? "按住拖出要保留的区域" : "点一下加一个点，至少 3 个点后可以闭合" }}
        </span>
        <button v-if="editingMask.shape === 'path'" type="button" class="crop-chip" @click="closeEditingPath">
          闭合路径
        </button>
        <button type="button" class="crop-chip done" @click="finishMaskEdit">完成</button>
      </div>
    </div>

    <!-- 手绘马赛克：按住拖出要打码的区域，笔画按画布比例存，预览和导出一致 -->
    <div v-if="ui.mosaicPaint && selectedClip" class="mask-edit-layer" :style="maskLayerStyle">
      <div
        class="mask-capture"
        @pointerdown="onMosaicDown"
        @pointermove="onMosaicMove"
        @pointerup="onMosaicUp"
        @pointercancel="onMosaicUp"
      ></div>
      <svg class="mask-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline
          v-for="s in mosaicStrokes"
          :key="s.id"
          :points="s.points.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ')"
          fill="none"
          stroke="#e8a15f"
          stroke-width="1.2"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="mask-bar">
        <span class="mask-tip">按住拖出要打码的区域 · 笔刷 {{ Math.round(ui.mosaicBrush * 100) }}%</span>
        <button type="button" class="crop-chip done" @click="ui.mosaicPaint = false">完成</button>
      </div>
    </div>

    <!-- 智能消除：按住拖出要擦掉的东西，松手后按四周像素补背景，预览和导出一致 -->
    <div v-if="ui.erasePaint && selectedClip" class="mask-edit-layer" :style="maskLayerStyle">
      <div
        class="mask-capture"
        @pointerdown="onEraseDown"
        @pointermove="onEraseMove"
        @pointerup="onEraseUp"
        @pointercancel="onEraseUp"
      ></div>
      <svg class="mask-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
        <polyline
          v-for="s in eraseStrokes"
          :key="s.id"
          :points="s.points.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ')"
          fill="none"
          stroke="#f06c6c"
          stroke-width="1.2"
          stroke-linejoin="round"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div class="mask-bar">
        <span class="mask-tip">按住拖出要去掉的东西 · 笔刷 {{ Math.round(ui.eraseBrush * 100) }}%</span>
        <button type="button" class="crop-chip done" @click="ui.erasePaint = false">完成</button>
      </div>
    </div>

    <!-- 去水印：按住拉一个框框住水印，处理方式在右侧属性面板里选 -->
    <div v-if="ui.wmEdit && selectedClip" class="mask-edit-layer" :style="maskLayerStyle">
      <div
        class="mask-capture wm-capture"
        @pointerdown="onWmDown"
        @pointermove="onWmMove"
        @pointerup="onWmUp"
        @pointercancel="onWmCancel"
      ></div>
      <div
        v-if="wmDraft"
        class="wm-draft"
        :style="{
          left: `${wmDraft.left}px`,
          top: `${wmDraft.top}px`,
          width: `${wmDraft.width}px`,
          height: `${wmDraft.height}px`,
        }"
      ></div>
      <div
        v-else-if="wmEditorLayer"
        class="wm-box"
        :style="{
          left: `${wmEditorLayer.left}px`,
          top: `${wmEditorLayer.top}px`,
          width: `${wmEditorLayer.width}px`,
          height: `${wmEditorLayer.height}px`,
          transform: `rotate(${wmEditorLayer.rotate}deg)`,
        }"
      >
        <span class="wm-tag">水印</span>
      </div>
      <div class="mask-bar">
        <span class="mask-tip">按住拉框框住水印 · 松手即生效 · 退出后可拖框、拉角细调</span>
        <button type="button" class="crop-chip done" @click="ui.wmEdit = false">完成</button>
      </div>
    </div>

    <!-- 不在框选模式时也标一下水印位置：框本身能直接拖，四角能拉大小 -->
    <div
      v-else-if="wmEditor && selectedClip?.wmOn && !ui.cropMode"
      class="wm-box quiet"
      :class="{ fixing: wmBoxDrag }"
      :style="{
        left: `${wmEditor.left}px`,
        top: `${wmEditor.top}px`,
        width: `${wmEditor.width}px`,
        height: `${wmEditor.height}px`,
        transform: `rotate(${wmEditor.rotate}deg)`,
      }"
      title="拖动调整水印框位置"
      @pointerdown.stop.prevent="startWmBoxDrag($event, 'move')"
    >
      <span class="wm-tag">水印</span>
      <span
        v-for="corner in CORNERS"
        :key="corner"
        class="wm-h"
        :class="corner"
        :style="{ transform: `rotate(${-wmEditor.rotate}deg)` }"
        title="拖角改水印框大小"
        @pointerdown.stop.prevent="startWmBoxDrag($event, corner)"
      ></span>
    </div>

    <div v-if="isEmptyProject && !proxyNotice" class="empty-hint">
      <v-icon icon="mdi-movie-open-outline" size="30"></v-icon>
      <p>时间线还是空的</p>
      <span>从左边拖素材到轨道上，或双击素材加进来</span>
    </div>
    <div v-if="proxyNotice" class="proxy-cover" :class="proxyNotice.state">
      <template v-if="proxyNotice.state === 'pending'">
        <v-icon icon="mdi-progress-clock" size="26"></v-icon>
        <p class="proxy-title">正在准备预览《{{ proxyNotice.name }}》</p>
        <p class="proxy-sub">这个文件的编码浏览器解不了，本机 ffmpeg 正在转一份 H.264 预览副本（不改原文件）· {{ proxyNotice.percent }}%</p>
        <v-progress-linear :model-value="proxyNotice.percent" color="#7B42F5" height="4" rounded class="proxy-bar"></v-progress-linear>
      </template>
      <template v-else>
        <v-icon icon="mdi-alert-circle-outline" size="26"></v-icon>
        <p class="proxy-title">《{{ proxyNotice.name }}》预览解不开</p>
        <p class="proxy-sub">{{ proxyNotice.message }}<br />可在左侧素材上点「重试」再转一次，或「重连」换一个文件</p>
      </template>
    </div>
    <div v-if="dragging" class="drag-hint">
      位置 {{ Math.round((selectedClip?.x ?? 0.5) * 100) }}% / {{ Math.round((selectedClip?.y ?? 0.5) * 100) }}%
    </div>
    <div v-else-if="boxDrag" class="drag-hint">
      <template v-if="boxDrag === 'scale'">缩放 {{ Math.round((selectedClip?.scale ?? 1) * 100) }}%</template>
      <template v-else>旋转 {{ Math.round(selectedClip?.rotate ?? 0) }}°</template>
    </div>
  </div>
</template>

<style scoped>
.preview-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  min-height: 0;
  padding: 12px;
  overflow: hidden;
  background: #191922;
}
/* 全屏时不留边距、底色纯黑，画面按 contain 铺到最大 */
.preview-stage:fullscreen {
  padding: 0;
  background: #000;
}
.hold-badge {
  position: absolute;
  left: 20px;
  top: 20px;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 5px;
  background: rgba(20, 20, 26, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.18);
  color: #e2e1ee;
  font-size: 11px;
  pointer-events: none;
}
.stage-fs {
  position: absolute;
  right: 16px;
  top: 16px;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: rgba(35, 35, 48, 0.78);
  color: #9999aa;
  cursor: pointer;
  opacity: 0.6;
  transition: opacity 0.2s ease, background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.preview-stage:hover .stage-fs,
.stage-fs:focus-visible {
  opacity: 1;
}
.stage-fs:hover {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.22);
}
.preview-stage:fullscreen .stage-fs {
  opacity: 0.55;
}
.preview-canvas {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  background: #000;
  box-shadow: 0 6px 30px rgba(0, 0, 0, 0.55);
  border: 1px solid #333344;
  border-radius: 4px;
  cursor: default;
  /* 画布上要能拖动片段，浏览器默认的触摸滚动会把这个手势抢走 */
  touch-action: none;
}
.preview-stage.dragging .preview-canvas {
  cursor: grabbing;
}
/* 拖动对齐参考线：横竖各一条，颜色跟选中框区分开，只提示不挡操作 */
.snap-guides {
  position: absolute;
  inset: 0;
  z-index: 3;
  pointer-events: none;
}
.snap-line {
  position: absolute;
  background: #ff4d8d;
  box-shadow: 0 0 6px rgba(255, 77, 141, 0.7);
}
.snap-line.v {
  width: 1px;
}
.snap-line.h {
  height: 1px;
}
/* 选中框整体不吃指针：在框里按下去仍然是「拖片段」，只有手柄接收事件 */
.sel-box {
  position: absolute;
  z-index: 4;
  pointer-events: none;
}
.sel-frame {
  position: absolute;
  inset: 0;
  border: 1.5px solid #6f8fe8;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45);
}
.sel-h {
  position: absolute;
  width: 11px;
  height: 11px;
  margin: -6px 0 0 -6px;
  border: 1.5px solid #dfe7ff;
  border-radius: 2px;
  background: #4a67b4;
  pointer-events: auto;
  touch-action: none;
}
.sel-h.tl {
  left: 0;
  top: 0;
  cursor: nwse-resize;
}
.sel-h.tr {
  left: 100%;
  top: 0;
  cursor: nesw-resize;
}
.sel-h.bl {
  left: 0;
  top: 100%;
  cursor: nesw-resize;
}
.sel-h.br {
  left: 100%;
  top: 100%;
  cursor: nwse-resize;
}
.sel-rot {
  position: absolute;
  left: 50%;
  top: -26px;
  width: 12px;
  height: 12px;
  margin-left: -6px;
  border: 1.5px solid #dfe7ff;
  border-radius: 50%;
  background: #4a67b4;
  cursor: grab;
  pointer-events: auto;
  touch-action: none;
}
.sel-rot::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 100%;
  width: 1px;
  height: 14px;
  margin-left: -0.5px;
  background: #6f8fe8;
}
/* 裁剪层：整层不吃指针，框外靠超大 box-shadow 压暗，四边四角的手柄各自接收拖动 */
.crop-layer {
  position: absolute;
  inset: 0;
  z-index: 5;
  pointer-events: none;
}
.crop-box {
  position: absolute;
  box-shadow: 0 0 0 9000px rgba(0, 0, 0, 0.58);
  outline: 1px solid rgba(255, 255, 255, 0.9);
  pointer-events: none;
}
.crop-h {
  position: absolute;
  pointer-events: auto;
  touch-action: none;
}
.crop-h.l,
.crop-h.r {
  top: 0;
  bottom: 0;
  width: 14px;
  margin-left: -7px;
  cursor: ew-resize;
}
.crop-h.l {
  left: 0;
}
.crop-h.r {
  left: 100%;
}
.crop-h.t,
.crop-h.b {
  left: 0;
  right: 0;
  height: 14px;
  margin-top: -7px;
  cursor: ns-resize;
}
.crop-h.t {
  top: 0;
}
.crop-h.b {
  top: 100%;
}
.crop-h.tl,
.crop-h.tr,
.crop-h.bl,
.crop-h.br {
  width: 16px;
  height: 16px;
  margin: -8px 0 0 -8px;
  border: 2px solid #ffffff;
  border-radius: 3px;
  background: #4a67b4;
  z-index: 2;
}
.crop-h.tl {
  left: 0;
  top: 0;
  cursor: nwse-resize;
}
.crop-h.tr {
  left: 100%;
  top: 0;
  cursor: nesw-resize;
}
.crop-h.bl {
  left: 0;
  top: 100%;
  cursor: nesw-resize;
}
.crop-h.br {
  left: 100%;
  top: 100%;
  cursor: nwse-resize;
}
.crop-grid {
  position: absolute;
  background: rgba(255, 255, 255, 0.26);
  pointer-events: none;
}
.crop-grid.v1 {
  left: 33.33%;
  top: 0;
  bottom: 0;
  width: 1px;
}
.crop-grid.v2 {
  left: 66.66%;
  top: 0;
  bottom: 0;
  width: 1px;
}
.crop-grid.h1 {
  top: 33.33%;
  left: 0;
  right: 0;
  height: 1px;
}
.crop-grid.h2 {
  top: 66.66%;
  left: 0;
  right: 0;
  height: 1px;
}
.crop-bar {
  position: absolute;
  left: 50%;
  bottom: 14px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: calc(100% - 24px);
  padding: 5px 8px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: rgba(14, 14, 18, 0.92);
  pointer-events: auto;
  overflow-x: auto;
}
.shape-layer {
  position: absolute;
  z-index: 6;
  cursor: crosshair;
  touch-action: none;
  pointer-events: auto;
}
.shape-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.shape-bar {
  bottom: 10px;
}
.shape-hint {
  font-size: 11px;
  color: #8b8b9f;
  white-space: nowrap;
  margin-right: 4px;
}
.crop-title {
  flex: 0 0 auto;
  margin-right: 2px;
  font-size: 11px;
  color: #9a9ab0;
}
.crop-chip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
}
.crop-chip:hover {
  background: #2b2b37;
}
.crop-chip.on {
  background: #2b3a63;
  border-color: #4a67b4;
  color: #d7e3ff;
}
.crop-chip.done {
  background: #2b3a63;
  border-color: #4a67b4;
  color: #d7e3ff;
}
.mask-edit-layer {
  position: absolute;
  z-index: 6;
  pointer-events: none;
}
.mask-capture {
  position: absolute;
  inset: 0;
  pointer-events: auto;
  touch-action: none;
  cursor: crosshair;
}
.wm-capture {
  cursor: crosshair;
}
/* 水印框：一直不吃指针，画框靠底下那层捕获 */
.wm-box,
.wm-draft {
  position: absolute;
  z-index: 2;
  pointer-events: none;
  transform-origin: center;
  border: 1px solid #e8a15f;
  background: rgba(232, 161, 95, 0.14);
}
.wm-box {
  border-style: dashed;
}
.wm-draft {
  border-style: solid;
  background: rgba(232, 161, 95, 0.2);
}
.wm-box.quiet {
  /* 压在选中框之上：水印框常常贴着画面角，别让选中框的四角手柄抢走指针 */
  z-index: 5;
  border-color: rgba(232, 161, 95, 0.75);
  background: transparent;
  /* 框自己吃指针：拖框只改水印区域，不会再落到底下画面上去 */
  pointer-events: auto;
  touch-action: none;
  cursor: move;
}
.wm-box.quiet.fixing {
  border-color: #ffd9a8;
  background: rgba(232, 161, 95, 0.12);
}
.wm-h {
  position: absolute;
  width: 9px;
  height: 9px;
  margin: -5px 0 0 -5px;
  border: 1.5px solid #2a1a08;
  border-radius: 2px;
  background: #e8a15f;
  pointer-events: auto;
  touch-action: none;
}
.wm-h.tl {
  left: 0;
  top: 0;
  cursor: nwse-resize;
}
.wm-h.tr {
  left: 100%;
  top: 0;
  cursor: nesw-resize;
}
.wm-h.bl {
  left: 0;
  top: 100%;
  cursor: nesw-resize;
}
.wm-h.br {
  left: 100%;
  top: 100%;
  cursor: nwse-resize;
}
.wm-tag {
  position: absolute;
  left: 0;
  top: -16px;
  padding: 0 4px;
  border-radius: 3px;
  background: #e8a15f;
  color: #221708;
  font-size: 10px;
  line-height: 15px;
  white-space: nowrap;
}
.mask-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
}
.mask-bar {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 16px);
  padding: 5px 8px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: rgba(14, 14, 18, 0.92);
  pointer-events: auto;
}
.mask-tip {
  font-size: 11px;
  color: #9a9ab0;
  white-space: nowrap;
}
.proxy-cover {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: min(78%, 460px);
  padding: 18px 20px;
  border: 1px solid #333344;
  border-radius: 10px;
  background: rgba(35, 35, 48, 0.92);
  color: #cfcede;
  text-align: center;
  pointer-events: none;
}
.proxy-cover.failed {
  border-color: rgba(229, 78, 94, 0.5);
  color: #ffb3ba;
}
.proxy-title {
  font-size: 13px;
  color: #e8e8f0;
}
.proxy-sub {
  font-size: 11px;
  line-height: 1.6;
  color: #9999aa;
}
.proxy-cover.failed .proxy-sub {
  color: #ffb3ba;
}
.proxy-bar {
  width: 100%;
  margin-top: 2px;
}
.drag-hint {
  position: absolute;
  left: 50%;
  bottom: 22px;
  transform: translateX(-50%);
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.7);
  color: #fff;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.empty-hint {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  color: #777788;
  text-align: center;
  pointer-events: none;
}
.empty-hint p {
  font-size: 13px;
  color: #9999aa;
}
.empty-hint span {
  font-size: 11px;
}
</style>
