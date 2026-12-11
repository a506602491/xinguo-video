import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, isReactive } from "vue";

const mocks = vi.hoisted(() => ({
  shell: { value: true },
  invoke: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  exists: vi.fn(),
  copyFile: vi.fn(),
  mkdir: vi.fn(),
  readFile: vi.fn(),
  stat: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  isTauri: () => mocks.shell.value,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/path", () => ({
  join: async (...parts: string[]) => parts.join("/"),
  appCacheDir: async () => "/cache",
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: mocks.save }));
vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: mocks.exists,
  copyFile: mocks.copyFile,
  mkdir: mocks.mkdir,
  readFile: mocks.readFile,
  stat: mocks.stat,
  writeFile: mocks.writeFile,
}));
vi.mock("../media/proxy", () => ({
  needsProxy: () => true,
  retryProxy: vi.fn(),
  startProxy: vi.fn(),
}));

import { setAssetTags } from "../media/organize";
import {
  assetById,
  assetUsable,
  assets,
  importFile,
  pickedOf,
  relinkAssetTo,
  restoreMediaLibrary,
  snapshotMediaLibrary,
} from "../media/library";
import { addAssetClip, loadProject, project } from "../project";
import { applyText, clearAutosave, packProject, projectJson, writeAutosave } from "../projectFile";
import type { MediaAsset, MediaProbe } from "../types";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function mediaAsset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id: "asset-1",
    name: "old.mp4",
    kind: "video",
    path: "/old.mp4",
    url: "asset:///old.mp4",
    duration: 10,
    width: 1920,
    height: 1080,
    fps: 60,
    hasVideo: true,
    hasAudio: true,
    size: 100,
    thumb: "",
    thumbs: [],
    peaks: [],
    vcodec: "h264",
    acodec: "aac",
    pixFmt: "yuv420p",
    hdr: true,
    proxyPath: "",
    proxyUrl: "",
    proxyState: "none",
    proxyPercent: 0,
    proxyError: "",
    decodeError: "",
    probeState: "ready",
    expectedSize: 100,
    expectedDuration: 10,
    ...overrides,
  };
}

const probeText = "Duration: 00:00:05.00, start: 0.000000\nStream #0:0: Video: hevc (Main), yuv420p, 640x360, 25 fps";
const cachedProbe: MediaProbe = {
  duration: 5,
  width: 640,
  height: 360,
  fps: 25,
  hasVideo: true,
  hasAudio: false,
  vcodec: "h264",
  acodec: "",
  pixFmt: "yuv420p",
  hdr: false,
};

