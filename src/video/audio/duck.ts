/**
 * 音频 ducking（闪避）：有人声时把音乐压下去，人声过去再慢慢回来。
 *
 * 单独一个文件是为了避开循环依赖：project.ts 不 import 素材库（library.ts 反过来要读工程），
 * 而判断「这段有没有声音」得看素材元信息，所以只能放在引擎/导出这一侧算。
 *
 * 人声区间取所有「有声音、没静音」的视频/音频片段，复合片段内部的按外层起点平移。
 * 只在音频轨上压：视频原声也是人声的一部分，不该压它自己。
 */
import { compoundById, project } from "../project";
import type { Project } from "../types";
import { assetById } from "../media/library";

export interface VoiceRange {
  start: number;
  end: number;
}

/** 扫一遍工程，列出所有人声区间（秒，时间线坐标）；proj 给后台导出用的工程快照 */
export function voiceRanges(proj: Project = project): VoiceRange[] {
  const out: VoiceRange[] = [];
  /** win：复合片段在时间线上露出的区间，被裁掉的部分不算人声 */
  const walk = (tracks: Project["tracks"], offset: number, win?: { start: number; end: number }) => {
    for (const track of tracks) {
      if (track.kind === "text" || track.muted || track.hidden) continue;
      for (const clip of track.clips) {
        if (clip.compoundId) {
          const comp = compoundById(clip.compoundId, proj);
          if (!comp) continue;
          const abs = offset + clip.start;
          const childWin = {
            start: Math.max(win?.start ?? -Infinity, abs),
            end: Math.min(win?.end ?? Infinity, abs + clip.duration),
          };
          if (childWin.end > childWin.start) walk(comp.tracks, abs - clip.sourceIn, childWin);
          continue;
        }
        if (!clip.assetId) continue;
        const asset = assetById(clip.assetId);
        if (!asset?.hasAudio) continue;
        if (clip.volume <= 0.001) continue;
        const absStart = offset + clip.start;
        const start = win ? Math.max(absStart, win.start) : absStart;
        const end = win ? Math.min(absStart + clip.duration, win.end) : absStart + clip.duration;
        if (end - start > 0.02) out.push({ start, end });
      }
    }
  };
  walk(proj.tracks, 0);
  return out;
}

/**
 * time 这一刻音乐要被压到多少倍（1 = 不压）。
 * 人声区间内压到 1 - amount；区间前后 ramp 秒内线性回升，避免一进一出两个硬拐点。
 */
export function duckFactorAt(time: number, ranges: VoiceRange[] = voiceRanges(), proj: Project = project): number {
  const duck = proj.ducking;
  if (!duck.enabled || !ranges.length) return 1;
  const ramp = Math.max(0.02, duck.ramp);
  let weight = 0;
  for (const r of ranges) {
    if (time >= r.start && time <= r.end) {
      weight = 1;
      break;
    }
    const dist = time < r.start ? r.start - time : time - r.end;
    if (dist < ramp) weight = Math.max(weight, 1 - dist / ramp);
  }
  return 1 - duck.amount * weight;
}
