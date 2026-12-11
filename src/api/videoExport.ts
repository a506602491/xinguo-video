/**
 * 视频导出：与 Rust 侧 ffmpeg 通道对话（src-tauri/src/lib.rs 的 ffmpeg_mux_* 命令）。
 *
 * 分工：帧的合成与 H.264 编码全在前端（canvas + WebCodecs），Rust 只负责起 ffmpeg、
 * 把编码好的裸流从 stdin 喂进去、混源文件里的音轨、封装 MP4，并把 stderr 里的进度报回来。
 * 之所以不把原始像素交给 ffmpeg：1080p rgba 一帧 8.3MB，30fps 要 250MB/s 过 IPC，必掉帧；
 * 编码后的裸流一帧只有几十 KB。之所以不用 filter_complex 让 ffmpeg 自己合成：那样预览与导出
 * 是两套实现，用户看到的和导出的对不上。
 *
 * 浏览器调试（没有 Tauri）时这几个函数会明确报「导出要在桌面版里做」，不静默失败。
 */
import { isTauri, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface FfmpegInfo {
  available: boolean;
  path: string;
  version: string;
  hint: string;
}

export interface FfmpegProgress {
  job: number;
  timeSec: number;
  speed: string;
  line: string;
}

const NOT_TAURI = "应用不支持浏览器导出";

export async function ffmpegInfo(): Promise<FfmpegInfo> {
  if (!isTauri()) return { available: false, path: "", version: "", hint: NOT_TAURI };
  return invoke<FfmpegInfo>("ffmpeg_info");
}

export interface ExportJob {
  id: number;
  /** 把一段编码好的数据交给 ffmpeg 的 stdin */
  write(bytes: Uint8Array): Promise<void>;
  /** 关掉 stdin 等它写完；失败会把 stderr 最后几行抛出来 */
  end(): Promise<string>;
  /** 中途取消并删掉半成品文件 */
  cancel(): Promise<void>;
  unlisten(): void;
}

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

/**
 * 起一个 ffmpeg 进程。args 由 export/ffmpegArgs.ts 拼好，第一条输入固定是 `pipe:0`。
 * onProgress 收到的是 stderr 里解析出来的时间/速度，够画进度条与「1.2x」这种提示。
 */
export async function startExportJob(
  args: string[],
  outputPath: string,
  onProgress: (p: FfmpegProgress) => void
): Promise<ExportJob> {
  if (!isTauri()) throw new Error(NOT_TAURI);
  let unlisten: UnlistenFn = () => {};
  const id = await invoke<number>("ffmpeg_mux_start", { args });
  const stop = await listen<FfmpegProgress>("ffmpeg-progress", (e) => {
    if (e.payload.job === id) onProgress(e.payload);
  });
  unlisten = stop;
  return {
    id,
    async write(bytes) {
      await invoke("ffmpeg_mux_write", { job: id, base64: toBase64(bytes) });
    },
    async end() {
      try {
        return await invoke<string>("ffmpeg_mux_end", { job: id });
      } finally {
        unlisten();
      }
    },
    async cancel() {
      try {
        await invoke("ffmpeg_mux_cancel", { job: id, output: outputPath });
      } finally {
        unlisten();
      }
    },
    unlisten,
  };
}
