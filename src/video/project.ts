/**
 * 工程状态与所有编辑操作（v2）。
 *
 * 规矩：改工程只走这里的函数。每次改动前把整份工程 JSON 压进撤销栈，撤销/重做就是快照的来回替换。
 * 工程不含素材字节，只有 id 与时间线数据，几百 KB，换来的好处是不用给每种操作写一对 do/undo。
 * 拖动这类一秒触发几十次的操作：开始时 captureOnce()，松手时 commitCapture()，中间只算一步。
 *
 * 时间语义：start 是时间线位置，sourceIn 是素材入点，speed 是倍速，
 * 素材出点 = sourceIn + duration × speed。裁剪、变速、分割都只动这几项。
 */
import { computed, reactive, ref } from "vue";
import { BLEND_MODES, CLIP_ANIM_IDS, DEFAULT_TEXT, DEFAULT_TEXT_ANIM, VOICES } from "./presets";
import {
  curveAverage,
  curveIntegral,
  curveValue,
  normalizeCurve,
  scaleCurve,
  sliceCurve,
} from "./curve";
import { normalizePath, slicePath } from "./analysis/path";
import { clipAudioFx, defaultAudioFx, normalizeAudioFx } from "./audio/chain";
import { noteAssetUsed } from "./media/recent";
import {
  EFFECT_KINDS,
  IMAGE_CLIP_DURATION,
  PEAK_BUCKETS,
  PROJECT_VERSION,
  TEXT_CLIP_DURATION,
  type Clip,
  type ClipEffect,
  type ClipMask,
  type Compound,
  type CurvePoint,
  type Ducking,
  type EffectKind,
  type FitMode,
  type GradeCurves,
  type HslSecondary,
  type KeyedProp,
  type Keyframe,
  type MaskKeyedProp,
  type KeyframeMap,
  type Marker,
  type MaskKind,
  type MaskPoint,
  type MaskShape,
  type MatteBg,
  type MediaAsset,
  type MosaicStroke,
  type MulticamCut,
  type MulticamGroup,
  type Project,
  type ShapeKind,
  type ShapePoint,
  type ShapeStyle,
  type TextAnimation,
  type TextStyle,
  type Track,
  type TrackBox,
  type TrackKind,
  type Transition,
  type TransitionKind,
  type WmMode,
} from "./types";

export const HISTORY_LIMIT = 80;
/** 转场最长不超过这个数 */
export const MAX_TRANSITION = 3;
/** 图片片段最长给到 1 小时，够用又不是无穷大 */
const MAX_IMAGE_CLIP = 3600;
/** 任何片段都不能短于这个长度 */
const MIN_CLIP = 0.1;
/** 定格一次给多长 */
export const FREEZE_DURATION = 3;
const MASK_KINDS: MaskKind[] = ["none", "rect", "circle", "linear"];
const MASK_SHAPES: MaskShape[] = ["rect", "ellipse", "linear", "path", "brush"];
const MATTE_BGS: MatteBg[] = ["none", "color", "blur"];
const WM_MODES: WmMode[] = ["blur", "mosaic", "inpaint"];
/** 主体框默认占画面中间 35%，先在预览里把马赛克/跟踪对准，再点分析 */
export const DEFAULT_TRACK_BOX: TrackBox = { x: 0.5, y: 0.5, w: 0.35, h: 0.35 };
/** 水印默认摆在右下角：大多数平台水印都在那儿，画框时起点有个大致位置 */
export const DEFAULT_WM_BOX: TrackBox = { x: 0.84, y: 0.92, w: 0.24, h: 0.09 };
/** 一条片段最多叠几块蒙版 */
export const MAX_MASKS = 6;
/** 调整层默认时长 */
export const ADJUSTMENT_DURATION = 5;
/** 一条标注最多存几个点（手绘），超过就按距离抽稀，别把工程文件撑大 */
export const MAX_SHAPE_POINTS = 240;
const SHAPE_KINDS: ShapeKind[] = ["rect", "ellipse", "line", "arrow", "freehand"];

/** 新标注的默认样子：红笔描边、不填色，放在画面中间偏上 */
export const DEFAULT_SHAPE: ShapeStyle = {
  kind: "rect",
  w: 0.4,
  h: 0.22,
  fill: "",
  stroke: "#ff3b30",
  strokeWidth: 8,
  radius: 0.08,
  dash: 0,
  head: 36,
  curve: 0,
  close: false,
  points: [
    { x: 0.08, y: 0.5 },
    { x: 0.92, y: 0.5 },
  ],
};

/** 各形状的默认盒子：线/箭头偏扁，手绘从一条横线开始，拖一下就能改 */
export function defaultShape(kind: ShapeKind): ShapeStyle {
  return {
    ...DEFAULT_SHAPE,
    kind,
    w: kind === "line" || kind === "arrow" ? 0.42 : 0.4,
    h: kind === "line" || kind === "arrow" ? 0.06 : 0.22,
    points: DEFAULT_SHAPE.points.map((p) => ({ ...p })),
  };
}

/** 空曲线 / 默认 HSL：归一化、新建片段、UI 复位都用同一份 */
export const emptyCurves = (): GradeCurves => ({ r: [], g: [], b: [], l: [] });
export const defaultHsl = (): HslSecondary => ({ on: false, hue: 30, range: 40, saturation: 0, luminance: 0 });

let seq = 0;
export const uid = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

