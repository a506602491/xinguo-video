/**
 * 本机语音识别（whisper.cpp）。
 *
 * 素材不出本机：ffmpeg 抽 16k 单声道 WAV → 本机 whisper 程序 → 读回 SRT。
 * 程序和模型都由用户自己选，包里不带模型（几百 MB，装不下也不合授权）；
 * 临时音频在 Rust 那边读完就删。
 */
import { invoke } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { mkdir } from "@tauri-apps/plugin-fs";
import { parseSubtitleText, type ParsedCue } from "../subtitles";

export interface AsrConfig {
  /** whisper-cli.exe / main.exe */
  exe: string;
  /** ggml-*.bin */
  model: string;
  /** auto / zh / en / ja */
  language: string;
}

const KEY = "xinguo-video-asr";

export function loadAsrConfig(): AsrConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<AsrConfig>;
    return { exe: String(raw.exe || ""), model: String(raw.model || ""), language: String(raw.language || "auto") };
  } catch {
    return { exe: "", model: "", language: "auto" };
  }
}

export function saveAsrConfig(config: AsrConfig) {
  try {
    localStorage.setItem(KEY, JSON.stringify(config));
  } catch {
    // 存不下不影响本次识别
  }
}

export async function pickWhisperExe(): Promise<string> {
  const picked = await open({
    title: "选择 whisper.cpp 程序（whisper-cli.exe 或 main.exe）",
    multiple: false,
    filters: [{ name: "whisper 程序", extensions: ["exe"] }],
  });
  return typeof picked === "string" ? picked : "";
}

export async function pickWhisperModel(): Promise<string> {
  const picked = await open({
    title: "选择 whisper 模型（ggml-*.bin）",
    multiple: false,
    filters: [{ name: "whisper 模型", extensions: ["bin", "gguf"] }],
  });
  return typeof picked === "string" ? picked : "";
}

/** 挑一个要识别的音视频文件（没铺到时间线上的素材也走这条） */
export async function pickAsrSource(): Promise<string> {
  const picked = await open({
    title: "选择要识别的视频 / 音频",
    multiple: false,
    filters: [
      {
        name: "音视频",
        extensions: ["mp4", "mov", "mkv", "avi", "webm", "m4v", "mp3", "wav", "m4a", "aac", "flac", "ogg"],
      },
    ],
  });
  return typeof picked === "string" ? picked : "";
}

/**
 * 提取音频并跑 whisper，返回带时间码的句子。
 * onStage 只用来更新界面上的「提取音频 / 识别中」，识别本身是一次阻塞调用。
 */
export async function transcribeWithWhisper(
  config: AsrConfig,
  sourcePath: string,
  onStage?: (text: string) => void
): Promise<ParsedCue[]> {
  if (!sourcePath) throw new Error("这个素材没有本机路径，先重新导入一次");
  if (!config.exe) throw new Error("还没选 whisper 程序");
  if (!config.model) throw new Error("还没选 whisper 模型");

  const dir = await join(await appCacheDir(), "xinguo-video-asr");
  await mkdir(dir, { recursive: true });
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const wav = await join(dir, `${stamp}.wav`);
  const srt = await join(dir, `${stamp}.srt`);

  onStage?.("提取音频中…");
  await invoke("ffmpeg_extract_wav", { source: sourcePath, out: wav });

  onStage?.("识别中…（长素材可能要几分钟）");
  const text = await invoke<string>("asr_whisper", {
    exe: config.exe,
    model: config.model,
    wav,
    srtOut: srt,
    language: config.language || "auto",
  });

  const cues = parseSubtitleText(text);
  if (!cues.length) throw new Error("识别完成但没读到句子，可能这段音频没有人声");
  return cues;
}
