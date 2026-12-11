/**
 * 画面分析：防抖位移估计、主体跟踪、自动构图。
 *
 * 这些都在本机算，不走后端：用一个隐藏的 <video> 沿片段均匀取十几帧,
 * 缩到 320 宽后做灰度块匹配（SAD）。精度够用、速度可接受，一次分析通常半秒到两秒。
 * 结果存成归一化轨迹（见 analysis/path.ts），预览和导出共用同一份，所以稳定/马赛克跟着画面逐帧走。
 *
 * 已知限制：只估计平移，不处理旋转与缩放；主体被完全遮挡时会保持上一次的位置。
 */
import type { Clip, KeyframeMap, MediaAsset, MotionPoint, TrackBox } from "../types";
import { clipSpan, sourceTimeAt } from "../project";
import { fitScale } from "../render/composite";

const FRAME_W = 320;
const MAX_FRAMES = 32;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function previewUrl(asset: MediaAsset): string {
  return asset.proxyState === "ready" && asset.proxyUrl ? asset.proxyUrl : asset.url;
}

export function waitEvent(el: HTMLMediaElement, name: string, timeout = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等 ${name} 超时`));
    }, timeout);
    const ok = () => {
      cleanup();
      resolve();
    };
    const bad = () => {
      cleanup();
      reject(new Error("视频解不出来"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(name, ok);
      el.removeEventListener("error", bad);
    };
    el.addEventListener(name, ok, { once: true });
    el.addEventListener("error", bad, { once: true });
  });
}

export function seekTo(el: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("定位超时"));
    }, 6000);
    const ok = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener("seeked", ok);
    };
    el.addEventListener("seeked", ok, { once: true });
    el.currentTime = Math.max(0, time);
  });
}

export interface GrayFrame {
  /** 灰度 0~255，长度 w*h */
  data: Float32Array;
  w: number;
  h: number;
}

/** 沿给定素材时间取一串缩小的灰度帧；失败返回空数组 */
async function grabFrames(asset: MediaAsset, times: number[]): Promise<GrayFrame[]> {
  const url = previewUrl(asset);
  if (!url || !times.length) return [];
  const el = document.createElement("video");
  el.preload = "auto";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  const out: GrayFrame[] = [];
  const canvas = document.createElement("canvas");
  try {
    await waitEvent(el, "loadeddata");
    const vw = el.videoWidth;
    const vh = el.videoHeight;
    if (!vw || !vh) return [];
    const w = FRAME_W;
    const h = Math.max(2, Math.round((vh / vw) * FRAME_W));
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return [];
    for (const t of times) {
      try {
        await seekTo(el, Math.max(0, Math.min(t, Math.max(0, (el.duration || t) - 0.03))));
      } catch {
        continue;
      }
      ctx.drawImage(el, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      const d = img.data;
      const gray = new Float32Array(w * h);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        gray[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      }
      out.push({ data: gray, w, h });
    }
  } catch {
    // 解码不了就给调用方一个空结果，界面上提示换素材
  } finally {
    el.removeAttribute("src");
    el.load();
  }
  return out;
}

/** 相邻两帧的平移：cur 相对 prev 的画面位移（像素，按缩小后的帧宽算） */
function estimateShift(prev: GrayFrame, cur: GrayFrame, maxShift: number): { dx: number; dy: number } {
  const { w, h } = prev;
  // 边界留够最大位移，避免按到数组外面拿到 undefined 变成 NaN
  const margin = maxShift + 4;
  const sad = (dx: number, dy: number, step: number) => {
    let sum = 0;
    let n = 0;
    for (let y = margin; y < h - margin; y += step) {
      const ay = y * w;
      const by = (y + dy) * w;
      for (let x = margin; x < w - margin; x += step) {
        sum += Math.abs(prev.data[ay + x] - cur.data[by + x + dx]);
        n++;
      }
    }
    return n ? sum / n : Number.POSITIVE_INFINITY;
  };
  let bestX = 0;
  let bestY = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let dy = -maxShift; dy <= maxShift; dy += 3) {
    for (let dx = -maxShift; dx <= maxShift; dx += 3) {
      const v = sad(dx, dy, 3);
      if (v < best) {
        best = v;
        bestX = dx;
        bestY = dy;
      }
    }
  }
  for (let dy = bestY - 2; dy <= bestY + 2; dy++) {
    for (let dx = bestX - 2; dx <= bestX + 2; dx++) {
      if (Math.abs(dx) > maxShift || Math.abs(dy) > maxShift) continue;
      if (dx === bestX && dy === bestY) continue;
      const v = sad(dx, dy, 2);
      if (v < best) {
        best = v;
        bestX = dx;
        bestY = dy;
      }
    }
  }
  return { dx: bestX, dy: bestY };
}

export interface StabResult {
  path: MotionPoint[];
  frames: number;
}

/**
 * 防抖分析：先按相邻帧估出累积抖动轨迹，再和一条平滑轨迹相减，得到每帧要反向补多少。
 * 减掉第一帧的补偿量，避免一开播画面整体跳一下。
 */
export async function analyzeStabilize(clip: Clip, asset: MediaAsset): Promise<StabResult | null> {
  const span = clipSpan(clip);
  if (clip.duration < 0.4 || span <= 0) return null;
  const count = clamp(Math.round(clip.duration * 4), 8, MAX_FRAMES);
  const locals: number[] = [];
  for (let i = 0; i < count; i++) locals.push((clip.duration * i) / (count - 1));
  const times = locals.map((t) => sourceTimeAt(clip, t));
  const frames = await grabFrames(asset, times);
  if (frames.length < 3) return null;
  const maxShift = Math.max(4, Math.round(frames[0].w * 0.05));
  const tx: number[] = [0];
  const ty: number[] = [0];
  for (let i = 1; i < frames.length; i++) {
    const s = estimateShift(frames[i - 1], frames[i], maxShift);
    tx.push(tx[i - 1] + s.dx);
    ty.push(ty[i - 1] + s.dy);
  }
  const radius = Math.min(6, Math.floor(frames.length / 3));
  const smooth = (arr: number[]) =>
    arr.map((_, i) => {
      let sum = 0;
      let n = 0;
      for (let k = Math.max(0, i - radius); k <= Math.min(arr.length - 1, i + radius); k++) {
        sum += arr[k];
        n++;
      }
      return sum / Math.max(1, n);
    });
  const sx = smooth(tx);
  const sy = smooth(ty);
  const { w, h } = frames[0];
  const path: MotionPoint[] = tx.map((_, i) => ({
    t: count > 1 ? i / (count - 1) : 0,
    x: (sx[i] - tx[i]) / w,
    y: (sy[i] - ty[i]) / h,
  }));
  const x0 = path[0].x;
  const y0 = path[0].y;
  for (const p of path) {
    p.x -= x0;
    p.y -= y0;
  }
  return { path, frames: frames.length };
}

/** 在目标帧里找模板最像的位置；返回中心（像素） */
function matchTemplate(tpl: Float32Array, tw: number, th: number, frame: GrayFrame, cx: number, cy: number, radius: number) {
  const { w, h, data } = frame;
  const step = Math.max(1, Math.round(Math.min(tw, th) / 24));
  const score = (ox: number, oy: number) => {
    let sum = 0;
    let n = 0;
    for (let y = 0; y < th; y += step) {
      const fy = oy + y;
      if (fy < 0 || fy >= h) continue;
      for (let x = 0; x < tw; x += step) {
        const fx = ox + x;
        if (fx < 0 || fx >= w) continue;
        sum += Math.abs(tpl[y * tw + x] - data[fy * w + fx]);
        n++;
      }
    }
    return n ? sum / n : Number.POSITIVE_INFINITY;
  };
  let bestX = cx;
  let bestY = cy;
  let best = score(cx - tw / 2, cy - th / 2);
  for (let dy = -radius; dy <= radius; dy += 2) {
    for (let dx = -radius; dx <= radius; dx += 2) {
      const v = score(cx + dx - tw / 2, cy + dy - th / 2);
      if (v < best) {
        best = v;
        bestX = cx + dx;
        bestY = cy + dy;
      }
    }
  }
  return { x: bestX, y: bestY, score: best };
}

export interface TrackResult {
  path: MotionPoint[];
  frames: number;
}

/**
 * 主体跟踪：第一帧按主体框抠出模板，之后每帧在上一次位置附近搜最像的一块。
 * 只做平移搜索，模板不更新——更新模板会让跟丢时越跑越偏。
 */
export async function analyzeTrack(clip: Clip, asset: MediaAsset, box: TrackBox): Promise<TrackResult | null> {
  const span = clipSpan(clip);
  if (clip.duration < 0.3 || span <= 0) return null;
  const count = clamp(Math.round(clip.duration * 5), 8, 28);
  const locals: number[] = [];
  for (let i = 0; i < count; i++) locals.push((clip.duration * i) / (count - 1));
  const frames = await grabFrames(asset, locals.map((t) => sourceTimeAt(clip, t)));
  if (frames.length < 2) return null;
  const first = frames[0];
  const { w, h } = first;
  const tw = clamp(Math.round(box.w * w), 8, w);
  const th = clamp(Math.round(box.h * h), 8, h);
  const ox = clamp(Math.round(box.x * w - tw / 2), 0, Math.max(0, w - tw));
  const oy = clamp(Math.round(box.y * h - th / 2), 0, Math.max(0, h - th));
  const tpl = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) tpl[y * tw + x] = first.data[(oy + y) * w + ox + x];
  }
  const path: MotionPoint[] = [{ t: 0, x: (ox + tw / 2) / w, y: (oy + th / 2) / h }];
  let cx = ox + tw / 2;
  let cy = oy + th / 2;
  const radius = Math.max(6, Math.round(Math.min(tw, th) * 0.45));
  for (let i = 1; i < frames.length; i++) {
    const hit = matchTemplate(tpl, tw, th, frames[i], cx, cy, radius);
    // score 是平均绝对差（越小越像）：差得太远就保持上一次的位置，别跟着跳到画面另一头
    if (hit.score < 70) {
      cx = clamp(hit.x, tw / 2, w - tw / 2);
      cy = clamp(hit.y, th / 2, h - th / 2);
    }
    path.push({ t: count > 1 ? i / (count - 1) : 0, x: cx / w, y: cy / h });
  }
  return { path, frames: frames.length };
}

/**
 * 自动构图：按主体轨迹把主体钉在画面中央，并放大到主体高度约占画面 60%。
 * 生成的 x/y/scale 关键帧和手动打的关键帧是同一套数据，之后还能继续微调。
 */
export function autoFrameKeys(
  clip: Clip,
  asset: MediaAsset | undefined,
  box: TrackBox,
  path: MotionPoint[],
  W: number,
  H: number
): KeyframeMap {
  const sw = Math.max(1, asset?.width || W);
  const sh = Math.max(1, asset?.height || H);
  const l = clamp(clip.cropL, 0, 1);
  const t = clamp(clip.cropT, 0, 1);
  const r = clamp(clip.cropR, 0, 1);
  const b = clamp(clip.cropB, 0, 1);
  const cw = Math.max(1, sw * (1 - l - r));
  const ch = Math.max(1, sh * (1 - t - b));
  // fitScale 传 scale=1，得到「素材像素 → 画布像素」的基准倍率
  const base = fitScale(clip, W, H, cw, ch, 1);
  const bh = Math.max(1, box.h * sh);
  const desired = (H * 0.6) / bh;
  const scale = clamp(desired / Math.max(0.0001, base), 0.05, 8);
  const points =
    path.length >= 2
      ? path
      : [{ t: 0, x: box.x, y: box.y }, { t: 1, x: box.x, y: box.y }];
  const xs = points.map((p) => {
    const localX = p.x * sw - sw * l - cw / 2;
    return { t: p.t * clip.duration, v: clamp(0.5 - (localX * base * scale) / W, -0.5, 1.5), ease: "ease" as const };
  });
  const ys = points.map((p) => {
    const localY = p.y * sh - sh * t - ch / 2;
    return { t: p.t * clip.duration, v: clamp(0.5 - (localY * base * scale) / H, -0.5, 1.5), ease: "ease" as const };
  });
  const ss = points.map((p) => ({ t: p.t * clip.duration, v: scale, ease: "ease" as const }));
  return { x: xs, y: ys, scale: ss };
}