export function createProject(name = "未命名剪辑"): Project {
  return {
    version: PROJECT_VERSION,
    name,
    width: 1920,
    height: 1080,
    fps: 30,
    background: "#000000",
    backgroundFill: "color",
    backgroundBlur: 24,
    tracks: [
      { id: uid("trk"), kind: "video", name: "视频 1", muted: false, hidden: false, locked: false, volume: 1, pan: 0, solo: false, audioFx: defaultAudioFx(), clips: [] },
      { id: uid("trk"), kind: "audio", name: "音频 1", muted: false, hidden: false, locked: false, volume: 1, pan: 0, solo: false, audioFx: defaultAudioFx(), clips: [] },
      { id: uid("trk"), kind: "text", name: "文字 1", muted: false, hidden: false, locked: false, volume: 1, pan: 0, solo: false, audioFx: defaultAudioFx(), clips: [] },
    ],
    markers: [],
    ducking: { enabled: false, amount: 0.35, ramp: 0.35 },
    autoCrossfade: true,
    compounds: [],
    multicamGroups: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export const project = reactive<Project>(createProject());

export const ui = reactive({
  /** 主选中：属性面板按它显示 */
  selectedClipId: "",
  /** 所有选中：多选、编组拖动、批量操作用 */
  selectedClipIds: [] as string[],
  /** 时间线上正在重命名/选中的标记 */
  selectedMarkerId: "",
  selectedAssetId: "",
  /** 播放头（秒） */
  playhead: 0,
  playing: false,
  /** 每秒多少像素 */
  zoom: 60,
  snap: true,
  /** 时间线横向滚动（像素） */
  scrollLeft: 0,
  loop: false,
  previewVolume: 1,
  /** 预览静音：只压预览，不影响导出音量 */
  previewMuted: false,
  /** 预览画布铺黑还是透明棋盘；导出永远铺背景色 */
  showSafe: false,
  /** 裁剪模式：画布上直接拖边角改 cropL/T/R/B */
  cropMode: false,
  /** 入点/出点（秒）；-1 表示没设，导出用整条时间线 */
  inPoint: -1,
  outPoint: -1,
  /** 预览分辨率档：1 / 0.5 / 0.25，只影响预览画布，导出永远按工程分辨率 */
  previewQuality: 1,
  /** 拖动时吸附到的那条线（秒）；-1 = 没有吸附。只在拖的过程中有值 */
  snapLine: -1,
  snapKind: "",
  /** 正在画布上编辑的那块蒙版 id；空串 = 没在编辑 */
  maskEdit: "",
  /** 蒙版编辑画笔模式：按住拖就是涂抹 */
  maskBrush: false,
  /** 手绘马赛克：预览画布上按住涂抹，糊哪算哪 */
  mosaicPaint: false,
  /** 手绘马赛克笔刷半径，占画布短边的比例 */
  mosaicBrush: 0.06,
  /** 智能消除：预览画布上按住涂要擦掉的东西 */
  erasePaint: false,
  /** 消除笔刷半径，占画布短边的比例 */
  eraseBrush: 0.08,
  /** 去水印：预览画布上按住拉一个框，框住要处理的水印 */
  wmEdit: false,
  /** 标注工具：非空时在预览画布上拖出框/箭头/线/手绘；空串 = 普通选择 */
  shapeTool: "" as "" | ShapeKind,
});

/* ------------------------------------------------------------------ 读 */

export const duration = computed(() => {
  let end = 0;
  for (const t of project.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
});

/** 任意一份工程（快照）有多长；后台导出的任务快照不走响应式 */
export function durationOf(proj: Project): number {
  let end = 0;
  for (const t of proj.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

/**
 * 导出范围：没设入点/出点时就是整条；只设了一头时另一头取边界。
 * 范围短于一帧就当作没设，免得导出 0 帧。
 */
export const exportRange = computed(() => {
  const total = duration.value;
  const start = clamp(ui.inPoint >= 0 ? ui.inPoint : 0, 0, total);
  const end = clamp(ui.outPoint >= 0 ? ui.outPoint : total, 0, total);
  const active = ui.inPoint >= 0 || ui.outPoint >= 0;
  if (end - start < 1 / Math.max(1, project.fps)) return { start: 0, end: total, active: false };
  return { start, end, active };
});

export const videoTracks = computed(() => project.tracks.filter((t) => t.kind === "video"));
export const audioTracks = computed(() => project.tracks.filter((t) => t.kind === "audio"));
export const textTracks = computed(() => project.tracks.filter((t) => t.kind === "text"));

/** 时间线从上往下的顺序 = 图层从上往下；project.tracks 底层在前，显示时反过来 */
export const displayTracks = computed(() => [...project.tracks].reverse());

export function trackById(id: string): Track | undefined {
  return project.tracks.find((t) => t.id === id);
}

export function findClip(id: string): { clip: Clip; track: Track; index: number } | null {
  for (const track of project.tracks) {
    const index = track.clips.findIndex((c) => c.id === id);
    if (index >= 0) return { clip: track.clips[index], track, index };
  }
  return null;
}

export const selectedClip = computed<Clip | null>(() => {
  const found = ui.selectedClipId ? findClip(ui.selectedClipId) : null;
  return found?.clip ?? null;
});

export const selectedTrack = computed<Track | null>(() => {
  const found = ui.selectedClipId ? findClip(ui.selectedClipId) : null;
  return found?.track ?? null;
});

/** 所有选中片段（按 id 顺序，已经找不到的自动跳过） */
export const selectedClips = computed<Clip[]>(() => {
  const out: Clip[] = [];
  for (const id of ui.selectedClipIds) {
    const found = findClip(id);
    if (found) out.push(found.clip);
  }
  return out;
});

export const selectionCount = computed(() => selectedClips.value.length);

export const isClipSelected = (id: string) => ui.selectedClipIds.includes(id);

export function clearSelection() {
  ui.selectedClipId = "";
  ui.selectedClipIds = [];
  ui.selectedMarkerId = "";
}

/** 内部用：只选中这一段，不做编组展开（新建、分割、粘贴后调用） */
function soleSelect(id: string) {
  ui.selectedClipId = id;
  ui.selectedClipIds = id ? [id] : [];
  const found = findClip(id);
  if (found?.clip.assetId) ui.selectedAssetId = found.clip.assetId;
}

/** 把同组的片段一起并进选中集合；点组里任意一段 = 选中整组 */
export function expandGroups(ids: string[]): string[] {
  const out = new Set(ids);
  const groups = new Set<string>();
  for (const id of ids) {
    const g = findClip(id)?.clip.groupId;
    if (g) groups.add(g);
  }
  if (!groups.size) return [...out];
  for (const track of project.tracks) {
    for (const c of track.clips) if (c.groupId && groups.has(c.groupId)) out.add(c.id);
  }
  return [...out];
}

export interface SelectOptions {
  /** Ctrl / Cmd：在现有选中里增减 */
  additive?: boolean;
  /** Shift：选同一条轨道上从主选中到这里的一段 */
  range?: boolean;
}

export function selectClip(id: string, opts: SelectOptions = {}) {
  if (!id) {
    clearSelection();
    return;
  }
  let ids: string[];
  if (opts.range && ui.selectedClipId) {
    const from = findClip(ui.selectedClipId);
    const to = findClip(id);
    if (from && to && from.track.id === to.track.id) {
      const lo = Math.min(from.clip.start, to.clip.start);
      const hi = Math.max(from.clip.start + from.clip.duration, to.clip.start + to.clip.duration);
      ids = to.track.clips.filter((c) => c.start >= lo - 1e-6 && c.start + c.duration <= hi + 1e-6).map((c) => c.id);
      ids.push(from.clip.id);
    } else {
      ids = [id];
    }
  } else if (opts.additive) {
    const set = new Set(ui.selectedClipIds);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    ids = [...set];
  } else {
    ids = [id];
  }
  const all = expandGroups(ids.length ? ids : [id]);
  ui.selectedClipIds = all;
  ui.selectedClipId = all.includes(id) ? id : all[all.length - 1] ?? "";
  const primary = findClip(ui.selectedClipId);
  if (primary?.clip.assetId) ui.selectedAssetId = primary.clip.assetId;
}

export function selectAsset(id: string) {
  ui.selectedAssetId = id;
}

/** Ctrl+A：把时间线上所有片段都选进来（锁定轨也选上，但拖不动，和剪映一致） */
export function selectAllClips(): number {
  const ids: string[] = [];
  for (const track of project.tracks) for (const c of track.clips) ids.push(c.id);
  const all = expandGroups(ids);
  ui.selectedClipIds = all;
  ui.selectedClipId = all.length ? all[all.length - 1] : "";
  const primary = findClip(ui.selectedClipId);
  if (primary?.clip.assetId) ui.selectedAssetId = primary.clip.assetId;
  return all.length;
}

/** 这一条轨道上盖住 time 的片段；重叠时取起点最晚的那一段（后放的压在上面） */
export function clipAtTime(track: Track, time: number): Clip | null {
  let hit: Clip | null = null;
  for (const c of track.clips) {
    if (time >= c.start && time < c.start + c.duration && (!hit || c.start >= hit.start)) hit = c;
  }
  return hit;
}

export interface VisibleClip {
  clip: Clip;
  track: Track;
  /** 这一帧对应的素材内时间（已算 speed 与转场余量） */
  sourceTime: number;
  /** 0~1，转场与淡入淡出叠出来的可见度 */
  visibility: number;
  /** 转场里是退场段还是进场段 */
  role: "normal" | "out" | "in";
  /** 0~1 */
  transitionProgress: number;
  transitionType: Transition["type"];
  offsetX: number;
  offsetY: number;
  extraScale: number;
  /** 转场附加旋转（度） */
  extraRotate: number;
  /** 转场附加模糊，0~1，渲染时按画布高换算像素 */
  extraBlur: number;
  /** 转场附加抖动，0~1 */
  extraShake: number;
  /** 转场附加故障横条错位，0~1 */
  extraGlitch: number;
}

/** 铺开复合片段之后的条目：key 是画面源在 SourceMap 里的键 */
export interface DeepVisibleClip extends VisibleClip {
  /** 顶层就是片段 id；嵌套里是「外层片段id/内层片段id」 */
  key: string;
  /** 所在复合片段的键；顶层为空串 */
  parentKey: string;
  depth: number;
  /** 在这一段自己的时间轴里的秒数（关键帧、淡入淡出按它算） */
  local: number;
  /** 祖先复合片段的音量连乘（含祖先轨道静音、复合片段自己的包络与淡入淡出） */
  volumeScale: number;
  /** 祖先复合片段的速度连乘；0 = 定格，预览时里面的元素要停住 */
  speedScale: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 贝塞尔手柄的默认值：缓入缓出，和 CSS 的 ease 一致 */
export const DEFAULT_EASE_HANDLE: [number, number, number, number] = [0.25, 0.1, 0.25, 1];

/**
 * 三次贝塞尔缓动（CSS cubic-bezier 同款）：先在 x 上反解参数 u，再取 y。
 * 手柄 x 夹在 0~1 保证曲线是单值的；y 不夹，允许冲过头再做回弹。
 */
function bezierEase(t: number, handle: [number, number, number, number]): number {
  const [x1, y1, x2, y2] = handle;
  const ax = 3 * x1 - 3 * x2 + 1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  const ay = 3 * y1 - 3 * y2 + 1;
  const by = 3 * y2 - 6 * y1;
  const cy = 3 * y1;
  const sampleX = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sampleY = (u: number) => ((ay * u + by) * u + cy) * u;
  const slopeX = (u: number) => (3 * ax * u + 2 * bx) * u + cx;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const diff = sampleX(u) - t;
    if (Math.abs(diff) < 1e-5) return sampleY(u);
    const slope = slopeX(u);
    if (Math.abs(slope) < 1e-6) break;
    u -= diff / slope;
  }
  // 牛顿迭代跑飞了就用二分兜底，保证 0~1 内一定收敛
  let lo = 0;
  let hi = 1;
  u = t;
  for (let i = 0; i < 24; i++) {
    const x = sampleX(u);
    if (Math.abs(x - t) < 1e-5) break;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  return sampleY(u);
}

/** 缓动：关键帧与转场都用它 */
export function ease(kind: string, t: number, handle?: [number, number, number, number]): number {
  switch (kind) {
    case "easeIn":
      return t * t;
    case "easeOut":
      return 1 - (1 - t) * (1 - t);
    case "ease":
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    case "bezier":
      return bezierEase(t, handle ?? DEFAULT_EASE_HANDLE);
    default:
      return t;
  }
}

/** 取属性在这一帧的值：有关键帧就插值，没有就用静态值 */
export function sampleProp(clip: Clip, prop: KeyedProp, localTime: number): number {
  const keys = clip.keys?.[prop];
  const fallback = clip[prop] as number;
  if (!keys || keys.length === 0) return fallback;
  if (localTime <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (localTime >= last.t) return last.v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (localTime >= a.t && localTime <= b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      const p = ease(b.ease || a.ease || "linear", (localTime - a.t) / span, b.handle ?? a.handle);
      return a.v + (b.v - a.v) * p;
    }
  }
  return fallback;
}

/** 瞬时倍速：有速度曲线就按曲线取，否则用匀速 speed */
export function speedAt(clip: Clip, local: number): number {
  if (clip.freeze) return 0;
  const base = clamp(clip.speed || 1, 0.05, 8);
  if (!clip.speedKeys?.length) return base;
  const x = clip.duration > 0 ? clamp(local / clip.duration, 0, 1) : 0;
  return clamp(curveValue(clip.speedKeys, x, base), 0.05, 8);
}

/** 从片段起点到 local 已经用掉多少素材秒（速度曲线取积分） */
export function sourceOffset(clip: Clip, local: number): number {
  if (clip.freeze) return 0;
  const span = clip.duration > 0 ? clamp(local / clip.duration, 0, 1) : 0;
  if (!clip.speedKeys?.length) return Math.max(0, local) * (clip.speed || 1);
  return Math.max(0, clip.duration) * curveIntegral(clip.speedKeys, span, clip.speed || 1);
}

/** 整段占用的素材秒数 = 素材出点 - 入点 */
export function clipSpan(clip: Clip): number {
  if (clip.freeze) return 0;
  return sourceOffset(clip, clip.duration);
}

/** 平均倍速：导出时 atempo 只能给一个数，用这个折算 */
export function averageSpeed(clip: Clip): number {
  if (clip.freeze || clip.duration <= 0) return clip.speed || 1;
  if (!clip.speedKeys?.length) return clip.speed || 1;
  return clamp(clipSpan(clip) / clip.duration, 0.05, 8);
}

/** 片段在第 local 秒该取素材的哪一秒：定格停在入点，倒放从出点往回走 */
export function sourceTimeAt(clip: Clip, local: number): number {
  if (clip.freeze) return clip.sourceIn;
  const span = clipSpan(clip);
  const off = sourceOffset(clip, clamp(local, 0, clip.duration));
  return clip.reverse ? clip.sourceIn + span - off : clip.sourceIn + off;
}

/** 音量包络倍率（0~2）；没打点就是 1 */
export function gainAt(clip: Clip, local: number): number {
  if (!clip.gainKeys?.length) return 1;
  const x = clip.duration > 0 ? clamp(local / clip.duration, 0, 1) : 0;
  return clamp(curveValue(clip.gainKeys, x, 1), 0, 2);
}

/** 淡入淡出系数（0~1） */
export function fadeInOut(clip: Clip, local: number): number {
  let v = 1;
  if (clip.fadeIn > 0 && local < clip.fadeIn) v *= local / clip.fadeIn;
  const toEnd = clip.duration - local;
  if (clip.fadeOut > 0 && toEnd < clip.fadeOut) v *= clamp(toEnd / clip.fadeOut, 0, 1);
  return clamp(v, 0, 1);
}

/* --------------------------------------------------- 时间线上的音量包络 / 淡入淡出把手 */

/**
 * 拖动淡入 / 淡出把手：只改值，撤销由调用方 captureOnce / commitCapture 收口。
 * 上限和属性面板一致，最多半个片段长，免得两端把手交叉。
 */
export function setClipFade(id: string, side: "in" | "out", value: number) {
  const clip = findClip(id)?.clip;
  if (!clip) return;
  const max = Math.max(0, clip.duration / 2);
  const v = clamp(value, 0, max);
  if (side === "in") clip.fadeIn = v;
  else clip.fadeOut = v;
}

/**
 * 拖动包络点：x 被左右邻点夹住，拖动过程中不重排，点不会从手指底下跳走。
 * 同样由调用方负责撤销收口。
 */
export function setClipGainPoint(id: string, index: number, x: number, v: number) {
  const clip = findClip(id)?.clip;
  const p = clip?.gainKeys?.[index];
  if (!clip || !p) return;
  const prev = clip.gainKeys[index - 1];
  const next = clip.gainKeys[index + 1];
  p.x = clamp(x, prev ? prev.x + 0.002 : 0, next ? next.x - 0.002 : 1);
  p.v = clamp(v, 0, 2);
}

/** 在片段上新增一个包络点（Shift + 双击）；返回新点的下标 */
export function addClipGainPoint(id: string, x: number, v: number): number {
  const clip = findClip(id)?.clip;
  if (!clip) return -1;
  const at = clamp(x, 0, 1);
  const value = clamp(v, 0, 2);
  return mutate(() => {
    clip.gainKeys = normalizeCurve([...clip.gainKeys, { x: at, v: value }], 0, 2);
    return clip.gainKeys.findIndex((p) => Math.abs(p.x - at) < 0.003);
  });
}

/** 删除一个包络点；全部删完就回到匀速 */
export function removeClipGainPoint(id: string, index: number): boolean {
  const clip = findClip(id)?.clip;
  if (!clip?.gainKeys?.[index]) return false;
  return mutate(() => {
    clip.gainKeys = clip.gainKeys.filter((_, i) => i !== index);
    return true;
  });
}

/** 一条轨道这一刻的条目（含转场陪跑的上一段），然后把复合片段内部也铺进来 */
function collectTrack(
  track: Track,
  time: number,
  prefix: string,
  parentKey: string,
  depth: number,
  volumeScale: number,
  speedScale: number,
  out: DeepVisibleClip[],
  proj: Project
) {
  const clip = clipAtTime(track, time);
  if (!clip) return;
  const idx = track.clips.findIndex((c) => c.id === clip.id);
  // 多机位：这一刻不是当前机位就整段不出现，画面和声音都跟着切
  if (!multicamActive(clip, time, proj)) return;
  const local = time - clip.start;
  const key = `${prefix}${clip.id}`;
  const tr = clip.transition;
  const inTransition = !!tr && tr.type !== "none" && tr.duration > 0 && local < tr.duration;
  const base = { track, key, parentKey, depth, volumeScale, speedScale };
  // 复合片段：它自己算一层画面，内部再按自己的时间线铺开
  const expandCompound = (c: Clip, atKey: string, atLocal: number) => {
    if (!c.compoundId) return;
    const comp = compoundById(c.compoundId, proj);
    if (!comp) return;
    const innerLocal = clamp(atLocal, 0, c.duration);
    // 外层的音量、包络、淡入淡出、速度都往下传：这些属性挂在复合片段上，但声音来自里面
    const nestedScale =
      volumeScale *
      (track.muted ? 0 : 1) *
      (track.volume ?? 1) *
      (c.volume ?? 1) *
      (c.freeze || c.reverse ? 0 : 1) *
      fadeInOut(c, innerLocal) *
      gainAt(c, innerLocal);
    const nestedSpeed = speedScale * speedAt(c, innerLocal);
    // 复合片段当普通素材用：sourceIn 是内部时间线的入点，速度/曲线/倒放都在这里映射
    const inner = clamp(sourceTimeAt(c, innerLocal), 0, compoundDuration(comp));
    for (const innerTrack of comp.tracks) {
      collectTrack(innerTrack, inner, `${atKey}/`, atKey, depth + 1, nestedScale, nestedSpeed, out, proj);
    }
  };

  if (inTransition && tr) {
    const prev = track.clips[idx - 1];
    const p = ease("ease", clamp(local / tr.duration, 0, 1));
    if (prev && multicamActive(prev, time, proj)) {
      // 上一段已过自己的出点，用素材余量陪跑；没余量（或是定格）就停在最后一帧
      const prevLocal = prev.duration + local;
      const prevKey = `${prefix}${prev.id}`;
      out.push({
        ...base,
        clip: prev,
        key: prevKey,
        sourceTime: sourceTimeAt(prev, prevLocal),
        local: prevLocal,
        visibility: transitionOutOpacity(tr.type, p),
        role: "out",
        transitionProgress: p,
        transitionType: tr.type,
        ...transitionOffsets(tr.type, p, "out"),
      });
      expandCompound(prev, prevKey, prevLocal);
    }
    out.push({
      ...base,
      clip,
      sourceTime: sourceTimeAt(clip, local),
      local,
      visibility: transitionInOpacity(tr.type, p),
      role: "in",
      transitionProgress: p,
      transitionType: tr.type,
      ...transitionOffsets(tr.type, p, "in"),
    });
  } else {
    out.push({
      ...base,
      clip,
      sourceTime: sourceTimeAt(clip, local),
      local,
      visibility: fadeInOut(clip, local),
      role: "normal",
      transitionProgress: 0,
      transitionType: "none",
      offsetX: 0,
      offsetY: 0,
      extraScale: 1,
      extraRotate: 0,
      extraBlur: 0,
      extraShake: 0,
      extraGlitch: 0,
    });
  }

  expandCompound(clip, key, local);
}

/** 这一刻多机位组该用哪一路；组不存在或还没切过返回 -1 */
export function multicamAngleAt(groupId: string, time: number, proj: Project = project): number {
  const group = proj.multicamGroups.find((g) => g.id === groupId);
  if (!group) return -1;
  let angle = group.cuts[0]?.angle ?? -1;
  for (const cut of group.cuts) {
    if (cut.time > time + 1e-6) break;
    angle = cut.angle;
  }
  return angle;
}

/** 这一段是不是当前在播的机位；不是多机位片段就永远算在播 */
export function multicamActive(clip: Clip, time: number, proj: Project = project): boolean {
  if (!clip.multicam) return true;
  return multicamAngleAt(clip.multicam.groupId, time, proj) === clip.multicam.angle;
}

/** 多机位片段真正出画面/出声的区间（时间线绝对秒）；切点会把这些区间断开 */
export function multicamActiveRanges(clip: Clip, proj: Project = project): { start: number; end: number }[] {
  const full = [{ start: clip.start, end: clip.start + clip.duration }];
  const mc = clip.multicam;
  if (!mc) return full;
  const group = proj.multicamGroups.find((g) => g.id === mc.groupId);
  if (!group) return full;
  const clipEnd = clip.start + clip.duration;
  const bounds = new Set<number>([clip.start, clipEnd]);
  for (const cut of group.cuts) if (cut.time > clip.start + 1e-6 && cut.time < clipEnd - 1e-6) bounds.add(cut.time);
  const pts = [...bounds].sort((a, b) => a - b);
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const start = pts[i];
    const end = pts[i + 1];
    if (end - start <= 1e-6) continue;
    if (multicamAngleAt(group.id, (start + end) / 2, proj) === mc.angle) out.push({ start, end });
  }
  return out;
}

/** 铺开后的所有条目：复合片段内部也在里面，引擎与合成器都读这一份 */
export function visibleDeep(time: number, proj: Project = project): DeepVisibleClip[] {
  const out: DeepVisibleClip[] = [];
  for (const track of proj.tracks) {
    collectTrack(track, time, "", "", 0, 1, 1, out, proj);
  }
  return out;
}

/** 列出这一刻要画的顶层片段（含转场里陪跑的上一段），从底到顶 */
export function visibleClips(time: number, proj: Project = project): VisibleClip[] {
  return visibleDeep(time, proj).filter((v) => v.depth === 0 && v.track.kind !== "audio" && !v.track.hidden);
}

export function transitionOutOpacity(type: Transition["type"], p: number): number {
  if (type === "black" || type === "white") return p < 0.5 ? 1 : 0;
  if (type === "fade" || type === "blur" || type === "glitch" || type === "spin" || type === "shake") return 1 - p;
  return 1;
}

export function transitionInOpacity(type: Transition["type"], p: number): number {
  if (type === "black" || type === "white") return p < 0.5 ? 0 : 1;
  if (type === "fade" || type === "blur" || type === "glitch" || type === "spin" || type === "shake") return p;
  return 1;
}

/**
 * 转场附加的位移/缩放/旋转/模糊/抖动/故障量。
 * 模糊、旋转、故障、抖动这四种必须让两段同时可见（合成器会把进场段画在上面），
 * 所以还得配合上面的透明度交叉；纯遮罩类的擦除、百叶窗只靠裁剪就够。
 */
export function transitionOffsets(type: Transition["type"], p: number, role: "in" | "out") {
  const e = ease("ease", p);
  const sign = role === "in" ? 1 : -1;
  const base = { offsetX: 0, offsetY: 0, extraScale: 1, extraRotate: 0, extraBlur: 0, extraShake: 0, extraGlitch: 0 };
  switch (type) {
    case "slideLeft":
      return { ...base, offsetX: sign * (1 - e) };
    case "slideRight":
      return { ...base, offsetX: -sign * (1 - e) };
    case "slideUp":
      return { ...base, offsetY: sign * (1 - e) };
    case "slideDown":
      return { ...base, offsetY: -sign * (1 - e) };
    case "zoomIn":
      return role === "in" ? { ...base, extraScale: 0.6 + 0.4 * e } : { ...base, extraScale: 1 + 0.4 * e };
    case "zoomOut":
      return role === "in" ? { ...base, extraScale: 1.4 - 0.4 * e } : { ...base, extraScale: 1 - 0.4 * e };
    case "spin":
      return role === "in" ? { ...base, extraRotate: 90 * (1 - e) } : { ...base, extraRotate: -90 * e };
    case "blur":
      return role === "in" ? { ...base, extraBlur: 1 - e } : { ...base, extraBlur: e };
    case "glitch":
      return role === "in" ? { ...base, extraGlitch: 1 - e } : { ...base, extraGlitch: e };
    case "shake":
      return role === "in" ? { ...base, extraShake: 1 - e } : { ...base, extraShake: e };
    default:
      return base;
  }
}

/* ------------------------------------------------------------------ 撤销 / 重做 */

const undoStack: string[] = [];
const redoStack: string[] = [];
// 栈里是整份工程 JSON，不包响应式；按钮可用态靠两个长度镜像驱动
const undoDepth = ref(0);
const redoDepth = ref(0);
let pending: string | null = null;

const syncDepth = () => {
  undoDepth.value = undoStack.length;
  redoDepth.value = redoStack.length;
};

const snapshot = () => JSON.stringify(project);

function restore(json: string) {
  const raw = JSON.parse(json) as Project;
  project.version = raw.version;
  project.name = raw.name;
  project.width = raw.width;
  project.height = raw.height;
  project.fps = raw.fps;
  project.background = raw.background;
  project.backgroundFill = raw.backgroundFill ?? "color";
  project.backgroundBlur = Number.isFinite(raw.backgroundBlur) ? (raw.backgroundBlur as number) : 24;
  project.autoCrossfade = raw.autoCrossfade !== false;
  project.createdAt = raw.createdAt;
  project.updatedAt = raw.updatedAt;
  project.tracks.splice(0, project.tracks.length, ...normalizeTracks(raw.tracks));
  project.markers.splice(0, project.markers.length, ...normalizeMarkers(raw.markers));
  project.ducking = normalizeDucking(raw.ducking);
  // 多机位组也是工程状态的一部分：漏掉它会让撤销后残留孤儿组、重做前后不对称
  project.multicamGroups.splice(0, project.multicamGroups.length, ...normalizeMulticamGroups(raw.multicamGroups));
  project.compounds.splice(0, project.compounds.length, ...normalizeCompounds(raw.compounds));
  ui.selectedClipIds = ui.selectedClipIds.filter((id) => !!findClip(id));
  if (ui.selectedClipId && !findClip(ui.selectedClipId)) ui.selectedClipId = ui.selectedClipIds[0] ?? "";
  if (ui.selectedMarkerId && !project.markers.some((m) => m.id === ui.selectedMarkerId)) ui.selectedMarkerId = "";
}

function pushHistory(before: string) {
  undoStack.push(before);
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  redoStack.length = 0;
  syncDepth();
  project.updatedAt = Date.now();
}

/** 一次性改动：自己压栈 */
export function mutate<T>(fn: () => T): T {
  // 上一串拖动还没收口就先把它记成一步，否则这次改动会和它并进同一个撤销步
  if (pending !== null) commitCapture();
  const before = snapshot();
  const out = fn();
  if (snapshot() === before) return out;
  pushHistory(before);
  return out;
}

/** 连续改动（拖动）：开始时存一份，结束时才压一次栈 */
export function captureOnce() {
  if (pending === null) pending = snapshot();
}

export function commitCapture() {
  if (pending === null) return;
  const before = pending;
  pending = null;
  // 按了滑块又拖回原值（或只按下没动）：别压一条撤销了也看不出变化的空记录
  if (before === snapshot()) return;
  pushHistory(before);
}

export function dropCapture() {
  pending = null;
}

export const canUndo = computed(() => undoDepth.value > 0);
export const canRedo = computed(() => redoDepth.value > 0);

/** 多工程标签切换时把撤销栈也带走：否则切回来一按 Ctrl+Z 会跳回别的工程的画面 */
export interface HistoryState {
  undo: string[];
  redo: string[];
}

export function historyState(): HistoryState {
  return { undo: [...undoStack], redo: [...redoStack] };
}

export function restoreHistory(state: HistoryState) {
  undoStack.length = 0;
  redoStack.length = 0;
  pending = null;
  undoStack.push(...state.undo.slice(-HISTORY_LIMIT));
  redoStack.push(...state.redo.slice(-HISTORY_LIMIT));
  syncDepth();
}

export function undo() {
  // 拖动还没落栈：先把它补成一步，撤销一次退回到拖之前，而不是把上一步一起撤掉
  if (pending !== null) commitCapture();
  const before = undoStack.pop();
  if (!before) return;
  redoStack.push(snapshot());
  syncDepth();
  restore(before);
}

export function redo() {
  // 未落栈的改动也算一次新编辑，它让原来的重做分支失效
  if (pending !== null) commitCapture();
  const after = redoStack.pop();
  if (!after) return;
  undoStack.push(snapshot());
  syncDepth();
  restore(after);
}

/* ------------------------------------------------------------------ 片段 */

export function makeClipBase(kind: TrackKind, trackId: string): Clip {
  return {
    id: uid("clip"),
    trackId,
    kind,
    assetId: "",
    start: 0,
    duration: IMAGE_CLIP_DURATION,
    sourceIn: 0,
    speed: 1,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    opacity: 1,
    x: 0.5,
    y: 0.5,
    scale: 1,
    rotate: 0,
    flipH: false,
    flipV: false,
    fit: "contain",
    filter: "none",
    effects: [],
    brightness: 0,
    contrast: 0,
    saturation: 0,
    hue: 0,
    temperature: 0,
    tint: 0,
    sharpen: 0,
    blur: 0,
    vignette: 0,
    keys: {},
    transition: null,
    cropL: 0,
    cropT: 0,
    cropR: 0,
    cropB: 0,
    radius: 0,
    borderWidth: 0,
    borderColor: "#ffffff",
    blend: "normal",
    maskKind: "none",
    maskW: 0.7,
    maskH: 0.7,
    maskRotate: 0,
    maskFeather: 0.1,
    maskX: 0,
    maskY: 0,
    freeze: false,
    reverse: false,
    speedKeys: [],
    gainKeys: [],
    groupId: "",
    compoundId: "",
    chromaOn: false,
    chromaColor: "#00ff00",
    chromaSimilarity: 0.35,
    chromaSmoothness: 0.12,
    chromaSpill: 0.25,
    autoMatte: false,
    aiMatte: false,
    matteTolerance: 0.35,
    matteFeather: 0.25,
    matteBg: "none",
    matteColor: "#ffffff",
    matteBlur: 16,
    stabOn: false,
    stabStrength: 0.8,
    stabPath: [],
    trackBox: { ...DEFAULT_TRACK_BOX },
    trackPath: [],
    mosaicOn: false,
    mosaicStrength: 0.4,
    mosaicStrokes: [],
    beautySmooth: 0,
    beautyWhite: 0,
    beautyRosy: 0,
    slimBody: 0,
    longLegs: 0,
    eraseStrokes: [],
    wmOn: false,
    wmMode: "blur",
    wmBox: { ...DEFAULT_WM_BOX },
    wmPath: [],
    wmStrength: 0.5,
    audioDetached: false,
    denoise: 0,
    normalize: false,
    normTarget: -16,
    eq: "none",
    compOn: false,
    compThreshold: -18,
    compRatio: 3,
    compAttack: 10,
    compRelease: 200,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
    masks: [],
    maskTrack: false,
    lut: "",
    lutMix: 1,
    curves: emptyCurves(),
    hsl: defaultHsl(),
    adjustment: false,
    smooth: false,
    animIn: "none",
    animOut: "none",
    animDuration: 0.4,
    voice: "",
  };
}

function makeTrack(kind: TrackKind): Track {
  const count = project.tracks.filter((t) => t.kind === kind).length + 1;
  return {
    id: uid("trk"),
    kind,
    name: `${kind === "video" ? "视频" : kind === "audio" ? "音频" : "文字"} ${count}`,
    muted: false,
    hidden: false,
    locked: false,
    volume: 1,
    pan: 0,
    solo: false,
    audioFx: defaultAudioFx(),
    clips: [],
  };
}

/** 找一条能放这种片段且没锁的轨道；没有就新建 */
function ensureTrack(kind: TrackKind): Track {
  const existing = [...project.tracks].reverse().find((t) => t.kind === kind && !t.locked);
  if (existing) return existing;
  const t = makeTrack(kind);
  project.tracks.push(t);
  return t;
}

/** 落点：给了 at 就用 at；主视频轨接在最后一段后面，其余轨道从播放头开始 */
function defaultStart(track: Track, at?: number): number {
  if (at !== undefined && at !== null && Number.isFinite(at)) return Math.max(0, at);
  const isMain = track.kind === "video" && project.tracks.find((t) => t.kind === "video") === track;
  if (isMain && track.clips.length) {
    const last = track.clips[track.clips.length - 1];
    return last.start + last.duration;
  }
  return Math.max(0, ui.playhead);
}

function insertSorted(track: Track, clip: Clip) {
  track.clips.push(clip);
  track.clips.sort((a, b) => a.start - b.start);
}

export interface AddClipOptions {
  trackId?: string;
  at?: number;
  duration?: number;
  /** 只取音频（把视频的声音铺到音频轨） */
  audioOnly?: boolean;
}

export function addAssetClip(asset: MediaAsset, opts: AddClipOptions = {}): Clip {
  return mutate(() => {
    const target = opts.trackId ? trackById(opts.trackId) : undefined;
    const kind: TrackKind = opts.audioOnly ? "audio" : target?.kind === "audio" ? "audio" : asset.kind === "audio" ? "audio" : "video";
    const track = target && !target.locked && target.kind === kind ? target : ensureTrack(kind);
    const clip = makeClipBase(kind, track.id);
    clip.assetId = asset.id;
    clip.start = defaultStart(track, opts.at);
    const natural = asset.kind === "image" ? IMAGE_CLIP_DURATION : Math.max(0.1, asset.duration || IMAGE_CLIP_DURATION);
    clip.duration = opts.duration ? Math.max(0.1, opts.duration) : natural;
    if (kind === "audio") clip.volume = 1;
    insertSorted(track, clip);
    soleSelect(clip.id);
    ui.selectedAssetId = asset.id;
    noteAssetUsed(asset.id);
    return clip;
  });
}

export interface SourcePlaceOptions {
  /** 时间线落点（秒） */
  at: number;
  /** 素材入点 / 出点（秒，素材自身的时间） */
  in: number;
  out: number;
  /** insert：只在播放头处的空位放；overwrite：覆盖目标轨道这一区间的内容 */
  mode: "insert" | "overwrite";
  /** 指定落到哪条轨；不指定就按素材类型挑 */
  trackId?: string;
}

export interface SourcePlaceResult {
  clip: Clip;
  trackId: string;
  trackName: string;
  /** true = 目标位置没空位（或没有同类轨），这次新起了一条 */
  createdTrack: boolean;
}

/**
 * 源监视器落片：把素材的入出点区间铺到时间线播放头。
 *
 * insert 只往空位放：这条轨在那个位置有内容就换下一条同类轨，都占着就新起一条空轨；
 * overwrite 先按区间把目标轨上的旧内容裁开（整段覆盖的删掉、压住一边的裁掉那一边、
 * 前后都露着的先切开再裁），再把新区间盖上去。
 * 整个动作包在一次 mutate 里——插完按一次 Ctrl+Z 就退回原样。
 */
export function placeSourceClip(asset: MediaAsset, opts: SourcePlaceOptions): SourcePlaceResult | null {
  const kind: TrackKind = asset.kind === "audio" ? "audio" : "video";
  const fps = Math.max(1, project.fps || 30);
  const at = Math.max(0, Number(opts.at) || 0);
  const natural = asset.kind === "image" ? IMAGE_CLIP_DURATION : Math.max(0, asset.duration || 0);
  const maxSource = natural > 0 ? natural : IMAGE_CLIP_DURATION;
  const inPoint = clamp(Number(opts.in) || 0, 0, Math.max(0, maxSource - 1 / fps));
  const requestedOut = Number(opts.out);
  const outPoint = clamp(
    Number.isFinite(requestedOut) && requestedOut > inPoint ? requestedOut : maxSource,
    inPoint + 1 / fps,
    maxSource
  );
  const span = Math.max(1 / fps, outPoint - inPoint);

  /** 这条轨在 [at, at + span) 上是不是空着 */
  const freeAt = (track: Track) =>
    !track.clips.some((c) => c.start < at + span - 1e-4 && c.start + c.duration > at + 1e-4);

  return mutate(() => {
    const usable = project.tracks.filter((t) => t.kind === kind && !t.locked);
    const wanted = opts.trackId ? trackById(opts.trackId) : undefined;
    const preferred = wanted && wanted.kind === kind && !wanted.locked ? wanted : [...usable].reverse()[0];

    let track: Track | undefined;
    let createdTrack = false;
    if (opts.mode === "overwrite") track = preferred;
    else track = preferred && freeAt(preferred) ? preferred : [...usable].reverse().find(freeAt);

    if (!track) {
      track = makeTrack(kind);
      // 和 addTrack 一样，同类轨道挨着放
      const lastIdx = project.tracks.map((t) => t.kind).lastIndexOf(kind);
      project.tracks.splice(lastIdx + 1, 0, track);
      createdTrack = true;
    } else if (opts.mode === "overwrite") {
      // 先把区间里的旧内容清干净；trimClip / splitClipCore 自己不压栈，仍在这次 mutate 里
      const endTime = at + span;
      for (const c of [...track.clips]) {
        const cEnd = c.start + c.duration;
        if (cEnd <= at + 1e-4 || c.start >= endTime - 1e-4) continue;
        if (c.start >= at - 1e-4 && cEnd <= endTime + 1e-4) {
          const index = track.clips.indexOf(c);
          if (index >= 0) track.clips.splice(index, 1);
          continue;
        }
        if (c.start < at && cEnd > endTime) {
          // 旧片段完全盖住新区间：在出点切一刀，再把左半段裁到入点
          splitClipCore({ clip: c, track, index: track.clips.indexOf(c) }, endTime);
          trimClip(c.id, "end", at);
        } else if (c.start < at) {
          trimClip(c.id, "end", at);
        } else {
          trimClip(c.id, "start", endTime);
        }
      }
    }

    const clip = makeClipBase(kind, track.id);
    clip.assetId = asset.id;
    clip.start = at;
    clip.duration = span;
    clip.sourceIn = asset.kind === "image" ? 0 : inPoint;
    if (kind === "audio") clip.volume = 1;
    insertSorted(track, clip);
    soleSelect(clip.id);
    ui.selectedAssetId = asset.id;
    noteAssetUsed(asset.id);
    project.updatedAt = Date.now();
    return { clip, trackId: track.id, trackName: track.name, createdTrack };
  });
}

/**
 * 水印：另起一条视频轨铺满指定范围，不动主轨上的素材。
 * 和主轨叠在同一行会被「一个时间点只取一段」的规则挡住，所以必须单独一条轨。
 */
export function addOverlayClip(asset: MediaAsset, opts: { at?: number; duration?: number; patch?: Partial<Clip> } = {}): Clip {
  return mutate(() => {
    const track = makeTrack("video");
    const lastIdx = project.tracks.map((t) => t.kind).lastIndexOf("video");
    project.tracks.splice(lastIdx + 1, 0, track);
    const clip = makeClipBase("video", track.id);
    clip.assetId = asset.id;
    clip.start = Math.max(0, opts.at ?? 0);
    clip.duration = Math.max(0.1, opts.duration ?? asset.duration ?? IMAGE_CLIP_DURATION);
    if (opts.patch) Object.assign(clip, opts.patch);
    insertSorted(track, clip);
    soleSelect(clip.id);
    ui.selectedAssetId = asset.id;
    noteAssetUsed(asset.id);
    return clip;
  });
}

/**
 * 分离音频：在原位置生成一条音频片段（引用同一素材），原视频片段不再出声。
 * 起止、素材入点、倍速、淡入淡出、音量与包络都照抄，刚分离时两边听起来一模一样，之后再各自调。
 * 定格是静帧、倒放不混声、复合片段自己没有音轨，这几种都不给分离。
 */
export function detachAudio(clipId: string): Clip | null {
  const found = findClip(clipId);
  if (!found) return null;
  const source = found.clip;
  if (source.kind !== "video" || !source.assetId || source.compoundId || source.freeze || source.reverse) return null;
  if (source.audioDetached) return null;
  return mutate(() => {
    // 优先放到同一时间段空着的音频轨；都占着就新起一条，别让两段音频叠在一行里
    const busy = (t: Track) => t.clips.some((c) => c.start < source.start + source.duration && c.start + c.duration > source.start);
    let track = [...project.tracks].reverse().find((t) => t.kind === "audio" && !t.locked && !busy(t));
    if (!track) {
      track = makeTrack("audio");
      // 挨着已有的音频轨放；一条都没有就放到视频轨下面，别插到工程最顶上
      const kinds = project.tracks.map((t) => t.kind);
      const lastAudio = kinds.lastIndexOf("audio");
      const at = lastAudio >= 0 ? lastAudio + 1 : kinds.lastIndexOf("video") + 1;
      project.tracks.splice(at, 0, track);
    }
    const audio = makeClipBase("audio", track.id);
    audio.assetId = source.assetId;
    audio.start = source.start;
    audio.duration = source.duration;
    audio.sourceIn = source.sourceIn;
    audio.speed = source.speed;
    audio.speedKeys = source.speedKeys.map((p) => ({ ...p }));
    audio.volume = source.volume;
    audio.fadeIn = source.fadeIn;
    audio.fadeOut = source.fadeOut;
    audio.gainKeys = source.gainKeys.map((p) => ({ ...p }));
    audio.denoise = source.denoise;
    audio.normalize = source.normalize;
    audio.normTarget = source.normTarget;
    audio.eq = source.eq;
    audio.compOn = source.compOn;
    audio.compThreshold = source.compThreshold;
    audio.compRatio = source.compRatio;
    audio.compAttack = source.compAttack;
    audio.compRelease = source.compRelease;
    audio.eqLow = source.eqLow;
    audio.eqMid = source.eqMid;
    audio.eqHigh = source.eqHigh;
    audio.voice = source.voice;
    track.volume = found.track.volume;
    track.pan = found.track.pan;
    track.muted = found.track.muted;
    track.solo = found.track.solo;
    track.audioFx = { ...found.track.audioFx };
    insertSorted(track, audio);
    source.audioDetached = true;
    soleSelect(audio.id);
    return audio;
  });
}

/**
 * 替换素材：只换 assetId，时间位置、裁剪、滤镜、动画、关键帧这些全都留着。
 * 新素材比原来短时，把这一段和素材入点收进来，避免画面停在最后一帧。
 */
export function replaceClipAsset(clipId: string, asset: MediaAsset): boolean {
  const found = findClip(clipId);
  if (!found) return false;
  // 音频片段只能换音频，画面片段只能换视频/图片，免得轨道上出现对不上的东西
  const audioTrack = found.track.kind === "audio";
  if (audioTrack !== (asset.kind === "audio")) return false;
  mutate(() => {
    const { clip } = found;
    clip.assetId = asset.id;
    clip.compoundId = "";
    const speed = Math.max(0.1, averageSpeed(clip));
    const natural = asset.kind === "image" ? Infinity : Math.max(0.1, asset.duration || 0);
    if (clip.sourceIn >= natural) clip.sourceIn = 0;
    const maxDuration = (natural - clip.sourceIn) / speed;
    clip.duration = Math.max(0.1, Math.min(clip.duration, maxDuration));
  });
  return true;
}

export function addTextClip(style: TextStyle, opts: { trackId?: string; at?: number; duration?: number; sticker?: boolean } = {}): Clip {
  return mutate(() => {
    const track = opts.trackId ? trackById(opts.trackId) ?? ensureTrack("text") : ensureTrack("text");
    const clip = makeClipBase("text", track.id);
    clip.start = defaultStart(track, opts.at);
    clip.duration = Math.max(0.1, opts.duration ?? TEXT_CLIP_DURATION);
    clip.text = { ...style };
    clip.textAnim = { ...DEFAULT_TEXT_ANIM };
    clip.sticker = !!opts.sticker;
    insertSorted(track, clip);
    soleSelect(clip.id);
    return clip;
  });
}

export function addStickerClip(emoji: string, opts: { at?: number; duration?: number } = {}): Clip {
  return addTextClip(
    { ...DEFAULT_TEXT, text: emoji, fontSize: 200, bold: false, strokeWidth: 0, shadow: false, color: "#ffffff" },
    { ...opts, sticker: true }
  );
}

/**
 * 加一个标注（箭头/框/线/手绘）。它落在文字轨上，时间线与文字一样能拖、能裁剪，
 * 变换、关键帧、转场也走同一套；只是渲染时画的是矢量路径。
 */
export function addShapeClip(
  kind: ShapeKind,
  opts: { at?: number; duration?: number; x?: number; y?: number; shape?: Partial<ShapeStyle> } = {}
): Clip {
  return mutate(() => {
    const track = ensureTrack("text");
    const clip = makeClipBase("text", track.id);
    clip.start = defaultStart(track, opts.at);
    clip.duration = Math.max(0.1, opts.duration ?? TEXT_CLIP_DURATION);
    clip.x = clamp(opts.x ?? 0.5, -0.5, 1.5);
    clip.y = clamp(opts.y ?? 0.5, -0.5, 1.5);
    const base = defaultShape(kind);
    clip.shape = {
      ...base,
      ...opts.shape,
      kind,
      points: opts.shape?.points?.length ? opts.shape.points.map((p) => ({ ...p })) : base.points,
    };
    clip.textAnim = { ...DEFAULT_TEXT_ANIM };
    insertSorted(track, clip);
    soleSelect(clip.id);
    return clip;
  });
}

export function patchShape(id: string, patch: Partial<ShapeStyle>) {
  const found = findClip(id);
  if (!found || !found.clip.shape) return;
  Object.assign(found.clip.shape, patch);
  project.updatedAt = Date.now();
}

/** 一次加一批文字（字幕导入 / 按行生成）：只算一步撤销 */
export function addTextBatch(items: { text: string; start: number; duration: number; style?: TextStyle }[]): number {
  if (!items.length) return 0;
  return mutate(() => {
    const track = ensureTrack("text");
    let added = 0;
    for (const item of items) {
      const text = String(item.text ?? "").trim();
      if (!text) continue;
      const clip = makeClipBase("text", track.id);
      clip.start = Math.max(0, item.start);
      clip.duration = Math.max(0.3, item.duration);
      clip.text = { ...(item.style ?? DEFAULT_TEXT), text };
      clip.textAnim = { ...DEFAULT_TEXT_ANIM };
      track.clips.push(clip);
      added++;
    }
    track.clips.sort((a, b) => a.start - b.start);
    return added;
  });
}

export function patchClip(id: string, patch: Partial<Clip>) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  const next = { ...patch };
  if (next.start !== undefined) next.start = Number.isFinite(next.start) ? Math.max(0, next.start) : found.clip.start;
  if (next.duration !== undefined) next.duration = Number.isFinite(next.duration) ? Math.max(MIN_CLIP, next.duration) : found.clip.duration;
  if (next.sourceIn !== undefined) next.sourceIn = Number.isFinite(next.sourceIn) ? Math.max(0, next.sourceIn) : found.clip.sourceIn;
  if (next.speed !== undefined) next.speed = Number.isFinite(next.speed) ? clamp(next.speed, 0.05, 8) : found.clip.speed;
  Object.assign(found.clip, next);
  project.updatedAt = Date.now();
}

export function patchText(id: string, patch: Partial<TextStyle>) {
  const found = findClip(id);
  if (!found || !found.clip.text) return;
  Object.assign(found.clip.text, patch);
  project.updatedAt = Date.now();
}

export function setTextAnim(id: string, patch: Partial<TextAnimation>) {
  const found = findClip(id);
  if (!found) return;
  const base = found.clip.textAnim ?? { ...DEFAULT_TEXT_ANIM };
  found.clip.textAnim = { ...base, ...patch };
  project.updatedAt = Date.now();
}

export function setClipFilter(id: string, filter: string) {
  mutate(() => patchClip(id, { filter }));
}

export function setAdjust(id: string, adjust: Partial<Pick<Clip, "brightness" | "contrast" | "saturation" | "hue" | "blur" | "vignette">>) {
  mutate(() => patchClip(id, adjust));
}

/** 一个片段最多叠几条动态特效（面板的提示文案也读这个数） */
export const MAX_EFFECTS = 6;

/** 加一条特效（已经有同类型就只把强度改过去）；amount 给 0 表示去掉 */
export function setClipEffect(id: string, type: EffectKind, amount: number) {
  const found = findClip(id);
  if (!found || found.clip.kind !== "video") return;
  mutate(() => {
    const list = found.clip.effects;
    const hit = list.find((e) => e.type === type);
    if (!(amount > 0)) {
      found.clip.effects = list.filter((e) => e.type !== type);
      return;
    }
    const value = clamp(amount, 0.05, 1);
    if (hit) hit.amount = value;
    else if (list.length < MAX_EFFECTS) list.push({ type, amount: value });
  });
}

/** 拖强度滑条时用：不入撤销栈，调用方在开始拖时 captureOnce、松手时 commitCapture */
export function setClipEffectAmount(id: string, type: EffectKind, amount: number) {
  const found = findClip(id);
  if (!found || found.clip.kind !== "video") return;
  const hit = found.clip.effects.find((e) => e.type === type);
  if (!hit) return;
  hit.amount = clamp(amount, 0.05, 1);
  project.updatedAt = Date.now();
}

export function removeClipEffect(id: string, type: EffectKind) {
  const found = findClip(id);
  if (!found) return;
  mutate(() => {
    found.clip.effects = found.clip.effects.filter((e) => e.type !== type);
  });
}

export function clearClipEffects(id: string) {
  const found = findClip(id);
  if (!found || !found.clip.effects.length) return;
  mutate(() => {
    found.clip.effects = [];
  });
}

/* ------------------------------------------------------------------ 多蒙版 */

function maskOf(clip: Clip | null | undefined, maskId: string): ClipMask | undefined {
  return clip?.masks.find((m) => m.id === maskId);
}

/** 加一块蒙版；返回新蒙版 id（到上限或片段不对返回空串） */
export function addMask(clipId: string, shape: MaskShape = "rect"): string {
  const found = findClip(clipId);
  if (!found || found.clip.kind !== "video" || found.clip.adjustment) return "";
  if (found.clip.masks.length >= MAX_MASKS) return "";
  let id = "";
  mutate(() => {
    const mask: ClipMask = {
      id: uid("msk"),
      shape,
      x: 0.5,
      y: 0.5,
      w: shape === "linear" ? 0.9 : 0.5,
      h: shape === "linear" ? 0.2 : 0.5,
      rotate: 0,
      feather: 0.08,
      expand: 0,
      inverted: false,
      op: "add",
      points: [],
      brush: 0.06,
      keys: {},
    };
    found.clip.masks.push(mask);
    id = mask.id;
  });
  return id;
}

/** 拖蒙版时用：不入撤销栈 */
export function patchMask(clipId: string, maskId: string, patch: Partial<ClipMask>) {
  const mask = maskOf(findClip(clipId)?.clip, maskId);
  if (!mask) return;
  Object.assign(mask, patch);
  mask.feather = clamp(mask.feather, 0, 1);
  mask.expand = clamp(Number.isFinite(mask.expand) ? (mask.expand as number) : 0, -0.5, 0.5);
  mask.w = clamp(mask.w, 0.01, 2);
  mask.h = clamp(mask.h, 0.01, 2);
  mask.rotate = clamp(mask.rotate, -180, 180);
  project.updatedAt = Date.now();
}

/** 一次性改蒙版（入撤销栈） */
export function setMask(clipId: string, maskId: string, patch: Partial<ClipMask>) {
  mutate(() => patchMask(clipId, maskId, patch));
}

export function removeMask(clipId: string, maskId: string) {
  const found = findClip(clipId);
  if (!found) return;
  mutate(() => {
    found.clip.masks = found.clip.masks.filter((m) => m.id !== maskId);
    if (ui.maskEdit === maskId) ui.maskEdit = "";
  });
}

export function clearMasks(clipId: string) {
  const found = findClip(clipId);
  if (!found || !found.clip.masks.length) return;
  mutate(() => {
    found.clip.masks = [];
    ui.maskEdit = "";
  });
}

/** 路径蒙版加点（画笔/自由绘制用）：拖动期间连续调用，不入栈 */
export function appendMaskPoint(clipId: string, maskId: string, p: MaskPoint) {
  const mask = maskOf(findClip(clipId)?.clip, maskId);
  if (!mask || (mask.shape !== "path" && mask.shape !== "brush")) return;
  if (mask.points.length >= 128) return;
  const last = mask.points[mask.points.length - 1];
  // 离上一个点太近就别记，拖慢一点会攒出几百个重复点
  if (last && Math.hypot(last.x - p.x, last.y - p.y) < 0.004) return;
  mask.points.push({ x: clamp(p.x, -0.2, 1.2), y: clamp(p.y, -0.2, 1.2) });
  project.updatedAt = Date.now();
}

export function closeMaskPath(clipId: string, maskId: string) {
  const mask = maskOf(findClip(clipId)?.clip, maskId);
  if (!mask || mask.points.length < 3) return;
  mutate(() => {
    mask.points.pop();
  });
}

/** 蒙版整体平移（方向键微调用） */
export function nudgeMask(clipId: string, maskId: string, dx: number, dy: number) {
  const mask = maskOf(findClip(clipId)?.clip, maskId);
  if (!mask) return;
  mutate(() => {
    mask.x = clamp(mask.x + dx, -0.5, 1.5);
    mask.y = clamp(mask.y + dy, -0.5, 1.5);
  });
}

/* ------------------------------------------------------------------ 手绘马赛克 */

/** 开始一笔手绘马赛克；返回笔画 id（不能画的片段返回空串） */
export function addMosaicStroke(clipId: string, brush = 0.06): string {
  const found = findClip(clipId);
  if (!found || found.clip.kind !== "video" || found.clip.adjustment || found.clip.compoundId) return "";
  if (found.clip.mosaicStrokes.length >= 40) return "";
  let id = "";
  mutate(() => {
    const stroke: MosaicStroke = { id: uid("mzk"), brush: clamp(brush, 0.01, 0.3), points: [] };
    found.clip.mosaicStrokes.push(stroke);
    id = stroke.id;
  });
  return id;
}

/** 画笔拖动加点：连续调用不入栈，调用方按下时 captureOnce、松手时 commitCapture */
export function appendMosaicPoint(clipId: string, strokeId: string, p: MaskPoint) {
  const stroke = findClip(clipId)?.clip.mosaicStrokes.find((s) => s.id === strokeId);
  if (!stroke) return;
  if (stroke.points.length >= 256) return;
  const last = stroke.points[stroke.points.length - 1];
  if (last && Math.hypot(last.x - p.x, last.y - p.y) < 0.003) return;
  stroke.points.push({ x: clamp(p.x, -0.1, 1.1), y: clamp(p.y, -0.1, 1.1) });
  project.updatedAt = Date.now();
}

export function removeMosaicStroke(clipId: string, strokeId: string) {
  const found = findClip(clipId);
  if (!found) return;
  mutate(() => {
    found.clip.mosaicStrokes = found.clip.mosaicStrokes.filter((s) => s.id !== strokeId);
  });
}

export function clearMosaicStrokes(clipId: string) {
  const found = findClip(clipId);
  if (!found || !found.clip.mosaicStrokes.length) return;
  mutate(() => {
    found.clip.mosaicStrokes = [];
  });
}

/* ------------------------------------------------------------------ 智能消除（涂抹修复） */

/** 开始一笔消除；返回笔画 id（不能擦的片段返回空串）。上限比马赛克低：每笔都要做一次像素修复 */
export function addEraseStroke(clipId: string, brush = 0.08): string {
  const found = findClip(clipId);
  if (!found || found.clip.kind !== "video" || found.clip.adjustment || found.clip.compoundId) return "";
  if (found.clip.eraseStrokes.length >= 20) return "";
  let id = "";
  mutate(() => {
    const stroke: MosaicStroke = { id: uid("ers"), brush: clamp(brush, 0.01, 0.3), points: [] };
    found.clip.eraseStrokes.push(stroke);
    id = stroke.id;
  });
  return id;
}

export function appendErasePoint(clipId: string, strokeId: string, p: MaskPoint) {
  const stroke = findClip(clipId)?.clip.eraseStrokes.find((s) => s.id === strokeId);
  if (!stroke) return;
  if (stroke.points.length >= 256) return;
  const last = stroke.points[stroke.points.length - 1];
  if (last && Math.hypot(last.x - p.x, last.y - p.y) < 0.003) return;
  stroke.points.push({ x: clamp(p.x, -0.1, 1.1), y: clamp(p.y, -0.1, 1.1) });
  project.updatedAt = Date.now();
}

export function removeEraseStroke(clipId: string, strokeId: string) {
  const found = findClip(clipId);
  if (!found) return;
  mutate(() => {
    found.clip.eraseStrokes = found.clip.eraseStrokes.filter((s) => s.id !== strokeId);
  });
}

export function clearEraseStrokes(clipId: string) {
  const found = findClip(clipId);
  if (!found || !found.clip.eraseStrokes.length) return;
  mutate(() => {
    found.clip.eraseStrokes = [];
  });
}

/* ------------------------------------------------------------------ 调色：LUT / 曲线 / HSL */

export function setClipLut(clipId: string, lut: string) {
  mutate(() => patchClip(clipId, { lut }));
}

/** 拖 LUT 强度滑条：连续调用，不入栈 */
export function setLutMix(clipId: string, mix: number) {
  const found = findClip(clipId);
  if (!found) return;
  found.clip.lutMix = clamp(Number(mix) || 0, 0, 1);
  project.updatedAt = Date.now();
}

/** 拖曲线时用：不入撤销栈，调用方在开始拖时 captureOnce、松手时 commitCapture */
export function setGradeCurve(clipId: string, channel: keyof GradeCurves, points: CurvePoint[]) {
  const found = findClip(clipId);
  if (!found) return;
  found.clip.curves = { ...found.clip.curves, [channel]: normalizeCurve(points, 0, 1) };
  project.updatedAt = Date.now();
}

export function setHsl(clipId: string, patch: Partial<HslSecondary>) {
  const found = findClip(clipId);
  if (!found) return;
  Object.assign(found.clip.hsl, patch);
  found.clip.hsl.hue = clamp(found.clip.hsl.hue, 0, 360);
  found.clip.hsl.range = clamp(found.clip.hsl.range, 2, 180);
  found.clip.hsl.saturation = clamp(found.clip.hsl.saturation, -1, 1);
  found.clip.hsl.luminance = clamp(found.clip.hsl.luminance, -1, 1);
  project.updatedAt = Date.now();
}

export function toggleHsl(clipId: string, on: boolean) {
  mutate(() => setHsl(clipId, { on }));
}

export function resetGrade(clipId: string) {
  mutate(() => {
    patchClip(clipId, { lut: "", lutMix: 1 });
    const found = findClip(clipId);
    if (found) {
      found.clip.curves = emptyCurves();
      found.clip.hsl = defaultHsl();
    }
  });
}

/* ------------------------------------------------------------------ 调整层 */

/** 在视频轨上放一段调整层：没有素材，只把调色作用在它下面的所有层上 */
export function addAdjustmentClip(at = ui.playhead, trackId?: string): Clip | null {
  return mutate(() => {
    const track = trackId ? trackById(trackId) ?? ensureTrack("video") : ensureTrack("video");
    if (track.locked) return null;
    const clip = makeClipBase("video", track.id);
    clip.adjustment = true;
    clip.start = Math.max(0, at);
    clip.duration = ADJUSTMENT_DURATION;
    clip.volume = 0;
    clip.audioDetached = true;
    clip.fit = "contain";
    insertSorted(track, clip);
    soleSelect(clip.id);
    return clip;
  });
}

/* ------------------------------------------------------------------ 接缝自动淡化 */

/** 首尾相接的两段声音各自动淡 0.12 秒，接缝处不再「咔」一下 */
export const SEAM_FADE = 0.12;

export interface SeamFade {
  in: number;
  out: number;
}

/** 这段和前后邻居是不是首尾相接；重叠的不算（重叠另有安排） */
export function seamFades(track: Track | undefined, clip: Clip, proj: Project = project): SeamFade {
  const none: SeamFade = { in: 0, out: 0 };
  if (!track || !proj.autoCrossfade || clip.kind === "text") return none;
  const idx = track.clips.findIndex((c) => c.id === clip.id);
  if (idx < 0) return none;
  const ramp = (a: Clip, b: Clip) => {
    const gap = b.start - (a.start + a.duration);
    if (Math.abs(gap) > 0.01) return 0;
    return Math.min(SEAM_FADE, a.duration / 2, b.duration / 2);
  };
  const prev = track.clips[idx - 1];
  const next = track.clips[idx + 1];
  return { in: prev ? ramp(prev, clip) : 0, out: next ? ramp(clip, next) : 0 };
}

/** 预览音频包络：显式淡入淡出与接缝自动淡化取较长的一段（和导出侧同一口径） */
export function audioEnvelope(clip: Clip, track: Track | undefined, local: number, proj: Project = project): number {
  const seam = seamFades(track, clip, proj);
  const fadeIn = Math.max(clip.fadeIn, seam.in);
  const fadeOut = Math.max(clip.fadeOut, seam.out);
  let v = 1;
  if (fadeIn > 0 && local < fadeIn) v *= clamp(local / fadeIn, 0, 1);
  const toEnd = clip.duration - local;
  if (fadeOut > 0 && toEnd < fadeOut) v *= clamp(toEnd / fadeOut, 0, 1);
  return clamp(v, 0, 1);
}

/* ------------------------------------------------------------------ Q / W 修剪 */

/** Q/W：把选中片段的左/右边剪到播放头 */
export function trimToPlayhead(edge: "start" | "end", asset?: MediaAsset): boolean {
  const found = ui.selectedClipId ? findClip(ui.selectedClipId) : null;
  if (!found || found.track.locked) return false;
  const clip = found.clip;
  const at = ui.playhead;
  if (at <= clip.start + 0.05 || at >= clip.start + clip.duration - 0.05) return false;
  mutate(() => trimClip(clip.id, edge, at, asset));
  return true;
}

export function setFit(id: string, fit: FitMode) {
  mutate(() => patchClip(id, { fit }));
}

/** 拖动改位置；目标轨道类型必须对得上，锁定的轨道不动 */
export function moveClip(id: string, trackId: string, start: number) {
  const found = findClip(id);
  const target = trackById(trackId);
  if (!found || !target || target.locked) return;
  if (found.track.locked) return;
  if (found.clip.kind !== target.kind) return;
  if (found.track.id === target.id) {
    found.clip.start = Math.max(0, start);
    found.track.clips.sort((a, b) => a.start - b.start);
  } else {
    found.track.clips.splice(found.index, 1);
    found.clip.trackId = target.id;
    found.clip.start = Math.max(0, start);
    target.clips.push(found.clip);
    target.clips.sort((a, b) => a.start - b.start);
  }
  project.updatedAt = Date.now();
}

function clipMaxDuration(clip: Clip, asset: MediaAsset | undefined): number {
  if (clip.kind === "text" || clip.freeze) return 24 * 3600;
  if (!asset || asset.kind === "image") return MAX_IMAGE_CLIP;
  const avg = Math.max(0.05, averageSpeed(clip));
  const span = clipSpan(clip);
  // 正放只能往素材出点方向延长；倒放是从出点往回放，只能往素材入点方向延长
  const room = clip.reverse ? span + clip.sourceIn : Math.max(0.1, (asset.duration || 0) - clip.sourceIn);
  return Math.max(0.1, room / avg);
}

/* --------------------------------------------------------------- slip / slide / roll */

type AssetLookup = (clip: Clip) => MediaAsset | undefined;

/** 片段能用的素材总长（复合片段取内部时间线长度） */
function sourceLengthOf(clip: Clip, asset?: MediaAsset): number {
  if (clip.compoundId) {
    const comp = compoundById(clip.compoundId, project);
    return comp ? compoundDuration(comp) : 0;
  }
  if (!asset || asset.kind === "image") return 0;
  return Math.max(0, asset.duration || 0);
}

/** 片段左边缘还能往前拉多少时间线秒（正放借入点前的素材，倒放借出点后的素材） */
function leftRoomOf(clip: Clip, asset?: MediaAsset): number {
  if (clip.freeze) return 24 * 3600;
  const len = sourceLengthOf(clip, asset);
  if (!(len > 0)) return 0;
  const avg = Math.max(0.05, averageSpeed(clip));
  const span = clipSpan(clip);
  const roomSrc = clip.reverse ? Math.max(0, len - (clip.sourceIn + span)) : Math.max(0, clip.sourceIn);
  return roomSrc / avg;
}

/**
 * 把片段左边缘移到 time：往后收就是普通的滑移入点；往前拉会向素材借时间。
 * 借不到就返回 false，调用方（slide / roll）据此把边界夹回来。不碰撤销栈。
 */
function setStartEdge(clip: Clip, time: number, asset?: MediaAsset): boolean {
  const oldDuration = Math.max(MIN_CLIP, clip.duration);
  const oldSpan = clipSpan(clip);
  const target = clamp(time, 0, clip.start + oldDuration - MIN_CLIP);
  const delta = target - clip.start;
  if (Math.abs(delta) < 1e-5) return true;
  if (delta > 0) {
    const usedSpan = clip.freeze ? 0 : sourceOffset(clip, delta);
    clip.start = target;
    clip.duration = oldDuration - delta;
    if (!clip.freeze && !clip.reverse) clip.sourceIn = Math.max(0, clip.sourceIn + usedSpan);
    resliceCurves(clip, clamp(delta / oldDuration, 0, 1), 1, oldDuration);
    clip.speed = averageSpeed(clip);
    return true;
  }
  const grow = -delta;
  if (!clip.freeze) {
    const avg = Math.max(0.05, averageSpeed(clip));
    if (clip.reverse) {
      const len = sourceLengthOf(clip, asset);
      if (!(len > 0) || len - (clip.sourceIn + oldSpan) + 1e-6 < grow * avg) return false;
    } else if (clip.sourceIn + 1e-6 < grow * avg) {
      return false;
    } else {
      clip.sourceIn = Math.max(0, clip.sourceIn - grow * avg);
    }
  }
  clip.start = target;
  clip.duration = oldDuration + grow;
  resliceCurves(clip, 0, oldDuration / (oldDuration + grow), oldDuration, grow);
  clip.speed = averageSpeed(clip);
  return true;
}

/**
 * Slip（滑移内容）：片段时间线位置与长度不动，只改素材入点。
 * 适合「画面内容早了/晚了，但剪辑点不能动」的修正；返回是否真的移动了。
 */
export function slipClip(id: string, delta: number, asset?: MediaAsset): boolean {
  const found = findClip(id);
  if (!found || found.track.locked) return false;
  const clip = found.clip;
  // 图片没有可滑动的素材长度，走下面的 len>0 判断即可；Clip.kind 里没有 "image"
  if (clip.adjustment || clip.freeze) return false;
  if (!clip.assetId && !clip.compoundId) return false;
  const len = sourceLengthOf(clip, asset);
  if (!(len > 0)) return false;
  const span = clipSpan(clip);
  const maxIn = Math.max(0, len - span);
  const next = clamp(clip.sourceIn + delta, 0, maxIn);
  if (Math.abs(next - clip.sourceIn) < 1e-5) return false;
  clip.sourceIn = next;
  project.updatedAt = Date.now();
  return true;
}

/**
 * Slide（滑动片段）：片段整体前后移动，紧贴着的左右邻居被推着改长度，
 * 邻居朝外的那条边保持不动。没人贴着时就是普通移动，不会去改无关片段。
 */
export function slideClip(id: string, delta: number, assetOf?: AssetLookup): boolean {
  const found = findClip(id);
  if (!found || found.track.locked) return false;
  const { clip, track } = found;
  const sorted = [...track.clips].sort((a, b) => a.start - b.start);
  const idx = sorted.findIndex((c) => c.id === clip.id);
  const prev = idx > 0 ? sorted[idx - 1] : null;
  const next = idx >= 0 && idx < sorted.length - 1 ? sorted[idx + 1] : null;
  const prevEnd = prev ? prev.start + prev.duration : 0;
  const prevTouch = !!prev && Math.abs(prevEnd - clip.start) < 0.02;
  const nextStart = next ? next.start : Infinity;
  const nextTouch = !!next && Math.abs(clip.start + clip.duration - nextStart) < 0.02;
  const prevAsset = prev && assetOf ? assetOf(prev) : undefined;
  const nextAsset = next && assetOf ? assetOf(next) : undefined;
  let low = prev && prevTouch ? prev.start + MIN_CLIP : 0;
  let high = next ? next.start + next.duration - MIN_CLIP - clip.duration : Infinity;
  if (prevTouch && prev) {
    high = Math.min(high, prevAsset ? prev.start + clipMaxDuration(prev, prevAsset) : prevEnd);
  }
  if (nextTouch && next) {
    low = Math.max(low, next.start - leftRoomOf(next, nextAsset) - clip.duration);
  }
  high = Math.max(low, high);
  const target = clamp(clip.start + delta, low, high);
  if (Math.abs(target - clip.start) < 1e-5) return false;
  // 先调整邻居，再落位，避免中间态出现重叠
  if (prev && (prevTouch || target < prevEnd - 1e-6)) trimClip(prev.id, "end", target, prevAsset);
  if (next && (nextTouch || target + clip.duration > next.start + 1e-6)) {
    setStartEdge(next, target + clip.duration, nextAsset);
  }
  clip.start = target;
  track.clips.sort((a, b) => a.start - b.start);
  project.updatedAt = Date.now();
  return true;
}

/**
 * Roll（滚动剪辑点）：两条相接片段的公共边界移动，片段本身不整体挪动。
 * edge = "start" 改左边那条的终点与自己的入点；edge = "end" 改自己的出点与右边那条的入点。
 */
export function rollClip(
  id: string,
  edge: "start" | "end",
  time: number,
  assetOf?: AssetLookup
): boolean {
  const found = findClip(id);
  if (!found || found.track.locked) return false;
  const { clip, track } = found;
  const sorted = [...track.clips].sort((a, b) => a.start - b.start);
  const idx = sorted.findIndex((c) => c.id === clip.id);
  const own = assetOf ? assetOf(clip) : undefined;
  if (edge === "start") {
    const prev = idx > 0 ? sorted[idx - 1] : null;
    if (!prev || Math.abs(prev.start + prev.duration - clip.start) > 0.02) return false;
    const pa = assetOf ? assetOf(prev) : undefined;
    let low = prev.start + MIN_CLIP;
    let high = clip.start + clip.duration - MIN_CLIP;
    if (pa) high = Math.min(high, prev.start + clipMaxDuration(prev, pa));
    low = Math.max(low, clip.start - leftRoomOf(clip, own));
    const boundary = clamp(time, low, high);
    if (Math.abs(boundary - clip.start) < 1e-5) return false;
    trimClip(prev.id, "end", boundary, pa);
    setStartEdge(clip, boundary, own);
  } else {
    const next = idx >= 0 && idx < sorted.length - 1 ? sorted[idx + 1] : null;
    if (!next || Math.abs(clip.start + clip.duration - next.start) > 0.02) return false;
    const na = assetOf ? assetOf(next) : undefined;
    let low = clip.start + MIN_CLIP;
    let high = next.start + next.duration - MIN_CLIP;
    if (own) high = Math.min(high, clip.start + clipMaxDuration(clip, own));
    low = Math.max(low, next.start - leftRoomOf(next, na));
    const boundary = clamp(time, low, high);
    if (Math.abs(boundary - (clip.start + clip.duration)) < 1e-5) return false;
    trimClip(clip.id, "end", boundary, own);
    setStartEdge(next, boundary, na);
  }
  track.clips.sort((a, b) => a.start - b.start);
  project.updatedAt = Date.now();
  return true;
}

function keyValueAt(keys: Keyframe[], time: number): number {
  if (time <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (time >= last.t) return last.v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (time < a.t || time > b.t) continue;
    const span = b.t - a.t;
    if (span <= 1e-6) return b.v;
    const p = ease(b.ease || a.ease || "linear", (time - a.t) / span, b.handle ?? a.handle);
    return a.v + (b.v - a.v) * p;
  }
  return last.v;
}

function sliceKeyframes(keys: Keyframe[], from: number, to: number, offset = 0): Keyframe[] {
  if (!keys.length || to - from <= 1e-6) return [];
  const out: Keyframe[] = [
    { t: offset, v: keyValueAt(keys, from), ease: "linear" },
    { t: offset + to - from, v: keyValueAt(keys, to), ease: "linear" },
  ];
  for (const key of keys) {
    if (key.t <= from + 1e-6 || key.t >= to - 1e-6) continue;
    out.push({ ...key, t: offset + key.t - from });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** 裁剪后把曲线切到新片段的范围；不剪就不动，剪多少按相对位置重新归一化 */
function resliceCurves(clip: Clip, from: number, to: number, duration = clip.duration, keyOffset = 0) {
  if (clip.speedKeys?.length) clip.speedKeys = sliceCurve(clip.speedKeys, from, to, clip.speed || 1);
  if (clip.gainKeys?.length) clip.gainKeys = sliceCurve(clip.gainKeys, from, to, 1);
  const start = from * duration;
  const end = to * duration;
  for (const prop of Object.keys(clip.keys) as KeyedProp[]) {
    const list = clip.keys[prop];
    if (!list?.length) continue;
    const sliced = sliceKeyframes(list, start, end, keyOffset);
    if (sliced.length) clip.keys[prop] = sliced;
    else delete clip.keys[prop];
  }
  for (const mask of clip.masks) {
    for (const prop of Object.keys(mask.keys ?? {}) as MaskKeyedProp[]) {
      const list = mask.keys?.[prop];
      if (!list?.length) continue;
      const sliced = sliceKeyframes(list, start, end, keyOffset);
      if (sliced.length) mask.keys![prop] = sliced;
      else delete mask.keys![prop];
    }
  }
  // 防抖补偿量与主体轨迹跟曲线一样按片段相对位置存，切完也要重新归一化
  if (clip.stabPath?.length) clip.stabPath = slicePath(clip.stabPath, from, to);
  if (clip.trackPath?.length) clip.trackPath = slicePath(clip.trackPath, from, to);
  if (clip.wmPath?.length) clip.wmPath = slicePath(clip.wmPath, from, to);
  if (clip.stabOn && clip.stabPath.length < 2) clip.stabOn = false;
}

/**
 * 裁剪。拖左把手是「连内容一起裁」（滑移入点），拖右把手只改时长，
 * 右把手不会超过素材剩余长度（超过就是放一段静止画面，剪映也不这么干）。
 * 倒放时左右反过来：拖左边丢掉的是素材出点那一头，拖右边才会动入点。
 */
export function trimClip(id: string, edge: "start" | "end", time: number, asset?: MediaAsset) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  const clip = found.clip;
  const oldDuration = Math.max(0.1, clip.duration);
  const oldSpan = clipSpan(clip);
  if (edge === "start") {
    const next = clamp(time, 0, clip.start + oldDuration - 0.1);
    const delta = next - clip.start;
    const newDuration = Math.max(0.1, oldDuration - delta);
    const from = clamp(delta / oldDuration, 0, 1);
    const usedSpan = clip.freeze ? 0 : sourceOffset(clip, Math.max(0, delta));
    clip.start = next;
    clip.duration = newDuration;
    // 定格从头裁还是那一帧；正放滑移入点，倒放丢掉的是素材尾段
    if (!clip.freeze && !clip.reverse) clip.sourceIn = Math.max(0, clip.sourceIn + usedSpan);
    resliceCurves(clip, from, 1, oldDuration);
    clip.speed = averageSpeed(clip);
  } else {
    const max = clipMaxDuration(clip, asset);
    const newDuration = clamp(Math.max(0.1, time - clip.start), 0.1, max);
    const to = clamp(newDuration / oldDuration, 0, 1);
    const newSpan = clip.freeze ? 0 : sourceOffset(clip, newDuration);
    clip.duration = newDuration;
    // 倒放缩短右边会丢掉素材开头，入点往后挪；拉长则往素材开始方向借
    if (!clip.freeze && clip.reverse) clip.sourceIn = Math.max(0, clip.sourceIn + oldSpan - newSpan);
    resliceCurves(clip, 0, to, oldDuration);
    clip.speed = averageSpeed(clip);
  }
  project.updatedAt = Date.now();
}

/** 切片的实际动作，不碰撤销栈；splitClip / splitAllAtPlayhead 各自包一层 mutate */
function splitClipCore(found: NonNullable<ReturnType<typeof findClip>>, at: number): Clip | null {
  const { clip, track, index } = found;
  const left = at - clip.start;
  if (left <= 0.05 || left >= clip.duration - 0.05) return null;
  const oldDuration = Math.max(0.1, clip.duration);
  const oldSpan = clipSpan(clip);
  const usedSpan = clip.freeze ? 0 : sourceOffset(clip, left);
  const ratio = clamp(left / oldDuration, 0, 1);
  const right: Clip = JSON.parse(JSON.stringify(clip));
  right.id = uid("clip");
  right.start = at;
  right.duration = oldDuration - left;
  // 定格切两半都停在原来那一帧；正放后半段接在入点之后，倒放后半段其实是素材前一头
  if (clip.freeze) right.sourceIn = clip.sourceIn;
  else if (clip.reverse) right.sourceIn = clip.sourceIn;
  else right.sourceIn = clip.sourceIn + usedSpan;
  if (clip.reverse && !clip.freeze) clip.sourceIn = clip.sourceIn + (oldSpan - usedSpan);
  right.fadeIn = 0;
  right.transition = null;
  // 速度曲线 / 音量包络 / 属性与蒙版关键帧都按切点分给两段
  resliceCurves(clip, 0, ratio, oldDuration);
  resliceCurves(right, ratio, 1, oldDuration);
  clip.duration = left;
  clip.fadeOut = 0;
  clip.speed = averageSpeed(clip);
  right.speed = averageSpeed(right);
  track.clips.splice(index + 1, 0, right);
  soleSelect(right.id);
  return right;
}

/** 在某个时间点把一段切成两段 */
export function splitClip(id: string, at: number): boolean {
  const found = findClip(id);
  if (!found || found.track.locked || at <= found.clip.start + 0.05 || at >= found.clip.start + found.clip.duration - 0.05) return false;
  return !!mutate(() => splitClipCore(found, at));
}

export function splitSelectedAtPlayhead(): boolean {
  if (!ui.selectedClipId) return false;
  const found = findClip(ui.selectedClipId);
  if (!found) return false;
  const at = ui.playhead;
  if (at <= found.clip.start || at >= found.clip.start + found.clip.duration) return false;
  return splitClip(ui.selectedClipId, at);
}

/** 把播放头落在的所有片段（可选轨道）各切一刀；没有可切的返回切了几段 */
export function splitAllAtPlayhead(trackIds?: string[]): number {
  const at = ui.playhead;
  const targets: string[] = [];
  for (const track of project.tracks) {
    if (track.locked) continue;
    if (trackIds && !trackIds.includes(track.id)) continue;
    for (const c of track.clips) {
      if (at > c.start + 0.05 && at < c.start + c.duration - 0.05) targets.push(c.id);
    }
  }
  if (!targets.length) return 0;
  let n = 0;
  // 一次全切只算一步撤销：在同一个 mutate 里逐个执行，别让 splitClip 再各自压栈
  mutate(() => {
    for (const id of targets) {
      const found = findClip(id);
      if (found && !found.track.locked && splitClipCore(found, at)) n++;
    }
  });
  return n;
}

/**
 * 定格：把播放头这一帧变成 3 秒静帧插进这一段，本轨后面的片段整体后移。
 * 播放头在段中间时先切一刀；切出来的右半段就是「后面」，跟着一起后移。
 * 只动本轨——别轨的音频是用户单独摆的，不替它挪。
 */
export function freezeAtPlayhead(): Clip | null {
  const sel = selectedClip.value;
  if (!sel || sel.kind !== "video" || !sel.assetId) return null;
  const found = findClip(sel.id);
  if (!found || found.track.locked) return null;
  const at = ui.playhead;
  if (at < found.clip.start || at >= found.clip.start + found.clip.duration) return null;
  return mutate(() => {
    const { track } = found;
    if (at > found.clip.start + 1e-6) splitClipCore(found, at);
    const anchor = clipAtTime(track, at) ?? found.clip;
    for (const c of track.clips) {
      if (c.start >= at - 1e-6) c.start += FREEZE_DURATION;
    }
    const frozen: Clip = JSON.parse(JSON.stringify(anchor));
    frozen.id = uid("clip");
    frozen.trackId = track.id;
    frozen.start = at;
    frozen.duration = FREEZE_DURATION;
    frozen.freeze = true;
    frozen.transition = null;
    frozen.fadeIn = 0;
    frozen.fadeOut = 0;
    frozen.volume = 0;
    frozen.keys = {};
    frozen.speedKeys = [];
    frozen.gainKeys = [];
    frozen.reverse = false;
    insertSorted(track, frozen);
    soleSelect(frozen.id);
    return frozen;
  });
}

export function removeClip(id: string) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  mutate(() => {
    found.track.clips.splice(found.index, 1);
    ui.selectedClipIds = ui.selectedClipIds.filter((x) => x !== id);
    if (ui.selectedClipId === id) ui.selectedClipId = ui.selectedClipIds[0] ?? "";
  });
}

/** 删掉所有选中的片段：只算一步撤销，锁定的轨道跳过 */
export function removeSelected() {
  const ids = [...ui.selectedClipIds].filter((id) => {
    const found = findClip(id);
    return !!found && !found.track.locked;
  });
  if (!ids.length) return false;
  mutate(() => {
    for (const id of ids) {
      const found = findClip(id);
      if (found) found.track.clips.splice(found.index, 1);
    }
    clearSelection();
  });
  return true;
}

export function duplicateClip(id: string) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  mutate(() => {
    const copy: Clip = JSON.parse(JSON.stringify(found.clip));
    copy.id = uid("clip");
    copy.start = found.clip.start + found.clip.duration;
    copy.transition = null;
    copy.groupId = "";
    insertSorted(found.track, copy);
    soleSelect(copy.id);
  });
}

/** 批量复制：每段都接在自己后面，编组关系复制一份新的组 */
export function duplicateSelected() {
  const list = selectedClips.value.filter((c) => {
    const found = findClip(c.id);
    return !!found && !found.track.locked;
  });
  if (!list.length) return false;
  mutate(() => {
    const groupMap = new Map<string, string>();
    const created: Clip[] = [];
    for (const src of list) {
      const found = findClip(src.id);
      if (!found || found.track.locked) continue;
      const copy: Clip = JSON.parse(JSON.stringify(found.clip));
      copy.id = uid("clip");
      copy.start = found.clip.start + found.clip.duration;
      copy.transition = null;
      if (copy.groupId) {
        if (!groupMap.has(copy.groupId)) groupMap.set(copy.groupId, uid("grp"));
        copy.groupId = groupMap.get(copy.groupId) ?? "";
      }
      insertSorted(found.track, copy);
      created.push(copy);
    }
    if (created.length) {
      ui.selectedClipIds = created.map((c) => c.id);
      ui.selectedClipId = created[0].id;
    }
  });
  return true;
}

/* ------------------------------------------------------------------ 剪贴板 / 波纹编辑 */

/** 剪贴板存一组片段 JSON（不落盘、不进工程）；用 ref 让按钮的可用态跟着变 */
let clipboard: Clip[] = [];
export const hasClipboard = ref(false);

export function copyClip(id: string): boolean {
  const found = findClip(id);
  if (!found) return false;
  clipboard = [JSON.parse(JSON.stringify(found.clip))];
  hasClipboard.value = true;
  return true;
}

export function copySelected(): boolean {
  const list = selectedClips.value;
  if (!list.length) return false;
  clipboard = list
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((c) => JSON.parse(JSON.stringify(c)) as Clip);
  hasClipboard.value = true;
  return true;
}

/**
 * 粘贴到播放头。多段粘贴保持彼此的相对位置，编组关系换成新的组 id。
 * 优先放在指定的同类型轨道，否则回原轨道，再不行找一条没锁的同类型轨道。
 * 转场不跟着走：它是「和上一段之间」的位置关系，粘到别处接不上。
 */
export function pasteClip(opts: { at?: number; trackId?: string } = {}): Clip | null {
  if (!clipboard.length) return null;
  const items = clipboard;
  const base = Math.min(...items.map((c) => c.start));
  const at = Math.max(0, typeof opts.at === "number" && Number.isFinite(opts.at) ? opts.at : ui.playhead);
  return mutate(() => {
    const groupMap = new Map<string, string>();
    const created: Clip[] = [];
    for (const src of items) {
      const kind = src.kind;
      let target =
        items.length === 1 && opts.trackId && trackById(opts.trackId)?.kind === kind ? trackById(opts.trackId) : undefined;
      if (!target || target.kind !== kind || target.locked) target = trackById(src.trackId);
      if (!target || target.kind !== kind || target.locked) {
        target = [...project.tracks].reverse().find((t) => t.kind === kind && !t.locked);
      }
      if (!target) target = ensureTrack(kind);
      const copy: Clip = JSON.parse(JSON.stringify(src));
      copy.id = uid("clip");
      copy.trackId = target.id;
      copy.start = Math.max(0, at + src.start - base);
      copy.transition = null;
      if (copy.groupId) {
        if (!groupMap.has(copy.groupId)) groupMap.set(copy.groupId, uid("grp"));
        copy.groupId = groupMap.get(copy.groupId) ?? "";
      }
      insertSorted(target, copy);
      created.push(copy);
    }
    ui.selectedClipIds = created.map((c) => c.id);
    ui.selectedClipId = created[0]?.id ?? "";
    return created[0] ?? null;
  });
}

/**
 * 复制属性：和整段拷贝不同，只带「这一段长什么样、声音怎么处理」，
 * 时间位置、素材、转场、速度这些跟着时间线走的东西不带走。
 * 调完一段调色/特效/运镜，往其它片段上一贴就行，不用一段段重调。
 */
const ATTR_KEYS = [
  "opacity",
  "x",
  "y",
  "scale",
  "rotate",
  "flipH",
  "flipV",
  "fit",
  "filter",
  "effects",
  "brightness",
  "contrast",
  "saturation",
  "hue",
  "temperature",
  "tint",
  "sharpen",
  "blur",
  "vignette",
  "keys",
  "cropL",
  "cropT",
  "cropR",
  "cropB",
  "radius",
  "borderWidth",
  "borderColor",
  "blend",
  "maskKind",
  "maskW",
  "maskH",
  "maskRotate",
  "maskFeather",
  "maskX",
  "maskY",
  "masks",
  "maskTrack",
  "lut",
  "lutMix",
  "curves",
  "hsl",
  "smooth",
  "chromaOn",
  "chromaColor",
  "chromaSimilarity",
  "chromaSmoothness",
  "chromaSpill",
  "autoMatte",
  "aiMatte",
  "matteTolerance",
  "matteFeather",
  "matteBg",
  "matteColor",
  "matteBlur",
  "mosaicOn",
  "mosaicStrength",
  "mosaicStrokes",
  "beautySmooth",
  "beautyWhite",
  "beautyRosy",
  "slimBody",
  "longLegs",
  "eraseStrokes",
  "wmOn",
  "wmMode",
  "wmBox",
  "wmPath",
  "wmStrength",
  "volume",
  "fadeIn",
  "fadeOut",
  "gainKeys",
  "denoise",
  "normalize",
  "eq",
  "compOn",
  "compThreshold",
  "compRatio",
  "compAttack",
  "compRelease",
  "eqLow",
  "eqMid",
  "eqHigh",
  "voice",
  "animIn",
  "animOut",
  "animDuration",
] as const;

interface AttrClipboard {
  values: Record<string, unknown>;
  duration: number;
  text?: TextStyle;
  shape?: ShapeStyle;
}

let attrClipboard: AttrClipboard | null = null;
export const hasAttrClipboard = ref(false);

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 以某一段（默认当前选中）为样板记下属性 */
export function copyAttrs(id?: string): boolean {
  const clip = id ? findClip(id)?.clip : selectedClip.value;
  if (!clip) return false;
  const values: Record<string, unknown> = {};
  for (const key of ATTR_KEYS) values[key] = cloneJson((clip as unknown as Record<string, unknown>)[key]);
  attrClipboard = {
    values,
    duration: clip.duration,
    text: clip.text ? cloneJson(clip.text) : undefined,
    shape: clip.shape ? cloneJson(clip.shape) : undefined,
  };
  hasAttrClipboard.value = true;
  return true;
}

/**
 * 贴到某一段（默认当前选中）。关键帧按两段时长的比例缩放，
 * 长短不同的两段之间，运镜节奏保持一样；文字到文字连字体样式一起带过去，正文保留目标自己的。
 */
export function pasteAttrs(id?: string): boolean {
  const target = id ? findClip(id)?.clip : selectedClip.value;
  if (!target || !attrClipboard) return false;
  const source = attrClipboard;
  mutate(() => {
    const values = cloneJson(source.values);
    for (const key of Object.keys(values)) (target as unknown as Record<string, unknown>)[key] = values[key];
    if (target.keys && source.duration > 0.001 && Math.abs(target.duration - source.duration) > 0.001) {
      const ratio = target.duration / source.duration;
      for (const prop of Object.keys(target.keys) as KeyedProp[]) {
        const list = target.keys[prop];
        if (!list) continue;
        for (const frame of list) frame.t = Math.min(target.duration, frame.t * ratio);
      }
    }
    if (target.text && source.text && target.kind === "text") {
      target.text = { ...source.text, text: target.text.text };
    }
    // 标注只带外观（颜色/线宽/虚线/圆角/箭头），形状类型与几何留在目标自己的图层上
    if (target.shape && source.shape) {
      const src = source.shape;
      target.shape = {
        ...target.shape,
        fill: src.fill,
        stroke: src.stroke,
        strokeWidth: src.strokeWidth,
        radius: src.radius,
        dash: src.dash,
        head: src.head,
        curve: src.curve,
      };
    }
  });
  return true;
}

/** 删除并把同一轨后面的片段往前挪，补上这一段留下的空档 */
export function rippleDeleteClip(id: string): boolean {
  const found = findClip(id);
  if (!found || found.track.locked) return false;
  mutate(() => {
    const { clip, track, index } = found;
    track.clips.splice(index, 1);
    for (const c of track.clips) {
      if (c.start >= clip.start + 1e-6) c.start = Math.max(0, c.start - clip.duration);
    }
    track.clips.sort((a, b) => a.start - b.start);
    ui.selectedClipIds = ui.selectedClipIds.filter((x) => x !== id);
    if (ui.selectedClipId === id) ui.selectedClipId = ui.selectedClipIds[0] ?? "";
  });
  return true;
}

/**
 * 把一条轨道上的空白段收掉：从第一段的位置开始，把后面的片段依次往前贴。
 * 已经有重叠的片段不动——重叠是用户有意叠的，不该被「收空隙」拆开。
 */
export function closeGaps(trackId: string): number {
  const track = trackById(trackId);
  if (!track || track.locked || track.clips.length < 2) return 0;
  const sorted = [...track.clips].sort((a, b) => a.start - b.start);
  let cursor = sorted[0].start;
  let willMove = false;
  for (const c of sorted) {
    if (c.start > cursor + 0.001) willMove = true;
    cursor = Math.max(cursor, c.start + c.duration);
  }
  if (!willMove) return 0;
  let moved = 0;
  mutate(() => {
    cursor = sorted[0].start;
    for (const c of sorted) {
      if (c.start > cursor + 0.001) {
        c.start = cursor;
        moved++;
      }
      cursor = Math.max(cursor, c.start + c.duration);
    }
    track.clips.splice(0, track.clips.length, ...sorted);
  });
  return moved;
}

/** 变速：保持素材区间不变，片段时间线长度按倍速缩/伸；已有速度曲线就整体缩放形状 */
export function setSpeed(id: string, speed: number) {
  const found = findClip(id);
  if (!found || found.track.locked || found.clip.freeze) return;
  mutate(() => {
    const clip = found.clip;
    const span = Math.max(0.05, clipSpan(clip));
    const next = clamp(speed, 0.25, 4);
    if (clip.speedKeys?.length) {
      const prev = Math.max(0.05, averageSpeed(clip));
      clip.speedKeys = scaleCurve(clip.speedKeys, next / prev, 0.25, 4);
      clip.speed = clamp(curveAverage(clip.speedKeys, next), 0.25, 4);
    } else {
      clip.speed = next;
    }
    clip.duration = Math.max(0.1, span / clip.speed);
  });
}

/**
 * 设置速度曲线。素材区间保持不变，片段时长按曲线平均倍速重算；
 * 传空数组 = 回到匀速（用当前 speed）。
 */
export function setSpeedCurve(id: string, points: CurvePoint[] | null) {
  const found = findClip(id);
  if (!found || found.track.locked || found.clip.freeze) return;
  mutate(() => {
    const clip = found.clip;
    const span = Math.max(0.05, clipSpan(clip));
    const clean = normalizeCurve(points ?? [], 0.25, 4);
    clip.speedKeys = clean;
    clip.speed = clean.length ? clamp(curveAverage(clean, clip.speed || 1), 0.25, 4) : clamp(clip.speed || 1, 0.25, 4);
    clip.duration = Math.max(0.1, span / clip.speed);
  });
}

/** 音量包络：只改倍率曲线，不动时长 */
export function setGainCurve(id: string, points: CurvePoint[] | null) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  const clean = normalizeCurve(points ?? [], 0, 2);
  mutate(() => {
    found.clip.gainKeys = clean;
  });
}

/** 倒放开关；倒放片段预览与导出都不出声 */
export function setReverse(id: string, reverse: boolean) {
  const found = findClip(id);
  if (!found || found.track.locked) return;
  const clip = found.clip;
  if (clip.kind === "text" || clip.freeze || clip.compoundId) return;
  mutate(() => {
    clip.reverse = !!reverse;
  });
}

export function setTransition(id: string, type: TransitionKind, duration = 0.6) {
  const found = findClip(id);
  if (!found) return;
  mutate(() => {
    if (!type || type === "none") found.clip.transition = null;
    else found.clip.transition = { type, duration: clamp(duration, 0.1, MAX_TRANSITION) };
  });
}

export function setTransitionDuration(id: string, duration: number) {
  const found = findClip(id);
  if (!found?.clip.transition) return;
  found.clip.transition.duration = clamp(duration, 0.1, MAX_TRANSITION);
  project.updatedAt = Date.now();
}

/* ------------------------------------------------------------------ 多选拖动 */

export interface SelectionOrigin {
  id: string;
  start: number;
  trackId: string;
}

export function selectionOrigins(): SelectionOrigin[] {
  return selectedClips.value.map((c) => ({ id: c.id, start: c.start, trackId: c.trackId }));
}

/**
 * 多选拖动：按各自的起始位置整体平移。
 * trackDelta 是「显示轨道」（时间线从上往下）的层数差；有任何一段跨不过去就整组只平移时间，
 * 免得组里一半上了轨、一半留在原地。
 */
export function dragSelection(origins: SelectionOrigin[], dt: number, trackDelta = 0) {
  if (!origins.length || origins.some((o) => !trackById(o.trackId) || trackById(o.trackId)!.locked)) return;
  dt = Math.max(dt, -Math.min(...origins.map((o) => o.start)));
  const display = [...project.tracks].reverse();
  const resolve = (origin: SelectionOrigin, delta: number): Track | null => {
    const track = trackById(origin.trackId);
    if (!track || track.locked) return null;
    if (!delta) return track;
    const idx = display.findIndex((t) => t.id === track.id);
    const cand = idx >= 0 ? display[idx + delta] : undefined;
    return cand && cand.kind === track.kind && !cand.locked ? cand : null;
  };
  let effectiveDelta = trackDelta;
  if (effectiveDelta && origins.some((o) => !resolve(o, effectiveDelta))) effectiveDelta = 0;

  for (const origin of origins) {
    const found = findClip(origin.id);
    const target = resolve(origin, effectiveDelta);
    if (!found || !target) continue;
    const clip = found.clip;
    if (target.id !== clip.trackId) {
      const from = trackById(clip.trackId);
      if (from) from.clips.splice(from.clips.indexOf(clip), 1);
      clip.trackId = target.id;
      target.clips.push(clip);
    }
    clip.start = Math.max(0, origin.start + dt);
  }
  for (const t of project.tracks) t.clips.sort((a, b) => a.start - b.start);
  project.updatedAt = Date.now();
}

/* ------------------------------------------------------------------ 编组 */

/** 把选中的片段编成一组：以后点其中任意一段就选中整组，拖动一起走 */
export function groupSelection(): boolean {
  const ids = [...ui.selectedClipIds];
  if (ids.length < 2) return false;
  const gid = uid("grp");
  mutate(() => {
    for (const id of ids) {
      const found = findClip(id);
      if (found && !found.track.locked) found.clip.groupId = gid;
    }
  });
  return true;
}

export function ungroupSelection(): boolean {
  let any = false;
  mutate(() => {
    for (const id of [...ui.selectedClipIds]) {
      const found = findClip(id);
      if (found?.clip.groupId) {
        found.clip.groupId = "";
        any = true;
      }
    }
  });
  return any;
}

/* ------------------------------------------------------------------ 复合片段（嵌套） */

export function compoundById(id: string, proj: Project = project): Compound | undefined {
  return proj.compounds.find((c) => c.id === id);
}

/** 复合片段内部时间线有多长 */
export function compoundDuration(comp: Compound): number {
  let end = 0;
  for (const t of comp.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

/** 遍历工程里的所有片段，复合片段内部也算（预热、素材引用检查要用）；key 与画面源里的键一致 */
export function forEachClipDeep(cb: (clip: Clip, key: string) => void, proj: Project = project) {
  const walk = (tracks: Track[], seen: Set<string>, prefix: string) => {
    for (const track of tracks) {
      for (const clip of track.clips) {
        const key = `${prefix}${clip.id}`;
        cb(clip, key);
        if (clip.compoundId && !seen.has(clip.compoundId)) {
          const comp = compoundById(clip.compoundId, proj);
          if (comp) {
            seen.add(comp.id);
            walk(comp.tracks, seen, `${key}/`);
          }
        }
      }
    }
  };
  walk(proj.tracks, new Set(), "");
}

/**
 * 把选中的片段收成一个复合片段：内部保持相对位置和轨道结构，时间线上只留一段。
 * 复合片段内部的转场先清掉——跨边界接不上，清掉比留一段错位的转场好。
 */
export function createCompound(name = ""): Clip | null {
  const list = selectedClips.value.filter((c) => {
    const found = findClip(c.id);
    return found && !found.track.locked;
  });
  if (list.length < 2) return null;
  const ids = new Set(list.map((c) => c.id));
  const minStart = Math.min(...list.map((c) => c.start));
  const maxEnd = Math.max(...list.map((c) => c.start + c.duration));
  const host = list
    .map((c) => findClip(c.id)?.track)
    .find((t): t is Track => !!t && t.kind === "video" && !t.locked);

  return mutate(() => {
    const comp: Compound = {
      id: uid("cmp"),
      name: name.trim() || `复合片段 ${project.compounds.length + 1}`,
      width: project.width,
      height: project.height,
      fps: project.fps,
      tracks: [],
      createdAt: Date.now(),
    };
    for (const track of project.tracks) {
      const picked = track.clips.filter((c) => ids.has(c.id));
      if (!picked.length) continue;
      const inner: Track = {
        id: uid("trk"),
        kind: track.kind,
        name: track.name,
        muted: track.muted,
        hidden: false,
        locked: false,
        // 外层轨道的音量和独奏在播放/导出时另算，内层不能再复制一份，否则会被乘两遍
        volume: 1,
        pan: 0,
        solo: false,
        // 轨道级音频处理跟着片段一起进复合片段：外层轨不再直接混这些片段
        audioFx: { ...track.audioFx },
        clips: [],
      };
      for (const c of picked) {
        const copy: Clip = JSON.parse(JSON.stringify(c));
        copy.trackId = inner.id;
        copy.start = Math.max(0, c.start - minStart);
        copy.transition = null;
        inner.clips.push(copy);
      }
      inner.clips.sort((a, b) => a.start - b.start);
      comp.tracks.push(inner);
    }
    if (!comp.tracks.length) return null;

    for (const track of project.tracks) track.clips = track.clips.filter((c) => !ids.has(c.id));
    project.compounds.push(comp);

    const target = host ?? ensureTrack("video");
    const compoundClip = makeClipBase("video", target.id);
    compoundClip.start = Math.max(0, minStart);
    compoundClip.duration = Math.max(0.1, maxEnd - minStart);
    compoundClip.compoundId = comp.id;
    compoundClip.volume = 1;
    insertSorted(target, compoundClip);
    soleSelect(compoundClip.id);
    return compoundClip;
  });
}

function compoundUsedElsewhere(id: string, exceptClipId: string): boolean {
  const scan = (tracks: Track[], skipId: string) =>
    tracks.some((t) => t.clips.some((c) => c.id !== skipId && c.compoundId === id));
  if (scan(project.tracks, exceptClipId)) return true;
  for (const comp of project.compounds) {
    if (comp.id === id) continue;
    if (scan(comp.tracks, "")) return true;
  }
  return false;
}

/** 拆开复合片段：内部片段按原来的相对位置铺回工程，原始 record 没有别的引用就删掉 */
export function dissolveCompound(clipId: string): boolean {
  const found = findClip(clipId);
  if (!found || found.track.locked) return false;
  const comp = compoundById(found.clip.compoundId);
  if (!comp) return false;
  const host = found.track;
  const compound = found.clip;
  // 变速、倒放和定格会改变内外时间轴映射，平铺无法无损表达，先保留复合结构。
  if (compound.freeze || compound.reverse || compound.speedKeys.length || Math.abs((compound.speed || 1) - 1) > 1e-6) return false;
  const anchor = compound.start - compound.sourceIn;
  const windowStart = compound.sourceIn;
  const windowEnd = compound.sourceIn + compound.duration;
  mutate(() => {
    const created: Clip[] = [];
    const restoredTracks: Track[] = [];
    for (const inner of comp.tracks) {
      const target: Track = {
        id: uid("trk"),
        kind: inner.kind,
        name: inner.name,
        muted: inner.muted,
        hidden: inner.hidden,
        locked: false,
        volume: inner.volume,
        pan: inner.pan,
        solo: inner.solo,
        audioFx: { ...inner.audioFx },
        clips: [],
      };
      restoredTracks.push(target);
      for (const c of inner.clips) {
        const from = Math.max(c.start, windowStart);
        const to = Math.min(c.start + c.duration, windowEnd);
        const visible = to - from;
        if (visible < 0.02) continue;
        const head = from - c.start;
        const tail = c.start + c.duration - to;
        const copy: Clip = JSON.parse(JSON.stringify(c));
        copy.id = uid("clip");
        copy.trackId = target.id;
        copy.start = Math.max(0, anchor + from);
        if (head > 0.001 || tail > 0.001) {
          if (head > 0.001) {
            if (!copy.freeze && !copy.reverse) copy.sourceIn += sourceOffset(c, head);
            copy.fadeIn = Math.max(0, c.fadeIn - head);
          }
          if (tail > 0.001) {
            if (!copy.freeze && copy.reverse) copy.sourceIn += clipSpan(c) - sourceOffset(c, c.duration - tail);
            copy.fadeOut = Math.max(0, Math.min(c.fadeOut - tail, visible));
          }
          resliceCurves(copy, clamp(head / c.duration, 0, 1), clamp((c.duration - tail) / c.duration, 0, 1), c.duration);
          copy.duration = Math.max(0.1, visible);
          copy.speed = averageSpeed(copy);
        }
        target.clips.push(copy);
        created.push(copy);
      }
      target.clips.sort((a, b) => a.start - b.start);
    }
    const hostIndex = project.tracks.findIndex((t) => t.id === host.id);
    if (hostIndex >= 0) project.tracks.splice(hostIndex, 0, ...restoredTracks);
    const idx = host.clips.findIndex((c) => c.id === clipId);
    if (idx >= 0) host.clips.splice(idx, 1);
    if (!compoundUsedElsewhere(comp.id, clipId)) {
      const ci = project.compounds.findIndex((c) => c.id === comp.id);
      if (ci >= 0) project.compounds.splice(ci, 1);
    }
    ui.selectedClipIds = created.map((c) => c.id);
    ui.selectedClipId = created[0]?.id ?? "";
  });
  return true;
}

/* ------------------------------------------------------------------ 标记点 */

export const sortedMarkers = computed(() => [...project.markers].sort((a, b) => a.time - b.time));

export function addMarker(time = ui.playhead, label = ""): Marker {
  return mutate(() => {
    const marker: Marker = {
      id: uid("mk"),
      time: clamp(Number.isFinite(time) ? time : 0, 0, Math.max(0, duration.value)),
      label: label.trim() || `标记 ${project.markers.length + 1}`,
    };
    project.markers.push(marker);
    ui.selectedMarkerId = marker.id;
    return marker;
  });
}

export function removeMarker(id: string) {
  const idx = project.markers.findIndex((m) => m.id === id);
  if (idx < 0) return;
  mutate(() => {
    project.markers.splice(idx, 1);
    if (ui.selectedMarkerId === id) ui.selectedMarkerId = "";
  });
}

export function renameMarker(id: string, label: string) {
  const marker = project.markers.find((m) => m.id === id);
  if (!marker) return;
  const next = label.trim();
  if (!next || next === marker.label) return;
  mutate(() => {
    marker.label = next;
  });
}

export function moveMarker(id: string, time: number) {
  const marker = project.markers.find((m) => m.id === id);
  if (!marker) return;
  const t = clamp(Number.isFinite(time) ? time : 0, 0, Math.max(0, duration.value));
  marker.time = t;
  project.updatedAt = Date.now();
}

/* ------------------------------------------------------------------ 分析结果（防抖 / 跟踪 / 自动构图） */

/** 写入分析结果或开关；整批只算一步撤销 */
export function setClipAnalysis(
  id: string,
  patch: Partial<
    Pick<
      Clip,
      "stabOn" | "stabStrength" | "stabPath" | "trackBox" | "trackPath" | "mosaicOn" | "mosaicStrength" | "wmPath"
    >
  >
) {
  const found = findClip(id);
  if (!found) return;
  mutate(() => {
    Object.assign(found.clip, patch);
  });
}

/** 批量替换关键帧（自动构图一次写 x/y/scale 三组），只算一步撤销 */
export function replaceKeyframes(id: string, map: KeyframeMap) {
  const found = findClip(id);
  if (!found) return;
  mutate(() => {
    for (const prop of Object.keys(map) as KeyedProp[]) {
      const list = map[prop];
      if (list && list.length) found.clip.keys[prop] = list.map((k) => ({ ...k }));
      else delete found.clip.keys[prop];
    }
  });
}

/** 素材时间反查片段内位置（正放/倒放都能查）；不在这一段用到的范围里返回 null */
export function localAtSource(clip: Clip, sourceTime: number): number | null {
  const from = sourceTimeAt(clip, 0);
  const to = sourceTimeAt(clip, clip.duration);
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  if (sourceTime < lo - 0.001 || sourceTime > hi + 0.001) return null;
  const increasing = to >= from;
  let a = 0;
  let b = clip.duration;
  for (let i = 0; i < 26; i++) {
    const m = (a + b) / 2;
    const s = sourceTimeAt(clip, m);
    if ((increasing && s < sourceTime) || (!increasing && s > sourceTime)) a = m;
    else b = m;
  }
  return clamp((a + b) / 2, 0, clip.duration);
}

/** 批量打标记：和已有标记几乎重合的不重复打，返回真正新增了几个 */
export function addMarkersAt(times: number[], label = "节拍"): number {
  const clean = times.filter((t) => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
  if (!clean.length) return 0;
  return mutate(() => {
    let added = 0;
    for (const t of clean) {
      if (project.markers.some((m) => Math.abs(m.time - t) < 0.02)) continue;
      project.markers.push({ id: uid("mk"), time: t, label: `${label} ${added + 1}` });
      added++;
    }
    project.markers.sort((a, b) => a.time - b.time);
    return added;
  });
}

/**
 * 在一段里按若干个「片段内秒数」各切一刀；升序逐个切，切点按绝对时间找当前落在里面的那段。
 * 整批只算一步撤销。
 */
export function splitClipAtLocals(id: string, locals: number[]): number {
  const found = findClip(id);
  if (!found || found.track.locked) return 0;
  const base = found.clip.start;
  const marks = locals
    .filter((t) => Number.isFinite(t) && t > 0.05 && t < found.clip.duration - 0.05)
    .sort((a, b) => a - b);
  if (!marks.length) return 0;
  let n = 0;
  const descendants = new Set([id]);
  mutate(() => {
    const track = found.track;
    for (const local of marks) {
      const at = base + local;
      const target = track.clips.find((c) => descendants.has(c.id) && at > c.start + 0.05 && at < c.start + c.duration - 0.05);
      if (!target) continue;
      const f = findClip(target.id);
      if (f && !f.track.locked) {
        const right = splitClipCore(f, at);
        if (right) {
          descendants.add(right.id);
          n++;
        }
      }
    }
  });
  return n;
}

/**
 * 删除静音段：先把静音区的首尾都切开，然后把完全落在静音区里的那几段波纹删除（本轨后面的片段前移）。
 * ranges 是片段内秒数区间；返回删掉的段数与省下的总时长。
 */
export function removeSilenceRanges(id: string, ranges: { start: number; end: number }[]): { removed: number; saved: number } {
  const found = findClip(id);
  if (!found || found.track.locked) return { removed: 0, saved: 0 };
  const base = found.clip.start;
  const clean = ranges
    .filter((r) => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end - r.start > 0.03)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(found.clip.duration, r.end) }))
    .filter((r) => r.end - r.start > 0.03);
  if (!clean.length) return { removed: 0, saved: 0 };
  let removed = 0;
  let saved = 0;
  const descendants = new Set([id]);
  mutate(() => {
    const track = found.track;
    const bounds = new Set<number>();
    for (const r of clean) {
      bounds.add(base + r.start);
      bounds.add(base + r.end);
    }
    for (const at of [...bounds].sort((a, b) => a - b)) {
      const target = track.clips.find((c) => descendants.has(c.id) && at > c.start + 0.05 && at < c.start + c.duration - 0.05);
      if (!target) continue;
      const f = findClip(target.id);
      if (f && !f.track.locked) {
        const right = splitClipCore(f, at);
        if (right) descendants.add(right.id);
      }
    }
    const dead = track.clips
      .filter((c) => descendants.has(c.id) && clean.some((r) => c.start >= base + r.start - 0.002 && c.start + c.duration <= base + r.end + 0.002))
      .sort((a, b) => a.start - b.start);
    for (const victim of dead) {
      const idx = track.clips.indexOf(victim);
      if (idx < 0) continue;
      track.clips.splice(idx, 1);
      removed++;
      saved += victim.duration;
      for (const c of track.clips) {
        if (c.start >= victim.start + 1e-6) c.start = Math.max(0, c.start - victim.duration);
      }
    }
    track.clips.sort((a, b) => a.start - b.start);
    if (removed) {
      ui.selectedClipIds = ui.selectedClipIds.filter((x) => track.clips.some((c) => c.id === x));
      if (ui.selectedClipId && !findClip(ui.selectedClipId)) ui.selectedClipId = ui.selectedClipIds[0] ?? "";
    }
  });
  return { removed, saved };
}

/* ------------------------------------------------------------------ 轨道 */

export function addTrack(kind: TrackKind) {
  mutate(() => {
    const track = makeTrack(kind);
    // 同类轨道挨着放
    const lastIdx = project.tracks.map((t) => t.kind).lastIndexOf(kind);
    project.tracks.splice(lastIdx + 1, 0, track);
  });
}

/**
 * 分离出来的音轨（人声/伴奏）用：新起一条带名字的音频轨，整段素材铺在 at 处。
 * 名字直接写在轨道头上，「人声 1」「伴奏 1」比「音频 3」好认。
 */
export function addNamedAudioClip(name: string, asset: MediaAsset, at: number): Clip {
  return mutate(() => {
    const track = makeTrack("audio");
    track.name = name;
    const lastIdx = project.tracks.map((t) => t.kind).lastIndexOf("audio");
    project.tracks.splice(lastIdx + 1, 0, track);
    const clip = makeClipBase("audio", track.id);
    clip.assetId = asset.id;
    clip.start = Math.max(0, Number.isFinite(at) ? at : 0);
    clip.duration = Math.max(0.1, asset.duration || 0.1);
    clip.volume = 1;
    track.clips.push(clip);
    return clip;
  });
}

export function removeTrack(id: string) {
  const idx = project.tracks.findIndex((t) => t.id === id);
  if (idx < 0) return;
  mutate(() => {
    const gone = project.tracks[idx];
    const goneIds = new Set(gone.clips.map((c) => c.id));
    ui.selectedClipIds = ui.selectedClipIds.filter((id) => !goneIds.has(id));
    ui.selectedClipId = ui.selectedClipIds[0] ?? "";
    project.tracks.splice(idx, 1);
  });
}

export function moveTrack(id: string, dir: -1 | 1) {
  const idx = project.tracks.findIndex((t) => t.id === id);
  const to = idx + dir;
  if (idx < 0 || to < 0 || to >= project.tracks.length) return;
  if (project.tracks[idx].kind !== project.tracks[to].kind) return;
  mutate(() => {
    const [t] = project.tracks.splice(idx, 1);
    project.tracks.splice(to, 0, t);
  });
}

export function patchTrack(id: string, patch: Partial<Track>) {
  const t = trackById(id);
  if (!t) return;
  Object.assign(t, patch);
  project.updatedAt = Date.now();
}

/**
 * 有没有轨道在独奏：只看顶层（复合片段内部的独奏不参与，避免嵌套里一按就让外面全哑）。
 * 有的话，没开独奏的顶层轨道全部静音，muted 的那条本身也不参与。
 */
export function soloActive(proj: Project = project): boolean {
  return proj.tracks.some((t) => t.kind !== "text" && t.solo && !t.muted && !t.hidden);
}

/* ------------------------------------------------------------------ 关键帧 */

export function setKeyframe(clipId: string, prop: KeyedProp, localTime: number, value?: number) {
  const found = findClip(clipId);
  if (!found) return;
  mutate(() => {
    const clip = found.clip;
    const list = clip.keys[prop] ?? [];
    const t = clamp(localTime, 0, Math.max(0, clip.duration));
    const hit = list.find((k) => Math.abs(k.t - t) < 1 / (project.fps * 2));
    const v = value ?? (hit ? hit.v : (clip[prop] as number));
    if (hit) hit.v = v;
    else list.push({ t, v, ease: "linear" });
    list.sort((a, b) => a.t - b.t);
    clip.keys[prop] = list;
    (clip as unknown as Record<string, number>)[prop] = v;
  });
}

export function removeKeyframe(clipId: string, prop: KeyedProp, localTime: number) {
  const found = findClip(clipId);
  if (!found) return;
  mutate(() => {
    const list = found.clip.keys[prop] ?? [];
    const idx = list.findIndex((k) => Math.abs(k.t - localTime) < 1 / (project.fps * 2));
    if (idx >= 0) list.splice(idx, 1);
    if (!list.length) delete found.clip.keys[prop];
    else found.clip.keys[prop] = list;
  });
}

export function setKeyEase(clipId: string, prop: KeyedProp, t: number, easeKind: Keyframe["ease"]) {
  const found = findClip(clipId);
  if (!found) return;
  const k = (found.clip.keys[prop] ?? []).find((x) => Math.abs(x.t - t) < 1 / (project.fps * 2));
  if (k) {
    k.ease = easeKind;
    // 切到自定义时先给一对默认手柄，面板上拖一下就有反应
    if (easeKind === "bezier" && !k.handle) k.handle = [...DEFAULT_EASE_HANDLE];
  }
}

/** 拖动自定义缓动的手柄；x 夹在 0~1，y 允许超出做回弹 */
export function setKeyHandle(clipId: string, prop: KeyedProp, t: number, handle: [number, number, number, number]) {
  const found = findClip(clipId);
  if (!found) return;
  const k = (found.clip.keys[prop] ?? []).find((x) => Math.abs(x.t - t) < 1 / (project.fps * 2));
  if (!k) return;
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  k.ease = "bezier";
  k.handle = [clamp01(handle[0]), Math.min(1.6, Math.max(-0.6, handle[1])), clamp01(handle[2]), Math.min(1.6, Math.max(-0.6, handle[3]))];
}

export function hasKeyAt(clip: Clip | null, prop: KeyedProp, localTime: number): boolean {
  if (!clip) return false;
  return (clip.keys[prop] ?? []).some((k) => Math.abs(k.t - localTime) < 1 / (project.fps * 2));
}

/** 当前片段在某属性上有没有关键帧（面板上打亮按钮用） */
export function keyCount(clip: Clip | null, prop: KeyedProp): number {
  return clip?.keys?.[prop]?.length ?? 0;
}

/* ------------------------------------------------------------------ 时间线辅助 */

/** 吸附：靠近播放头、标记、入出点或片段边缘时贴上去 */
export interface SnapHit {
  time: number;
  /** 吸到的那条线在哪一秒；没吸上等于原时间 */
  line: number;
  kind: "" | "origin" | "playhead" | "marker" | "range" | "clip";
}

export function snapTimeInfo(time: number, ignoreClipId: string | string[] = ""): SnapHit {
  const miss: SnapHit = { time, line: -1, kind: "" };
  if (!ui.snap) return miss;
  const ignore = new Set(
    Array.isArray(ignoreClipId) ? ignoreClipId : ignoreClipId ? [ignoreClipId] : []
  );
  const threshold = 6 / ui.zoom;
  const marks: { t: number; kind: SnapHit["kind"] }[] = [
    { t: 0, kind: "origin" },
    { t: ui.playhead, kind: "playhead" },
  ];
  if (ui.inPoint >= 0) marks.push({ t: ui.inPoint, kind: "range" });
  if (ui.outPoint >= 0) marks.push({ t: ui.outPoint, kind: "range" });
  for (const m of project.markers) marks.push({ t: m.time, kind: "marker" });
  for (const t of project.tracks) {
    for (const c of t.clips) {
      if (ignore.has(c.id)) continue;
      marks.push({ t: c.start, kind: "clip" }, { t: c.start + c.duration, kind: "clip" });
    }
  }
  let best = -1;
  let bestDist = threshold;
  let kind: SnapHit["kind"] = "";
  for (const m of marks) {
    const d = Math.abs(m.t - time);
    if (d < bestDist) {
      bestDist = d;
      best = m.t;
      kind = m.kind;
    }
  }
  if (best < 0) return miss;
  const t = Math.max(0, best);
  return { time: t, line: t, kind };
}

export function snapTime(time: number, ignoreClipId = ""): number {
  return snapTimeInfo(time, ignoreClipId).time;
}

export function seek(time: number) {
  const max = Math.max(0, duration.value);
  ui.playhead = clamp(Number.isFinite(time) ? time : 0, 0, max);
}

/** 入点/出点：只管导出范围，不动工程数据，所以不进撤销栈 */
export function setInPoint(time = ui.playhead) {
  const t = clamp(Number(time) || 0, 0, duration.value);
  ui.inPoint = t;
  if (ui.outPoint >= 0 && ui.outPoint <= t + 1e-6) ui.outPoint = -1;
}

export function setOutPoint(time = ui.playhead) {
  const t = clamp(Number(time) || 0, 0, duration.value);
  ui.outPoint = t;
  if (ui.inPoint >= 0 && ui.inPoint >= t - 1e-6) ui.inPoint = -1;
}

export function clearRange() {
  ui.inPoint = -1;
  ui.outPoint = -1;
}

export function nudge(frames: number) {
  seek(ui.playhead + frames / project.fps);
}

/* ------------------------------------------------------------------ 序列化 */

/** 两个相对方向的裁剪比例：各自 0~0.9，加起来也别把画面裁成负的 */
function clampCropPair(a: unknown, b: unknown): [number, number] {
  let x = clamp(Number(a) || 0, 0, 0.9);
  let y = clamp(Number(b) || 0, 0, 0.9);
  if (x + y > 0.9) {
    const k = 0.9 / (x + y);
    x *= k;
    y *= k;
  }
  return [x, y];
}

function normalizeMasks(raw: unknown): ClipMask[] {
  if (!Array.isArray(raw)) return [];
  const out: ClipMask[] = [];
  for (const m of raw as Partial<ClipMask>[]) {
    if (!m || !MASK_SHAPES.includes(m.shape as MaskShape)) continue;
    const shape = m.shape as MaskShape;
    const points: MaskPoint[] =
      shape === "path" || shape === "brush"
        ? (Array.isArray(m.points)
            ? m.points
                .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
                .slice(0, 128)
                .map((p) => ({ x: clamp(Number(p.x), -0.2, 1.2), y: clamp(Number(p.y), -0.2, 1.2) }))
            : [])
        : [];
    out.push({
      id: typeof m.id === "string" && m.id ? m.id : uid("msk"),
      shape,
      x: clamp(Number.isFinite(m.x) ? (m.x as number) : 0.5, -0.5, 1.5),
      y: clamp(Number.isFinite(m.y) ? (m.y as number) : 0.5, -0.5, 1.5),
      w: clamp(Number.isFinite(m.w) ? (m.w as number) : 0.6, 0.01, 2),
      h: clamp(Number.isFinite(m.h) ? (m.h as number) : 0.6, 0.01, 2),
      rotate: clamp(Number(m.rotate) || 0, -180, 180),
      feather: clamp(Number.isFinite(m.feather) ? (m.feather as number) : 0.08, 0, 1),
      expand: clamp(Number.isFinite(m.expand) ? (m.expand as number) : 0, -0.5, 0.5),
      inverted: !!m.inverted,
      op: m.op === "subtract" ? "subtract" : "add",
      points,
      brush: clamp(Number.isFinite(m.brush) ? (m.brush as number) : 0.06, 0.01, 0.5),
      keys: normalizeMaskKeys(m.keys),
    });
    if (out.length >= MAX_MASKS) break;
  }
  return out;
}

const MASK_KEY_PROPS: MaskKeyedProp[] = ["x", "y", "w", "h", "rotate", "feather", "expand"];

/** 蒙版关键帧的清洗：丢脏点、夹时间、排序；老工程没有这个字段就是空 */
function normalizeMaskKeys(raw: unknown): Partial<Record<MaskKeyedProp, Keyframe[]>> {
  const out: Partial<Record<MaskKeyedProp, Keyframe[]>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const prop of MASK_KEY_PROPS) {
    const list = (raw as Record<string, unknown>)[prop];
    if (!Array.isArray(list)) continue;
    const clean = list
      .filter((k) => k && Number.isFinite(Number((k as Keyframe).t)) && Number.isFinite(Number((k as Keyframe).v)))
      .map((k) => {
        const key = k as Keyframe;
        return { t: Math.max(0, Number(key.t)), v: Number(key.v), ease: key.ease ?? "linear" };
      })
      .sort((a, b) => a.t - b.t)
      .slice(0, 120);
    if (clean.length) out[prop] = clean;
  }
  return out;
}

function normalizeMosaicStrokes(raw: unknown): MosaicStroke[] {
  if (!Array.isArray(raw)) return [];
  const out: MosaicStroke[] = [];
  for (const s of raw as Partial<MosaicStroke>[]) {
    if (!s || !Array.isArray(s.points)) continue;
    const points: MaskPoint[] = s.points
      .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
      .slice(0, 256)
      .map((p) => ({ x: clamp(Number(p.x), -0.1, 1.1), y: clamp(Number(p.y), -0.1, 1.1) }));
    if (!points.length) continue;
    out.push({
      id: typeof s.id === "string" && s.id ? s.id : uid("mzk"),
      brush: clamp(Number.isFinite(s.brush) ? (s.brush as number) : 0.06, 0.01, 0.3),
      points,
    });
    if (out.length >= 40) break;
  }
  return out;
}

function normalizeGradeCurves(raw: Partial<GradeCurves> | undefined): GradeCurves {
  return {
    r: normalizeCurve(raw?.r, 0, 1),
    g: normalizeCurve(raw?.g, 0, 1),
    b: normalizeCurve(raw?.b, 0, 1),
    l: normalizeCurve(raw?.l, 0, 1),
  };
}

function normalizeHsl(raw: Partial<HslSecondary> | undefined): HslSecondary {
  return {
    on: !!raw?.on,
    hue: clamp(Number.isFinite(raw?.hue) ? (raw!.hue as number) : 30, 0, 360),
    range: clamp(Number.isFinite(raw?.range) ? (raw!.range as number) : 40, 2, 180),
    saturation: clamp(Number.isFinite(raw?.saturation) ? (raw!.saturation as number) : 0, -1, 1),
    luminance: clamp(Number.isFinite(raw?.luminance) ? (raw!.luminance as number) : 0, -1, 1),
  };
}

function normalizeClip(raw: Partial<Clip>, trackId: string, kind: TrackKind): Clip {
  const base = makeClipBase(kind, trackId);
  const clip: Clip = { ...base, ...raw, id: raw.id || base.id, trackId, kind };
  clip.keys = clip.keys && typeof clip.keys === "object" ? clip.keys : {};
  clip.speed = clamp(Number(clip.speed) || 1, 0.25, 4);
  clip.duration = Math.max(0.1, Number(clip.duration) || base.duration);
  clip.start = Math.max(0, Number(clip.start) || 0);
  clip.sourceIn = Math.max(0, Number(clip.sourceIn) || 0);
  clip.volume = clamp(Number.isFinite(clip.volume) ? clip.volume : 1, 0, 2);
  clip.opacity = clamp(Number.isFinite(clip.opacity) ? clip.opacity : 1, 0, 1);
  clip.scale = Number.isFinite(clip.scale) && (clip.scale as number) > 0 ? (clip.scale as number) : 1;
  clip.vignette = clamp(Number(clip.vignette) || 0, 0, 1);
  [clip.cropL, clip.cropR] = clampCropPair(clip.cropL, clip.cropR);
  [clip.cropT, clip.cropB] = clampCropPair(clip.cropT, clip.cropB);
  clip.radius = clamp(Number.isFinite(clip.radius) ? (clip.radius as number) : 0, 0, 0.5);
  clip.borderWidth = clamp(Number.isFinite(clip.borderWidth) ? (clip.borderWidth as number) : 0, 0, 40);
  clip.borderColor = /^#[0-9a-fA-F]{6}$/.test(clip.borderColor || "") ? clip.borderColor : "#ffffff";
  clip.blend = BLEND_MODES.some((b) => b.id === clip.blend) ? clip.blend : "normal";
  clip.maskKind = MASK_KINDS.includes(clip.maskKind) ? clip.maskKind : "none";
  clip.maskW = clamp(Number.isFinite(clip.maskW) ? clip.maskW : 0.7, 0.05, 1);
  clip.maskH = clamp(Number.isFinite(clip.maskH) ? clip.maskH : 0.7, 0.05, 1);
  clip.maskRotate = clamp(Number(clip.maskRotate) || 0, -180, 180);
  clip.maskFeather = clamp(Number.isFinite(clip.maskFeather) ? clip.maskFeather : 0.1, 0, 1);
  clip.freeze = !!clip.freeze && kind === "video";
  // 倒放只对视频轨有意义；定格和嵌套已经是「一张定死的画面/一段合成」，再倒也没东西可倒
  clip.reverse = !!clip.reverse && kind === "video" && !clip.freeze;
  clip.speedKeys = normalizeCurve(clip.speedKeys, 0.25, 4);
  clip.gainKeys = normalizeCurve(clip.gainKeys, 0, 2);
  clip.groupId = typeof clip.groupId === "string" ? clip.groupId : "";
  clip.compoundId = typeof clip.compoundId === "string" ? clip.compoundId : "";
  if (clip.compoundId) {
    // 嵌套片段本身没有素材，内容全在 compound 里；速度曲线会整体映射内部时间线
    clip.assetId = "";
    clip.freeze = false;
    clip.reverse = false;
  }
  clip.chromaOn = !!clip.chromaOn && kind === "video" && !clip.compoundId;
  clip.chromaColor = /^#[0-9a-fA-F]{6}$/.test(clip.chromaColor || "") ? clip.chromaColor : "#00ff00";
  clip.chromaSimilarity = clamp(Number.isFinite(clip.chromaSimilarity) ? clip.chromaSimilarity : 0.35, 0, 1);
  clip.chromaSmoothness = clamp(Number.isFinite(clip.chromaSmoothness) ? clip.chromaSmoothness : 0.12, 0, 1);
  clip.chromaSpill = clamp(Number.isFinite(clip.chromaSpill) ? clip.chromaSpill : 0.25, 0, 1);
  // 智能抠像与绿幕是两套算法，同时开只会互相打架：读老工程时以绿幕为准
  clip.autoMatte = !!clip.autoMatte && kind === "video" && !clip.compoundId && !clip.chromaOn;
  // AI 人像抠像比背景泛洪更强，但两者同时开只会互相覆盖；老工程里没有这个字段
  clip.aiMatte = !!clip.aiMatte && kind === "video" && !clip.compoundId && !clip.chromaOn && !clip.autoMatte;
  clip.matteTolerance = clamp(Number.isFinite(clip.matteTolerance) ? clip.matteTolerance : 0.35, 0, 1);
  clip.matteFeather = clamp(Number.isFinite(clip.matteFeather) ? clip.matteFeather : 0.25, 0, 1);
  clip.matteBg = MATTE_BGS.includes(clip.matteBg) ? clip.matteBg : "none";
  clip.matteColor = /^#[0-9a-fA-F]{6}$/.test(clip.matteColor || "") ? clip.matteColor : "#ffffff";
  clip.matteBlur = clamp(Number.isFinite(clip.matteBlur) ? clip.matteBlur : 16, 0, 60);
  // 防抖/跟踪/马赛克都作用于真实素材画面，复合片段与调整层没有可分析的源
  const motionOk = kind === "video" && !clip.compoundId && !clip.adjustment;
  clip.stabStrength = clamp(Number.isFinite(clip.stabStrength) ? clip.stabStrength : 0.8, 0, 1);
  clip.stabPath = normalizePath(clip.stabPath);
  clip.stabOn = !!clip.stabOn && motionOk && clip.stabPath.length > 1;
  const box = clip.trackBox;
  const bx = Number.isFinite(box?.x) ? (box.x as number) : DEFAULT_TRACK_BOX.x;
  const by = Number.isFinite(box?.y) ? (box.y as number) : DEFAULT_TRACK_BOX.y;
  clip.trackBox = {
    x: clamp(bx, 0, 1),
    y: clamp(by, 0, 1),
    w: clamp(Number.isFinite(box?.w) ? (box.w as number) : DEFAULT_TRACK_BOX.w, 0.02, 1),
    h: clamp(Number.isFinite(box?.h) ? (box.h as number) : DEFAULT_TRACK_BOX.h, 0.02, 1),
  };
  clip.trackPath = normalizePath(clip.trackPath);
  clip.mosaicOn = !!clip.mosaicOn && motionOk;
  clip.mosaicStrength = clamp(Number.isFinite(clip.mosaicStrength) ? clip.mosaicStrength : 0.4, 0, 1);
  clip.mosaicStrokes = motionOk ? normalizeMosaicStrokes(clip.mosaicStrokes) : [];
  // 美颜/美体/消除都作用在真实画面上；调整层、复合片段外层没有自己的源
  clip.beautySmooth = motionOk ? clamp(Number(clip.beautySmooth) || 0, 0, 1) : 0;
  clip.beautyWhite = motionOk ? clamp(Number(clip.beautyWhite) || 0, 0, 1) : 0;
  clip.beautyRosy = motionOk ? clamp(Number(clip.beautyRosy) || 0, 0, 1) : 0;
  clip.slimBody = motionOk ? clamp(Number(clip.slimBody) || 0, 0, 1) : 0;
  clip.longLegs = motionOk ? clamp(Number(clip.longLegs) || 0, 0, 1) : 0;
  clip.eraseStrokes = motionOk ? normalizeMosaicStrokes(clip.eraseStrokes) : [];
  // 去水印框和主体框一样按素材画面比例存，老工程没有这几项就落到右下角
  const wb = clip.wmBox;
  clip.wmBox = {
    x: clamp(Number.isFinite(wb?.x) ? (wb.x as number) : DEFAULT_WM_BOX.x, 0, 1),
    y: clamp(Number.isFinite(wb?.y) ? (wb.y as number) : DEFAULT_WM_BOX.y, 0, 1),
    w: clamp(Number.isFinite(wb?.w) ? (wb.w as number) : DEFAULT_WM_BOX.w, 0.01, 1),
    h: clamp(Number.isFinite(wb?.h) ? (wb.h as number) : DEFAULT_WM_BOX.h, 0.01, 1),
  };
  clip.wmPath = normalizePath(clip.wmPath);
  clip.wmOn = !!clip.wmOn && motionOk;
  clip.wmMode = WM_MODES.includes(clip.wmMode) ? clip.wmMode : "blur";
  clip.wmStrength = clamp(Number.isFinite(clip.wmStrength) ? clip.wmStrength : 0.5, 0, 1);
  clip.maskX = clamp(Number.isFinite(clip.maskX) ? clip.maskX : 0, -0.5, 0.5);
  clip.maskY = clamp(Number.isFinite(clip.maskY) ? clip.maskY : 0, -0.5, 0.5);
  // 声音已经分离到音频轨的标记只对视频片段有意义
  clip.audioDetached = !!clip.audioDetached && kind === "video";
  // 降噪 / EQ / 压缩 / 响度归一化走同一套参数归一（audio/chain.ts），文字层没有声音
  const fx = kind === "text" ? defaultAudioFx() : clipAudioFx(clip);
  clip.denoise = fx.denoise;
  clip.normalize = fx.normalize;
  clip.normTarget = fx.normalizeTarget;
  clip.eq = fx.eq;
  clip.compOn = fx.compOn;
  clip.compThreshold = fx.compThreshold;
  clip.compRatio = fx.compRatio;
  clip.compAttack = fx.compAttack;
  clip.compRelease = fx.compRelease;
  clip.eqLow = fx.eqLow;
  clip.eqMid = fx.eqMid;
  clip.eqHigh = fx.eqHigh;
  if (clip.speedKeys.length) clip.speed = clamp(averageSpeed(clip), 0.25, 4);
  clip.brightness = Number(clip.brightness) || 0;
  clip.contrast = Number(clip.contrast) || 0;
  clip.saturation = Number(clip.saturation) || 0;
  clip.hue = Number(clip.hue) || 0;
  clip.temperature = clamp(Number(clip.temperature) || 0, -1, 1);
  clip.tint = clamp(Number(clip.tint) || 0, -1, 1);
  clip.sharpen = clamp(Number(clip.sharpen) || 0, 0, 1);
  clip.blur = Math.max(0, Number(clip.blur) || 0);
  clip.fit = clip.fit === "cover" ? "cover" : "contain";
  // 特效只对视频/图片（含复合片段）有意义；文字层有自己的进出场动画，音频没有画面
  const seenEffects = new Set<string>();
  clip.effects = Array.isArray(clip.effects)
    ? (clip.effects as Partial<ClipEffect>[])
        .filter((e) => {
          if (!e || !EFFECT_KINDS.includes(e.type as EffectKind) || seenEffects.has(e.type as string)) return false;
          seenEffects.add(e.type as string);
          return true;
        })
        .slice(0, MAX_EFFECTS)
        .map((e) => ({ type: e.type as EffectKind, amount: clamp(Number(e.amount) || 0.5, 0.05, 1) }))
    : [];
  if (kind !== "video") clip.effects = [];
  if (kind === "text") {
    // 形状层与文字共用文字轨和同一套变换/关键帧/转场，只是没有文字内容
    clip.shape = normalizeShape(clip.shape) ?? undefined;
    if (clip.shape) {
      delete clip.text;
      clip.sticker = false;
    } else {
      delete clip.shape;
      clip.text = { ...DEFAULT_TEXT, ...(clip.text ?? {}) };
      clip.text.gradientOn = !!clip.text.gradientOn;
      clip.text.glowSize = clamp(Number(clip.text.glowSize) || 0, 0, 48);
      clip.text.depth = clamp(Number(clip.text.depth) || 0, 0, 24);
    }
    clip.textAnim = { ...DEFAULT_TEXT_ANIM, ...(clip.textAnim ?? {}) };
  } else {
    delete clip.text;
    delete clip.shape;
    delete clip.textAnim;
    clip.sticker = false;
  }
  if (clip.transition && (!clip.transition.type || clip.transition.type === "none")) clip.transition = null;
  if (clip.transition) clip.transition.duration = clamp(Number(clip.transition.duration) || 0.6, 0.1, MAX_TRANSITION);

  // 多蒙版 / LUT / 调色曲线 / HSL 二级调色：老工程没有这些字段，补默认值
  clip.masks = normalizeMasks(clip.masks);
  // 蒙版跟随主体是后加的能力，老工程读进来默认关
  clip.maskTrack = !!clip.maskTrack && clip.masks.length > 0;
  clip.lut = typeof clip.lut === "string" ? clip.lut : "";
  clip.lutMix = clamp(Number.isFinite(clip.lutMix) ? clip.lutMix : 1, 0, 1);
  clip.curves = normalizeGradeCurves(clip.curves);
  clip.hsl = normalizeHsl(clip.hsl);
  // 调整层是「没有素材的视频片段」，它只带调色参数，画面全靠下面几层垫出来
  clip.adjustment = !!clip.adjustment && kind === "video";
  if (clip.adjustment) {
    clip.assetId = "";
    clip.compoundId = "";
    clip.freeze = false;
    clip.reverse = false;
    clip.speedKeys = [];
    clip.chromaOn = false;
    clip.autoMatte = false;
    clip.aiMatte = false;
    clip.stabOn = false;
    clip.stabPath = [];
    clip.trackPath = [];
    clip.mosaicOn = false;
    clip.mosaicStrokes = [];
    clip.beautySmooth = 0;
    clip.beautyWhite = 0;
    clip.beautyRosy = 0;
    clip.slimBody = 0;
    clip.longLegs = 0;
    clip.eraseStrokes = [];
    clip.wmOn = false;
    clip.wmPath = [];
    clip.effects = [];
    clip.masks = [];
    clip.blend = "normal";
    clip.fit = "contain";
    clip.audioDetached = true;
  }
  // 补帧只对视频轨有意义；复合片段内部在各自时间轴上补，不在这一层重复
  clip.smooth = !!clip.smooth && kind === "video" && !clip.compoundId;
  // 进出场动画只作用于真实画面；文字层有自己的 textAnim，调整层没有画面
  const animOk = kind === "video" && !clip.adjustment;
  clip.animIn = animOk && CLIP_ANIM_IDS.has(clip.animIn) ? clip.animIn : "none";
  clip.animOut = animOk && CLIP_ANIM_IDS.has(clip.animOut) ? clip.animOut : "none";
  clip.animDuration = clamp(Number.isFinite(clip.animDuration) ? clip.animDuration : 0.4, 0.1, 2);
  // 变声只对带声音的片段有意义；复合片段的声音来自内部各轨，不在这里二次处理
  clip.voice =
    kind !== "text" && !clip.adjustment && !clip.compoundId && VOICES.some((v) => v.id === clip.voice)
      ? clip.voice
      : "";
  // 多机位只挂在顶层真实视频片段上；组是否存在由 pruneMulticamRefs 统一清理
  const mc = clip.multicam;
  if (
    mc &&
    kind === "video" &&
    clip.assetId &&
    !clip.compoundId &&
    !clip.adjustment &&
    typeof mc.groupId === "string" &&
    mc.groupId &&
    Number.isInteger(mc.angle) &&
    mc.angle >= 0
  ) {
    clip.multicam = { groupId: mc.groupId, angle: mc.angle };
  } else {
    delete clip.multicam;
  }
  return clip;
}

function normalizeTracks(raw: Track[] | undefined, fallback = true): Track[] {
  if (!Array.isArray(raw) || !raw.length) return fallback ? createProject().tracks : [];
  return raw
    .filter((t) => t && (t.kind === "video" || t.kind === "audio" || t.kind === "text"))
    .map((t) => ({
      id: t.id || uid("trk"),
      kind: t.kind,
      name: t.name || (t.kind === "video" ? "视频" : t.kind === "audio" ? "音频" : "文字"),
      muted: !!t.muted,
      hidden: !!t.hidden,
      locked: !!t.locked,
      volume: clamp(Number.isFinite(t.volume) ? t.volume : 1, 0, 2),
      pan: clamp(Number.isFinite(t.pan) ? (t.pan as number) : 0, -1, 1),
      solo: !!t.solo,
      audioFx: normalizeAudioFx(t.audioFx),
      clips: (Array.isArray(t.clips) ? t.clips : [])
        .map((c) => normalizeClip(c, t.id, t.kind))
        .sort((a, b) => a.start - b.start),
    }));
}

const COLOR_RE = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function normalizeShapePoint(raw: Partial<ShapePoint> | undefined): ShapePoint | null {
  if (!raw) return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
}

function normalizeShape(raw: Partial<ShapeStyle> | undefined): ShapeStyle | null {
  if (!raw || !SHAPE_KINDS.includes(raw.kind as ShapeKind)) return null;
  const kind = raw.kind as ShapeKind;
  const points = Array.isArray(raw.points)
    ? (raw.points.map(normalizeShapePoint).filter(Boolean) as ShapePoint[]).slice(0, MAX_SHAPE_POINTS)
    : [];
  const fallback = defaultShape(kind);
  return {
    kind,
    w: clamp(Number.isFinite(raw.w) ? (raw.w as number) : fallback.w, 0.02, 1),
    h: clamp(Number.isFinite(raw.h) ? (raw.h as number) : fallback.h, 0.02, 1),
    fill: COLOR_RE.test(raw.fill || "") ? (raw.fill as string) : "",
    stroke: COLOR_RE.test(raw.stroke || "") ? (raw.stroke as string) : fallback.stroke,
    strokeWidth: clamp(Number.isFinite(raw.strokeWidth) ? (raw.strokeWidth as number) : fallback.strokeWidth, 0, 80),
    radius: clamp(Number.isFinite(raw.radius) ? (raw.radius as number) : fallback.radius, 0, 0.5),
    dash: clamp(Number.isFinite(raw.dash) ? (raw.dash as number) : 0, 0, 120),
    head: clamp(Number.isFinite(raw.head) ? (raw.head as number) : fallback.head, 0, 160),
    curve: clamp(Number.isFinite(raw.curve) ? (raw.curve as number) : 0, -1, 1),
    close: !!raw.close,
    points: points.length ? points : fallback.points.map((p) => ({ ...p })),
  };
}

function normalizeMulticamGroups(raw: MulticamGroup[] | undefined): MulticamGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: MulticamGroup[] = [];
  const seen = new Set<string>();
  for (const g of raw) {
    if (!g || typeof g.id !== "string" || !g.id || seen.has(g.id)) continue;
    seen.add(g.id);
    const cuts: MulticamCut[] = [];
    for (const cut of Array.isArray(g.cuts) ? g.cuts : []) {
      const time = Number(cut?.time);
      const angle = Number(cut?.angle);
      if (!Number.isFinite(time) || time < 0 || !Number.isInteger(angle) || angle < 0) continue;
      if (cuts.length && Math.abs(cuts[cuts.length - 1].time - time) < 0.01) continue;
      cuts.push({ time, angle });
    }
    cuts.sort((a, b) => a.time - b.time);
    out.push({
      id: g.id,
      name: typeof g.name === "string" && g.name.trim() ? g.name.trim().slice(0, 40) : `多机位 ${out.length + 1}`,
      cuts,
    });
  }
  return out;
}

