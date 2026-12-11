/**
 * 拼 ffmpeg 的命令行。
 *
 * 输入只有两类：
 *   0 号是管道里的 H.264 裸流（前端 WebCodecs 编好的画面）；
 *   1 号往后是各个源文件，只取它们的音轨。
 * 声音全部交给 ffmpeg 从源文件混（atempo 变速、volume 音量/包络/ducking、afade 淡入淡出、
 * adelay 摆到时间线位置，最后 amix 混成一条），画面 `-c:v copy` 直接封装不再转码。
 * 这样画质只经过一次编码，声音也不受前端播放设备的影响。
 *
 * 速度曲线在导出里切成小段，每段一个 atempo，再按时间线摆回去：
 * atempo 本身是全段一致的，切片越细越接近预览里的逐帧变速。
 * 倒放片段整段不出声（和预览一致），因为 ffmpeg 的源读取也是正向的。
 */
import { assetById } from "../media/library";
import { curveValue } from "../curve";
import { averageSpeed, compoundById, gainAt, multicamActiveRanges, project, seamFades, sourceOffset } from "../project";
import { duckFactorAt, voiceRanges, type VoiceRange } from "../audio/duck";
import {
  ffmpegPanFilter,
  ffmpegPostFilters,
  ffmpegPreFilters,
  resolveAudioFx,
  type ResolvedAudioFx,
} from "../audio/chain";
import { AUDIO_BITRATE, GIF_FPS, GIF_MAX_SIDE, voiceById, type AudioExportFormat } from "../presets";
import type { Clip, Compound, MediaAsset, Project, Track } from "../types";

export type AudioAssetResolver = (id: string) => MediaAsset | undefined;
export type AudioAssetSource = readonly MediaAsset[] | AudioAssetResolver;

export interface AudioSegment {
  /** 采集时使用的素材 id；老的调用方可以只给 path */
  assetId?: string;
  path: string;
  /** 源里的入点（秒） */
  sourceIn: number;
  /** 源里要取的长度（秒）= 片段占用的素材长度（曲线按积分算） */
  sourceSpan: number;
  /** 时间线上的位置与长度（秒） */
  timelineStart: number;
  timelineSpan: number;
  /** 静态音量（片段音量 × 外层复合片段继承下来的音量） */
  volume: number;
  /** 音量包络（归一化 x 已换成秒，值已乘上静态音量）；空数组表示匀速 */
  gain: { t: number; v: number }[];
  fadeIn: number;
  fadeOut: number;
  /** 这一段的倍速（atempo 用）；速度曲线会被切成多段，每段一个值 */
  speed: number;
  /** 音频轨片段才吃 ducking（复合片段里的音乐也算） */
  duck: boolean;
  /** 轨道 + 片段合并后的处理链（降噪 / EQ / 压缩限幅 / 响度归一化），与预览共用 */
  fx: ResolvedAudioFx;
  /** 轨道声像 -1（全左）~1（全右）；0 = 居中 */
  pan: number;
  /** 变声预设 id（见 VOICES）；空串 = 原声，只改音高不改时长 */
  voice: string;
}

export interface ExportSpec {
  outPath: string;
  fps: number;
  width: number;
  height: number;
  /** 导出范围起点：片段时间是时间线绝对时间，adelay 摆放时减掉它 */
  rangeStart?: number;
}

const f3 = (n: number) => (Number.isFinite(n) ? Math.max(0, n).toFixed(3) : "0");

/** 非法速度回原速；下限沿用既有 atempo 切片约束，上限按当前调用场景约束。 */
function safeSpeed(speed: number, max = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(speed) || speed <= 0) return 1;
  return Math.max(0.0625, Math.min(max, speed));
}

function assetFrom(source: AudioAssetSource, id: string): MediaAsset | undefined {
  return typeof source === "function" ? source(id) : source.find((a) => a.id === id);
}

/**
 * 变速用的 atempo 链：单个 atempo 只认 0.5~100，慢放要串好几个。
 * 例如 0.25 → atempo=0.5,atempo=0.5；超过 100 的嵌套复合速度继续拆链。
 */
export function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = safeSpeed(speed);
  if (Math.abs(s - 1) < 0.001) return out;
  while (s < 0.5) {
    out.push("atempo=0.5");
    s /= 0.5;
  }
  while (s > 100) {
    out.push("atempo=100");
    s /= 100;
  }
  out.push(`atempo=${s.toFixed(4)}`);
  return out;
}

