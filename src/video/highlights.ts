/**
 * 自动成片（高光剪辑）：扫素材库里的视频/图片，挑出最像「高光」的几段，拼成一条时间线。
 *
 * 打分只用本机能拿到的信号：
 *   - 画面变化：相邻采样帧的灰度差（动作、镜头运动）
 *   - 人物：中心区域的肤色占比——是颜色近似，不是人脸识别，侧脸、逆光、深色皮肤会偏低
 *   - 原声响度：素材波形峰值（相对同一份素材内的响度）
 *   - 节拍：波形能量的突然上升，和「按节拍打点」用的是同一种思路
 * 不传后端、不上传任何画面；分析完只留下分数，不保存采样帧。
 *
 * 生成结果是一份普通时间线：片段、转场、音量都能继续手改，按 Ctrl+Z 也能退回生成前。
 */
import type { MediaAsset, Track, TransitionKind } from "./types";
import { PEAK_BUCKETS } from "./types";
import { MAX_TRANSITION, clearSelection, makeClipBase, mutate, project, uid, ui } from "./project";
import { defaultAudioFx } from "./audio/chain";
import { seekTo, waitEvent } from "./analysis/video";

export type HighlightOrder = "source" | "score";

export interface HighlightOptions {
  /** 目标成片时长（秒） */
  targetSeconds: number;
  /** 每个镜头的目标时长（秒） */
  shotSeconds: number;
  /** 拼好的顺序：素材顺序，或按精彩程度从高到低 */
  order: HighlightOrder;
  /** 每分析一条素材前问一次；返回 true 就停下，已算出来的片段由调用方丢掉 */
  isCancelled?: () => boolean;
}

export interface HighlightProgress {
  index: number;
  total: number;
  name: string;
  phase: string;
}

export interface HighlightSegment {
  assetId: string;
  assetName: string;
  /** 素材里的入点（秒）；图片为 0 */
  sourceStart: number;
  duration: number;
  score: number;
  reasons: string[];
  image: boolean;
}

export interface HighlightPlan {
  segments: HighlightSegment[];
  seconds: number;
  /** 成功分析的素材数 */
  analyzed: number;
  /** 读不出画面/声音而跳过的素材数 */
  skipped: number;
  /** 有波形峰值、参与了响度打分的素材数 */
  withAudio: number;
}

export interface HighlightApplyOptions {
  transition?: TransitionKind;
  transitionSeconds?: number;
  /** 保留素材原声；关掉就静音，只留 BGM */
  keepOriginalAudio?: boolean;
  bgm?: MediaAsset | null;
  bgmVolume?: number;
  name?: string;
}

