import { beforeEach, describe, expect, it } from "vitest";
import { assetMissing, assetUsable } from "../media/library";
import {
  addOverlayClip,
  canUndo,
  clipAtTime,
  detachAudio,
  dissolveCompound,
  dragSelection,
  loadProject,
  multicamAngleAt,
  mutate,
  patchClip,
  project,
  removeSilenceRanges,
  redo,
  seamFades,
  selectionOrigins,
  splitClip,
  undo,
  ui,
} from "../project";
import type { MediaAsset, ProbeState, Project } from "../types";

/** 测试只写关心的字段，其余由 normalizeProject/normalizeClip 补默认值 */
const asProject = (raw: unknown) => raw as Partial<Project>;

/** 最简视频片段：其余字段由 normalizeClip 补默认值 */
function videoClip(id: string, start = 0, duration = 10) {
  return {
    id,
    kind: "video" as const,
    assetId: "asset-1",
    start,
    duration,
    sourceIn: 0,
    speed: 1,
    volume: 1,
  };
}

describe("工程归一化", () => {
  it("非法帧率与尺寸回落到可用值", () => {
    loadProject(asProject({ fps: -5, width: 0, height: Number.NaN }));
    expect(project.fps).toBe(10);
    expect(project.width).toBe(1920);
    expect(project.height).toBe(1080);
  });
});

describe("工程素材恢复", () => {
  const restoredAsset = (probeState: ProbeState) => ({
    id: "asset-1",
    kind: "audio",
    path: "C:/media/1.wav",
    duration: 10,
    width: 0,
    probeState,
  }) as MediaAsset;

  it("探测中不判丢失，也不允许提前加到时间线", () => {
    const asset = restoredAsset("loading");
    expect(assetMissing(asset)).toBe(false);
    expect(assetUsable(asset)).toBe(false);
  });

  it("探测失败才判丢失", () => {
    const asset = restoredAsset("missing");
    expect(assetMissing(asset)).toBe(true);
    expect(assetUsable(asset)).toBe(false);
  });

  it("探测成功后恢复为可用素材", () => {
    const asset = restoredAsset("ready");
    expect(assetMissing(asset)).toBe(false);
    expect(assetUsable(asset)).toBe(true);
  });
});

