/**
 * 素材库的组织信息：标签、颜色标记、置顶、分组（可嵌套）。
 *
 * 这些东西只描述「素材在库里怎么摆」，完全不参与时间线和导出：
 * 素材 id 不变、片段里的 assetId 一个字节都不动，所以怎么归类都不会把时间轴弄断。
 * 按素材 id 存在 localStorage 里（桌面版 id 就是文件路径），关掉重开还在；
 * 存工程时另带一份快照写进 .xgvp 的 library 字段，换电脑打开时按 id 合并回来。
 * 老工程没有这个字段，读进来就是空的组织信息，不影响打开。
 */
import { computed, reactive, ref } from "vue";

/** 颜色标记。none = 没标颜色 */
export type AssetColor = "none" | "red" | "orange" | "yellow" | "green" | "cyan" | "blue" | "purple";

export const ASSET_COLORS: { id: AssetColor; name: string; dot: string }[] = [
  { id: "red", name: "红", dot: "#e5545e" },
  { id: "orange", name: "橙", dot: "#ef9550" },
  { id: "yellow", name: "黄", dot: "#e8c34a" },
  { id: "green", name: "绿", dot: "#4cbb7f" },
  { id: "cyan", name: "青", dot: "#43b9c8" },
  { id: "blue", name: "蓝", dot: "#5b8def" },
  { id: "purple", name: "紫", dot: "#8f6be6" },
];

const COLOR_IDS = new Set<AssetColor>(["none", ...ASSET_COLORS.map((c) => c.id)]);

export function isAssetColor(v: unknown): v is AssetColor {
  return typeof v === "string" && COLOR_IDS.has(v as AssetColor);
}

export function colorDot(color: AssetColor | undefined): string {
  return ASSET_COLORS.find((c) => c.id === color)?.dot ?? "";
}

export interface AssetMeta {
  tags: string[];
  color: AssetColor;
  pinned: boolean;
  /** 所属分组 id；空串 = 未分组 */
  groupId: string;
}

export interface AssetGroup {
  id: string;
  name: string;
  /** 上级分组 id；空串 = 顶层 */
  parentId: string;
  createdAt: number;
}

const GROUPS_KEY = "xinguo-video-org-groups";
const META_KEY = "xinguo-video-org-meta";

/** 分组最多套这么多层：再深的话窄面板里缩进就没地方放名字了 */
export const MAX_GROUP_DEPTH = 6;

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== "string") continue;
    const name = t.trim().replace(/^#/, "").slice(0, 24);
    if (name && !out.includes(name)) out.push(name);
  }
  return out.slice(0, 30);
}

function cleanMeta(raw: unknown): AssetMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Partial<AssetMeta>;
  return {
    tags: cleanTags(o.tags),
    color: isAssetColor(o.color) ? o.color : "none",
    pinned: o.pinned === true,
    groupId: typeof o.groupId === "string" ? o.groupId : "",
  };
}

function cleanGroups(raw: unknown): AssetGroup[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AssetGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const g = item as Partial<AssetGroup>;
    const id = typeof g.id === "string" ? g.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: (typeof g.name === "string" ? g.name.trim() : "").slice(0, 40) || "未命名分组",
      parentId: typeof g.parentId === "string" ? g.parentId : "",
      createdAt: Number(g.createdAt) || Date.now(),
    });
  }
  // 上级不存在的（工程残缺/手工改过文件）挂回顶层，别让它们从列表里消失
  for (const g of out) if (g.parentId && !seen.has(g.parentId)) g.parentId = "";
  return out;
}

function cleanMetaMap(raw: unknown): Record<string, AssetMeta> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, AssetMeta> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const meta = cleanMeta(value);
    if (id && meta) out[id] = meta;
  }
  return out;
}

function loadGroups(): AssetGroup[] {
  try {
    return cleanGroups(JSON.parse(localStorage.getItem(GROUPS_KEY) || "[]"));
  } catch {
    return [];
  }
}

function loadMeta(): Record<string, AssetMeta> {
  try {
    return cleanMetaMap(JSON.parse(localStorage.getItem(META_KEY) || "{}"));
  } catch {
    return {};
  }
}

export const assetGroups = ref<AssetGroup[]>(loadGroups());
export const assetMeta = reactive<Record<string, AssetMeta>>(loadMeta());

function saveGroups() {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(assetGroups.value));
  } catch {
    // 隐私模式/配额满：只在本次会话里记住
  }
}

