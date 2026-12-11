/**
 * 预览副本（代理文件）。
 *
 * WebView2 里的 <video> 只解得了部分编码：H.264/VP8/VP9/AV1 没问题，HEVC(H.265)、ProRes、
 * 10bit 的 H.264、AC3/DTS 音轨这些就解不了。偏偏这种文件 ffmpeg 探得出时长和分辨率——
 * 素材信息看着完全正常，一播却是黑屏、缩略图也抽不出来，最容易让人以为「这个剪辑器根本没法用」。
 *
 * 所以桌面版导入时先判断：要解不了，就用随包 ffmpeg 在应用缓存里转一份 H.264/AAC 的预览副本，
 * 预览、缩略图、波形、导出取帧都读这份副本；音轨仍由导出时的 ffmpeg 从原文件混。
 * 原文件一个字节都不动，工程文件里也仍然只记原路径——缓存丢了重新转一份就行。
 */
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { stat, rename, remove } from "@tauri-apps/plugin-fs";
import type { MediaAsset, MediaKind } from "../types";
import { kindOfName, type PickedFile } from "./localFiles";

interface ProxyProgress {
  source: string;
  timeSec: number;
  percent: number;
}

export interface ProxyHooks {
  /** 转码结束（成功或失败都调）：素材库据此补缩略图/波形，预览据此刷新画面源 */
  onSettled?: (asset: MediaAsset) => void;
}

/** 改转码参数时把它 +1，旧的缓存就不会再被当成同一条 */
const PROXY_VERSION = 2;

/** WebView2 能直接解的编码；不在这里的一律转码 */
const SAFE_VIDEO = new Set(["h264", "avc1", "avc", "vp8", "vp9", "av1", "av01", "theora", "mjpeg"]);
const SAFE_AUDIO = new Set([
  "aac",
  "mp3",
  "opus",
  "vorbis",
  "flac",
  "pcm_s16le",
  "pcm_s24le",
  "pcm_u8",
  "pcm_f32le",
]);

/** yuv420p10le / p010le 这类：8bit 之外的像素格式，H.264 高 10bit 也常解不出来 */
function highBitDepth(pixFmt: string): boolean {
  return /p0?(?:10|12|16)(?:le|be)?$/.test(pixFmt || "");
}

/**
 * 这个素材的预览要不要转码；浏览器调试（没有 ffmpeg）不会走到这，只看编码本身。
 * HDR 一律转：预览和导出取帧都读那份 SDR 副本，转码时顺带做色调映射，
 * 否则画面会发灰发白，看着像素材坏了。
 */
export function needsProxy(kind: MediaKind, vcodec: string, acodec: string, pixFmt: string, hdr = false): boolean {
  if (kind === "image") return false;
  const v = (vcodec || "").toLowerCase();
  const a = (acodec || "").toLowerCase();
  if (kind === "video") {
    if (hdr) return true;
    if (!SAFE_VIDEO.has(v)) return true;
    if (highBitDepth(pixFmt) && (v === "h264" || v === "avc" || v === "avc1")) return true;
  }
  if (kind === "audio" && !a) return true;
  if (a && !SAFE_AUDIO.has(a)) return true;
  return false;
}

let cacheDir: Promise<string> | null = null;

function proxyDir(): Promise<string> {
  if (!cacheDir) cacheDir = appCacheDir().then((d) => join(d, "xinguo-video-proxy"));
  return cacheDir;
}

/** 缓存文件名：路径 + 大小 + 修改时间一起进哈希，源文件换了会自动转新的一份 */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** 预览副本该放哪 */
export async function proxyTarget(p: PickedFile): Promise<{ path: string; url: string }> {
  const st = await stat(p.path);
  const stamp = st.mtime ? st.mtime.getTime() : 0;
  const key = `${PROXY_VERSION}|${p.path}|${Number(st.size || 0)}|${stamp}`;
  const ext = kindOfName(p.name) === "audio" ? "m4a" : "mp4";
  const path = await join(await proxyDir(), `p${hash(key)}-${hash(p.path)}.${ext}`);
  return { path, url: convertFileSrc(path) };
}