/** 组没了或点没了的引用一律抹掉；复合片段内部的片段不参与顶层多机位 */
function pruneMulticamRefs(tracks: Track[], groups: MulticamGroup[], insideCompound = false) {
  const ids = new Set(groups.map((g) => g.id));
  for (const t of tracks) {
    for (const c of t.clips) {
      if (!c.multicam) continue;
      if (insideCompound || !ids.has(c.multicam.groupId)) delete c.multicam;
    }
  }
}

function normalizeMarkers(raw: Marker[] | undefined): Marker[] {
  if (!Array.isArray(raw)) return [];
  const out: Marker[] = [];
  for (const m of raw) {
    if (!m) continue;
    const time = Number(m.time);
    if (!Number.isFinite(time) || time < 0) continue;
    out.push({
      id: m.id || uid("mk"),
      time,
      label: typeof m.label === "string" && m.label.trim() ? m.label.trim().slice(0, 40) : `标记 ${out.length + 1}`,
    });
  }
  // 同一时刻只留一个，免得标尺上叠成一根粗线
  const seen = new Set<number>();
  return out
    .sort((a, b) => a.time - b.time)
    .filter((m) => {
      const t = Math.round(m.time * 1000) / 1000;
      if (seen.has(t)) return false;
      seen.add(t);
      return true;
    });
}

