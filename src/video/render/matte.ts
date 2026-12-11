/**
 * 智能抠像 / 换背景。
 *
 * 思路和绿幕不同：不知道背景是什么颜色，就从画面四条边取一圈像素估出背景色，
 * 再从边框往里做泛洪，只有「和背景色接近且与边框连通」的区域才抠掉。
 * 这样人物身上和背景相近的颜色不会被误伤（它不连到边框），适合纯色墙、虚化背景、白底商品。
 * 抠完的结果仍然是一张画布，交给正常贴图流程，裁剪/蒙版/混合/缩放/转场全都照旧生效。
 *
 * 处理分辨率封顶 1280，与绿幕同一套取舍：4K 逐帧全量算不过来，宁可边缘略软。
 */
import type { Clip } from "../types";

const MATTE_MAX = 960;
const CACHE_LIMIT = 6;
interface MatteEntry {
  subject: HTMLCanvasElement;
  out: HTMLCanvasElement;
  sig: string;
  /** 每帧复用的大数组：1280×720 的 Float32 每帧新建会产生几十 MB/s 垃圾 */
  mask: Uint8Array | null;
  stack: Int32Array | null;
  alpha: Float32Array | null;
  blur: Float32Array | null;
}
const cache = new Map<string, MatteEntry>();

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * 背景色估计：四边各取约 2% 宽的带，抽样后每个通道取中位数。
 * 中位数不会被边框上偶尔出现的主体（头发、肩）带偏，比平均值稳。
 */
function estimateBackground(d: Uint8ClampedArray, w: number, h: number): [number, number, number] {
  const band = Math.max(1, Math.round(Math.min(w, h) * 0.02));
  const step = Math.max(1, Math.floor(Math.min(w, h) / 180));
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const push = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    rs.push(d[i]);
    gs.push(d[i + 1]);
    bs.push(d[i + 2]);
  };
  for (let y = 0; y < h; y += step) {
    for (let k = 0; k < band; k++) {
      push(k, y);
      push(w - 1 - k, y);
    }
  }
  for (let x = 0; x < w; x += step) {
    for (let k = 0; k < band; k++) {
      push(x, k);
      push(x, h - 1 - k);
    }
  }
  const med = (arr: number[]) => {
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)] ?? 0;
  };
  return [med(rs), med(gs), med(bs)];
}

