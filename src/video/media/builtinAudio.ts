/**
 * 内置曲库：应用内用 Web Audio 现合成的背景音乐与音效。
 *
 * 没有打包任何第三方音频：所有声音都是这里用振荡器和噪声在渲染线程现算的，
 * 所以不存在版权与分发问题，整包也不会多出几十 MB 媒体文件。
 * 试听与导出共用同一份 AudioBuffer；导进素材库时编码成 16-bit PCM WAV，
 * 之后就是普通音频素材，能裁、能变速、能调音量，导出链路完全不用特殊处理。
 */
import { ref } from "vue";
import type { MediaAsset } from "../types";
import { assets, importBytes } from "./library";

export type BuiltinCategory = "背景音乐" | "转场与打点" | "环境声";

export const BUILTIN_CATEGORIES: BuiltinCategory[] = ["背景音乐", "转场与打点", "环境声"];

export interface BuiltinTrack {
  id: string;
  name: string;
  category: BuiltinCategory;
  seconds: number;
  hint: string;
  build: (ctx: OfflineAudioContext, dest: AudioNode) => void;
}

const SR = 44100;

interface ToneOpts {
  type?: OscillatorType;
  gain?: number;
  attack?: number;
  release?: number;
  glideTo?: number;
  pan?: number;
  filterHz?: number;
}

function tone(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  freq: number,
  start: number,
  dur: number,
  opts: ToneOpts = {}
) {
  const osc = ctx.createOscillator();
  osc.type = opts.type ?? "sine";
  osc.frequency.setValueAtTime(Math.max(1, freq), start);
  if (opts.glideTo) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, opts.glideTo), start + Math.max(0.02, dur * 0.9));
  }
  const gain = ctx.createGain();
  const peak = Math.max(0.0002, opts.gain ?? 0.15);
  const attack = Math.max(0.002, opts.attack ?? 0.01);
  const release = Math.max(0.02, Math.min(opts.release ?? dur * 0.5, dur));
  const end = start + Math.max(attack + 0.02, dur);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + attack);
  gain.gain.setValueAtTime(peak, Math.max(start + attack, end - release));
  gain.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(gain);
  let tail: AudioNode = gain;
  if (opts.filterHz) {
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = opts.filterHz;
    tail.connect(filter);
    tail = filter;
  }
  if (opts.pan) {
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, opts.pan));
    tail.connect(panner);
    tail = panner;
  }
  tail.connect(dest);
  osc.start(start);
  osc.stop(end + 0.03);
}

interface NoiseOpts {
  gain?: number;
  attack?: number;
  type?: BiquadFilterType;
  freq?: number;
  freqTo?: number;
  q?: number;
}

function noiseHit(
  ctx: OfflineAudioContext,
  dest: AudioNode,
  start: number,
  dur: number,
  opts: NoiseOpts = {}
) {
  const frames = Math.max(1, Math.ceil(SR * (dur + 0.05)));
  const buffer = ctx.createBuffer(1, frames, SR);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = opts.type ?? "bandpass";
  filter.frequency.setValueAtTime(Math.max(20, opts.freq ?? 1200), start);
  if (opts.freqTo) filter.frequency.exponentialRampToValueAtTime(Math.max(20, opts.freqTo), start + dur);
  filter.Q.value = opts.q ?? 0.8;
  const gain = ctx.createGain();
  const peak = Math.max(0.0002, opts.gain ?? 0.2);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + Math.max(0.002, opts.attack ?? 0.02));
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  src.start(start);
  src.stop(start + dur + 0.03);
}

function kick(ctx: OfflineAudioContext, dest: AudioNode, start: number, gain = 0.32) {
  tone(ctx, dest, 140, start, 0.16, { type: "sine", gain, glideTo: 48, attack: 0.004, release: 0.12 });
}

function hat(ctx: OfflineAudioContext, dest: AudioNode, start: number, gain = 0.035) {
  noiseHit(ctx, dest, start, 0.05, { type: "highpass", freq: 7200, gain });
}