export interface HighlightCandidate {
  assetId: string;
  assetName: string;
  /** 素材库里的顺序，用来排「素材顺序」 */
  index: number;
  sourceStart: number;
  duration: number;
  score: number;
  reasons: string[];
  image: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const SAMPLE_WIDTH = 160;
const MAX_FRAMES = 240;

function previewUrl(asset: MediaAsset): string {
  return asset.proxyState === "ready" && asset.proxyUrl ? asset.proxyUrl : asset.url;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const i = clamp(Math.round((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[i];
}

/* ------------------------------------------------------------ 画面采样 */

interface FrameMetric {
  t: number;
  motion: number;
  skin: number;
  quality: number;
}

interface RawSample extends FrameMetric {
  audio: number;
  beat: number;
}

/** 肤色近似：常见 RGB 判据，只统计画面中心 70% 的区域 */
function skinRatio(data: Uint8ClampedArray, w: number, h: number): number {
  const x0 = Math.floor(w * 0.15);
  const x1 = Math.ceil(w * 0.85);
  const y0 = Math.floor(h * 0.1);
  const y1 = Math.ceil(h * 0.9);
  let hit = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      total++;
      if (r > 95 && g > 40 && b > 20 && r > g && r > b && r - Math.min(g, b) > 15 && Math.max(r, g, b) - Math.min(r, g, b) > 15) {
        hit++;
      }
    }
  }
  return total ? hit / total : 0;
}

function qualityOf(gray: Float32Array): number {
  let sum = 0;
  for (const v of gray) sum += v;
  const mean = sum / Math.max(1, gray.length);
  let variance = 0;
  for (const v of gray) variance += (v - mean) * (v - mean);
  const std = Math.sqrt(variance / Math.max(1, gray.length));
  // 太黑、太亮或一片平的画面都压分：那是废镜头，再「响」也不该当高光
  const brightness = clamp(1 - Math.abs(mean - 128) / 150, 0, 1);
  return clamp(std / 52, 0, 1) * brightness;
}

function frameTime(duration: number): number[] {
  const span = Math.max(0.1, duration - 0.05);
  const step = Math.max(0.35, span / MAX_FRAMES);
  const out: number[] = [];
  for (let t = 0; t < span; t += step) out.push(t);
  if (out.length < 2) out.push(span * 0.5);
  return out;
}

/** 抽帧并算动作、肤色、清晰度；失败抛错，由上层记成跳过 */
async function sampleVideoFrames(asset: MediaAsset): Promise<FrameMetric[]> {
  const url = previewUrl(asset);
  if (!url) throw new Error("没有可读的画面地址");
  const el = document.createElement("video");
  el.preload = "auto";
  el.muted = true;
  el.crossOrigin = "anonymous";
  el.src = url;
  const out: FrameMetric[] = [];
  const canvas = document.createElement("canvas");
  try {
    await waitEvent(el, "loadeddata");
    const vw = el.videoWidth;
    const vh = el.videoHeight;
    if (!vw || !vh) throw new Error("读不出画面尺寸");
    const w = SAMPLE_WIDTH;
    const h = Math.max(2, Math.round((vh / vw) * SAMPLE_WIDTH));
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("建不出分析画布");
    let prev: Float32Array | null = null;
    for (const t of frameTime(asset.duration)) {
      await seekTo(el, Math.max(0, Math.min(t, Math.max(0, (el.duration || asset.duration) - 0.04))));
      ctx.drawImage(el, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      const d = img.data;
      const gray = new Float32Array(w * h);
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        gray[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      }
      let motion = 0;
      if (prev) {
        let sum = 0;
        for (let i = 0; i < gray.length; i++) sum += Math.abs(gray[i] - prev[i]);
        motion = sum / Math.max(1, gray.length);
      }
      out.push({ t, motion, skin: skinRatio(d, w, h), quality: qualityOf(gray) });
      prev = gray;
    }
  } finally {
    el.removeAttribute("src");
    el.load();
  }
  return out;
}

async function sampleImage(asset: MediaAsset): Promise<FrameMetric> {
  const src = asset.url || asset.thumb;
  if (!src) throw new Error("没有可读的图片地址");
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = src;
  if (img.decode) await img.decode();
  else
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("图片解不出来"));
    });
  const w = SAMPLE_WIDTH;
  const h = Math.max(2, Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * SAMPLE_WIDTH));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("建不出分析画布");
  ctx.drawImage(img, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    gray[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  }
  return { t: 0, motion: 0, skin: skinRatio(d, w, h), quality: qualityOf(gray) };
}

/* ------------------------------------------------------------ 声音：用现成的波形峰值 */

/** 素材波形（导入时已经算好）→ 每个时间点的响度；还没算出来就返回空 */
function peaksOf(asset: MediaAsset): number[] {
  return asset.peaks?.length === PEAK_BUCKETS ? asset.peaks : asset.peaks?.length ? asset.peaks : [];
}

function audioAt(peaks: number[], duration: number, t: number): number {
  if (!peaks.length || duration <= 0) return 0;
  const bucket = duration / peaks.length;
  const from = Math.floor(t / bucket);
  const to = Math.min(peaks.length, Math.ceil((t + 0.5) / bucket));
  if (to <= from) return peaks[clamp(from, 0, peaks.length - 1)] ?? 0;
  let sum = 0;
  for (let i = from; i < to; i++) sum += peaks[i] ?? 0;
  return sum / (to - from);
}

