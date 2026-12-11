/**
 * 声音分析：自动卡点（节拍）与静音段检测。
 *
 * 整段解码一次（和生成波形同一套办法），然后在能量包络上做峰值/静音判断：
 *   - 节拍：相邻帧能量上升量（spectral flux 的简化版）取局部峰，间隔至少 minGap。
 *   - 静音：RMS 低于阈值的连续区间，太短的不算（换气、标点停顿）。
 * 返回的都是「素材时间」，映射回时间线上的片段位置由 project.localAtSource 做。
 */
import { readFile } from "@tauri-apps/plugin-fs";
import type { MediaAsset } from "../types";

const MAX_DECODE_SECONDS = 1800;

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

/** 解码成 AudioBuffer；超过 30 分钟的不解，避免把内存吃光 */
export async function decodeAssetAudio(asset: MediaAsset): Promise<AudioBuffer> {
  if (!asset.hasAudio) throw new Error("这个素材没有音轨");
  if (asset.duration > MAX_DECODE_SECONDS) throw new Error("素材超过 30 分钟，先剪短再分析");
  const bytes = await readAssetBytes(asset);
  if (bytes.byteLength > 500 * 1024 * 1024) throw new Error("素材文件太大，先转成体积小一点的音频再分析");
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(bytes);
  } finally {
    void ctx.close();
  }
}

/** 单声道采样；多声道取平均，节拍与静音判断都够用 */
function mono(buffer: AudioBuffer): Float32Array {
  if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
  const n = buffer.length;
  const out = new Float32Array(n);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < n; i++) out[i] += data[i];
  }
  const k = 1 / Math.max(1, buffer.numberOfChannels);
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

export interface BeatOptions {
  /** 两个节拍至少隔几秒 */
  minGap?: number;
  /** 越高越严格，默认 1.1（阈值 = 均值 + k×标准差） */
  sensitivity?: number;
  /** 只分析素材的哪一段（秒）；默认整段 */
  from?: number;
  to?: number;
}

/**
 * 自动卡点：能量突然上涨的位置就是鼓点/重音。
 * 返回素材时间（秒），升序，已经按 minGap 去重。
 */
export function detectBeats(buffer: AudioBuffer, opts: BeatOptions = {}): number[] {
  const data = mono(buffer);
  const rate = buffer.sampleRate;
  const hop = Math.max(256, Math.round(rate * 0.0116));
  const from = Math.max(0, opts.from ?? 0);
  const to = Math.min(buffer.duration, opts.to ?? buffer.duration);
  if (to - from < 0.5) return [];
  const start = Math.floor((from * rate) / hop);
  const end = Math.min(Math.floor((to * rate) / hop), Math.floor(data.length / hop));
  const energy: number[] = [];
  for (let f = start; f < end; f++) {
    let sum = 0;
    const base = f * hop;
    for (let i = 0; i < hop; i += 2) {
      const v = data[base + i] || 0;
      sum += v * v;
    }
    energy.push(Math.sqrt(sum / Math.max(1, hop / 2)));
  }
  if (energy.length < 4) return [];
  const flux = energy.map((e, i) => (i === 0 ? 0 : Math.max(0, e - energy[i - 1])));
  let mean = 0;
  for (const v of flux) mean += v;
  mean /= flux.length;
  let variance = 0;
  for (const v of flux) variance += (v - mean) * (v - mean);
  const std = Math.sqrt(variance / flux.length);
  const threshold = mean + Math.max(0.05, opts.sensitivity ?? 1.1) * std;
  const minGap = Math.max(0.12, opts.minGap ?? 0.28);
  const out: number[] = [];
  let last = -Infinity;
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] < threshold) continue;
    if (flux[i] < flux[i - 1] || flux[i] < flux[i + 1]) continue;
    const t = from + (i * hop) / rate;
    if (t - last < minGap) continue;
    last = t;
    out.push(t);
    if (out.length >= 400) break;
  }
  return out;
}

export interface SilenceOptions {
  /** 低于这个响度就算静音（dBFS），默认 -38 */
  thresholdDb?: number;
  /** 连续静音超过几秒才删，默认 0.35 */
  minSilence?: number;
  /** 两端各留一点，别把字头字尾削掉，默认 0.06 秒 */
  padding?: number;
  from?: number;
  to?: number;
}

/**
 * 静音段检测：按 20ms 一帧算 RMS，低于阈值的连续区间返回。
 * 两端各收 padding 秒，只删「确定没人说话」的那一段。
 */
export function detectSilence(buffer: AudioBuffer, opts: SilenceOptions = {}): { start: number; end: number }[] {
  const data = mono(buffer);
  const rate = buffer.sampleRate;
  const hop = Math.max(256, Math.round(rate * 0.02));
  const from = Math.max(0, opts.from ?? 0);
  const to = Math.min(buffer.duration, opts.to ?? buffer.duration);
  if (to - from < 0.2) return [];
  const threshold = Math.pow(10, (opts.thresholdDb ?? -38) / 20);
  const padding = Math.max(0, opts.padding ?? 0.06);
  const minSilence = Math.max(0.1, opts.minSilence ?? 0.35);
  const start = Math.floor((from * rate) / hop);
  const end = Math.min(Math.floor((to * rate) / hop), Math.floor(data.length / hop));
  const out: { start: number; end: number }[] = [];
  let quietFrom = -1;
  for (let f = start; f <= end; f++) {
    let sum = 0;
    if (f < end) {
      const base = f * hop;
      for (let i = 0; i < hop; i += 2) {
        const v = data[base + i] || 0;
        sum += v * v;
      }
    }
    const rms = f < end ? Math.sqrt(sum / Math.max(1, hop / 2)) : 0;
    const quiet = rms < threshold;
    if (quiet && quietFrom < 0) quietFrom = f;
    if (!quiet && quietFrom >= 0) {
      const s = (quietFrom * hop) / rate + padding;
      const e = (f * hop) / rate - padding;
      if (e - s >= minSilence) out.push({ start: Math.max(from, s), end: Math.min(to, e) });
      quietFrom = -1;
    }
  }
  if (quietFrom >= 0) {
    const s = (quietFrom * hop) / rate + padding;
    const e = Math.min(to, (end * hop) / rate) - padding;
    if (e - s >= minSilence) out.push({ start: Math.max(from, s), end: e });
  }
  return out;
}
