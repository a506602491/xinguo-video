/**
 * 播放引擎：管一堆看不见的 <video>/<img>，让它们跟着时间线走，并给出「这一帧该画谁」。
 *
 * 两种走法共用一套元素池：
 * - 预览：元素真的在放，声音也从它们出（每条片段的音量、静音、倍速都落在元素上），
 *   时钟以「主片段」那个元素的 currentTime 为准，不用 performance.now，
 *   否则画面会越走越快、跟声音对不上。
 * - 逐帧取画（导出、拖播放头）：全部暂停，把每个可见片段的 currentTime 精确设到该在的位置，
 *   等 seeked 事件再让合成器画。慢一点，但每一帧都对得上。
 *
 * 元素按「片段键」建：顶层就是 clipId，复合片段内部是「外层片段id/内层片段id」，
 * 同一段素材在时间线上出现两次时，两处要能各自停在不同的位置。
 * 池子有上限，超了就把最久没用的释放掉——解码器是有限资源，一个工程挂几十个 <video> 会崩。
 *
 * 倒放不靠 playbackRate（负值浏览器不支持）：元素暂停着，每帧把 currentTime 往回拨。
 * 速度曲线则每帧改 playbackRate，这样声音也跟着变速；这两种片段都不适合当主时钟。
 */
import { assetById } from "../media/library";
import {
  audioEnvelope,
  forEachClipDeep,
  gainAt,
  project,
  seek as seekPlayhead,
  soloActive,
  speedAt,
  ui,
  visibleDeep,
  type DeepVisibleClip,
} from "../project";
import type { Clip, MediaAsset, Project, Track } from "../types";
import { sourceSize, type FrameSource, type SourceMap } from "../render/composite";
import { duckFactorAt, voiceRanges } from "../audio/duck";
import {
  LOUDNESS_TARGET_RMS,
  audioFxActive,
  audioFxSignature,
  previewGateParams,
  resolveAudioFx,
  type ResolvedAudioFx,
} from "../audio/chain";

/**
 * 预览降噪：导出用 afftdn 做频谱降噪，实时链路里没有等价节点，
 * 这里退化成「高通 + 低通 + 门限降噪」——只压安静段的底噪，不做频谱减法。
 * 界面上的降噪强度同时驱动滤波器截止和门限，与导出的 nr 是同一档语义。
 */
const NOISE_GATE_WORKLET = `
class XinguoNoiseGate extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.threshold = o.threshold || 0.01;
    this.floor = o.floor || 0.05;
    this.env = 0;
    this.gain = 1;
    this.atk = Math.exp(-1 / (sampleRate * 0.004));
    this.rel = Math.exp(-1 / (sampleRate * 0.12));
  }
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input.length) return true;
    const n = input[0].length;
    for (let i = 0; i < n; i++) {
      let peak = 0;
      for (let c = 0; c < input.length; c++) {
        const a = input[c][i] < 0 ? -input[c][i] : input[c][i];
        if (a > peak) peak = a;
      }
      const coef = peak > this.env ? this.atk : this.rel;
      this.env = this.env * coef + peak * (1 - coef);
      const target = this.env >= this.threshold ? 1 : this.floor;
      this.gain += (target - this.gain) * (target > this.gain ? 0.25 : 0.06);
      for (let c = 0; c < output.length; c++) {
        const src = input[c] || input[0];
        output[c][i] = (src[i] || 0) * this.gain;
      }
    }
    return true;
  }
}
registerProcessor('xinguo-noise-gate', XinguoNoiseGate);
`;

interface AudioGraph {
  source: MediaElementAudioSourceNode;
  nodes: AudioNode[];
  eq: string;
  panner: StereoPannerNode;
  analyser: AnalyserNode | null;
  /** 元素音量只能到 1，>1 的推子增益补在这里 */
  boost: GainNode;
  /** 响度归一化：先测电平，再用增益慢慢逼近目标 */
  normAnalyser: AnalyserNode | null;
  normGain: GainNode | null;
}

const MAX_ELEMENTS = 12;
/** 播放中允许的偏差（秒）：超过这个数才纠正，不然每帧都 seek 会一直卡在缓冲 */
const PLAY_TOLERANCE = 0.12;
/** 暂停时 seek 的判定阈值：小于它就不动，免得一帧没画又去 seek 一次 */
const SEEK_EPSILON = 0.002;
/** 主时钟和墙钟差多少就认为它停住了（缓冲/元素没放起来），改用墙钟继续走 */
const MASTER_MAX_DRIFT = 0.35;
/** 提前多久把下一段的元素建好：剪切点才第一次建元素要等元信息，画面会黑一下再闪 */
const PREFETCH_SEC = 2;

interface PoolEntry {
  el: HTMLVideoElement;
  key: string;
  assetId: string;
  usedAt: number;
}

