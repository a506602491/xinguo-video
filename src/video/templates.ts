/**
 * 剪辑模板（剪同款）。
 *
 * 模板就是一份工程快照，但把片段的 assetId 全部抹掉，只记「这个坑位原来是什么类型的素材」。
 * 应用模板时按当前素材库同类素材循环填坑：库里有两个视频，模板里四个视频位就 1/2/1/2。
 * 这样模板不绑死在某台机器的某几个文件上，换一份素材也能直接套结构。
 */
import { assets } from "./media/library";
import { loadProject, serialize } from "./project";
import type { Compound, MediaKind, Project, Track } from "./types";

const STORE_KEY = "xinguo-video-templates";
/** 本地存的是整份工程 JSON，太多会把 localStorage 撑爆；超出就先丢最老的 */
const LIMIT = 30;

export interface TemplateSlot {
  /** 模板里那个片段的 id（抹素材前记下来，填坑时按 id 找回来） */
  clipId: string;
  kind: MediaKind;
}

export interface VideoTemplate {
  id: string;
  name: string;
  createdAt: number;
  width: number;
  height: number;
  fps: number;
  /** 模板时长与片段数，列表里给一眼能看懂的概览 */
  seconds: number;
  clipCount: number;
  slots: TemplateSlot[];
  /** 抹过素材 id 的工程本体 */
  project: Record<string, unknown>;
}

export interface ApplyResult {
  name: string;
  /** 填上的坑位数 */
  bound: number;
  /** 素材库里没有同类素材、只能留空的坑位数 */
  missing: number;
}

function tracksOf(proj: Project): Track[] {
  const out: Track[] = [...proj.tracks];
  for (const comp of proj.compounds as Compound[]) out.push(...comp.tracks);
  return out;
}

/** 模板时长：所有轨道最后一个片段的右边缘 */
function projectSeconds(proj: Project): number {
  let end = 0;
  for (const t of tracksOf(proj)) for (const c of t.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

/** 素材库按类型分桶，填坑时轮着取 */
function poolByKind(): Record<MediaKind, string[]> {
  const pool: Record<MediaKind, string[]> = { video: [], audio: [], image: [] };
  for (const a of assets) if (a.kind in pool) pool[a.kind].push(a.id);
  return pool;
}

function sanitize(raw: VideoTemplate): VideoTemplate | null {
  if (!raw || typeof raw.id !== "string" || !raw.project) return null;
  const slots = Array.isArray(raw.slots)
    ? raw.slots.filter((s) => s && typeof s.clipId === "string" && (s.kind === "video" || s.kind === "audio" || s.kind === "image"))
    : [];
  return {
    id: raw.id,
    name: String(raw.name || "未命名模板"),
    createdAt: Number(raw.createdAt) || Date.now(),
    width: Number(raw.width) || 1920,
    height: Number(raw.height) || 1080,
    fps: Number(raw.fps) || 30,
    seconds: Number(raw.seconds) || 0,
    clipCount: Number(raw.clipCount) || 0,
    slots: slots.map((s) => ({ clipId: s.clipId, kind: s.kind })),
    project: raw.project,
  };
}

export function listTemplates(): VideoTemplate[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map((x) => sanitize(x as VideoTemplate)).filter((x): x is VideoTemplate => !!x);
  } catch {
    return [];
  }
}

function persist(list: VideoTemplate[]) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(0, LIMIT)));
  } catch {
    throw new Error("本机存储放不下这份模板了，删掉几个旧模板再试");
  }
}

/**
 * 把当前工程存成模板。名字重复就覆盖同名的那份，避免点两下留一串「未命名模板」。
 */
export function saveTemplate(name: string): VideoTemplate {
  const trimmed = name.trim().slice(0, 40) || "未命名模板";
  const proj = JSON.parse(serialize()) as Project;
  const slots: TemplateSlot[] = [];
  for (const track of tracksOf(proj)) {
    for (const clip of track.clips) {
      if (!clip.assetId) continue;
      const asset = assets.find((a) => a.id === clip.assetId);
      if (asset) slots.push({ clipId: clip.id, kind: asset.kind });
      clip.assetId = "";
    }
  }
  const tpl: VideoTemplate = {
    id: `tpl_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e4).toString(36)}`,
    name: trimmed,
    createdAt: Date.now(),
    width: proj.width,
    height: proj.height,
    fps: proj.fps,
    seconds: projectSeconds(proj),
    clipCount: tracksOf(proj).reduce((n, t) => n + t.clips.length, 0),
    slots,
    project: proj as unknown as Record<string, unknown>,
  };
  const rest = listTemplates().filter((t) => t.name !== trimmed);
  persist([tpl, ...rest]);
  return tpl;
}

export function removeTemplate(id: string) {
  persist(listTemplates().filter((t) => t.id !== id));
}

/**
 * 套模板：整份工程换掉（撤销栈清空，调用方要自己先问「丢改动」）。
 * 坑位按模板里记的 clipId 找，所以复合片段内部的片段也能填上。
 */
export function applyTemplate(tpl: VideoTemplate): ApplyResult {
  const proj = JSON.parse(JSON.stringify(tpl.project)) as Project;
  // 套模板等于从这份结构重开一版，工程名跟着模板走，别留在原工程的旧名字上
  proj.name = tpl.name;
  const pool = poolByKind();
  const cursor: Record<MediaKind, number> = { video: 0, audio: 0, image: 0 };
  const wanted = new Map(tpl.slots.map((s) => [s.clipId, s.kind]));
  let bound = 0;
  let missing = 0;
  for (const track of tracksOf(proj)) {
    for (const clip of track.clips) {
      const kind = wanted.get(clip.id);
      if (!kind) continue;
      const ids = pool[kind];
      if (!ids.length) {
        missing++;
        continue;
      }
      clip.assetId = ids[cursor[kind] % ids.length];
      cursor[kind]++;
      bound++;
    }
  }
  loadProject(proj);
  return { name: tpl.name, bound, missing };
}
