import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProject, project, ui } from "../project";
import { PlaybackEngine } from "../playback/engine";
import { beautifiedSource } from "../render/beauty";
import { drawFrame } from "../render/composite";
import { ensurePersonModel, personMatteSource } from "../render/person";
import type { Clip, MediaAsset, Project } from "../types";

const postFx = vi.hoisted(() => ({
  eraseCanvases: [] as string[],
  watermarkCanvases: [] as string[],
}));

vi.mock("../render/erase", () => ({
  drawEraseStrokes: vi.fn((ctx: CanvasRenderingContext2D) => {
    postFx.eraseCanvases.push((ctx.canvas as unknown as FakeCanvas).id);
  }),
}));

vi.mock("../render/watermark", () => ({
  drawWatermark: vi.fn((ctx: CanvasRenderingContext2D) => {
    postFx.watermarkCanvases.push((ctx.canvas as unknown as FakeCanvas).id);
  }),
}));

const vision = vi.hoisted(() => ({
  create: vi.fn(),
  segment: vi.fn(),
}));

vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
  ImageSegmenter: { createFromOptions: vision.create },
}));

interface Op {
  name: string;
  source?: unknown;
  gco?: string;
}

class FakeContext {
  filter = "none";
  globalAlpha = 1;
  globalCompositeOperation = "source-over";
  imageSmoothingEnabled = true;
  fillStyle: unknown = "#000000";
  strokeStyle: unknown = "#000000";
  lineWidth = 1;
  lineCap = "butt";
  lineJoin = "miter";
  font = "";
  textBaseline = "alphabetic";
  ops: Op[] = [];

  constructor(public canvas: FakeCanvas) {}

  save() {}
  restore() {}
  setTransform(..._args: number[]) {}
  translate(..._args: number[]) {}
  rotate(..._args: number[]) {}
  scale(..._args: number[]) {}
  clearRect(..._args: number[]) {}
  fillRect(..._args: number[]) { this.ops.push({ name: "fillRect", gco: this.globalCompositeOperation }); }
  stroke(..._args: unknown[]) { this.ops.push({ name: "stroke", gco: this.globalCompositeOperation }); }
  fill(..._args: unknown[]) { this.ops.push({ name: "fill", gco: this.globalCompositeOperation }); }
  beginPath() {}
  closePath() {}
  moveTo(..._args: number[]) {}
  lineTo(..._args: number[]) {}
  arc(..._args: number[]) {}
  arcTo(..._args: number[]) {}
  ellipse(..._args: number[]) {}
  rect(..._args: number[]) {}
  clip() {}
  setLineDash(..._args: number[]) {}
  drawImage(source: unknown, ..._args: unknown[]) {
    this.ops.push({ name: "drawImage", source, gco: this.globalCompositeOperation });
  }
  createImageData(w: number, h: number): ImageData {
    return { data: new Uint8ClampedArray(w * h * 4) } as ImageData;
  }
  getImageData(_x: number, _y: number, w: number, h: number): ImageData {
    return { data: new Uint8ClampedArray(w * h * 4) } as ImageData;
  }
  putImageData(..._args: unknown[]) {}
  createRadialGradient(..._args: number[]): CanvasGradient {
    return { addColorStop() {} } as CanvasGradient;
  }
  createLinearGradient(..._args: number[]): CanvasGradient {
    return { addColorStop() {} } as CanvasGradient;
  }
  measureText(text: string): TextMetrics {
    return { width: text.length * 10 } as TextMetrics;
  }
}

class FakeCanvas {
  width = 0;
  height = 0;
  ctx = new FakeContext(this);

  constructor(public id: string) {}

  getContext(_type: string, _options?: unknown): CanvasRenderingContext2D {
    return this.ctx as unknown as CanvasRenderingContext2D;
  }
}

class FakeImage {
  static instances: FakeImage[] = [];
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  crossOrigin = "";
  currentSrc = "";
  private url = "";

  constructor() { FakeImage.instances.push(this); }
  get src() { return this.url; }
  set src(value: string) { this.url = value; }
  getAttribute(name: string) { return name === "src" ? this.url : null; }
}

class FakeVideo {
  currentSrc = "";
  src = "";
  currentTime = 0;
  videoWidth = 0;
  videoHeight = 0;
  readyState = 0;
}

