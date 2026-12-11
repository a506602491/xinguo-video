/**
 * 去水印（框选 + 跟踪）。
 *
 * 用户在画面上圈一块，这一段每一帧都在合成画布上把那一块处理掉：
 * 模糊 / 马赛克 / 修复（用四周像素往里补，复用智能消除的扩散修复）。
 * 框按素材画面比例存，跟主体跟踪共用一条轨迹格式；有轨迹时逐帧取位置，
 * 所以水印会跟着画面移动/缩放/旋转，导出和预览走同一个 drawFrame。
 *
 * 处理在屏幕像素上做：先把框的区域从已经画好的画布上切下来，按方式改一遍，
 * 再用羽化蒙版贴回去。这样旋转、翻转、缩放、调色都已经包含在取样里，
 * 不用在每种变换下各写一套。
 */
import type { Clip } from "../types";
import { samplePath } from "../analysis/path";
import { inpaint } from "./erase";

const WM_MAX = 480;

const pool = new Map<string, HTMLCanvasElement>();

function scratch(name: string, w: number, h: number): HTMLCanvasElement {
  let c = pool.get(name);
  if (!c) {
    c = document.createElement("canvas");
    pool.set(name, c);
  }
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  return c;
}

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

/** 这一段在画布上的落点；和 drawMediaClip 里的这一套变换同口径 */
export interface WmGeom {
  x: number;
  y: number;
  rotate: number;
  scale: number;
  cw: number;
  ch: number;
  sw: number;
  sh: number;
  l: number;
  t: number;
  flipH: boolean;
  flipV: boolean;
}

export function watermarkActive(clip: Clip): boolean {
  return !!clip.wmOn && !clip.adjustment && !clip.compoundId && clip.wmBox.w > 0.001 && clip.wmBox.h > 0.001;
}

