/**
 * 音频处理链的唯一参数来源。
 *
 * 预览（playback/engine.ts，WebAudio）与导出（export/ffmpegArgs.ts，ffmpeg 滤镜）
 * 都从这里拿「这一段到底该怎么处理」：轨道设置与片段设置在这里合并成一份
 * ResolvedAudioFx，再分别翻译成 Biquad / ffmpeg 滤镜。以前两边各读各的字段，
 * 同一个降噪/均衡在预览和成片里容易慢慢跑偏，现在改参数只需要改这一处。
 *
 * 合并规则（轨道 + 片段，串起来而不是互相覆盖）：
 *   降噪      取两者较大的强度（重复做两遍只会更糊）
 *   音色预设  轨道预设 → 片段预设，依次串接
 *   三段均衡  两者的 dB 相加
 *   压缩      轨道压缩 → 预设自带压缩 → 片段压缩，依次串接
 *   响度归一化 任一开启就开，放在压缩之后
 *   限幅      只要压缩或归一化开启就自动挂一颗，兜住峰值
 *
 * 淡入淡出、音量包络、闪避、轨道音量/声像不在这里算：它们仍然是「增益」，
 * 由调用方（预览用元素音量，导出用 volume/afade/duck）在链路前后施加，
 * 处理链只负责音色和动态，三套参数互不覆盖。
 */
import { AUDIO_EQS, audioEqById } from "../presets";
import type {
  AudioCompressorParams,
  AudioEqBand,
  AudioProcessing,
  Clip,
  Track,
} from "../types";

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** 预览响度归一化的目标 RMS（约 −18 dBFS，和导出 loudnorm I=−16 LUFS 的听感接近） */
export const LOUDNESS_TARGET_RMS = 0.125;

export function defaultAudioFx(): AudioProcessing {
  return {
    denoise: 0,
    normalize: false,
    normalizeTarget: -16,
    eq: "none",
    compOn: false,
    compThreshold: -18,
    compRatio: 3,
    compAttack: 10,
    compRelease: 200,
    eqLow: 0,
    eqMid: 0,
    eqHigh: 0,
  };
}

/** 老工程缺字段、界面输入越界，都在这里夹回安全区间 */
export function normalizeAudioFx(raw: Partial<AudioProcessing> | null | undefined): AudioProcessing {
  const base = defaultAudioFx();
  if (!raw) return base;
  return {
    denoise: clamp(Number(raw.denoise) || 0, 0, 1),
    normalize: !!raw.normalize,
    normalizeTarget: clamp(
      Number.isFinite(raw.normalizeTarget) ? (raw.normalizeTarget as number) : -16,
      -24,
      -9
    ),
    eq: AUDIO_EQS.some((e) => e.id === raw.eq) ? (raw.eq as string) : "none",
    compOn: !!raw.compOn,
    compThreshold: clamp(Number.isFinite(raw.compThreshold) ? (raw.compThreshold as number) : -18, -60, 0),
    compRatio: clamp(Number.isFinite(raw.compRatio) ? (raw.compRatio as number) : 3, 1, 20),
    compAttack: clamp(Number.isFinite(raw.compAttack) ? (raw.compAttack as number) : 10, 1, 200),
    compRelease: clamp(Number.isFinite(raw.compRelease) ? (raw.compRelease as number) : 200, 10, 1000),
    eqLow: clamp(Number(raw.eqLow) || 0, -12, 12),
    eqMid: clamp(Number(raw.eqMid) || 0, -12, 12),
    eqHigh: clamp(Number(raw.eqHigh) || 0, -12, 12),
  };
}

/** 片段上的处理字段是扁平的，整理成与轨道相同的形状 */
export function clipAudioFx(clip: Clip | null | undefined): AudioProcessing {
  if (!clip) return defaultAudioFx();
  return normalizeAudioFx({
    denoise: clip.denoise,
    normalize: clip.normalize,
    normalizeTarget: clip.normTarget,
    eq: clip.eq,
    compOn: clip.compOn,
    compThreshold: clip.compThreshold,
    compRatio: clip.compRatio,
    compAttack: clip.compAttack,
    compRelease: clip.compRelease,
    eqLow: clip.eqLow,
    eqMid: clip.eqMid,
    eqHigh: clip.eqHigh,
  });
}

export function trackAudioFx(track: Track | null | undefined): AudioProcessing {
  return normalizeAudioFx(track?.audioFx);
}

/** 合并之后真正要执行的处理链 */
export interface ResolvedAudioFx {
  denoise: number;
  /** 预设 EQ 与三段均衡展开后的频段，按顺序执行 */
  bands: AudioEqBand[];
  /** 依次串接的压缩器 */
  compressors: AudioCompressorParams[];
  normalize: boolean;
  /** 归一化目标 LUFS；片段开了就用片段的，否则用轨道的 */
  normalizeTarget: number;
  limiter: boolean;
}

const compOf = (fx: AudioProcessing): AudioCompressorParams => ({
  threshold: fx.compThreshold,
  ratio: fx.compRatio,
  attack: fx.compAttack,
  release: fx.compRelease,
});