function snare(ctx: OfflineAudioContext, dest: AudioNode, start: number, gain = 0.14) {
  noiseHit(ctx, dest, start, 0.13, { type: "bandpass", freq: 1900, q: 0.7, gain });
  tone(ctx, dest, 190, start, 0.09, { type: "triangle", gain: gain * 0.45 });
}

/* ------------------------------------------------------------ 曲子 */

/** C / G / Am / F 的常见走向，轻快日常 */
const BRIGHT_CHORDS = [
  [261.63, 329.63, 392.0],
  [196.0, 246.94, 392.0],
  [220.0, 261.63, 329.63],
  [174.61, 220.0, 261.63],
];

function buildBright(ctx: OfflineAudioContext, dest: AudioNode) {
  const pattern = [0, 1, 2, 1, 0, 2, 1, 2];
  for (let bar = 0; bar < 6; bar++) {
    const chord = BRIGHT_CHORDS[bar % 4];
    const t0 = bar * 2;
    pattern.forEach((idx, i) => {
      const f = chord[idx] * (i === 4 ? 2 : 1);
      tone(ctx, dest, f, t0 + i * 0.25, 0.26, { type: "triangle", gain: 0.065, release: 0.18 });
    });
    tone(ctx, dest, chord[0] / 2, t0, 0.9, { type: "sine", gain: 0.1, release: 0.55 });
    tone(ctx, dest, chord[0] / 2, t0 + 1, 0.9, { type: "sine", gain: 0.075, release: 0.55 });
    if (bar % 2 === 1) {
      tone(ctx, dest, chord[2] * 2, t0 + 1.5, 0.4, { type: "sine", gain: 0.04, release: 0.3, pan: 0.25 });
    }
    for (let b = 0; b < 4; b++) {
      kick(ctx, dest, t0 + b * 0.5, b % 2 === 0 ? 0.3 : 0.18);
      hat(ctx, dest, t0 + b * 0.5 + 0.25, 0.032);
    }
  }
}

function buildCalm(ctx: OfflineAudioContext, dest: AudioNode) {
  const prog = [
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
    [261.63, 329.63, 392.0],
    [196.0, 246.94, 293.66],
  ];
  const melody = [659.25, 587.33, 523.25, 440.0, 392.0, 440.0, 523.25, 587.33];
  for (let i = 0; i < 8; i++) {
    const t0 = i * 2;
    prog[i % 4].forEach((f, j) => {
      tone(ctx, dest, f, t0, 2.6, { type: "sine", gain: 0.042, attack: 0.6, release: 1.4, pan: j === 1 ? 0.2 : -0.15 });
    });
    tone(ctx, dest, melody[i], t0 + 0.55, 1.5, {
      type: "sine",
      gain: 0.05,
      attack: 0.02,
      release: 1.2,
      pan: i % 2 ? 0.3 : -0.3,
    });
  }
  noiseHit(ctx, dest, 0, 16, { type: "lowpass", freq: 750, gain: 0.008, attack: 1.2 });
}

function buildTension(ctx: OfflineAudioContext, dest: AudioNode) {
  tone(ctx, dest, 73.42, 0, 10, { type: "sine", gain: 0.06, attack: 0.4, release: 1.2 });
  tone(ctx, dest, 146.83, 0, 10, { type: "triangle", gain: 0.025, attack: 0.5, release: 1.2 });
  for (let i = 0; i < 20; i++) {
    const t = i * 0.5;
    tone(ctx, dest, 55, t, 0.4, { type: "sine", gain: i % 4 === 0 ? 0.26 : 0.15, attack: 0.01, release: 0.3 });
  }
  for (let i = 0; i < 10; i++) {
    kick(ctx, dest, i, 0.22);
    kick(ctx, dest, i + 0.18, 0.13);
  }
  for (let i = 0; i < 5; i++) {
    tone(ctx, dest, 77.78, i * 2, 1.8, { type: "sawtooth", gain: 0.02, attack: 0.5, release: 1.0, filterHz: 320 });
  }
}

