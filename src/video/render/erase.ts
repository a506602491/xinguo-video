/**
 * 智能消除（本机扩散修复近似版）。
 *
 * 没有修复模型可用，这里做的是「把要擦的区域先拿周围颜色补上、再扩散抹平」：
 * 1. 笔画围出的区域缩到 ≤420 宽的低分辨率；
 * 2. 从区域边界往里逐圈复制颜色（多源 BFS），把中间的空洞填成周围的颜色；
 * 3. 再做几轮四邻域平均，把明显的色块接缝揉开；
 * 4. 模糊蒙版边缘后，把小图放大贴回原画布。
 *
 * 所以：纯色墙、天空、草地、路面这类纹理简单的地方效果最好；
 * 人脸、文字、密集细节会被抹成一片糊——真要无损移除，得换修复模型。
 * 结果直接改在合成画布上（这一段已经画完），预览和导出同一个口径。
 */
import type { Clip } from "../types";

const ERASE_MAX = 420;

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

export function eraseActive(clip: Clip): boolean {
  return !clip.adjustment && !clip.compoundId && !!clip.eraseStrokes?.length;
}

/** 这一段在画布上的落点：用它的矩形圈住修补结果，别把下层画面一起抹了 */
export interface EraseBox {
  x: number;
  y: number;
  rotate: number;
  scale: number;
  cw: number;
  ch: number;
}

/** 在已经画好这一段的主画布上，把消除笔画覆盖的区域修掉 */
export function drawEraseStrokes(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  W: number,
  H: number,
  alpha: number,
  box?: EraseBox,
) {
  const strokes = clip.eraseStrokes;
  if (!strokes?.length || alpha <= 0.02 || W < 8 || H < 8) return;
  const side = Math.min(W, H);

  // 笔画并集的包围盒（含笔刷半径），只处理这一块
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const s of strokes) {
    const r = Math.max(2, (s.brush * side) / 2) * 1.7;
    for (const p of s.points) {
      const px = p.x * W;
      const py = p.y * H;
      x0 = Math.min(x0, px - r);
      y0 = Math.min(y0, py - r);
      x1 = Math.max(x1, px + r);
      y1 = Math.max(y1, py + r);
    }
  }
  if (!Number.isFinite(x0)) return;
  const bx = Math.max(0, Math.floor(x0));
  const by = Math.max(0, Math.floor(y0));
  const bw = Math.min(W, Math.ceil(x1)) - bx;
  const bh = Math.min(H, Math.ceil(y1)) - by;
  if (bw < 4 || bh < 4) return;

  const k = Math.min(1, ERASE_MAX / Math.max(bw, bh));
  const dw = Math.max(6, Math.round(bw * k));
  const dh = Math.max(6, Math.round(bh * k));

  const work = scratch("work", dw, dh);
  const wctx = work.getContext("2d", { willReadFrequently: true });
  if (!wctx) return;
  try {
    wctx.clearRect(0, 0, dw, dh);
    wctx.drawImage(ctx.canvas, bx, by, bw, bh, 0, 0, dw, dh);
    const img = wctx.getImageData(0, 0, dw, dh);
    const maskImg = buildMask(strokes, W, H, bx, by, bw, bh, dw, dh);
    if (!maskImg) return;
    inpaint(img.data, maskImg, dw, dh);
    wctx.putImageData(img, 0, 0);
  } catch {
    // 跨源画布或取不到像素：这一帧不修，别把整帧弄黑
    return;
  }

  // 把小图连同一张羽化过的蒙版贴回原位置
  const patch = scratch("patch", bw, bh);
  const pctx = patch.getContext("2d");
  const soft = scratch("soft", dw, dh);
  const sctx = soft.getContext("2d");
  if (!pctx || !sctx) return;
  sctx.clearRect(0, 0, dw, dh);
  sctx.filter = `blur(${Math.max(1, Math.min(dw, dh) * 0.03).toFixed(1)}px)`;
  sctx.drawImage(scratch("hard", dw, dh), 0, 0);
  sctx.filter = "none";
  pctx.clearRect(0, 0, bw, bh);
  pctx.imageSmoothingEnabled = true;
  pctx.drawImage(work, 0, 0, bw, bh);
  pctx.globalCompositeOperation = "destination-in";
  pctx.drawImage(soft, 0, 0, bw, bh);
  pctx.globalCompositeOperation = "source-over";

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.globalCompositeOperation = "source-over";
  // 只在这一段的矩形里贴：笔画画到别人身上时，别顺手把下层也补了
  if (box && box.cw > 0 && box.ch > 0 && box.scale > 0) {
    ctx.translate(box.x, box.y);
    if (box.rotate) ctx.rotate(box.rotate);
    ctx.scale(box.scale, box.scale);
    ctx.beginPath();
    ctx.rect(-box.cw / 2, -box.ch / 2, box.cw, box.ch);
    ctx.clip();
    // clip 已经落到设备空间，再清掉变换，补丁按画布坐标贴
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  ctx.drawImage(patch, bx, by);
  ctx.restore();
}

