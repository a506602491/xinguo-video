/**
 * WebCodecs 硬件编码：canvas 上的每一帧编成 H.264 annexb 裸流。
 *
 * 选 annexb 是因为 ffmpeg 能用 `-f h264` 直接从 stdin 读它、`-c:v copy` 封进 MP4，
 * 中间不再转一次码（转码会掉一代画质，还会把 CPU 吃满）。
 *
 * 「硬件编码」在 Windows 上就是显卡驱动里的 NVENC / QSV / AMF：浏览器只暴露
 * prefer-hardware 这个偏好，具体走哪家由 WebView2 和驱动决定。
 * 用户选了「优先硬件」但机器上没有可用的硬件编码器时，这里自动退到软件编码，
 * 不让导出直接失败；编码中途驱动崩了则抛 EncoderError，由导出层整体退到软件重来。
 *
 * 只给 H.264：WebView2 上它的硬编最稳；HEVC 在不同机器/驱动上支持情况不一致，
 * 编不出来就是导出失败，不如不给这个选项。
 */
import { VIDEO_CODEC } from "../presets";

export interface EncoderSink {
  onChunk(bytes: Uint8Array): void | Promise<void>;
}

/** auto = 让浏览器自己挑（通常有硬编就用硬编）；hardware / software = 用户明确指定 */
export type HardwarePref = "auto" | "hardware" | "software";

export interface EncoderConfig {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  sink: EncoderSink;
  hardware?: HardwarePref;
}

/** 编码器自身报错（配置失败、驱动异常）时统一用它，导出层据此决定要不要退到软件 */
export class EncoderError extends Error {
  /** 出错时实际用的是哪一档，导出层据此判断「退到软件还有没有意义」 */
  readonly acceleration: "hardware" | "software" | "auto";

  constructor(message: string, acceleration: "hardware" | "software" | "auto" = "auto") {
    super(message);
    this.name = "EncoderError";
    this.acceleration = acceleration;
  }
}

/** 分辨率对应的 H.264 profile-level：等级不够，编码器会直接拒绝这个配置 */
function codecFor(width: number, height: number): string[] {
  const px = width * height;
  if (px > 1920 * 1080) return ["avc1.640034", "avc1.640033", VIDEO_CODEC];
  if (px > 1280 * 720) return ["avc1.640028", "avc1.640029", VIDEO_CODEC];
  return ["avc1.64001f", "avc1.42001f", VIDEO_CODEC];
}

export function encoderSupported(): boolean {
  return typeof VideoEncoder !== "undefined";
}

type Acceleration = "no-preference" | "prefer-hardware" | "prefer-software";

/** 候选配置的顺序：用户选的偏好在前，真不支持就顺着往下退，最后总能落到浏览器默认 */
function accelerationOrder(pref: HardwarePref): Acceleration[] {
  if (pref === "hardware") return ["prefer-hardware", "prefer-software", "no-preference"];
  if (pref === "software") return ["prefer-software", "no-preference"];
  return ["no-preference"];
}

interface PickResult {
  config: VideoEncoderConfig;
  acceleration: "hardware" | "software" | "auto";
}

async function pickConfig(cfg: EncoderConfig, order: Acceleration[]): Promise<PickResult | null> {
  for (const acceleration of order) {
    for (const codec of codecFor(cfg.width, cfg.height)) {
      const candidate: VideoEncoderConfig = {
        codec,
        width: cfg.width,
        height: cfg.height,
        framerate: cfg.fps,
        bitrate: cfg.bitrate,
        avc: { format: "annexb" },
        hardwareAcceleration: acceleration,
        latencyMode: "quality",
      };
      const support = await VideoEncoder.isConfigSupported(candidate).catch(
        (): VideoEncoderSupport => ({ supported: false })
      );
      if (support.supported) {
        return {
          config: support.config ?? candidate,
          acceleration: acceleration === "prefer-hardware" ? "hardware" : acceleration === "prefer-software" ? "software" : "auto",
        };
      }
    }
  }
  return null;
}

