/**
 * 工程文件（.xgvp，就是一份 JSON）的存与读。
 *
 * 文件里除了工程本体还带一张素材清单（id / 名字 / 绝对路径 / 类型）：
 * 素材文件本身不进工程，只记路径，读回来时按路径重新挂上（library.attachFromProject）。
 * 素材被挪走或换了电脑，路径就失效，那些片段会在界面上标成「素材缺失」，
 * 用户点一下重新指到文件上即可，工程结构不丢。
 *
 * 自动存档在桌面版写进应用数据目录的 SQLite（video-autosave.db）：localStorage 只有几 MB，
 * 工程一长就会写失败，而且失败被吞掉时用户以为存上了。库里同时留最近 30 份历史快照，
 * 工程菜单里可以挑一份回滚。浏览器（开发预览）没有 Tauri，退回 localStorage。
 */
import { invoke } from "@tauri-apps/api/core";
import { ref } from "vue";
import { open, save } from "@tauri-apps/plugin-dialog";
import { join } from "@tauri-apps/api/path";
import { copyFile, exists, mkdir, readFile, stat, writeFile } from "@tauri-apps/plugin-fs";
import { assets, assetFingerprint, attachFromProject, restoreMediaLibrary } from "./media/library";
import { isShell, pickProjectFile } from "./media/localFiles";
import { mergeLibrary, serializeLibrary, type LibrarySnapshot } from "./media/organize";
import { loadProject, project, serialize, usedAssetIds } from "./project";
import type { MediaAsset, MediaKind, MediaProbe } from "./types";

export const PROJECT_EXT = "xgvp";
const AUTOSAVE_KEY = "xinguo-video-editor-autosave";
const RECENT_KEY = "xinguo-video-recent-projects";
const RECENT_LIMIT = 8;

export interface ProjectAssetEntry {
  id: string;
  name: string;
  path: string;
  kind: string;
  /** 存盘时的原文件大小与时长：文件挪走后批量重定位靠它匹配（老工程没有这两个字段） */
  size?: number;
  duration?: number;
  /** 内容指纹（大小 + 头尾采样）；没有就只用名字/大小/时长匹配 */
  fingerprint?: string;
  /** 最近一次成功探测的媒体信息；文件大小未变时复用，避免每次打开都重跑 ffmpeg */
  probe?: MediaProbe;
}

export interface ProjectFile {
  kind: "xinguo-video-project";
  version: number;
  savedAt: number;
  assets: ProjectAssetEntry[];
  /** 素材库组织信息（标签 / 颜色 / 置顶 / 分组）；老工程没有这一段 */
  library?: LibrarySnapshot;
  project: Record<string, unknown>;
}

/** 存盘用的素材清单：只带工程里真的用到的那些，删掉的素材不跟着进文件 */
function manifest(): ProjectAssetEntry[] {
  const used = new Set(usedAssetIds());
  return assets
    .filter((a) => used.has(a.id))
    .map((a) => ({
      id: a.id,
      name: a.name,
      path: a.path,
      kind: a.kind,
      size: a.expectedSize || a.size || undefined,
      duration: a.expectedDuration || a.duration || undefined,
      fingerprint: assetFingerprint(a.id) || undefined,
      probe: probeOf(a),
    }));
}

function probeOf(a: MediaAsset): MediaProbe | undefined {
  if (a.probeState !== "ready") return undefined;
  return {
    duration: a.duration,
    width: a.width,
    height: a.height,
    fps: a.fps,
    hasVideo: a.hasVideo,
    hasAudio: a.hasAudio,
    vcodec: a.vcodec,
    acodec: a.acodec,
    pixFmt: a.pixFmt,
    hdr: a.hdr,
  };
}

function envelope(): ProjectFile {
  return {
    kind: "xinguo-video-project",
    version: project.version,
    savedAt: Date.now(),
    assets: manifest(),
    library: serializeLibrary(),
    project: JSON.parse(serialize()) as Record<string, unknown>,
  };
}

export function projectJson(): string {
  return JSON.stringify(envelope(), null, 2);
}

/** 存到用户挑的位置；返回落盘路径，取消返回空串 */
export async function saveProjectAs(): Promise<string> {
  const bytes = new TextEncoder().encode(projectJson());
  const base = (project.name || "剪辑工程").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
  if (isShell()) {
    const outPath = await save({
      title: "保存剪辑工程",
      defaultPath: `${base}.${PROJECT_EXT}`,
      filters: [{ name: "剪辑工程", extensions: [PROJECT_EXT, "json"] }],
    });
    if (!outPath) return "";
    await writeFile(outPath, bytes);
    return outPath;
  }
  downloadBlob(`${base}.${PROJECT_EXT}`, bytes);
  return `${base}.${PROJECT_EXT}`;
}