function buildEpic(ctx: OfflineAudioContext, dest: AudioNode) {
  tone(ctx, dest, 65.41, 0, 11.8, { type: "sawtooth", gain: 0.06, attack: 0.5, release: 1.2, filterHz: 320 });
  tone(ctx, dest, 98.0, 0, 11.8, { type: "sine", gain: 0.03, attack: 0.8, release: 1.2 });
  for (const t of [0, 3, 6, 9]) {
    tone(ctx, dest, 90, t, 0.8, { type: "sine", gain: 0.26, glideTo: 52, attack: 0.005, release: 0.5 });
    noiseHit(ctx, dest, t, 0.35, { type: "lowpass", freq: 260, gain: 0.1 });
  }
  const arp = [130.81, 196.0, 261.63, 392.0, 523.25, 392.0, 261.63, 196.0];
  arp.forEach((f, i) => {
    tone(ctx, dest, f, 6 + i * 0.45, 0.6, { type: "triangle", gain: 0.05, release: 0.4 });
  });
}

function buildLofi(ctx: OfflineAudioContext, dest: AudioNode) {
  const beat = 0.682;
  const chords = [
    [174.61, 220.0, 261.63, 329.63],
    [164.81, 196.0, 246.94, 293.66],
    [146.83, 174.61, 220.0, 261.63],
    [130.81, 164.81, 196.0, 246.94],
  ];
  for (let bar = 0; bar < 4; bar++) {
    const t0 = bar * beat * 4;
    const chord = chords[bar];
    chord.forEach((f, j) => {
      tone(ctx, dest, f, t0, beat * 3.6, { type: "sine", gain: 0.035, attack: 0.05, release: 0.8, pan: j % 2 ? 0.2 : -0.2 });
    });
    const bass = chord[0] / 2;
    if (bass > 60) tone(ctx, dest, bass, t0, beat * 3.6, { type: "triangle", gain: 0.05, release: 0.8 });
    kick(ctx, dest, t0, 0.26);
    kick(ctx, dest, t0 + beat * 2, 0.2);
    snare(ctx, dest, t0 + beat, 0.11);
    snare(ctx, dest, t0 + beat * 3, 0.11);
    for (let b = 0; b < 8; b++) {
      const swing = b % 2 === 1 ? 0.055 : 0;
      hat(ctx, dest, t0 + b * beat * 0.5 + swing, b % 2 === 0 ? 0.026 : 0.017);
    }
    if (bar % 2 === 1) {
      tone(ctx, dest, chord[2] * 2, t0 + beat * 2.5, beat * 0.8, { type: "sine", gain: 0.035, release: 0.4 });
    }
  }
  noiseHit(ctx, dest, 0, 12, { type: "lowpass", freq: 1100, gain: 0.006, attack: 0.8 });
}

function buildOutro(ctx: OfflineAudioContext, dest: AudioNode) {
  const chords = [
    [261.63, 329.63, 392.0],
    [174.61, 220.0, 261.63],
    [196.0, 246.94, 392.0],
  ];
  chords.forEach((chord, i) => {
    chord.forEach((f, j) => {
      tone(ctx, dest, f, i * 2, 2.4, { type: "sine", gain: 0.045, attack: 0.3, release: 1.0, pan: j === 1 ? 0.2 : 0 });
    });
  });
  [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
    tone(ctx, dest, f, 1.4 + i * 0.9, 0.9, { type: "triangle", gain: 0.05, release: 0.7 });
  });
  [261.63, 329.63, 392.0, 523.25].forEach((f) => {
    tone(ctx, dest, f, 6, 1.9, { type: "sine", gain: 0.06, attack: 0.02, release: 1.6 });
  });
}

/* ------------------------------------------------------------ 音效 */

function buildDing(ctx: OfflineAudioContext, dest: AudioNode) {
  tone(ctx, dest, 1568, 0, 1.1, { type: "sine", gain: 0.22, attack: 0.004, release: 1.0 });
  tone(ctx, dest, 2093, 0, 0.7, { type: "sine", gain: 0.09, attack: 0.004, release: 0.6 });
  tone(ctx, dest, 3136, 0, 0.3, { type: "sine", gain: 0.04, attack: 0.004, release: 0.25 });
}