/** 探一下这台机器在目标分辨率下有没有硬件编码器；弹窗里据此显示「可用/只有软件」 */
export async function probeEncoder(
  width: number,
  height: number,
  fps: number,
  bitrate: number
): Promise<{ hardware: boolean; software: boolean }> {
  if (!encoderSupported()) return { hardware: false, software: false };
  const base: EncoderConfig = { width, height, fps, bitrate, sink: { onChunk: () => {} } };
  const [hardware, software] = await Promise.all([
    pickConfig(base, ["prefer-hardware"]),
    pickConfig(base, ["prefer-software"]),
  ]);
  return { hardware: !!hardware, software: !!software };
}

export interface FrameEncoder {
  /** 编一帧；source 通常是那张合成用的 canvas */
  push(source: CanvasImageSource, index: number): Promise<void>;
  flush(): Promise<void>;
  close(): void;
  readonly config: VideoEncoderConfig;
  /** 实际用上的那一档（auto 表示浏览器自己挑的，不保证是硬件） */
  readonly acceleration: "hardware" | "software" | "auto";
}

export async function createFrameEncoder(cfg: EncoderConfig): Promise<FrameEncoder> {
  if (!encoderSupported()) throw new EncoderError("这个环境没有 WebCodecs，编不了视频");
  const pref = cfg.hardware ?? "auto";
  const picked = await pickConfig(cfg, accelerationOrder(pref));
  if (!picked) {
    throw new EncoderError(
      pref === "hardware"
        ? "这台机器的显卡编码器不接受当前分辨率/码率，也没能退回软件编码"
        : "这台机器不支持 H.264 硬件/软件编码，导出不了"
    );
  }
  const frameDuration = Math.round(1_000_000 / cfg.fps);
  const accel = picked.acceleration;

  // 编码器的 error 回调是异步的，throw 出去没人接；先记下来，下一次 push/flush 再抛
  let failure: EncoderError | null = null;
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      try {
        const pending = cfg.sink.onChunk(bytes);
        // sink 是异步写管道时，rejection 不会自己冒出来：同步 throw 和 Promise 拒绝都记成失败
        if (pending && typeof pending.catch === "function") {
          pending.catch((e: unknown) => {
            failure = failure ?? new EncoderError(`写编码流失败：${e instanceof Error ? e.message : String(e)}`, accel);
          });
        }
      } catch (e) {
        failure = new EncoderError(`写编码流失败：${e instanceof Error ? e.message : String(e)}`, accel);
      }
    },
    error: (e) => {
      failure = new EncoderError(`编码器报错：${e?.message ?? e}`, accel);
    },
  });
  try {
    encoder.configure(picked.config);
  } catch (e) {
    throw new EncoderError(`编码器不接受这组参数：${e instanceof Error ? e.message : String(e)}`, accel);
  }

  const keyEvery = Math.max(1, Math.round(cfg.fps * 2));

  return {
    config: picked.config,
    acceleration: picked.acceleration,
    async push(source, index) {
      if (failure) throw failure;
      const frame = new VideoFrame(source, {
        timestamp: Math.round(index * frameDuration),
        duration: frameDuration,
      });
      try {
        encoder.encode(frame, { keyFrame: index % keyEvery === 0 });
      } catch (e) {
        throw new EncoderError(`编码第 ${index + 1} 帧失败：${e instanceof Error ? e.message : String(e)}`, accel);
      } finally {
        frame.close();
      }
      // 编码队列堆太高就先等一等，不然内存里全是没编完的帧
      while (encoder.encodeQueueSize > 6) {
        if (failure) throw failure;
        await new Promise((resolve) => setTimeout(resolve, 8));
      }
    },
    async flush() {
      if (failure) throw failure;
      try {
        await encoder.flush();
      } catch (e) {
        throw new EncoderError(`编码收尾失败：${e instanceof Error ? e.message : String(e)}`, accel);
      }
      if (failure) throw failure;
    },
    close() {
      if (encoder.state !== "closed") encoder.close();
    },
  };
}