function normalizeDucking(raw: Partial<Ducking> | undefined): Ducking {
  return {
    enabled: !!raw?.enabled,
    amount: clamp(Number.isFinite(raw?.amount) ? (raw!.amount as number) : 0.35, 0, 1),
    ramp: clamp(Number.isFinite(raw?.ramp) ? (raw!.ramp as number) : 0.35, 0.02, 3),
  };
}

function normalizeCompounds(raw: Compound[] | undefined): Compound[] {
  if (!Array.isArray(raw)) return [];
  const out: Compound[] = [];
  for (const c of raw) {
    if (!c || !c.id) continue;
    out.push({
      id: c.id,
      name: typeof c.name === "string" && c.name.trim() ? c.name.trim() : "复合片段",
      width: clamp(Number(c.width) || 1920, 16, 8192),
      height: clamp(Number(c.height) || 1080, 16, 8192),
      fps: clamp(Number(c.fps) || 30, 10, 120),
      // 复合片段里没轨道就是空的，别给它补默认三条轨
      tracks: normalizeTracks(c.tracks, false),
      createdAt: Number(c.createdAt) || Date.now(),
    });
  }
  return out;
}

/**
 * 组里还在的机位才算数：删掉的片段对应的切点一起丢掉，
 * 没切过的组按最早那一路补第一刀，保证组开头就有一路在播。
 */