/**
 * 把一串 (秒, 倍率) 点写成 ffmpeg 的逐帧音量表达式。
 * 两端按住最近的点，中间线性插值：曲线编辑器和导出用的是同一条折线。
 */
export function gainExpr(points: { t: number; v: number }[], fallback = 1): string {
  if (!points.length) return Math.max(0, fallback).toFixed(5);
  const last = points[points.length - 1];
  let expr = Math.max(0, last.v).toFixed(5);
  for (let i = points.length - 1; i > 0; i--) {
    const a = points[i - 1];
    const b = points[i];
    const span = Math.max(0.001, b.t - a.t);
    const k = (b.v - a.v) / span;
    const seg = `${a.v.toFixed(5)}+(${k.toFixed(5)})*(t-${a.t.toFixed(3)})`;
    expr = `if(lt(t,${b.t.toFixed(3)}),${seg},${expr})`;
  }
  const first = points[0];
  if (first.t > 0.001) expr = `if(lt(t,${first.t.toFixed(3)}),${Math.max(0, first.v).toFixed(5)},${expr})`;
  return expr;
}

/**
 * ducking 的包络：取所有人声区间前后 R 秒的拐点，在这里采一次值再连成折线。
 * 人声通常不重叠，拐点之间就是直线；真叠在一起时也只是近似，听感上差别很小。
 */
function duckPoints(ranges: VoiceRange[], limit: number, proj: Project): { t: number; v: number }[] {
  const ramp = Math.max(0.02, proj.ducking.ramp);
  const times = new Set<number>([0]);
  for (const r of ranges) {
    times.add(Math.max(0, r.start - ramp));
    times.add(Math.max(0, r.start));
    times.add(Math.max(0, r.end));
    times.add(Math.min(limit, r.end + ramp));
  }
  const sorted = [...times].filter((t) => t <= limit).sort((a, b) => a - b);
  return sorted.slice(0, 600).map((t) => ({ t, v: duckFactorAt(t, ranges, proj) }));
}

/** 线性插值取样：导出范围从片段中间切进去时，包络要接着切点那一刻的值往下走 */
function samplePoints(points: { t: number; v: number }[], t: number, fallback: number): number {
  if (!points.length) return fallback;
  if (t <= points[0].t) return points[0].v;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (t <= b.t) {
      const span = Math.max(0.001, b.t - a.t);
      return a.v + (b.v - a.v) * Math.max(0, Math.min(1, (t - a.t) / span));
    }
  }
  return points[points.length - 1].v;
}

/** 按导出范围切一段音频：入点/长度/包络/淡入淡出跟着往下挪 */
function sliceSegment(seg: AudioSegment, range: { start: number; end: number }): AudioSegment | null {
  const segEnd = seg.timelineStart + seg.timelineSpan;
  const start = Math.max(seg.timelineStart, range.start);
  const end = Math.min(segEnd, range.end);
  const visible = end - start;
  if (visible <= 0.02) return null;
  const head = start - seg.timelineStart;
  const tail = segEnd - end;
  const gain = seg.gain.length
    ? [
        { t: 0, v: samplePoints(seg.gain, head, 0) },
        ...seg.gain
          .filter((p) => p.t > head + 0.001 && p.t < head + visible - 0.001)
          .map((p) => ({ t: p.t - head, v: p.v })),
        { t: visible, v: samplePoints(seg.gain, head + visible, 0) },
      ]
    : [];
  return {
    ...seg,
    sourceIn: seg.sourceIn + head * seg.speed,
    sourceSpan: Math.max(0.01, seg.sourceSpan - (head + tail) * seg.speed),
    timelineStart: start,
    timelineSpan: visible,
    gain,
    fadeIn: Math.max(0, seg.fadeIn - head),
    fadeOut: Math.max(0, seg.fadeOut - tail),
  };
}

/**
 * 速度曲线按时间切片：每片一个 atempo。atempo 只认整段一个倍率，
 * 所以把曲线切成 0.25~0.5 秒的小段，段内取中点倍率，拼起来就是一条逐帧变速的近似。
 * 关键帧位置一定落切点（曲线拐弯不能糊掉），总段数封顶，免得命令行长到离谱。
 */
