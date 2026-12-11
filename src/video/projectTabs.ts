/**
 * 多工程标签页（本窗口内）与工程封面。
 *
 * 每个标签自己存一份工程快照、素材库快照、撤销/重做栈、落盘路径、改动词数和脏标记；切标签时把
 * 当前工程序列化进自己的标签，再把目标标签的快照装回来。标签只在本次打开窗口里有效——关窗后
 * 只剩自动存档里的那一份（当前标签），不在这里另存一份，免得和自动存档、最近工程变成三个真相。
 *
 * 封面是 320px 宽的小 JPEG，按工程文件路径记在 localStorage：最近工程列表里也能看见。
 */
import { reactive, ref } from "vue";
import type { MediaLibrarySnapshot } from "./media/library";
import type { HistoryState } from "./project";

export interface ProjectTab {
  id: string;
  name: string;
  /** 切走时的工程信封 JSON（含素材清单） */
  snapshot: string;
  /** 切走时的素材库；picked/file 只在本窗口内传递，不写进工程 JSON */
  media: MediaLibrarySnapshot;
  history: HistoryState;
  path: string;
  dirty: boolean;
  revision: number;
  savedRevision: number;
  /** 标签上的小封面，空串表示还没设过 */
  cover: string;
  updatedAt: number;
}

export const tabs = ref<ProjectTab[]>([]);
export const activeTabId = ref("");

export const MAX_TABS = 6;

const COVER_KEY = "xinguo-video-project-covers";
const COVER_LIMIT = 24;

function loadCovers(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COVER_KEY) || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, string> = {};
    for (const [path, data] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof data === "string" && data.startsWith("data:image/")) out[path] = data;
    }
    return out;
  } catch {
    return {};
  }
}

export const covers = reactive<Record<string, string>>(loadCovers());

function saveCovers() {
  try {
    localStorage.setItem(COVER_KEY, JSON.stringify(covers));
  } catch {
    // 配额满就只留这次会话里的封面
  }
}

/** 一张图几十 KB，最多留 24 个路径的封面，超了就丢最早写进去的 */
export function rememberCover(path: string, data: string) {
  if (!path || !data) return;
  covers[path] = data;
  const keys = Object.keys(covers);
  if (keys.length > COVER_LIMIT) {
    for (const k of keys.slice(0, keys.length - COVER_LIMIT)) delete covers[k];
  }
  saveCovers();
}

export function coverFor(path: string): string {
  return path ? covers[path] || "" : "";
}

export function forgetCover(path: string) {
  if (!path || !(path in covers)) return;
  delete covers[path];
  saveCovers();
}

export function makeTabId(): string {
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