describe("时间线与工程一致性", () => {
  it("重叠片段选取与渲染都使用最上面的一段", () => {
    loadProject(asProject({
      tracks: [{
        id: "v1", kind: "video", name: "视频", clips: [
          { ...videoClip("bottom", 0, 10), x: 0.2 },
          { ...videoClip("top", 2, 4), x: 0.8 },
        ],
      }],
    }));
    expect(clipAtTime(project.tracks[0], 3)?.id).toBe("top");
  });

  it("接缝淡入淡出分别朝向相邻片段", () => {
    loadProject(asProject({
      autoCrossfade: true,
      tracks: [{ id: "v1", kind: "video", name: "视频", clips: [videoClip("a", 0, 5), videoClip("b", 5, 5), videoClip("c", 10, 5)] }],
    }));
    const track = project.tracks[0];
    expect(seamFades(track, track.clips[1])).toEqual({ in: 0.12, out: 0.12 });
    expect(seamFades(track, track.clips[0])).toEqual({ in: 0, out: 0.12 });
    expect(seamFades(track, track.clips[2])).toEqual({ in: 0.12, out: 0 });
  });

  it("画笔蒙版点和零背景模糊能穿过保存与撤销恢复", () => {
    loadProject(asProject({
      backgroundBlur: 0,
      tracks: [{
        id: "v1", kind: "video", name: "视频", clips: [{
          ...videoClip("a"), masks: [{
            id: "m1", shape: "brush", x: 0.5, y: 0.5, w: 0.4, h: 0.4, rotate: 0,
            feather: 0.1, expand: 0, inverted: false, op: "add", brush: 0.08,
            points: [{ x: 0.2, y: 0.3 }, { x: 0.4, y: 0.5 }], keys: {},
          }],
        }],
      }],
    }));
    expect(project.backgroundBlur).toBe(0);
    expect(project.tracks[0].clips[0].masks[0].points).toHaveLength(2);
    mutate(() => { project.name = "改名"; });
    undo();
    expect(project.backgroundBlur).toBe(0);
    expect(project.tracks[0].clips[0].masks[0].points).toHaveLength(2);
  });

  it("分割时插值切点关键帧并保持两侧连续", () => {
    loadProject(asProject({
      tracks: [{
        id: "v1", kind: "video", name: "视频", clips: [{
          ...videoClip("a", 0, 10),
          keys: { opacity: [{ t: 0, v: 0, ease: "linear" }, { t: 4, v: 1, ease: "linear" }, { t: 8, v: 0, ease: "linear" }] },
          masks: [{
            id: "m1", shape: "rect", x: 0.5, y: 0.5, w: 0.4, h: 0.4, rotate: 0,
            feather: 0.1, expand: 0, inverted: false, op: "add", brush: 0.06, points: [],
            keys: { x: [{ t: 0, v: 0, ease: "linear" }, { t: 8, v: 1, ease: "linear" }] },
          }],
        }],
      }],
    }));
    expect(splitClip("a", 4)).toBe(true);
    const [left, right] = project.tracks[0].clips;
    const leftKeys = left.keys.opacity!;
    const rightKeys = right.keys.opacity!;
    const leftMask = left.masks[0]!;
    const rightMask = right.masks[0]!;
    const leftMaskKeys = leftMask.keys!.x!;
    const rightMaskKeys = rightMask.keys!.x!;
    expect(leftKeys.map((k) => k.t)).toEqual([0, 4]);
    expect(rightKeys.map((k) => k.t)).toEqual([0, 4, 6]);
    expect(leftKeys[1].v).toBe(rightKeys[0].v);
    expect(leftMaskKeys[leftMaskKeys.length - 1].v).toBe(rightMaskKeys[0].v);
  });

  it("空编辑与锁定轨道不产生撤销记录", () => {
    loadProject(asProject({ tracks: [{ id: "v1", kind: "video", name: "视频", locked: true, clips: [videoClip("a")] }] }));
    expect(canUndo.value).toBe(false);
    mutate(() => undefined);
    expect(canUndo.value).toBe(false);
    patchClip("a", { opacity: 0.2 });
    expect(project.tracks[0].clips[0].opacity).toBe(1);
    expect(canUndo.value).toBe(false);
  });

  it("删除静音只切开目标片段的后代，不裁坏重叠素材", () => {
    loadProject(asProject({
      tracks: [{ id: "v1", kind: "video", name: "视频", clips: [videoClip("target", 0, 10), videoClip("other", 2, 2)] }],
    }));
    const result = removeSilenceRanges("target", [{ start: 3, end: 4 }]);
    expect(result.removed).toBe(1);
    expect(project.tracks[0].clips.find((c) => c.id === "other")?.duration).toBe(2);
    expect(project.tracks[0].clips.some((c) => c.id === "target" && c.start === 0 && c.duration === 3)).toBe(true);
  });

  it("多选拖动到零秒前时整组一起夹住，保持间距", () => {
    loadProject(asProject({
      tracks: [{ id: "v1", kind: "video", name: "视频", clips: [videoClip("a", 2, 1), videoClip("b", 5, 1)] }],
    }));
    ui.selectedClipIds = ["a", "b"];
    const origins = selectionOrigins();
    dragSelection(origins, -10);
    expect(project.tracks[0].clips.map((c) => c.start)).toEqual([0, 3]);
  });

  it("分离音频保留原轨音量、声像和音频处理", () => {
    loadProject(asProject({
      tracks: [
        { id: "v1", kind: "video", name: "视频", volume: 0.5, pan: -0.5, audioFx: { denoise: 0.2 }, clips: [{ ...videoClip("a"), denoise: 0.4, normalize: true, voice: "deep" }] },
        { id: "a1", kind: "audio", name: "音频", clips: [] },
      ],
    }));
    const audio = detachAudio("a");
    expect(audio).not.toBeNull();
    const track = project.tracks.find((t) => t.id === audio!.trackId)!;
    expect(track.volume).toBe(0.5);
    expect(track.pan).toBe(-0.5);
    expect(audio!.denoise).toBe(0.4);
    expect(audio!.normalize).toBe(true);
    expect(audio!.voice).toBe("deep");
    expect(project.tracks[0].clips[0].audioDetached).toBe(true);
  });

  it("多机位首刀之前沿用最早机位", () => {
    loadProject(asProject({
      tracks: [{ id: "v1", kind: "video", name: "视频", clips: [
        { ...videoClip("a", 0, 10), multicam: { groupId: "mc", angle: 0 } },
        { ...videoClip("b", 0, 10), multicam: { groupId: "mc", angle: 1 } },
      ] }],
      multicamGroups: [{ id: "mc", name: "多机位", cuts: [{ time: 5, angle: 1 }] }],
    }));
    expect(multicamAngleAt("mc", 0)).toBe(0);
    expect(multicamAngleAt("mc", 5)).toBe(1);
  });

  it("新建水印层连同初始属性只记一步撤销", () => {
    loadProject(asProject({ tracks: [{ id: "v1", kind: "video", name: "视频", clips: [] }] }));
    const image = { id: "asset-image", kind: "image", duration: 0, width: 100, height: 100, path: "/logo.png", url: "asset:///logo.png" } as MediaAsset;
    const clip = addOverlayClip(image, { at: 0, duration: 5, patch: { scale: 0.12, opacity: 0.75 } });
    expect(clip.scale).toBe(0.12);
    expect(clip.opacity).toBe(0.75);
    expect(canUndo.value).toBe(true);
    undo();
    expect(project.tracks).toHaveLength(1);
  });

  it("拆复合片段保留每条内部轨道，不把重叠层合并", () => {
    loadProject(asProject({
      tracks: [{ id: "host", kind: "video", name: "宿主", clips: [{ ...videoClip("outer", 0, 10), compoundId: "cmp" }, videoClip("keep", 12, 2)] }],
      compounds: [{ id: "cmp", name: "复合", width: 1920, height: 1080, fps: 30, createdAt: 1, tracks: [
        { id: "i1", kind: "video", name: "内层1", clips: [videoClip("x", 0, 10)] },
        { id: "i2", kind: "video", name: "内层2", clips: [videoClip("y", 0, 10)] },
      ] }],
    }));
    expect(dissolveCompound("outer")).toBe(true);
    expect(project.tracks.filter((t) => t.kind === "video")).toHaveLength(3);
    expect(new Set(project.tracks.filter((t) => t.kind === "video").map((t) => t.clips[0].trackId)).size).toBe(3);
    expect(project.tracks.find((t) => t.id === "host")?.clips.some((c) => c.id === "keep")).toBe(true);
  });
});

describe("分割片段", () => {
  beforeEach(() => {
    loadProject(asProject({ tracks: [{ id: "v1", kind: "video", name: "视频 1", clips: [videoClip("c1")] }] }));
  });

  it("按播放头切开，时长与素材入点连续", () => {
    expect(splitClip("c1", 4)).toBe(true);
    const clips = project.tracks[0].clips;
    expect(clips).toHaveLength(2);
    expect(clips[0].duration).toBeCloseTo(4);
    expect(clips[1].duration).toBeCloseTo(6);
    expect(clips[0].sourceIn).toBeCloseTo(0);
    expect(clips[1].sourceIn).toBeCloseTo(4);
  });

  it("切点落在片段外时不切", () => {
    expect(splitClip("c1", 0)).toBe(false);
    expect(splitClip("c1", 10)).toBe(false);
  });

  it("撤销后恢复成一段，重做再切成两段", () => {
    splitClip("c1", 4);
    undo();
    expect(project.tracks[0].clips).toHaveLength(1);
    expect(project.tracks[0].clips[0].duration).toBeCloseTo(10);
    redo();
    expect(project.tracks[0].clips).toHaveLength(2);
  });
});