/** 轨道设置 + 片段设置 → 一段声音的处理链 */
export function resolveAudioFx(
  track: Track | null | undefined,
  clip: Clip | null | undefined
): ResolvedAudioFx {
  const t = trackAudioFx(track);
  const c = clipAudioFx(clip);
  const presets = [t.eq, c.eq]
    .filter((id) => id && id !== "none")
    .map((id) => audioEqById(id));

  const bands: AudioEqBand[] = [];
  for (const preset of presets) bands.push(...preset.bands);
  const eqLow = clamp(t.eqLow + c.eqLow, -24, 24);
  const eqMid = clamp(t.eqMid + c.eqMid, -24, 24);
  const eqHigh = clamp(t.eqHigh + c.eqHigh, -24, 24);
  if (Math.abs(eqLow) > 0.05) bands.push({ kind: "lowshelf", freq: 200, gain: eqLow, q: 0.7 });
  if (Math.abs(eqMid) > 0.05) bands.push({ kind: "peaking", freq: 1000, gain: eqMid, q: 1 });
  if (Math.abs(eqHigh) > 0.05) bands.push({ kind: "highshelf", freq: 6000, gain: eqHigh, q: 0.7 });

  const compressors: AudioCompressorParams[] = [];
  for (const preset of presets) if (preset.comp) compressors.push({ ...preset.comp });
  if (t.compOn) compressors.push(compOf(t));
  if (c.compOn) compressors.push(compOf(c));

  const normalize = t.normalize || c.normalize;
  return {
    denoise: Math.max(t.denoise, c.denoise),
    bands,
    compressors,
    normalize,
    normalizeTarget: c.normalize ? c.normalizeTarget : t.normalizeTarget,
    limiter: normalize || compressors.length > 0,
  };
}

/** 这一套处理是不是真的会改声音（全默认时预览不必绕 WebAudio） */
export function audioFxActive(fx: ResolvedAudioFx): boolean {
  return fx.denoise > 0.001 || fx.bands.length > 0 || fx.compressors.length > 0 || fx.normalize;
}

/** 预览重建滤波链用的缓存签名：任何参数变了都要重接一次节点 */
export function audioFxSignature(fx: ResolvedAudioFx): string {
  const bands = fx.bands
    .map((b) => `${b.kind}:${b.freq.toFixed(1)}:${b.gain.toFixed(2)}:${b.q.toFixed(2)}`)
    .join(",");
  const comps = fx.compressors
    .map(
      (c) =>
        `${c.threshold.toFixed(1)}:${c.ratio.toFixed(2)}:${c.attack.toFixed(1)}:${c.release.toFixed(1)}`
    )
    .join(",");
  return `${fx.denoise.toFixed(2)}|${bands}|${comps}|${fx.normalize ? 1 : 0}|${fx.normalizeTarget}|${fx.limiter ? 1 : 0}`;
}

/** 导出侧：接在音量/闪避之前的处理（降噪 + 均衡） */
export function ffmpegPreFilters(fx: ResolvedAudioFx): string[] {
  const out: string[] = [];
  if (fx.denoise > 0.001) {
    // nr 3~40：再大就会把人声本身削出「水下」感
    out.push(`afftdn=nr=${(3 + fx.denoise * 37).toFixed(1)}:nf=-25`);
  }
  for (const band of fx.bands) {
    if (Math.abs(band.gain) < 0.05) continue;
    if (band.kind === "lowshelf") out.push(`bass=g=${band.gain.toFixed(1)}:f=${band.freq}`);
    else if (band.kind === "highshelf") out.push(`treble=g=${band.gain.toFixed(1)}:f=${band.freq}`);
    else out.push(`equalizer=f=${band.freq}:t=q:w=${band.q.toFixed(2)}:g=${band.gain.toFixed(1)}`);
  }
  return out;
}

/** 导出侧：音量/闪避之后的处理（压缩 + 限幅） */
export function ffmpegPostFilters(fx: ResolvedAudioFx): string[] {
  const out: string[] = [];
  for (const comp of fx.compressors) {
    const threshold = clamp(comp.threshold, -60, 0);
    const ratio = clamp(comp.ratio, 1, 20);
    const attack = clamp(comp.attack, 1, 200);
    const release = clamp(comp.release, 10, 1000);
    out.push(
      `acompressor=threshold=${threshold.toFixed(1)}dB:ratio=${ratio.toFixed(2)}:attack=${attack.toFixed(0)}:release=${release.toFixed(0)}:makeup=1`
    );
  }
  // 和预览里的限幅器同口径：0.95 ≈ −0.45 dBFS
  if (fx.limiter) out.push("alimiter=limit=0.95");
  return out;
}

/** 预览降噪的门限参数：强度越大，门限越高、静音段压得越狠 */
export function previewGateParams(denoise: number): { threshold: number; floor: number } {
  const d = clamp(denoise, 0, 1);
  return {
    threshold: Math.pow(10, (-52 + 22 * d) / 20),
    floor: Math.max(0.02, 0.25 - d * 0.23),
  };
}

/**
 * 导出声像滤镜，按 W3C StereoPannerNode 的立体声平衡曲线生成，
 * 与预览用的 StereoPanner 节点逐点一致（居中不衰减，全左/全右合并到一侧）。
 */
export function ffmpegPanFilter(pan: number): string | null {
  const p = clamp(pan, -1, 1);
  if (Math.abs(p) < 0.001) return null;
  const half = Math.PI / 2;
  if (p <= 0) {
    const x = p + 1;
    return `pan=stereo|c0=c0+c1*${Math.cos(x * half).toFixed(4)}|c1=c1*${Math.sin(x * half).toFixed(4)}`;
  }
  return `pan=stereo|c0=c0*${Math.cos(p * half).toFixed(4)}|c1=c1+c0*${Math.sin(p * half).toFixed(4)}`;
}
