/**
 * 封面截帧：从时间线的任意一帧渲染一张静帧图，存成 JPG / PNG。
 *
 * 复用导出同一条绘制链路（drawFrame），所以封面和成片是同一帧、同一套字幕/调色/贴纸，
 * 不会再截到低清预览（预览档可能是 1/2 或 1/4）。JPG 走 canvas 的 quality，
 * PNG 无损；尺寸只按长边等比缩小，不放大——放大只会多占体积，不会多出细节。
 */
import { invoke } from "@tauri-apps/api/core";
import { stat } from "@tauri-apps/plugin-fs";
import { durationOf, project } from "../project";
import { drawFrame } from "../render/composite";
import type { PlaybackEngine } from "../playback/engine";
import type { Project } from "../types";
import type { ExportAspectFit } from "../presets";
import { drawFitted } from "./aspect";
import { dirOfPath, ensureExportDir } from "./exportDir";

export type CoverFormat = "jpg" | "png";

export interface CoverRequest {
  /** 截哪一帧（时间线绝对秒） */
  time: number;
  /** 输出格式，默认 JPG */
  format?: CoverFormat;
  /** JPG 压缩质量 0.3~1，默认 0.92；PNG 不用 */
  quality?: number;
  /** 长边上限；不传或 0 表示跟工程一致 */
  maxSide?: number;
  /** 画幅适配：和成片用同一套口径，默认 native */
  aspectFit?: ExportAspectFit;
}

export interface CoverResult {
  outPath: string;
  width: number;
  height: number;
  size: number;
}

export function coverSize(proj: Project, maxSide = 0): { w: number; h: number } {
  const w = Math.max(2, Math.round(proj.width || 1920));
  const h = Math.max(2, Math.round(proj.height || 1080));
  if (!maxSide || maxSide <= 0) return { w, h };
  const scale = Math.min(1, maxSide / Math.max(w, h));
  return { w: Math.max(2, Math.round(w * scale)), h: Math.max(2, Math.round(h * scale)) };
}

/** 封面文件名：和成片同目录，名字后缀 -cover，不会覆盖成片本身 */
export function coverPathFor(outPath: string, format: CoverFormat = "jpg"): string {
  const ext = format === "png" ? "png" : "jpg";
  const slash = Math.max(outPath.lastIndexOf("\\"), outPath.lastIndexOf("/"));
  const dot = outPath.lastIndexOf(".");
  const base = dot > slash ? outPath.slice(0, dot) : outPath;
  return `${base}-cover.${ext}`;
}

function toBlob(canvas: HTMLCanvasElement, format: CoverFormat, quality: number): Promise<Blob> {
  const mime = format === "png" ? "image/png" : "image/jpeg";
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("封面编码失败：浏览器没给出图片数据"))),
        mime,
        format === "png" ? undefined : Math.max(0.3, Math.min(1, quality))
      );
    } catch (e) {
      reject(e instanceof Error ? e : new Error("封面编码失败"));
    }
  });
}

/** 只渲染、不落盘：后台队列和弹窗都先拿字节，再决定写哪 */
export async function captureCoverBytes(opts: {
  engine: PlaybackEngine;
  proj?: Project;
  cover: CoverRequest;
}): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const proj = opts.proj ?? project;
  const cover = opts.cover;
  const total = durationOf(proj);
  const time = Math.max(0, Math.min(total > 0 ? total - 1 / Math.max(1, proj.fps) : 0, Number(cover.time) || 0));
  const { w, h } = coverSize(proj, cover.maxSide ?? 0);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("建不出画布，导不了封面");

  const sources = await opts.engine.scrubTo(time);
  const fit = cover.aspectFit ?? "native";
  if (fit === "native") {
    drawFrame(ctx, time, sources, proj);
  } else {
    const scene = document.createElement("canvas");
    scene.width = Math.max(2, Math.round(proj.width || w));
    scene.height = Math.max(2, Math.round(proj.height || h));
    const sceneCtx = scene.getContext("2d", { alpha: false });
    if (!sceneCtx) throw new Error("建不出画布，导不了封面");
    drawFrame(sceneCtx, time, sources, proj);
    drawFitted(ctx, scene, fit, proj.background);
  }

  const blob = await toBlob(canvas, cover.format ?? "jpg", cover.quality ?? 0.92);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** 按成片路径推出封面路径并写盘；返回实际尺寸与字节数 */
export async function exportCoverToFile(opts: {
  outPath: string;
  engine: PlaybackEngine;
  proj?: Project;
  cover: CoverRequest;
}): Promise<CoverResult> {
  const format = opts.cover.format ?? "jpg";
  const path = coverPathFor(opts.outPath, format);
  const dir = dirOfPath(path);
  if (dir) await ensureExportDir(dir);
  const shot = await captureCoverBytes({ engine: opts.engine, proj: opts.proj, cover: opts.cover });
  await invoke("write_binary_file", { path, base64: toBase64(shot.bytes) });
  let size = shot.bytes.length;
  try {
    size = Number((await stat(path)).size ?? size);
  } catch {
    // 拿不到文件大小不影响封面已经写出去了
  }
  return { outPath: path, width: shot.width, height: shot.height, size };
}
