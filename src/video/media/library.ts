/**
 * 素材库（v2）：导入、探测、真实解码校验、预览副本、缩略图、波形。
 *
 * 「信息正常但画面是黑的」是这一屏最坑的故障：ffmpeg 探得出宽高与时长，WebView2 却解不了
 * HEVC / 10bit / AC3，或干脆不认 avi/ts 这类容器。所以导入时不能只看编码白名单——
 * 还要真的把第一帧解出来画一下（全黑视为解不了），不行就用随包 ffmpeg 转 H.264/AAC 副本。
 * 副本只进应用缓存，原文件、工程里记的路径、导出混音用的音轨都仍是原文件。
 */
import { computed, reactive, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { mkdir, stat, writeFile } from "@tauri-apps/plugin-fs";
import { mutate, project } from "../project";
import { type MediaAsset, type MediaKind, type MediaProbe, type Track } from "../types";
import {
  assetUrl,
  isShell,
  kindOfName,
  pickMediaFiles,
  pickMediaFolder,
  pickedFromPaths,
  type PickedFile,
} from "./localFiles";
import { needsProxy, retryProxy, startProxy } from "./proxy";
import { forgetPeaks, ensurePeaks } from "../audio/waveform";
import { forgetAssets } from "./recent";
import { forgetOrganization } from "./organize";

export const assets = reactive<MediaAsset[]>([]);
export const importing = ref(false);
export const importNote = ref("");

/** 读原始字节（算波形、重连）时要知道素材当初是怎么挑进来的 */
const picked = new Map<string, PickedFile>();
/** 浏览器里建的 objectURL，卸载时还回去。切标签只复用，不重复创建 */
const objectUrls = new Set<string>();
/** 换工程/恢复素材库时递增，让旧工程的探测、重连和预览任务失效 */
let attachmentGeneration = 0;
/** 同一工程内重连同一素材时，也要让上一次重连失效 */
const assetGenerations = new Map<string, number>();

export interface MediaLibrarySnapshot {
  /** 普通对象/数组，可直接序列化；blob URL 仍须配合 picked 里的 File 恢复 */
  assets: MediaAsset[];
  picked: [string, PickedFile][];
  fingerprints: [string, string][];
}

function cloneAsset(a: MediaAsset): MediaAsset {
  return { ...a, thumbs: [...a.thumbs], peaks: [...a.peaks] };
}

function nextAssetGeneration(id: string): number {
  const next = (assetGenerations.get(id) ?? 0) + 1;
  assetGenerations.set(id, next);
  return next;
}

function attachmentCurrent(asset: { id: string }, generation: number, assetGeneration?: number): boolean {
  return generation === attachmentGeneration &&
    (assetGeneration === undefined || assetGenerations.get(asset.id) === assetGeneration);
}

function trackObjectUrl(p: PickedFile): string {
  const url = assetUrl(p);
  if (!p.path && url.startsWith("blob:")) objectUrls.add(url);
  return url;
}

function revokeObjectUrl(url: string) {
  if (!url.startsWith("blob:") || !objectUrls.delete(url)) return;
  URL.revokeObjectURL(url);
}

/** 每个标签带走自己的素材库；picked 的 File 是运行时引用，不塞进工程 JSON */
export function snapshotMediaLibrary(): MediaLibrarySnapshot {
  return {
    assets: assets.map(cloneAsset),
    picked: [...picked].map(([id, p]) => [id, { ...p }]),
    fingerprints: [...fingerprints],
  };
}

/**
 * 恢复标签素材库。优先复用仍存活的 objectURL；只有早先已释放的 blob 才按 picked.file 重建。
 * 不在这里调用 assetUrl 重建普通路径素材，避免每次切标签都多造一份 URL。
 */
export function restoreMediaLibrary(snapshot: MediaLibrarySnapshot) {
  attachmentGeneration++;
  assetGenerations.clear();
  const nextAssets = snapshot.assets.map(cloneAsset);
  const nextPicked = new Map(snapshot.picked.map(([id, p]) => [id, { ...p }]));
  const ids = new Set(nextAssets.map((a) => a.id));
  const revived = new Map<string, string>();
  for (const asset of nextAssets) {
    const p = nextPicked.get(asset.id) ?? (asset.path ? { name: asset.name, path: asset.path, size: asset.size } : undefined);
    if (asset.url.startsWith("blob:") && !objectUrls.has(asset.url) && p?.file) {
      const oldUrl = asset.url;
      let url = revived.get(oldUrl);
      if (!url) {
        url = trackObjectUrl(p);
        revived.set(oldUrl, url);
      }
      asset.url = url;
    }
  }
  assets.splice(0, assets.length, ...nextAssets);
  picked.clear();
  for (const [id, p] of nextPicked) if (ids.has(id)) picked.set(id, p);
  fingerprints.clear();
  for (const [id, fp] of snapshot.fingerprints) fingerprints.set(id, fp);
}

export const assetCount = computed(() => assets.length);

export function assetById(id: string): MediaAsset | undefined {
  return assets.find((a) => a.id === id);
}

export function pickedOf(asset: MediaAsset | undefined): PickedFile | undefined {
  return asset ? picked.get(asset.id) : undefined;
}

export function assetKey(p: PickedFile): string {
  return p.path || `${p.name}:${p.size}`;
}

/** 素材拖到时间线时 dataTransfer 里带的类型 */
export const DRAG_ASSET_MIME = "application/x-xgvp-asset";

export type ProbeInfo = MediaProbe;

const num = (s: string | undefined, fallback = 0) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
};

