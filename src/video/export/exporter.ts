/**
 * 导出：逐帧合成 → WebCodecs 编 H.264 → 管道喂 ffmpeg → ffmpeg 混音轨并封 MP4/MOV/GIF。
 *
 * 逐帧走「暂停 + 精确 seek」而不是让视频实时播放去抓帧：实时抓帧只要机器慢一点就会丢帧，
 * 丢帧在成片里表现为动作跳一下，而用户看不出是哪里丢的。暂停 seek 慢一些（大致与片子等长），
 * 但每一帧都落在正确的时间点上——宁可慢，不要错。
 *
 * 只导音频时不启动编码器和画布，直接把 ffmpeg 的 stdin 关掉等它混完：没有画面帧，
 * 但 filter_complex 里的源文件输入和混音照样跑。
 */
import { appCacheDir, join } from "@tauri-apps/api/path";
import { mkdir, remove, stat, writeFile } from "@tauri-apps/plugin-fs";
import { startExportJob, type ExportJob } from "../../api/videoExport";
import { durationOf, forEachClipDeep, project, visibleDeep } from "../project";
import type { PlaybackEngine } from "../playback/engine";
import { drawFrame } from "../render/composite";
import { GIF_FPS, GIF_MAX_SIDE, type AudioExportFormat, type ExportAspectFit, type ExportFormat } from "../presets";
import { buildSrt } from "../subtitles";
import type { MediaAsset, Project, Track } from "../types";
import { createFrameEncoder, encoderSupported, EncoderError, type FrameEncoder, type HardwarePref } from "./encoder";
import { buildAudioArgs, buildFfmpegArgs, buildGifArgs, buildTwoPassArgs, collectAudioSegments } from "./ffmpegArgs";
import { drawFitted } from "./aspect";
import { ensurePersonModel } from "../render/person";

export interface ExportProgress {
  phase: "准备中" | "编码中" | "封装中" | "转码中" | "完成";
  /** 需要额外说明时带上（例如硬件编码失败、已退回软件重来） */
  note?: string;
  frame: number;
  totalFrames: number;
  /** 0~1 */
  percent: number;
  /** 前端这边每秒编出多少帧，用来估剩余时间 */
  fpsNow: number;
  /** 还剩多少秒（估）；估不出是 -1 */
  etaSec: number;
  ffmpegTime: number;
}

/** 取消就把它置 true；导出循环每帧看一次 */
export interface CancellationToken {
  cancelled: boolean;
}

/** 字幕怎么进成片：烧进画面 / 封成可开关的字幕轨 / 不带字幕 */
export type SubtitleMode = "burn" | "soft" | "none";

/**
 * 画面编码方式：
 *   hardware  WebCodecs 硬件 H.264 → ffmpeg 直接 copy（默认，最快）
 *   x264-2pass 先编一份高码率中间片，再用 libx264 两遍压到目标码率（软件，慢）
 *   hevc10   在同一路 ffmpeg 里用 libx265 编成 10-bit（软件，慢；画布仍是 8-bit SDR）
 */
export type VideoEncodeMode = "hardware" | "x264-2pass" | "hevc10";

export interface ExportOptions {
  outPath: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  /** 容器/产物类型，默认 MP4 */
  format?: ExportFormat;
  /** 字幕模式，默认烧进画面 */
  subtitleMode?: SubtitleMode;
  /** 画面编码方式，默认硬件 H.264 */
  encodeMode?: VideoEncodeMode;
  /** WebCodecs 的加速偏好，默认让浏览器挑；选 hardware 失败会自动退到 software 重来 */
  hardware?: HardwarePref;
  /** 只导音频时的编码：m4a(AAC) 或 mp3 */
  audioFormat?: AudioExportFormat;
  /** 导出范围（时间线绝对秒）；不传就是整条 */
  range?: { start: number; end: number };
  /** 画幅适配：native 按目标画布重排（默认），其余把整帧缩放贴进成片画布 */
  aspectFit?: ExportAspectFit;
  /** 音轨码率（bps），默认 AAC 192k；平台预设会带自己的值 */
  audioBitrate?: number;
  engine: PlaybackEngine;
  token: CancellationToken;
  onProgress: (p: ExportProgress) => void;
  /** 工程快照：后台队列用冻结副本，不传就用正在编辑的这份 */
  proj?: Project;
}

