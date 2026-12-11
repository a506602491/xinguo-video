/**
 * 读本机文件的两种走向。
 *
 * 桌面版（Tauri）：dialog 拿绝对路径 → asset 协议地址喂给 <video>/<img>（能拖动进度、不整份读进内存），
 * 需要原始字节时（算波形、存工程）走 plugin-fs。
 * 浏览器调试：只有 input[type=file]，拿不到绝对路径，用 objectURL 顶上。这条路上导出跑不了
 * （导出要调本机 ffmpeg），所以浏览器只用来调界面，见 api/videoExport.ts。
 */
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, readFile, stat } from "@tauri-apps/plugin-fs";

export interface PickedFile {
  name: string;
  /** 桌面版是绝对路径；浏览器里是空串 */
  path: string;
  size: number;
  /** 浏览器里才有；桌面版是 undefined（要字节走 readBytes） */
  file?: File;
}

export const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|flv|wmv|ts|m2ts|3gp|mpg|mpeg)$/i;
export const AUDIO_EXT = /\.(mp3|wav|m4a|aac|flac|ogg|opus|wma|aiff)$/i;
export const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|svg|avif|heic)$/i;

export function kindOfName(name: string): "video" | "audio" | "image" | "" {
  if (VIDEO_EXT.test(name)) return "video";
  if (AUDIO_EXT.test(name)) return "audio";
  if (IMAGE_EXT.test(name)) return "image";
  return "";
}

const baseName = (p: string) => p.replace(/\\/g, "/").split("/").pop() ?? p;

export function isShell(): boolean {
  return isTauri();
}

/** 弹系统文件选择框，只挑媒体文件；取消返回空数组 */
export async function pickMediaFiles(): Promise<PickedFile[]> {
  if (isTauri()) {
    const picked = await open({
      multiple: true,
      title: "选择视频 / 音频 / 图片素材",
      filters: [
        {
          name: "媒体文件",
          extensions: [
            "mp4", "mov", "m4v", "webm", "mkv", "avi", "flv", "wmv", "ts", "m2ts", "3gp", "mpg", "mpeg",
            "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma", "aiff",
            "png", "jpg", "jpeg", "webp", "bmp", "gif", "svg", "avif",
          ],
        },
      ],
    });
    if (!picked) return [];
    const paths = Array.isArray(picked) ? picked : [picked];
    const out: PickedFile[] = [];
    for (const path of paths) {
      let size = 0;
      try {
        size = Number((await stat(path)).size ?? 0);
      } catch {
        // 拿不到大小不影响用，界面显示 0 B
      }
      out.push({ name: baseName(path), path, size });
    }
    return out;
  }

  const out: PickedFile[] = [];
  await withFileInput("video/*,audio/*,image/*", true, (files) => {
    for (const f of files) if (kindOfName(f.name)) out.push({ name: f.name, path: "", size: f.size, file: f });
  });
  return out;
}

/** 一次最多收这么多文件：整个素材盘点进来会卡死导入队列，也给用户一个明确上限 */
const FOLDER_FILE_LIMIT = 500;
const FOLDER_MAX_DEPTH = 8;

/**
 * 整文件夹导入（仅桌面版）：递归扫子目录，只收媒体扩展名。
 * 跳过隐藏目录和隐藏文件——.git、缓存目录里的东西不可能是素材。
 */
export async function pickMediaFolder(): Promise<PickedFile[]> {
  if (!isTauri()) return [];
  const picked = await open({
    directory: true,
    multiple: false,
    title: "选择素材文件夹（子文件夹里的媒体也会一起导入）",
  });
  if (!picked || typeof picked !== "string") return [];
  const out: PickedFile[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > FOLDER_MAX_DEPTH || out.length >= FOLDER_FILE_LIMIT) return;
    let entries: Awaited<ReturnType<typeof readDir>>;
    try {
      entries = await readDir(dir);
    } catch {
      // 没权限/读不了就跳过这一层，不让一个坏目录毁掉整次导入
      return;
    }
    for (const entry of entries) {
      if (out.length >= FOLDER_FILE_LIMIT) return;
      if (!entry.name || entry.name.startsWith(".")) continue;
      let path = "";
      try {
        path = await join(dir, entry.name);
      } catch {
        continue;
      }
      if (entry.isDirectory) {
        await walk(path, depth + 1);
        continue;
      }
      if (!kindOfName(entry.name)) continue;
      let size = 0;
      try {
        size = Number((await stat(path)).size ?? 0);
      } catch {
        // 拿不到大小不影响用
      }
      out.push({ name: entry.name, path, size });
    }
  };
  await walk(picked, 0);
  return out;
}