/** 这一刻在时间线上、需要出声/占解码器的片段 */
interface MediaEntry {
  key: string;
  clip: Clip;
  track: Track;
  sourceTime: number;
  local: number;
  volumeScale: number;
  /** 祖先复合片段的速度连乘；0 = 定格，元素要停住 */
  speedScale: number;
  /** 顶层轨道：独奏只在这里生效，复合片段内部不参与 */
  topLevel: boolean;
}

export type FrameCallback = (time: number) => void;

export class PlaybackEngine {
  private pool = new Map<string, PoolEntry>();
  private images = new Map<string, HTMLImageElement>();
  /** 预览 EQ / 声像 / 电平表 / 响度用的音频链路：元素只在需要时接进 WebAudio，之后复用 */
  private audioCtx: AudioContext | null = null;
  private eqGraph = new WeakMap<HTMLVideoElement, AudioGraph>();
  /** 门限降噪 worklet 的装载状态；失败就只用高通/低通近似，界面会说明 */
  private gateStatus: "idle" | "loading" | "ready" | "failed" = "idle";
  private normalizeBuf = new Float32Array(1024);
  /** 混音面板打开时才采电平，关掉就少一圈 FFTRun */
  private meterOn = false;
  private levels = new Map<string, number>();
  private meterBuf = new Float32Array(1024);
  private raf = 0;
  private playing = false;
  private wallStart = 0;
  private wallFrom = 0;
  private onFrame: FrameCallback = () => {};
  private masterKey = "";
  private masterClip: Clip | null = null;
  /** 正向倍速：1/2/4，J/K/L 的 L 键往上翻 */
  private shuttle = 1;
  /** J 键倒放：元素全部暂停，靠 rAF 往回拨时间 */
  private reverse = false;

  /**
   * proj 默认指向活的工程；后台导出会 new 一个带工程快照的引擎，互不抢 ui.playhead。
   * interactive=false 时 scrubTo 不再动全局播放头。
   * frozenAssets：导出队列入队那一刻的素材快照。队列排着的时候用户把素材移出库，
   * 只靠全局 assetById 会取不到源，那一单就出黑帧。
   */
  constructor(
    private proj: Project = project,
    private interactive = true,
    private frozenAssets: MediaAsset[] | null = null
  ) {}

  /** 取素材：有快照就只认快照里的，找不到才算真的没有 */
  private assetOf(id: string): MediaAsset | undefined {
    if (this.frozenAssets) return this.frozenAssets.find((a) => a.id === id);
    return assetById(id);
  }

  /** 后台引擎只操作自己的元素和时钟，不能改写预览的播放状态。 */
  private setPlayingUi(on: boolean) {
    if (this.interactive) ui.playing = on;
  }

  private seekUi(time: number) {
    if (this.interactive) seekPlayhead(time);
  }

  setFrameCallback(cb: FrameCallback) {
    this.onFrame = cb;
  }

  /** 取画要用的集合：铺开复合片段后的所有带素材的条目（含转场陪跑的上一段） */
  private entriesAt(time: number): MediaEntry[] {
    const out: MediaEntry[] = [];
    for (const v of visibleDeep(time, this.proj)) {
      if (!v.clip.assetId) continue;
      out.push({
        key: v.key,
        clip: v.clip,
        track: v.track,
        sourceTime: v.sourceTime,
        local: v.local,
        volumeScale: v.volumeScale,
        speedScale: v.speedScale,
        topLevel: v.depth === 0,
      });
    }
    return out;
  }

  /** 把元素摆到该在的位置；图片走缓存 */
  private sourceFor(key: string, clip: Clip, asset: MediaAsset, sourceTime: number): FrameSource | undefined {
    if (asset.kind === "image") {
      const img = this.ensureImage(asset);
      // sourcesAt 是同步接口：只把已解码的图片交给 drawFrame，加载中的由预览补帧等待。
      return img.complete && img.naturalWidth > 0 ? img : undefined;
    }
    const entry = this.acquire(key, clip, asset.url);
    if (!entry) return undefined;
    entry.usedAt = Date.now();
    const target = this.clampSource(sourceTime, asset.duration, entry.el);
    if (Math.abs(entry.el.currentTime - target) > (this.playing ? PLAY_TOLERANCE : SEEK_EPSILON)) {
      try {
        entry.el.currentTime = target;
      } catch {
        // 还没加载出元信息时设不进去，下一帧再试
      }
    }
    if (entry.el.readyState < 2) return undefined;
    return entry.el;
  }

  private clampSource(t: number, duration: number, el: HTMLVideoElement): number {
    const end = duration > 0 ? duration : el.duration || 0;
    const max = end > 0.05 ? end - 0.05 : 0;
    return Math.max(0, Math.min(t, max));
  }

  private acquire(key: string, clip: Clip, url: string): PoolEntry | undefined {
    const hit = this.pool.get(key);
    if (hit) {
      if (hit.el.src !== url) {
        hit.el.src = url;
        hit.el.load();
      }
      return hit;
    }
    this.evictIfNeeded();
    const el = document.createElement("video");
    el.preload = "auto";
    el.crossOrigin = "anonymous";
    el.playsInline = true;
    el.src = url;
    el.style.display = "none";
    document.body.appendChild(el);
    const entry: PoolEntry = { el, key, assetId: clip.assetId, usedAt: Date.now() };
    this.pool.set(key, entry);
    el.load();
    return entry;
  }

