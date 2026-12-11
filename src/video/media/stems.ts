/**
 * 人声 / 伴奏分离（本机声道拆分版）。
 *
 * 没有 demucs 这类模型可用，这里做的是最朴素的一件事：左声道与右声道**同相**的部分
 * （(L+R)/2，人声常混在中置）留作「人声」，**反相**的部分（(L-R)/2，伴奏的立体声宽度）
 * 留作「伴奏」。所以：
 * - 单声道素材、人声明显偏在一边的歌、现场混响很重的录音，拆出来都会串音；
 * - 好处是零模型、几秒出结果，两份都是普通 WAV，后面降噪 / EQ / 变声照常用。
 *
 * 真正需要「干净分离」时，得换云端或本地模型，这一屏不假装能做到。
 */
import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { mkdir } from "@tauri-apps/plugin-fs";
import { addNamedAudioClip } from "../project";
import type { MediaAsset } from "../types";
import { assets, importPaths } from "./library";
import { isShell } from "./localFiles";

export const separating = ref("");
export const separateNote = ref("");

/** 不能分离的原因；空串表示可以 */
export function stemBlockedReason(asset: MediaAsset): string {
  if (!isShell()) return "不支持浏览器";
  if (!asset.path) return "这个素材没有本机路径";
  if (asset.kind === "image") return "图片没有声音";
  if (asset.hasAudio === false) return "这个文件里没有音轨";
  return "";
}

/** 取第一条音频流的声道描述：`stereo` / `mono` / `2 channels` 都可能出现 */
function audioLayout(probe: string): string {
  const line = probe.split(/\r?\n/).find((l) => l.includes("Audio:"));
  return line ? line.toLowerCase() : "";
}

export interface StemResult {
  vocals: MediaAsset;
  instrumental: MediaAsset;
}

/**
 * 分离并直接铺到两条新音轨。
 * at 是落点：从素材面板触发时用播放头，用户自己在时间线上找位置。
 */
export async function separateStems(asset: MediaAsset, at: number): Promise<StemResult> {
  const why = stemBlockedReason(asset);
  if (why) throw new Error(why);
  if (!asset.path) throw new Error("这个素材没有本机路径");

  const probe = await invoke<string>("ffmpeg_probe", { path: asset.path });
  const layout = audioLayout(probe);
  if (!layout) throw new Error("这个文件里没有能读出来的音轨");
  if (!/stereo|2 channels|joint stereo|left|right/.test(layout) || /\bmono\b/.test(layout)) {
    throw new Error("这是单声道素材，左右声道完全一样，拆不出人声和伴奏");
  }

  const dir = await join(await appCacheDir(), "xinguo-video-stems");
  await mkdir(dir, { recursive: true });
  const stamp = Date.now().toString(36);
  const base = (asset.name.replace(/\.[^.]+$/, "") || "stem").replace(/[\\/:*?"<>|]/g, "_");
  const vocalsPath = await join(dir, `${stamp}-${base}-人声.wav`);
  const instrumentalPath = await join(dir, `${stamp}-${base}-伴奏.wav`);

  separating.value = asset.id;
  separateNote.value = `正在拆分「${asset.name}」…（拷一份到缓存，原文件不动）`;
  try {
    await invoke("ffmpeg_stems", {
      source: asset.path,
      vocals: vocalsPath,
      instrumental: instrumentalPath,
    });
    separateNote.value = "正在读取分离结果…";
    const { failed } = await importPaths([vocalsPath, instrumentalPath]);
    if (failed.length) throw new Error(failed.join("；"));
    const vocals = assets.find((a) => a.path === vocalsPath);
    const instrumental = assets.find((a) => a.path === instrumentalPath);
    if (!vocals || !instrumental) throw new Error("分离出来的文件没能读进素材库");
    addNamedAudioClip("人声", vocals, at);
    addNamedAudioClip("伴奏", instrumental, at);
    return { vocals, instrumental };
  } finally {
    separating.value = "";
    separateNote.value = "";
  }
}