/** 解析 `ffmpeg -i` 打在 stderr 上的流信息 */
export function parseProbe(text: string): ProbeInfo {
  const out: ProbeInfo = {
    duration: 0, width: 0, height: 0, fps: 0, hasVideo: false, hasAudio: false, vcodec: "", acodec: "", pixFmt: "", hdr: false,
  };
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (dur) out.duration = num(dur[1]) * 3600 + num(dur[2]) * 60 + num(dur[3]);
  const video = /Stream #\d+:\d+[^:]*:\s*Video:\s*([^\s,]+)[\s\S]*?(\d{2,5})x(\d{2,5})/.exec(text);
  if (video) {
    out.hasVideo = true;
    out.vcodec = video[1];
    out.width = num(video[2]);
    out.height = num(video[3]);
    const fmt = /Video:[^\n]*?,\s*([a-z][a-z0-9_]*)/.exec(text);
    if (fmt) out.pixFmt = fmt[1];
    // PQ(smpte2084) / HLG(arib-std-b67) 是 HDR 传输特性；BT.2020 广色域也按 HDR 处理
    const line = /Video:([^\n]*)/.exec(text)?.[1] ?? "";
    out.hdr = /smpte2084|arib-std-b67|bt2020/i.test(line);
  }
  const fps = /,\s*([\d.]+)\s*fps/.exec(text);
  if (fps) out.fps = num(fps[1]);
  const audio = /Stream #\d+:\d+[^:]*:\s*Audio:\s*([^\s,(]+)/.exec(text);
  if (audio) {
    out.hasAudio = true;
    out.acodec = audio[1];
  }
  return out;
}

async function probeWithFfmpeg(path: string): Promise<ProbeInfo | null> {
  try {
    const text = await invoke<string>("ffmpeg_probe", { path });
    const info = parseProbe(text);
    return info.hasVideo || info.hasAudio ? info : null;
  } catch {
    return null;
  }
}

function waitEvent(el: HTMLMediaElement | HTMLImageElement, name: string, timeout = 12000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clean();
      reject(new Error("读素材超时"));
    }, timeout);
    const ok = () => {
      clean();
      resolve();
    };
    const bad = () => {
      clean();
      reject(new Error("这个文件浏览器解不了"));
    };
    const clean = () => {
      clearTimeout(timer);
      el.removeEventListener(name, ok);
      el.removeEventListener("error", bad);
    };
    el.addEventListener(name, ok, { once: true });
    el.addEventListener("error", bad, { once: true });
  });
}

function waitSeek(el: HTMLVideoElement, timeout = 4000): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      el.removeEventListener("seeked", done);
      el.removeEventListener("error", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeout);
    el.addEventListener("seeked", done);
    el.addEventListener("error", done);
  });
}

/**
 * MediaRecorder 录出来的 WebM 头部没有时长：ffmpeg 报 `Duration: N/A`，元素的 duration 是 Infinity。
 * 拿 Infinity 去算缩略图采样点，每一帧都抛「currentTime 不是有限数」，时间线上就只剩坏图标。
 * 让元素先往很远的未来 seek 一次，Chromium 会扫到最后一个 cluster 把 duration 校准出来。
 */
async function refineDuration(url: string): Promise<number> {
  const el = document.createElement("video");
  el.preload = "auto";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  try {
    await waitEvent(el, "loadedmetadata", 10000);
    if (Number.isFinite(el.duration) && el.duration > 0) return el.duration;
    return await new Promise<number>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener("durationchange", done);
        el.removeEventListener("timeupdate", done);
        if (Number.isFinite(el.duration) && el.duration > 0) resolve(el.duration);
        else if (Number.isFinite(el.currentTime) && el.currentTime > 0) resolve(el.currentTime);
        else resolve(0);
      };
      const timer = setTimeout(done, 2000);
      el.addEventListener("durationchange", done);
      el.addEventListener("timeupdate", done);
      try {
        el.currentTime = 1e7;
      } catch {
        done();
      }
    });
  } catch {
    return 0;
  } finally {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
}

/** 探测拿不到时长（录制类 WebM 的常态）时，再用元素校准一次 */
async function repairDuration(asset: MediaAsset, generation = attachmentGeneration, assetGeneration?: number): Promise<void> {
  if (asset.kind !== "video" || asset.duration > 0) return;
  const fixed = await refineDuration(asset.url);
  if (fixed > 0 && attachmentCurrent(asset, generation, assetGeneration)) asset.duration = fixed;
}