const SPEED_SLICE_MIN = 0.12;
const SPEED_SLICE_LIMIT = 64;

function speedPieces(clip: Clip, from: number, to: number): { start: number; end: number; speed: number }[] {
  const span = to - from;
  if (span < 0.001) return [];
  const base = safeSpeed(clip.speed, 100);
  const keys = clip.speedKeys;
  // 没有曲线，或曲线基本是平的：一段就够，不用拆
  if (!keys?.length || Math.max(...keys.map((p) => p.v)) - Math.min(...keys.map((p) => p.v)) < 0.005) {
    return [{ start: from, end: to, speed: safeSpeed(averageSpeed(clip), 100) }];
  }
  const duration = Math.max(0.001, clip.duration);
  const step = Math.max(0.25, span / 40);
  const cuts: number[] = [from];
  const add = (t: number) => {
    if (cuts.length >= SPEED_SLICE_LIMIT) return;
    if (t <= from + SPEED_SLICE_MIN || t >= to - SPEED_SLICE_MIN) return;
    if (t - cuts[cuts.length - 1] < SPEED_SLICE_MIN) return;
    cuts.push(t);
  };
  const keyCuts = keys
    .map((p) => p.x * duration)
    .filter((t) => t > from && t < to)
    .sort((a, b) => a - b);
  let grid = from + step;
  for (const k of keyCuts) {
    while (grid < k - SPEED_SLICE_MIN && cuts.length < SPEED_SLICE_LIMIT) {
      add(grid);
      grid += step;
    }
    add(k);
    grid = Math.max(grid, k + step);
  }
  while (grid < to - SPEED_SLICE_MIN && cuts.length < SPEED_SLICE_LIMIT) {
    add(grid);
    grid += step;
  }
  cuts.push(to);
  const out: { start: number; end: number; speed: number }[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i];
    const b = cuts[i + 1];
    if (b - a < 0.001) continue;
    const x = Math.max(0, Math.min(1, (a + b) / 2 / duration));
    out.push({ start: a, end: b, speed: safeSpeed(curveValue(keys, x, base), 100) });
  }
  return out;
}

/** 复合片段自己的音量包络 × 淡入淡出，在它自己的时间轴上取值 */
function compoundEnvAt(clip: Clip, local: number): number {
  const x = clip.duration > 0 ? Math.max(0, Math.min(1, local / clip.duration)) : 0;
  const gain = clip.gainKeys?.length ? Math.max(0, Math.min(2, curveValue(clip.gainKeys, x, 1))) : 1;
  let fade = 1;
  if (clip.fadeIn > 0 && local < clip.fadeIn) fade *= Math.max(0, local / clip.fadeIn);
  const toEnd = clip.duration - local;
  if (clip.fadeOut > 0 && toEnd < clip.fadeOut) fade *= Math.max(0, Math.min(1, toEnd / clip.fadeOut));
  return Math.max(0, gain * fade);
}

/**
 * 把复合片段的包络乘进内部片段的包络：两段折线之间在拐点处对齐采样，
 * 内部自己的包络和淡入淡出照旧，外层再乘一个系数。没有外层包络就原样返回。
 */
function applyCompoundEnvelope(seg: AudioSegment, clip: Clip, localStart: number) {
  const hasEnv = (clip.gainKeys?.length ?? 0) > 0 || clip.fadeIn > 0.001 || clip.fadeOut > 0.001;
  if (!hasEnv) return;
  const span = Math.max(0.001, seg.timelineSpan);
  const times = new Set<number>([0, span]);
  for (const p of seg.gain) if (p.t > 0.001 && p.t < span - 0.001) times.add(p.t);
  for (const p of clip.gainKeys ?? []) {
    const t = p.x * clip.duration - localStart;
    if (t > 0.001 && t < span - 0.001) times.add(t);
  }
  for (const t of [clip.fadeIn, clip.duration - clip.fadeOut, clip.duration]) {
    const rel = t - localStart;
    if (rel > 0.001 && rel < span - 0.001) times.add(rel);
  }
  const sorted = [...times].sort((a, b) => a - b).slice(0, 120);
  const hasInner = seg.gain.length > 0;
  const staticVol = seg.volume;
  seg.gain = sorted.map((t) => {
    const inner = hasInner ? samplePoints(seg.gain, t, 0) : staticVol;
    return { t, v: Math.max(0, inner * compoundEnvAt(clip, localStart + t)) };
  });
  // 包络里已经带上了静态音量，别在 volume 滤镜里再乘一遍
  seg.volume = 1;
}