/** 波形峰值上的节拍：能量突然上涨的局部尖峰，去掉太密的 */
export function beatsFromPeaks(peaks: number[], duration: number, minGap = 0.25): number[] {
  if (peaks.length < 8 || duration <= 0) return [];
  const bucket = duration / peaks.length;
  const flux = peaks.map((v, i) => (i === 0 ? 0 : Math.max(0, v - peaks[i - 1])));
  const mean = flux.reduce((a, b) => a + b, 0) / flux.length;
  const std = Math.sqrt(flux.reduce((a, b) => a + (b - mean) * (b - mean), 0) / flux.length);
  const threshold = mean + 1.1 * Math.max(0.01, std);
  const gap = Math.max(1, Math.round(minGap / bucket));
  const out: number[] = [];
  let last = -Infinity;
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] < threshold) continue;
    if (flux[i] < flux[i - 1] || flux[i] < flux[i + 1]) continue;
    if (i - last < gap) continue;
    last = i;
    out.push(i * bucket);
    if (out.length >= 600) break;
  }
  return out;
}

function beatProximity(beats: number[], t: number): number {
  if (!beats.length) return 0;
  let best = Infinity;
  for (const b of beats) {
    const d = Math.abs(b - t);
    if (d < best) best = d;
    if (b > t + 1) break;
  }
  return clamp(1 - best / 0.35, 0, 1);
}

/* ------------------------------------------------------------ 打分 */

interface ScoredSample extends RawSample {
  motionN: number;
  skinN: number;
  audioN: number;
  beatN: number;
  score: number;
}

function scoreSamples(raw: RawSample[], withAudio: boolean): ScoredSample[] {
  const motionRef = Math.max(2.5, percentile(raw.map((s) => s.motion), 0.9));
  const audioRef = Math.max(0.02, percentile(raw.map((s) => s.audio), 0.9));
  return raw.map((s) => {
    const motionN = clamp(s.motion / motionRef, 0, 1);
    const skinN = clamp(s.skin / 0.22, 0, 1);
    const audioN = clamp(s.audio / audioRef, 0, 1);
    const beatN = clamp(s.beat, 0, 1);
    const qualityN = clamp(s.quality, 0, 1);
    const score = withAudio
      ? 0.3 * motionN + 0.2 * skinN + 0.15 * qualityN + 0.25 * audioN + 0.1 * beatN
      : 0.45 * motionN + 0.3 * skinN + 0.25 * qualityN;
    return { ...s, motionN, skinN, audioN, beatN, score };
  });
}

/** 一段镜头的主要亮点；只写真的算出来的信号，不编原因 */
function reasonsOf(hit: ScoredSample[], image: boolean): string[] {
  if (image) return ["静帧"];
  if (!hit.length) return ["画面"];
  const avg = (k: "motionN" | "skinN" | "audioN" | "beatN" | "quality") =>
    hit.reduce((a, s) => a + s[k], 0) / hit.length;
  const parts: { name: string; v: number }[] = [
    { name: "人物", v: avg("skinN") },
    { name: "动作", v: avg("motionN") },
    { name: "声音", v: avg("audioN") },
    { name: "卡点", v: avg("beatN") },
  ];
  parts.sort((a, b) => b.v - a.v);
  const out = parts.filter((p) => p.v >= 0.45).map((p) => p.name);
  if (!out.length) return ["画面"];
  return out.slice(0, 2);
}

/* ------------------------------------------------------------ 选段 */

function windowOf(samples: ScoredSample[], start: number, duration: number): ScoredSample[] {
  const inside = samples.filter((s) => s.t >= start && s.t < start + duration);
  if (inside.length) return inside;
  // 采样稀疏时（很长的素材）拿最近的一帧顶上，别让这一段变成 0 分
  let best: ScoredSample | null = null;
  let dist = Infinity;
  for (const s of samples) {
    const d = Math.abs(s.t - (start + duration / 2));
    if (d < dist) {
      dist = d;
      best = s;
    }
  }
  return best ? [best] : [];
}

function candidatesFor(asset: MediaAsset, index: number, samples: ScoredSample[], shotSeconds: number, tailMargin: number): HighlightCandidate[] {
  const duration = Math.max(0.1, asset.duration || 0);
  const shot = Math.min(shotSeconds, Math.max(0.6, duration - tailMargin));
  const maxStart = Math.max(0, duration - shot - tailMargin);
  const step = maxStart > 0 ? Math.max(0.4, Math.min(2, maxStart / 90)) : 1;
  const starts: number[] = [];
  for (let s = 0; s <= maxStart + 0.001; s += step) starts.push(Math.min(s, maxStart));
  if (!starts.length) starts.push(0);
  const out: HighlightCandidate[] = [];
  for (const start of starts) {
    const hit = windowOf(samples, start, shot);
    if (!hit.length) continue;
    const score = hit.reduce((a, s) => a + s.score, 0) / hit.length;
    out.push({
      assetId: asset.id,
      assetName: asset.name,
      index,
      sourceStart: start,
      duration: shot,
      score,
      reasons: reasonsOf(hit, false),
      image: false,
    });
  }
  return out;
}