export interface ExportResult {
  frames: number;
  seconds: number;
  size: number;
  outPath: string;
}

export class ExportCancelled extends Error {
  constructor() {
    super("导出已取消");
  }
}

/**
 * 收尾 ffmpeg：取消时立刻把进程停掉，别让用户对着「封装中/转码中」干等。
 * 只靠「起跑前看一眼取消标记」是不够的——封装和两遍转码恰恰是最长的一段等待。
 */
async function finishJob(job: ExportJob, token: CancellationToken): Promise<void> {
  if (token.cancelled) {
    await job.cancel().catch(() => {});
    throw new ExportCancelled();
  }
  let killing = false;
  const poll = setInterval(() => {
    if (killing || !token.cancelled) return;
    killing = true;
    void job.cancel().catch(() => {});
  }, 120);
  try {
    await job.end();
  } catch (e) {
    if (token.cancelled) throw new ExportCancelled();
    throw e;
  } finally {
    clearInterval(poll);
  }
  if (token.cancelled) throw new ExportCancelled();
}

/** 文件大小拿不到不影响「导出成功」这个结论 */
async function sizeOf(path: string): Promise<number> {
  try {
    return Number((await stat(path)).size ?? 0);
  } catch {
    return 0;
  }
}

/** GIF 要缩到长边 720 以内，且宽高取偶数（调色板缩放对奇数尺寸不友好） */
function gifCanvasSize(width: number, height: number): { w: number; h: number } {
  const scale = Math.min(1, GIF_MAX_SIDE / Math.max(1, width, height));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { w: even(width), h: even(height) };
}

/** 软字幕/不导出字幕时画面不画文字；标注（箭头/框/手绘）不是字幕，得留着 */
function withoutText(proj: Project): Project {
  const hide = (tracks: Track[]): Track[] =>
    tracks.map((t) => (t.kind === "text" ? { ...t, clips: t.clips.filter((c) => !!c.shape) } : t));
  return { ...proj, tracks: hide(proj.tracks), compounds: proj.compounds.map((c) => ({ ...c, tracks: hide(c.tracks) })) };
}

/**
 * 补帧只能发生在同一组画面源之间：跨硬切/多机位/嵌套剪切时，第二帧会换 clip，
 * 这时混合整帧会把切点两侧叠在一起。clip 引用相同即代表源时间映射也没有变化。
 */
export function frameBlendCompatible(proj: Project, from: number, to: number): boolean {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return false;
  const first = visibleDeep(from, proj).filter((v) => v.track.kind !== "audio");
  if (!first.some((v) => v.depth === 0 && v.clip.kind === "video" && v.clip.smooth && !v.clip.compoundId)) return false;
  const second = visibleDeep(to, proj).filter((v) => v.track.kind !== "audio");
  if (first.length !== second.length) return false;
  const byKey = new Map(first.map((v) => [v.key, v]));
  return second.every((v) => {
    const prev = byKey.get(v.key);
    return !!prev && prev.clip === v.clip && prev.track === v.track && prev.parentKey === v.parentKey;
  });
}

/** 队列目前只把素材快照交给引擎；复制引擎持有的那份，避免导出回退到全局素材库。 */
function engineAssetSnapshot(engine: PlaybackEngine): MediaAsset[] | undefined {
  const frozen = (engine as unknown as { frozenAssets?: readonly MediaAsset[] | null }).frozenAssets;
  return frozen == null ? undefined : frozen.map((a) => ({ ...a }));
}