/**
 * 工程里所有该出声的片段；没路径的（浏览器调试、素材断链）与静音的直接不收。
 * range 是导出范围（时间线绝对秒）：只保留相交的部分，并裁掉范围外那一截。
 * assetSource 默认兼容旧的全局素材库；后台导出必须传入队列/引擎的素材快照。
 */
export function collectAudioSegments(
  range?: { start: number; end: number },
  proj: Project = project,
  assetSource: AudioAssetSource = assetById
): AudioSegment[] {
  const ranges = proj.ducking.enabled ? voiceRanges(proj) : [];
  // 顶层任一轨开了独奏，其余顶层轨就不收——和预览里 engine.applyAudio 的判定一致
  const solo = proj.tracks.some((t) => t.kind !== "text" && t.solo && !t.muted && !t.hidden);

  /**
   * 返回「这一层时间轴」里的片段；复合片段在返回后统一映射到外层时间轴。
   * win 也是这一层的坐标：内部只收复合片段露出来的那一段。
   */
  const walk = (
    tracks: Track[],
    inherited: number,
    win?: { start: number; end: number },
    depth = 0
  ): AudioSegment[] => {
    const out: AudioSegment[] = [];
    for (const track of tracks) {
      if (track.muted || track.hidden || track.kind === "text") continue;
      // 独奏只压顶层轨；复合片段内部自己的轨道照常混
      if (solo && depth === 0 && !track.solo) continue;
      for (const clip of track.clips) {
        // 复合片段：里面按外层给自己的时间窗口再收一遍，收完把时间映射回这一层
        if (clip.compoundId) {
          const comp: Compound | undefined = compoundById(clip.compoundId, proj);
          if (!comp) continue;
          // 定格是静帧、倒放没有正向音源：和单段一样整段不出声
          if (clip.freeze || clip.reverse || clip.volume <= 0) continue;
          const cs = clip.start;
          // 外层这一段能露出来的本地时间范围
          const localFrom = Math.max(0, (win?.start ?? -Infinity) - cs);
          const localTo = Math.min(clip.duration, (win?.end ?? Infinity) - cs);
          if (localTo - localFrom <= 0.02) continue;
          // 外层速度曲线按片段切成小段：每段用固定倍率映射，位置才能和画面逐帧对上。
          // 原来拿整段平均倍率一路换算，曲线变速时越往后偏得越多。
          for (const piece of speedPieces(clip, localFrom, localTo)) {
            const k = safeSpeed(piece.speed, 100);
            const innerWin = {
              start: clip.sourceIn + sourceOffset(clip, piece.start),
              end: clip.sourceIn + sourceOffset(clip, piece.end),
            };
            if (innerWin.end - innerWin.start <= 0.001) continue;
            const inner = walk(
              comp.tracks,
              inherited * (track.muted ? 0 : 1) * (track.volume ?? 1) * clip.volume,
              innerWin,
              depth + 1
            );
            for (const seg of inner) {
              const startOuter = cs + piece.start + (seg.timelineStart - innerWin.start) / k;
              const spanOuter = Math.max(0.02, seg.timelineSpan / k);
              // 时间轴变快/变慢后，包络点和淡入淡出也跟着压缩
              seg.gain = seg.gain.map((p) => ({ t: p.t / k, v: p.v }));
              seg.fadeIn = Math.min(spanOuter, seg.fadeIn / k);
              seg.fadeOut = Math.min(spanOuter, seg.fadeOut / k);
              seg.timelineStart = startOuter;
              seg.timelineSpan = spanOuter;
              seg.speed = safeSpeed(seg.speed * k);
              applyCompoundEnvelope(seg, clip, startOuter - cs);
              out.push(seg);
            }
          }
          continue;
        }
        // 定格是静帧，倒放不混声，声音已分离的片段不再出声；音量再被改高也不该混进来
        if (!clip.assetId || clip.volume <= 0 || clip.freeze || clip.reverse || clip.audioDetached) continue;
        const asset = assetFrom(assetSource, clip.assetId);
        if (!asset || !asset.hasAudio || !asset.path) continue;

        const absStart = clip.start;
        const absEnd = absStart + clip.duration;
        const start = win ? Math.max(absStart, win.start) : absStart;
        const end = win ? Math.min(absEnd, win.end) : absEnd;
        const visible = end - start;
        if (visible <= 0.02) continue;
        const volume = Math.max(0, Math.min(2, inherited * track.volume * clip.volume));
        // 接缝自动淡化：首尾相接的两段各淡 0.12 秒。显式淡入淡出更长时以显式为准
        const seam = seamFades(track, clip, proj);
        const fadeIn = Math.max(clip.fadeIn, seam.in);
        const fadeOut = Math.max(clip.fadeOut, seam.out);
        // 多机位：只收当前机位的区间，切点会把一段拆成几截
        const windows = clip.multicam
          ? multicamActiveRanges(clip, proj)
              .map((r) => ({ start: Math.max(r.start, start), end: Math.min(r.end, end) }))
              .filter((r) => r.end - r.start > 0.02)
          : [{ start, end }];
        // 与预览共用 gainAt：包络先夹到 0~2，再乘静态音量，避免预览/导出在超范围值上分叉
        const gainLocal = (local: number) => gainAt(clip, local) * volume;
        for (const w of windows) {
          const head = w.start - absStart;
          const length = w.end - w.start;
          for (const piece of speedPieces(clip, head, head + length)) {
            const pieceLen = piece.end - piece.start;
            const pieceTail = clip.duration - piece.end;
            const gainPts = clip.gainKeys?.length
              ? [
                  { t: 0, v: gainLocal(piece.start) },
                  ...clip.gainKeys!
                    .map((p) => ({ t: p.x * clip.duration - piece.start, v: Math.max(0, Math.min(2, p.v)) * volume }))
                    .filter((p) => p.t > 0.001 && p.t < pieceLen - 0.001),
                  { t: pieceLen, v: gainLocal(piece.end) },
                ]
              : [];
            out.push({
              assetId: clip.assetId,
              path: asset.path,
              sourceIn: clip.sourceIn + sourceOffset(clip, piece.start),
              sourceSpan: Math.max(0.01, sourceOffset(clip, piece.end) - sourceOffset(clip, piece.start)),
              timelineStart: absStart + piece.start,
              timelineSpan: Math.max(0.02, pieceLen),
              volume,
              gain: gainPts,
              fadeIn: Math.max(0, Math.min(fadeIn - piece.start, pieceLen)),
              fadeOut: Math.max(0, Math.min(fadeOut - pieceTail, pieceLen)),
              speed: piece.speed,
              duck: track.kind === "audio" && ranges.length > 0,
              // 轨道与片段的处理在这里合并成一份，裁剪/变速片段沿用同一份
              fx: resolveAudioFx(track, clip),
              pan: Math.max(-1, Math.min(1, track.pan ?? 0)),
              voice: clip.voice ?? "",
            });
          }
        }
      }
    }
    return out;
  };
  const out = walk(proj.tracks, 1);
  if (!range) return out;
  return out.map((seg) => sliceSegment(seg, range)).filter((seg): seg is AudioSegment => !!seg);
}