/** 低分辨率蒙版：笔画坐标从画布比例换算到包围盒内的像素；同时留一张硬边副本给羽化用 */
function buildMask(
  strokes: Clip["eraseStrokes"],
  W: number,
  H: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  dw: number,
  dh: number,
): Uint8ClampedArray | null {
  const hard = scratch("hard", dw, dh);
  const hctx = hard.getContext("2d", { willReadFrequently: true });
  if (!hctx) return null;
  hctx.setTransform(1, 0, 0, 1, 0, 0);
  hctx.clearRect(0, 0, dw, dh);
  hctx.fillStyle = "#ffffff";
  hctx.strokeStyle = "#ffffff";
  hctx.lineCap = "round";
  hctx.lineJoin = "round";
  hctx.scale(dw / bw, dh / bh);
  hctx.translate(-bx, -by);
  const side = Math.min(W, H);
  for (const s of strokes) {
    const pts = s.points;
    if (!pts.length) continue;
    const radius = Math.max(2, (s.brush * side) / 2);
    if (pts.length === 1) {
      hctx.beginPath();
      hctx.arc(pts[0].x * W, pts[0].y * H, radius, 0, Math.PI * 2);
      hctx.fill();
      continue;
    }
    hctx.beginPath();
    hctx.moveTo(pts[0].x * W, pts[0].y * H);
    for (let i = 1; i < pts.length; i++) hctx.lineTo(pts[i].x * W, pts[i].y * H);
    hctx.lineWidth = radius * 2;
    hctx.stroke();
  }
  const data = hctx.getImageData(0, 0, dw, dh).data;
  const out = new Uint8ClampedArray(dw * dh);
  let any = false;
  for (let p = 0; p < out.length; p++) {
    out[p] = data[p * 4 + 3];
    if (out[p] > 0) any = true;
  }
  return any ? out : null;
}

/**
 * 从边界往里补色 + 几轮平滑。
 * 先多源 BFS 复制最近边界像素（大块空洞也能一次填满），再平均几轮消掉色块感。
 */
export function inpaint(d: Uint8ClampedArray, mask: Uint8ClampedArray, w: number, h: number) {
  const total = w * h;
  const known = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const isMasked = (p: number) => mask[p] > 60;

  // 与未遮挡像素相邻的遮挡像素先填：取四邻域里已知颜色的平均
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!isMasked(p)) {
        known[p] = 1;
        continue;
      }
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (const q of [y > 0 ? p - w : -1, y < h - 1 ? p + w : -1, x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1]) {
        if (q < 0 || isMasked(q)) continue;
        r += d[q * 4];
        g += d[q * 4 + 1];
        b += d[q * 4 + 2];
        n++;
      }
      if (!n) continue;
      const i = p * 4;
      d[i] = Math.round(r / n);
      d[i + 1] = Math.round(g / n);
      d[i + 2] = Math.round(b / n);
      known[p] = 1;
      queue[tail++] = p;
    }
  }

  // 逐圈往里推：每圈复制已知邻居的颜色（有多个邻居就平均）
  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p / w) | 0;
    for (const q of [y > 0 ? p - w : -1, y < h - 1 ? p + w : -1, x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1]) {
      if (q < 0 || known[q] || !isMasked(q)) continue;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (const u of [q - w, q + w, q - 1, q + 1]) {
        if (u < 0 || u >= total || !known[u]) continue;
        r += d[u * 4];
        g += d[u * 4 + 1];
        b += d[u * 4 + 2];
        n++;
      }
      if (!n) continue;
      const i = q * 4;
      d[i] = Math.round(r / n);
      d[i + 1] = Math.round(g / n);
      d[i + 2] = Math.round(b / n);
      known[q] = 1;
      queue[tail++] = q;
    }
  }

  // 平滑 6 轮：只动遮挡区，边界像素还当锚点
  for (let iter = 0; iter < 6; iter++) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        if (!isMasked(p)) continue;
        const i = p * 4;
        for (let c = 0; c < 3; c++) {
          d[i + c] = Math.round(
            (d[i - 4 + c] + d[i + 4 + c] + d[i - w * 4 + c] + d[i + w * 4 + c]) / 4,
          );
        }
      }
    }
  }
}