/** 浏览器兜底探测：拿得到时长与分辨率，拿不到「有没有音轨」 */
async function probeWithElement(url: string, kind: MediaKind): Promise<ProbeInfo> {
  const info: ProbeInfo = {
    duration: 0, width: 0, height: 0, fps: 0, hasVideo: kind !== "audio", hasAudio: kind !== "image",
    vcodec: "", acodec: "", pixFmt: "", hdr: false,
  };
  if (kind === "image") {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = url;
    await waitEvent(img, "load");
    info.width = img.naturalWidth;
    info.height = img.naturalHeight;
    return info;
  }
  const el = document.createElement(kind === "audio" ? "audio" : "video");
  el.preload = "metadata";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  await waitEvent(el, "loadedmetadata");
  info.duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
  if (kind === "video") {
    const v = el as HTMLVideoElement;
    info.width = v.videoWidth;
    info.height = v.videoHeight;
  }
  el.removeAttribute("src");
  el.load();
  return info;
}

/**
 * 真的解一次：不只等 loadeddata，还画一帧看是不是全黑。
 * HEVC 在没有解码器的 WebView2 上有时能报出元信息却画不出东西，只看 readyState 会误判。
 */
async function canDecode(url: string, kind: MediaKind): Promise<{ ok: boolean; reason: string }> {
  if (!url) return { ok: false, reason: "没有可读地址" };
  if (kind === "image") {
    try {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = url;
      await waitEvent(img, "load", 15000);
      return { ok: img.naturalWidth > 0, reason: img.naturalWidth > 0 ? "" : "图片尺寸为 0" };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : "图片读不出来" };
    }
  }
  const el = document.createElement(kind === "audio" ? "audio" : "video") as HTMLVideoElement;
  el.preload = "auto";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  try {
    await waitEvent(el, "loadeddata", 12000);
    if (el.readyState < 2) return { ok: false, reason: "解不出画面数据" };
    if (kind === "video" && !el.videoWidth) return { ok: false, reason: "解不出画面尺寸" };
    if (kind === "video") {
      const probes = [0];
      if (Number.isFinite(el.duration) && el.duration > 2) probes.push(Math.min(1.5, el.duration * 0.3));
      for (const t of probes) {
        if (t > 0) {
          try {
            el.currentTime = t;
            await waitSeek(el);
          } catch {
            // 定位失败就只测第一帧
          }
        }
        try {
          const canvas = document.createElement("canvas");
          canvas.width = 64;
          canvas.height = 36;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (ctx) {
            ctx.drawImage(el, 0, 0, 64, 36);
            const data = ctx.getImageData(0, 0, 64, 36).data;
            let lit = 0;
            for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 18) lit++;
            // 画得出来但整幅全黑：大概率是解码器缺关键帧/不支持，转一份副本最稳
            if (lit > 0) return { ok: true, reason: "" };
          } else {
            return { ok: true, reason: "" };
          }
        } catch {
          // canvas 被污染说明画面确实画出来了，算能解
          return { ok: true, reason: "" };
        }
      }
      return { ok: false, reason: "解出来的画面是黑的" };
    }
    return { ok: true, reason: "" };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "解码失败" };
  } finally {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
}

/** WebView2 基本不认这些容器，哪怕编码是 H.264 也强制走副本 */
const UNSUPPORTED_CONTAINER = /\.(avi|flv|wmv|ts|m2ts|mpg|mpeg|vob|rmvb|rm|asf|3gp)$/i;

/* --------------------------------------------------------- 缩略图 / 波形 */

/** 缩略图长边上限：时间线一格约 90px 宽，240 已够清晰，再大只是白占内存 */
const THUMB_MAX_SIDE = 240;

/** 按画面比例开画布：竖屏素材塞进 16:9 的画布会被裁掉大半，时间线上看着就是「放大且不全」 */
function thumbCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  const vw = w > 0 ? w : 16;
  const vh = h > 0 ? h : 9;
  const k = THUMB_MAX_SIDE / Math.max(vw, vh);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round(vw * k));
  canvas.height = Math.max(2, Math.round(vh * k));
  const ctx = canvas.getContext("2d");
  return ctx ? { canvas, ctx } : null;
}

/** 抽采样帧数：按 2 秒一张，8~48 张——太稀时短片段整段只剩一格，认不出取的是哪一段 */
const thumbCount = (span: number) => Math.max(8, Math.min(48, Math.ceil(span / 2)));

interface ThumbCacheRecord {
  size: number;
  duration: number;
  width: number;
  height: number;
  fingerprint: string;
  thumbs: string[];
}

const THUMB_DB_NAME = "xinguo-video-thumbs";
const THUMB_STORE = "thumbs";
const THUMB_CACHE_VERSION = 1;
let thumbDbPromise: Promise<IDBDatabase | null> | null = null;

function openThumbDb(): Promise<IDBDatabase | null> {
  if (thumbDbPromise) return thumbDbPromise;
  thumbDbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(THUMB_DB_NAME, 1);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(THUMB_STORE)) db.createObjectStore(THUMB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return thumbDbPromise;
}

function thumbCacheKey(asset: MediaAsset): string {
  const source = asset.proxyState === "ready" && asset.proxyPath ? asset.proxyPath : asset.path || asset.url;
  return `${THUMB_CACHE_VERSION}|${asset.id}|${source}`;
}

function thumbCacheMatches(record: ThumbCacheRecord, asset: MediaAsset): boolean {
  if (record.size !== asset.size) return false;
  if (Math.round(record.duration * 1000) !== Math.round(asset.duration * 1000)) return false;
  if (record.width && asset.width && record.width !== asset.width) return false;
  if (record.height && asset.height && record.height !== asset.height) return false;
  const fingerprint = assetFingerprint(asset.id);
  return !record.fingerprint || !fingerprint || record.fingerprint === fingerprint;
}

