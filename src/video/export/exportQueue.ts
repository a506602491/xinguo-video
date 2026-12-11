/**
 * 后台导出队列：把任务攒起来一条条跑，用户可以接着剪。
 *
 * 每个任务在入队那一刻拍一份工程快照，所以排队期间改工程不会影响已经排好的任务；
 * 任务用的是自己的一套播放引擎（不交互、不出声），和预览共用一个引擎的话，
 * 用户在后台导出时拖一下播放头就会抢 seek，编出来的帧就错了。
 *
 * 只用一份快照 + 一份引擎意味着同一时刻只跑一个任务：并行编码会把 CPU 吃满，
 * 同时两个 ffmpeg 进程写盘也更容易出错，顺序跑慢不了多少，但行为可预期。
 */
import { reactive } from "vue";
import { useAlert } from "../../useAlert";
import { PlaybackEngine } from "../playback/engine";
import { forEachClipDeep, project } from "../project";
import { assets } from "../media/library";
import type { AudioExportFormat, ExportAspectFit, ExportFormat } from "../presets";
import type { MediaAsset, Project } from "../types";
import {
  ExportCancelled,
  exportProject,
  type CancellationToken,
  type ExportProgress,
  type ExportResult,
  type SubtitleMode,
  type VideoEncodeMode,
} from "./exporter";
import type { HardwarePref } from "./encoder";
import { exportCoverToFile, type CoverRequest, type CoverResult } from "./cover";

export type QueueStatus = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface QueueJob {
  id: string;
  name: string;
  outPath: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  format: ExportFormat;
  audioFormat: AudioExportFormat;
  subtitleMode: SubtitleMode;
  encodeMode: VideoEncodeMode;
  hardware: HardwarePref;
  /** 画幅适配：平台预设带出来的参数，跑的时候照它整帧缩放 */
  aspectFit: ExportAspectFit;
  /** 音轨码率（bps） */
  audioBitrate: number;
  range?: { start: number; end: number };
  /** 成片导完后顺带截一张封面 */
  cover?: CoverRequest;
  /** 封面结果；没开封面或失败时为空 */
  coverResult: CoverResult | null;
  coverError: string;
  /** 入队时的工程快照，跑任务期间不再看正在编辑的那份 */
  proj: Project;
  /** 入队时的素材快照：排队期间把素材移出库，这一单也得能照原样导出 */
  assets: MediaAsset[];
  status: QueueStatus;
  progress: ExportProgress;
  result: ExportResult | null;
  error: string;
  token: CancellationToken;
}

export interface EnqueueInput {
  name?: string;
  outPath: string;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  format?: ExportFormat;
  audioFormat?: AudioExportFormat;
  subtitleMode?: SubtitleMode;
  encodeMode?: VideoEncodeMode;
  hardware?: HardwarePref;
  aspectFit?: ExportAspectFit;
  audioBitrate?: number;
  range?: { start: number; end: number };
  cover?: CoverRequest;
}

const idleProgress = (): ExportProgress => ({
  phase: "准备中",
  frame: 0,
  totalFrames: 0,
  percent: 0,
  fpsNow: 0,
  etaSec: -1,
  ffmpegTime: 0,
});

export const exportQueue = reactive({
  jobs: [] as QueueJob[],
  running: false,
  currentId: "",
});

let seq = 0;

/** 拍快照：工程是响应式代理，直接塞给后台线程/引擎会让它跟着后面每一次修改一起变 */
export function snapshotProject(): Project {
  return JSON.parse(JSON.stringify(project)) as Project;
}

export function enqueueExport(input: EnqueueInput): QueueJob {
  const proj = snapshotProject();
  const used = new Set<string>();
  forEachClipDeep((c) => {
    if (c.assetId) used.add(c.assetId);
  }, proj);
  const job: QueueJob = {
    id: `job-${++seq}`,
    name: input.name || project.name || "未命名剪辑",
    outPath: input.outPath,
    width: input.width,
    height: input.height,
    fps: input.fps,
    bitrate: input.bitrate,
    format: input.format ?? "mp4",
    audioFormat: input.audioFormat ?? "m4a",
    subtitleMode: input.subtitleMode ?? "burn",
    encodeMode: input.encodeMode ?? "hardware",
    hardware: input.hardware ?? "auto",
    aspectFit: input.aspectFit ?? "native",
    audioBitrate: input.audioBitrate ?? 192_000,
    range: input.range,
    cover: input.cover,
    coverResult: null,
    coverError: "",
    proj,
    assets: assets.filter((a) => used.has(a.id)).map((a) => ({ ...a })),
    status: "waiting",
    progress: idleProgress(),
    result: null,
    error: "",
    token: { cancelled: false },
  };
  exportQueue.jobs.push(job);
  void pump();
  return job;
}

export function cancelJob(id: string) {
  const job = exportQueue.jobs.find((j) => j.id === id);
  if (!job) return;
  if (job.status === "waiting") {
    job.status = "cancelled";
    return;
  }
  if (job.status === "running") job.token.cancelled = true;
}

/** 清掉已结束的任务；正在跑/排队的留着 */
export function clearFinishedJobs() {
  exportQueue.jobs = exportQueue.jobs.filter((j) => j.status === "waiting" || j.status === "running");
}

export const finishedCount = () => exportQueue.jobs.filter((j) => j.status === "done").length;
export const pendingCount = () => exportQueue.jobs.filter((j) => j.status === "waiting").length;

async function pump() {
  if (exportQueue.running) return;
  exportQueue.running = true;
  const { error } = useAlert();
  try {
    for (;;) {
      const job = exportQueue.jobs.find((j) => j.status === "waiting");
      if (!job) break;
      exportQueue.currentId = job.id;
      job.status = "running";
      const engine = new PlaybackEngine(job.proj, false, job.assets);
      try {
        job.result = await exportProject({
          outPath: job.outPath,
          width: job.width,
          height: job.height,
          fps: job.fps,
          bitrate: job.bitrate,
          format: job.format,
          audioFormat: job.audioFormat,
          subtitleMode: job.subtitleMode,
          encodeMode: job.encodeMode,
          hardware: job.hardware,
          aspectFit: job.aspectFit,
          audioBitrate: job.audioBitrate,
          range: job.range,
          proj: job.proj,
          engine,
          token: job.token,
          onProgress: (p) => {
            job.progress = p;
          },
        });
        job.status = job.token.cancelled ? "cancelled" : "done";
        // 封面失败不该把已经导好的成片判成失败：单独记一条，队列里能看到原因
        if (job.cover && job.status === "done") {
          try {
            job.coverResult = await exportCoverToFile({
              outPath: job.outPath,
              engine,
              proj: job.proj,
              cover: job.cover,
            });
          } catch (e) {
            job.coverError = e instanceof Error ? e.message : String(e);
          }
        }
      } catch (e) {
        if (e instanceof ExportCancelled) {
          job.status = "cancelled";
        } else {
          job.status = "failed";
          job.error = e instanceof Error ? e.message : String(e);
          error(`「${job.name}」导出失败：${job.error}`);
        }
      } finally {
        engine.dispose();
      }
    }
  } finally {
    exportQueue.running = false;
    exportQueue.currentId = "";
  }
}
