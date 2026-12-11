import { describe, expect, it } from "vitest";
import { resolveAudioFx } from "../audio/chain";
import {
  atempoChain,
  buildAudioArgs,
  buildFfmpegArgs,
  buildGifArgs,
  buildTwoPassArgs,
  collectAudioSegments,
  type AudioSegment,
} from "../export/ffmpegArgs";
import { loadProject, normalizeProject } from "../project";
import type { MediaAsset, Project } from "../types";

function segment(over: Partial<AudioSegment> = {}): AudioSegment {
  return {
    path: "C:\\素材\\测试 片段.mp4",
    sourceIn: 0,
    sourceSpan: 5,
    timelineStart: 2,
    timelineSpan: 5,
    volume: 1,
    gain: [],
    fadeIn: 0,
    fadeOut: 0,
    speed: 1,
    duck: false,
    fx: { ...resolveAudioFx(undefined, undefined), normalize: true, normalizeTarget: -16 },
    pan: 0,
    voice: "",
    ...over,
  };
}

const spec = { outPath: "C:\\输出\\成片 1.mp4", fps: 30, width: 1920, height: 1080 };

describe("atempo 链", () => {
  it("0.25 倍速拆成两个 0.5", () => {
    const chain = atempoChain(0.25);
    expect(chain).toHaveLength(2);
    expect(chain.map((f) => Number(f.split("=")[1]))).toEqual([0.5, 0.5]);
  });

  it("原速不加滤镜", () => {
    expect(atempoChain(1)).toEqual([]);
  });

  it("保留 8 倍以上速度，超过 100 时拆成多个 atempo", () => {
    expect(atempoChain(64)).toEqual(["atempo=64.0000"]);
    expect(atempoChain(250)).toEqual(["atempo=100", "atempo=2.5000"]);
  });

  it("非法速度回退原速，不产生 NaN/Infinity 滤镜", () => {
    for (const speed of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(atempoChain(speed)).toEqual([]);
    }
  });
});

describe("视频封装参数", () => {
  it("响度归一化只在混完之后做一次", () => {
    loadProject({ fps: 30 });
    const args = buildFfmpegArgs(spec, [segment()]);
    const fc = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(fc.match(/loudnorm/g)).toHaveLength(1);
    expect(fc).toContain("amix=inputs=1:duration=longest:normalize=0,loudnorm=I=-16");
    expect(fc).toContain("adelay=2000|2000");
  });

  it("带空格和中文的路径原样作为参数传入", () => {
    loadProject({ fps: 30 });
    const args = buildFfmpegArgs(spec, [segment()]);
    expect(args).toContain("C:\\素材\\测试 片段.mp4");
    expect(args[args.length - 1]).toBe("C:\\输出\\成片 1.mp4");
  });

  it("没有音频片段时不混音、不映射音轨", () => {
    loadProject({ fps: 30 });
    const args = buildFfmpegArgs(spec, []);
    expect(args).not.toContain("-filter_complex");
    expect(args).not.toContain("[aout]");
  });
});

describe("导出素材快照与复合速度", () => {
  const snapshotAsset = {
    id: "asset-1",
    kind: "audio",
    path: "C:/snapshot/audio.wav",
    hasAudio: true,
  } as MediaAsset;

  const audioProject = () =>
    normalizeProject({
      tracks: [
        {
          id: "a1",
          kind: "audio",
          clips: [{ id: "clip-1", kind: "audio", assetId: "asset-1", start: 0, duration: 1 }],
        },
      ],
    } as Partial<Project>);

  it("collectAudioSegments 使用显式 resolver，不查全局素材库", () => {
    const segments = collectAudioSegments(undefined, audioProject(), (id) =>
      id === snapshotAsset.id ? snapshotAsset : undefined
    );
    expect(segments).toHaveLength(1);
    expect(segments[0].path).toBe(snapshotAsset.path);
    expect(segments[0].assetId).toBe(snapshotAsset.id);
  });

  it("buildFfmpegArgs/buildAudioArgs 可按素材快照重定源路径", () => {
    const stale = segment({ assetId: snapshotAsset.id, path: "C:/stale/audio.wav" });
    const videoArgs = buildFfmpegArgs(spec, [stale], audioProject(), "", { codec: "copy" }, 192_000, [snapshotAsset]);
    const audioArgs = buildAudioArgs(spec, [stale], "m4a", audioProject(), 192_000, [snapshotAsset]);
    expect(videoArgs).toContain(snapshotAsset.path);
    expect(audioArgs).toContain(snapshotAsset.path);
    expect(videoArgs).not.toContain(stale.path);
    expect(audioArgs).not.toContain(stale.path);
  });

  it("嵌套复合的有效速度不再被 atempo 夹到 8", () => {
    const proj = normalizeProject({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "outer", kind: "video", compoundId: "cmp", start: 0, duration: 1 }],
        },
      ],
      compounds: [
        {
          id: "cmp",
          tracks: [
            {
              id: "v2",
              kind: "video",
              clips: [{ id: "inner", kind: "video", assetId: "asset-1", start: 0, duration: 8 }],
            },
          ],
        },
      ],
    } as Partial<Project>);
    proj.tracks[0].clips[0].speed = 8;
    proj.compounds[0].tracks[0].clips[0].speed = 8;
    const segments = collectAudioSegments(undefined, proj, [snapshotAsset]);
    expect(segments).toHaveLength(1);
    expect(segments[0].speed).toBe(64);
    expect(segments[0].sourceSpan).toBeCloseTo(64);
    expect(segments[0].timelineSpan).toBeCloseTo(1);
  });

  it("复合映射速度上限为 100", () => {
    const proj = normalizeProject({
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "outer", kind: "video", compoundId: "cmp", start: 0, duration: 0.1 }],
        },
      ],
      compounds: [
        {
          id: "cmp",
          tracks: [
            {
              id: "v2",
              kind: "video",
              clips: [{ id: "inner", kind: "video", assetId: "asset-1", start: 0, duration: 12.8 }],
            },
          ],
        },
      ],
    } as Partial<Project>);
    proj.tracks[0].clips[0].speed = 128;
    const segments = collectAudioSegments(undefined, proj, [snapshotAsset]);
    expect(segments).toHaveLength(1);
    expect(segments[0].speed).toBe(100);
    expect(segments[0].sourceSpan).toBeCloseTo(12.8);
    expect(segments[0].timelineSpan).toBeCloseTo(0.128);
  });
});

describe("两遍编码与 GIF", () => {
  it("第一遍只统计复杂度，第二遍复制音轨与字幕", () => {
    const pass1 = buildTwoPassArgs("a.mp4", "b.mp4", 8_000_000, 1, "log");
    expect(pass1).toContain("-an");
    expect(pass1[pass1.length - 1]).toBe("-");
    const pass2 = buildTwoPassArgs("a.mp4", "b.mp4", 8_000_000, 2, "log");
    expect(pass2).toContain("-c:a");
    expect(pass2[pass2.length - 1]).toBe("b.mp4");
  });

  it("GIF 走调色板两步法且不带音轨", () => {
    const args = buildGifArgs({ outPath: "out.gif", fps: 30, width: 1920, height: 1080 });
    const fc = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(fc).toContain("palettegen");
    expect(fc).toContain("paletteuse");
    expect(args).not.toContain("-c:a");
  });
});
