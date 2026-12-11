/**
 * 画面合成：把工程在某一时刻的样子画进一个 canvas 2D 上下文。
 *
 * 预览与导出共用这一份实现：预览时 rAF 每帧调它，导出时逐帧调它，
 * 差别只在「帧从哪来」（预览是正在播放的 <video>，导出是暂停后精确 seek 过的 <video>）。
 * 所以界面上看到什么，导出来就是什么；加效果只改这里，两边同时生效。
 *
 * 所有尺寸都按画布宽高算，文字字号与模糊半径以 1080 高为基准等比缩放，
 * 这样同一份工程在 720P 预览和 4K 导出下版式一致。
 */
import { filterById } from "../presets";
import {
  project,
  sampleProp,
  visibleDeep,
  type DeepVisibleClip,
  type VisibleClip,
} from "../project";
import type { Clip, ClipMask, EffectKind, MaskKeyedProp, Project, ShapeStyle, TextStyle } from "../types";
import { gradeActive, gradeSource, type GradeParams } from "./lut";
import { matteSource } from "./matte";
import { personMatteSource, type PersonRenderMode } from "./person";
import { beautyActive, beautifiedSource } from "./beauty";
import { drawEraseStrokes } from "./erase";
import { drawWatermark } from "./watermark";
import { samplePath } from "../analysis/path";

export type FrameSource = HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement;
/** clipId → 这一帧该用哪个画面源 */
export type SourceMap = Map<string, FrameSource>;

const BASE_H = 1080;

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

export interface ClipAnimState {
  /** 透明度倍率 0~1 */
  alpha: number;
  /** 缩放倍率 */
  scale: number;
  /** 画面位移（占画布宽/高的比例） */
  dx: number;
  dy: number;
}

const NO_ANIM: ClipAnimState = { alpha: 1, scale: 1, dx: 0, dy: 0 };
/** 进出场用平滑缓动：线性在头尾会显得很生硬 */
const smooth = (p: number) => p * p * (3 - 2 * p);

/**
 * 视频/图片片段的进退场：按片段内时间算出这一帧的透明度、缩放与位移。
 * 预览与导出都从这里取数，所以两边看到的动画完全一致。
 */
export function clipAnimAt(clip: Clip, local: number): ClipAnimState {
  if (clip.kind === "text" || (clip.animIn === "none" && clip.animOut === "none")) return NO_ANIM;
  const dur = Math.max(0.1, Math.min(clip.animDuration || 0.4, clip.duration));
  const p = clip.animIn === "none" ? 1 : smooth(clamp01(local / dur));
  const q = clip.animOut === "none" ? 0 : smooth(clamp01((local - (clip.duration - dur)) / dur));
  let alpha = 1;
  let scale = 1;
  let dx = 0;
  let dy = 0;
  switch (clip.animIn) {
    case "fade":
      alpha *= p;
      break;
    case "slideUp":
      alpha *= p;
      dy += (1 - p) * 0.18;
      break;
    case "slideDown":
      alpha *= p;
      dy -= (1 - p) * 0.18;
      break;
    case "slideLeft":
      alpha *= p;
      dx += (1 - p) * 0.18;
      break;
    case "slideRight":
      alpha *= p;
      dx -= (1 - p) * 0.18;
      break;
    case "zoomIn":
      alpha *= p;
      scale *= 0.7 + 0.3 * p;
      break;
    case "zoomOut":
      alpha *= p;
      scale *= 1.3 - 0.3 * p;
      break;
  }
  const stay = 1 - q;
  switch (clip.animOut) {
    case "fade":
      alpha *= stay;
      break;
    case "slideUp":
      alpha *= stay;
      dy -= q * 0.18;
      break;
    case "slideDown":
      alpha *= stay;
      dy += q * 0.18;
      break;
    case "slideLeft":
      alpha *= stay;
      dx -= q * 0.18;
      break;
    case "slideRight":
      alpha *= stay;
      dx += q * 0.18;
      break;
    case "zoomIn":
      alpha *= stay;
      scale *= 1 + 0.3 * q;
      break;
    case "zoomOut":
      alpha *= stay;
      scale *= 1 - 0.3 * q;
      break;
  }
  return { alpha, scale, dx, dy };
}

/** 混合模式直接映射到 canvas 的合成操作；未知值按正常叠上去 */
function canvasBlend(mode: Clip["blend"]): GlobalCompositeOperation {
  switch (mode) {
    case "screen":
    case "multiply":
    case "overlay":
    case "darken":
    case "lighten":
      return mode;
    default:
      return "source-over";
  }
}

export function sourceSize(src: FrameSource): { w: number; h: number } {
  if (src instanceof HTMLVideoElement) return { w: src.videoWidth, h: src.videoHeight };
  if (src instanceof HTMLImageElement) return { w: src.naturalWidth, h: src.naturalHeight };
  return { w: (src as ImageBitmap | HTMLCanvasElement).width, h: (src as ImageBitmap | HTMLCanvasElement).height };
}

/**
 * 这一段在这一帧该用的 CSS filter 串：调色预设 + 四个微调滑条 + 模糊。
 * 四个滑条与模糊都走关键帧采样，调色也能跟着时间渐变；预设本身是查表，不参与动画。
 */
export function cssFilterFor(clip: Clip, canvasH: number, local = 0): string {
  const parts: string[] = [];
  const preset = filterById(clip.filter);
  if (preset.css) parts.push(preset.css);
  const brightness = sampleProp(clip, "brightness", local);
  const contrast = sampleProp(clip, "contrast", local);
  const saturation = sampleProp(clip, "saturation", local);
  const hue = sampleProp(clip, "hue", local);
  const blur = Math.max(0, sampleProp(clip, "blur", local));
  if (brightness) parts.push(`brightness(${(1 + brightness).toFixed(3)})`);
  if (contrast) parts.push(`contrast(${(1 + contrast).toFixed(3)})`);
  if (saturation) parts.push(`saturate(${(1 + saturation).toFixed(3)})`);
  if (hue) parts.push(`hue-rotate(${hue.toFixed(1)}deg)`);
  if (blur > 0) parts.push(`blur(${((blur * canvasH) / BASE_H).toFixed(2)}px)`);
  return parts.join(" ");
}

/**
 * 画面怎么放进画布：contain 完整可见，cover 铺满并裁掉多出来的边，再乘用户自己的缩放。
 * 默认 contain：源素材比例和画布不一致时，填满会悄悄裁掉画面边缘，
 * 用户没要求裁就不该替他裁；要铺满可以在属性面板切 cover 或自己拉缩放。
 */
export function fitScale(
  clip: Clip,
  canvasW: number,
  canvasH: number,
  srcW: number,
  srcH: number,
  scale = clip.scale
): number {
  if (!srcW || !srcH) return 1;
  const base =
    clip.fit === "cover"
      ? Math.max(canvasW / srcW, canvasH / srcH)
      : Math.min(canvasW / srcW, canvasH / srcH);
  return base * scale;
}

/* ---------------------------------------------------------------- 绿幕抠像 */

/**
 * 抠像按像素在 CPU 上做：色度平面上离键色越近越透明，中间那段按 smoothstep 过渡。
 * 结果写进一张暂存画布再交给正常的贴图流程，所以裁剪、蒙版、混合、缩放全都照旧生效。
 * 处理分辨率封顶 1280：4K 工程逐帧全量算不过来，宁可边缘略软也别把预览拖成幻灯片。
 */
const CHROMA_MAX = 1280;
const CHROMA_CACHE_LIMIT = 8;
const chromaCache = new Map<string, { canvas: HTMLCanvasElement; sig: string }>();

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return [0, 255, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 把键色换算到 YCbCr，只比较 Cb/Cr：亮度变化不影响抠图 */
function keyChroma(hex: string): [number, number] {
  const [r, g, b] = hexToRgb(hex);
  return [-0.168736 * r - 0.331264 * g + 0.5 * b, 0.5 * r - 0.418688 * g - 0.081312 * b];
}

function chromaKeyedSource(clip: Clip, src: FrameSource): FrameSource {
  if (!clip.chromaOn) return src;
  // 复合片段画出来的是 canvas，没有网络/解码的色偏，抠它没意义
  if (!(src instanceof HTMLVideoElement || src instanceof HTMLImageElement)) return src;
  const { w, h } = sourceSize(src);
  if (!w || !h) return src;
  const k = Math.min(1, CHROMA_MAX / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * k));
  const th = Math.max(1, Math.round(h * k));
  const sig = [
    src instanceof HTMLVideoElement ? `v${src.currentTime.toFixed(3)}` : "img",
    `${w}x${h}`,
    `${tw}x${th}`,
    clip.chromaColor,
    clip.chromaSimilarity.toFixed(3),
    clip.chromaSmoothness.toFixed(3),
    clip.chromaSpill.toFixed(3),
  ].join("|");
  const cached = chromaCache.get(clip.id);
  if (cached && cached.sig === sig) return cached.canvas;

  let canvas = cached?.canvas;
  if (!canvas) {
    canvas = document.createElement("canvas");
    while (chromaCache.size >= CHROMA_CACHE_LIMIT) {
      const first = chromaCache.keys().next().value;
      if (first === undefined) break;
      chromaCache.delete(first);
    }
    chromaCache.set(clip.id, { canvas, sig: "" });
  }
  const entry = chromaCache.get(clip.id);
  if (!entry) return src;
  canvas.width = tw;
  canvas.height = th;
  const c2 = canvas.getContext("2d", { willReadFrequently: true });
  if (!c2) return src;
  try {
    c2.clearRect(0, 0, tw, th);
    c2.drawImage(src as CanvasImageSource, 0, 0, tw, th);
    const img = c2.getImageData(0, 0, tw, th);
    const d = img.data;
    const [kCb, kCr] = keyChroma(clip.chromaColor);
    // 距离阈值用 0~190：Cb/Cr 各自的取值范围大约 ±127，两点最远二十来
    const t0 = clip.chromaSimilarity * 190;
    const t1 = t0 + Math.max(2, clip.chromaSmoothness * 190 + 1);
    const spill = clip.chromaSpill;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
      const dist = Math.hypot(cb - kCb, cr - kCr);
      let a: number;
      if (dist <= t0) a = 0;
      else if (dist >= t1) a = 1;
      else {
        const t = (dist - t0) / (t1 - t0);
        a = t * t * (3 - 2 * t);
      }
      if (spill > 0) {
        // 去溢色：偏绿/偏蓝的那一份压回另外两个通道的均值，边缘不会留一圈亮边
        const excess = g - Math.max(r, b);
        if (excess > 0) {
          const amount = spill * Math.min(1, excess / 90) * (1 - a * 0.5);
          d[i + 1] = Math.round(g - excess * amount);
        }
      }
      if (a < 1) d[i + 3] = Math.round(d[i + 3] * a);
    }
    c2.putImageData(img, 0, 0);
    entry.sig = sig;
  } catch {
    // 画布被污染（跨源）时 getImageData 会抛，退回不抠的原图，别让整帧黑掉
    return src;
  }
  return canvas;
}

/** 贴图前的源处理：AI 人像抠像 → 智能抠像 → 绿幕 → 美颜/美体；都没有就原样返回 */
function preparedSource(clip: Clip, src: FrameSource, frameKey = "", mode: PersonRenderMode = "export"): FrameSource {
  let out = src;
  if (
    clip.aiMatte &&
    (src instanceof HTMLVideoElement || src instanceof HTMLImageElement || src instanceof HTMLCanvasElement)
  ) {
    const { w, h } = sourceSize(src);
    const masked = personMatteSource(clip, src, w, h, frameKey || `${clip.id}@static`, mode);
    if (masked) out = masked;
  }
  if (clip.autoMatte && (src instanceof HTMLVideoElement || src instanceof HTMLImageElement)) {
    const { w, h } = sourceSize(src);
    const matted = matteSource(clip, src, w, h);
    if (matted) out = matted;
  }
  out = chromaKeyedSource(clip, out);
  if (
    beautyActive(clip) &&
    (out instanceof HTMLVideoElement || out instanceof HTMLImageElement || out instanceof HTMLCanvasElement)
  ) {
    const beauty = beautifiedSource(clip, out);
    if (beauty) return beauty;
  }
  return out;
}