describe("工程文件与素材库异步状态", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.shell.value = true;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "autosave_clear" || command === "file_fingerprint") return null;
      return null;
    });
    mocks.open.mockResolvedValue("/out");
    mocks.exists.mockResolvedValue(false);
    mocks.copyFile.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.stat.mockResolvedValue({ size: 123 });
    mocks.writeFile.mockResolvedValue(undefined);
    restoreMediaLibrary({ assets: [], picked: [], fingerprints: [] });
    loadProject({ name: "测试工程" });
  });

  it("自动存档按调用顺序串行，快照同步固定，clear 排在所有旧写之后", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const saves: { json: string; name: string }[] = [];
    const commands: string[] = [];
    mocks.invoke.mockImplementation((command: string, args?: { json: string; name: string }) => {
      commands.push(command);
      if (command === "autosave_save") {
        saves.push(args!);
        return saves.length === 1 ? first.promise : second.promise;
      }
      return Promise.resolve(null);
    });

    project.name = "第一份";
    const saveOne = writeAutosave();
    project.name = "第二份";
    const saveTwo = writeAutosave();
    const cleared = clearAutosave();
    await Promise.resolve();
    expect(saves.map((s) => s.name)).toEqual(["第一份"]);

    first.resolve();
    await saveOne;
    second.resolve();
    await saveTwo;
    await cleared;
    expect(saves.map((s) => s.name)).toEqual(["第一份", "第二份"]);
    expect(commands).toEqual(["autosave_save", "autosave_save", "autosave_clear"]);
  });

  it("打包在选目录前固定 envelope，复制过程不读取后来变化的全局工程", async () => {
    const folder = deferred<string>();
    mocks.open.mockReturnValue(folder.promise);
    mocks.exists.mockImplementation(async (path: string) => path === "/old.mp4");
    const asset = mediaAsset();
    assets.push(asset);
    setAssetTags(asset.id, ["打包前"]);
    loadProject({ name: "打包前" });
    addAssetClip(asset, { at: 0, duration: 1 });

    const packing = packProject();
    project.name = "打包后";
    asset.name = "changed.mp4";
    asset.path = "/changed.mp4";
    setAssetTags(asset.id, ["打包后"]);
    folder.resolve("/out");
    const result = await packing;

    expect(mocks.copyFile).toHaveBeenCalledWith("/old.mp4", expect.stringMatching(/\/media\/01-old\.mp4$/));
    const call = mocks.writeFile.mock.calls.find(([path]) => String(path).endsWith(".xgvp"));
    expect(call).toBeTruthy();
    const env = JSON.parse(new TextDecoder().decode(call![1] as Uint8Array));
    expect(env.project.name).toBe("打包前");
    expect(env.assets[0].name).toBe("old.mp4");
    expect(env.assets[0].path).toMatch(/^media\/01-old\.mp4$/);
    expect(env.library.meta[asset.id].tags).toEqual(["打包前"]);
    expect(result?.bytes).toBe(123);
  });

  it("文件大小未变时复用工程探测信息而不重跑 ffmpeg", async () => {
    mocks.stat.mockResolvedValue({ size: 100 });
    mocks.invoke.mockImplementation(async (command: string) => command === "file_fingerprint" ? "fp-1" : "");
    applyText(JSON.stringify({
      project: { name: "探测缓存", tracks: [] },
      assets: [{ id: "cached", name: "cached.mp4", path: "/cached.mp4", kind: "video", size: 100, duration: 5, probe: cachedProbe }],
    }), "探测缓存");

    await vi.waitFor(() => expect(assets[0]?.probeState).toBe("ready"));
    expect(assets[0].width).toBe(640);
    expect(assets[0].height).toBe(360);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "ffmpeg_probe")).toBe(false);
  });

  it("工程里带了探测信息但文件丢失时直接标记缺失", async () => {
    mocks.stat.mockRejectedValue(new Error("missing"));
    applyText(JSON.stringify({
      project: { name: "缺失素材", tracks: [] },
      assets: [{ id: "gone", name: "gone.mp4", path: "/gone.mp4", kind: "video", size: 100, duration: 5, probe: cachedProbe }],
    }), "缺失素材");

    await vi.waitFor(() => expect(assets[0]?.probeState).toBe("missing"));
    expect(mocks.invoke.mock.calls.some(([command]) => command === "ffmpeg_probe")).toBe(false);
  });

  it("工程清单把已探测素材的信息写进存档", () => {
    const asset = mediaAsset({ id: "used", name: "used.mp4", path: "/used.mp4" });
    assets.push(asset);
    loadProject({ name: "存档探测信息" });
    addAssetClip(asset, { at: 0, duration: 1 });

    const saved = JSON.parse(projectJson());
    expect(saved.assets[0].probe).toMatchObject({
      duration: 10,
      width: 1920,
      height: 1080,
      fps: 60,
      vcodec: "h264",
      acodec: "aac",
    });
  });

  it("恢复素材库递增代次，旧重连不能覆盖新标签的 picked 映射", async () => {
    const probe = deferred<string>();
    mocks.invoke.mockImplementation((command: string) => command === "ffmpeg_probe" ? probe.promise : Promise.resolve(""));
    assets.push(mediaAsset({ id: "same", path: "/old.mp4" }));
    const relinking = relinkAssetTo("same", { name: "new.mp4", path: "/new.mp4", size: 200 });
    const kept = mediaAsset({ id: "same", name: "kept.mp4", path: "/kept.mp4", url: "asset:///kept.mp4" });
    restoreMediaLibrary({
      assets: [kept],
      picked: [["same", { name: "kept.mp4", path: "/kept.mp4", size: 100 }]],
      fingerprints: [],
    });

    probe.resolve(probeText);
    expect(await relinking).toBe(false);
    expect(assets).toHaveLength(1);
    expect(pickedOf(assets[0])?.path).toBe("/kept.mp4");
  });

  it("重连拒绝不同素材类型，并完整替换旧探测字段", async () => {
    mocks.invoke.mockImplementation(async (command: string) => command === "ffmpeg_probe" ? probeText : "");
    const asset = mediaAsset({ hasVideo: false, hasAudio: true, width: 1920, height: 1080, fps: 60 });
    assets.push(asset);

    expect(await relinkAssetTo(asset.id, { name: "audio.wav", path: "/audio.wav", size: 20 })).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();

    expect(await relinkAssetTo(asset.id, { name: "new.mp4", path: "/new.mp4", size: 200 })).toBe(true);
    expect(asset.path).toBe("/new.mp4");
    expect(asset.width).toBe(640);
    expect(asset.height).toBe(360);
    expect(asset.fps).toBe(25);
    expect(asset.hasVideo).toBe(true);
    expect(asset.hasAudio).toBe(false);
    expect(asset.acodec).toBe("");
    expect(asset.hdr).toBe(false);
  });

  it("标签素材快照独立于后来对全局素材库的修改", async () => {
    mocks.invoke.mockImplementation(async (command: string) => command === "ffmpeg_probe" ? probeText : "");
    const original = await importFile({ name: "标签A.mp4", path: "/a.mp4", size: 100 });
    const snapshot = snapshotMediaLibrary();
    original.name = "改过.mp4";
    original.thumbs.push("later.jpg");
    assets.push(mediaAsset({ id: "asset-2", name: "标签B.mp4", path: "/b.mp4" }));

    restoreMediaLibrary(snapshot);

    expect(assets).toHaveLength(1);
    expect(assets[0].name).toBe("标签A.mp4");
    expect(assets[0].thumbs).toEqual([]);
    expect(pickedOf(assets[0])?.path).toBe("/a.mp4");
  });

  it("异步生成的缩略图会触发素材库响应式更新", async () => {
    class FakeImage {
      static instances: FakeImage[] = [];
      naturalWidth = 640;
      naturalHeight = 360;
      crossOrigin = "";
      private url = "";
      private listeners = new Map<string, Set<() => void>>();

      constructor() { FakeImage.instances.push(this); }
      get src() { return this.url; }
      set src(value: string) {
        this.url = value;
        if (FakeImage.instances.length === 1) queueMicrotask(() => this.emit("load"));
      }
      addEventListener(name: string, cb: () => void) {
        const list = this.listeners.get(name) ?? new Set();
        list.add(cb);
        this.listeners.set(name, list);
      }
      removeEventListener(name: string, cb: () => void) {
        this.listeners.get(name)?.delete(cb);
      }
      emit(name: string) {
        for (const cb of this.listeners.get(name) ?? []) cb();
      }
    }

    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toDataURL: () => "data:image/jpeg;base64,eA==",
    };
    vi.stubGlobal("Image", FakeImage);
    vi.stubGlobal("document", { createElement: () => canvas });
    try {
      const asset = await importFile({ name: "reactive.png", path: "/reactive.png", size: 10 });
      const thumbCount = computed(() => assetById(asset.id)?.thumbs.length ?? -1);
      expect(isReactive(asset)).toBe(true);
      expect(thumbCount.value).toBe(0);

      FakeImage.instances[1].emit("load");
      await vi.waitFor(() => expect(thumbCount.value).toBe(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("零时长视频不可用，打开空工程会清掉旧素材库", () => {
    expect(assetUsable(mediaAsset({ duration: 0 }))).toBe(false);
    assets.push(mediaAsset());
    applyText(JSON.stringify({ project: { name: "空工程", tracks: [] }, assets: [] }), "空工程");
    expect(project.name).toBe("空工程");
    expect(assets).toHaveLength(0);
  });
});