function finalizeMulticamGroups(tracks: Track[], groups: MulticamGroup[]): MulticamGroup[] {
  const byGroup = new Map<string, Clip[]>();
  for (const t of tracks) {
    for (const c of t.clips) {
      if (!c.multicam) continue;
      const list = byGroup.get(c.multicam.groupId) ?? [];
      list.push(c);
      byGroup.set(c.multicam.groupId, list);
    }
  }
  const out: MulticamGroup[] = [];
  for (const g of groups) {
    const clips = (byGroup.get(g.id) ?? []).sort((a, b) => a.start - b.start);
    if (!clips.length) continue;
    const angles = new Set(clips.map((c) => c.multicam!.angle));
    let cuts = g.cuts.filter((c) => angles.has(c.angle));
    const first = clips[0];
    if (!cuts.some((c) => c.time <= first.start + 1e-6)) {
      cuts.unshift({ time: first.start, angle: first.multicam!.angle });
    }
    cuts.sort((a, b) => a.time - b.time);
    out.push({ ...g, cuts });
  }
  return out;
}

/** 嵌套引用指向一个不存在的 compound 时把 compoundId 抹掉，免得渲染/导出时一直找不到内容 */
function pruneCompoundRefs(tracks: Track[], compounds: Compound[], seen = new Set<string>()) {
  const ids = new Set(compounds.map((c) => c.id));
  for (const t of tracks) {
    for (const c of t.clips) {
      if (c.compoundId && !ids.has(c.compoundId)) {
        c.compoundId = "";
      }
    }
  }
  // 每个复合片段只往下走一次：否则会反复遍历整张 compounds 表，工程里只要有嵌套就无限递归
  for (const c of compounds) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    pruneCompoundRefs(c.tracks, compounds, seen);
  }
}