const asProject = (raw: unknown) => raw as Partial<Project>;
const asClip = (raw: unknown) => raw as Clip;

function imageProject(assetId = "asset-1") {
  loadProject(asProject({
    fps: 30,
    width: 100,
    height: 100,
    tracks: [{
      id: "v1",
      kind: "video",
      name: "video",
      clips: [{ id: "c1", kind: "video", assetId, start: 0, duration: 10, sourceIn: 0, speed: 1, volume: 0 }],
    }],
  }));
}

function imageAsset(id: string, url: string): MediaAsset {
  return { id, kind: "image", url, duration: 0, width: 100, height: 100 } as MediaAsset;
}

let createdCanvases: FakeCanvas[] = [];
let uiSnapshot: { playing: boolean; playhead: number; selectedClipId: string; selectedClipIds: string[] };

beforeEach(() => {
  createdCanvases = [];
  FakeImage.instances = [];
  postFx.eraseCanvases.length = 0;
  postFx.watermarkCanvases.length = 0;
  uiSnapshot = {
    playing: ui.playing,
    playhead: ui.playhead,
    selectedClipId: ui.selectedClipId,
    selectedClipIds: [...ui.selectedClipIds],
  };
  vi.stubGlobal("HTMLCanvasElement", FakeCanvas);
  vi.stubGlobal("HTMLImageElement", FakeImage);
  vi.stubGlobal("HTMLVideoElement", FakeVideo);
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("document", {
    createElement(tag: string) {
      if (tag !== "canvas") throw new Error(`unexpected element: ${tag}`);
      const canvas = new FakeCanvas(`canvas-${createdCanvases.length}`);
      createdCanvases.push(canvas);
      return canvas;
    },
  });
});