/** 覆盖存到已经存过的那个位置，不再弹框（Ctrl+S 走这条） */
export async function saveProjectTo(path: string): Promise<void> {
  const bytes = new TextEncoder().encode(projectJson());
  if (isShell()) {
    await writeFile(path, bytes);
    return;
  }
  downloadBlob(path.split(/[\\/]/).pop() || `剪辑工程.${PROJECT_EXT}`, bytes);
}

/** 挑一个工程文件读进来；取消返回 null */
export async function openProjectFile(): Promise<{ name: string; assets: number; path: string } | null> {
  const picked = await pickProjectFile();
  if (!picked) return null;
  const res = applyText(picked.text, picked.name.replace(/\.(xgvp|json)$/i, ""), dirOf(picked.path));
  return { ...res, path: picked.path };
}

/** 按路径打开（最近工程列表用）：浏览器里没有可用的本机路径，返回 null */
export async function openProjectPath(path: string): Promise<{ name: string; assets: number; path: string } | null> {
  if (!isShell()) return null;
  const bytes = await readFile(path);
  const name = path.split(/[\\/]/).pop() || "剪辑工程";
  const res = applyText(new TextDecoder().decode(bytes), name.replace(/\.(xgvp|json)$/i, ""), dirOf(path));
  return { ...res, path };
}

function dirOf(path: string): string {
  return path ? path.replace(/[\\/][^\\/]*$/, "") : "";
}

/* --------------------------------------------------------------- 工程打包 */

export interface PackResult {
  dir: string;
  projectPath: string;
  copied: number;
  missing: string[];
  bytes: number;
}

function safeFileName(name: string): string {
  return (name || "").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 60);
}

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

/**
 * 工程 + 素材打包：在用户挑的文件夹里建一个子目录，把工程用到的素材复制进 media/，
 * 工程里的素材路径改写成相对路径。换电脑/交付时整包拷走就能直接打开，不必逐个重连。
 *
 * 只复制真的用到的素材，缺文件的不拦着打包，列在 missing 里让用户自己决定。
 */
export async function packProject(): Promise<PackResult | null> {
  if (!isShell()) throw new Error("打包工程要在桌面版里做：要把素材文件复制到工程旁边");
  // 用户选目录也可能耗时：在第一个 await 前固定工程、清单和组织信息，后面只复制这份快照
  const env = envelope();
  const base = safeFileName(String(env.project.name || "剪辑工程"));
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const folder = await open({ directory: true, multiple: false, title: "选一个文件夹，工程和素材会装进它的子文件夹" });
  if (!folder || typeof folder !== "string") return null;

  let dir = await join(folder, `${base}-素材包-${stamp}`);
  for (let n = 2; await exists(dir); n++) dir = await join(folder, `${base}-素材包-${stamp}-${n}`);
  const mediaDir = await join(dir, "media");
  await mkdir(mediaDir, { recursive: true });

  const list = env.assets;
  const entries: ProjectAssetEntry[] = [];
  const missing: string[] = [];
  const taken = new Set<string>();
  let bytes = 0;

  for (const [i, item] of list.entries()) {
    const available = !!item.path && (await exists(item.path).catch(() => false));
    if (!available) {
      missing.push(item.name);
      continue;
    }
    const ext = extOf(item.path) || extOf(item.name);
    const stem = safeFileName(extOf(item.name) ? item.name.slice(0, -(extOf(item.name).length + 1)) : item.name) || `素材${i + 1}`;
    let fileName = `${pad(i + 1)}-${stem}${ext ? `.${ext}` : ""}`;
    for (let dup = 2; taken.has(fileName.toLowerCase()); dup++) {
      fileName = `${pad(i + 1)}-${stem}-${dup}${ext ? `.${ext}` : ""}`;
    }
    taken.add(fileName.toLowerCase());
    try {
      await copyFile(item.path, await join(mediaDir, fileName));
    } catch (e) {
      missing.push(`${item.name}（复制失败：${e instanceof Error ? e.message : String(e)}）`);
      continue;
    }
    const info = await stat(item.path).catch(() => null);
    bytes += Number(info?.size ?? 0);
    entries.push({
      id: item.id,
      name: item.name,
      path: `media/${fileName}`,
      kind: item.kind,
      size: Number(info?.size ?? 0) || item.size || undefined,
      duration: item.duration || undefined,
      fingerprint: item.fingerprint || undefined,
      probe: item.probe,
    });
  }

  env.assets = entries;
  const projectPath = await join(dir, `${base}.xgvp`);
  await writeFile(projectPath, new TextEncoder().encode(JSON.stringify(env, null, 2)));
  return { dir, projectPath, copied: entries.length, missing, bytes };
}

