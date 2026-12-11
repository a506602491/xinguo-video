import { beforeEach, describe, expect, it, vi } from "vitest";
import { assets } from "../media/library";
import { normalizeProject } from "../project";
import type { MediaAsset, Project } from "../types";
import type { PlaybackEngine } from "../playback/engine";
import { exportProject, frameBlendCompatible } from "../export/exporter";

const mocks = vi.hoisted(() => ({
  startExportJob: vi.fn(),
  stat: vi.fn(),
}));

vi.mock("../../api/videoExport", () => ({ startExportJob: mocks.startExportJob }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  stat: mocks.stat,
  mkdir: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("../render/composite", () => ({ drawFrame: vi.fn() }));
vi.mock("../render/person", () => ({ ensurePersonModel: vi.fn() }));

function audioAsset(path: string): MediaAsset {
  return {
    id: "asset-1",
    name: "audio.wav",
    kind: "audio",
    path,
    url: path,
    duration: 1,
    width: 0,
    height: 0,
    fps: 0,
    hasVideo: false,
    hasAudio: true,
    size: 2048,
    thumb: "",
    thumbs: [],
    peaks: [],
    vcodec: "",
    acodec: "pcm_s16le",
    pixFmt: "",
    hdr: false,
    proxyPath: "",
    proxyUrl: "",
    proxyState: "none",
    proxyPercent: 0,
    proxyError: "",
    decodeError: "",
    probeState: "ready",
  };
}

function audioProject(): Project {
  return normalizeProject({
    tracks: [
      {
        id: "a1",
        kind: "audio",
        clips: [{ id: "clip-1", kind: "audio", assetId: "asset-1", start: 0, duration: 1 }],
      },
    ],
  } as Partial<Project>);
}

describe("导出确定性", () => {
  beforeEach(() => {
    assets.splice(0);
    mocks.startExportJob.mockReset();
    mocks.stat.mockReset().mockResolvedValue({ size: 2048 });
  });

  it("音频导出使用引擎持有的 job.assets 快照，而不是全局库", async () => {
    const snapshot = audioAsset("C:/snapshot/audio.wav");
    assets.push(audioAsset("C:/global/audio.wav"));
    let args: string[] = [];
    mocks.startExportJob.mockImplementation(async (value: string[]) => {
      args = value;
      return {
        id: 1,
        write: async () => {},
        end: async () => "",
        cancel: async () => {},
        unlisten: () => {},
      };
    });
    const engine = { frozenAssets: [snapshot] } as unknown as PlaybackEngine;

    await exportProject({
      outPath: "C:/out/audio.m4a",
      width: 1920,
      height: 1080,
      fps: 30,
      bitrate: 8_000_000,
      format: "audio",
      proj: audioProject(),
      engine,
      token: { cancelled: false },
      onProgress: () => {},
    });

    expect(args).toContain(snapshot.path);
    expect(args).not.toContain("C:/global/audio.wav");
  });
});

describe("补帧剪切点保护", () => {
  const smoothProject = () =>
    normalizeProject({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [
            { id: "c1", kind: "video", assetId: "asset-1", start: 0, duration: 1, smooth: true },
            { id: "c2", kind: "video", assetId: "asset-2", start: 1, duration: 1 },
          ],
        },
      ],
    } as Partial<Project>);

  it("同一 clip 内允许补帧", () => {
    const proj = smoothProject();
    expect(frameBlendCompatible(proj, 0.1, 0.2)).toBe(true);
  });

  it("第二采样点跨过硬切时退回第一帧", () => {
    const proj = smoothProject();
    expect(frameBlendCompatible(proj, 0.99, 1.01)).toBe(false);
    expect(frameBlendCompatible(proj, 0.99, 1)).toBe(false);
  });

  it("没有平滑片段或时间倒退时不补帧", () => {
    const proj = smoothProject();
    proj.tracks[0].clips[0].smooth = false;
    expect(frameBlendCompatible(proj, 0.1, 0.2)).toBe(false);
    proj.tracks[0].clips[0].smooth = true;
    expect(frameBlendCompatible(proj, 0.2, 0.1)).toBe(false);
  });
});