async function readThumbCache(asset: MediaAsset): Promise<string[] | null> {
  const db = await openThumbDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(THUMB_STORE, "readonly").objectStore(THUMB_STORE).get(thumbCacheKey(asset));
      req.onsuccess = () => {
        const record = req.result as ThumbCacheRecord | undefined;
        resolve(record && Array.isArray(record.thumbs) && record.thumbs.length && thumbCacheMatches(record, asset) ? record.thumbs : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeThumbCache(asset: MediaAsset, thumbs: string[]): Promise<void> {
  if (!thumbs.length) return;
  const db = await openThumbDb();
  if (!db) return;
  const record: ThumbCacheRecord = {
    size: asset.size,
    duration: asset.duration,
    width: asset.width,
    height: asset.height,
    fingerprint: assetFingerprint(asset.id),
    thumbs,
  };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(THUMB_STORE, "readwrite");
      tx.objectStore(THUMB_STORE).put(record, thumbCacheKey(asset));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function makeThumbs(
  url: string,
  kind: MediaKind,
  duration: number,
  onProgress?: (thumbs: string[]) => void
): Promise<string[]> {
  if (kind === "audio") return [];

  if (kind === "image") {
    const img = new Image();
    // asset 协议是另一个源：不声明 CORS，画进 canvas 会被污染，toDataURL 直接抛错
    img.crossOrigin = "anonymous";
    img.src = url;
    try {
      await waitEvent(img, "load");
    } catch {
      return [];
    }
    const made = thumbCanvas(img.naturalWidth, img.naturalHeight);
    if (!made) return [];
    made.ctx.drawImage(img, 0, 0, made.canvas.width, made.canvas.height);
    const thumbs = [made.canvas.toDataURL("image/jpeg", 0.82)];
    onProgress?.(thumbs);
    return thumbs;
  }

  const el = document.createElement("video");
  el.preload = "auto";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  try {
    await waitEvent(el, "loadeddata");
  } catch {
    return [];
  }
  const made = thumbCanvas(el.videoWidth, el.videoHeight);
  if (!made) {
    el.removeAttribute("src");
    el.load();
    return [];
  }
  const { canvas, ctx } = made;
  const out: string[] = [];
  // duration 为 0 且元素声称 Infinity：没有可用的采样跨度，别拿 Infinity 去 seek（每帧都会抛）
  const span = duration > 0 ? duration : Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
  if (!span) {
    el.removeAttribute("src");
    el.load();
    return out;
  }
  const count = thumbCount(span);
  for (let i = 0; i < count; i++) {
    const t = (span * (i + 0.5)) / count;
    try {
      el.currentTime = Math.min(Math.max(0, t), Math.max(0, span - 0.05));
      await waitSeek(el);
      // 画布和画面同比例，整帧直接铺满，不做 cover 裁切
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      out.push(canvas.toDataURL("image/jpeg", 0.82));
      if (out.length === 1 || out.length % 4 === 0) onProgress?.([...out]);
    } catch {
      // 某一帧抽不出来就跳过
    }
  }
  el.removeAttribute("src");
  el.load();
  if (out.length) onProgress?.([...out]);
  return out;
}

/* --------------------------------------------------------- 预览源 */

/** 预览源换过一次（副本转好 / 重新连了文件）时通知预览：丢掉旧解码元素重来 */
const previewRefreshers = new Set<(assetId: string) => void>();

export function onPreviewSourceChange(cb: (assetId: string) => void): () => void {
  previewRefreshers.add(cb);
  return () => {
    previewRefreshers.delete(cb);
  };
}

function refreshPreview(assetId: string) {
  for (const cb of previewRefreshers) cb(assetId);
}

/** 补缩略图与波形。转码素材必须读副本（原文件浏览器解不了） */
function settleVisuals(asset: MediaAsset, generation = attachmentGeneration, assetGeneration?: number) {
  const viewUrl = asset.proxyState === "ready" && asset.proxyUrl ? asset.proxyUrl : asset.url;
  const current = () => attachmentCurrent(asset, generation, assetGeneration) &&
    (asset.proxyState === "ready" && asset.proxyUrl ? asset.proxyUrl : asset.url) === viewUrl;
  void (async () => {
    try {
      const cached = await readThumbCache(asset);
      if (!current()) return;
      if (cached?.length) {
        asset.thumbs = cached;
        asset.thumb = cached[0] ?? "";
        return;
      }
      const thumbs = await makeThumbs(viewUrl, asset.kind, asset.duration, (partial) => {
        if (!current()) return;
        asset.thumbs = partial;
        asset.thumb = partial[0] ?? "";
      });
      if (!current()) return;
      asset.thumbs = thumbs;
      asset.thumb = thumbs[0] ?? "";
      await writeThumbCache(asset, thumbs);
    } catch {
      if (current()) asset.thumb = "";
    }
  })();
  // 波形走持久缓存 + 分块计算；同一素材重复调用会被去重，不会重复解码
  if (attachmentCurrent(asset, generation, assetGeneration) && asset.hasAudio) void ensurePeaks(asset);
}

function proxySettledHooks(generation = attachmentGeneration, assetGeneration?: number) {
  return {
    onSettled: (a: MediaAsset) => {
      void (async () => {
        if (!attachmentCurrent(a, generation, assetGeneration)) return;
        if (a.proxyState === "ready") {
          const check = await canDecode(a.url, a.kind);
          if (!attachmentCurrent(a, generation, assetGeneration)) return;
          if (check.ok) {
            a.decodeError = "";
            settleVisuals(a, generation, assetGeneration);
          } else {
            a.decodeError = `预览副本也解不出来：${check.reason}`;
          }
        } else {
          a.decodeError = a.proxyError || "预览转码失败";
          // 转码失败时 asset.url 还是原文件，再确认一次原文件到底能不能放
          const check = await canDecode(a.url, a.kind);
          if (!attachmentCurrent(a, generation, assetGeneration)) return;
          if (check.ok) {
            a.decodeError = "";
            settleVisuals(a, generation, assetGeneration);
          }
        }
        refreshPreview(a.id);
      })();
    },
  };
}

/**
 * 素材进库后决定预览怎么走：
 *   1) 编码/容器在白名单里 → 真解一帧验证，过了就直接用原文件；
 *   2) 需要转码 → 排一份 H.264/AAC 副本（串行队列），转好再切预览源；
 *   3) 浏览器调试 → 不能转码，解不了就把原因写进 decodeError，界面上明确提示。
 */
async function beginPreview(
  asset: MediaAsset,
  p: PickedFile,
  generation = attachmentGeneration,
  assetGeneration?: number,
  trustThumbCache = false
) {
  const current = () => attachmentCurrent(asset, generation, assetGeneration);
  if (asset.kind === "image") {
    if (current()) settleVisuals(asset, generation, assetGeneration);
    return;
  }
  const forced =
    needsProxy(asset.kind, asset.vcodec, asset.acodec, asset.pixFmt, asset.hdr) ||
    (asset.kind === "video" && UNSUPPORTED_CONTAINER.test(asset.name));

  if (forced && p.path && isShell()) {
    asset.proxyState = "pending";
    asset.decodeError = "";
    startProxy(asset, p, proxySettledHooks(generation, assetGeneration));
    return;
  }

  if (trustThumbCache && asset.kind !== "audio") {
    const cached = await readThumbCache(asset);
    if (!current()) return;
    if (cached?.length) {
      asset.decodeError = "";
      asset.thumbs = cached;
      asset.thumb = cached[0] ?? "";
      if (asset.hasAudio) void ensurePeaks(asset);
      refreshPreview(asset.id);
      return;
    }
  }

  const check = await canDecode(asset.url, asset.kind);
  if (!current()) return;
  if (check.ok) {
    asset.decodeError = "";
    settleVisuals(asset, generation, assetGeneration);
    return;
  }
  if (p.path && isShell()) {
    asset.proxyState = "pending";
    asset.decodeError = "";
    startProxy(asset, p, proxySettledHooks(generation, assetGeneration));
    return;
  }
  asset.decodeError = forced ? `${check.reason}（浏览器调试不能转码预览，请在桌面版里用）` : check.reason;
}

export function retryAssetProxy(asset: MediaAsset): boolean {
  const p = picked.get(asset.id);
  if (!p?.path || !isShell()) return false;
  const generation = attachmentGeneration;
  const assetGeneration = nextAssetGeneration(asset.id);
  asset.decodeError = "";
  retryProxy(asset, p, proxySettledHooks(generation, assetGeneration));
  return true;
}

function emptyAsset(id: string, p: PickedFile, kind: MediaKind, probe: ProbeInfo): MediaAsset {
  return reactive({
    id,
    name: p.name,
    kind,
    path: p.path,
    url: assetUrl(p),
    duration: kind === "image" ? 0 : probe.duration,
    width: probe.width,
    height: probe.height,
    hasVideo: kind === "image" ? true : probe.hasVideo,
    hasAudio: kind === "audio" ? true : probe.hasAudio,
    size: p.size,
    thumb: "",
    thumbs: [],
    fps: probe.fps,
    vcodec: probe.vcodec,
    acodec: probe.acodec,
    pixFmt: probe.pixFmt,
    hdr: probe.hdr,
    proxyPath: "",
    proxyUrl: "",
    proxyState: "none",
    proxyPercent: 0,
    proxyError: "",
    decodeError: "",
    probeState: "ready",
    peaks: [],
  });
}

async function buildAsset(p: PickedFile): Promise<MediaAsset> {
  const kind = kindOfName(p.name) as MediaKind;
  if (!kind) throw new Error("不是能识别的媒体文件");
  const generation = attachmentGeneration;
  const assetGeneration = nextAssetGeneration(assetKey(p));
  const url = trackObjectUrl(p);
  if (!url) throw new Error("这个文件没有可读地址");

  let probe: ProbeInfo | null = null;
  if (p.path && isShell() && kind !== "image") probe = await probeWithFfmpeg(p.path);
  if (!attachmentCurrent({ id: assetKey(p) }, generation, assetGeneration)) {
    throw new Error("工程已切换，取消了这次导入");
  }
  if (!probe) {
    try {
      probe = await probeWithElement(url, kind);
    } catch (e) {
      throw new Error(e instanceof Error ? e.message : "读不出这个文件");
    }
  }
  if (kind !== "image" && !probe.hasVideo && !probe.hasAudio) throw new Error("文件里没有可用的画面或声音");

  const asset = emptyAsset(assetKey(p), p, kind, probe);
  await repairDuration(asset, generation, assetGeneration);
  if (!attachmentCurrent(asset, generation, assetGeneration)) throw new Error("工程已切换，取消了这次导入");
  asset.expectedSize = p.size;
  asset.expectedDuration = asset.duration;
  picked.set(asset.id, p);
  noteFingerprint(asset.id, p.path, generation, assetGeneration);
  void beginPreview(asset, p, generation, assetGeneration);
  return asset;
}

/** 导入单个已知路径的文件（本机曲库点「＋」用）；同一个文件已经在库里就直接返回它 */
export async function importFile(p: PickedFile): Promise<MediaAsset> {
  const id = assetKey(p);
  const hit = assets.find((a) => a.id === id);
  if (hit) return hit;
  importing.value = true;
  importNote.value = `正在读取：${p.name}`;
  try {
    const asset = await buildAsset(p);
    assets.push(asset);
    return asset;
  } finally {
    importing.value = false;
    importNote.value = "";
  }
}

export async function importPicked(list: PickedFile[]): Promise<{ ok: number; failed: string[] }> {
  importing.value = true;
  importNote.value = "";
  const failed: string[] = [];
  let ok = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      importNote.value = `正在读取 ${i + 1}/${list.length}：${list[i].name}`;
      const p = list[i];
      const id = assetKey(p);
      if (assets.some((a) => a.id === id)) {
        ok++;
        continue;
      }
      try {
        assets.push(await buildAsset(p));
        ok++;
      } catch (e: unknown) {
        failed.push(`${p.name}：${e instanceof Error ? e.message : "读不出来"}`);
      }
    }
  } finally {
    importing.value = false;
    importNote.value = "";
  }
  return { ok, failed };
}

export async function importFromPicker(): Promise<{ ok: number; failed: string[] }> {
  const list = await pickMediaFiles();
  if (!list.length) return { ok: 0, failed: [] };
  return importPicked(list);
}

/** 整文件夹导入：桌面版递归收子目录里的媒体；浏览器调试这条路走不了 */
export async function importFromFolder(): Promise<{ ok: number; failed: string[]; note: string }> {
  if (!isShell()) return { ok: 0, failed: [], note: "整文件夹导入只在桌面版可用" };
  const list = await pickMediaFolder();
  if (!list.length) return { ok: 0, failed: [], note: "" };
  const { ok, failed } = await importPicked(list);
  return { ok, failed, note: "" };
}

/** 从 OS 拖进来的路径直接导入 */
export async function importPaths(paths: string[]): Promise<{ ok: number; failed: string[] }> {
  const list = await pickedFromPaths(paths);
  if (!list.length) return { ok: 0, failed: [] };
  return importPicked(list);
}

/**
 * 导入内存里的一段字节（录音、朗读、录屏/摄像头都走这条）。
 * 桌面版落进应用缓存目录再按普通素材读，浏览器里包成 File；两种都不往工程里塞字节。
 * 缓存分目录是为了排查时一眼能看出是哪条链路生成的：音频一份、视频采集一份。
 */
export async function importBytes(name: string, bytes: Uint8Array, hint?: MediaKind): Promise<MediaAsset> {
  const kind = (kindOfName(name) || hint || "audio") as MediaKind;
  let p: PickedFile;
  if (isShell()) {
    const folder = kind === "video" ? "xinguo-video-capture" : "xinguo-video-audio";
    const dir = await join(await appCacheDir(), folder);
    await mkdir(dir, { recursive: true });
    const path = await join(dir, `${Date.now().toString(36)}-${name.replace(/[\\/:*?"<>|]/g, "_")}`);
    await writeFile(path, bytes);
    p = { name, path, size: bytes.length };
  } else {
    const mime = kind === "video" ? "video/webm" : kind === "image" ? "image/png" : "audio/wav";
    const file = new File([bytes as BlobPart], name, { type: mime });
    p = { name, path: "", size: file.size, file };
  }
  // 浏览器里 id 是「名字:大小」，同名同长度会撞；给后来的一份加序号
  if (!p.path) {
    const base = p.name.replace(/\.[^.]+$/, "");
    const ext = p.name.slice(base.length);
    for (let i = 2; assets.some((a) => a.id === `${p.name}:${p.size}`); i++) {
      p.name = `${base}-${i}${ext}`;
    }
  }
  const asset = await buildAsset(p);
  assets.push(asset);
  return asset;
}

/** 把素材（连同它的片段）从工程里拿掉；返回删了几个片段 */
export function removeAsset(id: string): number {
  return removeAssets([id]);
}

/**
 * 改素材显示名：只动素材库和工程清单里的名字，磁盘上的文件一个字节都不碰。
 * 允许和别的素材重名（id 不变，时间线引用不受影响），只拒绝空名。
 */
export function renameAsset(id: string, name: string): boolean {
  const asset = assetById(id);
  const next = name.trim();
  if (!asset || !next) return false;
  asset.name = next.slice(0, 120);
  // 素材清单跟着工程文件走：碰一下 updatedAt 让会话标脏并排自动存档，
  // 否则改完名字关窗重开又变回旧名字
  project.updatedAt = Date.now();
  return true;
}

/** 从一组轨道里摘掉引用这些素材的片段，返回摘了几个 */
function purgeAssetClips(tracks: Track[], gone: Set<string>): number {
  let n = 0;
  for (const track of tracks) {
    for (let i = track.clips.length - 1; i >= 0; i--) {
      if (!gone.has(track.clips[i].assetId)) continue;
      track.clips.splice(i, 1);
      n++;
    }
  }
  return n;
}

/** 批量移出：素材和所有引用它的片段一起删，片段删除只算一步撤销 */
export function removeAssets(ids: string[]): number {
  const gone = new Set(ids);
  if (!gone.size) return 0;
  for (let i = assets.length - 1; i >= 0; i--) {
    const asset = assets[i];
    if (!gone.has(asset.id)) continue;
    assets.splice(i, 1);
    picked.delete(asset.id);
    fingerprints.delete(asset.id);
    assetGenerations.delete(asset.id);
    revokeObjectUrl(asset.url);
  }
  forgetAssets([...gone]);
  forgetOrganization([...gone]);
  // 复合片段内部是拷贝出去的片段（同样带 assetId）：只扫顶层会留下引用空素材的黑段
  const hit = (tracks: Track[]) => tracks.some((t) => t.clips.some((c) => gone.has(c.assetId)));
  const dirty = hit(project.tracks) || project.compounds.some((comp) => hit(comp.tracks));
  let removed = 0;
  if (dirty) {
    mutate(() => {
      removed = purgeAssetClips(project.tracks, gone);
      for (const comp of project.compounds) removed += purgeAssetClips(comp.tracks, gone);
    });
  }
  return removed;
}

/**
 * 素材断链时重新指一个文件：只换路径与探测结果，工程里的片段一条不动。
 * id 还是原来那个，所以时间线引用自动恢复。
 */
export async function relinkAssetTo(id: string, p: PickedFile): Promise<boolean> {
  const asset = assets.find((a) => a.id === id);
  if (!p || !asset) return false;
  const nextKind = kindOfName(p.name) as MediaKind | "";
  if (!nextKind || nextKind !== asset.kind) return false;
  const generation = attachmentGeneration;
  const assetGeneration = nextAssetGeneration(id);
  const current = () => attachmentCurrent(asset, generation, assetGeneration);
  const url = trackObjectUrl(p);
  let probe: ProbeInfo | null = null;
  try {
    if (p.path && isShell() && asset.kind !== "image") probe = await probeWithFfmpeg(p.path);
    if (!current()) {
      revokeObjectUrl(url);
      return false;
    }
    if (!probe) probe = await probeWithElement(url, asset.kind);
  } catch (e) {
    revokeObjectUrl(url);
    throw e;
  }
  if (!current()) {
    revokeObjectUrl(url);
    return false;
  }
  revokeObjectUrl(asset.url);
  picked.set(id, p);
  // 换文件前把旧的一段内存峰值摘掉；新 key（路径/体积/时长）本来也读不到旧缓存
  forgetPeaks(asset);
  asset.path = p.path;
  asset.url = url;
  asset.size = p.size;
  asset.duration = asset.kind === "image" ? 0 : probe.duration;
  asset.width = probe.width;
  asset.height = probe.height;
  asset.hasVideo = asset.kind === "image" ? true : probe.hasVideo;
  asset.hasAudio = asset.kind === "audio" ? true : probe.hasAudio;
  asset.fps = probe.fps;
  asset.vcodec = probe.vcodec;
  asset.acodec = probe.acodec;
  asset.pixFmt = probe.pixFmt;
  asset.hdr = probe.hdr;
  asset.expectedSize = p.size;
  asset.expectedDuration = asset.duration;
  asset.proxyPath = "";
  asset.proxyUrl = "";
  asset.proxyState = "none";
  asset.proxyPercent = 0;
  asset.proxyError = "";
  asset.decodeError = "";
  asset.probeState = "ready";
  asset.thumbs = [];
  asset.thumb = "";
  asset.peaks = [];
  delete asset.fingerprint;
  fingerprints.delete(id);
  await repairDuration(asset, generation, assetGeneration);
  if (!current()) return false;
  asset.expectedDuration = asset.duration;
  noteFingerprint(id, p.path, generation, assetGeneration);
  await beginPreview(asset, p, generation, assetGeneration);
  if (!current()) return false;
  refreshPreview(asset.id);
  // 新路径要跟着工程清单进存档，否则下次打开还是断链
  project.updatedAt = Date.now();
  return true;
}

/** 挑一个文件重连（单个素材的「重连」按钮走这条） */
export async function relinkAsset(id: string): Promise<boolean> {
  const list = await pickMediaFiles();
  return relinkAssetTo(id, list[0]);
}

/** 打开工程时按路径把素材接回来；探不到的文件留着标断链，等用户重连 */
export async function attachFromProject(
  list: { id: string; name: string; path: string; kind: MediaKind; size?: number; duration?: number; fingerprint?: string; probe?: MediaProbe }[]
) {
  const generation = ++attachmentGeneration;
  assetGenerations.clear();
  for (const item of list) {
    if (!item.path || assets.some((a) => a.id === item.id)) continue;
    const assetGeneration = nextAssetGeneration(item.id);
    const current = () => attachmentCurrent({ id: item.id }, generation, assetGeneration);
    const p: PickedFile = { name: item.name, path: item.path, size: Number(item.size) || 0 };
    picked.set(item.id, p);
    const fallbackProbe: ProbeInfo = {
      duration: Number(item.duration) || 0, width: 0, height: 0, fps: 0, hasVideo: item.kind !== "audio", hasAudio: item.kind !== "image",
      vcodec: "", acodec: "", pixFmt: "", hdr: false,
    };
    const asset = emptyAsset(item.id, p, item.kind, item.probe ?? fallbackProbe);
    asset.probeState = "loading";
    assets.push(asset);
    // 清单里的大小/时长/指纹在文件丢了以后就是重定位的判据，先挂上；探测成功再用实测值覆盖
    asset.expectedSize = Number(item.size) || 0;
    asset.expectedDuration = Number(item.duration) || asset.duration || 0;
    if (item.fingerprint) fingerprints.set(item.id, item.fingerprint);
    void (async () => {
      let info: ProbeInfo | null = item.probe ?? null;
      let reusedProbe = false;
      try {
        const file = await stat(item.path).catch(() => null);
        if (!current()) return;
        if (!file) {
          asset.probeState = "missing";
          return;
        }
        const actualSize = Number(file.size) || 0;
        if (!asset.expectedSize && actualSize) asset.expectedSize = actualSize;
        if (!asset.size && actualSize) asset.size = actualSize;
        if (!p.size && actualSize) p.size = actualSize;
        if (info && item.size && actualSize && actualSize !== item.size) info = null;
        reusedProbe = !!info && info === item.probe;
        if (!info) {
          if (isShell() && item.kind !== "image") info = await probeWithFfmpeg(item.path);
          if (!current()) return;
          if (!info) info = await probeWithElement(asset.url, asset.kind).catch(() => null);
        }
      } catch {
        info = null;
      }
      if (!current()) return;
      if (!info) {
        asset.probeState = "missing";
        return;
      }
      asset.duration = asset.kind === "image" ? 0 : info.duration;
      asset.width = info.width;
      asset.height = info.height;
      asset.hasVideo = asset.kind === "image" ? true : info.hasVideo;
      asset.hasAudio = asset.kind === "audio" ? true : info.hasAudio;
      asset.fps = info.fps;
      asset.vcodec = info.vcodec;
      asset.acodec = info.acodec;
      asset.pixFmt = info.pixFmt;
      asset.hdr = info.hdr;
      await repairDuration(asset, generation, assetGeneration);
      if (!current()) return;
      if (p.size) asset.expectedSize = p.size;
      if (asset.duration) asset.expectedDuration = asset.duration;
      asset.probeState = "ready";
      noteFingerprint(asset.id, item.path, generation, assetGeneration);
      await beginPreview(asset, p, generation, assetGeneration, reusedProbe);
      if (!current()) return;
      refreshPreview(asset.id);
    })();
  }
}

export function releaseAll() {
  attachmentGeneration++;
  assetGenerations.clear();
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls.clear();
}

/**
 * 工程记着路径但这次读不到的素材。
 * 图片只看宽高——图片没有时长，拿时长当判据会把所有图片都排除掉，挪走的图就成了无声的黑段。
 */
export function assetMissing(a: MediaAsset): boolean {
  if (a.probeState === "loading") return false;
  if (a.probeState === "missing") return true;
  if (!a.path) return false;
  if (a.kind === "image") return !a.width;
  return !a.width && !a.duration;
}

/** 工程记着路径但这次读不到的素材 */
export const brokenAssets = computed(() => assets.filter(assetMissing));

/** 素材当前能不能看/听：面板上据此决定「＋」要不要拦 */
export function assetUsable(a: MediaAsset): boolean {
  if (a.probeState === "loading" || a.probeState === "missing") return false;
  if (a.kind === "image") return !!a.width;
  if (a.decodeError) return false;
  return a.duration > 0;
}

/* --------------------------------------------------------- 内容指纹 */

/**
 * 素材指纹（后端只读头尾各 256KB 算一个哈希）：存工程时跟着素材清单一起写进去，
 * 文件挪走以后重定位时用它确认「同名同大小」的两个文件确实是同一份。
 * 算不出来（浏览器调试 / 老版本桌面端）就不记，匹配退回到文件名 + 大小 + 时长。
 */
const fingerprints = new Map<string, string>();

export function assetFingerprint(id: string): string {
  return fingerprints.get(id) ?? "";
}

function noteFingerprint(id: string, path: string, generation = attachmentGeneration, assetGeneration?: number) {
  if (!path || !isShell() || fingerprints.get(id)) return;
  void invoke<string>("file_fingerprint", { path })
    .then((fp) => {
      if (fp && attachmentCurrent({ id }, generation, assetGeneration) && picked.get(id)?.path === path) {
        fingerprints.set(id, fp);
      }
    })
    .catch(() => {
      // 老版本桌面端还没这个命令：不影响别的功能，重定位时少一条判据而已
    });
}