function overlaps(a: HighlightCandidate, b: HighlightCandidate): boolean {
  return a.assetId === b.assetId && a.sourceStart < b.sourceStart + b.duration - 0.05 && a.sourceStart + a.duration > b.sourceStart + 0.05;
}

/**
 * 从候选里挑镜头：先按分数从高到低，每条素材有配额，保证不是全片只剪一条素材；
 * 不够目标时长再放开配额补满。同一条素材里重叠的窗口不要（会重复演同一段）。
 */
export function pickSegments(candidates: HighlightCandidate[], shotCount: number, order: HighlightOrder): HighlightSegment[] {
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  const assetCount = new Set(sorted.map((c) => c.assetId)).size;
  const cap = Math.max(1, Math.ceil((shotCount / Math.max(1, assetCount)) * 1.6));
  const picked: HighlightCandidate[] = [];
  const per = new Map<string, number>();
  const take = (c: HighlightCandidate) => {
    picked.push(c);
    per.set(c.assetId, (per.get(c.assetId) ?? 0) + 1);
  };
  for (const c of sorted) {
    if (picked.length >= shotCount) break;
    if ((per.get(c.assetId) ?? 0) >= cap) continue;
    if (picked.some((p) => overlaps(p, c))) continue;
    take(c);
  }
  for (const c of sorted) {
    if (picked.length >= shotCount) break;
    if (picked.some((p) => overlaps(p, c))) continue;
    take(c);
  }
  const ordered =
    order === "score"
      ? picked
      : [...picked].sort((a, b) => a.index - b.index || a.sourceStart - b.sourceStart || a.score - b.score);
  return ordered.map((c) => ({
    assetId: c.assetId,
    assetName: c.assetName,
    sourceStart: c.sourceStart,
    duration: c.duration,
    score: c.score,
    reasons: c.reasons,
    image: c.image,
  }));
}

/* ------------------------------------------------------------ 主流程 */

async function analyzeAsset(asset: MediaAsset, index: number, shotSeconds: number, tailMargin: number): Promise<HighlightCandidate[]> {
  if (asset.kind === "image") {
    const m = await sampleImage(asset);
    const [s] = scoreSamples([{ ...m, audio: 0, beat: 0 }], false);
    return [
      {
        assetId: asset.id,
        assetName: asset.name,
        index,
        sourceStart: 0,
        duration: Math.max(0.6, shotSeconds),
        score: s.score,
        reasons: ["静帧"],
        image: true,
      },
    ];
  }
  if (asset.kind !== "video") return [];
  const frames = await sampleVideoFrames(asset);
  if (!frames.length) throw new Error("没抽到可用画面");
  const peaks = peaksOf(asset);
  const beats = beatsFromPeaks(peaks, asset.duration);
  const raw: RawSample[] = frames.map((f) => ({
    ...f,
    audio: audioAt(peaks, asset.duration, f.t),
    beat: beatProximity(beats, f.t),
  }));
  const samples = scoreSamples(raw, peaks.length > 0);
  return candidatesFor(asset, index, samples, shotSeconds, tailMargin);
}

