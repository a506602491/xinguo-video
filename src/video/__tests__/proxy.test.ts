import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaAsset } from "../types";
import { proxyTarget, startProxy } from "../media/proxy";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  stat: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  listen: vi.fn(),
  join: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@tauri-apps/api/path", () => ({
  appCacheDir: async () => "/cache",
  join: mocks.join,
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  stat: mocks.stat,
  rename: mocks.rename,
  remove: mocks.remove,
}));
vi.mock("../media/localFiles", () => ({
  kindOfName: (name: string) => (/\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(name) ? "audio" : "video"),
}));

const files = new Map<string, { size: number; stream: "Video" | "Audio" }>();
let events: string[];
let invalidOutput = false;

function asset(): MediaAsset {
  return {
    id: "asset-1",
    name: "source.mp4",
    kind: "video",
    path: "/media/source.mp4",
    url: "asset:///media/source.mp4",
    duration: 1,
    width: 1920,
    height: 1080,
    fps: 30,
    hasVideo: true,
    hasAudio: true,
    size: 4096,
    thumb: "",
    thumbs: [],
    peaks: [],
    vcodec: "hevc",
    acodec: "aac",
    pixFmt: "yuv420p",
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

beforeEach(() => {
  files.clear();
  files.set("/media/source.mp4", { size: 4096, stream: "Video" });
  events = [];
  invalidOutput = false;
  mocks.join.mockReset().mockImplementation((...parts: string[]) => parts.join("/"));
  mocks.listen.mockReset().mockResolvedValue(() => {});
  mocks.stat.mockReset().mockImplementation(async (path: string) => {
    const file = files.get(path);
    if (!file) throw new Error("missing");
    return { size: file.size, mtime: new Date(0) };
  });
  mocks.rename.mockReset().mockImplementation(async (from: string, to: string) => {
    events.push("rename");
    if (files.has(to)) throw new Error("destination exists");
    const file = files.get(from);
    if (!file) throw new Error("missing temp");
    files.delete(from);
    files.set(to, file);
  });
  mocks.remove.mockReset().mockImplementation(async (path: string) => {
    files.delete(path);
  });
  mocks.invoke.mockReset().mockImplementation(async (command: string, args: { path?: string; out?: string }) => {
    if (command === "ffmpeg_probe") {
      events.push(`probe:${args.path}`);
      const file = files.get(args.path ?? "");
      if (!file) return "No such file or directory";
      return `Duration: 00:00:01.00\nStream #0:0: ${file.stream}: h264`;
    }
    if (command === "ffmpeg_make_proxy") {
      events.push(`make:${args.out}`);
      files.set(args.out ?? "", { size: invalidOutput ? 512 : 4096, stream: "Video" });
      return args.out;
    }
    throw new Error(`unexpected command: ${command}`);
  });
});

describe("预览副本确定性", () => {
  it("固定新目标，先写临时文件并探测，校验成功后才 rename", async () => {
    const media = asset();
    media.proxyPath = "/stale/proxy.mp4";
    media.proxyUrl = "asset:///stale/proxy.mp4";
    const onSettled = vi.fn();

    startProxy(media, { name: media.name, path: media.path, size: media.size }, { onSettled });
    await vi.waitFor(() => expect(media.proxyState).toBe("ready"));

    expect(media.proxyPath).not.toBe("/stale/proxy.mp4");
    expect(media.proxyPath).toMatch(/^\/cache\/xinguo-video-proxy\/p.*\.mp4$/);
    expect(media.proxyUrl).toBe(`asset://${media.proxyPath}`);
    expect(media.url).toBe(media.proxyUrl);
    expect(files.has(media.proxyPath)).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("ffmpeg_make_proxy", expect.objectContaining({ source: media.path }));
    const makeEvent = events.find((e) => e.startsWith("make:"));
    const temp = makeEvent?.slice("make:".length) ?? "";
    expect(temp).toContain(".part.mp4");
    expect(temp).not.toBe(media.proxyPath);
    expect(events.indexOf(`probe:${temp}`)).toBeLessThan(events.indexOf("rename"));
    expect(files.has(temp)).toBe(false);
    expect(onSettled).toHaveBeenCalledWith(media);
  });

  it("大于 1024 但探测不通过的缓存仍会重新转码", async () => {
    const media = asset();
    const p = { name: media.name, path: media.path, size: media.size };
    const target = await proxyTarget(p);
    files.set(target.path, { size: 4096, stream: "Audio" });

    startProxy(media, p);
    await vi.waitFor(() => expect(media.proxyState).toBe("ready"));

    expect(mocks.invoke.mock.calls.some(([command]) => command === "ffmpeg_make_proxy")).toBe(true);
    expect(files.get(target.path)?.stream).toBe("Video");
  });

  it("临时文件校验失败时不提升目标，也不会留下半成品", async () => {
    invalidOutput = true;
    const media = asset();
    const onSettled = vi.fn();

    startProxy(media, { name: media.name, path: media.path, size: media.size }, { onSettled });
    await vi.waitFor(() => expect(media.proxyState).toBe("failed"));

    expect(media.proxyError).toContain("校验失败");
    expect(media.proxyPath).toBe("");
    expect(mocks.rename).not.toHaveBeenCalled();
    expect([...files.keys()].some((path) => path.includes(".part."))).toBe(false);
    expect(onSettled).toHaveBeenCalledWith(media);
  });

  it("重连使旧 generation 失效，旧任务不能覆盖新状态", async () => {
    const media = asset();
    const oldPicked = { name: media.name, path: media.path, size: media.size };
    const oldHooks = vi.fn();
    const newHooks = vi.fn();
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    let first = true;
    let oldTemp = "";
    mocks.invoke.mockImplementation(async (command: string, args: { path?: string; out?: string }) => {
      if (command === "ffmpeg_probe") {
        const file = files.get(args.path ?? "");
        return file ? `Duration: 00:00:01.00\nStream #0:0: ${file.stream}: h264` : "No such file";
      }
      if (command === "ffmpeg_make_proxy") {
        if (first) {
          first = false;
          oldTemp = args.out ?? "";
          await oldGate;
        }
        files.set(args.out ?? "", { size: 4096, stream: "Video" });
        return args.out;
      }
      throw new Error(`unexpected command: ${command}`);
    });

    startProxy(media, oldPicked, { onSettled: oldHooks });
    await vi.waitFor(() => expect(oldTemp).not.toBe(""));
    const newPath = "/media/new-source.mp4";
    files.set(newPath, { size: 8192, stream: "Video" });
    media.path = newPath;
    media.url = `asset://${newPath}`;
    const newPicked = { name: "new-source.mp4", path: newPath, size: 8192 };
    const newTarget = await proxyTarget(newPicked);
    startProxy(media, newPicked, { onSettled: newHooks });
    releaseOld();

    await vi.waitFor(() => expect(media.proxyState).toBe("ready"));
    expect(media.proxyPath).toBe(newTarget.path);
    expect(media.url).toBe(newTarget.url);
    expect(oldHooks).not.toHaveBeenCalled();
    expect(newHooks).toHaveBeenCalledWith(media);
    expect(files.has(oldTemp)).toBe(false);
  });
});