function saveMeta() {
  try {
    localStorage.setItem(META_KEY, JSON.stringify(assetMeta));
  } catch {
    // 同上
  }
}

/** 读一个素材的组织信息；没有就给一份默认值（不改动状态，避免过滤时凭空写一堆空记录） */
export function metaOf(id: string): AssetMeta {
  return assetMeta[id] ?? { tags: [], color: "none", pinned: false, groupId: "" };
}

function writableMeta(id: string): AssetMeta {
  const cur = assetMeta[id];
  if (cur) return cur;
  const next: AssetMeta = { tags: [], color: "none", pinned: false, groupId: "" };
  assetMeta[id] = next;
  return next;
}

/* ---------------------------------------------------------------- 标签 */

/** 库里出现过的所有标签与数量，按数量降序；筛选条和编辑弹窗共用 */
export const allTags = computed(() => {
  const counts = new Map<string, number>();
  for (const meta of Object.values(assetMeta)) {
    for (const tag of meta.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-Hans-CN"));
});

/** 库里用到的颜色（含数量），筛选条只显示真正标记过的颜色 */
export const usedColors = computed(() => {
  const counts = new Map<AssetColor, number>();
  for (const meta of Object.values(assetMeta)) {
    if (!meta.color || meta.color === "none") continue;
    counts.set(meta.color, (counts.get(meta.color) ?? 0) + 1);
  }
  return ASSET_COLORS.filter((c) => counts.has(c.id)).map((c) => ({ ...c, count: counts.get(c.id) ?? 0 }));
});

export function setAssetColor(id: string, color: AssetColor) {
  writableMeta(id).color = color;
  saveMeta();
}

export function setAssetsColor(ids: string[], color: AssetColor) {
  for (const id of ids) writableMeta(id).color = color;
  saveMeta();
}

export function setAssetTags(id: string, tags: string[]) {
  writableMeta(id).tags = cleanTags(tags);
  saveMeta();
}

/** 批量加标签：已经在标签里的素材跳过，不会重复 */
export function addTagToAssets(ids: string[], tag: string) {
  const name = cleanTags([tag])[0];
  if (!name) return;
  for (const id of ids) {
    const meta = writableMeta(id);
    if (!meta.tags.includes(name)) meta.tags = [...meta.tags, name];
  }
  saveMeta();
}

export function removeTagFromAssets(ids: string[], tag: string) {
  for (const id of ids) {
    const meta = assetMeta[id];
    if (!meta || !meta.tags.includes(tag)) continue;
    meta.tags = meta.tags.filter((t) => t !== tag);
  }
  saveMeta();
}

export function setAssetPinned(id: string, pinned: boolean) {
  writableMeta(id).pinned = pinned;
  saveMeta();
}

export function setAssetsPinned(ids: string[], pinned: boolean) {
  for (const id of ids) writableMeta(id).pinned = pinned;
  saveMeta();
}

/* ---------------------------------------------------------------- 分组 */

export function groupById(id: string): AssetGroup | undefined {
  return assetGroups.value.find((g) => g.id === id);
}

/** 分组在树里的层级；0 = 顶层 */
export function groupDepth(id: string): number {
  let depth = 0;
  let cur = groupById(id);
  const seen = new Set<string>();
  while (cur?.parentId && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    depth++;
    cur = groupById(cur.parentId);
  }
  return depth;
}

/** 某个分组下面所有层级的分组 id（含自己） */
export function groupSubtreeIds(id: string): string[] {
  const out: string[] = [];
  const walk = (gid: string) => {
    if (!gid || out.includes(gid)) return;
    out.push(gid);
    for (const g of assetGroups.value) if (g.parentId === gid) walk(g.id);
  };
  walk(id);
  return out;
}

/** 分组树拉平成一列，depth 给界面缩进用；collapsed 里的子分组不展开 */
export function groupRows(collapsed: Set<string>): { group: AssetGroup; depth: number }[] {
  const out: { group: AssetGroup; depth: number }[] = [];
  const walk = (parentId: string, depth: number) => {
    for (const g of assetGroups.value) {
      if (g.parentId !== parentId) continue;
      out.push({ group: g, depth });
      if (!collapsed.has(g.id)) walk(g.id, depth + 1);
    }
  };
  walk("", 0);
  return out;
}

export function createGroup(name: string, parentId = ""): AssetGroup | null {
  const title = name.trim().slice(0, 40);
  if (!title) return null;
  if (parentId && (!groupById(parentId) || groupDepth(parentId) + 1 > MAX_GROUP_DEPTH)) return null;
  const group: AssetGroup = {
    id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: title,
    parentId,
    createdAt: Date.now(),
  };
  assetGroups.value = [...assetGroups.value, group];
  saveGroups();
  return group;
}

export function renameGroup(id: string, name: string): boolean {
  const title = name.trim().slice(0, 40);
  const group = groupById(id);
  if (!group || !title) return false;
  group.name = title;
  saveGroups();
  return true;
}

/** 换上级；不能挪到自己或自己的子孙下面，否则树会打结 */
export function moveGroup(id: string, parentId: string): boolean {
  const group = groupById(id);
  if (!group) return false;
  if (parentId === id || groupSubtreeIds(id).includes(parentId)) return false;
  if (parentId && (!groupById(parentId) || groupDepth(parentId) + 1 > MAX_GROUP_DEPTH)) return false;
  group.parentId = parentId;
  saveGroups();
  return true;
}

/**
 * 删分组：连同子分组一起删，但素材一个都不删。
 * 里面的素材挪到被删分组的上一层（顶层分组就回到未分组），免得素材跟着分组一起「消失」。
 */
export function deleteGroup(id: string): number {
  const group = groupById(id);
  if (!group) return 0;
  const gone = new Set(groupSubtreeIds(id));
  const fallback = group.parentId;
  assetGroups.value = assetGroups.value.filter((g) => !gone.has(g.id));
  let moved = 0;
  for (const meta of Object.values(assetMeta)) {
    if (!gone.has(meta.groupId)) continue;
    meta.groupId = fallback;
    moved++;
  }
  saveGroups();
  if (moved) saveMeta();
  return moved;
}

/** 把一个/一批素材放进分组；groupId 空串 = 移出分组（未分组） */
export function setAssetsGroup(ids: string[], groupId: string) {
  const target = groupId && groupById(groupId) ? groupId : "";
  for (const id of ids) writableMeta(id).groupId = target;
  saveMeta();
}

/** 素材被移出素材库时清掉组织信息；重新导入同一个文件再重新加就行 */
export function forgetOrganization(ids: string[]) {
  let touched = false;
  for (const id of ids) {
    if (assetMeta[id]) {
      delete assetMeta[id];
      touched = true;
    }
  }
  if (touched) saveMeta();
}

/** 分组里直接放着的素材数（不含子分组） */
export function directGroupCount(groupId: string, assetIds: string[]): number {
  let n = 0;
  for (const id of assetIds) if (metaOf(id).groupId === groupId) n++;
  return n;
}

/* ---------------------------------------------------------------- 存工程 */

export interface LibrarySnapshot {
  groups: AssetGroup[];
  meta: Record<string, AssetMeta>;
}

/** 写进工程文件的快照；工程没用到素材也要能带走组织信息 */
export function serializeLibrary(): LibrarySnapshot {
  return {
    groups: assetGroups.value.map((g) => ({ id: g.id, name: g.name, parentId: g.parentId, createdAt: g.createdAt })),
    meta: Object.fromEntries(
      Object.entries(assetMeta).map(([id, m]) => [
        id,
        { tags: [...m.tags], color: m.color, pinned: m.pinned, groupId: m.groupId },
      ])
    ),
  };
}

/**
 * 打开工程时把快照并进来：本机已有的分组/标签优先，文件里多出来的补齐。
 * 这样同一个文件在多台机器间来回打开不会互相覆盖，老工程（没有 library）也不报错。
 */
export function mergeLibrary(raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const snap = raw as Partial<LibrarySnapshot>;
  const incoming = cleanGroups(snap.groups);
  let groupsChanged = false;
  for (const g of incoming) {
    if (assetGroups.value.some((own) => own.id === g.id)) continue;
    assetGroups.value = [...assetGroups.value, g];
    groupsChanged = true;
  }
  if (groupsChanged) saveGroups();

  const incomingMeta = cleanMetaMap(snap.meta);
  let metaChanged = false;
  for (const [id, meta] of Object.entries(incomingMeta)) {
    if (assetMeta[id]) continue;
    assetMeta[id] = meta;
    metaChanged = true;
  }
  if (metaChanged) saveMeta();
}
