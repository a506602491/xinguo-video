/**
 * 导出落盘目录：默认放用户的「视频」目录下的 Xinguo剪辑/（没有就建），
 * 用户换过目录后记住这个目录，之后每次导出都先回到这里。
 *
 * 只记目录不记文件名：文件名还是按工程名、画布尺寸和时间现生成。
 * 浏览器预览没有本机文件系统，这两个命令只在桌面壳里能跑。
 */
import { invoke } from "@tauri-apps/api/core";

const DIR_KEY = "xinguo-video-export-dir";

function readRemembered(): string {
  try {
    return localStorage.getItem(DIR_KEY) || "";
  } catch {
    return "";
  }
}

export function rememberExportDir(dir: string) {
  try {
    if (dir) localStorage.setItem(DIR_KEY, dir);
  } catch {
    // 存不下只是下次回到 work 目录，不影响导出
  }
}

/** 从完整文件路径取所在目录；Windows 的反斜杠和正斜杠都认 */
export function dirOfPath(path: string): string {
  const at = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return at > 0 ? path.slice(0, at) : "";
}

export function joinPath(dir: string, name: string): string {
  const trimmed = dir.replace(/[\\/]+$/, "");
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  return `${trimmed}${sep}${name}`;
}

/** 目录不在了就重建；用在「用户挑过的目录后来被删掉」这种时候 */
export async function ensureExportDir(dir: string): Promise<void> {
  if (!dir) return;
  await invoke("ensure_dir", { path: dir });
}

/** 上次换过的目录优先；没有就让 Rust 拿软件目录 + work/ 并确保它存在 */
export async function resolveExportDir(): Promise<string> {
  const remembered = readRemembered();
  if (remembered) {
    await ensureExportDir(remembered);
    return remembered;
  }
  return invoke<string>("export_work_dir");
}