/** 单通道盒式模糊（滑窗），结果写回 src；tmp 是同样长度的临时数组 */
function blurInto(src: Float32Array, tmp: Float32Array, w: number, h: number, r: number) {
  if (r <= 0) return;
  const span = r * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += src[row + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / span;
      sum += src[row + clamp(x + r + 1, 0, w - 1)] - src[row + clamp(x - r, 0, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      src[y * w + x] = sum / span;
      sum += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
    }
  }
}

function makeCanvas(): HTMLCanvasElement | null {
  try {
    return document.createElement("canvas");
  } catch {
    return null;
  }
}

/**
 * 抠完的人像铺背景：blur 用原画面铺满再虚化，其它用纯色（none 由调用方自己短路）。
 * 泛洪抠像和人像分割共用这一份，换背景的选项两边口径一致。
 */
export function matteBackground(
  clip: Clip,
  src: CanvasImageSource,
  subject: HTMLCanvasElement,
  w: number,
  h: number,
  out: HTMLCanvasElement = document.createElement("canvas")
): HTMLCanvasElement | null {
  const tw = subject.width;
  const th = subject.height;
  if (out.width !== tw || out.height !== th) {
    out.width = tw;
    out.height = th;
  }
  const oc = out.getContext("2d");
  if (!oc) return null;
  oc.setTransform(1, 0, 0, 1, 0, 0);
  oc.globalAlpha = 1;
  oc.clearRect(0, 0, tw, th);
  if (clip.matteBg === "blur") {
    // 原背景铺满再模糊：人物保持清晰，背景换成虚化版
    const cover = Math.max(tw / w, th / h);
    const dw = w * cover;
    const dh = h * cover;
    const blurPx = clamp(clip.matteBlur, 0, 60) * (Math.max(tw, th) / 1080);
    if (blurPx > 0.3) oc.filter = `blur(${(blurPx * 1.2).toFixed(1)}px)`;
    oc.drawImage(src, (tw - dw) / 2, (th - dh) / 2, dw, dh);
    oc.filter = "none";
  } else {
    oc.fillStyle = clip.matteColor || "#000000";
    oc.fillRect(0, 0, tw, th);
  }
  oc.drawImage(subject, 0, 0);
  return out;
}

/**
 * 抠像并铺背景。返回可直接贴图的画布；不是 video/image（比如复合片段画出来的 canvas）返回 null，
 * 调用方原样使用未处理的源。
 */
export function matteSource(
  clip: Clip,
  src: HTMLVideoElement | HTMLImageElement,
  w: number,
  h: number
): HTMLCanvasElement | null {
  if (!clip.autoMatte || !w || !h) return null;
  const k = Math.min(1, MATTE_MAX / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * k));
  const th = Math.max(1, Math.round(h * k));
  const sig = [
    src instanceof HTMLVideoElement ? `v${src.currentTime.toFixed(3)}` : "img",
    `${w}x${h}`,
    `${tw}x${th}`,
    clip.matteTolerance.toFixed(3),
    clip.matteFeather.toFixed(3),
    clip.matteBg,
    clip.matteColor,
    clip.matteBlur.toFixed(1),
  ].join("|");

  let entry = cache.get(clip.id);
  if (entry && entry.sig === sig) return clip.matteBg === "none" ? entry.subject : entry.out;
  if (!entry) {
    const subject = makeCanvas();
    const out = makeCanvas();
    if (!subject || !out) return null;
    while (cache.size >= CACHE_LIMIT) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
    entry = { subject, out, sig: "", mask: null, stack: null, alpha: null, blur: null };
    cache.set(clip.id, entry);
  }
  const { subject, out } = entry;
  if (subject.width !== tw || subject.height !== th) {
    subject.width = tw;
    subject.height = th;
  }

  const c2 = subject.getContext("2d", { willReadFrequently: true });
  if (!c2) return null;
  try {
    c2.clearRect(0, 0, tw, th);
    c2.drawImage(src, 0, 0, tw, th);
    const img = c2.getImageData(0, 0, tw, th);
    const d = img.data;
    const [br, bg, bb] = estimateBackground(d, tw, th);
    // 容差换算到 RGB 距离：0 也留一点余量，免得纯色背景压暗后反倒抠不掉
    const tol = 10 + clamp(clip.matteTolerance, 0, 1) * 110;

    const total = tw * th;
    if (!entry.mask || entry.mask.length !== total) entry.mask = new Uint8Array(total);
    if (!entry.stack || entry.stack.length !== total) entry.stack = new Int32Array(total);
    const bgMask = entry.mask;
    const stack = entry.stack;
    bgMask.fill(0);
    let sp = 0;
    const visit = (idx: number) => {
      if (bgMask[idx]) return;
      const i = idx * 4;
      const dr = d[i] - br;
      const dg = d[i + 1] - bg;
      const db = d[i + 2] - bb;
      if (Math.sqrt(dr * dr + dg * dg + db * db) > tol) return;
      bgMask[idx] = 1;
      stack[sp++] = idx;
    };
    for (let x = 0; x < tw; x++) {
      visit(x);
      visit((th - 1) * tw + x);
    }
    for (let y = 0; y < th; y++) {
      visit(y * tw);
      visit(y * tw + tw - 1);
    }
    while (sp > 0) {
      const idx = stack[--sp];
      const x = idx % tw;
      if (x > 0) visit(idx - 1);
      if (x < tw - 1) visit(idx + 1);
      if (idx >= tw) visit(idx - tw);
      if (idx < total - tw) visit(idx + tw);
    }

    // 羽化：把 0/1 掩码当成 alpha 做一次盒式模糊，边缘过渡由 feather 控制半径
    const feather = clamp(clip.matteFeather, 0, 1);
    const radius = Math.round(feather * Math.min(tw, th) * 0.03);
    if (radius > 0) {
      if (!entry.alpha || entry.alpha.length !== total) entry.alpha = new Float32Array(total);
      if (!entry.blur || entry.blur.length !== total) entry.blur = new Float32Array(total);
      const alpha = entry.alpha;
      for (let i = 0; i < total; i++) alpha[i] = bgMask[i] ? 0 : 1;
      blurInto(alpha, entry.blur, tw, th, radius);
      for (let i = 0; i < total; i++) {
        const a = alpha[i];
        if (a >= 0.999) continue;
        d[i * 4 + 3] = Math.round(d[i * 4 + 3] * clamp(a, 0, 1));
      }
    } else {
      for (let i = 0; i < total; i++) {
        if (bgMask[i]) d[i * 4 + 3] = 0;
      }
    }
    c2.putImageData(img, 0, 0);

    if (clip.matteBg === "none") {
      // 没有背景填充时 subject 就是成品，复制引用即可
      entry.sig = sig;
      return subject;
    }

    const filled = matteBackground(clip, src, subject, w, h, out);
    entry.sig = sig;
    return filled;
  } catch {
    // 跨源画布污染 / 解码中取帧失败：退回原图，别让整帧黑掉
    return null;
  }
}