/**
 * offset 是导出范围的起点：片段时间都是时间线绝对秒，adelay 只认相对导出文件的偏移。
 * inputBase 是片段在 ffmpeg 输入里的起始序号（带画面的 0 号是管道，音频从 1 开始）。
 */
function audioFilter(segments: AudioSegment[], offset = 0, inputBase = 1, proj: Project = project): string {
  const labels: string[] = [];
  const sections: string[] = [];
  const ranges = proj.ducking.enabled ? voiceRanges(proj) : [];
  // 响度归一化放到混完之后统一做一次：逐段各自 loudnorm 会把每一段都单独拉到目标响度，
  // 人声与音乐之间的相对比例被抹平；混音后统一处理才能保住整条混音的比例。
  // 目标取第一个开启归一化的片段（一条时间线通常只用一个目标）。
  const normTarget = segments.find((s) => s.fx.normalize)?.fx.normalizeTarget;
  segments.forEach((seg, i) => {
    const filters: string[] = ["aformat=sample_rates=48000:channel_layouts=stereo"];
    // 音色处理（降噪 + 预设 EQ + 三段 EQ）与预览同一组参数，见 audio/chain.ts
    filters.push(...ffmpegPreFilters(seg.fx));
    // 变声：asetrate 直接把音高和播放速度一起乘 k，再用 atempo 把速度除回去，时长、口型都不变。
    // 先重采到 44.1k 再改采样率，免得源采样率不是 44.1k 时算错倍率。
    const voice = voiceById(seg.voice);
    const pitch = Math.pow(2, voice.semitones / 12);
    if (voice.semitones) {
      filters.push("aresample=44100", `asetrate=${Math.round(44100 * pitch)}`, "aresample=48000");
    }
    filters.push(...atempoChain(seg.speed / pitch));
    if (seg.fadeIn > 0.01) filters.push(`afade=t=in:st=0:d=${f3(seg.fadeIn)}`);
    if (seg.fadeOut > 0.01) {
      const st = Math.max(0, seg.timelineSpan - seg.fadeOut);
      filters.push(`afade=t=out:st=${f3(st)}:d=${f3(seg.fadeOut)}`);
    }
    if (seg.gain.length) {
      // 包络曲线逐帧求值；值里已经乘过静态音量
      filters.push(`volume='${gainExpr(seg.gain)}':eval=frame`);
    } else if (Math.abs(seg.volume - 1) > 0.001) {
      filters.push(`volume=${seg.volume.toFixed(3)}`);
    }
    if (seg.duck) {
      // 人声区间按时间线坐标算，滤波器的 t 是片段内的，所以区间先平移进来
      const shifted = duckPoints(
        ranges.map((r) => ({ start: r.start - seg.timelineStart, end: r.end - seg.timelineStart })),
        seg.timelineSpan,
        proj
      );
      filters.push(`volume='${gainExpr(shifted)}':eval=frame`);
    }
    // 压缩与限幅放在音量/闪避之后：压缩器看到的是这段实际的响度，
    // 和预览里「元素音量先进链路、再压缩」的顺序一致
    filters.push(...ffmpegPostFilters(seg.fx));
    // 声像放到最后：预览里 StereoPanner 也在链路末端，音量与压缩看到的是同一信号
    const panFilter = ffmpegPanFilter(seg.pan);
    if (panFilter) filters.push(panFilter);
    const ms = Math.round((seg.timelineStart - offset) * 1000);
    if (ms > 0) filters.push(`adelay=${ms}|${ms}`);
    sections.push(`[${i + inputBase}:a]${filters.join(",")}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  // 混完之后再按目标做一次响度归一化，然后限幅兜住归一化后的峰
  const master =
    normTarget === undefined
      ? ""
      : `,loudnorm=I=${normTarget.toFixed(0)}:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.95`;
  return `${sections.join(";")};${labels.join("")}amix=inputs=${labels.length}:duration=longest:normalize=0${master}[aout]`;
}

/** 已有片段也允许在组命令时按素材快照重新定源，避免调用方误用全局库路径。 */
function segmentSourcePath(seg: AudioSegment, assetSource?: AudioAssetSource): string {
  if (!assetSource || !seg.assetId) return seg.path;
  const asset = assetFrom(assetSource, seg.assetId);
  if (!asset?.path) throw new Error(`导出素材快照中缺少可用文件：${seg.assetId}`);
  return asset.path;
}

export type VideoEncodeArg = { codec: "copy" } | { codec: "hevc10"; bitrate: number };

/** 10-bit 的 x265 参数：画布本身是 8-bit SDR，这里只加深色深，不写 HDR 元数据 */
export const HEVC10_PARAMS = "log-level=error";

export function buildFfmpegArgs(
  spec: ExportSpec,
  segments: AudioSegment[],
  proj: Project = project,
  subtitlePath = "",
  video: VideoEncodeArg = { codec: "copy" },
  audioBitrate = AUDIO_BITRATE,
  assetSource?: AudioAssetSource
): string[] {
  const args: string[] = ["-hide_banner", "-y", "-fflags", "+genpts"];
  args.push("-f", "h264", "-r", String(spec.fps), "-i", "pipe:0");
  for (const seg of segments) {
    // -ss/-t 放在 -i 前面：让 ffmpeg 快速定位到入点，不必把整份长素材解一遍
    args.push("-ss", f3(seg.sourceIn), "-t", f3(seg.sourceSpan), "-i", segmentSourcePath(seg, assetSource));
  }
  // 软字幕：SRT 作为额外一路输入，封成可开关的 mov_text 字幕轨（MP4/MOV 都认）
  if (subtitlePath) args.push("-i", subtitlePath);
  if (segments.length) args.push("-filter_complex", audioFilter(segments, spec.rangeStart ?? 0, 1, proj));
  args.push("-map", "0:v");
  if (segments.length) args.push("-map", "[aout]");
  if (subtitlePath) {
    args.push("-map", `${segments.length + 1}:s`, "-c:s", "mov_text", "-metadata:s:s:0", "language=chi");
  }
  if (video.codec === "hevc10") {
    args.push(
      "-c:v", "libx265", "-preset", "medium",
      "-b:v", String(Math.max(100_000, Math.round(video.bitrate))),
      "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-x265-params", HEVC10_PARAMS
    );
  } else {
    args.push("-c:v", "copy");
  }
  if (segments.length) {
    // 别加 -shortest：和 amix 一起用时 ffmpeg 会把整条音轨丢成 0kB（实测）。
    // 音轨本来就按时间线长度裁过，不会比画面长，不需要它来收口。
    args.push(
      "-c:a",
      "aac",
      "-b:a",
      String(Math.round(Math.max(64_000, audioBitrate) / 1000)) + "k",
      "-ar",
      "48000",
      "-ac",
      "2"
    );
  }
  args.push("-movflags", "+faststart");
  args.push(spec.outPath);
  return args;
}

/**
 * 软件两遍编码：拿已经封好的中间片（画面 + 混好的声音 + 软字幕）重新用 x264 压。
 * 第一遍只统计复杂度（输出到 null），第二遍按码率真正编一遍；音轨和字幕直接 copy，不再动。
 */
export function buildTwoPassArgs(
  srcPath: string,
  outPath: string,
  bitrate: number,
  pass: 1 | 2,
  passLog: string
): string[] {
  const args = [
    "-hide_banner", "-y", "-i", srcPath,
    "-map", "0:v:0",
    "-c:v", "libx264", "-preset", "medium",
    "-b:v", String(Math.max(100_000, Math.round(bitrate))),
    "-pass", String(pass), "-passlogfile", passLog,
  ];
  if (pass === 1) {
    args.push("-an", "-f", "null", "-");
    return args;
  }
  args.push("-map", "0:a?", "-map", "0:s?", "-c:a", "copy", "-c:s", "copy", "-movflags", "+faststart", outPath);
  return args;
}

/**
 * GIF：画面还是走同一条 H.264 管道（WebCodecs 只会编这个），
 * ffmpeg 这边解码后缩到 720 长边、按 12fps 采样，再走调色板两步法压成 256 色。
 * 不混音轨——GIF 放不了声音。
 */
export function buildGifArgs(spec: ExportSpec): string[] {
  const scale = Math.min(1, GIF_MAX_SIDE / Math.max(spec.width, spec.height));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  const w = even(spec.width);
  const h = even(spec.height);
  return [
    "-hide_banner",
    "-y",
    "-fflags",
    "+genpts",
    "-f",
    "h264",
    "-r",
    String(spec.fps),
    "-i",
    "pipe:0",
    "-filter_complex",
    `[0:v]fps=${GIF_FPS},scale=${w}:${h}:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4[out]`,
    "-map",
    "[out]",
    "-loop",
    "0",
    spec.outPath,
  ];
}

/** 只导音频：没有画面输入，源文件从 0 号开始（inputBase=0） */
export function buildAudioArgs(
  spec: ExportSpec,
  segments: AudioSegment[],
  format: AudioExportFormat,
  proj: Project = project,
  audioBitrate = AUDIO_BITRATE,
  assetSource?: AudioAssetSource
): string[] {
  const args: string[] = ["-hide_banner", "-y"];
  for (const seg of segments) {
    args.push("-ss", f3(seg.sourceIn), "-t", f3(seg.sourceSpan), "-i", segmentSourcePath(seg, assetSource));
  }
  args.push("-filter_complex", audioFilter(segments, spec.rangeStart ?? 0, 0, proj));
  args.push("-map", "[aout]");
  const kbps = String(Math.round(Math.max(64_000, audioBitrate) / 1000)) + "k";
  if (format === "mp3") {
    args.push("-c:a", "libmp3lame", "-b:a", kbps);
  } else {
    args.push("-c:a", "aac", "-b:a", kbps, "-movflags", "+faststart");
  }
  args.push("-ar", "48000", "-ac", "2", spec.outPath);
  return args;
}