/** 在已经画好这一段的主画布上，把水印框罩住的那一块处理掉 */
export function drawWatermark(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  W: number,
  H: number,
  local: number,
  alpha: number,
  g: WmGeom,
) {
  if (!watermarkActive(clip) || alpha <= 0.02 || W < 8 || H < 8) return;
  if (g.cw < 2 || g.ch < 2 || g.sw < 2 || g.sh < 2 || g.scale <= 0) return;
  const box = clip.wmBox;
  const pt = clip.wmPath.length ? samplePath(clip.wmPath, local / Math.max(0.001, clip.duration)) : null;
  const ccx = clamp01(pt ? pt.x : box.x) * g.sw;
  const ccy = clamp01(pt ? pt.y : box.y) * g.sh;
  // 源坐标里的框；先按裁剪窗裁掉超出部分，否则贴回去会被拉变形、或糊到裁掉的区域外面
  const bwSrc = box.w * g.sw;
  const bhSrc = box.h * g.sh;
  const x0 = Math.max(g.sw * g.l, ccx - bwSrc / 2);
  const y0 = Math.max(g.sh * g.t, ccy - bhSrc / 2);
  const x1 = Math.min(g.sw * g.l + g.cw, ccx + bwSrc / 2);
  const y1 = Math.min(g.sh * g.t + g.ch, ccy + bhSrc / 2);
  const vw = x1 - x0;
  const vh = y1 - y0;
  if (vw < 2 || vh < 2) return;

  // 框在片段本地坐标里的四个角；经过缩放/旋转/翻转后落到画布上
  const lx = x0 - g.sw * g.l - g.cw / 2;
  const ly = y0 - g.sh * g.t - g.ch / 2;
  const sx = (g.flipH ? -1 : 1) * g.scale;
  const sy = (g.flipV ? -1 : 1) * g.scale;
  const cos = Math.cos(g.rotate);
  const sin = Math.sin(g.rotate);
  const quad = [
    [lx, ly],
    [lx + vw, ly],
    [lx + vw, ly + vh],
    [lx, ly + vh],
  ].map(([px, py]) => {
    const ax = px * sx;
    const ay = py * sy;
    return { x: g.x + ax * cos - ay * sin, y: g.y + ax * sin + ay * cos };
  });

  const spanW = vw * g.scale;
  const spanH = vh * g.scale;
  if (spanW < 2 || spanH < 2) return;

  // 取样范围比框大一圈：修复要有周围的像素当种子，模糊也不能把透明边缘带进来
  const strength = clamp01(clip.wmStrength);
  const blurPx = Math.max(3, (3 + strength * 26) * Math.max(0.4, H / 1080));
  const pad = Math.ceil(Math.max(6, blurPx * 1.6, Math.min(spanW, spanH) * 0.3));
  const qx0 = Math.min(...quad.map((p) => p.x));
  const qy0 = Math.min(...quad.map((p) => p.y));
  const qx1 = Math.max(...quad.map((p) => p.x));
  const qy1 = Math.max(...quad.map((p) => p.y));
  const bx = Math.max(0, Math.floor(qx0 - pad));
  const by = Math.max(0, Math.floor(qy0 - pad));
  const ex = Math.min(W, Math.ceil(qx1 + pad));
  const ey = Math.min(H, Math.ceil(qy1 + pad));
  const bw = ex - bx;
  const bh = ey - by;
  if (bw < 4 || bh < 4) return;

  // 小图上限：4K 下也不至于把整块区域原尺寸拷来拷去
  const k = Math.min(1, WM_MAX / Math.max(bw, bh));
  const dw = Math.max(6, Math.round(bw * k));
  const dh = Math.max(6, Math.round(bh * k));
  const scaleX = dw / bw;
  const scaleY = dh / bh;

  const work = scratch("wm-work", dw, dh);
  const wctx = work.getContext("2d", { willReadFrequently: true });
  if (!wctx) return;
  try {
    wctx.setTransform(1, 0, 0, 1, 0, 0);
    wctx.clearRect(0, 0, dw, dh);
    wctx.drawImage(ctx.canvas, bx, by, bw, bh, 0, 0, dw, dh);
  } catch {
    // 跨源画布或取不到像素：这一帧不处理，别把画面弄黑
    return;
  }

  // 硬边蒙版：框在屏幕上的四边形，缩到工作图尺寸后描进蒙版
  const hard = scratch("wm-hard", dw, dh);
  const hctx = hard.getContext("2d", { willReadFrequently: true });
  if (!hctx) return;
  hctx.setTransform(1, 0, 0, 1, 0, 0);
  hctx.clearRect(0, 0, dw, dh);
  hctx.fillStyle = "#ffffff";
  hctx.beginPath();
  hctx.moveTo((quad[0].x - bx) * scaleX, (quad[0].y - by) * scaleY);
  for (let i = 1; i < quad.length; i++) {
    hctx.lineTo((quad[i].x - bx) * scaleX, (quad[i].y - by) * scaleY);
  }
  hctx.closePath();
  hctx.fill();

  let patch: HTMLCanvasElement = work;
  if (clip.wmMode === "mosaic") {
    const block = Math.max(4, (0.02 + strength * 0.14) * Math.min(spanW, spanH));
    const tw = Math.max(2, Math.min(180, Math.round(spanW / block)));
    const th = Math.max(2, Math.min(180, Math.round(spanH / block)));
    const small = scratch("wm-small", tw, th);
    const sctx = small.getContext("2d");
    const mosaic = scratch("wm-mosaic", dw, dh);
    const mctx = mosaic.getContext("2d");
    if (!sctx || !mctx) return;
    sctx.clearRect(0, 0, tw, th);
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(work, 0, 0, dw, dh, 0, 0, tw, th);
    mctx.clearRect(0, 0, dw, dh);
    mctx.imageSmoothingEnabled = false;
    mctx.drawImage(small, 0, 0, tw, th, 0, 0, dw, dh);
    patch = mosaic;
  } else if (clip.wmMode === "inpaint") {
    // 用框里已有的颜色往内补：和智能消除同一套多源 BFS + 平滑
    const md = hctx.getImageData(0, 0, dw, dh).data;
    const mask = new Uint8ClampedArray(dw * dh);
    let any = false;
    for (let p = 0; p < mask.length; p++) {
      mask[p] = md[p * 4 + 3];
      if (mask[p] > 0) any = true;
    }
    if (!any) return;
    const img = wctx.getImageData(0, 0, dw, dh);
    inpaint(img.data, mask, dw, dh);
    wctx.putImageData(img, 0, 0);
  } else {
    const blurred = scratch("wm-blur", dw, dh);
    const bctx = blurred.getContext("2d");
    if (!bctx) return;
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, dw, dh);
    bctx.filter = `blur(${Math.max(1, blurPx * k).toFixed(1)}px)`;
    bctx.drawImage(work, 0, 0);
    bctx.filter = "none";
    patch = blurred;
  }

  // 软边：把硬蒙版糊一下，处理块的边不割在画面上
  const soft = scratch("wm-soft", dw, dh);
  const sctx2 = soft.getContext("2d");
  const out = scratch("wm-out", dw, dh);
  const octx = out.getContext("2d");
  if (!sctx2 || !octx) return;
  sctx2.clearRect(0, 0, dw, dh);
  sctx2.filter = `blur(${Math.max(1, Math.min(dw, dh) * 0.015).toFixed(1)}px)`;
  sctx2.drawImage(hard, 0, 0);
  sctx2.filter = "none";
  octx.clearRect(0, 0, dw, dh);
  octx.drawImage(patch, 0, 0);
  octx.globalCompositeOperation = "destination-in";
  octx.drawImage(soft, 0, 0);
  octx.globalCompositeOperation = "source-over";

  ctx.save();
  ctx.filter = "none";
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.globalCompositeOperation = "source-over";
  ctx.drawImage(out, 0, 0, dw, dh, bx, by, bw, bh);
  ctx.restore();
}