  private evictIfNeeded() {
    if (this.pool.size < MAX_ELEMENTS) return;
    const oldest = [...this.pool.values()].sort((a, b) => a.usedAt - b.usedAt)[0];
    if (!oldest) return;
    this.release(oldest.key);
  }

  /** 混音面板开关：打开后每个出声元素都接一条 analyser，关掉就不再采样 */
  setMetering(on: boolean) {
    this.meterOn = on;
    if (!on) this.levels.clear();
  }

  /** 最近一帧各轨道的峰值电平（0~1），交给混音面板画表 */
  trackLevels(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, v] of this.levels) out[id] = v;
    return out;
  }

  private release(key: string) {
    const entry = this.pool.get(key);
    if (!entry) return;
    const graph = this.eqGraph.get(entry.el);
    if (graph) {
      for (const node of graph.nodes) node.disconnect();
      graph.source.disconnect();
      graph.panner.disconnect();
      graph.boost.disconnect();
      graph.normGain?.disconnect();
      graph.normAnalyser?.disconnect();
      graph.analyser?.disconnect();
      this.eqGraph.delete(entry.el);
    }
    entry.el.pause();
    entry.el.removeAttribute("src");
    entry.el.load();
    entry.el.remove();
    this.pool.delete(key);
  }

  /**
   * 预览音频链路：参数全部来自 audio/chain.ts 的 resolveAudioFx（轨道 + 片段合并），
   * 与导出侧的 ffmpeg 滤镜一一对位：降噪近似、EQ Biquad、压缩器、限幅、响度增益。
   * 声像用 StereoPanner 放在链路末端，和导出的 pan 滤镜位置一致。
   * 没有处理、没有声像、不开电平表、音量也不超过 1 时保持原样直出。
   */
  private applyAudioChain(
    el: HTMLVideoElement,
    fx: ResolvedAudioFx,
    pan: number,
    volume: number
  ): AudioGraph | null {
    const existing = this.eqGraph.get(el);
    if (!audioFxActive(fx) && Math.abs(pan) < 0.001 && !this.meterOn && volume <= 1.0001 && !existing) {
      return null;
    }
    if (!this.audioCtx) {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
    }
    const ctx = this.audioCtx;
    if (ctx.state === "suspended") void ctx.resume();
    if (fx.denoise > 0.001) this.ensureNoiseGate(ctx);

    let graph = existing;
    if (!graph) {
      let source: MediaElementAudioSourceNode;
      try {
        source = ctx.createMediaElementSource(el);
      } catch {
        // 元素接不进 WebAudio（个别跨源场景）就退回直出，至少不中断预览
        return null;
      }
      graph = {
        source,
        nodes: [],
        eq: "\u0000",
        panner: ctx.createStereoPanner(),
        analyser: null,
        boost: ctx.createGain(),
        normAnalyser: null,
        normGain: null,
      };
      this.eqGraph.set(el, graph);
    }
    graph.panner.pan.value = Math.max(-1, Math.min(1, pan || 0));
    const signature = `${audioFxSignature(fx)}|${this.meterOn ? 1 : 0}|${this.gateStatus === "ready" ? 1 : 0}`;
    // 参数没变、电平表也在，就直接复用现有链路
    if (graph.eq === signature && (!fx.normalize || graph.normGain)) return graph;

    for (const node of graph.nodes) node.disconnect();
    graph.source.disconnect();
    graph.panner.disconnect();
    graph.boost.disconnect();
    graph.normGain?.disconnect();
    graph.normAnalyser?.disconnect();
    graph.analyser?.disconnect();
    graph.nodes = [];
    graph.analyser = null;
    graph.normAnalyser = null;
    graph.normGain = null;

    const chain: AudioNode[] = [];
    if (fx.denoise > 0.001) {
      // 先切掉低频轰鸣和高频嘶声，再用门限压住安静段的底噪（导出的 afftdn 是频谱降噪）
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 80;
      hp.Q.value = 0.7;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 16000 - 5000 * fx.denoise;
      lp.Q.value = 0.7;
      chain.push(hp, lp);
      if (this.gateStatus === "ready") {
        try {
          chain.push(
            new AudioWorkletNode(ctx, "xinguo-noise-gate", {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              outputChannelCount: [2],
              processorOptions: previewGateParams(fx.denoise),
            })
          );
        } catch {
          this.gateStatus = "failed";
        }
      }
    }
    for (const band of fx.bands) {
      const filter = ctx.createBiquadFilter();
      filter.type = band.kind;
      filter.frequency.value = band.freq;
      filter.gain.value = band.gain;
      if (band.kind === "peaking") filter.Q.value = band.q;
      chain.push(filter);
    }
    for (const comp of fx.compressors) {
      const node = ctx.createDynamicsCompressor();
      node.threshold.value = comp.threshold;
      node.ratio.value = comp.ratio;
      node.attack.value = comp.attack / 1000;
      node.release.value = comp.release / 1000;
      chain.push(node);
    }
    const postNormalize: AudioNode[] = [];
    if (fx.limiter) {
      // 和导出的 alimiter=limit=0.95 同一道峰值保护；归一化之后还要再兜一次
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -0.45;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.1;
      if (fx.normalize) postNormalize.push(limiter);
      else chain.push(limiter);
    }
    if (fx.normalize) {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.6;
      const gain = ctx.createGain();
      gain.gain.value = 1;
      graph.normAnalyser = analyser;
      graph.normGain = gain;
    }
    if (this.meterOn) {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.5;
      graph.analyser = analyser;
    }
    graph.nodes = [...chain, ...postNormalize];

    // 推子 >1 的增益放在处理链最前面：压缩器/归一化看到的是真正要播的电平，
    // 和导出里 volume 滤镜在 acompressor 之前一致
    graph.source.connect(graph.boost);
    let tail: AudioNode = graph.boost;
    for (const node of chain) {
      tail.connect(node);
      tail = node;
    }
    if (graph.normAnalyser && graph.normGain) {
      tail.connect(graph.normAnalyser);
      graph.normAnalyser.connect(graph.normGain);
      tail = graph.normGain;
    }
    for (const node of postNormalize) {
      tail.connect(node);
      tail = node;
    }
    if (graph.analyser) {
      tail.connect(graph.analyser);
      tail = graph.analyser;
    }
    tail.connect(graph.panner);
    graph.panner.connect(ctx.destination);
    graph.eq = signature;
    return graph;
  }

  /** 装载门限降噪 worklet：只装一次，失败就退回高通/低通近似 */
  private ensureNoiseGate(ctx: AudioContext) {
    if (this.gateStatus !== "idle") return;
    if (!ctx.audioWorklet) {
      this.gateStatus = "failed";
      return;
    }
    this.gateStatus = "loading";
    const url = URL.createObjectURL(new Blob([NOISE_GATE_WORKLET], { type: "application/javascript" }));
    ctx.audioWorklet
      .addModule(url)
      .then(() => {
        this.gateStatus = "ready";
      })
      .catch(() => {
        this.gateStatus = "failed";
      })
      .finally(() => URL.revokeObjectURL(url));
  }

  /**
   * 预览响度归一化：导出用 loudnorm（EBU R128），实时链路拿不到 LUFS，
   * 退化成慢速自动增益（目标约 −18 dBFS RMS）+ 末端限幅。
   * 淡入淡出/音量包络/闪避正在主动压音量时冻结增益，避免把该小的声音又拉回去。
   */
  private applyLoudnessNormalize(
    graph: AudioGraph,
    fx: ResolvedAudioFx,
    envelope: number,
    master: number
  ) {
    if (!fx.normalize || !graph.normAnalyser || !graph.normGain) return;
    if (envelope < 0.999 || master <= 0.001) return;
    const analyser = graph.normAnalyser;
    if (this.normalizeBuf.length !== analyser.fftSize) this.normalizeBuf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(this.normalizeBuf);
    let sum = 0;
    for (const v of this.normalizeBuf) sum += v * v;
    const rms = Math.sqrt(sum / this.normalizeBuf.length);
    if (rms < 1e-4) return;
    const target = LOUDNESS_TARGET_RMS * Math.pow(10, (fx.normalizeTarget + 16) / 20) * master;
    const desired = Math.max(0.25, Math.min(4, target / rms));
    const gain = graph.normGain.gain;
    gain.value += (desired - gain.value) * 0.03;
  }

  /** 从 analyser 取一段波形算 RMS，换算成 0~1 的画表值（−60dB 以下算静音） */
  private sampleMeter(trackId: string, el: HTMLVideoElement) {
    const graph = this.eqGraph.get(el);
    if (!graph?.analyser) return;
    if (this.meterBuf.length !== graph.analyser.fftSize) this.meterBuf = new Float32Array(graph.analyser.fftSize);
    graph.analyser.getFloatTimeDomainData(this.meterBuf);
    let sum = 0;
    for (const v of this.meterBuf) sum += v * v;
    const rms = Math.sqrt(sum / this.meterBuf.length);
    const db = 20 * Math.log10(rms + 1e-8);
    const level = Math.max(0, Math.min(1, (db + 60) / 60));
    if (level > (this.levels.get(trackId) ?? 0)) this.levels.set(trackId, level);
  }

  /** 素材的预览源换了（预览副本转好、重新连了文件）：把这个素材的元素全丢掉，下次用时按新地址重建 */
  invalidateAsset(assetId: string) {
    for (const [key, entry] of [...this.pool]) if (entry.assetId === assetId) this.release(key);
    const img = this.images.get(assetId);
    if (img) {
      img.src = "";
      this.images.delete(assetId);
    }
  }

  /** 这一刻要画的所有片段的画面源 */
  sourcesAt(time: number): SourceMap {
    const map: SourceMap = new Map();
    for (const entry of this.entriesAt(time)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset) continue;
      const src = this.sourceFor(entry.key, entry.clip, asset, entry.sourceTime);
      if (src) map.set(entry.key, src);
    }
    return map;
  }

  /**
   * 声音：片段音量 × 轨道静音 × 包络 × 总音量 × 淡入淡出落到元素上，
   * 音频轨再乘一层 ducking（有人声时压低）。多轨同时响就是天然混音。
   */
  private applyAudio(time: number) {
    const audible = new Set<string>();
    const active = new Set<string>();
    const duckRanges = this.proj.ducking.enabled ? voiceRanges(this.proj) : [];
    const solo = soloActive(this.proj);
    if (this.meterOn) this.levels.clear();
    for (const entry of this.entriesAt(time)) {
      const { key, clip } = entry;
      active.add(key);
      const asset = this.assetOf(clip.assetId);
      const el = this.pool.get(key);
      if (!asset?.hasAudio) {
        if (el) el.el.muted = true;
        continue;
      }
      if (!el) continue;
      // 定格不出声；倒放也不出声（浏览器没法倒着解码音频）；声音已分离的也不出
      if (clip.freeze || clip.reverse) {
        el.el.muted = true;
        if (!el.el.paused) el.el.pause();
        continue;
      }
      if (clip.audioDetached) {
        el.el.muted = true;
        continue;
      }
      audible.add(key);
      // 轨道增益 = 轨道音量；静音/隐藏/被独奏压掉的轨道一律 0
      const soloSilenced = solo && entry.topLevel && !entry.track.solo;
      const trackGain = entry.track.muted || entry.track.hidden || soloSilenced ? 0 : entry.track.volume;
      const fade = audioEnvelope(clip, entry.track, entry.local, this.proj);
      const envelope = gainAt(clip, entry.local);
      const duck = entry.track.kind === "audio" ? duckFactorAt(time, duckRanges, this.proj) : 1;
      const master = ui.previewMuted ? 0 : ui.previewVolume;
      const vol = clip.volume * entry.volumeScale * trackGain * envelope * duck * master * fade;
      const clamped = Math.max(0, Math.min(2, vol));
      // 处理链与导出共用 resolveAudioFx（轨道 + 片段合并，淡入淡出/包络/闪避仍是独立增益）
      const fx = resolveAudioFx(entry.track, clip);
      const graph = this.applyAudioChain(el.el, fx, entry.track.pan ?? 0, clamped);
      el.el.volume = Math.min(1, clamped);
      el.el.muted = clamped <= 0.0001;
      if (graph) {
        // 元素音量上限是 1，>1 的推子增益补在处理链最前面（压缩器看到的电平和导出一致）
        graph.boost.gain.value = Math.max(1, clamped);
        this.applyLoudnessNormalize(graph, fx, fade * envelope * duck, master);
      }
      if (this.meterOn && !el.el.muted) this.sampleMeter(entry.track.id, el.el);
    }
    for (const [key, entry] of this.pool) {
      if (!audible.has(key)) {
        entry.el.muted = true;
        // 没音轨的视频仍在画面上，不能暂停：ensurePlayingElements 每帧会把它 play 回来，
        // 一个 pause 一个 play 打架，画面就是闪的。只暂停已经不在这一帧里的元素
        if (this.playing && !active.has(key)) entry.el.pause();
      }
    }
  }

  /** 挑一个片段当时钟源：最底下那条定速正向、有声/有画面的片段，换轨时不至于跳时间 */
  private pickMaster(time: number): DeepVisibleClip | null {
    for (const v of visibleDeep(time, this.proj)) {
      if (v.depth !== 0 || v.track.kind === "text") continue;
      // 定格元素是暂停的、倒放是在逐帧拨、曲线是在改 playbackRate，都拿不了当主时钟
      if (v.clip.freeze || v.clip.reverse || v.clip.compoundId) continue;
      if (v.clip.speedKeys?.length) continue;
      const entry = this.pool.get(v.key);
      if (entry && entry.el.readyState >= 2 && !entry.el.ended) return v;
    }
    return null;
  }

  private setMaster(v: DeepVisibleClip | null) {
    this.masterKey = v?.key ?? "";
    this.masterClip = v?.clip ?? null;
  }

  private timeFromMaster(): number | null {
    if (!this.masterKey || !this.masterClip) return null;
    const entry = this.pool.get(this.masterKey);
    const clip = this.masterClip;
    if (!entry || entry.el.readyState < 2 || entry.el.ended) return null;
    if (clip.freeze || clip.reverse) return null;
    const speed = clip.speed || 1;
    const t = clip.start + (entry.el.currentTime - clip.sourceIn) / speed;
    // 这一段已经放完/元素停在范围外：主时钟不能再代表时间线，得交给下一段
    if (t < clip.start - 0.05 || t >= clip.start + clip.duration - 0.001) return null;
    return t;
  }

  /** 把下一段的元素提前建好，剪切点处不用等 loadedmetadata */
  private prefetchUpcoming(time: number) {
    const horizon = time + PREFETCH_SEC;
    // 当前帧和即将入场的图片都提前开始解码，避免播放到剪切点才第一次加载。
    for (const entry of this.entriesAt(time)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (asset?.kind === "image") this.ensureImage(asset);
    }
    const load = (clip: Clip, key: string) => {
      if (!clip.assetId || clip.freeze) return false;
      const asset = this.assetOf(clip.assetId);
      if (!asset) return false;
      if (asset.kind === "image") {
        this.ensureImage(asset);
        return false;
      }
      if (this.pool.has(key)) return false;
      if (this.pool.size >= MAX_ELEMENTS - 2) return true;
      this.acquire(key, clip, asset.url);
      return false;
    };
    for (const track of this.proj.tracks) {
      if (track.kind === "text" || track.hidden) continue;
      for (const clip of track.clips) {
        if (clip.start <= time || clip.start > horizon) continue;
        // 复合片段：内部的素材也得提前建好，不然一进嵌套就黑
        if (clip.compoundId) {
          const comp = this.proj.compounds.find((c) => c.id === clip.compoundId);
          if (comp) {
            for (const inner of comp.tracks) {
              if (inner.hidden) continue;
              for (const child of inner.clips) {
                if (load(child, `${clip.id}/${child.id}`)) return;
              }
            }
          }
          continue;
        }
        if (load(clip, clip.id)) return;
      }
    }
  }

  async play() {
    if (this.playing) return;
    this.playing = true;
    this.setPlayingUi(true);
    this.reverse = false;
    const total = this.projDuration();
    // 在结尾按播放要倒回开头，墙钟也得跟着从 0 起算，不然一开就判定播完
    if (ui.playhead >= total - 1 / this.proj.fps) this.seekUi(0);
    this.setMaster(this.pickMaster(ui.playhead));
    this.wallStart = performance.now();
    this.wallFrom = ui.playhead;
    for (const entry of this.entriesAt(ui.playhead)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset) continue;
      if (asset.kind === "image") {
        this.ensureImage(asset);
        continue;
      }
      const pool = this.acquire(entry.key, entry.clip, asset.url);
      if (!pool) continue;
      // 定格只停在入点；倒放靠每帧往回拨，先摆到位并保持暂停
      if (entry.clip.freeze || entry.clip.reverse) {
        pool.el.pause();
        this.syncElement(pool, entry.sourceTime, asset.duration);
        continue;
      }
      // 无声视频也要放：它还在画面上，单独用暂停去省资源会和每帧的 play 打架
      pool.el.playbackRate = Math.max(0.25, Math.min(16, speedAt(entry.clip, entry.local) * entry.speedScale * this.shuttle));
      void pool.el.play().catch(() => {});
    }
    this.loop();
  }

  pause() {
    const wasPlaying = this.playing;
    this.playing = false;
    this.setPlayingUi(false);
    this.reverse = false;
    this.shuttle = 1;
    if (!wasPlaying) return;
    cancelAnimationFrame(this.raf);
    for (const [, entry] of this.pool) entry.el.pause();
  }

  toggle() {
    if (this.playing) this.pause();
    else void this.play();
  }

  get isPlaying() {
    return this.playing;
  }

  get shuttleRate(): number {
    return this.playing ? this.shuttle : 0;
  }

  get isReverse(): boolean {
    return this.playing && this.reverse;
  }

  /** L：暂停时从 1× 开播；播放中 1 → 2 → 4 往上翻 */
  shuttleForward() {
    if (this.reverse || !this.playing) {
      this.pause();
      this.shuttle = 1;
      void this.play();
      return;
    }
    if (this.shuttle >= 4) return;
    this.shuttle *= 2;
    this.wallStart = performance.now();
    this.wallFrom = ui.playhead;
    this.applyShuttleRate();
  }

  /** J：倒放。1 → 2 → 4 往上翻（浏览器不支持负 playbackRate，只能逐帧往回拨） */
  shuttleBackward() {
    if (!this.reverse || !this.playing) {
      this.pause();
      this.reverse = true;
      this.shuttle = 1;
      this.startReverse();
      return;
    }
    if (this.shuttle >= 4) return;
    this.shuttle *= 2;
  }

  private applyShuttleRate() {
    for (const entry of this.entriesAt(ui.playhead)) {
      if (entry.clip.freeze || entry.clip.reverse) continue;
      const pool = this.pool.get(entry.key);
      if (!pool) continue;
      pool.el.playbackRate = Math.max(0.25, Math.min(16, speedAt(entry.clip, entry.local) * this.shuttle));
    }
  }

  private startReverse() {
    this.playing = true;
    this.setPlayingUi(true);
    cancelAnimationFrame(this.raf);
    for (const [, entry] of this.pool) entry.el.pause();
    this.wallStart = performance.now();
    this.raf = requestAnimationFrame(this.reverseLoop);
  }

  /** 倒放循环：时间往回走，元素每帧拨到对应位置。倒放没有声音，预览只求画面跟得上 */
  private reverseLoop = () => {
    if (!this.playing || !this.reverse) return;
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.wallStart) / 1000);
    this.wallStart = now;
    const t = ui.playhead - dt * this.shuttle;
    if (t <= 0) {
      this.seekUi(0);
      this.onFrame(0);
      this.pause();
      return;
    }
    this.seekUi(t);
    for (const entry of this.entriesAt(t)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset || asset.kind === "image") continue;
      const pool = this.pool.get(entry.key);
      if (!pool) continue;
      pool.el.pause();
      this.syncElement(pool, entry.sourceTime, asset.duration);
    }
    this.onFrame(t);
    this.raf = requestAnimationFrame(this.reverseLoop);
  };

  private loop = () => {
    if (!this.playing) return;
    const total = this.projDuration();
    const now = performance.now();
    const wall = this.wallFrom + ((now - this.wallStart) / 1000) * this.shuttle;
    this.prefetchUpcoming(ui.playhead);

    // 主片段放完（或被定格/换掉）时时钟必须交给此刻该出画面的下一段；
    // 交不出去就退回墙钟。否则播放头钉在剪切点上，下一段元素被反复 seek 回
    // 自己的第一帧——看上去就是画面闪个不停、而且永远走不过这个剪切点。
    let t = this.timeFromMaster();
    if (t === null) {
      const next = this.pickMaster(ui.playhead);
      if ((next?.key ?? "") !== this.masterKey) this.setMaster(next);
      t = this.timeFromMaster();
    }
    // 主时钟跟墙钟差太多说明它停住了（缓冲、元素没放起来），这一帧改用墙钟接管
    if (t === null || Math.abs(t - wall) > MASTER_MAX_DRIFT) {
      this.setMaster(null);
      t = wall;
    }
    this.wallFrom = t;
    this.wallStart = now;

    if (t >= total) {
      if (ui.loop) {
        this.seekUi(0);
        this.setMaster(null);
        this.wallFrom = 0;
        this.wallStart = performance.now();
      } else {
        this.seekUi(total);
        this.onFrame(total);
        this.pause();
        return;
      }
    } else {
      this.seekUi(t);
    }
    this.applyAudio(ui.playhead);
    this.ensurePlayingElements();
    this.onFrame(ui.playhead);
    this.raf = requestAnimationFrame(this.loop);
  };

  /** 播放途中新进入画面的片段要补一次 play，不然它停着不动只有画面没有声音 */
  private ensurePlayingElements() {
    if (!this.playing) return;
    for (const entry of this.entriesAt(ui.playhead)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset || asset.kind === "image") continue;
      const pool = this.pool.get(entry.key);
      if (!pool) continue;
      const target = this.clampSource(entry.sourceTime, asset.duration, pool.el);
      if (Math.abs(pool.el.currentTime - target) > PLAY_TOLERANCE) {
        try {
          pool.el.currentTime = target;
        } catch {
          // 元信息没到，下一帧再试
        }
      }
      if (entry.clip.freeze || entry.clip.reverse) {
        if (!pool.el.paused) pool.el.pause();
        continue;
      }
      // 外层复合片段定格：里面的元素也跟着停住，别让画面继续往前跑
      if (entry.speedScale <= 0.001) {
        if (!pool.el.paused) pool.el.pause();
        continue;
      }
      if (pool.el.paused && pool.el.readyState >= 2) {
        void pool.el.play().catch(() => {});
      }
      // 速度曲线每帧都在变：playbackRate 跟着走，声音才不会跟画面脱节；外层复合的速度也乘进来
      const rate = Math.max(0.25, Math.min(16, speedAt(entry.clip, entry.local) * entry.speedScale * this.shuttle));
      if (Math.abs(pool.el.playbackRate - rate) > 0.01) pool.el.playbackRate = rate;
    }
  }

  /** 拖播放头：把所有元素摆到该在的位置，不追求立刻出画（下一帧 rAF 会补上） */
  seek(time: number) {
    this.seekUi(time);
    this.wallStart = performance.now();
    this.wallFrom = ui.playhead;
    // 播放中被拖到别处：主时钟还停在老位置，不换掉会把播放头拽回去
    this.setMaster(null);
    for (const entry of this.entriesAt(ui.playhead)) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset) continue;
      if (asset.kind === "image") {
        this.sourceFor(entry.key, entry.clip, asset, entry.sourceTime);
        continue;
      }
      const pool = this.acquire(entry.key, entry.clip, asset.url);
      if (pool) this.syncElement(pool, entry.sourceTime, asset.duration);
    }
    this.applyAudio(ui.playhead);
    this.onFrame(ui.playhead);
  }

  private syncElement(entry: PoolEntry, sourceTime: number, duration: number) {
    const target = this.clampSource(sourceTime, duration, entry.el);
    if (Math.abs(entry.el.currentTime - target) > SEEK_EPSILON) {
      try {
        entry.el.currentTime = target;
      } catch {
        // 元信息还没到，等 scrubTo 再试一次
      }
    }
  }

  /**
   * 逐帧取画：暂停所有元素，把每个可见片段精确 seek 到位并等 seeked 回来。
   * 导出与「拖到某一帧要看准」都走这里；返回这一帧的画面源。
   */
  async scrubTo(time: number): Promise<SourceMap> {
    if (this.playing) this.pause();
    // 后台导出引擎不能动全局播放头，否则预览会跟着一帧一帧乱跳
    this.seekUi(time);
    const list = this.entriesAt(time);
    const waits: Promise<void>[] = [];
    const images = new Map<string, HTMLImageElement>();
    for (const entry of list) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset) continue;
      if (asset.kind === "image") {
        const img = this.ensureImage(asset);
        images.set(entry.key, img);
        waits.push(this.waitImage(img));
        continue;
      }
      const pool = this.acquire(entry.key, entry.clip, asset.url);
      if (!pool) continue;
      pool.usedAt = Date.now();
      pool.el.pause();
      const target = this.clampSource(entry.sourceTime, asset.duration, pool.el);
      waits.push(
        new Promise<void>((resolve) => {
          if (Math.abs(pool.el.currentTime - target) < SEEK_EPSILON && pool.el.readyState >= 2) return resolve();
          const done = () => {
            pool.el.removeEventListener("seeked", done);
            pool.el.removeEventListener("error", done);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 4000);
          pool.el.addEventListener("seeked", done);
          pool.el.addEventListener("error", done);
          if (pool.el.readyState < 1) {
            pool.el.addEventListener(
              "loadedmetadata",
              () => {
                try {
                  pool.el.currentTime = target;
                } catch {
                  done();
                }
              },
              { once: true }
            );
          } else {
            try {
              pool.el.currentTime = target;
            } catch {
              done();
            }
          }
        })
      );
    }
    await Promise.all(waits);
    const map: SourceMap = new Map();
    for (const entry of list) {
      const asset = this.assetOf(entry.clip.assetId);
      if (!asset) continue;
      if (asset.kind === "image") {
        const img = images.get(entry.key);
        if (img?.complete && img.naturalWidth) map.set(entry.key, img);
        continue;
      }
      const pool = this.pool.get(entry.key);
      if (pool && pool.el.readyState >= 2 && sourceSize(pool.el).w > 0) map.set(entry.key, pool.el);
    }
    return map;
  }

  private ensureImage(asset: MediaAsset): HTMLImageElement {
    let img = this.images.get(asset.id);
    if (!img || img.getAttribute("src") !== asset.url) {
      img = new Image();
      img.crossOrigin = "anonymous";
      img.src = asset.url;
      this.images.set(asset.id, img);
    }
    return img;
  }

  private waitImage(img: HTMLImageElement): Promise<void> {
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        img.removeEventListener("load", done);
        img.removeEventListener("error", done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      img.addEventListener("load", done);
      img.addEventListener("error", done);
    });
  }

  /** 预热：把当前时间线上的片段元素都建好并加载元信息，导出前调一次能少等很多 */
  async warmUp(): Promise<void> {
    const ids = new Set<string>();
    const found: { clip: Clip; key: string }[] = [];
    forEachClipDeep((clip, key) => {
      if (clip.assetId) found.push({ clip, key });
    }, this.proj);
    for (const { clip, key } of found) {
      const asset = this.assetOf(clip.assetId);
      if (!asset || asset.kind === "image") {
        if (asset) this.ensureImage(asset);
        continue;
      }
      ids.add(key);
      this.acquire(key, clip, asset.url);
    }
    await Promise.all(
      [...this.pool.values()]
        .filter((e) => ids.has(e.key))
        .map(
          (e) =>
            new Promise<void>((resolve) => {
              if (e.el.readyState >= 1) return resolve();
              const t = setTimeout(resolve, 8000);
              e.el.addEventListener("loadedmetadata", () => { clearTimeout(t); resolve(); }, { once: true });
              e.el.addEventListener("error", () => { clearTimeout(t); resolve(); }, { once: true });
            })
        )
    );
  }

  /** 导出前把所有声音关掉：导出的音轨由 ffmpeg 从源文件混，浏览器这边再响就是双份 */
  muteAll() {
    for (const [, entry] of this.pool) {
      entry.el.muted = true;
      entry.el.pause();
    }
  }

  activeElementCount() {
    return this.pool.size;
  }

  dispose() {
    this.pause();
    for (const key of [...this.pool.keys()]) this.release(key);
    for (const img of this.images.values()) img.src = "";
    this.images.clear();
    // 关掉音频链路：导出用的临时引擎每导一次新建一个，不关会一直攒 AudioContext。
    // 主引擎是单例，下次用到声音时会重新建上下文，门限降噪 worklet 也要重新装载。
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.eqGraph = new WeakMap();
    this.gateStatus = "idle";
  }

  private projDuration(): number {
    let end = 0;
    for (const t of this.proj.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
    return Math.max(end, 1 / this.proj.fps);
  }
}