/** 缓存里那份还算不算数：拒绝空/半截文件，并要求 ffmpeg 能读出对应媒体流。 */
async function usable(path: string, kind: MediaKind): Promise<boolean> {
  try {
    if (Number((await stat(path)).size || 0) <= 1024) return false;
    const probe = await invoke<string>("ffmpeg_probe", { path });
    if (!/Duration:\s*\d+:\d+:\d+(?:\.\d+)?/.test(probe)) return false;
    return kind === "audio" ? /Audio:\s*[^\s,]+/.test(probe) : /Video:\s*[^\s,]+/.test(probe);
  } catch {
    return false;
  }
}

/** 一次只转一个：同时开好几个 libx264 只会互相抢 CPU，进度条也乱 */
let queue: Promise<void> = Promise.resolve();
/** 同一素材重试/重连时立即使旧任务失效，不必等它转完。 */
const proxyGenerations = new WeakMap<MediaAsset, number>();

async function runProxy(asset: MediaAsset, p: PickedFile, hooks: ProxyHooks, generation: number) {
  // 源路径和转码参数在开跑时固定；任务返回后只允许仍属于这一代的素材更新状态。
  const source = p.path;
  const kind = asset.kind;
  const duration = asset.duration;
  const hdr = !!asset.hdr;
  const current = () =>
    proxyGenerations.get(asset) === generation && asset.path === source && asset.kind === kind;
  if (!current()) return;

  asset.proxyState = "pending";
  asset.proxyPercent = 0;
  asset.proxyError = "";
  let tempPath = "";
  let unlisten: UnlistenFn | null = null;

  try {
    // 不使用 asset.proxyPath/proxyUrl 作为输出目标：它们可能已被重连或下一次任务改写。
    const target = await proxyTarget({ ...p, path: source });
    if (!current()) return;
    // 转码期间先继续用原文件（解不了也只是黑屏，界面上盖着进度）；转好再切到副本
    if (!(await usable(target.path, kind))) {
      if (!current()) return;
      // 临时文件保留媒体扩展名，ffmpeg 才能据后缀选择容器；校验前不会暴露为正式缓存。
      tempPath = `${target.path}.${generation}.part.${kind === "audio" ? "m4a" : "mp4"}`;
      unlisten = await listen<ProxyProgress>("proxy-progress", (e) => {
        if (current() && e.payload.source === source) {
          asset.proxyPercent = Math.max(0, Math.min(99, e.payload.percent));
        }
      });
      await invoke<string>("ffmpeg_make_proxy", {
        source,
        out: tempPath,
        duration,
        kind,
        hdr,
      });
      if (!current()) return;
      if (!(await usable(tempPath, kind))) throw new Error("预览副本校验失败");
      if (!current()) return;
      // Windows 的 rename 不覆盖已存在的目标；旧缓存既然校验失败，先移除再原子提升。
      await remove(target.path).catch(() => {});
      await rename(tempPath, target.path);
      tempPath = "";
    }
    if (!current()) return;
    asset.proxyPercent = 100;
    asset.proxyState = "ready";
    asset.proxyPath = target.path;
    asset.proxyUrl = target.url;
    // 转好之后再切预览源；切之前 asset.url 一直是原文件
    asset.url = target.url;
  } catch (e) {
    if (!current()) return;
    asset.proxyState = "failed";
    asset.proxyError = typeof e === "string" ? e : e instanceof Error ? e.message : "转码失败";
  } finally {
    unlisten?.();
    if (tempPath) await remove(tempPath).catch(() => {});
  }
  if (current()) hooks.onSettled?.(asset);
}

/** 排队生成预览副本；同一个素材重复调用不会重复转（缓存命中直接 ready） */
export function startProxy(asset: MediaAsset, p: PickedFile, hooks: ProxyHooks = {}): void {
  const generation = (proxyGenerations.get(asset) ?? 0) + 1;
  proxyGenerations.set(asset, generation);
  queue = queue.then(() => runProxy(asset, p, hooks, generation)).catch(() => {});
}

/** 转码失败后重试：把状态复位再排一次队 */
export function retryProxy(asset: MediaAsset, p: PickedFile, hooks: ProxyHooks = {}): void {
  asset.proxyPercent = 0;
  asset.proxyError = "";
  startProxy(asset, p, hooks);
}
