/**
 * 美颜 / 美体（本机近似版）。
 *
 * 没有分割模型可用，皮肤靠 YCbCr 肤色阈值找（再叠一层 RGB 辅助条件减少误判），
 * 磨皮是「把画面模糊一份、只往皮肤区域里贴」，美白/红润是同样的蒙版上色。
 * 美体用几何重采样：瘦身把中间区域往中心压、两边不动；长腿在胯部切开，上段略压、下段拉长。
 *
 * 所以：
 * - 逆光、深肤色、大面积肤色背景（木头、沙漠）识别会打折；
 * - 瘦身压得太狠时背景直线会跟着弯，长腿切点不是胯部时接缝会比较明显；
 * - 好处是逐帧纯本地算，预览和导出同一套结果，不依赖任何外部服务。
 */
import type { Clip } from "../types";

const BEAUTY_MAX = 960;
const BEAUTY_CACHE_LIMIT = 6;

interface CacheEntry {
  canvas: HTMLCanvasElement;
  sig: string;
}

const cache = new Map<string, CacheEntry>();
const scratchPool = new Map<string, HTMLCanvasElement>();

function scratch(name: string, w: number, h: number): HTMLCanvasElement {
  let c = scratchPool.get(name);
  if (!c) {
    c = document.createElement("canvas");
    scratchPool.set(name, c);
  }
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  return c;
}

function ctx2d(c: HTMLCanvasElement, readFrequently = false): CanvasRenderingContext2D | null {
  return c.getContext("2d", readFrequently ? { willReadFrequently: true } : undefined);
}

export function beautyActive(clip: Clip): boolean {
  if (clip.adjustment || clip.compoundId) return false;
  return (
    clip.beautySmooth > 0 ||
    clip.beautyWhite > 0 ||
    clip.beautyRosy > 0 ||
    clip.slimBody > 0 ||
    clip.longLegs > 0
  );
}

/**
 * 出一份处理过的帧；返回 null 表示这一帧处理不了（跨源画布、还没解码等），调用方退回原图。
 * 处理分辨率封顶 960：再高逐帧算肤色会明显拖慢预览，而磨皮本来就要柔一点。
 */
export function beautifiedSource(
  clip: Clip,
  src: HTMLVideoElement | HTMLImageElement | HTMLCanvasElement,
): HTMLCanvasElement | null {
  const sw = src instanceof HTMLVideoElement ? src.videoWidth : src instanceof HTMLImageElement ? src.naturalWidth : src.width;
  const sh = src instanceof HTMLVideoElement ? src.videoHeight : src instanceof HTMLImageElement ? src.naturalHeight : src.height;
  if (!sw || !sh) return null;
  const k = Math.min(1, BEAUTY_MAX / Math.max(sw, sh));
  const w = Math.max(2, Math.round(sw * k));
  const h = Math.max(2, Math.round(sh * k));
  // 画布输入（抠像/绿幕的中间结果）没法从内容判断是哪一帧，不参与缓存，每帧重算
  const canCache = !(src instanceof HTMLCanvasElement);
  const time = src instanceof HTMLVideoElement ? src.currentTime.toFixed(3) : "still";
  const sourceIdentity =
    src instanceof HTMLVideoElement || src instanceof HTMLImageElement ? `${src.currentSrc}|${src.src}` : "";
  const sig = [
    clip.assetId,
    sourceIdentity,
    time,
    `${sw}x${sh}`,
    `${w}x${h}`,
    clip.beautySmooth.toFixed(3),
    clip.beautyWhite.toFixed(3),
    clip.beautyRosy.toFixed(3),
    clip.slimBody.toFixed(3),
    clip.longLegs.toFixed(3),
  ].join("|");

  const cached = cache.get(clip.id);
  if (canCache && cached && cached.sig === sig) return cached.canvas;

  let canvas = cached?.canvas;
  if (!canvas) {
    canvas = document.createElement("canvas");
    while (cache.size >= BEAUTY_CACHE_LIMIT) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
    cache.set(clip.id, { canvas, sig: "" });
  }
  const entry = cache.get(clip.id);
  if (!entry) return null;
  canvas.width = w;
  canvas.height = h;
  // 这个画布每帧都要 getImageData（肤色蒙版），建上下文时就把 readFrequently 打开
  const ctx = ctx2d(canvas, true);
  if (!ctx) return null;

  try {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    // 先改形再美颜：肤色蒙版按变形后的位置算，磨皮和脸才对得上
    if (clip.slimBody > 0) {
      const warped = warpSlim(canvas, w, h, clip.slimBody);
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(warped, 0, 0);
    }
    if (clip.longLegs > 0) {
      const warped = warpLegs(canvas, w, h, clip.longLegs);
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(warped, 0, 0);
    }
    if (clip.beautySmooth > 0 || clip.beautyWhite > 0 || clip.beautyRosy > 0) {
      applySkin(canvas, w, h, clip);
    }
    entry.sig = canCache ? sig : "";
  } catch {
    // 跨源画布 getImageData 会抛：退回原图，别让整帧黑掉
    return null;
  }
  return canvas;
}