/** 转场里「该露出哪一块」的裁剪区域；返回 false 表示不裁剪 */
export function transitionClip(ctx: CanvasRenderingContext2D, v: VisibleClip, W: number, H: number): boolean {
  const p = v.transitionProgress;
  const entering = v.role === "in";
  switch (v.transitionType) {
    case "wipeLeft":
    case "wipeRight": {
      const w = W * (entering ? p : 1 - p);
      const x = v.transitionType === "wipeLeft" ? (entering ? W - w : 0) : entering ? 0 : W - w;
      ctx.beginPath();
      ctx.rect(x, 0, Math.max(0, w), H);
      ctx.clip();
      return true;
    }
    case "wipeUp":
    case "wipeDown": {
      const h = H * (entering ? p : 1 - p);
      const y = v.transitionType === "wipeUp" ? (entering ? H - h : 0) : entering ? 0 : H - h;
      ctx.beginPath();
      ctx.rect(0, y, W, Math.max(0, h));
      ctx.clip();
      return true;
    }
    case "wipeDiag": {
      // 斜线把画布切开：进场段只画 x + y <= d 那一侧。
      // 上一段不裁——对上一段用另一条斜线补不出互补区域，中间会漏出底色；它整幅垫在下面即可。
      if (!entering) return false;
      const d = p * (W + H);
      const corners: [number, number][] = [
        [0, 0],
        [W, 0],
        [W, H],
        [0, H],
      ];
      const inside = (pt: [number, number]) => pt[0] + pt[1] <= d;
      const poly: [number, number][] = [];
      for (let i = 0; i < corners.length; i++) {
        const cur = corners[i];
        const next = corners[(i + 1) % corners.length];
        if (inside(cur)) poly.push(cur);
        if (inside(cur) !== inside(next)) {
          const dx = next[0] - cur[0];
          const dy = next[1] - cur[1];
          const t = (d - cur[0] - cur[1]) / (dx + dy);
          poly.push([cur[0] + dx * t, cur[1] + dy * t]);
        }
      }
      ctx.beginPath();
      if (poly.length >= 3) {
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
        ctx.closePath();
      } else {
        ctx.rect(0, 0, 0, 0);
      }
      ctx.clip();
      return true;
    }
    case "blinds": {
      // 横向百叶：每一条都从自己那条的顶边往下长，条与条之间同步。
      // 上一段不裁——补区域是每条的下半截，跟「从顶边算比例」补不出严丝合缝，索性整幅垫在下面
      if (!entering) return false;
      const count = 9;
      const barH = H / count;
      const frac = p;
      ctx.beginPath();
      for (let i = 0; i < count; i++) ctx.rect(0, i * barH, W, Math.max(0, barH * frac));
      ctx.clip();
      return true;
    }
    case "circle": {
      // 圆形由中心张开；上一段同理不裁，避免圆外那圈露出一条底色
      if (!entering) return false;
      const max = Math.hypot(W, H) / 2;
      const r = max * p;
      ctx.beginPath();
      ctx.arc(W / 2, H / 2, Math.max(0, r), 0, Math.PI * 2);
      ctx.clip();
      return true;
    }
    default:
      return false;
  }
}

/* ---------------------------------------------------------------- 蒙版 */

/** 软蒙版要两张跟画布同尺寸的暂存画布；按需建、复用，别每帧 new 一张 */
let scratchMedia: HTMLCanvasElement | null = null;
let scratchMask: HTMLCanvasElement | null = null;
let scratchShape: HTMLCanvasElement | null = null;
let scratchBase: HTMLCanvasElement | null = null;
let scratchClip: HTMLCanvasElement | null = null;
let measureCanvasRef: HTMLCanvasElement | null = null;

function scratch(kind: "media" | "mask" | "shape" | "base" | "clip", W: number, H: number): HTMLCanvasElement {
  let c =
    kind === "media"
      ? scratchMedia
      : kind === "mask"
        ? scratchMask
        : kind === "shape"
          ? scratchShape
          : kind === "base"
            ? scratchBase
            : scratchClip;
  if (!c) {
    c = document.createElement("canvas");
    if (kind === "media") scratchMedia = c;
    else if (kind === "mask") scratchMask = c;
    else if (kind === "shape") scratchShape = c;
    else if (kind === "base") scratchBase = c;
    else scratchClip = c;
  }
  if (c.width !== W || c.height !== H) {
    c.width = W;
    c.height = H;
  }
  return c;
}

const hasMask = (clip: Clip) => clip.maskKind !== "none";

/** 蒙版这一帧的形态：宽高是画面比例，位置是画面内的相对偏移 */
export interface MaskParams {
  kind: Clip["maskKind"];
  w: number;
  h: number;
  x: number;
  y: number;
  rotate: number;
  feather: number;
}

/** 蒙版宽高/位置都能打关键帧，和缩放一样逐帧采样；follow 是跟随主体的额外偏移（画面比例） */
function maskParams(clip: Clip, local: number, follow?: { x: number; y: number } | null): MaskParams {
  return {
    kind: clip.maskKind,
    w: Math.max(0.01, sampleProp(clip, "maskW", local)),
    h: Math.max(0.01, sampleProp(clip, "maskH", local)),
    x: sampleProp(clip, "maskX", local) + (follow?.x ?? 0),
    y: sampleProp(clip, "maskY", local) + (follow?.y ?? 0),
    rotate: clip.maskRotate,
    feather: clamp01(clip.maskFeather),
  };
}

/** 硬边蒙版：直接在片段自己的坐标系里裁，矩形/椭圆都按片段画面比例算，位置偏移以画面中心为原点 */
function clipMaskPath(
  ctx: CanvasRenderingContext2D,
  mask: MaskParams,
  cw: number,
  ch: number,
  inset = 0
) {
  // inset 给叠加层用：羽化那一圈画面已经半透明，叠加层收进完全不透明的核心
  const w = Math.max(1, cw * mask.w - inset * 2);
  const h = Math.max(1, ch * mask.h - inset * 2);
  ctx.translate(mask.x * cw, mask.y * ch);
  const rot = (mask.rotate * Math.PI) / 180;
  if (rot) ctx.rotate(rot);
  ctx.beginPath();
  if (mask.kind === "rect") ctx.rect(-w / 2, -h / 2, w, h);
  else ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
  ctx.clip();
  if (rot) ctx.rotate(-rot);
  ctx.translate(-mask.x * cw, -mask.y * ch);
}

