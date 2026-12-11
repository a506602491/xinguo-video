/**
 * AI 人像抠像：本机 MediaPipe 人像分割模型逐帧算掩码。
 *
 * 和 matte.ts 的背景泛洪不同，这里不假设背景颜色：模型认的是「人」这个类，
 * 复杂背景、多人、头发边缘也能抠。模型文件和 wasm 都随应用打包在 public/mediapipe 下，
 * 不联网也能用；首次打开才按需加载（约 15MB wasm），没打开的功能不占启动时间。
 *
 * 推理是同步的（跑在 wasm 里）：交互预览按时间节流，导出和静态取帧逐帧计算，避免后台导出跟着预览掉帧。
 * 拿不到模型/推理失败就返回 null，调用方退回原画面，不会把整帧弄丢。
 */
import { ref } from "vue";
import type { Clip } from "../types";
import { matteBackground } from "./matte";

type Segmenter = import("@mediapipe/tasks-vision").ImageSegmenter;

export type PersonState = "idle" | "loading" | "ready" | "failed";
export type PersonRenderMode = "preview" | "export";
export const personState = ref<PersonState>("idle");
export const personError = ref("");

/** 模型输入固定 256×256；掩码按这个尺寸算完再放大到处理分辨率，边缘由画布平滑兜住 */
const INPUT = 256;
/** 处理分辨率封顶：和泛洪抠像同一取舍，4K 全量合成太慢 */
const MATTE_MAX = 960;
const CACHE_LIMIT = 4;
/** 交互预览的掩码刷新间隔：约 12fps，避免 wasm 推理吃掉播放帧率 */
const MIN_INTERVAL = 80;

let segmenter: Segmenter | null = null;
let loading: Promise<void> | null = null;

interface PersonEntry {
  /** 当前帧的人像（带 alpha） */
  subject: HTMLCanvasElement;
  /** 铺过背景的结果 */
  out: HTMLCanvasElement;
  /** 256×256 的掩码画布，跟帧走 */
  mask: HTMLCanvasElement;
  /** 送进模型的缩放画布 */
  input: HTMLCanvasElement;
  /** 羽化掩码的复用画布，避免每个 feathered frame 新建 256×256 画布 */
  feather: HTMLCanvasElement;
  /** 这张掩码对应的帧标记 */
  sig: string;
  /** 上次推理时间，交互预览节流用 */
  stamp: number;
}

const cache = new Map<string, PersonEntry>();

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** 缓存必须区分素材本身；同尺寸、同 local time 的另一份素材不能复用旧掩码。 */
function sourceIdentity(src: CanvasImageSource): string {
  if (src instanceof HTMLVideoElement) return `video:${src.currentSrc}|${src.src}`;
  if (src instanceof HTMLImageElement) return `image:${src.currentSrc}|${src.src}`;
  return "";
}

function makeCanvas(): HTMLCanvasElement | null {
  try {
    return document.createElement("canvas");
  } catch {
    return null;
  }
}

function entryFor(clipId: string): PersonEntry | null {
  const hit = cache.get(clipId);
  if (hit) {
    // LRU：用过的挪到队尾，超限先丢最久没碰的
    cache.delete(clipId);
    cache.set(clipId, hit);
    return hit;
  }
  const subject = makeCanvas();
  const out = makeCanvas();
  const mask = makeCanvas();
  const input = makeCanvas();
  const feather = makeCanvas();
  if (!subject || !out || !mask || !input || !feather) return null;
  mask.width = INPUT;
  mask.height = INPUT;
  input.width = INPUT;
  input.height = INPUT;
  feather.width = INPUT;
  feather.height = INPUT;
  const entry: PersonEntry = { subject, out, mask, input, feather, sig: "", stamp: 0 };
  while (cache.size >= CACHE_LIMIT) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
  cache.set(clipId, entry);
  return entry;
}