export interface RecentProject {
  name: string;
  path: string;
  savedAt: number;
}

/** 最近打开/存过的工程（只记路径，不复制内容）；浏览器里没有可回访的路径，返回空 */
export function recentProjects(): RecentProject[] {
  if (!isShell()) return [];
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((r): r is RecentProject => !!r && typeof r.path === "string" && !!r.path)
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

/** 存盘/打开成功后调用；同一个路径只留一条，排到最前 */
export function rememberRecentProject(path: string, name: string) {
  if (!isShell() || !path) return;
  try {
    const rest = recentProjects().filter((r) => r.path !== path);
    const next = [{ name: name || "剪辑工程", path, savedAt: Date.now() }, ...rest].slice(0, RECENT_LIMIT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // 写不进去不影响正常存盘
  }
}

/** 列表里一条已经不在了（例如文件被删）时，把它从最近里拿掉 */
export function forgetRecentProject(path: string) {
  try {
    const next = recentProjects().filter((r) => r.path !== path);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // 同上
  }
}

function probeFrom(value: unknown): MediaProbe | undefined {
  if (!value || typeof value !== "object") return undefined;
  const p = value as Partial<MediaProbe>;
  if (typeof p.duration !== "number" || typeof p.width !== "number" || typeof p.height !== "number") return undefined;
  if (!p.hasVideo && !p.hasAudio) return undefined;
  return {
    duration: Number(p.duration) || 0,
    width: Number(p.width) || 0,
    height: Number(p.height) || 0,
    fps: Number(p.fps) || 0,
    hasVideo: !!p.hasVideo,
    hasAudio: !!p.hasAudio,
    vcodec: typeof p.vcodec === "string" ? p.vcodec : "",
    acodec: typeof p.acodec === "string" ? p.acodec : "",
    pixFmt: typeof p.pixFmt === "string" ? p.pixFmt : "",
    hdr: !!p.hdr,
  };
}

/**
 * 把一份工程 JSON 文本装进当前工程。
 * 素材是按路径异步接回来的（library.attachFromProject），断链的那几个随后出现在 brokenAssets 里，
 * 所以这里只报「工程里记了几个素材」，不在这一瞬间下「有没有丢」的结论。
 */
export function applyText(text: string, fallbackName: string, baseDir = ""): { name: string; assets: number } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("这个文件不是合法的工程 JSON");
  }
  const env = raw as Partial<ProjectFile>;
  // 认两种形状：带 kind 的信封，和直接把 project 摊平在根上的
  const body = (env.project ?? env) as Record<string, unknown>;
  if (!body || typeof body !== "object" || !Array.isArray(body.tracks)) {
    throw new Error("这份文件里没有剪辑工程数据");
  }
  // 打包过的工程素材是相对路径（media/xxx）：按工程文件所在目录补回绝对路径
  const resolvePath = (p: string) => {
    if (!baseDir) return p;
    if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/")) return p;
    return `${baseDir.replace(/[\\/]+$/, "")}/${p.replace(/^\.?[\\/]+/, "")}`;
  };
  const list = (Array.isArray(env.assets) ? env.assets : []).filter((a) => a && a.id && a.path);
  loadProject(body as never);
  if (!project.name) project.name = fallbackName || "剪辑工程";
  // 组织信息只是补全本机没有的那部分，本机已经标过的标签/分组不会被工程覆盖
  mergeLibrary(env.library);
  // 打开/切换是一份新工程：先清掉旧素材库，再按清单挂占位素材；恢复代次会挡掉旧工程的异步探测
  restoreMediaLibrary({ assets: [], picked: [], fingerprints: [] });
  void attachFromProject(
    list.map((a) => ({
      id: String(a.id),
      name: String(a.name || "素材"),
      path: resolvePath(String(a.path)),
      kind: (a.kind as MediaKind) || "video",
      size: Number(a.size) || 0,
      duration: Number(a.duration) || 0,
      fingerprint: typeof a.fingerprint === "string" ? a.fingerprint : "",
      probe: probeFrom(a.probe),
    }))
  );
  return { name: project.name, assets: list.length };
}

export async function hasAutosave(): Promise<boolean> {
  await autosaveQueue;
  if (!isShell()) return !!readLocalAutosave();
  try {
    return (await invoke<string | null>("autosave_load")) !== null;
  } catch {
    return false;
  }
}

