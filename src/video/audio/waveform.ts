/**
 * 时间线波形：峰值提取、持久缓存与渐进计算。
 *
 * 波形只是「这段声音大概多响」，不需要每次打开工程都把整份音频解码一遍：
 *   - 峰值按「素材 id + 时长 + 体积 + 预览源」做 key，存一份到 IndexedDB，下次直接读；
 *   - 文件换了（重新连接 / 转码副本就绪）key 自然变化，不会读到旧波形；
 *   - 大文件按桶分块计算，算一段把结果写回 asset.peaks，时间线上能一段段长出来，
 *     不会因为一次性扫几十兆采样把界面卡住。
 *
 * 峰值长度用 PEAK_BUCKETS，与导入时同口径；缩放只是从这份峰值上重采样，不再重新解码。
 */
import { readFile } from "@tauri-apps/plugin-fs";
import { PEAK_BUCKETS, type MediaAsset } from "../types";

/** 超过这个时长先不解码：整份 PCM 进内存会把小机器顶爆；波形留空，其他功能不受影响 */
const MAX_DECODE_SECONDS = 1800;
const MAX_BYTES = 500 * 1024 * 1024;
/** 每算这么多桶让出一次主线程，界面有机会把已经算出的半截画出来 */
const CHUNK_BUCKETS = 24;
/** 两次写回 asset.peaks 至少隔这么久，避免每块都触发一轮重绘 */
const PUBLISH_MS = 80;

const DB_NAME = "xinguo-video-waveform";
const STORE = "peaks";
const DB_VERSION = 1;
/** 算法/桶数变化时把版本抬一格，旧缓存自然失效 */
const CACHE_VERSION = 2;

/** 已经拿到的峰值（按完整 key 存），避免同一个素材被并发处理多次 */
const memory = new Map<string, number[]>();
const inflight = new Map<string, Promise<void>>();

function peakKey(asset: MediaAsset): string {
  const source = asset.proxyState === "ready" && asset.proxyPath ? asset.proxyPath : asset.path || asset.url;
  return `${CACHE_VERSION}|${asset.id}|${Math.round(asset.duration * 1000)}|${asset.size}|${source}`;
}

/* --------------------------------------------------------------- IndexedDB */

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

async function cacheGet(key: string): Promise<number[] | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => {
        const value = req.result;
        resolve(Array.isArray(value) && value.length ? (value as number[]) : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function cacheSet(key: string, peaks: number[]): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(peaks, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ------------------------------------------------------------------ 计算 */

async function readAssetBytes(asset: MediaAsset): Promise<ArrayBuffer> {
  const path = asset.proxyState === "ready" && asset.proxyPath ? asset.proxyPath : asset.path;
  if (path) {
    const bytes = await readFile(path);
    return bytes.slice().buffer as ArrayBuffer;
  }
  const url = asset.proxyState === "ready" && asset.proxyUrl ? asset.proxyUrl : asset.url;
  if (!url) throw new Error("这个素材没有可读的地址");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`读不出素材内容（HTTP ${res.status}）`);
  return await res.arrayBuffer();
}

function sliceChannel(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels <= 1) return buffer.getChannelData(0);
  // 多声道取绝对值最大的一路，左右声道有一边响就不会画成静音
  const n = buffer.length;
  const out = new Float32Array(n);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) {
      const v = Math.abs(data[i]);
      if (v > out[i]) out[i] = v;
    }
  }
  return out;
}

const idle = () =>
  new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });

/**
 * 解码并分块算峰值；边算边把半成品交给 onProgress（长度固定，未算到的位置是 0）。
 * 失败返回空数组，调用方保持「没有波形」即可，不影响剪辑。
 */
async function computePeaks(asset: MediaAsset, onProgress: (peaks: number[]) => void): Promise<number[]> {
  const bytes = await readAssetBytes(asset);
  if (bytes.byteLength > MAX_BYTES) return [];
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return [];
  const ctx = new Ctx();
  let buffer: AudioBuffer;
  try {
    buffer = await ctx.decodeAudioData(bytes);
  } catch {
    void ctx.close();
    return [];
  }
  try {
    const data = sliceChannel(buffer);
    const buckets = PEAK_BUCKETS;
    const step = Math.max(1, Math.floor(data.length / buckets));
    const stride = Math.max(1, Math.floor(step / 256));
    const peaks = new Array<number>(buckets).fill(0);
    let max = 0;
    let lastPublish = performance.now();
    for (let b = 0; b < buckets; b++) {
      let peak = 0;
      const from = b * step;
      const to = Math.min(data.length, from + step);
      for (let i = from; i < to; i += stride) {
        const v = data[i];
        if (v > peak) peak = v;
      }
      peaks[b] = peak;
      if (peak > max) max = peak;
      if ((b + 1) % CHUNK_BUCKETS === 0 || b === buckets - 1) {
        const now = performance.now();
        if (now - lastPublish >= PUBLISH_MS || b === buckets - 1) {
          onProgress(peaks);
          lastPublish = now;
          await idle();
        }
      }
    }
    return max > 0 ? peaks.map((v) => v / max) : peaks;
  } finally {
    void ctx.close();
  }
}

/* ------------------------------------------------------------------ 对外 */

/**
 * 保证素材有波形：内存 → IndexedDB → 现算。
 * 现算过程中会把半截结果写回 asset.peaks，时间线随算随画。
 */
export function ensurePeaks(asset: MediaAsset): Promise<void> {
  if (!asset.hasAudio || asset.duration <= 0) return Promise.resolve();
  if (asset.peaks.length >= PEAK_BUCKETS) return Promise.resolve();
  const key = peakKey(asset);
  const cached = memory.get(key);
  if (cached) {
    asset.peaks = cached;
    return Promise.resolve();
  }
  const running = inflight.get(key);
  if (running) return running;
  const task = (async () => {
    const stored = await cacheGet(key);
    if (stored) {
      memory.set(key, stored);
      asset.peaks = stored;
      return;
    }
    if (asset.duration > MAX_DECODE_SECONDS) return;
    const peaks = await computePeaks(asset, (partial) => {
      // 渐进结果先写回，时间线能一段段长出来；最后一遍由下面统一赋值
      asset.peaks = partial.slice();
    });
    if (!peaks.length) return;
    memory.set(key, peaks);
    asset.peaks = peaks;
    await cacheSet(key, peaks);
  })().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

/** 素材源换了（重新连接、转码副本）：旧波形不再可信，清掉内存里对应 key 即可 */
export function forgetPeaks(asset: MediaAsset) {
  const key = peakKey(asset);
  memory.delete(key);
}