/** 载入 wasm 与模型；重复调用共用同一个 Promise */
export function ensurePersonModel(): Promise<void> {
  if (segmenter) return Promise.resolve();
  if (loading) return loading;
  personState.value = "loading";
  personError.value = "";
  loading = (async () => {
    try {
      const vision = await import("@mediapipe/tasks-vision");
      const base = import.meta.env.BASE_URL || "/";
      const fileset = await vision.FilesetResolver.forVisionTasks(`${base}mediapipe/wasm`);
      const modelAssetPath = `${base}mediapipe/models/selfie_segmenter.tflite`;
      const options = {
        baseOptions: { modelAssetPath, delegate: "GPU" as const },
        runningMode: "IMAGE" as const,
        outputCategoryMask: true,
        outputConfidenceMasks: false,
      };
      try {
        segmenter = await vision.ImageSegmenter.createFromOptions(fileset, options);
      } catch {
        // 个别机器（软件渲染/驱动问题）GPU delegate 起不来，退回 CPU
        segmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
          ...options,
          baseOptions: { modelAssetPath, delegate: "CPU" as const },
        });
      }
      personState.value = "ready";
    } catch (err) {
      personState.value = "failed";
      personError.value = err instanceof Error ? err.message : String(err || "模型加载失败");
      throw err;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

/** 把当前帧送进模型，把掩码写进 entry.mask；失败返回 false */
function runMask(entry: PersonEntry, src: CanvasImageSource, feather: number): boolean {
  if (!segmenter) return false;
  const ictx = entry.input.getContext("2d");
  const mctx = entry.mask.getContext("2d");
  if (!ictx || !mctx) return false;
  ictx.setTransform(1, 0, 0, 1, 0, 0);
  ictx.clearRect(0, 0, INPUT, INPUT);
  try {
    ictx.drawImage(src, 0, 0, INPUT, INPUT);
    const result = segmenter.segment(entry.input);
    try {
      const mask = result.categoryMask;
      if (!mask) return false;
      const data = mask.getAsUint8Array();
      const img = mctx.createImageData(INPUT, INPUT);
      const out = img.data;
      const total = Math.min(INPUT * INPUT, data.length);
      for (let i = 0; i < total; i++) {
        // 类别 0 = 背景，其余（通常是 1）= 人像
        const a = data[i] > 0 ? 255 : 0;
        out[i * 4] = 255;
        out[i * 4 + 1] = 255;
        out[i * 4 + 2] = 255;
        out[i * 4 + 3] = a;
      }
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.putImageData(img, 0, 0);
      // 羽化：掩码边缘按 matteFeather 做一层模糊，缩放到原尺寸时过渡更软
      if (feather > 0.01) {
        const tctx = entry.feather.getContext("2d");
        if (tctx) {
          tctx.setTransform(1, 0, 0, 1, 0, 0);
          tctx.clearRect(0, 0, INPUT, INPUT);
          tctx.filter = `blur(${(feather * 3).toFixed(1)}px)`;
          tctx.drawImage(entry.mask, 0, 0);
          tctx.filter = "none";
          mctx.clearRect(0, 0, INPUT, INPUT);
          mctx.drawImage(entry.feather, 0, 0);
        }
      }
      return true;
    } finally {
      // 掩码在 wasm 堆里，逐帧算不释放会一直涨
      result.close();
    }
  } catch (err) {
    personError.value = err instanceof Error ? err.message : String(err || "人像分割失败");
    return false;
  }
}

/**
 * 人像抠像并铺背景；模型还没就绪或推理失败时返回 null（调用方用原画面）。
 * frameKey 用来判断掩码是不是这一帧：变了就重算。交互预览按 MIN_INTERVAL 节流，
 * 导出与静态取帧逐帧计算；缓存键还包含素材身份与羽化参数。
 */
export function personMatteSource(
  clip: Clip,
  src: CanvasImageSource,
  w: number,
  h: number,
  frameKey: string,
  mode: PersonRenderMode = "export"
): HTMLCanvasElement | null {
  if (!clip.aiMatte || !w || !h) return null;
  const feather = clamp(clip.matteFeather ?? 0, 0, 1);
  const identity = sourceIdentity(src);
  // canvas 内容会原地变化，只按对象身份缓存会复用旧掩码；视频/图片才参与跨帧缓存。
  const canCache = !!identity;
  const entry = entryFor([clip.id, clip.assetId, identity, feather.toFixed(3), `${w}x${h}`].join("|"));
  if (!entry) return null;
  if (!segmenter) {
    if (personState.value === "idle") void ensurePersonModel().catch(() => {});
    return null;
  }
  const sameFrame = canCache && entry.sig === frameKey;
  const now = performance.now();
  const throttled = mode === "preview" && !sameFrame && now - entry.stamp < MIN_INTERVAL;
  if (!sameFrame && !throttled) {
    // 推理失败时不能继续拿上一帧的掩码配新画面。
    entry.sig = "";
    if (!runMask(entry, src, feather)) return null;
    // canvas 源每次仍会重算，但保留成功标记供本次合成使用。
    entry.sig = frameKey;
    entry.stamp = now;
  }
  // 还没成功算出过掩码：宁可退回原画面，也不能拿空掩码把整段抠没
  if (!entry.sig) return null;

  const k = Math.min(1, MATTE_MAX / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * k));
  const th = Math.max(1, Math.round(h * k));
  const { subject } = entry;
  if (subject.width !== tw || subject.height !== th) {
    subject.width = tw;
    subject.height = th;
  }
  const sctx = subject.getContext("2d");
  if (!sctx) return null;
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.globalCompositeOperation = "source-over";
  sctx.clearRect(0, 0, tw, th);
  sctx.drawImage(src, 0, 0, tw, th);
  sctx.globalCompositeOperation = "destination-in";
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(entry.mask, 0, 0, tw, th);
  sctx.globalCompositeOperation = "source-over";
  if (clip.matteBg === "none") return subject;
  return matteBackground(clip, src, subject, w, h, entry.out);
}

/** 只给属性面板用：手动重试一次模型加载 */
export function retryPersonModel() {
  if (personState.value === "loading") return;
  personState.value = "idle";
  void ensurePersonModel().catch(() => {});
}
