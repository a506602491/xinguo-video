/**
 * 麦克风录音：直接编成 16-bit PCM WAV。
 *
 * 没用 MediaRecorder——它给的是 webm/opus，而素材类型判定（localFiles.kindOfName）会把 .webm 当成视频，
 * 铺到音频轨上、再交给 ffmpeg 混音都要多绕一圈。WAV 是无损、够简单，录音素材和普通音频文件走同一条路。
 *
 * 用 ScriptProcessorNode 而不是 AudioWorklet：前者在 WebView2 里到处能用，
 * 后者要单独加载 worklet 模块，为了几秒配音不值得。
 */

export interface Recording {
  name: string;
  bytes: Uint8Array;
  /** 实际录了几秒 */
  seconds: number;
}

export interface Recorder {
  /** 停录并拿到 WAV；太短会抛错 */
  stop(): Promise<Recording>;
  /** 直接放弃这次录音（关窗、用户取消） */
  cancel(): void;
}

export function recordingSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof (globalThis as { AudioContext?: unknown }).AudioContext !== "undefined"
  );
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const str = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let at = 44;
  for (let i = 0; i < samples.length; i++, at += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

export async function startRecording(): Promise<Recorder> {
  if (!recordingSupported()) throw new Error("这个环境没有麦克风接口，请在桌面版里录音");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch {
    throw new Error("打不开麦克风：请在系统设置里允许本应用访问麦克风");
  }
  const ctx = new AudioContext();
  await ctx.resume();
  const source = ctx.createMediaStreamSource(stream);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let closed = false;
  node.onaudioprocess = (e) => {
    if (!closed) chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  // ScriptProcessor 要连到 destination 才会被驱动；中间串一个 0 增益，别把麦克风回放出来
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);

  const teardown = () => {
    closed = true;
    node.onaudioprocess = null;
    try {
      source.disconnect();
      node.disconnect();
      mute.disconnect();
    } catch {
      // 已经断开就算了
    }
    for (const t of stream.getTracks()) t.stop();
    void ctx.close();
  };

  return {
    async stop() {
      const sampleRate = ctx.sampleRate;
      const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.length;
      }
      teardown();
      const seconds = all.length / sampleRate;
      if (seconds < 0.3) throw new Error("录得太短了，按住多说一句再停");
      return { name: `录音 ${stamp()}.wav`, bytes: encodeWav(all, sampleRate), seconds };
    },
    cancel() {
      if (!closed) teardown();
    },
  };
}