/** 片段画面的圆角矩形路径：以画面中心为原点，尺寸按片段自己的画面算 */
function roundedFramePath(ctx: CanvasRenderingContext2D, w: number, h: number, r: number) {
  const x = -w / 2;
  const y = -h / 2;
  const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
  ctx.beginPath();
  if (rr < 0.01) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/**
 * 软边蒙版：先把画面按变换画进整张暂存画布，再用「只留下蒙版区域」的方式裁掉外面。
 * 线性蒙版也走这里——它本来就是一条渐变，无法用 clip() 表示羽化。
 */
function maskedLayer(
  clip: Clip,
  mask: MaskParams,
  src: FrameSource,
  crop: { sx: number; sy: number; cw: number; ch: number },
  W: number,
  H: number,
  scale: number,
  x: number,
  y: number,
  rotate: number,
  filter: string
): HTMLCanvasElement {
  const { sx, sy, cw, ch } = crop;
  const media = scratch("media", W, H);
  const mctx = media.getContext("2d");
  const maskCanvas = scratch("mask", W, H);
  const kctx = maskCanvas.getContext("2d");
  if (!mctx || !kctx) return media;

  mctx.setTransform(1, 0, 0, 1, 0, 0);
  mctx.clearRect(0, 0, W, H);
  mctx.save();
  if (filter) mctx.filter = filter;
  mctx.translate(x, y);
  if (rotate) mctx.rotate(rotate);
  mctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  mctx.drawImage(src as CanvasImageSource, sx, sy, cw, ch, -cw / 2, -ch / 2, cw, ch);
  mctx.restore();

  kctx.setTransform(1, 0, 0, 1, 0, 0);
  kctx.clearRect(0, 0, W, H);
  kctx.save();
  kctx.translate(x, y);
  if (rotate) kctx.rotate(rotate);
  kctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  const boxW = Math.max(1, cw * mask.w);
  const boxH = Math.max(1, ch * mask.h);
  kctx.translate(mask.x * cw, mask.y * ch);
  const maskRot = (mask.rotate * Math.PI) / 180;
  if (maskRot) kctx.rotate(maskRot);
  const feather = mask.feather;
  if (mask.kind === "linear") {
    const g = kctx.createLinearGradient(-boxW / 2, 0, boxW / 2, 0);
    const soft = Math.max(0.001, Math.min(0.98, feather));
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.5 - soft / 2, "rgba(255,255,255,1)");
    g.addColorStop(0.5 + soft / 2, "rgba(255,255,255,0)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    kctx.fillStyle = g;
  } else {
    const blur = feather * 0.35 * Math.min(boxW, boxH);
    if (blur > 0.3) kctx.filter = `blur(${blur.toFixed(1)}px)`;
    // 形状先放大一个模糊半径，软边中心才落在用户设定的边界上
    const grow = blur * 1.6;
    kctx.fillStyle = "#ffffff";
    kctx.beginPath();
    if (mask.kind === "rect") kctx.rect(-boxW / 2 - grow, -boxH / 2 - grow, boxW + grow * 2, boxH + grow * 2);
    else kctx.ellipse(0, 0, Math.max(1, boxW / 2 + grow), Math.max(1, boxH / 2 + grow), 0, 0, Math.PI * 2);
    kctx.fill();
  }
  kctx.restore();

  mctx.globalCompositeOperation = "destination-in";
  mctx.drawImage(maskCanvas, 0, 0);
  mctx.globalCompositeOperation = "source-over";
  return media;
}

/**
 * 叠加蒙版这一帧的实际参数：有蒙版关键帧就按片段内秒数线性插值，没有就用面板上的静态值。
 * 蒙版关键帧存在蒙版自己身上（ClipMask.keys），裁剪/分割时会跟着片段重新切。
 */
function sampleMaskProp(mask: ClipMask, prop: MaskKeyedProp, local: number, fallback: number): number {
  const list = mask.keys?.[prop];
  if (!list || !list.length) return fallback;
  if (local <= list[0].t) return list[0].v;
  const last = list[list.length - 1];
  if (local >= last.t) return last.v;
  for (let i = 0; i < list.length - 1; i++) {
    const a = list[i];
    const b = list[i + 1];
    if (local >= a.t && local <= b.t) {
      const span = b.t - a.t;
      if (span <= 0) return b.v;
      return a.v + (b.v - a.v) * ((local - a.t) / span);
    }
  }
  return fallback;
}

/** 蒙版画进蒙版画布：支持逐帧参数、边缘扩展、羽化与反相；follow 是跟随主体跟踪的像素偏移 */
function buildMultiMask(
  mctx: CanvasRenderingContext2D,
  masks: ClipMask[],
  W: number,
  H: number,
  local: number,
  follow: { x: number; y: number } | null
) {
  mctx.setTransform(1, 0, 0, 1, 0, 0);
  mctx.globalCompositeOperation = "source-over";
  mctx.clearRect(0, 0, W, H);
  const fx = follow?.x ?? 0;
  const fy = follow?.y ?? 0;
  for (const m of masks) {
    const shapeCanvas = scratch("shape", W, H);
    const sctx = shapeCanvas.getContext("2d");
    if (!sctx) continue;
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.globalCompositeOperation = "source-over";
    sctx.globalAlpha = 1;
    sctx.filter = "none";
    sctx.clearRect(0, 0, W, H);
    sctx.save();

    // 逐帧取值：位置/大小/角度/羽化/扩展都能打关键帧
    const mx = sampleMaskProp(m, "x", local, m.x);
    const my = sampleMaskProp(m, "y", local, m.y);
    const mw = Math.max(0.01, sampleMaskProp(m, "w", local, m.w));
    const mh = Math.max(0.01, sampleMaskProp(m, "h", local, m.h));
    const mRotate = sampleMaskProp(m, "rotate", local, m.rotate);
    const feather = clamp01(sampleMaskProp(m, "feather", local, m.feather));
    const expand = Math.max(-0.5, Math.min(0.5, sampleMaskProp(m, "expand", local, m.expand ?? 0)));

    const cx = mx * W + fx;
    const cy = my * H + fy;
    const boxW = Math.max(1, mw * W);
    const boxH = Math.max(1, mh * H);
    const blur = feather * 0.35 * Math.min(boxW, boxH);
    // 扩展：正数往外、负数往里，按画面短边换算成像素；和羽化的外扩量叠加
    const growPx = expand * Math.min(W, H);
    sctx.translate(cx, cy);
    if (mRotate) sctx.rotate((mRotate * Math.PI) / 180);
    sctx.fillStyle = "#ffffff";
    sctx.strokeStyle = "#ffffff";
    sctx.lineCap = "round";
    sctx.lineJoin = "round";
    if (blur > 0.3) sctx.filter = `blur(${blur.toFixed(1)}px)`;

    if (m.shape === "path" || m.shape === "brush") {
      const pts = m.points;
      if (pts.length >= 2) {
        sctx.beginPath();
        if (m.shape === "path") {
          // 自由路径：以轮廓中心为基准缩放点，扩展/收缩都能用同一套
          let ax = 0;
          let ay = 0;
          for (const p of pts) {
            ax += p.x * W;
            ay += p.y * H;
          }
          ax /= pts.length;
          ay /= pts.length;
          let radius = 6;
          for (const p of pts) radius = Math.max(radius, Math.hypot(p.x * W - ax, p.y * H - ay));
          const k = Math.max(0.05, 1 + growPx / radius);
          for (let i = 0; i < pts.length; i++) {
            const px = ax + (pts[i].x * W - ax) * k - cx;
            const py = ay + (pts[i].y * H - ay) * k - cy;
            if (i === 0) sctx.moveTo(px, py);
            else sctx.lineTo(px, py);
          }
        } else {
          for (let i = 0; i < pts.length; i++) {
            const px = pts[i].x * W - cx;
            const py = pts[i].y * H - cy;
            if (i === 0) sctx.moveTo(px, py);
            else sctx.lineTo(px, py);
          }
        }
        if (m.shape === "path") {
          if (pts.length >= 3) {
            sctx.closePath();
            sctx.fill();
          } else {
            sctx.lineWidth = Math.max(1, m.brush * Math.min(W, H) + growPx * 2);
            sctx.stroke();
          }
        } else {
          sctx.lineWidth = Math.max(1, m.brush * Math.min(W, H) + growPx * 2);
          sctx.stroke();
        }
      }
    } else if (m.shape === "linear") {
      // 线性：从左边全留到右边全丢，羽化宽度就是这个渐变带
      const soft = Math.max(0.001, Math.min(0.98, feather));
      const g = sctx.createLinearGradient(-boxW / 2, 0, boxW / 2, 0);
      g.addColorStop(0, "rgba(255,255,255,1)");
      g.addColorStop(0.5 - soft / 2, "rgba(255,255,255,1)");
      g.addColorStop(0.5 + soft / 2, "rgba(255,255,255,0)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      sctx.fillStyle = g;
      sctx.fillRect(-boxW / 2, -boxH / 2, boxW, boxH);
    } else {
      const grow = blur * 1.6 + growPx;
      sctx.beginPath();
      if (m.shape === "ellipse") {
        sctx.ellipse(0, 0, Math.max(1, boxW / 2 + grow), Math.max(1, boxH / 2 + grow), 0, 0, Math.PI * 2);
      } else {
        sctx.rect(-boxW / 2 - grow, -boxH / 2 - grow, Math.max(1, boxW + grow * 2), Math.max(1, boxH + grow * 2));
      }
      sctx.fill();
    }
    sctx.restore();

    if (m.inverted) {
      // 反相：把形状之外全部填白。xor 对软边同样有效，羽化不会硬切
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.globalCompositeOperation = "xor";
      sctx.fillStyle = "#ffffff";
      sctx.fillRect(0, 0, W, H);
      sctx.globalCompositeOperation = "source-over";
    }
    mctx.globalCompositeOperation = m.op === "subtract" ? "destination-out" : "source-over";
    mctx.drawImage(shapeCanvas, 0, 0);
  }
  mctx.globalCompositeOperation = "source-over";
}

/** 多蒙版版本的 maskedLayer：画面照常画，蒙版按整张画布算 */
function multiMaskedLayer(
  clip: Clip,
  masks: ClipMask[],
  src: FrameSource,
  crop: { sx: number; sy: number; cw: number; ch: number },
  W: number,
  H: number,
  scale: number,
  x: number,
  y: number,
  rotate: number,
  filter: string,
  local: number,
  follow: { x: number; y: number } | null
): HTMLCanvasElement {
  const { sx, sy, cw, ch } = crop;
  const media = scratch("media", W, H);
  const mctx = media.getContext("2d");
  const maskCanvas = scratch("mask", W, H);
  const kctx = maskCanvas.getContext("2d");
  if (!mctx || !kctx) return media;

  mctx.setTransform(1, 0, 0, 1, 0, 0);
  mctx.globalCompositeOperation = "source-over";
  mctx.clearRect(0, 0, W, H);
  mctx.save();
  if (filter) mctx.filter = filter;
  mctx.translate(x, y);
  if (rotate) mctx.rotate(rotate);
  mctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  mctx.drawImage(src as CanvasImageSource, sx, sy, cw, ch, -cw / 2, -ch / 2, cw, ch);
  mctx.restore();

  buildMultiMask(kctx, masks, W, H, local, follow);
  mctx.globalCompositeOperation = "destination-in";
  mctx.drawImage(maskCanvas, 0, 0);
  mctx.globalCompositeOperation = "source-over";
  return media;
}

/** 片段自带的调色参数；调整层也走这一份 */
function gradeParamsOf(clip: Clip): GradeParams {
  return {
    lut: clip.lut,
    lutMix: clip.lutMix,
    curves: clip.curves,
    hsl: clip.hsl,
    temperature: clip.temperature ?? 0,
    tint: clip.tint ?? 0,
    sharpen: clip.sharpen ?? 0,
  };
}

/** 暗角：中心透明、四角压暗，只在当前片段上盖一层 */
function drawVignette(ctx: CanvasRenderingContext2D, W: number, H: number, amount: number) {
  if (amount <= 0) return;
  const gradient = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.hypot(W, H) * 0.55);
  gradient.addColorStop(0, "rgba(0,0,0,0)");
  gradient.addColorStop(1, `rgba(0,0,0,${Math.min(1, amount * 0.9).toFixed(3)})`);
  ctx.save();
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

/* ---------------------------------------------------------------- 动态特效 */

type FxMap = Partial<Record<EffectKind, number>>;

function fxOf(clip: Clip): FxMap {
  const out: FxMap = {};
  for (const e of clip.effects ?? []) if (e.amount > 0) out[e.type] = clamp01(e.amount);
  return out;
}

/**
 * 预览与导出必须挑到同一个随机数，所以不能用 Math.random()：
 * 用「帧号 + 盐」做哈希，同一帧在两边算出来的值一样，导出的抖动/故障才不会跟预览对不上。
 */
function hash01(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

interface FxTransform {
  /** 画布像素 */
  dx: number;
  dy: number;
  /** 弧度 */
  rotate: number;
  scale: number;
}

/** 变换类特效（抖动/心跳/呼吸缩放/旋转）并到片段自己的摆位上，不额外占显存 */
function fxTransform(fx: FxMap, local: number, frame: number, W: number, H: number): FxTransform {
  const out: FxTransform = { dx: 0, dy: 0, rotate: 0, scale: 1 };
  const shake = fx.shake ?? 0;
  if (shake > 0) {
    const amp = shake * Math.min(W, H) * 0.018;
    out.dx = (hash01(frame * 2 + 1) - 0.5) * 2 * amp;
    out.dy = (hash01(frame * 2 + 2) - 0.5) * 2 * amp;
  }
  const pulse = fx.pulse ?? 0;
  if (pulse > 0) out.scale *= 1 + Math.sin(local * Math.PI * 2 * 1.25) * pulse * 0.06;
  const zoom = fx.zoom ?? 0;
  if (zoom > 0) out.scale *= 1 + ((1 - Math.cos((local * Math.PI * 2) / 4)) / 2) * zoom * 0.14;
  const spin = fx.spin ?? 0;
  if (spin > 0) out.rotate += (local * spin * Math.PI) / 3;
  return out;
}

/** 颗粒用一张固定的噪声贴片；每帧只挪起点，所以预览与导出看到的是同一组颗粒 */
let noiseTile: HTMLCanvasElement | null = null;

function grainTile(): HTMLCanvasElement {
  if (noiseTile) return noiseTile;
  const tile = document.createElement("canvas");
  tile.width = 128;
  tile.height = 128;
  const tctx = tile.getContext("2d");
  if (tctx) {
    const img = tctx.createImageData(128, 128);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.floor(hash01(i * 0.25 + 1) * 256);
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    tctx.putImageData(img, 0, 0);
  }
  noiseTile = tile;
  return tile;
}

/** 颗粒图案按上下文缓存：每帧都 createPattern 会白白造对象，偏移靠 setTransform 改 */
const grainPatterns = new WeakMap<CanvasRenderingContext2D, CanvasPattern | null>();

function grainPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  const hit = grainPatterns.get(ctx);
  if (hit !== undefined) return hit;
  const pat = ctx.createPattern(grainTile(), "repeat");
  grainPatterns.set(ctx, pat);
  return pat;
}

/** 把片段内容（变换 + 滤镜 + 蒙版）先画进暂存画布，供发光/重影/故障复用，避免重复算滤镜 */
function clipLayer(
  clip: Clip,
  mask: MaskParams | null,
  src: FrameSource,
  crop: { sx: number; sy: number; cw: number; ch: number },
  W: number,
  H: number,
  scale: number,
  x: number,
  y: number,
  rotate: number,
  filter: string
): HTMLCanvasElement {
  const { sx, sy, cw, ch } = crop;
  const layer = scratch("media", W, H);
  const lctx = layer.getContext("2d");
  if (!lctx) return layer;
  lctx.setTransform(1, 0, 0, 1, 0, 0);
  lctx.clearRect(0, 0, W, H);
  lctx.save();
  if (filter) lctx.filter = filter;
  lctx.translate(x, y);
  if (rotate) lctx.rotate(rotate);
  lctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  if (mask) clipMaskPath(lctx, mask, cw, ch);
  lctx.drawImage(src as CanvasImageSource, sx, sy, cw, ch, -cw / 2, -ch / 2, cw, ch);
  lctx.restore();
  return layer;
}

/** 发光/重影/故障：拿画好的片段层再叠几遍，主画面最后盖上去，光晕与错位从边缘露出来 */
function drawFxPasses(
  ctx: CanvasRenderingContext2D,
  layer: HTMLCanvasElement,
  fx: FxMap,
  frame: number,
  W: number,
  H: number,
  alpha: number,
  extraGlitch = 0
) {
  const glow = fx.glow ?? 0;
  const ghost = fx.ghost ?? 0;
  const glitch = Math.max(fx.glitch ?? 0, clamp01(extraGlitch));
  if (!glow && !ghost && !glitch) return;
  // 转场里有一段是接近全透明的，这时候别再做整屏模糊/切片
  if (alpha <= 0.001) return;
  if (glow > 0) {
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.globalAlpha = alpha * glow * 0.55;
    ctx.filter = `blur(${((H / BASE_H) * 8).toFixed(1)}px) brightness(1.2)`;
    ctx.drawImage(layer, 0, 0);
    ctx.restore();
  }
  if (ghost > 0) {
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = alpha * ghost * 0.4;
    const off = Math.max(2, W * 0.009 * ghost);
    ctx.drawImage(layer, -off, 0);
    ctx.drawImage(layer, off, 0);
    ctx.restore();
  }
  if (glitch > 0) {
    ctx.save();
    ctx.globalAlpha = alpha;
    for (let i = 0; i < 7; i++) {
      if (hash01(frame * 5 + i) > 0.55) continue;
      const sy = hash01(frame * 7 + i * 3) * H;
      const sh = Math.max(2, H * (0.01 + hash01(frame * 11 + i) * 0.05));
      const dx = (hash01(frame * 13 + i) - 0.5) * W * 0.16 * glitch;
      ctx.drawImage(layer, 0, sy, W, sh, dx, sy, W, sh);
    }
    ctx.restore();
  }
}

/** 颗粒/扫描线/老电影/闪白：只在片段自己的矩形里盖，别糊到画布上别的片段 */
function fxOverlays(
  ctx: CanvasRenderingContext2D,
  v: VisibleClip,
  fx: FxMap,
  local: number,
  frame: number,
  H: number,
  cw: number,
  ch: number,
  x: number,
  y: number,
  rotate: number,
  scale: number,
  opacity = 1
) {
  const { clip } = v;
  const grain = fx.grain ?? 0;
  const scan = fx.scanline ?? 0;
  const old = fx.oldfilm ?? 0;
  const flash = fx.flash ?? 0;
  if (!grain && !scan && !old && !flash) return;
  // 单片隔离层里不重复乘 clip opacity/visibility，也不提前裁转场；最后一次合成统一处理。
  const alpha = clamp01(opacity);
  if (alpha <= 0.001) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y);
  if (rotate) ctx.rotate(rotate);
  ctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  // 叠加层跟着转场一起糊：画面在虚化，颗粒不该还是清清楚楚的
  const blur = clamp01(v.extraBlur ?? 0);
  if (blur > 0.001) ctx.filter = `blur(${((blur * 18 * H) / BASE_H).toFixed(1)}px)`;
  if (hasMask(clip)) {
    const mask = maskParams(clip, local);
    ctx.translate(mask.x * cw, mask.y * ch);
    const maskRot = (mask.rotate * Math.PI) / 180;
    if (mask.kind === "linear") {
      // 线性蒙版有一半完全透明：叠加层只落在不透明那一侧，免得颗粒/扫描线浮在透明区上
      const boxW = Math.max(1, cw * mask.w);
      const boxH = Math.max(1, ch * mask.h);
      const soft = Math.max(0.001, Math.min(0.98, mask.feather));
      if (maskRot) ctx.rotate(maskRot);
      ctx.beginPath();
      ctx.rect(-boxW / 2, -boxH / 2, Math.max(1, boxW * (0.5 - soft / 2)), boxH);
      ctx.clip();
      if (maskRot) ctx.rotate(-maskRot);
    } else {
      // 羽化那一圈画面已经半透明，叠加层收进完全不透明的核心，别糊出一圈光晕
      const inset = mask.feather > 0.001 ? mask.feather * 0.35 * Math.min(cw * mask.w, ch * mask.h) : 0;
      clipMaskPath(ctx, mask, cw, ch, inset);
    }
    ctx.translate(-mask.x * cw, -mask.y * ch);
  }
  ctx.beginPath();
  ctx.rect(-cw / 2, -ch / 2, cw, ch);
  ctx.clip();

  if (grain > 0) {
    const pat = grainPattern(ctx);
    if (pat) {
      const ox = Math.floor(hash01(frame + 1) * 128);
      const oy = Math.floor(hash01(frame + 2) * 128);
      try {
        pat.setTransform(new DOMMatrix().translateSelf(ox, oy));
      } catch {
        // 少数老内核没有 setTransform：颗粒仍在，只是不逐帧挪
      }
      ctx.globalCompositeOperation = "overlay";
      ctx.globalAlpha = alpha * grain * 0.35;
      ctx.fillStyle = pat;
      ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
    }
  }

  if (scan > 0) {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#000000";
    ctx.globalAlpha = alpha * scan * 0.3;
    const step = Math.max(1, ch / 240);
    for (let yy = -ch / 2; yy < ch / 2; yy += step * 2) ctx.fillRect(-cw / 2, yy, cw, step);
    const band = (((local / 3) % 1) + 1) % 1;
    ctx.globalAlpha = alpha * scan * 0.12;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(-cw / 2, -ch / 2 + band * ch, cw, Math.max(2, ch * 0.06));
  }

  if (old > 0) {
    ctx.globalCompositeOperation = "overlay";
    ctx.globalAlpha = alpha * old * 0.45;
    ctx.fillStyle = "#ffcf8f";
    ctx.fillRect(-cw / 2, -ch / 2, cw, ch);

    ctx.globalCompositeOperation = "source-over";
    for (let i = 0; i < 3; i++) {
      const sx = (hash01(frame * 7 + i) - 0.5) * cw;
      ctx.globalAlpha = alpha * old * (0.06 + hash01(frame * 11 + i) * 0.18);
      ctx.fillStyle = i % 2 === 0 ? "#fffbe8" : "#241305";
      ctx.fillRect(sx, -ch / 2, Math.max(1, cw * 0.002), ch);
    }

    const g = ctx.createRadialGradient(0, 0, Math.min(cw, ch) * 0.22, 0, 0, Math.hypot(cw, ch) * 0.62);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(1, `rgba(24,12,0,${(0.55 * old).toFixed(3)})`);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = g;
    ctx.fillRect(-cw / 2, -ch / 2, cw, ch);

    // 老放映机灯泡的亮度忽明忽暗
    ctx.globalAlpha = alpha * old * 0.16 * hash01(frame * 17);
    ctx.fillStyle = "#000000";
    ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
  }

  if (flash > 0) {
    const pulse = Math.max(0, Math.sin(local * Math.PI * 3));
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = alpha * flash * 0.65 * pulse;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(-cw / 2, -ch / 2, cw, ch);
  }

  ctx.restore();
}

/**
 * 马赛克跟随：把主体框里的画面压成粗像素再贴回去，位置逐帧取跟踪轨迹。
 * 先画小画布再关掉平滑放大，浏览器就不会把色块糊回去，格子边界是硬的。
 */
let mosaicCanvas: HTMLCanvasElement | null = null;

function drawMosaic(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  src: FrameSource,
  sw: number,
  sh: number,
  l: number,
  t: number,
  cw: number,
  ch: number,
  x: number,
  y: number,
  rotate: number,
  scale: number,
  alpha: number,
  local: number
) {
  if (!clip.mosaicOn) return;
  const box = clip.trackBox;
  if (box.w <= 0.001 || box.h <= 0.001) return;
  const pt = clip.trackPath.length ? samplePath(clip.trackPath, local / Math.max(0.001, clip.duration)) : null;
  const cx = clamp01(pt ? pt.x : box.x);
  const cy = clamp01(pt ? pt.y : box.y);
  // 源坐标里的框；先按裁剪窗裁掉超出部分，否则贴回去会被拉变形、或糊到裁掉的区域外面
  const sww = box.w * sw;
  const shh = box.h * sh;
  const x0 = Math.max(sw * l, cx * sw - sww / 2);
  const y0 = Math.max(sh * t, cy * sh - shh / 2);
  const x1 = Math.min(sw * l + cw, cx * sw + sww / 2);
  const y1 = Math.min(sh * t + ch, cy * sh + shh / 2);
  const vw = x1 - x0;
  const vh = y1 - y0;
  if (vw < 2 || vh < 2) return;
  const outW = vw * scale;
  const outH = vh * scale;
  if (outW < 3 || outH < 3) return;
  const block = Math.max(4, (0.035 + clamp01(clip.mosaicStrength) * 0.12) * Math.min(outW, outH));
  const tw = Math.max(2, Math.min(120, Math.round(outW / block)));
  const th = Math.max(2, Math.min(120, Math.round(outH / block)));
  if (!mosaicCanvas) mosaicCanvas = document.createElement("canvas");
  mosaicCanvas.width = tw;
  mosaicCanvas.height = th;
  const mc = mosaicCanvas.getContext("2d");
  if (!mc) return;
  mc.clearRect(0, 0, tw, th);
  mc.imageSmoothingEnabled = true;
  try {
    mc.drawImage(src as CanvasImageSource, x0, y0, vw, vh, 0, 0, tw, th);
  } catch {
    return;
  }
  // 框在片段本地坐标里的位置：源像素 → 裁剪后的画面 → 以画面中心为原点
  const lx = x0 - sw * l - cw / 2;
  const ly = y0 - sh * t - ch / 2;
  ctx.save();
  ctx.filter = "none";
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = "source-over";
  ctx.translate(x, y);
  if (rotate) ctx.rotate(rotate);
  ctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(mosaicCanvas, lx, ly, vw, vh);
  ctx.restore();
}

/**
 * 手绘马赛克：笔画按画布比例存，在画布坐标系里把「整块像素化的画面」裁成笔画形状再贴回去。
 * 跟踪框负责跟着主体走，手绘负责补它漏掉的东西（手、车牌、背景里的路人）。
 * 一笔一笔画的粗细可以不同，所以先把所有笔画并到一张蒙版画布，再一次性 destination-in。
 */
function drawMosaicStrokes(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  src: FrameSource,
  sw: number,
  sh: number,
  l: number,
  t: number,
  cw: number,
  ch: number,
  W: number,
  H: number,
  x: number,
  y: number,
  rotate: number,
  scale: number,
  alpha: number
) {
  const strokes = clip.mosaicStrokes;
  if (!strokes?.length) return;
  const outW = cw * scale;
  const outH = ch * scale;
  if (outW < 3 || outH < 3) return;
  const block = Math.max(4, (0.035 + clamp01(clip.mosaicStrength) * 0.12) * Math.min(outW, outH));
  const tw = Math.max(2, Math.min(120, Math.round(outW / block)));
  const th = Math.max(2, Math.min(120, Math.round(outH / block)));
  if (!mosaicCanvas) mosaicCanvas = document.createElement("canvas");
  mosaicCanvas.width = tw;
  mosaicCanvas.height = th;
  const mc = mosaicCanvas.getContext("2d");
  if (!mc) return;
  mc.clearRect(0, 0, tw, th);
  mc.imageSmoothingEnabled = true;
  try {
    mc.drawImage(src as CanvasImageSource, sw * l, sh * t, cw, ch, 0, 0, tw, th);
  } catch {
    return;
  }

  // 笔画并集：单独描进形状画布，粗细各按各的来；多次 destination-in 会求交不是求并
  const strokeMask = scratch("shape", W, H);
  const kctx = strokeMask.getContext("2d");
  if (!kctx) return;
  kctx.setTransform(1, 0, 0, 1, 0, 0);
  kctx.globalCompositeOperation = "source-over";
  kctx.globalAlpha = 1;
  kctx.filter = "none";
  kctx.clearRect(0, 0, W, H);
  kctx.fillStyle = "#ffffff";
  kctx.strokeStyle = "#ffffff";
  kctx.lineCap = "round";
  kctx.lineJoin = "round";
  const side = Math.min(W, H);
  for (const s of strokes) {
    const pts = s.points;
    if (!pts.length) continue;
    const radius = Math.max(2, s.brush * side) / 2;
    if (pts.length === 1) {
      kctx.beginPath();
      kctx.arc(pts[0].x * W, pts[0].y * H, radius, 0, Math.PI * 2);
      kctx.fill();
      continue;
    }
    kctx.beginPath();
    kctx.moveTo(pts[0].x * W, pts[0].y * H);
    for (let i = 1; i < pts.length; i++) kctx.lineTo(pts[i].x * W, pts[i].y * H);
    kctx.lineWidth = radius * 2;
    kctx.stroke();
  }

  const layer = scratch("media", W, H);
  const lctx = layer.getContext("2d");
  if (!lctx) return;
  lctx.setTransform(1, 0, 0, 1, 0, 0);
  lctx.globalCompositeOperation = "source-over";
  lctx.clearRect(0, 0, W, H);
  lctx.save();
  lctx.translate(x, y);
  if (rotate) lctx.rotate(rotate);
  lctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
  lctx.imageSmoothingEnabled = false;
  lctx.drawImage(mosaicCanvas, -cw / 2, -ch / 2, cw, ch);
  lctx.restore();
  lctx.globalCompositeOperation = "destination-in";
  lctx.drawImage(strokeMask, 0, 0);
  lctx.globalCompositeOperation = "source-over";

  ctx.save();
  ctx.filter = "none";
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = "source-over";
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

function drawMediaClip(
  ctx: CanvasRenderingContext2D,
  v: VisibleClip,
  source: FrameSource,
  W: number,
  H: number,
  local: number,
  proj: Project,
  mode: PersonRenderMode
) {
  const { clip } = v;
  const keyed = preparedSource(clip, source, `${clip.id}@${Math.round(local * (proj.fps || 30))}`, mode);
  // 调色在裁剪/蒙版之前做：整张源画面调好，再按取景框裁；调整层在 drawLevel 里另走一条
  const grade = gradeParamsOf(clip);
  const graded = gradeActive(grade)
    ? (gradeSource(keyed as CanvasImageSource, sourceSize(keyed).w, sourceSize(keyed).h, grade) as FrameSource)
    : keyed;
  const src = graded;
  const { w: sw, h: sh } = sourceSize(src);
  if (!sw || !sh) return;
  // 裁剪只改「取源画面的哪一块」：位置、缩放、旋转仍按裁完的那块算。
  // 四边都能打关键帧，画面可以随时间推移一点点露出或裁掉。
  const l = clamp01(sampleProp(clip, "cropL", local));
  const t = clamp01(sampleProp(clip, "cropT", local));
  const r = clamp01(sampleProp(clip, "cropR", local));
  const b = clamp01(sampleProp(clip, "cropB", local));
  const cw = Math.max(1, sw * (1 - l - r));
  const ch = Math.max(1, sh * (1 - t - b));

  const fx = fxOf(clip);
  const frame = Math.max(0, Math.round(local * (proj.fps || 30)));
  const fxt = fxTransform(fx, local, frame, W, H);
  // 进退场：淡入淡出 / 滑入滑出 / 缩放，和调色、蒙版一起叠在这一帧上
  const anim = clipAnimAt(clip, local);
  // 转场里的抖动转场与「抖动」特效共用同一套随机数，振幅直接相加
  const shakeAmp = clamp01(v.extraShake ?? 0) * Math.min(W, H) * 0.02;
  const shakeX = shakeAmp ? (hash01(frame * 17 + 3) - 0.5) * 2 * shakeAmp : 0;
  const shakeY = shakeAmp ? (hash01(frame * 19 + 4) - 0.5) * 2 * shakeAmp : 0;

  // 缩放走关键帧采样：以前这里直接用 clip.scale，打了缩放关键帧只有选中框在动，画面不动
  const scale =
    fitScale(clip, W, H, cw, ch, sampleProp(clip, "scale", local)) * v.extraScale * fxt.scale * anim.scale;
  // 防抖：分析出来的补偿量按画面比例存，乘以当前画面尺寸和强度；跟着缩放一起放大缩小
  const stabPt = clip.stabOn && clip.stabPath.length ? samplePath(clip.stabPath, local / Math.max(0.001, clip.duration)) : null;
  const stabK = clamp01(clip.stabStrength) * cw * scale;
  const x =
    sampleProp(clip, "x", local) * W + v.offsetX * W + fxt.dx + shakeX + anim.dx * W + (stabPt ? stabPt.x * stabK : 0);
  const y =
    sampleProp(clip, "y", local) * H +
    v.offsetY * H +
    fxt.dy +
    shakeY +
    anim.dy * H +
    (stabPt ? stabPt.y * stabK * (ch / Math.max(0.001, cw)) : 0);
  const rotate =
    (sampleProp(clip, "rotate", local) * Math.PI) / 180 + fxt.rotate + ((v.extraRotate ?? 0) * Math.PI) / 180;

  let filter = cssFilterFor(clip, H, local);
  const transitionBlur = clamp01(v.extraBlur ?? 0);
  if (transitionBlur > 0.001) {
    filter = `${filter} blur(${((transitionBlur * 18 * H) / BASE_H).toFixed(1)}px)`.trim();
  }

  const multi = clip.masks.length > 0;
  // 蒙版跟随主体：把跟踪轨迹相对主体框的位移换算成画布像素 / 片段画面比例，叠加到蒙版位置上。
  // 只补平移，不补旋转/缩放；没有跟踪轨迹时保持原样。
  const followPt =
    clip.maskTrack && clip.trackPath.length ? samplePath(clip.trackPath, local / Math.max(0.001, clip.duration)) : null;
  const followDx = followPt ? (followPt.x - clip.trackBox.x) * sw * scale : 0;
  const followDy = followPt ? (followPt.y - clip.trackBox.y) * sh * scale : 0;
  const maskFollow = followPt
    ? { x: followDx * (clip.flipH ? -1 : 1), y: followDy * (clip.flipV ? -1 : 1) }
    : null;
  const mask = !multi && hasMask(clip)
    ? maskParams(
        clip,
        local,
        followPt
          ? { x: maskFollow!.x / Math.max(1, cw * scale), y: maskFollow!.y / Math.max(1, ch * scale) }
          : null
      )
    : null;
  // 需要采样本片像素的效果走隔离层；普通片段直接合成，避免整屏画布反复拷贝。
  const softMask = !!mask && (mask.kind === "linear" || mask.feather > 0.001);
  const transitionGlitch = clamp01(v.extraGlitch ?? 0);
  // 圆角按画面短边算，跟着缩放/旋转走；边框宽度按 1080 换算，缩放时跟画面一起变粗变细
  const frameR = Math.max(0, Math.min(0.5, clip.radius || 0)) * Math.min(cw, ch);
  const borderPx = Math.max(0, (clip.borderWidth || 0) * (H / BASE_H));
  const alpha = Math.max(0, Math.min(1, sampleProp(clip, "opacity", local) * v.visibility * anim.alpha));
  if (alpha <= 0.001) return;

  const crop = { sx: sw * l, sy: sh * t, cw, ch };
  const overlayFx = fx.grain || fx.scanline || fx.oldfilm || fx.flash;
  const passFx = fx.glow || fx.ghost || fx.glitch || transitionGlitch;
  const vignette = clamp01(sampleProp(clip, "vignette", local));
  const needsIsolation =
    multi ||
    softMask ||
    clip.mosaicOn ||
    !!clip.mosaicStrokes?.length ||
    !!clip.eraseStrokes?.length ||
    clip.wmOn ||
    vignette > 0 ||
    !!overlayFx ||
    !!passFx;
  if (!needsIsolation) {
    ctx.save();
    transitionClip(ctx, v, W, H);
    ctx.globalAlpha = alpha;
    ctx.globalCompositeOperation = canvasBlend(clip.blend);
    ctx.filter = "none";
    ctx.translate(x, y);
    if (rotate) ctx.rotate(rotate);
    ctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
    ctx.save();
    if (filter) ctx.filter = filter;
    if (mask) clipMaskPath(ctx, mask, cw, ch);
    if (frameR > 0.5) {
      roundedFramePath(ctx, cw, ch, frameR);
      ctx.clip();
    }
    ctx.drawImage(src as CanvasImageSource, crop.sx, crop.sy, cw, ch, -cw / 2, -ch / 2, cw, ch);
    ctx.restore();
    if (borderPx > 0.2 && clip.borderColor) {
      const bw = Math.min(Math.min(cw, ch) * 0.45, borderPx / Math.max(0.0001, scale));
      ctx.lineWidth = bw;
      ctx.strokeStyle = clip.borderColor;
      roundedFramePath(ctx, cw - bw, ch - bw, Math.max(0, frameR - bw / 2));
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  const rendered = multi
    ? multiMaskedLayer(clip, clip.masks, src, crop, W, H, scale, x, y, rotate, filter, local, maskFollow)
    : softMask
      ? maskedLayer(clip, mask!, src, crop, W, H, scale, x, y, rotate, filter)
      : clipLayer(clip, mask, src, crop, W, H, scale, x, y, rotate, filter);

  // 单独的 base 不能被 drawMosaicStrokes 的内部 media scratch 覆盖，始终作为效果后的 alpha 约束。
  const base = scratch("base", W, H);
  const bctx = base.getContext("2d");
  if (!bctx) return;
  bctx.setTransform(1, 0, 0, 1, 0, 0);
  bctx.globalCompositeOperation = "source-over";
  bctx.globalAlpha = 1;
  bctx.filter = "none";
  bctx.clearRect(0, 0, W, H);
  if (frameR > 0.5) {
    bctx.save();
    bctx.translate(x, y);
    if (rotate) bctx.rotate(rotate);
    bctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
    roundedFramePath(bctx, cw, ch, frameR);
    bctx.clip();
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.drawImage(rendered, 0, 0);
    bctx.restore();
  } else {
    bctx.drawImage(rendered, 0, 0);
  }

  const layer = scratch("clip", W, H);
  const lctx = layer.getContext("2d");
  if (!lctx) return;
  lctx.setTransform(1, 0, 0, 1, 0, 0);
  lctx.globalCompositeOperation = "source-over";
  lctx.globalAlpha = 1;
  lctx.filter = "none";
  lctx.clearRect(0, 0, W, H);
  lctx.drawImage(base, 0, 0);

  // 以下效果只修改本片段的离屏像素；erase/watermark 采到的也只有这一层。
  drawMosaic(lctx, clip, src, sw, sh, l, t, cw, ch, x, y, rotate, scale, 1, local);
  drawMosaicStrokes(lctx, clip, src, sw, sh, l, t, cw, ch, W, H, x, y, rotate, scale, 1);
  drawEraseStrokes(lctx, clip, W, H, 1, { x, y, rotate, scale, cw, ch });
  drawWatermark(lctx, clip, W, H, local, 1, {
    x,
    y,
    rotate,
    scale,
    cw,
    ch,
    sw,
    sh,
    l,
    t,
    flipH: clip.flipH,
    flipV: clip.flipV,
  });

  // 多蒙版的叠加层不按画面矩形铺，避免颗粒/扫描线浮在蒙版透明区。
  if (!multi) fxOverlays(lctx, v, fx, local, frame, H, cw, ch, x, y, rotate, scale, 1);

  if (vignette > 0) drawVignette(lctx, W, H, vignette);

  // 内容效果不能填进源透明区或蒙版/圆角外面；发光/重影/故障仍可从 base 向外扩散。
  lctx.save();
  lctx.globalCompositeOperation = "destination-in";
  lctx.drawImage(base, 0, 0);
  lctx.restore();
  drawFxPasses(lctx, base, fx, frame, W, H, 1, transitionGlitch);

  // 边框最后画：画在圆角轮廓内侧，仍保留原先不被蒙版裁掉的行为。
  if (borderPx > 0.2 && clip.borderColor) {
    lctx.save();
    lctx.translate(x, y);
    if (rotate) lctx.rotate(rotate);
    lctx.scale(clip.flipH ? -scale : scale, clip.flipV ? -scale : scale);
    const bw = Math.min(Math.min(cw, ch) * 0.45, borderPx / Math.max(0.0001, scale));
    lctx.lineWidth = bw;
    lctx.strokeStyle = clip.borderColor;
    roundedFramePath(lctx, cw - bw, ch - bw, Math.max(0, frameR - bw / 2));
    lctx.stroke();
    lctx.restore();
  }

  // 转场、透明度、混合只在这里应用一次，整层（含 post-effects）一起落盘。
  ctx.save();
  transitionClip(ctx, v, W, H);
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = canvasBlend(clip.blend);
  ctx.filter = "none";
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}

/** 弹跳缓动：收尾几次回弹，做「弹跳」进出场 */
function easeOutBounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  let x = t;
  if (x < 1 / d1) return n1 * x * x;
  if (x < 2 / d1) return n1 * (x -= 1.5 / d1) * x + 0.75;
  if (x < 2.5 / d1) return n1 * (x -= 2.25 / d1) * x + 0.9375;
  return n1 * (x -= 2.625 / d1) * x + 0.984375;
}

/** 文字与形状共用的进出场；「打字机」只有文字层吃，形状忽略 */
function layerAnim(clip: Clip, local: number, H: number) {
  const anim = clip.textAnim;
  // 强度只放大位移/弹跳/闪烁幅度，不改变时长与缓动类型
  const strength = Math.min(2, Math.max(0.2, anim?.strength ?? 1));
  let alpha = 1;
  let liftY = 0;
  let scale = 1;
  let typed = 1;
  let strokeAlpha = 1;
  if (anim && anim.in !== "none" && anim.duration > 0 && local < anim.duration) {
    const p = Math.max(0, Math.min(1, local / anim.duration));
    if (anim.in === "fade") alpha *= p;
    else if (anim.in === "rise") liftY = (1 - p) * H * 0.12 * strength;
    else if (anim.in === "drop") liftY = -(1 - p) * H * 0.12 * strength;
    else if (anim.in === "bounce") {
      liftY = -(1 - easeOutBounce(p)) * H * 0.14 * strength;
      alpha *= Math.min(1, p * 4);
    } else if (anim.in === "zoom") scale = Math.max(0.05, 1 - (1 - p) * 0.4 * strength);
    else if (anim.in === "typewriter") typed = p;
    else if (anim.in === "strokeBlink") {
      // 描边忽明忽暗，越弱越收敛；末尾回到全亮，接上静止状态
      strokeAlpha = Math.min(1, 1 - (1 - Math.abs(Math.cos(p * Math.PI * 3))) * 0.9 * strength);
    }
  }
  if (anim && anim.out !== "none" && anim.duration > 0 && clip.duration - local < anim.duration) {
    const q = Math.max(0, Math.min(1, (clip.duration - local) / anim.duration));
    if (anim.out === "fade") alpha *= q;
    else if (anim.out === "fall") liftY = (1 - q) * H * 0.12 * strength;
    else if (anim.out === "bounce") {
      liftY = -(1 - easeOutBounce(q)) * H * 0.14 * strength;
      alpha *= Math.min(1, q * 4);
    } else if (anim.out === "zoom") scale = Math.max(0.05, 1 - (1 - q) * 0.4 * strength);
    else if (anim.out === "strokeBlink") {
      strokeAlpha = Math.min(strokeAlpha, Math.min(1, 1 - (1 - Math.abs(Math.cos(q * Math.PI * 3))) * 0.9 * strength));
    }
  }
  return { alpha, liftY, scale, typed, strokeAlpha };
}

/**
 * 文字与贴纸（emoji 就是文字层）：自动换行、描边、底条、阴影、下划线。
 * 换行按画布宽度算，中英混排时以「能放下就放」为准，不区分词边界，
 * 这样中文不会被拆到莫名其妙的地方，英文最多是把一个长单词断开。
 */
export function drawTextLayer(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  W: number,
  H: number,
  local: number,
  view?: { visibility: number; offsetX: number; offsetY: number; extraScale: number; extraRotate?: number }
) {
  if (clip.shape) {
    drawShapeLayer(ctx, clip, W, H, local, view);
    return;
  }
  const style: TextStyle = clip.text ?? defaultText();
  const k = H / BASE_H;
  const fontSize = Math.max(4, style.fontSize * k);
  const weight = style.bold ? "700" : "400";
  const italic = style.italic ? "italic " : "";
  const family = clip.sticker
    ? `${style.fontFamily}, "Segoe UI Emoji", "Apple Color Emoji", sans-serif`
    : `${style.fontFamily}, "Microsoft YaHei", sans-serif`;

  const anim = layerAnim(clip, local, H);
  // 描边闪烁只压低描边/发光这一层；没有描边也没有发光时退化成整行闪烁
  const strokeAlpha = Math.max(0, Math.min(1, anim.strokeAlpha));
  const flashBody = strokeAlpha < 0.999 && style.strokeWidth <= 0 && style.glowSize <= 0;
  let alpha = (view?.visibility ?? 1) * anim.alpha * (flashBody ? strokeAlpha : 1);
  const liftY = anim.liftY;
  const animScale = anim.scale;
  let text = style.text;
  if (anim.typed < 1) text = text.slice(0, Math.ceil(text.length * anim.typed));
  if (!text) return;

  ctx.save();
  ctx.font = `${italic}${weight} ${fontSize}px ${family}`;
  ctx.textBaseline = "top";
  const spacing = style.letterSpacing * k;
  if ("letterSpacing" in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${spacing}px`;
  }

  const maxW = W * 0.92;
  const maxChars = Math.max(0, Math.round(style.maxChars ?? 0));
  const lines = wrapLines(ctx, text, maxW, maxChars);

  // 双语字幕：译文画在主文字下面，小一号、同色系，跟着同一个图层缩放/旋转
  const sub = clip.sticker ? "" : (clip.subline ?? "").trim();
  const subFontSize = fontSize * 0.7;
  let subLines: string[] = [];
  if (sub) {
    ctx.font = `${italic}400 ${subFontSize}px ${family}`;
    subLines = wrapLines(ctx, sub, maxW, maxChars);
    ctx.font = `${italic}${weight} ${fontSize}px ${family}`;
  }

  // 逐字高亮：进度按这一段的时长均分到每个字，和台词大致同步
  const karaoke = clip.sticker ? null : clip.karaoke;
  const karaokeTotal = karaoke ? lines.reduce((n, l) => n + Array.from(l).length, 0) : 0;
  let karaokeLeft =
    karaoke && karaokeTotal
      ? Math.floor(karaokeTotal * Math.min(1, Math.max(0, local / Math.max(0.05, clip.duration))))
      : 0;

  const lineH = fontSize * style.lineHeight;
  const subLineH = subFontSize * style.lineHeight;
  const mainH = lines.length * lineH;
  const subGap = subLines.length ? fontSize * 0.22 : 0;
  const blockH = mainH + subGap + subLines.length * subLineH;

  const scale = sampleProp(clip, "scale", local) * (view?.extraScale ?? 1) * animScale;
  const rotate = ((sampleProp(clip, "rotate", local) + (view?.extraRotate ?? 0)) * Math.PI) / 180;
  const cx = sampleProp(clip, "x", local) * W + (view?.offsetX ?? 0) * W;
  const cy = sampleProp(clip, "y", local) * H + (view?.offsetY ?? 0) * H + liftY;
  ctx.globalAlpha = Math.max(0, Math.min(1, sampleProp(clip, "opacity", local) * alpha));
  ctx.translate(cx, cy);
  if (rotate) ctx.rotate(rotate);
  ctx.scale(scale, scale);

  const widths = lines.map((l) => measure(ctx, l, spacing));
  let subWidths: number[] = [];
  if (subLines.length) {
    ctx.font = `${italic}400 ${subFontSize}px ${family}`;
    subWidths = subLines.map((l) => measure(ctx, l, spacing));
    ctx.font = `${italic}${weight} ${fontSize}px ${family}`;
  }
  const blockW = Math.max(0, ...widths, ...subWidths);

  if (style.background) {
    const padX = fontSize * style.padding;
    const padY = fontSize * style.padding * 0.6;
    const bw = blockW + padX * 2;
    const bh = blockH + padY * 2;
    ctx.fillStyle = style.background;
    roundRect(ctx, -bw / 2, -bh / 2, bw, bh, style.radius * k);
    ctx.fill();
  }

  /** 画一行字（主文字/译文共用）；size 决定立体层数与渐变范围，正文传 fontSize 行为不变 */
  const drawRun = (line: string, x: number, y: number, size: number, runWidth: number, highlight = 0) => {
    // 立体字：先往下叠几层同形字，再画本体；层数按 1080 基准换算，最多 16 层免得拖慢导出
    if (style.depth > 0) {
      const steps = Math.min(16, Math.max(1, Math.round((style.depth * k * size) / fontSize)));
      ctx.fillStyle = style.depthColor;
      for (let d = steps; d >= 1; d--) fillSpaced(ctx, line, x, y + d * k, spacing);
    }
    const paint = () => {
      if (style.gradientOn) {
        const g = ctx.createLinearGradient(0, y, 0, y + size);
        g.addColorStop(0, style.gradientFrom);
        g.addColorStop(1, style.gradientTo);
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = style.color;
      }
      fillSpaced(ctx, line, x, y, spacing);
    };
    // 外发光：垫一层带 shadow 的填充，再把正常笔画压在上面
    if (style.glowSize > 0) {
      const keep = ctx.globalAlpha;
      if (strokeAlpha < 0.999) ctx.globalAlpha = keep * strokeAlpha;
      ctx.shadowColor = style.glowColor;
      ctx.shadowBlur = style.glowSize * k;
      ctx.shadowOffsetY = 0;
      paint();
      ctx.globalAlpha = keep;
    }
    const dropShadow = style.shadow && style.glowSize <= 0;
    if (style.strokeWidth > 0) {
      if (dropShadow) {
        ctx.shadowColor = "rgba(0,0,0,0.55)";
        ctx.shadowBlur = fontSize * 0.16;
        ctx.shadowOffsetY = fontSize * 0.06;
      }
      ctx.lineWidth = style.strokeWidth * k;
      ctx.strokeStyle = style.strokeColor;
      ctx.lineJoin = "round";
      if (strokeAlpha < 0.999) {
        // 闪烁：描边层单独降透明度，字身不受影响
        const keep = ctx.globalAlpha;
        ctx.globalAlpha = keep * strokeAlpha;
        strokeSpaced(ctx, line, x, y, spacing);
        ctx.globalAlpha = keep;
      } else {
        strokeSpaced(ctx, line, x, y, spacing);
      }
      // 阴影只跟着描边走一遍，填充上再挂一次会糊成一圈
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    } else if (dropShadow) {
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.shadowBlur = fontSize * 0.16;
      ctx.shadowOffsetY = fontSize * 0.06;
    }
    paint();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    // 逐字高亮压在正文上面：只换已唱到那一段的填充色，描边/立体层保持原样
    if (highlight > 0 && clip.karaoke) {
      ctx.fillStyle = clip.karaoke.color;
      fillSpaced(ctx, Array.from(line).slice(0, highlight).join(""), x, y, spacing);
    }
    if (style.underline && line) {
      ctx.strokeStyle = style.color;
      ctx.lineWidth = Math.max(1, size * 0.055);
      ctx.beginPath();
      ctx.moveTo(x, y + size * 1.02);
      ctx.lineTo(x + runWidth, y + size * 1.02);
      ctx.stroke();
    }
  };

  const mainTop = -blockH / 2;
  for (let i = 0; i < lines.length; i++) {
    const y = mainTop + i * lineH + (lineH - fontSize) / 2;
    const x =
      style.align === "left" ? -blockW / 2 : style.align === "right" ? blockW / 2 - widths[i] : -widths[i] / 2;
    const hi = karaoke ? Math.min(karaokeLeft, Array.from(lines[i]).length) : 0;
    if (karaoke) karaokeLeft -= hi;
    drawRun(lines[i], x, y, fontSize, widths[i], hi);
  }
  if (subLines.length) {
    ctx.font = `${italic}400 ${subFontSize}px ${family}`;
    const subTop = mainTop + mainH + subGap;
    for (let i = 0; i < subLines.length; i++) {
      const y = subTop + i * subLineH + (subLineH - subFontSize) / 2;
      const x =
        style.align === "left"
          ? -blockW / 2
          : style.align === "right"
            ? blockW / 2 - subWidths[i]
            : -subWidths[i] / 2;
      drawRun(subLines[i], x, y, subFontSize, subWidths[i]);
    }
  }
  ctx.restore();
}

/** 形状盒内的归一化点映射到以中心为原点的像素坐标 */
function shapePoint(p: { x: number; y: number }, bw: number, bh: number) {
  return { x: (p.x - 0.5) * bw, y: (p.y - 0.5) * bh };
}

/** 两点曲线的控制点；curve 正负决定往哪边弯 */
function curveControl(shape: ShapeStyle, a: { x: number; y: number }, b: { x: number; y: number }) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return { x: (a.x + b.x) / 2 - dy * shape.curve * 0.5, y: (a.y + b.y) / 2 + dx * shape.curve * 0.5 };
}

/** 描出形状轮廓（单位是盒内像素），返回控制点给箭头画头用 */
function traceShape(ctx: CanvasRenderingContext2D, shape: ShapeStyle, bw: number, bh: number) {
  const pts = shape.points.map((p) => shapePoint(p, bw, bh));
  ctx.beginPath();
  if (shape.kind === "rect") {
    roundRect(ctx, -bw / 2, -bh / 2, bw, bh, shape.radius * Math.min(bw, bh));
    return pts;
  }
  if (shape.kind === "ellipse") {
    ctx.ellipse(0, 0, Math.max(1, bw / 2), Math.max(1, bh / 2), 0, 0, Math.PI * 2);
    return pts;
  }
  if (pts.length < 2) return pts;
  if (shape.kind === "freehand") {
    // 手绘点很多，用二次曲线在相邻中点之间过渡，笔迹不会一格一格
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
    if (shape.close) ctx.closePath();
    return pts;
  }
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 2 && Math.abs(shape.curve) > 0.001) {
    const c = curveControl(shape, pts[0], pts[1]);
    ctx.quadraticCurveTo(c.x, c.y, pts[1].x, pts[1].y);
  } else {
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  }
  if (shape.close) ctx.closePath();
  return pts;
}

/** 箭头头部：实心三角，颜色跟描边走（有填充色时优先填充色） */
function drawArrowHead(ctx: CanvasRenderingContext2D, shape: ShapeStyle, pts: { x: number; y: number }[], k: number) {
  if (shape.kind !== "arrow" || pts.length < 2 || shape.head <= 0) return;
  const a = pts[pts.length - 2];
  const b = pts[pts.length - 1];
  // 曲线箭头的切线要按控制点算，否则头的朝向和线尾对不上
  const from = pts.length === 2 && Math.abs(shape.curve) > 0.001 ? curveControl(shape, a, b) : a;
  const ang = Math.atan2(b.y - from.y, b.x - from.x);
  const len = shape.head * k;
  const spread = 0.42;
  ctx.beginPath();
  ctx.moveTo(b.x, b.y);
  ctx.lineTo(b.x - Math.cos(ang - spread) * len, b.y - Math.sin(ang - spread) * len);
  ctx.lineTo(b.x - Math.cos(ang + spread) * len, b.y - Math.sin(ang + spread) * len);
  ctx.closePath();
  ctx.fillStyle = shape.fill || shape.stroke || "#ff3b30";
  ctx.fill();
}

/**
 * 标注图层：矩形、椭圆、直线、箭头、手绘。
 * 和文字共用文字轨的摆位/关键帧/进出场/转场，只是画的内容换成矢量路径。
 */
export function drawShapeLayer(
  ctx: CanvasRenderingContext2D,
  clip: Clip,
  W: number,
  H: number,
  local: number,
  view?: { visibility: number; offsetX: number; offsetY: number; extraScale: number; extraRotate?: number }
) {
  const shape = clip.shape;
  if (!shape) return;
  const k = H / BASE_H;
  const anim = layerAnim(clip, local, H);
  const alpha = (view?.visibility ?? 1) * anim.alpha;
  if (alpha <= 0.001) return;
  const scale = sampleProp(clip, "scale", local) * (view?.extraScale ?? 1) * anim.scale;
  const rotate = ((sampleProp(clip, "rotate", local) + (view?.extraRotate ?? 0)) * Math.PI) / 180;
  const cx = sampleProp(clip, "x", local) * W + (view?.offsetX ?? 0) * W;
  const cy = sampleProp(clip, "y", local) * H + (view?.offsetY ?? 0) * H + anim.liftY;
  const bw = Math.max(2, shape.w * W);
  const bh = Math.max(2, shape.h * H);
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, sampleProp(clip, "opacity", local) * alpha));
  ctx.translate(cx, cy);
  if (rotate) ctx.rotate(rotate);
  ctx.scale(scale, scale);
  const pts = traceShape(ctx, shape, bw, bh);
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.lineWidth = shape.strokeWidth * k;
  if (shape.dash > 0) ctx.setLineDash([shape.dash * k, shape.dash * k]);
  if (shape.fill) {
    ctx.fillStyle = shape.fill;
    ctx.fill();
  }
  if (shape.stroke && shape.strokeWidth > 0) {
    ctx.strokeStyle = shape.stroke;
    ctx.stroke();
  }
  ctx.setLineDash([]);
  drawArrowHead(ctx, shape, pts, k);
  ctx.restore();
}

export function defaultText(): TextStyle {
  return {
    text: "",
    fontSize: 72,
    fontFamily: '"Microsoft YaHei"',
    bold: true,
    italic: false,
    underline: false,
    color: "#ffffff",
    strokeColor: "#000000",
    strokeWidth: 0,
    background: "",
    padding: 0.35,
    radius: 8,
    align: "center",
    letterSpacing: 0,
    lineHeight: 1.35,
    shadow: true,
    gradientOn: false,
    gradientFrom: "#ffe08a",
    gradientTo: "#f5a623",
    glowColor: "#ffd166",
    glowSize: 0,
    depth: 0,
    depthColor: "#3a2410",
  };
}

/** 量一块文字在画布上占多大（预览选框要用），算法与 drawTextLayer 的排版保持一致 */
export function textBlockSize(clip: Clip, W: number, H: number): { w: number; h: number } {
  if (clip.shape) return { w: clip.shape.w * W, h: clip.shape.h * H };
  const style: TextStyle = clip.text ?? defaultText();
  const k = H / BASE_H;
  const fontSize = Math.max(4, style.fontSize * k);
  const weight = style.bold ? "700" : "400";
  const italic = style.italic ? "italic " : "";
  const family = clip.sticker
    ? `${style.fontFamily}, "Segoe UI Emoji", "Apple Color Emoji", sans-serif`
    : `${style.fontFamily}, "Microsoft YaHei", sans-serif`;
  // 单独一张小画布量字，别去动蒙版那张整屏暂存画布
  let measureCanvas = measureCanvasRef;
  if (!measureCanvas) {
    measureCanvas = document.createElement("canvas");
    measureCanvas.width = 8;
    measureCanvas.height = 8;
    measureCanvasRef = measureCanvas;
  }
  const mctx = measureCanvas.getContext("2d");
  if (!mctx) return { w: 0, h: 0 };
  mctx.font = `${italic}${weight} ${fontSize}px ${family}`;
  const spacing = style.letterSpacing * k;
  const lines = wrapLines(mctx, style.text || "", W * 0.92, Math.max(0, Math.round(style.maxChars ?? 0)));
  const widths = lines.map((l) => measure(mctx, l, spacing));
  const sub = clip.sticker ? "" : (clip.subline ?? "").trim();
  const subFontSize = fontSize * 0.7;
  let subWidths: number[] = [];
  let subLines = 0;
  if (sub) {
    mctx.font = `${italic}400 ${subFontSize}px ${family}`;
    const wrapped = wrapLines(mctx, sub, W * 0.92, Math.max(0, Math.round(style.maxChars ?? 0)));
    subWidths = wrapped.map((l) => measure(mctx, l, spacing));
    subLines = wrapped.length;
  }
  const blockW = Math.max(0, ...widths, ...subWidths);
  const mainH = lines.length * fontSize * style.lineHeight;
  const subH = subLines ? subLines * subFontSize * style.lineHeight + fontSize * 0.22 : 0;
  const blockH = mainH + subH;
  const padX = style.background ? fontSize * style.padding : 0;
  const padY = style.background ? fontSize * style.padding * 0.6 : 0;
  return { w: blockW + padX * 2, h: blockH + padY * 2 };
}

export interface VisualBox {
  /** 中心点，画布像素 */
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** 角度，带符号的度数 */
  rotate: number;
}

/** 转场附加的摆位；预览选框要跟着进场段一起位移/缩放/旋转，不然框和画面会分家 */
export interface VisualView {
  offsetX?: number;
  offsetY?: number;
  extraScale?: number;
  extraRotate?: number;
}

/**
 * 片段这一帧在画布上占的矩形（预览选框用）：和 drawMediaClip / drawTextLayer 的摆位同一套算法，
 * 所以拖手柄改的是同一个量，不是另算一份。拿不到源尺寸（视频还没解出、图片没加载）返回 null。
 */
export function visualBox(
  clip: Clip,
  canvasW: number,
  canvasH: number,
  src: FrameSource | undefined,
  local: number,
  view?: VisualView
): VisualBox | null {
  const viewScale = view?.extraScale ?? 1;
  if (clip.kind === "text") {
    const size = textBlockSize(clip, canvasW, canvasH);
    const scale = sampleProp(clip, "scale", local) * viewScale;
    return {
      cx: sampleProp(clip, "x", local) * canvasW + (view?.offsetX ?? 0) * canvasW,
      cy: sampleProp(clip, "y", local) * canvasH + (view?.offsetY ?? 0) * canvasH,
      w: size.w * scale,
      h: size.h * scale,
      rotate: sampleProp(clip, "rotate", local) + (view?.extraRotate ?? 0),
    };
  }
  // 选中框跟画面同一套摆位：动态特效的抖动/呼吸/旋转也要算进来，
  // 否则加了「旋转」特效后画面在转、框还端着，四角手柄对不上。
  const frame = Math.max(0, Math.round(local * (project.fps || 30)));
  const fxt = fxTransform(fxOf(clip), local, frame, canvasW, canvasH);
  // 进出场也影响画面位置与大小，选框要跟着一起动，否则动画期间手柄和画面对不上
  const anim = clipAnimAt(clip, local);
  const rot = sampleProp(clip, "rotate", local) + (fxt.rotate * 180) / Math.PI + (view?.extraRotate ?? 0);
  const cx =
    sampleProp(clip, "x", local) * canvasW + (view?.offsetX ?? 0) * canvasW + fxt.dx + anim.dx * canvasW;
  const cy =
    sampleProp(clip, "y", local) * canvasH + (view?.offsetY ?? 0) * canvasH + fxt.dy + anim.dy * canvasH;
  if (clip.adjustment) {
    // 调整层没有自己的画面，选框就是整张画布，方便在预览里点中它
    const scale = sampleProp(clip, "scale", local) * fxt.scale * viewScale;
    return { cx, cy, w: canvasW * scale, h: canvasH * scale, rotate: rot };
  }
  if (!src) {
    // 复合片段没有「素材」：它自己按工程分辨率画一张画布再贴上来
    if (clip.compoundId) {
      const scale = sampleProp(clip, "scale", local) * fxt.scale * viewScale;
      return { cx, cy, w: canvasW * scale, h: canvasH * scale, rotate: rot };
    }
    return null;
  }
  const { w: sw, h: sh } = sourceSize(src);
  if (!sw || !sh) return null;
  const l = clamp01(sampleProp(clip, "cropL", local));
  const t = clamp01(sampleProp(clip, "cropT", local));
  const r = clamp01(sampleProp(clip, "cropR", local));
  const b = clamp01(sampleProp(clip, "cropB", local));
  const cw = Math.max(1, sw * (1 - l - r));
  const ch = Math.max(1, sh * (1 - t - b));
  const scale = fitScale(clip, canvasW, canvasH, cw, ch, sampleProp(clip, "scale", local)) * fxt.scale * viewScale * anim.scale;
  // 防抖补偿量与画面同一口径，选框要跟着一起挪，否则手柄和画面差一截
  const stabPt = clip.stabOn && clip.stabPath.length ? samplePath(clip.stabPath, local / Math.max(0.001, clip.duration)) : null;
  const sk = clamp01(clip.stabStrength);
  return {
    cx: cx + (stabPt ? stabPt.x * cw * scale * sk : 0),
    cy: cy + (stabPt ? stabPt.y * ch * scale * sk : 0),
    w: cw * scale,
    h: ch * scale,
    rotate: rot,
  };
}

/** 字间距靠逐字累加实现：canvas 的 letterSpacing 只影响 measureText 的一部分实现，逐字画最稳 */
function measure(ctx: CanvasRenderingContext2D, text: string, spacing: number): number {
  if (!spacing) return ctx.measureText(text).width;
  let w = 0;
  for (const ch of text) w += ctx.measureText(ch).width + spacing;
  return w - spacing;
}

function drawSpaced(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  spacing: number,
  stroke: boolean
) {
  if (!spacing) {
    if (stroke) ctx.strokeText(text, x, y);
    else ctx.fillText(text, x, y);
    return;
  }
  let cx = x;
  for (const ch of text) {
    if (stroke) ctx.strokeText(ch, cx, y);
    else ctx.fillText(ch, cx, y);
    cx += ctx.measureText(ch).width + spacing;
  }
}

const fillSpaced = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number, spacing: number) =>
  drawSpaced(ctx, text, x, y, spacing, false);
const strokeSpaced = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number, spacing: number) =>
  drawSpaced(ctx, text, x, y, spacing, true);

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number, maxChars = 0): string[] {
  const out: string[] = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (!raw) {
      out.push("");
      continue;
    }
    // 先按「每行最多几个字」切段，再逐段按宽度折；中英混排都按码点数
    const chunks: string[] = [];
    if (maxChars > 0) {
      const chars = Array.from(raw);
      for (let i = 0; i < chars.length; i += maxChars) chunks.push(chars.slice(i, i + maxChars).join(""));
    } else {
      chunks.push(raw);
    }
    for (const chunk of chunks) {
      let line = "";
      for (const ch of chunk) {
        const next = line + ch;
        if (ctx.measureText(next).width > maxW && line) {
          out.push(line);
          line = ch;
        } else {
          line = next;
        }
      }
      if (line) out.push(line);
    }
  }
  return out.length ? out : [""];
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

/* ---------------------------------------------------------------- 复合片段 */

/** 复合片段先画进自己的一张画布，再当普通素材贴到时间线上；按片段键复用，别每帧新建 */
const compoundCanvases = new Map<string, HTMLCanvasElement>();

function compoundCanvas(key: string, W: number, H: number): HTMLCanvasElement {
  let canvas = compoundCanvases.get(key);
  if (!canvas) {
    canvas = document.createElement("canvas");
    compoundCanvases.set(key, canvas);
  }
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  return canvas;
}

/**
 * 画同一层里的片段。复合片段内部按 key 前缀另起一层，递归画进自己的画布。
 * 层内的黑场/白场转场只盖这一层（复合片段里闪黑不该把整个画面吃掉）。
 */
function drawLevel(
  ctx: CanvasRenderingContext2D,
  list: DeepVisibleClip[],
  parentKey: string,
  depth: number,
  W: number,
  H: number,
  sources: SourceMap,
  proj: Project,
  mode: PersonRenderMode
) {
  const level = list.filter(
    (v) => v.depth === depth && v.parentKey === parentKey && v.track.kind !== "audio" && !v.track.hidden
  );

  for (const v of level) {
    const { clip } = v;
    // 调整层：没有自己的画面，把调色盖到「已经画好的下层」上。只影响它下面的层，
    // 所以遇到它时才把当前画布拷一份、调完再贴回来。
    if (clip.adjustment) {
      const grade = gradeParamsOf(clip);
      if (!gradeActive(grade)) continue;
      const alpha = clamp01(sampleProp(clip, "opacity", v.local) * v.visibility);
      if (alpha <= 0.001) continue;
      const snap = scratch("media", W, H);
      const sctx = snap.getContext("2d");
      if (!sctx) continue;
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.globalCompositeOperation = "source-over";
      sctx.clearRect(0, 0, W, H);
      sctx.drawImage(ctx.canvas, 0, 0);
      const graded = gradeSource(snap, W, H, grade);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.drawImage(graded as CanvasImageSource, 0, 0, W, H);
      ctx.restore();
      continue;
    }
    if (clip.kind === "text") {
      // 文字和画面吃同一套转场：位移/缩放/旋转在 drawTextLayer 里，这里补上
      // 蒙版裁剪之外的模糊、故障横条和抖动，免得同一排文字和画面转场对不上
      const blur = clamp01(v.extraBlur ?? 0);
      const glitch = clamp01(v.extraGlitch ?? 0);
      const shakeAmp = clamp01(v.extraShake ?? 0) * Math.min(W, H) * 0.02;
      const frame = Math.max(0, Math.round(v.local * (proj.fps || 30)));
      const shakeX = shakeAmp ? (hash01(frame * 17 + 3) - 0.5) * 2 * shakeAmp : 0;
      const shakeY = shakeAmp ? (hash01(frame * 19 + 4) - 0.5) * 2 * shakeAmp : 0;
      ctx.save();
      transitionClip(ctx, v, W, H);
      if (shakeX || shakeY) ctx.translate(shakeX, shakeY);
      if (glitch > 0.001) {
        // 故障条要切一张画好的文字层：先画进暂存，再按横条错位叠回画布
        const layer = scratch("media", W, H);
        const lctx = layer.getContext("2d");
        if (lctx) {
          lctx.setTransform(1, 0, 0, 1, 0, 0);
          lctx.clearRect(0, 0, W, H);
          lctx.filter = blur > 0.001 ? `blur(${((blur * 18 * H) / BASE_H).toFixed(1)}px)` : "none";
          drawTextLayer(lctx, clip, W, H, v.local, v);
          ctx.drawImage(layer, 0, 0);
          for (let i = 0; i < 7; i++) {
            if (hash01(frame * 5 + i) > 0.55) continue;
            const sy = hash01(frame * 7 + i * 3) * H;
            const sh = Math.max(2, H * (0.01 + hash01(frame * 11 + i) * 0.05));
            const dx = (hash01(frame * 13 + i) - 0.5) * W * 0.16 * glitch;
            ctx.drawImage(layer, 0, sy, W, sh, dx, sy, W, sh);
          }
        }
      } else {
        if (blur > 0.001) ctx.filter = `blur(${((blur * 18 * H) / BASE_H).toFixed(1)}px)`;
        drawTextLayer(ctx, clip, W, H, v.local, v);
      }
      ctx.restore();
      continue;
    }
    if (clip.compoundId) {
      const child = compoundCanvas(v.key, W, H);
      const cctx = child.getContext("2d", { alpha: true });
      if (!cctx) continue;
      cctx.setTransform(1, 0, 0, 1, 0, 0);
      cctx.clearRect(0, 0, W, H);
      drawLevel(cctx, list, v.key, depth + 1, W, H, sources, proj, mode);
      drawMediaClip(ctx, v, child, W, H, v.local, proj, mode);
      continue;
    }
    const src = sources.get(v.key);
    if (!src) continue;
    if (src instanceof HTMLVideoElement && src.readyState < 2) continue;
    if (src instanceof HTMLImageElement && !src.complete) continue;
    drawMediaClip(ctx, v, src, W, H, v.local, proj, mode);
  }

  // 闪黑/闪白：这一层都画完之后盖一层，中间那一帧最黑（最白）
  const flash = level.find(
    (v) => v.role === "in" && (v.transitionType === "black" || v.transitionType === "white")
  );
  if (flash) {
    const p = flash.transitionProgress;
    const alpha = p < 0.5 ? p * 2 : (1 - p) * 2;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.fillStyle = flash.transitionType === "black" ? "#000000" : "#ffffff";
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
}

/** 画一帧。time 是时间线上的秒，sources 给出每个片段这一帧该用的画面；proj 给后台导出用的工程快照 */
export function drawFrame(
  ctx: CanvasRenderingContext2D,
  time: number,
  sources: SourceMap,
  proj: Project = project,
  mode: PersonRenderMode = "export"
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  ctx.save();
  ctx.filter = "none";
  ctx.globalAlpha = 1;
  ctx.fillStyle = proj.background || "#000000";
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  const list = visibleDeep(time, proj);

  // 空白处模糊填充：拿最下面那层画面铺满画布并模糊，竖屏成片里横屏素材就不会两边发黑
  if (proj.backgroundFill === "blur") {
    const under = list.find((v) => v.depth === 0 && !v.track.hidden && v.track.kind !== "audio" && !v.clip.compoundId && v.clip.kind !== "text" && sources.get(v.key));
    const raw = under ? sources.get(under.key) : undefined;
    const src = under && raw ? preparedSource(under.clip, raw, `${under.clip.id}@bg${Math.round(time * (proj.fps || 30))}`, mode) : undefined;
    if (src) {
      const { w: sw, h: sh } = sourceSize(src);
      if (sw && sh) {
        // 多铺 8% 遮住模糊后发虚的四条边
        const cover = Math.max(W / sw, H / sh) * 1.08;
        const blurPx = Math.max(0, Math.min(80, (proj.backgroundBlur || 0) * (H / BASE_H)));
        ctx.save();
        if (blurPx > 0.3) ctx.filter = `blur(${blurPx.toFixed(1)}px)`;
        ctx.drawImage(src as CanvasImageSource, W / 2 - (sw * cover) / 2, H / 2 - (sh * cover) / 2, sw * cover, sh * cover);
        ctx.restore();
      }
    }
  }

  drawLevel(ctx, list, "", 0, W, H, sources, proj, mode);
}

/** 只画背景（没有片段的空工程也要有个画面，别给用户一片透明格子） */
export function drawEmpty(ctx: CanvasRenderingContext2D): void {
  ctx.save();
  ctx.fillStyle = project.background || "#000000";
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.restore();
}
