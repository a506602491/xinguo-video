import { describe, expect, it } from "vitest";
import { loadProject, project } from "../project";
import { buildSrt, srtStamp, subtitleCues } from "../subtitles";
import type { Project } from "../types";

/** 测试只写关心的字段，其余由 normalizeProject/normalizeClip 补默认值 */
const asProject = (raw: unknown) => raw as Partial<Project>;

describe("SRT 时间码", () => {
  it("固定输出 时:分:秒,毫秒", () => {
    expect(srtStamp(3725.25)).toBe("01:02:05,250");
    expect(srtStamp(-1)).toBe("00:00:00,000");
  });
});

describe("字幕收集", () => {
  it("顶层文字轨按导出范围裁剪，时间码从 0 开始", () => {
    loadProject(
      asProject({
        tracks: [
          {
            id: "t1",
            kind: "text",
            name: "文字 1",
            clips: [{ id: "s1", kind: "text", start: 2, duration: 4, text: { text: "你好" } }],
          },
        ],
      })
    );
    const cues = subtitleCues(project, { start: 4, end: 5 });
    expect(cues).toHaveLength(1);
    expect(cues[0].start).toBeCloseTo(4);
    expect(cues[0].end).toBeCloseTo(5);
    expect(buildSrt(project, { start: 4, end: 5 })).toContain("00:00:00,000 --> 00:00:01,000");
  });

  it("复合片段里的文字按外层时间映射出来", () => {
    loadProject(
      asProject({
        tracks: [
          {
            id: "v1",
            kind: "video",
            name: "视频 1",
            clips: [{ id: "c1", kind: "video", start: 5, duration: 4, compoundId: "cmp1" }],
          },
        ],
        compounds: [
          {
            id: "cmp1",
            name: "复合片段",
            width: 1920,
            height: 1080,
            fps: 30,
            tracks: [
              {
                id: "t2",
                kind: "text",
                name: "文字 1",
                clips: [{ id: "s2", kind: "text", start: 1, duration: 2, text: { text: "内嵌字幕" } }],
              },
            ],
          },
        ],
      })
    );
    const inner = subtitleCues(project).find((c) => c.text === "内嵌字幕");
    expect(inner).toBeTruthy();
    // 内部 1s → 外层 5 + 1；内部 3s → 外层 6 + 2
    expect(inner!.start).toBeCloseTo(6);
    expect(inner!.end).toBeCloseTo(8);
  });
});