export async function planHighlights(
  pool: MediaAsset[],
  opts: HighlightOptions,
  onProgress?: (p: HighlightProgress) => void
): Promise<HighlightPlan> {
  const images = pool.filter((a) => a.kind === "image");
  const videos = pool.filter((a) => a.kind === "video" && (a.url || a.proxyUrl));
  const list = [...videos, ...images];
  const shotSeconds = Math.max(0.6, opts.shotSeconds || 2.5);
  const tailMargin = Math.min(0.35, shotSeconds * 0.12);
  const candidates: HighlightCandidate[] = [];
  let analyzed = 0;
  let skipped = 0;
  let withAudio = 0;
  for (let i = 0; i < list.length; i++) {
    if (opts.isCancelled?.()) break;
    const asset = list[i];
    onProgress?.({ index: i + 1, total: list.length, name: asset.name, phase: asset.kind === "image" ? "读图" : "抽帧与打分" });
    try {
      const made = await analyzeAsset(asset, pool.indexOf(asset), shotSeconds, tailMargin);
      if (!made.length) {
        skipped++;
        continue;
      }
      candidates.push(...made);
      analyzed++;
      if (asset.kind === "video" && peaksOf(asset).length) withAudio++;
    } catch {
      skipped++;
    }
  }
  const shotCount = Math.max(1, Math.round(Math.max(0.6, opts.targetSeconds) / shotSeconds));
  const segments = pickSegments(candidates, shotCount, opts.order);
  // 末段超出目标时长就收一点；一段都没有时交由界面报错
  let seconds = segments.reduce((a, s) => a + s.duration, 0);
  if (segments.length && seconds > opts.targetSeconds) {
    const last = segments[segments.length - 1];
    const keep = Math.max(0.6, last.duration - (seconds - opts.targetSeconds));
    last.duration = keep;
    seconds = segments.reduce((a, s) => a + s.duration, 0);
  }
  return { segments, seconds, analyzed, skipped, withAudio };
}

/* ------------------------------------------------------------ 落成时间线 */

function emptyTrack(kind: "video" | "audio" | "text", name: string): Track {
  return { id: uid("trk"), kind, name, muted: false, hidden: false, locked: false, volume: 1, pan: 0, solo: false, audioFx: defaultAudioFx(), clips: [] };
}

/**
 * 把方案铺成一条新时间线：一段接一段、转场挂在后一段的入点上。
 * 走 mutate，所以生成本身是一步可撤销的编辑，不会把之前的工程冲掉。
 */
export function applyHighlightPlan(plan: HighlightPlan, opts: HighlightApplyOptions = {}): void {
  if (!plan.segments.length) throw new Error("没有可用的高光片段");
  const total = plan.seconds;
  const keepAudio = opts.keepOriginalAudio !== false;
  mutate(() => {
    project.tracks = [];
    const videoTrack = emptyTrack("video", "视频 1");
    const audioTrack = emptyTrack("audio", "音频 1");
    const textTrack = emptyTrack("text", "文字 1");
    project.tracks.push(videoTrack, audioTrack, textTrack);
    project.compounds = [];
    project.markers = [];
    let at = 0;
    for (let i = 0; i < plan.segments.length; i++) {
      const seg = plan.segments[i];
      const clip = makeClipBase("video", videoTrack.id);
      clip.assetId = seg.assetId;
      clip.start = at;
      clip.duration = seg.duration;
      clip.sourceIn = seg.sourceStart;
      clip.volume = keepAudio ? 1 : 0;
      if (i > 0 && opts.transition && opts.transition !== "none") {
        clip.transition = { type: opts.transition, duration: clamp(opts.transitionSeconds ?? 0.6, 0.1, MAX_TRANSITION) };
      }
      videoTrack.clips.push(clip);
      at += seg.duration;
    }
    if (opts.bgm) {
      const bed = opts.bgm;
      const bedSec = Math.max(0.1, bed.duration || total);
      let from = 0;
      while (from < total - 0.05) {
        const len = Math.min(bedSec, total - from);
        const clip = makeClipBase("audio", audioTrack.id);
        clip.assetId = bed.id;
        clip.start = from;
        clip.duration = len;
        clip.volume = clamp(opts.bgmVolume ?? 0.35, 0, 2);
        if (from === 0) clip.fadeIn = Math.min(1, len / 3);
        if (from + len >= total - 0.05) clip.fadeOut = Math.min(2, len / 3);
        audioTrack.clips.push(clip);
        from += len;
      }
    }
    const base = (opts.name || project.name || "剪辑").replace(/\s*·\s*高光.*$/, "");
    project.name = `${base} · 高光`;
  });
  ui.playhead = 0;
  ui.inPoint = -1;
  ui.outPoint = -1;
  clearSelection();
}

/** 素材库排序用；导出给界面算「分析范围」提示 */
export const highlightSourcePool = (list: { kind: string }[]): { videos: number; images: number } => ({
  videos: list.filter((a) => a.kind === "video").length,
  images: list.filter((a) => a.kind === "image").length,
});