/** 挑一个工程文件（.xgvp / .json）；path 只有桌面版有值，最近工程列表靠它回访 */
export async function pickProjectFile(): Promise<{ name: string; text: string; path: string } | null> {
  if (isTauri()) {
    const picked = await open({
      multiple: false,
      title: "打开剪辑工程",
      filters: [{ name: "剪辑工程", extensions: ["xgvp", "json"] }],
    });
    if (!picked || typeof picked !== "string") return null;
    const bytes = await readFile(picked);
    return { name: baseName(picked), text: new TextDecoder().decode(bytes), path: picked };
  }
  let result: { name: string; text: string; path: string } | null = null;
  await withFileInput(".xgvp,.json,application/json", false, async (files) => {
    const f = files[0];
    if (f) result = { name: f.name, text: await f.text(), path: "" };
  });
  return result;
}

/** 挑一个字幕文件（.srt / .vtt / .txt），导入后按时间码铺成文字片段 */
export async function pickSubtitleFile(): Promise<{ name: string; text: string } | null> {
  if (isTauri()) {
    const picked = await open({
      multiple: false,
      title: "导入字幕文件",
      filters: [{ name: "字幕文件", extensions: ["srt", "vtt", "txt"] }],
    });
    if (!picked || typeof picked !== "string") return null;
    const bytes = await readFile(picked);
    return { name: baseName(picked), text: new TextDecoder().decode(bytes) };
  }
  let result: { name: string; text: string } | null = null;
  await withFileInput(".srt,.vtt,.txt,text/plain", false, async (files) => {
    const f = files[0];
    if (f) result = { name: f.name, text: await f.text() };
  });
  return result;
}

/** 把 OS 拖进来的绝对路径变成可导入的素材清单（拿不到大小的按 0 处理） */
export async function pickedFromPaths(paths: string[]): Promise<PickedFile[]> {
  const out: PickedFile[] = [];
  for (const path of paths) {
    const name = baseName(path);
    if (!kindOfName(name)) continue;
    let size = 0;
    try {
      if (isTauri()) size = Number((await stat(path)).size ?? 0);
    } catch {
      // 拿不到大小不影响用
    }
    out.push({ name, path, size });
  }
  return out;
}

/**
 * 浏览器里的文件选择：点「取消」不触发 onchange，所以拿 window 的 focus 兜一下，
 * 且只有确实一个都没选时才当取消，别把用户刚选好的那批给吞了。
 */
function withFileInput(accept: string, multiple: boolean, onPick: (files: File[]) => void): Promise<void> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    input.accept = accept;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onFocus);
      resolve();
    };
    const onFocus = () => setTimeout(() => { if (!input.files?.length) finish(); }, 800);
    input.onchange = () => {
      onPick([...(input.files ?? [])]);
      finish();
    };
    window.addEventListener("focus", onFocus, { once: true });
    input.click();
  });
}

/** 播放/取帧用的地址。浏览器那条路返回的 objectURL 要调用方在卸载时 revoke */
export function assetUrl(picked: PickedFile): string {
  if (picked.path) return convertFileSrc(picked.path);
  return picked.file ? URL.createObjectURL(picked.file) : "";
}

export async function readBytes(picked: PickedFile): Promise<Uint8Array> {
  if (picked.path) return await readFile(picked.path);
  if (!picked.file) throw new Error("这个素材拿不到内容");
  return new Uint8Array(await picked.file.arrayBuffer());
}
