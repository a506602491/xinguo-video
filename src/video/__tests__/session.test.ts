import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

vi.mock("../projectFile", () => ({ writeAutosave: vi.fn(() => Promise.resolve()) }));

import { project } from "../project";
import {
  dirty,
  markSaved,
  restoreSessionState,
  revision,
  savedRevision,
  startProjectWatch,
  stopProjectWatch,
} from "../session";

describe("剪辑会话改动词数", () => {
  beforeEach(() => {
    stopProjectWatch();
    restoreSessionState("", 0, -1);
  });

  afterEach(() => stopProjectWatch());

  it("保存只结清保存开始时的 revision，保存期间的新改动仍是脏的", () => {
    restoreSessionState("a.xgvp", 5, -1);
    markSaved("a.xgvp", 3);
    expect(savedRevision.value).toBe(3);
    expect(dirty.value).toBe(true);

    markSaved("a.xgvp", 5);
    expect(dirty.value).toBe(false);
  });

  it("切标签恢复完整的 revision/savedRevision，不只恢复一个脏布尔值", () => {
    restoreSessionState("a.xgvp", 8, 4);
    expect(revision.value).toBe(8);
    expect(savedRevision.value).toBe(4);
    expect(dirty.value).toBe(true);

    restoreSessionState("b.xgvp", 2, 2);
    expect(dirty.value).toBe(false);
  });

  it("重复启动监听不会把一次编辑记成多次，停止后不再计数", async () => {
    restoreSessionState("", 10, 10);
    startProjectWatch();
    startProjectWatch();
    project.name = "一次编辑";
    await nextTick();
    expect(revision.value).toBe(11);

    stopProjectWatch();
    project.name = "停止后";
    await nextTick();
    expect(revision.value).toBe(11);
  });
});
