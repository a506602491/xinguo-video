/**
 * 录屏 / 摄像头录制：浏览器提供画面，MediaRecorder 编成 WebM 落盘。
 *
 * 和麦克风录音不同，视频走 MediaRecorder 而不是 PCM：一帧 720p 的原始像素几十 MB，
 * 先编码再落盘才不会把内存吃光。WebM（VP8/VP9 + Opus）是 WebView2 自带解码器能吃的格式，
 * 导入后如果个别版本解不动，素材库原有的「转 H.264 预览副本」会兜住。
 *
 * 屏幕采集要用户在系统弹窗里选共享哪块屏，并勾选「共享音频」才有系统声音；
 * WebView2 的运行时版本不一定带屏幕采集，打不开时这里给出明确原因，别让按钮看起来像没反应。
 */

export type CaptureKind = "screen" | "camera";

export interface CaptureResult {
  name: string;
  bytes: Uint8Array;
  /** 实际录了几秒 */
  seconds: number;
}

export interface Capturer {
  /** 停录并拿到 WebM；太短会抛错 */
  stop(): Promise<CaptureResult>;
  /** 放弃这次录制（关窗、用户取消） */
  cancel(): void;
}

export interface CaptureOptions {
  /** 用户从系统界面点「停止共享」时回调，界面据此走正常的停止入库流程 */
  onEnded?: () => void;
}

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

export function captureSupported(kind: CaptureKind): boolean {
  if (typeof navigator === "undefined" || typeof MediaRecorder === "undefined") return false;
  const md = navigator.mediaDevices;
  if (!md) return false;
  return kind === "screen" ? typeof md.getDisplayMedia === "function" : typeof md.getUserMedia === "function";
}

function pickMime(): string {
  for (const m of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      // 个别内核 isTypeSupported 会抛，继续试下一个
    }
  }
  return "";
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function openStream(kind: CaptureKind): Promise<MediaStream> {
  const md = navigator.mediaDevices;
  if (kind === "screen") {
    if (typeof md.getDisplayMedia !== "function") {
      throw new Error("这个 WebView 版本没有屏幕采集接口，请在系统里用录屏软件录好再导入");
    }
    try {
      return await md.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
    } catch (e) {
      // 有的运行时不允许屏幕音频：去掉音频再要一次，画面先录上
      if (e instanceof DOMException && (e.name === "NotSupportedError" || e.name === "TypeError")) {
        return await md.getDisplayMedia({ video: { frameRate: { ideal: 30 } } });
      }
      throw new Error("没拿到屏幕采集权限：请在系统弹窗里选择要共享的屏幕");
    }
  }
  try {
    return await md.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: true,
    });
  } catch (e) {
    // 没麦克风但摄像头可用时，静音也让它录
    if (e instanceof DOMException && (e.name === "NotFoundError" || e.name === "NotSupportedError")) {
      try {
        return await md.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
      } catch {
        throw new Error("打不开摄像头：请确认设备没被别的程序占用，并在系统设置里允许本应用访问摄像头");
      }
    }
    throw new Error("打不开摄像头：请确认设备没被别的程序占用，并在系统设置里允许本应用访问摄像头");
  }
}

export async function startCapture(kind: CaptureKind, options: CaptureOptions = {}): Promise<Capturer> {
  if (!captureSupported(kind)) {
    throw new Error(kind === "screen" ? "这个环境不支持录屏，请在桌面版里操作" : "这个环境没有摄像头接口，请在桌面版里操作");
  }
  const mime = pickMime();
  if (!mime) throw new Error("这个环境没有可用的 WebM 编码器，录不了视频");

  const stream = await openStream(kind);
  const rec = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: 6_000_000,
    audioBitsPerSecond: 128_000,
  });
  const chunks: Blob[] = [];
  const startedAt = performance.now();
  let settled = false;
  let cancelled = false;
  let resolveResult: ((r: CaptureResult) => void) | null = null;
  let rejectResult: ((e: Error) => void) | null = null;
  const result = new Promise<CaptureResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const video = stream.getVideoTracks()[0];

  const teardown = () => {
    video?.removeEventListener("ended", onTrackEnded);
    for (const t of stream.getTracks()) {
      try {
        t.stop();
      } catch {
        // 已经停了就算了
      }
    }
  };

  function onTrackEnded() {
    // 用户在系统共享条上点了「停止共享」：MediaRecorder 会自己收尾，这里只提醒界面
    if (cancelled) return;
    options.onEnded?.();
  }

  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  rec.onerror = (e) => {
    if (settled) return;
    settled = true;
    teardown();
    const err = (e as unknown as { error?: DOMException }).error;
    rejectResult?.(new Error(err?.message || "录制中途出错了"));
  };
  rec.onstop = async () => {
    if (settled) return;
    settled = true;
    teardown();
    if (cancelled) return;
    try {
      const seconds = (performance.now() - startedAt) / 1000;
      if (seconds < 0.6) throw new Error("录得太短了，多录两秒再停");
      const blob = new Blob(chunks, { type: mime.split(";")[0] });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!bytes.length) throw new Error("这次没有录到画面数据");
      const at = stamp();
      resolveResult?.({
        name: `${kind === "screen" ? "录屏" : "摄像头"} ${at}.webm`,
        bytes,
        seconds,
      });
    } catch (e) {
      rejectResult?.(e instanceof Error ? e : new Error("录制结果读不出来"));
    }
  };

  video?.addEventListener("ended", onTrackEnded);
  rec.start(1000);

  return {
    stop() {
      // 系统已经结束共享时 MediaRecorder 可能已经是 inactive，直接等 onstop 的收尾结果
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // 已经停了
        }
      }
      return result;
    },
    cancel() {
      cancelled = true;
      if (rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // 已经停了
        }
      }
      teardown();
    },
  };
}