/** 用户勾过「不再提示」：以后有自动存档就直接接着剪，不再问 */
const AUTOSAVE_RESUME_KEY = "xinguo-video-autosave-resume";

export function autosaveResumeSilently(): boolean {
  try {
    return localStorage.getItem(AUTOSAVE_RESUME_KEY) === "1";
  } catch {
    return false;
  }
}

export function setAutosaveResumeSilently(on: boolean) {
  try {
    if (on) localStorage.setItem(AUTOSAVE_RESUME_KEY, "1");
    else localStorage.removeItem(AUTOSAVE_RESUME_KEY);
  } catch {
    // 存不下就还是每次问一句，不影响剪
  }
}

/**
 * 最近一次自动存档失败的原因；空串表示正常。
 * 以前这里静默吞掉，用户以为存上了；现在界面看到非空就提示一次，让 TA 手动存盘兜底。
 */
export const autosaveError = ref("");

type AutosaveTask =
  | { kind: "write"; text: string; name: string; shell: boolean }
  | { kind: "clear"; shell: boolean };

/** 写/清共用一条队列：旧慢写不会越过新快照，clear 之后也不会再补写调用前排队的旧快照 */
let autosaveQueue: Promise<void> = Promise.resolve();

function enqueueAutosave(task: AutosaveTask): Promise<void> {
  const result = autosaveQueue.then(async () => {
    if (task.kind === "clear") {
      if (task.shell) await invoke("autosave_clear").catch(() => {});
      else {
        try {
          localStorage.removeItem(AUTOSAVE_KEY);
        } catch {
          // 删不掉不影响用
        }
      }
      return;
    }
    if (!task.shell) {
      try {
        localStorage.setItem(AUTOSAVE_KEY, task.text);
        autosaveError.value = "";
      } catch (e) {
        autosaveError.value = e instanceof Error ? e.message : "浏览器本地存储写不进去";
      }
      return;
    }
    try {
      await invoke("autosave_save", { json: task.text, name: task.name });
      autosaveError.value = "";
    } catch (e) {
      autosaveError.value = typeof e === "string" ? e : e instanceof Error ? e.message : "自动存档写入失败";
    }
  });
  autosaveQueue = result.catch(() => {});
  return result;
}

/** 写自动存档：桌面版进 SQLite，浏览器退回 localStorage。快照在调用时同步生成，返回的 Promise 只在关窗/离开时等一次 */
export function writeAutosave(): Promise<void> {
  const task: AutosaveTask = {
    kind: "write",
    text: projectJson(),
    name: project.name || "未命名剪辑",
    shell: isShell(),
  };
  return enqueueAutosave(task);
}

function readLocalAutosave(): string | null {
  try {
    return localStorage.getItem(AUTOSAVE_KEY);
  } catch {
    return null;
  }
}

export async function readAutosave(): Promise<string | null> {
  await autosaveQueue;
  if (!isShell()) return readLocalAutosave();
  try {
    return await invoke<string | null>("autosave_load");
  } catch {
    return null;
  }
}

export function clearAutosave(): Promise<void> {
  return enqueueAutosave({ kind: "clear", shell: isShell() });
}

/** 上一次 restoreAutosave 是不是「有存档但读不出来」：这种不能顺手删，留着还有救 */
export const autosaveCorrupt = ref(false);

/** 从自动存档恢复；没有存档返回 false */
export async function restoreAutosave(): Promise<boolean> {
  const text = await readAutosave();
  if (!text) {
    autosaveCorrupt.value = false;
    return false;
  }
  try {
    applyText(text, "未命名剪辑");
    autosaveCorrupt.value = false;
    return true;
  } catch {
    // 读不出来别删：这份是唯一一份，删了就真没了。留着让用户去历史版本里挑一份
    autosaveCorrupt.value = true;
    return false;
  }
}

/* ------------------------------------------------------------- 历史版本 */

export interface AutoVersion {
  id: number;
  name: string;
  savedAt: number;
  bytes: number;
}

/** 最近 30 份自动快照（每分钟最多一份）；浏览器里没有历史版本 */
export async function autosaveVersions(): Promise<AutoVersion[]> {
  if (!isShell()) return [];
  try {
    return await invoke<AutoVersion[]>("autosave_versions");
  } catch {
    return [];
  }
}

export async function readAutosaveVersion(id: number): Promise<string | null> {
  if (!isShell()) return null;
  try {
    return await invoke<string | null>("autosave_version_load", { id });
  } catch {
    return null;
  }
}

function downloadBlob(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