/** 软字幕轨先落到应用缓存目录，ffmpeg 封装完就删，不在用户目录留临时文件 */
async function writeSoftSubtitle(proj: Project, range: { start: number; end: number }): Promise<string> {
  const body = buildSrt(proj, range);
  if (!body.trim()) throw new Error("这条时间线上没有字幕，软字幕轨是空的");
  const dir = await join(await appCacheDir(), "xinguo-video-subtitle");
  await mkdir(dir, { recursive: true });
  const path = await join(dir, `${Date.now().toString(36)}.srt`);
  await writeFile(path, new TextEncoder().encode(body));
  return path;
}

async function runExport(opts: ExportOptions): Promise<ExportResult> {
  const proj = opts.proj ?? project;
  const assetSource = engineAssetSnapshot(opts.engine);
  const format: ExportFormat = opts.format ?? "mp4";
  const subtitleMode: SubtitleMode = opts.subtitleMode ?? "burn";
  const encodeMode: VideoEncodeMode = format === "gif" || format === "audio" ? "hardware" : (opts.encodeMode ?? "hardware");
  const twoPass = encodeMode === "x264-2pass";
  const hevc10 = encodeMode === "hevc10";
  if (format === "gif" && subtitleMode === "soft") {
    throw new Error("GIF 放不了软字幕轨：换 MP4/MOV，或把字幕烧进画面");
  }
  if (format !== "audio" && !encoderSupported()) throw new Error("这个环境没有 WebCodecs，导出不了视频");
  const startedAt = performance.now();

  const total = durationOf(proj);
  const range =
    opts.range && opts.range.end - opts.range.start > 0.001
      ? opts.range
      : { start: 0, end: total };
  const span = Math.max(0, range.end - range.start);
  // GIF 直接按 12fps 取帧：多编的帧最后也会被 ffmpeg 丢掉，只是白花时间
  const fps = format === "gif" ? GIF_FPS : opts.fps;
  const totalFrames = Math.max(1, Math.ceil(span * fps));

  let job: ExportJob | null = null;
  let ended = false;
  let encoder: FrameEncoder | null = null;
  let ffmpegTime = 0;
  let subtitlePath = "";
  let workPath = "";
  let passLog = "";
  // 编码器把裸流交给 ffmpeg 是异步的：写失败必须被抓住，否则成片会静静少一段
  const writes = new Set<Promise<void>>();
  let writeError: unknown = null;
  const trackWrite = (p: Promise<void>) => {
    const tracked = p.catch((e: unknown) => {
      writeError = writeError ?? e;
    });
    writes.add(tracked);
    void tracked.finally(() => writes.delete(tracked));
  };
  const drainWrites = async () => {
    while (writes.size) await Promise.allSettled([...writes]);
  };
  const throwWriteError = () => {
    if (!writeError) return;
    const e = writeError;
    writeError = null;
    throw new Error(`写导出流失败：${e instanceof Error ? e.message : String(e)}`);
  };
  // hevc10 的软件编码在 stdin 关掉之后才真正跑，帧画完之前不拿 ffmpeg 的时间刷进度
  let encodeStageDone = false;
  const watch = (p: { timeSec: number }) => {
    if (p.timeSec >= 0) ffmpegTime = p.timeSec;
    if (hevc10 && encodeStageDone) {
      const frac = span > 0 ? Math.min(1, Math.max(0, p.timeSec / span)) : 0;
      opts.onProgress({
        phase: "转码中",
        frame: totalFrames,
        totalFrames,
        percent: 0.9 + frac * 0.1,
        fpsNow: 0,
        etaSec: -1,
        ffmpegTime,
      });
    }
  };

  opts.onProgress({ phase: "准备中", frame: 0, totalFrames, percent: 0, fpsNow: 0, etaSec: -1, ffmpegTime: 0 });

  try {
    /* ------------------------------------------------------ 只导音频 */
    if (format === "audio") {
      const segments = collectAudioSegments(range, proj, assetSource);
      if (!segments.length) throw new Error("这条时间线上没有可导出的声音");
      const args = buildAudioArgs(
        { outPath: opts.outPath, fps: opts.fps, width: opts.width, height: opts.height, rangeStart: range.start },
        segments,
        opts.audioFormat ?? "m4a",
        proj,
        opts.audioBitrate,
        assetSource
      );
      job = await startExportJob(args, opts.outPath, watch);
      opts.onProgress({ phase: "封装中", frame: 0, totalFrames: 0, percent: 0.5, fpsNow: 0, etaSec: -1, ffmpegTime });
      await finishJob(job, opts.token);
      ended = true;
      const size = await sizeOf(opts.outPath);
      opts.onProgress({ phase: "完成", frame: 0, totalFrames: 0, percent: 1, fpsNow: 0, etaSec: 0, ffmpegTime });
      return { frames: 0, seconds: (performance.now() - startedAt) / 1000, size, outPath: opts.outPath };
    }

    /* ------------------------------------------------------ 画面 */
    const canvasSize = format === "gif" ? gifCanvasSize(opts.width, opts.height) : { w: opts.width, h: opts.height };
    const canvas = document.createElement("canvas");
    canvas.width = canvasSize.w;
    canvas.height = canvasSize.h;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) throw new Error("建不出画布，导出不了");

    const segments = format === "gif" ? [] : collectAudioSegments(range, proj, assetSource);
    // 软字幕只封轨不画进画面；不导出字幕则两样都不做
    const soft = subtitleMode === "soft";
    if (soft) subtitlePath = await writeSoftSubtitle(proj, range);
    const drawProj = subtitleMode === "burn" ? proj : withoutText(proj);
    // 两遍编码要先落一份中间片：画面喂给 ffmpeg 的 stdin 当场就编完了，没法回头再扫一遍
    if (twoPass) {
      const dir = await join(await appCacheDir(), "xinguo-video-encode");
      await mkdir(dir, { recursive: true });
      const tag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      workPath = await join(dir, `${tag}.mp4`);
      passLog = await join(dir, `${tag}-pass`);
    }
    // 中间片码率给高一点，别让第二遍压的是已经糊掉的画面
    const encodeBitrate = twoPass ? Math.max(12_000_000, Math.min(80_000_000, Math.round(opts.bitrate * 2.5))) : opts.bitrate;
    // 两遍/10-bit 时画面编码只占进度的一部分，后面还要转码
    const frameShare = twoPass ? 0.7 : hevc10 ? 0.9 : 1;
    const spec = {
      outPath: twoPass ? workPath : opts.outPath,
      fps,
      width: canvasSize.w,
      height: canvasSize.h,
      rangeStart: range.start,
    };
    const args =
      format === "gif"
        ? buildGifArgs(spec)
        : buildFfmpegArgs(
            spec,
            segments,
            proj,
            subtitlePath,
            hevc10 ? { codec: "hevc10", bitrate: opts.bitrate } : { codec: "copy" },
            opts.audioBitrate,
            assetSource
          );

    job = await startExportJob(args, spec.outPath, watch);

    const enc = await createFrameEncoder({
      width: canvasSize.w,
      height: canvasSize.h,
      fps,
      bitrate: encodeBitrate,
      hardware: opts.hardware ?? "auto",
      sink: {
        onChunk: (bytes) => {
          const target = job;
          if (!target || opts.token.cancelled || ended) return;
          trackWrite(target.write(bytes));
        },
      },
    });
    encoder = enc;

    // 导出期间浏览器这边一律不出声：声音由 ffmpeg 从源文件混，两边同时响就是双份
    await opts.engine.warmUp();
    opts.engine.muteAll();

    // AI 人像抠像的模型要先载好：逐帧渲染里它是同步调用的，没就绪的前几帧会退回原画面，
    // 成片开头就会突然从没抠变成抠好。载入失败也不中断导出，那几帧按原画面出。
    let needsPersonModel = false;
    forEachClipDeep((clip) => {
      if (clip.aiMatte) needsPersonModel = true;
    }, proj);
    if (needsPersonModel) await ensurePersonModel().catch(() => {});

    // 补帧（frame blending）：勾了「慢动作平滑」的片段，导出时多画半帧后面的画面再对半混，
    // 30fps 的素材放慢到 0.5 倍时一帧要撑两帧，不混就是一顿一顿的。
    // 第二采样点跨过任何可见片段切点时不混，保留第一帧，避免把切点两侧叠在一起。

    /**
     * 画幅适配：只有 contain/cover/blur 才建这层「工程画幅」的暂存画布，
     * 先按工程构图整帧画好，再整张贴进成片画布。native 不建，保持原来逐片段重排的行为。
     */
    const fit: ExportAspectFit = opts.aspectFit ?? "native";
    const fitScene = fit === "native" ? null : document.createElement("canvas");
    if (fitScene) {
      fitScene.width = Math.max(2, Math.round(proj.width || opts.width));
      fitScene.height = Math.max(2, Math.round(proj.height || opts.height));
    }
    const fitCtx = fitScene?.getContext("2d", { alpha: false }) ?? null;
    const composeSize = fitScene ? { w: fitScene.width, h: fitScene.height } : canvasSize;

    const blendCanvas = document.createElement("canvas");
    blendCanvas.width = composeSize.w;
    blendCanvas.height = composeSize.h;
    const blendCtx = blendCanvas.getContext("2d", { alpha: false });

    const encodeStart = performance.now();
    let frames = 0;
    for (let i = 0; i < totalFrames; i++) {
      if (opts.token.cancelled) break;
      throwWriteError();
      // 最后一帧别越过出点：seek 到末尾那一刻画面已经是黑的/下一段的了
      const t = Math.min(range.start + i / fps, Math.max(range.start, range.end - 1 / fps));
      const sources = await opts.engine.scrubTo(t);
      const t2 = Math.min(t + 0.5 / fps, range.end);
      const smooth = !!blendCtx && format !== "gif" && frameBlendCompatible(drawProj, t, t2);
      if (fitCtx && fitScene) {
        drawFrame(fitCtx, t, sources, drawProj);
        if (smooth && blendCtx) {
          const next = await opts.engine.scrubTo(t2);
          drawFrame(blendCtx, t2, next, drawProj);
          fitCtx.save();
          fitCtx.globalAlpha = 0.5;
          fitCtx.drawImage(blendCanvas, 0, 0);
          fitCtx.restore();
        }
        drawFitted(ctx, fitScene, fit, drawProj.background);
      } else {
        drawFrame(ctx, t, sources, drawProj);
        if (smooth && blendCtx) {
          const next = await opts.engine.scrubTo(t2);
          drawFrame(blendCtx, t2, next, drawProj);
          ctx.save();
          ctx.globalAlpha = 0.5;
          ctx.drawImage(blendCanvas, 0, 0);
          ctx.restore();
        }
      }
      await enc.push(canvas, i);
      frames++;
      if (i % 5 === 0 || i === totalFrames - 1) {
        const elapsed = (performance.now() - encodeStart) / 1000;
        const fpsNow = elapsed > 0.5 ? frames / elapsed : 0;
        opts.onProgress({
          phase: "编码中",
          frame: frames,
          totalFrames,
          percent: (frames / totalFrames) * frameShare,
          fpsNow,
          etaSec: fpsNow > 0.5 ? Math.max(0, (totalFrames - frames) / fpsNow) : -1,
          ffmpegTime,
        });
      }
    }

    if (opts.token.cancelled) throw new ExportCancelled();
    throwWriteError();

    opts.onProgress({ phase: "封装中", frame: frames, totalFrames, percent: frameShare, fpsNow: 0, etaSec: 0, ffmpegTime });
    await enc.flush();
    enc.close();
    // flush 之后可能还压着最后几帧没送进 ffmpeg：等它们落地再关 stdin
    await drainWrites();
    throwWriteError();
    encodeStageDone = true;
    await finishJob(job, opts.token);
    ended = true;

    if (twoPass) {
      const runPass = async (pass: 1 | 2) => {
        if (opts.token.cancelled) throw new ExportCancelled();
        const base = pass === 1 ? 0.7 : 0.85;
        const argsPass = buildTwoPassArgs(workPath, opts.outPath, opts.bitrate, pass, passLog);
        // 第一遍不产出文件；路径传空，取消时别把同名的旧成片一起删掉
        job = await startExportJob(argsPass, pass === 1 ? "" : opts.outPath, (p) => {
          if (p.timeSec >= 0) ffmpegTime = p.timeSec;
          const frac = span > 0 ? Math.min(1, Math.max(0, p.timeSec / span)) : 0;
          opts.onProgress({
            phase: "转码中",
            frame: frames,
            totalFrames,
            percent: base + frac * 0.15,
            fpsNow: 0,
            etaSec: -1,
            ffmpegTime,
          });
        });
        ended = false;
        await finishJob(job, opts.token);
        ended = true;
      };
      await runPass(1);
      await runPass(2);
    }

    const size = await sizeOf(opts.outPath);
    opts.onProgress({ phase: "完成", frame: frames, totalFrames, percent: 1, fpsNow: 0, etaSec: 0, ffmpegTime });
    return { frames, seconds: (performance.now() - startedAt) / 1000, size, outPath: opts.outPath };
  } catch (e) {
    // 没正常收尾就把 ffmpeg 停掉并删掉半成品，别在用户磁盘上留一个打不开的 mp4
    if (job && !ended) await job.cancel().catch(() => {});
    throw e;
  } finally {
    // 取消/抛错时 flush 没走到，编码器还占着显卡那一格：不管成功失败都关一次（close 幂等）
    encoder?.close();
    // 临时 SRT / 两遍编码的中间片和 passlog 都是一次性的，成功失败都清掉
    if (subtitlePath) await remove(subtitlePath).catch(() => {});
    if (workPath) await remove(workPath).catch(() => {});
    if (passLog) {
      await remove(`${passLog}-0.log`).catch(() => {});
      await remove(`${passLog}-0.log.mbtree`).catch(() => {});
    }
  }
}