/** 瘦身：以中线为轴，越靠中间压得越多、越靠边越接近不动，横向重采样 */
function warpSlim(src: HTMLCanvasElement, w: number, h: number, amount: number): HTMLCanvasElement {
  const out = scratch("warp", w, h);
  const octx = ctx2d(out);
  if (!octx) return src;
  octx.clearRect(0, 0, w, h);
  const cx = w / 2;
  const strength = Math.max(0, Math.min(1, amount)) * 0.14;
  const step = Math.max(1, Math.round(w / 240));
  try {
    for (let dx = 0; dx < w; dx += step) {
      const sliceW = Math.min(step, w - dx);
      const rel = (dx + sliceW / 2 - cx) / (w / 2);
      const fall = Math.max(0, 1 - rel * rel);
      // 反向采样：目标像素去更靠外的源位置取色，画面内容就整体往中线收
      const sx = cx + (dx + sliceW / 2 - cx) / (1 - strength * fall) - sliceW / 2;
      const sxClamped = Math.max(0, Math.min(w - sliceW, sx));
      octx.drawImage(src, sxClamped, 0, sliceW, h, dx, 0, sliceW, h);
    }
  } catch {
    return src;
  }
  return out;
}

/** 长腿：胯部切开，上段压一点、下段拉长，整体填满原高度；接缝重叠 1px 防止露线 */
function warpLegs(src: HTMLCanvasElement, w: number, h: number, amount: number): HTMLCanvasElement {
  const out = scratch("warp", w, h);
  const octx = ctx2d(out);
  if (!octx) return src;
  octx.clearRect(0, 0, w, h);
  const split = Math.round(h * 0.55);
  const topH = Math.round(split * (1 - 0.06 * amount));
  try {
    octx.drawImage(src, 0, 0, w, split, 0, 0, w, topH + 1);
    octx.drawImage(src, 0, Math.max(0, split - 1), w, h - split + 1, 0, topH, w, h - topH);
  } catch {
    return src;
  }
  return out;
}

/** 肤色蒙版 + 磨皮 + 美白/红润，一次性改在 canvas 上 */
function applySkin(canvas: HTMLCanvasElement, w: number, h: number, clip: Clip) {
  const ctx = ctx2d(canvas, true);
  if (!ctx) return;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  const maskData = new Uint8ClampedArray(n);
  let any = false;
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    // Cb/Cr 以 128 为中点，忘了加 128 的话所有肤色都会落在阈值之外（蒙版全空，美颜等于没开）
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    if (y > 55 && y < 250 && cb >= 76 && cb <= 129 && cr >= 132 && cr <= 176 && r > 60 && r > g && g >= b - 10) {
      const soft = Math.min(
        1,
        Math.min(cb - 76, 129 - cb) / 12,
        Math.min(cr - 132, 176 - cr) / 12,
        (y - 55) / 40,
        (250 - y) / 20,
        (r - 60) / 40,
      );
      const a = Math.round(Math.max(0, soft) * 255);
      if (a > 0) {
        maskData[p] = a;
        any = true;
      }
    }
  }
  if (!any) return;

  const mask = scratch("mask", w, h);
  const mctx = ctx2d(mask);
  if (!mctx) return;
  const mimg = mctx.createImageData(w, h);
  for (let p = 0; p < n; p++) {
    const a = maskData[p];
    if (!a) continue;
    const q = p * 4;
    mimg.data[q] = 255;
    mimg.data[q + 1] = 255;
    mimg.data[q + 2] = 255;
    mimg.data[q + 3] = a;
  }
  mctx.putImageData(mimg, 0, 0);

  // 软边：把蒙版模糊一遍再当遮罩，皮肤和头发/背景的边界不会留一圈硬线
  const soft = scratch("soft", w, h);
  const sctx = ctx2d(soft);
  if (!sctx) return;
  sctx.clearRect(0, 0, w, h);
  sctx.filter = `blur(${Math.max(1, Math.min(w, h) * 0.006).toFixed(1)}px)`;
  sctx.drawImage(mask, 0, 0);
  sctx.filter = "none";

  const smooth = Math.max(0, Math.min(1, clip.beautySmooth));
  if (smooth > 0) {
    const blurred = scratch("blur", w, h);
    const bctx = ctx2d(blurred);
    if (bctx) {
      bctx.clearRect(0, 0, w, h);
      bctx.filter = `blur(${((0.8 + smooth * 4.4) * Math.max(1, Math.min(w, h) / 720)).toFixed(2)}px)`;
      bctx.drawImage(canvas, 0, 0);
      bctx.filter = "none";
      bctx.globalCompositeOperation = "destination-in";
      bctx.drawImage(soft, 0, 0);
      bctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = smooth * 0.85;
      ctx.drawImage(blurred, 0, 0);
      ctx.globalAlpha = 1;
    }
  }
  if (clip.beautyWhite > 0) tintSkin(canvas, soft, w, h, "#ffffff", Math.min(0.22, clip.beautyWhite * 0.22));
  if (clip.beautyRosy > 0) tintSkin(canvas, soft, w, h, "#ff8a87", Math.min(0.18, clip.beautyRosy * 0.18));
}

/** 把一层纯色按肤色蒙版叠上去（美白/红润共用） */
function tintSkin(canvas: HTMLCanvasElement, soft: HTMLCanvasElement, w: number, h: number, color: string, alpha: number) {
  const tint = scratch("tint", w, h);
  const tctx = ctx2d(tint);
  const ctx = ctx2d(canvas);
  if (!tctx || !ctx) return;
  tctx.clearRect(0, 0, w, h);
  tctx.globalCompositeOperation = "source-over";
  tctx.globalAlpha = alpha;
  tctx.fillStyle = color;
  tctx.fillRect(0, 0, w, h);
  tctx.globalAlpha = 1;
  tctx.globalCompositeOperation = "destination-in";
  tctx.drawImage(soft, 0, 0);
  tctx.globalCompositeOperation = "source-over";
  ctx.drawImage(tint, 0, 0);
}
