/**
 * 按波形对齐（多机位 / 双麦对录）。
 *
 * 素材缩放图时已经沿整段时长抽过 600 个峰值，这里不再解码音频：把每个片段用到的那段峰值
 * 重采样到相同的 100Hz，再拿参考片段和它做归一化互相关，取相关性最高的时移。
 * 静音的片段直接跳过并计数，不会把它瞎挪到某个位置。
 */
import { assetById } from "../media/library";
import { findClip, mutate, project, selectedClips, sourceTimeAt } from "../project";
import { type Clip, type MediaAsset } from "../types";

const RATE = 100;
const MAX_LAG = 5;

export interface AlignResult {
  moved: number;
  skipped: number;
  offset: number;
  reason?: string;
}

export interface WaveformAlignment extends AlignResult {
  moves: { clip: Clip; start: number }[];
}

function usable(clip: Clip): boolean {
  const found = findClip(clip.id);
  const asset = clip.assetId ? assetById(clip.assetId) : undefined;
  return !!found && !found.track.locked && !clip.freeze && !clip.reverse && !clip.audioDetached &&
    !!asset && asset.hasAudio && asset.peaks.length > 0 && asset.duration > 0 && clip.duration > 0;
}

function sampleClip(clip: Clip): number[] {
  const asset: MediaAsset | undefined = clip.assetId ? assetById(clip.assetId) : undefined;
  if (!asset || asset.peaks.length < 2) return [];
  const bucketSec = asset.duration / asset.peaks.length;
  if (!(bucketSec > 0)) return [];
  const count = Math.max(2, Math.round(clip.duration * RATE));
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const local = clip.duration * (i / (count - 1));
    const srcTime = Math.max(0, Math.min(asset.duration, sourceTimeAt(clip, local)));
    const pos = srcTime / bucketSec;
    const i0 = Math.max(0, Math.min(asset.peaks.length - 1, Math.floor(pos)));
    const i1 = Math.min(asset.peaks.length - 1, i0 + 1);
    const f = Math.max(0, Math.min(1, pos - i0));
    out[i] = asset.peaks[i0] * (1 - f) + asset.peaks[i1] * f;
  }
  return out;
}

function energy(arr: number[]): number {
  let sum = 0;
  for (const v of arr) sum += v * v;
  return sum;
}

function bestLag(ref: number[], cand: number[]): number | null {
  const maxLag = Math.min(MAX_LAG * RATE, Math.max(ref.length, cand.length) - 2);
  const minOverlap = Math.min(1.5 * RATE, Math.min(ref.length, cand.length) / 2);
  let best = -Infinity;
  let bestLag = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const start = Math.max(0, lag);
    const end = Math.min(ref.length, cand.length + lag);
    if (end - start < minOverlap) continue;
    let dot = 0;
    let ra = 0;
    let ca = 0;
    for (let i = start; i < end; i++) {
      const a = ref[i];
      const b = cand[i - lag];
      dot += a * b;
      ra += a * a;
      ca += b * b;
    }
    if (ra < 1e-6 || ca < 1e-6) continue;
    const score = dot / Math.sqrt(ra * ca);
    if (score > best + 1e-6 || (Math.abs(score - best) <= 1e-6 && Math.abs(lag) < Math.abs(bestLag))) {
      best = score;
      bestLag = lag;
    }
  }
  return Number.isFinite(best) ? bestLag / RATE : null;
}

export function planWaveformAlignment(clips: Clip[]): WaveformAlignment {
  if (clips.length < 2) return { moved: 0, skipped: 0, offset: 0, moves: [], reason: "至少选两段带声音的素材" };
  const ready = clips.filter(usable);
  const skipped = clips.length - ready.length;
  if (ready.length < 2) {
    return { moved: 0, skipped, offset: 0, moves: [], reason: "选中的片段里凑不出两段可对齐的有声素材" };
  }
  const ordered = [...ready].sort((a, b) => a.start - b.start);
  const ref = ordered[0];
  const refSamples = sampleClip(ref);
  if (refSamples.length < RATE || energy(refSamples) < 1e-4) {
    return { moved: 0, skipped, offset: 0, moves: [], reason: "参考片段是静音的，认不出对位点" };
  }
  const moves: WaveformAlignment["moves"] = [];
  let total = 0;
  for (const clip of ordered.slice(1)) {
    const cand = sampleClip(clip);
    if (cand.length < RATE || energy(cand) < 1e-4) continue;
    const lag = bestLag(refSamples, cand);
    if (lag === null || Math.abs(lag) < 0.02) continue;
    const start = Math.max(0, clip.start + lag);
    const delta = start - clip.start;
    if (Math.abs(delta) < 0.005) continue;
    moves.push({ clip, start });
    total += delta;
  }
  if (!moves.length) return { moved: 0, skipped, offset: 0, moves, reason: "波形已经对齐，没有需要挪的片段" };
  return { moved: moves.length, skipped, offset: total / moves.length, moves };
}

function applyAlignment(moves: WaveformAlignment["moves"]) {
  for (const move of moves) {
    const found = findClip(move.clip.id);
    if (!found || found.track.locked) continue;
    found.clip.start = move.start;
  }
  for (const track of project.tracks) track.clips.sort((a, b) => a.start - b.start);
}

export function alignClipsByWaveform(clips: Clip[]): AlignResult {
  const plan = planWaveformAlignment(clips);
  if (plan.moves.length) mutate(() => applyAlignment(plan.moves));
  const { moves: _moves, ...result } = plan;
  return result;
}

export function alignSelectedByWaveform(): AlignResult {
  return alignClipsByWaveform(selectedClips.value.filter((c) => c.kind !== "text"));
}
