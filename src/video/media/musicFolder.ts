/**
 * 本机授权曲库：用户指定一个放自己购买/授权音乐音效的目录，曲库面板直接把里面的音频列出来。
 *
 * 应用不附带任何第三方音频（内置那几首都是现合成的），所以「有没有能直接商用的曲库」
 * 只能由用户自己提供文件。这里只记目录路径，文件仍在原处，一个字节都不动。
 */
import { ref } from "vue";
import { convertFileSrc } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, stat } from "@tauri-apps/plugin-fs";
import type { MediaAsset } from "../types";
import { AUDIO_EXT } from "./localFiles";
import { importFile } from "./library";

const DIR_KEY = "xinguo-video-music-dir";
const FILE_LIMIT = 200;
const MAX_DEPTH = 4;

export interface MusicFile {
  name: string;
  path: string;
  size: number;
}

function remembered(): string {
  try {
    return localStorage.getItem(DIR_KEY) || "";
  } catch {
    return "";
  }
}

export const musicFolder = ref(remembered());
export const musicFiles = ref<MusicFile[]>([]);
export const musicScanning = ref(false);
export const musicNote = ref("");
/** 正在试听的曲目路径；空串表示没在放 */
export const playingMusic = ref("");

let previewEl: HTMLAudioElement | null = null;

function baseName(p: string): string {
  return p.replace(/\\/g, "/").split("/").pop() ?? p;
}

/** 递归扫子目录里的音频；条数上限防止把整个音乐库一次列爆 */
async function scan(dir: string, depth: number): Promise<MusicFile[]> {
  if (depth > MAX_DEPTH) return [];
  const out: MusicFile[] = [];
  let entries: Awaited<ReturnType<typeof readDir>>;
  try {
    entries = await readDir(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= FILE_LIMIT) return out;
    if (!entry.name || entry.name.startsWith(".")) continue;
    let path = "";
    try {
      path = await join(dir, entry.name);
    } catch {
      continue;
    }
    if (entry.isDirectory) {
      out.push(...(await scan(path, depth + 1)));
      continue;
    }
    if (!AUDIO_EXT.test(entry.name)) continue;
    let size = 0;
    try {
      size = Number((await stat(path)).size ?? 0);
    } catch {
      // 拿不到大小不影响播放与导入
    }
    out.push({ name: baseName(path), path, size });
  }
  return out.slice(0, FILE_LIMIT);
}

export function rememberMusicFolder(dir: string) {
  musicFolder.value = dir;
  try {
    localStorage.setItem(DIR_KEY, dir);
  } catch {
    // 存不下只是下次要重选目录
  }
}

export async function rescanMusicFolder(): Promise<void> {
  const dir = musicFolder.value;
  if (!dir) {
    musicFiles.value = [];
    musicNote.value = "";
    return;
  }
  musicScanning.value = true;
  try {
    const list = await scan(dir, 0);
    musicFiles.value = list;
    musicNote.value = list.length ? "" : "这个目录里没找到音频文件（mp3 / wav / m4a / flac 等）";
  } catch (e) {
    musicNote.value = e instanceof Error ? e.message : "读不了这个目录";
  } finally {
    musicScanning.value = false;
  }
}

/** 挑目录并立刻扫一遍；返回是否真的换了目录 */
export async function pickMusicFolder(): Promise<boolean> {
  const picked = await open({
    directory: true,
    multiple: false,
    title: "选择授权音乐 / 音效所在的文件夹",
  });
  if (!picked || typeof picked !== "string") return false;
  rememberMusicFolder(picked);
  await rescanMusicFolder();
  return true;
}

export function stopMusicPreview() {
  if (previewEl) {
    previewEl.pause();
    previewEl = null;
  }
  playingMusic.value = "";
}

/** 试听走 <audio> + asset 协议，不把整首读进内存 */
export async function previewMusicFile(file: MusicFile) {
  if (playingMusic.value === file.path) {
    stopMusicPreview();
    return;
  }
  stopMusicPreview();
  const el = new Audio(convertFileSrc(file.path));
  el.onended = () => {
    if (previewEl === el) stopMusicPreview();
  };
  el.onerror = () => {
    if (previewEl === el) stopMusicPreview();
  };
  previewEl = el;
  playingMusic.value = file.path;
  await el.play();
}

/** 加进素材库（同名同大小的已在库里就复用），由调用方负责往时间线铺 */
export async function addMusicFile(file: MusicFile): Promise<MediaAsset> {
  return importFile({ name: file.name, path: file.path, size: file.size });
}