function buildWhoosh(ctx: OfflineAudioContext, dest: AudioNode) {
  noiseHit(ctx, dest, 0, 0.95, { type: "bandpass", freq: 280, freqTo: 3200, q: 1.2, gain: 0.3, attack: 0.35 });
}

function buildPage(ctx: OfflineAudioContext, dest: AudioNode) {
  noiseHit(ctx, dest, 0, 0.16, { type: "highpass", freq: 1800, gain: 0.16 });
  noiseHit(ctx, dest, 0.1, 0.22, { type: "highpass", freq: 2600, gain: 0.12 });
}

function buildPop(ctx: OfflineAudioContext, dest: AudioNode) {
  tone(ctx, dest, 420, 0, 0.22, { type: "sine", gain: 0.28, glideTo: 980, attack: 0.005, release: 0.16 });
}

function buildError(ctx: OfflineAudioContext, dest: AudioNode) {
  tone(ctx, dest, 220, 0, 0.5, { type: "sawtooth", gain: 0.12, glideTo: 110, filterHz: 700, release: 0.35 });
  tone(ctx, dest, 233.08, 0, 0.5, { type: "sine", gain: 0.07, glideTo: 116, release: 0.35 });
}

function buildClick(ctx: OfflineAudioContext, dest: AudioNode) {
  noiseHit(ctx, dest, 0, 0.04, { type: "highpass", freq: 2400, gain: 0.18 });
  tone(ctx, dest, 1300, 0, 0.03, { type: "square", gain: 0.05, release: 0.02 });
}

function buildRain(ctx: OfflineAudioContext, dest: AudioNode) {
  noiseHit(ctx, dest, 0, 8, { type: "bandpass", freq: 1900, q: 0.45, gain: 0.12, attack: 0.6 });
  noiseHit(ctx, dest, 0, 8, { type: "lowpass", freq: 520, gain: 0.05, attack: 0.6 });
  for (let i = 0; i < 60; i++) {
    const t = Math.random() * 7.6;
    noiseHit(ctx, dest, t, 0.05, { type: "bandpass", freq: 2600 + Math.random() * 1800, q: 2.5, gain: 0.03 });
  }
}

function buildWind(ctx: OfflineAudioContext, dest: AudioNode) {
  noiseHit(ctx, dest, 0, 8, { type: "lowpass", freq: 260, freqTo: 640, gain: 0.13, attack: 1.2 });
  for (let i = 0; i < 8; i++) {
    noiseHit(ctx, dest, i, 1.1, { type: "bandpass", freq: 380 + (i % 3) * 140, q: 0.9, gain: 0.035, attack: 0.4 });
  }
}

export const BUILTIN_TRACKS: BuiltinTrack[] = [
  { id: "music-bright", name: "轻快日常", category: "背景音乐", seconds: 12, hint: "120 BPM，C 大调，适合 vlog", build: buildBright },
  { id: "music-calm", name: "舒缓铺底", category: "背景音乐", seconds: 16, hint: "80 BPM，留白多，适合口播", build: buildCalm },
  { id: "music-tension", name: "紧张悬疑", category: "背景音乐", seconds: 10, hint: "低频脉冲，适合铺垫", build: buildTension },
  { id: "music-epic", name: "史诗推进", category: "背景音乐", seconds: 12, hint: "鼓点推进，适合混剪", build: buildEpic },
  { id: "music-lofi", name: "Lo-fi 节拍", category: "背景音乐", seconds: 12, hint: "轻松鼓组，适合日常", build: buildLofi },
  { id: "music-outro", name: "温暖尾声", category: "背景音乐", seconds: 8, hint: "收束和弦，适合片尾", build: buildOutro },

  { id: "sfx-ding", name: "提示叮", category: "转场与打点", seconds: 1.2, hint: "信息提示、打点", build: buildDing },
  { id: "sfx-whoosh", name: "转场嗖", category: "转场与打点", seconds: 1, hint: "镜头切换", build: buildWhoosh },
  { id: "sfx-page", name: "翻页", category: "转场与打点", seconds: 0.5, hint: "文字翻篇", build: buildPage },
  { id: "sfx-pop", name: "气泡", category: "转场与打点", seconds: 0.4, hint: "弹窗、贴纸出现", build: buildPop },
  { id: "sfx-error", name: "低沉不对", category: "转场与打点", seconds: 0.9, hint: "失败、否定", build: buildError },
  { id: "sfx-click", name: "打字咔", category: "转场与打点", seconds: 0.25, hint: "键盘、点击", build: buildClick },

  { id: "sfx-rain", name: "雨声", category: "环境声", seconds: 8, hint: "窗外细雨", build: buildRain },
  { id: "sfx-wind", name: "风声", category: "环境声", seconds: 8, hint: "空旷山野", build: buildWind },
];