export function normalizeProject(raw: Partial<Project>): Project {
  const base = createProject(raw.name || "未命名剪辑");
  const compounds = normalizeCompounds(raw.compounds);
  const tracks = normalizeTracks(raw.tracks);
  pruneCompoundRefs(tracks, compounds);
  const normalizedGroups = normalizeMulticamGroups(raw.multicamGroups);
  pruneMulticamRefs(tracks, normalizedGroups);
  for (const c of compounds) pruneMulticamRefs(c.tracks, normalizedGroups, true);
  const multicamGroups = finalizeMulticamGroups(tracks, normalizedGroups);
  return {
    ...base,
    ...raw,
    version: PROJECT_VERSION,
    width: Number(raw.width) || base.width,
    height: Number(raw.height) || base.height,
    fps: clamp(Number(raw.fps) || base.fps, 10, 120),
    background: raw.background || "#000000",
    backgroundFill: raw.backgroundFill === "blur" ? "blur" : "color",
    backgroundBlur: Number.isFinite(raw.backgroundBlur) ? clamp(raw.backgroundBlur as number, 0, 60) : 24,
    autoCrossfade: raw.autoCrossfade !== false,
    tracks,
    markers: normalizeMarkers(raw.markers),
    ducking: normalizeDucking(raw.ducking),
    compounds,
    multicamGroups,
    createdAt: Number(raw.createdAt) || base.createdAt,
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export function loadProject(raw: Partial<Project>) {
  const next = normalizeProject(raw);
  undoStack.length = 0;
  redoStack.length = 0;
  syncDepth();
  pending = null;
  project.version = next.version;
  project.name = next.name;
  project.width = next.width;
  project.height = next.height;
  project.fps = next.fps;
  project.background = next.background;
  project.backgroundFill = next.backgroundFill;
  project.backgroundBlur = next.backgroundBlur;
  project.autoCrossfade = next.autoCrossfade;
  project.createdAt = next.createdAt;
  project.updatedAt = next.updatedAt;
  project.tracks.splice(0, project.tracks.length, ...next.tracks);
  project.markers.splice(0, project.markers.length, ...next.markers);
  project.ducking = next.ducking;
  project.compounds.splice(0, project.compounds.length, ...next.compounds);
  project.multicamGroups.splice(0, project.multicamGroups.length, ...next.multicamGroups);
  ui.selectedClipId = "";
  ui.selectedClipIds = [];
  ui.selectedMarkerId = "";
  ui.selectedAssetId = "";
  ui.playhead = 0;
}

export function serialize(): string {
  // 只读不写：改 updatedAt 会被深监听当成一次编辑，存盘后马上又变「未保存」，
  // 自动存档每写一次还会再触发下一次，自己把自己续上。
  return JSON.stringify(project, null, 2);
}

/** 工程里引用到的素材 id（嵌在复合片段里的也算） */
export function usedAssetIds(): string[] {
  const ids = new Set<string>();
  forEachClipDeep((c) => {
    if (c.assetId) ids.add(c.assetId);
  });
  return [...ids];
}

/** 给外部（时间线）用的峰值桶数 */
export { PEAK_BUCKETS };