/**
 * 编码器自己报错（驱动不支持/编到一半崩了）就整片退到软件重来一次。
 * 「自动」也算：硬件在导出中途挂掉时，不该把整条导出直接判死。
 * 已经取消的不重试；本来就是软件编码（或第二次进来）也不重试，避免原地磨。
 */
export async function exportProject(opts: ExportOptions): Promise<ExportResult> {
  const requested = opts.hardware ?? "auto";
  try {
    return await runExport(opts);
  } catch (e) {
    if (opts.token.cancelled || !(e instanceof EncoderError)) throw e;
    if (requested === "software" || e.acceleration === "software") throw e;
    opts.onProgress({
      phase: "准备中",
      note: requested === "hardware" ? "硬件编码不可用，已改用软件重来" : "硬件编码中途失败，已改用软件重来",
      frame: 0,
      totalFrames: 0,
      percent: 0,
      fpsNow: 0,
      etaSec: -1,
      ffmpegTime: 0,
    });
    return runExport({ ...opts, hardware: "software" });
  }
}

/** Windows 不允许用作文件名的保留名（CON、PRN、COM1…），带扩展名也一样 */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 工程名转文件名：去掉非法字符、控制符和结尾的点/空格，保留名前面加下划线 */
function safeFileBase(name: string): string {
  let s = (name || "剪辑")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 40)
    .replace(/[. ]+$/g, "");
  if (WIN_RESERVED.test(s.split(".")[0] ?? "")) s = `_${s}`;
  return s || "剪辑";
}

/** 导出的默认文件名：工程名 + 分辨率 + 时间戳，别覆盖上一次的成片 */
export function suggestFileName(ext = "mp4", name = project.name || "剪辑"): string {
  const safe = safeFileBase(name);
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${safe}-${project.width}x${project.height}-${stamp}.${ext}`;
}