/* ------------------------------------------------------------ 渲染、试听、导入 */

const bufferCache = new Map<string, Promise<AudioBuffer>>();

function trackById(id: string): BuiltinTrack | undefined {
  return BUILTIN_TRACKS.find((t) => t.id === id);
}

/** 同一首只渲染一次；渲染失败要清缓存，否则失败结果会一直留着 */
export function renderBuiltin(track: BuiltinTrack): Promise<AudioBuffer> {
  const hit = bufferCache.get(track.id);
  if (hit) return hit;
  const job = (async () => {
    const ctx = new OfflineAudioContext(2, Math.ceil(SR * track.seconds), SR);
    const master = ctx.createDynamicsCompressor();
    master.threshold.value = -14;
    master.knee.value = 24;
    master.ratio.value = 3;
    master.attack.value = 0.003;
    master.release.value = 0.25;
    master.connect(ctx.destination);
    track.build(ctx, master);
    return ctx.startRendering();
  })();
  bufferCache.set(track.id, job);
  job.catch(() => bufferCache.delete(track.id));
  return job;
}

let previewCtx: AudioContext | null = null;
let previewSrc: AudioBufferSourceNode | null = null;
let previewSeq = 0;

/** 正在试听的曲目 id；空串表示没在放 */
export const playingBuiltin = ref("");

export function stopBuiltinPreview() {
  previewSeq++;
  if (previewSrc) {
    try {
      previewSrc.stop();
    } catch {
      // 已经停了
    }
    previewSrc = null;
  }
  playingBuiltin.value = "";
}

export async function previewBuiltin(id: string) {
  const track = trackById(id);
  if (!track) return;
  const seq = ++previewSeq;
  stopBuiltinPreview();
  const buffer = await renderBuiltin(track);
  if (seq !== previewSeq) return;
  if (!previewCtx) previewCtx = new AudioContext();
  await previewCtx.resume();
  const src = previewCtx.createBufferSource();
  src.buffer = buffer;
  const gain = previewCtx.createGain();
  gain.gain.value = 0.85;
  src.connect(gain);
  gain.connect(previewCtx.destination);
  src.onended = () => {
    if (playingBuiltin.value === id) {
      playingBuiltin.value = "";
      previewSrc = null;
    }
  };
  src.start();
  previewSrc = src;
  playingBuiltin.value = id;
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

/** 16-bit PCM 单文件 WAV；ffmpeg 与浏览器都能直接读 */
export function wavBytes(buffer: AudioBuffer): Uint8Array {
  const channels = Math.min(2, buffer.numberOfChannels);
  const frames = buffer.length;
  const dataSize = frames * channels * 2;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);
  const chans: Float32Array[] = [];
  for (let c = 0; c < channels; c++) chans.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const sample = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return out;
}

const imported = new Map<string, MediaAsset>();

/** 导入素材库；同一首只导一次，用户从库中删掉后下次再加会重新生成一份 */
export async function importBuiltin(track: BuiltinTrack): Promise<MediaAsset> {
  const hit = imported.get(track.id);
  if (hit && assets.some((a) => a.id === hit.id)) return hit;
  const buffer = await renderBuiltin(track);
  const asset = await importBytes(`${track.name}.wav`, wavBytes(buffer), "audio");
  imported.set(track.id, asset);
  return asset;
}