afterEach(() => {
  ui.playing = uiSnapshot.playing;
  ui.playhead = uiSnapshot.playhead;
  ui.selectedClipId = uiSnapshot.selectedClipId;
  ui.selectedClipIds = [...uiSnapshot.selectedClipIds];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("播放引擎确定性", () => {
  it("非交互引擎 pause/dispose 不修改预览 UI 和选择状态", () => {
    imageProject();
    ui.playing = true;
    ui.playhead = 3;
    ui.selectedClipId = "selected";
    ui.selectedClipIds = ["selected"];
    const engine = new PlaybackEngine(project, false);

    engine.pause();
    engine.dispose();

    expect(ui.playing).toBe(true);
    expect(ui.playhead).toBe(3);
    expect(ui.selectedClipId).toBe("selected");
    expect(ui.selectedClipIds).toEqual(["selected"]);
  });

  it("sourcesAt 只返回已加载图片", () => {
    imageProject();
    const engine = new PlaybackEngine(project, false, [imageAsset("asset-1", "asset://one")]);

    expect(engine.sourcesAt(0).size).toBe(0);
    const img = FakeImage.instances[0];
    img.complete = true;
    img.naturalWidth = 100;
    img.naturalHeight = 100;

    expect(engine.sourcesAt(0).get("c1")).toBe(img);
  });
});

describe("渲染缓存与隔离", () => {
  it("美颜缓存区分 assetId 和源 identity", () => {
    const clip = asClip({
      id: "beauty-cache",
      assetId: "asset-1",
      beautySmooth: 0,
      beautyWhite: 0,
      beautyRosy: 0,
      slimBody: 0,
      longLegs: 0,
    });
    const first = new FakeImage();
    first.naturalWidth = first.naturalHeight = 100;
    first.currentSrc = "asset://one";
    beautifiedSource(clip, first as unknown as HTMLImageElement);
    const afterFirst = createdCanvases.reduce((n, c) => n + c.ctx.ops.filter((op) => op.name === "drawImage").length, 0);

    const second = new FakeImage();
    second.naturalWidth = second.naturalHeight = 100;
    second.currentSrc = "asset://two";
    beautifiedSource(clip, second as unknown as HTMLImageElement);
    const afterSecond = createdCanvases.reduce((n, c) => n + c.ctx.ops.filter((op) => op.name === "drawImage").length, 0);
    expect(afterSecond).toBe(afterFirst + 1);

    beautifiedSource(clip, second as unknown as HTMLImageElement);
    const afterHit = createdCanvases.reduce((n, c) => n + c.ctx.ops.filter((op) => op.name === "drawImage").length, 0);
    expect(afterHit).toBe(afterSecond);

    clip.assetId = "asset-2";
    beautifiedSource(clip, second as unknown as HTMLImageElement);
    const afterAssetChange = createdCanvases.reduce((n, c) => n + c.ctx.ops.filter((op) => op.name === "drawImage").length, 0);
    expect(afterAssetChange).toBe(afterHit + 1);
  });

  it("人像缓存区分素材与羽化，仅交互预览节流且导出逐帧", async () => {
    vision.create.mockResolvedValue({ segment: vision.segment });
    vision.segment.mockImplementation(() => ({
      categoryMask: { getAsUint8Array: () => new Uint8Array(256 * 256).fill(1) },
      close: vi.fn(),
    }));
    vision.segment.mockClear();
    await ensurePersonModel();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    ui.playing = false;
    const clip = asClip({ id: "person-cache", assetId: "asset-1", aiMatte: true, matteFeather: 0.5, matteBg: "none" });
    const src = new FakeImage();
    src.naturalWidth = src.naturalHeight = 100;
    src.currentSrc = "asset://one";

    const before = createdCanvases.length;
    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-1", "preview")).not.toBeNull();
    expect(createdCanvases.length - before).toBe(5); // subject/out/mask/input/feather
    expect(vision.segment).toHaveBeenCalledTimes(1);

    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-2", "preview")).not.toBeNull();
    expect(vision.segment).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1080);
    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-2", "preview")).not.toBeNull();
    expect(createdCanvases.length - before).toBe(5);
    expect(vision.segment).toHaveBeenCalledTimes(2);

    personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-2", "preview");
    expect(vision.segment).toHaveBeenCalledTimes(2);

    clip.matteFeather = 0.6;
    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-2", "preview")).not.toBeNull();
    expect(vision.segment).toHaveBeenCalledTimes(3);

    clip.assetId = "asset-2";
    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-2", "preview")).not.toBeNull();
    expect(vision.segment).toHaveBeenCalledTimes(4);

    expect(personMatteSource(clip, src as unknown as HTMLImageElement, 100, 100, "frame-3", "export")).not.toBeNull();
    expect(vision.segment).toHaveBeenCalledTimes(5);
  });

  it("普通片段直接合成，不创建整屏离屏画布", () => {
    imageProject();
    const main = new FakeCanvas("main");
    main.width = main.height = 100;
    const source = new FakeCanvas("source");
    source.width = source.height = 100;
    const before = createdCanvases.length;

    drawFrame(
      main.ctx as unknown as CanvasRenderingContext2D,
      0,
      new Map([["c1", source as unknown as HTMLCanvasElement]]),
      project,
    );

    const draws = main.ctx.ops.filter((op) => op.name === "drawImage");
    expect(createdCanvases.length).toBe(before);
    expect(draws).toHaveLength(1);
    expect(draws[0].source).toBe(source);
  });

  it("post-effects 只采样离屏层，主画布最终只合成一次", () => {
    imageProject();
    const clip = project.tracks[0].clips[0];
    clip.vignette = 1;
    clip.borderWidth = 2;
    clip.effects = [{ type: "scanline", amount: 1 }];
    const main = new FakeCanvas("main");
    main.width = main.height = 100;
    const source = new FakeCanvas("source");
    source.width = source.height = 100;

    drawFrame(
      main.ctx as unknown as CanvasRenderingContext2D,
      0,
      new Map([["c1", source as unknown as HTMLCanvasElement]]),
      project,
    );

    const draws = main.ctx.ops.filter((op) => op.name === "drawImage");
    expect(draws).toHaveLength(1);
    const layer = draws[0].source as FakeCanvas;
    expect(layer).not.toBe(main);
    expect(postFx.eraseCanvases).toEqual([layer.id]);
    expect(postFx.watermarkCanvases).toEqual([layer.id]);
    expect(layer.ctx.ops.some((op) => op.name === "drawImage" && op.gco === "destination-in")).toBe(true);
    // 背景之外，暗角/扫描线/边框都不能直接画到主画布。
    expect(main.ctx.ops.filter((op) => op.name === "fillRect")).toHaveLength(1);
    expect(main.ctx.ops.filter((op) => op.name === "stroke")).toHaveLength(0);
  });
});
