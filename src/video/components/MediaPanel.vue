<script setup lang="ts">
/**
 * 素材库：导入本机文件、看元信息、加到时间线。
 *
 * 素材只在本机，不上传。导入时会真的解一帧验证（见 media/library.ts）：
 * 解不了就转一份 H.264 预览副本，所以这里只要 decodeError 为空、放大镜能看见画面，
 * 「＋」和拖拽就可用；解不了时明确写出原因，不让用户对着黑屏猜。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import {
  BUILTIN_CATEGORIES,
  BUILTIN_TRACKS,
  importBuiltin,
  playingBuiltin,
  previewBuiltin,
  stopBuiltinPreview,
  type BuiltinCategory,
  type BuiltinTrack,
} from "../media/builtinAudio";
import {
  addMusicFile,
  musicFiles,
  musicFolder,
  musicNote,
  musicScanning,
  pickMusicFolder,
  playingMusic,
  previewMusicFile,
  rescanMusicFolder,
  stopMusicPreview,
  type MusicFile,
} from "../media/musicFolder";
import {
  assetMissing,
  assetUsable,
  assets,
  brokenAssets,
  DRAG_ASSET_MIME,
  importBytes,
  importFromFolder,
  importFromPicker,
  importing,
  importNote,
  relinkAsset,
  removeAsset,
  removeAssets,
  renameAsset,
  retryAssetProxy,
} from "../media/library";
import { startRecording, type Recorder } from "../media/recorder";
import { separateNote, separating, separateStems, stemBlockedReason } from "../media/stems";
import { startCapture, type CaptureKind, type Capturer } from "../media/capture";
import { lastUsedAt } from "../media/recent";
import {
  allTags,
  colorDot,
  createGroup,
  deleteGroup,
  groupById,
  groupRows,
  groupSubtreeIds,
  metaOf,
  moveGroup,
  renameGroup,
  setAssetPinned,
  setAssetsGroup,
  usedColors,
  type AssetColor,
  type AssetGroup,
} from "../media/organize";
import { addAssetClip, ui } from "../project";
import { fileSize } from "../session";
import type { MediaAsset } from "../types";
import MediaOrganizeDialog from "./MediaOrganizeDialog.vue";
import MissingAssetsDialog from "./MissingAssetsDialog.vue";

const { success: alertSuccess, error: alertError, warning: alertWarning } = useAlert();
const { open: openConfirm } = useConfirm();

/** 选中的那个素材，没选就展示唯一的那个 */
const detail = computed(() => assets.find((a) => a.id === ui.selectedAssetId) ?? (assets.length === 1 ? assets[0] : null));

/**
 * 面板内两枚 tab：素材库（导入 / 筛选 / 列表 / 详情）与录制（采集入口）。
 * 以前五个入口常驻在列表上方，窄栏里两行按钮把素材区挤掉一半；录制时切回素材库也能看到状态条（它挂在 tab 外面）。
 */
const panelTab = ref<"library" | "record" | "audio">("library");

/* ------------------------------------------------------------ 搜索与筛选 */

const search = ref("");
const kindFilter = ref<"" | "video" | "audio" | "image">("");
const KINDS = [
  { id: "" as const, name: "全部" },
  { id: "video" as const, name: "视频" },
  { id: "audio" as const, name: "音频" },
  { id: "image" as const, name: "图片" },
];

/* ------------------------------------------------------------ 排序 / 收藏 / 多选 */

const SORTS = [
  { id: "order" as const, name: "导入顺序" },
  { id: "recent" as const, name: "最近导入" },
  { id: "used" as const, name: "最近使用" },
  { id: "name" as const, name: "名称" },
  { id: "duration" as const, name: "时长" },
];
const sortBy = ref<(typeof SORTS)[number]["id"]>("order");
const favOnly = ref(false);

/** 收藏按素材 id 存在本机：桌面版 id 就是文件路径，换会话还在；浏览器里是名字+大小，也够用 */
const FAV_KEY = "xinguo-video-favs";
function loadFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
const favorites = ref<Set<string>>(loadFavorites());

function toggleFav(a: MediaAsset, e?: Event) {
  e?.stopPropagation();
  const next = new Set(favorites.value);
  if (next.has(a.id)) next.delete(a.id);
  else next.add(a.id);
  favorites.value = next;
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify([...next]));
  } catch {
    // 隐私模式写不进去就只在这次会话里记住
  }
}

const selectMode = ref(false);
const picked = ref<string[]>([]);
const pickedSet = computed(() => new Set(picked.value));
const pickedAssets = computed(() => assets.filter((a) => pickedSet.value.has(a.id)));

/** 排序 / 收藏 / 多选都收进「更多」弹窗，进多选模式后自动把弹窗收掉，好去列表里勾 */
const moreOpen = ref(false);

function togglePick(a: MediaAsset) {
  picked.value = pickedSet.value.has(a.id) ? picked.value.filter((id) => id !== a.id) : [...picked.value, a.id];
}

function onItemClick(a: MediaAsset) {
  if (selectMode.value) togglePick(a);
  else onSelect(a);
}

function toggleSelectMode() {
  selectMode.value = !selectMode.value;
  if (!selectMode.value) picked.value = [];
}

function onToggleSelectMode() {
  toggleSelectMode();
  moreOpen.value = false;
}

/** ""=全部素材；UNGROUPED=未分组；其余是分组 id */
const UNGROUPED = "__none__";
const groupFilter = ref("");
const tagFilter = ref<string[]>([]);
const colorFilter = ref<AssetColor | "">("");

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  // 选中分组时连带显示子分组里的素材；「未分组」只算真没归组的
  const inGroups =
    groupFilter.value && groupFilter.value !== UNGROUPED ? new Set(groupSubtreeIds(groupFilter.value)) : null;
  let list = assets.filter((a) => {
    if (kindFilter.value && a.kind !== kindFilter.value) return false;
    if (favOnly.value && !favorites.value.has(a.id)) return false;
    if (q && !a.name.toLowerCase().includes(q)) return false;
    const meta = metaOf(a.id);
    if (groupFilter.value === UNGROUPED && meta.groupId) return false;
    if (inGroups && !inGroups.has(meta.groupId)) return false;
    if (tagFilter.value.length && !tagFilter.value.every((t) => meta.tags.includes(t))) return false;
    if (colorFilter.value && meta.color !== colorFilter.value) return false;
    return true;
  });
  list = [...list];
  if (sortBy.value === "recent") list.reverse();
  else if (sortBy.value === "used") list.sort((a, b) => lastUsedAt(b.id) - lastUsedAt(a.id) || assets.indexOf(b) - assets.indexOf(a));
  else if (sortBy.value === "name") list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
  else if (sortBy.value === "duration") list.sort((a, b) => (b.duration || 0) - (a.duration || 0));
  // 置顶的永远排最前，组内顺序还是上面选的排序
  if (list.some((a) => metaOf(a.id).pinned)) {
    const pinned = list.filter((a) => metaOf(a.id).pinned);
    list = [...pinned, ...list.filter((a) => !metaOf(a.id).pinned)];
  }
  return list;
});

/* ------------------------------------------------------------ 分组 / 标签 / 颜色 / 置顶 */

const collapsedGroups = ref<Set<string>>(new Set());

const groupTree = computed(() => groupRows(collapsedGroups.value));
const groupCounts = computed(() => {
  const counts: Record<string, number> = {};
  // 计数含子分组，点父分组能看到的数量跟这里对得上
  for (const a of assets) {
    const gid = metaOf(a.id).groupId;
    if (!gid) continue;
    for (const id of groupSubtreeIds(gid)) counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
});
const ungroupedCount = computed(() => assets.filter((a) => !metaOf(a.id).groupId).length);
const hasOrgFilter = computed(() => !!groupFilter.value || tagFilter.value.length > 0 || !!colorFilter.value);

function toggleGroupCollapse(id: string) {
  const next = new Set(collapsedGroups.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  collapsedGroups.value = next;
}

function toggleTagFilter(tag: string) {
  tagFilter.value = tagFilter.value.includes(tag) ? tagFilter.value.filter((t) => t !== tag) : [...tagFilter.value, tag];
}

function toggleColorFilter(color: AssetColor) {
  colorFilter.value = colorFilter.value === color ? "" : color;
}

function clearOrgFilters() {
  groupFilter.value = "";
  tagFilter.value = [];
  colorFilter.value = "";
}

/* 新建 / 重命名 / 移动 / 删除分组 */

const groupDialogOpen = ref(false);
const editingGroup = ref<AssetGroup | null>(null);
const groupName = ref("");
const groupParent = ref("");
/** 换上级时的可选项：不能选自己和自己的子分组 */
const groupParentOptions = computed(() => {
  const banned = new Set(editingGroup.value ? groupSubtreeIds(editingGroup.value.id) : []);
  return groupTree.value.filter((row) => !banned.has(row.group.id));
});

function openNewGroup(parentId = "") {
  editingGroup.value = null;
  groupName.value = "";
  groupParent.value = parentId;
  groupDialogOpen.value = true;
}

function openEditGroup(g: AssetGroup) {
  editingGroup.value = g;
  groupName.value = g.name;
  groupParent.value = g.parentId;
  groupDialogOpen.value = true;
}

function commitGroup() {
  const name = groupName.value.trim();
  if (!name) {
    alertWarning("先给分组起个名字");
    return;
  }
  if (editingGroup.value) {
    const g = editingGroup.value;
    if (!moveGroup(g.id, groupParent.value)) {
      alertWarning("不能把分组挪到自己或自己的子分组下面，嵌套也别超过 6 层");
      return;
    }
    renameGroup(g.id, name);
    groupDialogOpen.value = false;
    return;
  }
  const created = createGroup(name, groupParent.value);
  if (!created) {
    alertWarning("建不了分组：嵌套超过 6 层了");
    return;
  }
  groupFilter.value = created.id;
  groupDialogOpen.value = false;
}

async function onDeleteGroup(g: AssetGroup) {
  const ok = await openConfirm({
    title: "删除分组",
    message: `删除「${g.name}」以及它下面的子分组？素材不会删，会挪到上一层分组（顶层分组就回到未分组）。`,
    confirmText: "删除",
  });
  if (!ok) return;
  const moved = deleteGroup(g.id);
  if (groupFilter.value && !groupById(groupFilter.value)) groupFilter.value = "";
  alertSuccess(moved ? `分组已删除，${moved} 个素材挪到了上一层` : "分组已删除");
}

/* 拖动归类：把列表里的素材拖到分组行上 */

const dragOverGroup = ref("");

function onGroupDragOver(e: DragEvent, id: string) {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes(DRAG_ASSET_MIME)) return;
  e.preventDefault();
  // 拖起素材时 effectAllowed 是 copy（时间线那边也按 copy 收）；这里只换归类，光标保持一致
  e.dataTransfer.dropEffect = "copy";
  dragOverGroup.value = id;
}

function onGroupDragLeave(id: string) {
  if (dragOverGroup.value === id) dragOverGroup.value = "";
}

function onGroupDrop(e: DragEvent, id: string) {
  e.preventDefault();
  dragOverGroup.value = "";
  const assetId = e.dataTransfer?.getData(DRAG_ASSET_MIME) || "";
  if (!assetId) return;
  // 拖着多选里的一员时，整批一起放进去
  const ids = pickedSet.value.has(assetId) ? [...picked.value] : [assetId];
  setAssetsGroup(ids, id);
  alertSuccess(`已把 ${ids.length} 个素材放进「${groupById(id)?.name ?? "分组"}」`);
}

/* 标签 / 颜色 / 置顶 / 分组的整理弹窗 */

const organizeOpen = ref(false);
const organizeIds = ref<string[]>([]);

function openOrganize(ids: string[]) {
  if (!ids.length) return;
  organizeIds.value = ids;
  organizeOpen.value = true;
}

function onOrganizeFromMenu() {
  const a = ctxMenu.value?.asset;
  ctxMenu.value = null;
  if (a) openOrganize([a.id]);
}

function onOrganizePicked() {
  openOrganize([...picked.value]);
}

function togglePin(a: MediaAsset, e?: Event) {
  e?.stopPropagation();
  setAssetPinned(a.id, !metaOf(a.id).pinned);
}

/* 丢失素材批量重定位 */

const relocateOpen = ref(false);

function onSelectAllVisible() {
  picked.value = filtered.value.map((a) => a.id);
}

function onAddPicked() {
  let added = 0;
  let blocked = 0;
  for (const a of pickedAssets.value) {
    if (blockedReason(a)) {
      blocked++;
      continue;
    }
    addAssetClip(a);
    added++;
  }
  if (added) alertSuccess(`已把 ${added} 个素材依次铺到时间线`);
  if (blocked) alertWarning(`有 ${blocked} 个素材还没读出来，先跳过`);
  if (added) {
    selectMode.value = false;
    picked.value = [];
  }
}

async function onRemovePicked() {
  if (!picked.value.length) return;
  const ok = await openConfirm({
    title: "批量移出素材",
    message: `把选中的 ${picked.value.length} 个素材移出素材库，时间线上用到它们的片段也会一起删掉（不会动电脑上的文件）。确定吗？`,
    confirmText: "移出",
  });
  if (!ok) return;
  const ids = [...picked.value];
  const n = removeAssets(ids);
  picked.value = [];
  selectMode.value = false;
  alertSuccess(n ? `已移出 ${ids.length} 个素材，连带删掉 ${n} 个片段` : `已移出 ${ids.length} 个素材`);
}

/* ------------------------------------------------------------ 录音 */

const recorder = ref<Recorder | null>(null);
const recSeconds = ref(0);
let recTimer = 0;

async function onRecordStart() {
  if (recorder.value) return;
  try {
    recorder.value = await startRecording();
    recSeconds.value = 0;
    recTimer = window.setInterval(() => (recSeconds.value += 1), 1000);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "打不开麦克风");
  }
}

async function onRecordStop() {
  const r = recorder.value;
  if (!r) return;
  window.clearInterval(recTimer);
  recorder.value = null;
  try {
    const out = await r.stop();
    const asset = await importBytes(out.name, out.bytes);
    alertSuccess(`已录下 ${Math.max(1, Math.round(out.seconds))} 秒「${asset.name}」，已铺到时间线`);
    addAssetClip(asset);
    panelTab.value = "library";
  } catch (e) {
    alertError(e instanceof Error ? e.message : "这次录音没保存下来");
  }
}

function onRecordCancel() {
  if (!recorder.value) return;
  window.clearInterval(recTimer);
  recorder.value.cancel();
  recorder.value = null;
}

/* ------------------------------------------------------------ 录屏 / 摄像头 */

const capturer = ref<Capturer | null>(null);
const captureKind = ref<CaptureKind>("screen");
const captureSeconds = ref(0);
let capTimer = 0;

async function onCaptureStart(kind: CaptureKind) {
  if (recorder.value || capturer.value) return;
  try {
    const c = await startCapture(kind, {
      // 用户从系统共享条点「停止共享」时，MediaRecorder 会自己收尾，这里走同一条入库流程
      onEnded: () => {
        if (capturer.value) void onCaptureStop();
      },
    });
    captureKind.value = kind;
    capturer.value = c;
    captureSeconds.value = 0;
    capTimer = window.setInterval(() => (captureSeconds.value += 1), 1000);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "打不开采集设备");
  }
}

async function onCaptureStop() {
  const c = capturer.value;
  if (!c) return;
  window.clearInterval(capTimer);
  capturer.value = null;
  try {
    const out = await c.stop();
    const asset = await importBytes(out.name, out.bytes, "video");
    alertSuccess(`已录下 ${Math.max(1, Math.round(out.seconds))} 秒「${asset.name}」，已铺到时间线`);
    // 录屏/摄像头原始分辨率不一定跟工程一致，进来先按 contain 完整显示，不替用户裁边
    addAssetClip(asset);
    panelTab.value = "library";
  } catch (e) {
    alertError(e instanceof Error ? e.message : "这次录制没保存下来");
  }
}

function onCaptureCancel() {
  if (!capturer.value) return;
  window.clearInterval(capTimer);
  capturer.value.cancel();
  capturer.value = null;
}

onBeforeUnmount(() => {
  window.clearInterval(recTimer);
  recorder.value?.cancel();
  window.clearInterval(capTimer);
  capturer.value?.cancel();
  stopBuiltinPreview();
  stopMusicPreview();
});

/* ------------------------------------------------------------ 内置曲库 */

const builtinCat = ref<"全部" | BuiltinCategory>("全部");
const builtinBusy = ref("");
const builtinList = computed(() =>
  BUILTIN_TRACKS.filter((t) => builtinCat.value === "全部" || t.category === builtinCat.value)
);

async function onPreviewBuiltin(track: BuiltinTrack) {
  try {
    if (playingBuiltin.value === track.id) stopBuiltinPreview();
    else await previewBuiltin(track.id);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "试听失败：这个环境没法放声音");
  }
}

async function onAddBuiltin(track: BuiltinTrack) {
  if (builtinBusy.value) return;
  builtinBusy.value = track.id;
  try {
    const asset = await importBuiltin(track);
    addAssetClip(asset, { at: ui.playhead });
    alertSuccess(`「${track.name}」已进素材库并铺到播放头`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入失败");
  } finally {
    builtinBusy.value = "";
  }
}

/* ------------------------------------------------------------ 本机授权曲库 */

const musicBusy = ref("");

async function onPickMusicFolder() {
  try {
    await pickMusicFolder();
  } catch (e) {
    alertError(e instanceof Error ? e.message : "选不了这个目录");
  }
}

async function onRescanMusic() {
  await rescanMusicFolder();
}

async function onPreviewMusic(f: MusicFile) {
  try {
    await previewMusicFile(f);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "这个文件放不出来");
  }
}

async function onAddMusic(f: MusicFile) {
  if (musicBusy.value) return;
  musicBusy.value = f.path;
  try {
    const asset = await addMusicFile(f);
    addAssetClip(asset, { at: ui.playhead });
    alertSuccess(`「${f.name}」已进素材库并铺到播放头`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入失败");
  } finally {
    musicBusy.value = "";
  }
}

// 切走就停：试听声跟着面板走，人不在这一页还响着会很突兀
watch(panelTab, (tab) => {
  if (tab !== "audio") {
    stopBuiltinPreview();
    stopMusicPreview();
    return;
  }
  // 记住过目录就在第一次打开曲库时扫一遍，别每次切 tab 都读盘
  if (musicFolder.value && !musicFiles.value.length) void rescanMusicFolder();
});

/* ------------------------------------------------------------ 素材操作 */

const kindIcon = (k: string) => (k === "audio" ? "mdi-music-note-outline" : k === "image" ? "mdi-image-outline" : "mdi-filmstrip");
const kindLabel = (k: string) => (k === "audio" ? "音频" : k === "image" ? "图片" : "视频");

function dur(a: MediaAsset): string {
  if (a.kind === "image") return "静态图";
  if (!a.duration) return "读取中";
  const m = Math.floor(a.duration / 60);
  const s = Math.floor(a.duration % 60);
  return m ? `${m}:${String(s).padStart(2, "0")}` : `${s} 秒`;
}

function blockedReason(a: MediaAsset): string {
  if (a.probeState === "loading") return "正在读取这个文件";
  if (a.kind === "image") return a.width ? "" : "图片还没读出来";
  if (a.probeState === "missing") return "素材文件找不到";
  if (a.decodeError) return a.decodeError;
  if (!a.duration) return "还没读到这个文件的时长";
  return "";
}

async function onImport() {
  try {
    const { ok, failed } = await importFromPicker();
    if (ok) alertSuccess(`已导入 ${ok} 个素材`);
    if (failed.length) alertError(`这几个没读出来：${failed.join("；")}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入失败");
  }
}

/** 整文件夹导入：递归扫子文件夹，同一个文件重复导入会被按路径去重 */
async function onImportFolder() {
  try {
    const { ok, failed, note } = await importFromFolder();
    if (note) {
      alertWarning(note);
      return;
    }
    if (ok) alertSuccess(`已从文件夹导入 ${ok} 个素材`);
    if (failed.length) alertError(`这几个没读出来：${failed.join("；")}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入失败");
  }
}

function onAdd(a: MediaAsset) {
  const why = blockedReason(a);
  if (why) {
    alertError(`「${a.name}」暂时加不了：${why}`);
    return;
  }
  addAssetClip(a);
}

function onExtractAudio(a: MediaAsset) {
  if (!a.hasAudio) {
    alertWarning(`「${a.name}」里没有音轨，抽不出声音`);
    return;
  }
  const why = blockedReason(a);
  if (why) {
    alertError(`「${a.name}」暂时用不了：${why}`);
    return;
  }
  addAssetClip(a, { audioOnly: true });
  alertSuccess(`已把「${a.name}」的声音铺到音频轨，画面素材不受影响`);
}

function onSelect(a: MediaAsset) {
  ui.selectedAssetId = a.id;
}

/* ------------------------------------------------------------ 悬停预览 */

/**
 * 列表里划过缩略图时按横向位置预览：视频用导入时抽的那串胶片帧（thumbs），
 * 音频没有画面，就把波形画成一条图，指针位置同时显示时间。
 * 全部走已有的内存数据，不额外解视频，划得再快也不会卡预览。
 */
const hoverId = ref("");
const hoverRatio = ref(0);
const waveCache = new Map<string, string>();

function canScrub(a: MediaAsset): boolean {
  return a.kind === "video" ? !!a.thumbs?.length : a.kind === "audio" && !!a.peaks?.length;
}

function onHoverMove(e: PointerEvent, a: MediaAsset) {
  if (!canScrub(a)) return;
  const item = e.currentTarget as HTMLElement | null;
  const thumb = item?.querySelector(".mp-thumb") as HTMLElement | null;
  if (!thumb) return;
  const r = thumb.getBoundingClientRect();
  hoverId.value = a.id;
  hoverRatio.value = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
}

function onHoverLeave(a: MediaAsset) {
  if (hoverId.value === a.id) hoverId.value = "";
}

/** 当前指针落在哪一帧上 */
function hoverThumb(a: MediaAsset): string {
  if (hoverId.value !== a.id || a.kind !== "video" || !a.thumbs?.length) return "";
  const idx = Math.min(a.thumbs.length - 1, Math.floor(hoverRatio.value * a.thumbs.length));
  return a.thumbs[idx] || "";
}

/** 音频波形条：按峰值画成 SVG data URL，同一份素材只生成一次 */
function hoverWave(a: MediaAsset): string {
  if (hoverId.value !== a.id || a.kind !== "audio" || !a.peaks?.length) return "";
  const cached = waveCache.get(a.id);
  if (cached) return cached;
  const W = 124;
  const H = 76;
  const n = Math.min(a.peaks.length, 64);
  let bars = "";
  for (let i = 0; i < n; i++) {
    const peak = a.peaks[Math.floor((i * a.peaks.length) / n)] ?? 0;
    const h = Math.max(1, Math.min(1, peak) * H);
    const x = (i * W) / n;
    bars += `<rect x="${x.toFixed(1)}" y="${((H - h) / 2).toFixed(1)}" width="${Math.max(1, W / n - 1).toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="#6d8ad6"/>`;
  }
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${bars}</svg>`
  )}`;
  waveCache.set(a.id, url);
  return url;
}

function hoverTime(a: MediaAsset): string {
  if (hoverId.value !== a.id || !a.duration) return "";
  const t = Math.max(0, Math.min(1, hoverRatio.value)) * a.duration;
  const m = Math.floor(t / 60);
  const s = (t % 60).toFixed(1).padStart(4, "0");
  return m ? `${m}:${s}` : `${s}s`;
}

function onDragStart(e: DragEvent, a: MediaAsset) {
  if (blockedReason(a) || !e.dataTransfer) {
    e.preventDefault();
    return;
  }
  e.dataTransfer.setData(DRAG_ASSET_MIME, a.id);
  e.dataTransfer.effectAllowed = "copy";
}

async function onRemove(a: MediaAsset) {
  const ok = await openConfirm({
    title: "移出素材库",
    message: `把「${a.name}」从素材库里拿掉，时间线上用到它的片段也会一起删掉（不会动你电脑上的文件）。确定吗？`,
    confirmText: "移出",
  });
  if (!ok) return;
  const n = removeAsset(a.id);
  alertSuccess(n ? `已移出，连带删掉 ${n} 个片段` : "已移出素材库");
}

async function onRelink(a: MediaAsset) {
  try {
    const ok = await relinkAsset(a.id);
    if (ok) alertSuccess(`「${a.name}」已重新连接`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "重新连接失败");
  }
}

function onRetryProxy(a: MediaAsset) {
  if (retryAssetProxy(a)) alertSuccess(`「${a.name}」重新开始转码预览`);
  else alertError("这个素材没有本机路径，转不了预览");
}

async function onSeparate(a: MediaAsset) {
  if (separating.value) return;
  try {
    const { vocals, instrumental } = await separateStems(a, ui.playhead);
    alertSuccess(
      `已拆成「${vocals.name}」和「${instrumental.name}」，铺在两条新音轨上；原片段还在时间线上的话记得静音或删掉`,
    );
  } catch (e) {
    alertError(e instanceof Error ? e.message : "分离失败");
  }
}

/* ------------------------------------------------------------ 右键属性 */

const ctxMenu = ref<{ asset: MediaAsset; x: number; y: number } | null>(null);
const ctxPinned = computed(() => (ctxMenu.value ? metaOf(ctxMenu.value.asset.id).pinned : false));
const propsAsset = ref<MediaAsset | null>(null);
const renamingAsset = ref<MediaAsset | null>(null);
const renameAssetName = ref("");

function onItemContextMenu(e: MouseEvent, a: MediaAsset) {
  if (selectMode.value) return;
  onSelect(a);
  // 菜单往右下展开，贴边时先收回来，别跑到窗口外面
  ctxMenu.value = {
    asset: a,
    x: Math.max(8, Math.min(e.clientX, window.innerWidth - 140)),
    y: Math.max(8, Math.min(e.clientY, window.innerHeight - 100)),
  };
}

function openProperties() {
  const a = ctxMenu.value?.asset;
  ctxMenu.value = null;
  if (a) propsAsset.value = a;
}

function onPinFromMenu() {
  const a = ctxMenu.value?.asset;
  ctxMenu.value = null;
  if (a) togglePin(a);
}

function openAssetRename() {
  const a = ctxMenu.value?.asset;
  ctxMenu.value = null;
  if (!a) return;
  renameAssetName.value = a.name;
  renamingAsset.value = a;
}

function commitAssetRename() {
  const a = renamingAsset.value;
  if (!a) return;
  if (!renameAsset(a.id, renameAssetName.value)) {
    alertWarning("名字不能为空");
    return;
  }
  renamingAsset.value = null;
}

function onDocPointerDown(e: PointerEvent) {
  if (ctxMenu.value && !(e.target as HTMLElement).closest(".mp-ctx")) ctxMenu.value = null;
}

onMounted(() => document.addEventListener("pointerdown", onDocPointerDown));
onBeforeUnmount(() => document.removeEventListener("pointerdown", onDocPointerDown));
</script>

<template>
  <div class="media-panel">
    <div class="mp-tabs">
      <button type="button" class="mp-tab" :class="{ on: panelTab === 'library' }" @click="panelTab = 'library'">
        素材库
      </button>
      <button type="button" class="mp-tab" :class="{ on: panelTab === 'record' }" @click="panelTab = 'record'">
        录制
        <span v-if="recorder || capturer" class="mp-tab-dot" title="正在录制"></span>
      </button>
      <button type="button" class="mp-tab" :class="{ on: panelTab === 'audio' }" @click="panelTab = 'audio'">
        曲库
        <span v-if="playingBuiltin" class="mp-tab-dot play" title="正在试听"></span>
      </button>
    </div>

    <div v-if="panelTab === 'library'" class="mp-head">
      <v-btn size="small" color="#7B42F5" variant="flat" rounded="lg" :loading="importing" @click="onImport">
        <v-icon icon="mdi-plus" size="16" start></v-icon>
        导入素材
      </v-btn>
      <button
        type="button"
        class="mp-folder"
        title="导入整个文件夹（含子文件夹里的视频/音频/图片）"
        :disabled="importing"
        @click="onImportFolder"
      >
        <v-icon icon="mdi-folder-open-outline" size="16"></v-icon>
      </button>
      <span class="mp-count">{{ filtered.length }}/{{ assets.length }} 个</span>
    </div>

    <div v-if="panelTab === 'record'" class="mp-tools">
      <button
        type="button"
        class="mp-tool"
        title="用麦克风录一段配音"
        :disabled="!!recorder || !!capturer"
        @click="onRecordStart"
      >
        <v-icon icon="mdi-microphone-outline" size="16"></v-icon>
        录音
      </button>
      <button
        v-if="!capturer"
        type="button"
        class="mp-tool"
        title="录屏幕：会弹系统选择器，勾选「共享音频」才能录到系统声音；WebView2 不支持时会明确报错"
        :disabled="!!recorder"
        @click="onCaptureStart('screen')"
      >
        <v-icon icon="mdi-monitor-screenshot" size="16"></v-icon>
        录屏
      </button>
      <button
        v-if="!capturer"
        type="button"
        class="mp-tool"
        title="调用摄像头录一段视频（会同时录麦克风）"
        :disabled="!!recorder"
        @click="onCaptureStart('camera')"
      >
        <v-icon icon="mdi-camera-outline" size="16"></v-icon>
        摄像头
      </button>
    </div>

    <p v-if="panelTab === 'record'" class="mp-acquire-tip">
      录音、朗读、录屏、摄像头录完都会自动加入素材库并铺到时间线。
    </p>

    <div v-if="panelTab === 'audio'" class="mp-kinds mp-audio-cats">
      <button type="button" class="mp-kind" :class="{ on: builtinCat === '全部' }" @click="builtinCat = '全部'">全部</button>
      <button
        v-for="c in BUILTIN_CATEGORIES"
        :key="c"
        type="button"
        class="mp-kind"
        :class="{ on: builtinCat === c }"
        @click="builtinCat = c"
      >
        {{ c }}
      </button>
    </div>

    <div v-if="panelTab === 'audio'" class="mp-list">
      <div v-for="t in builtinList" :key="t.id" class="mp-item mp-audio-item">
        <button
          type="button"
          class="mp-audio-play"
          :class="{ on: playingBuiltin === t.id }"
          :title="playingBuiltin === t.id ? '停止试听' : '试听'"
          @click="onPreviewBuiltin(t)"
        >
          <v-icon :icon="playingBuiltin === t.id ? 'mdi-stop' : 'mdi-play'" size="17"></v-icon>
        </button>
        <div class="mp-info">
          <span class="mp-name">{{ t.name }}</span>
          <span class="mp-meta">{{ t.category }} · {{ t.seconds }} 秒 · {{ t.hint }}</span>
        </div>
        <div class="mp-acts">
          <button
            type="button"
            class="mp-btn"
            :disabled="!!builtinBusy"
            :title="`加入素材库并铺到播放头（${t.seconds} 秒）`"
            @click="onAddBuiltin(t)"
          >
            <v-icon :icon="builtinBusy === t.id ? 'mdi-loading mdi-spin' : 'mdi-plus'" size="15"></v-icon>
          </button>
        </div>
      </div>
    </div>

    <!-- <p v-if="panelTab === 'audio'" class="mp-stems-note">
      这些音乐和音效是应用内用振荡器实时合成的，没有第三方音频文件，版权风险为零；点「＋」后就是普通音频素材，能裁剪、变速、调音量。
    </p> -->

    <div v-if="panelTab === 'audio'" class="mp-music-head">
      <span class="mp-music-title">本机授权曲库</span>
      <button
        type="button"
        class="mp-folder"
        title="选择自己购买或获得授权的音乐 / 音效文件夹"
        @click="onPickMusicFolder"
      >
        <v-icon icon="mdi-folder-search-outline" size="16"></v-icon>
      </button>
      <button
        v-if="musicFolder"
        type="button"
        class="mp-btn"
        title="重新扫描这个目录"
        :disabled="musicScanning"
        @click="onRescanMusic"
      >
        <v-icon icon="mdi-refresh" size="15" :class="{ 'mdi-spin': musicScanning }"></v-icon>
      </button>
    </div>

    <!-- <p v-if="panelTab === 'audio'" class="mp-music-dir">
      {{ musicFolder || "还没选目录：选一个装着已授权音乐 / 音效的文件夹，之后每次打开都会列在这里" }}
    </p> -->
    <p v-if="panelTab === 'audio' && musicNote" class="mp-stems-note">{{ musicNote }}</p>

    <div v-if="panelTab === 'audio' && musicFiles.length" class="mp-list mp-music-list">
      <div v-for="f in musicFiles" :key="f.path" class="mp-item mp-audio-item">
        <button
          type="button"
          class="mp-audio-play"
          :class="{ on: playingMusic === f.path }"
          :title="playingMusic === f.path ? '停止试听' : '试听'"
          @click="onPreviewMusic(f)"
        >
          <v-icon :icon="playingMusic === f.path ? 'mdi-stop' : 'mdi-play'" size="17"></v-icon>
        </button>
        <div class="mp-info">
          <span class="mp-name">{{ f.name }}</span>
          <span class="mp-meta">本机文件 · {{ fileSize(f.size) }}</span>
        </div>
        <div class="mp-acts">
          <button
            type="button"
            class="mp-btn"
            :disabled="!!musicBusy"
            title="加入素材库并铺到播放头"
            @click="onAddMusic(f)"
          >
            <v-icon :icon="musicBusy === f.path ? 'mdi-loading mdi-spin' : 'mdi-plus'" size="15"></v-icon>
          </button>
        </div>
      </div>
    </div>

    <div v-if="recorder" class="mp-record">
      <span class="mp-rec-dot"></span>
      <span class="mp-rec-time">{{ Math.floor(recSeconds / 60) }}:{{ String(recSeconds % 60).padStart(2, "0") }}</span>
      <span class="mp-rec-hint">正在录音，说完点「停止」</span>
      <button type="button" class="mp-rec-btn stop" @click="onRecordStop">停止</button>
      <button type="button" class="mp-rec-btn" @click="onRecordCancel">取消</button>
    </div>

    <div v-if="capturer" class="mp-record mp-capture">
      <span class="mp-rec-dot"></span>
      <span class="mp-rec-time">{{ Math.floor(captureSeconds / 60) }}:{{ String(captureSeconds % 60).padStart(2, "0") }}</span>
      <span class="mp-rec-hint">
        {{ captureKind === "screen" ? "正在录屏" : "摄像头录制中" }}，点停止后加入素材库并铺到时间线
      </span>
      <button type="button" class="mp-rec-btn stop" @click="onCaptureStop">停止</button>
      <button type="button" class="mp-rec-btn" @click="onCaptureCancel">取消</button>
    </div>

    <p v-if="capturer && captureKind === 'screen'" class="mp-note">
      屏幕声音取决于系统弹窗里勾没勾「共享音频」；没勾就是无声录屏，画面照常录。
    </p>

    <div v-if="panelTab === 'library' && assets.length" class="mp-filter">
      <div class="mp-search">
        <v-icon icon="mdi-magnify" size="14"></v-icon>
        <input v-model="search" type="text" placeholder="搜索素材名" />
        <button v-if="search" type="button" class="mp-search-clear" @click="search = ''">
          <v-icon icon="mdi-close-circle" size="13"></v-icon>
        </button>
      </div>
      <div class="mp-kinds">
        <button
          v-for="k in KINDS"
          :key="k.id"
          type="button"
          class="mp-kind"
          :class="{ on: kindFilter === k.id }"
          @click="kindFilter = k.id"
        >
          {{ k.name }}
        </button>
        <button type="button" class="mp-kind mp-more-btn" title="排序、收藏与多选" @click="moreOpen = true">
          <v-icon icon="mdi-dots-horizontal" size="12"></v-icon>
          更多
        </button>
      </div>
    </div>

    <div v-if="panelTab === 'library' && assets.length" class="mp-org">
      <div class="mp-org-head">
        <span class="mp-org-title"><v-icon icon="mdi-folder-multiple-outline" size="13"></v-icon> 分组</span>
        <button type="button" class="mp-org-add" title="新建分组" @click="openNewGroup('')">
          <v-icon icon="mdi-plus" size="12"></v-icon>
        </button>
      </div>
      <div class="mp-group-list">
        <button type="button" class="mp-group-row" :class="{ on: groupFilter === '' }" @click="groupFilter = ''">
          <v-icon icon="mdi-view-grid-outline" size="13"></v-icon>
          <span class="mp-group-name">全部素材</span>
          <b>{{ assets.length }}</b>
        </button>
        <button
          type="button"
          class="mp-group-row"
          :class="{ on: groupFilter === UNGROUPED }"
          @click="groupFilter = UNGROUPED"
        >
          <v-icon icon="mdi-folder-outline" size="13"></v-icon>
          <span class="mp-group-name">未分组</span>
          <b>{{ ungroupedCount }}</b>
        </button>
        <div
          v-for="row in groupTree"
          :key="row.group.id"
          class="mp-group-row has-acts"
          :class="{ on: groupFilter === row.group.id, over: dragOverGroup === row.group.id }"
          role="button"
          tabindex="0"
          @click="groupFilter = row.group.id"
          @keydown.enter="groupFilter = row.group.id"
          @dragover="onGroupDragOver($event, row.group.id)"
          @dragleave="onGroupDragLeave(row.group.id)"
          @drop="onGroupDrop($event, row.group.id)"
        >
          <span class="mp-group-indent" :style="{ width: `${row.depth * 12}px` }"></span>
          <button
            v-if="groupTree.some((r) => r.group.parentId === row.group.id)"
            type="button"
            class="mp-group-caret"
            :title="collapsedGroups.has(row.group.id) ? '展开' : '收起'"
            @click.stop="toggleGroupCollapse(row.group.id)"
          >
            <v-icon :icon="collapsedGroups.has(row.group.id) ? 'mdi-chevron-right' : 'mdi-chevron-down'" size="12"></v-icon>
          </button>
          <span v-else class="mp-group-caret empty"></span>
          <v-icon :icon="collapsedGroups.has(row.group.id) ? 'mdi-folder-outline' : 'mdi-folder-open-outline'" size="13"></v-icon>
          <span class="mp-group-name" :title="row.group.name">{{ row.group.name }}</span>
          <b>{{ groupCounts[row.group.id] ?? 0 }}</b>
          <span class="mp-group-acts">
            <button type="button" title="新建子分组" @click.stop="openNewGroup(row.group.id)">
              <v-icon icon="mdi-folder-plus-outline" size="12"></v-icon>
            </button>
            <button type="button" title="重命名 / 换上级" @click.stop="openEditGroup(row.group)">
              <v-icon icon="mdi-pencil-outline" size="12"></v-icon>
            </button>
            <button type="button" title="删除分组" @click.stop="onDeleteGroup(row.group)">
              <v-icon icon="mdi-trash-can-outline" size="12"></v-icon>
            </button>
          </span>
        </div>
      </div>

      <div v-if="allTags.length || usedColors.length || hasOrgFilter" class="mp-tagbar">
        <button
          v-for="t in allTags"
          :key="t.tag"
          type="button"
          class="mp-tag-chip"
          :class="{ on: tagFilter.includes(t.tag) }"
          :title="`按标签筛选（${t.count}）`"
          @click="toggleTagFilter(t.tag)"
        >
          #{{ t.tag }}<i>{{ t.count }}</i>
        </button>
        <button
          v-for="c in usedColors"
          :key="c.id"
          type="button"
          class="mp-color-dot"
          :class="{ on: colorFilter === c.id }"
          :style="{ background: c.dot }"
          :title="`只看${c.name}色标记（${c.count}）`"
          @click="toggleColorFilter(c.id)"
        ></button>
        <button v-if="hasOrgFilter" type="button" class="mp-tag-clear" title="清除分组 / 标签 / 颜色筛选" @click="clearOrgFilters">
          清除
        </button>
      </div>
    </div>

    <p v-if="panelTab === 'library' && importNote" class="mp-note">{{ importNote }}</p>

    <div v-if="panelTab === 'library' && brokenAssets.length" class="mp-broken">
      <v-icon icon="mdi-link-variant-off" size="14"></v-icon>
      <span>
        有 {{ brokenAssets.length }} 个素材的文件找不到了（挪了位置或换了电脑）。
        <template v-if="brokenAssets.length > 1">一次性扫目录批量找回来，比逐个点「重连」快。</template>
        <template v-else>点「重连」重新指一次即可。</template>
      </span>
      <button type="button" class="mp-broken-btn" @click="relocateOpen = true">
        {{ brokenAssets.length > 1 ? "批量重定位" : "重定位" }}
      </button>
    </div>

    <div v-if="panelTab === 'library'" class="mp-list">
      <div v-if="!assets.length && !importing" class="mp-empty">
        <v-icon icon="mdi-folder-open-outline" size="30"></v-icon>
        <p>还没有素材</p>
        <span>导入一段视频或一张图片开始剪</span>
      </div>
      <div v-else-if="!filtered.length" class="mp-empty">
        <v-icon icon="mdi-filter-off-outline" size="28"></v-icon>
        <p>没有匹配的素材</p>
        <span>换个关键词，或把类型切回「全部」</span>
      </div>

      <div
        v-for="a in filtered"
        :key="a.id"
        class="mp-item"
        :class="{
          broken: assetMissing(a) || (a.probeState !== 'loading' && !assetUsable(a)),
          on: ui.selectedAssetId === a.id && !selectMode,
          picked: pickedSet.has(a.id),
          marked: metaOf(a.id).color !== 'none',
        }"
        :style="metaOf(a.id).color !== 'none' ? { '--mp-mark': colorDot(metaOf(a.id).color) } : undefined"
        :draggable="!selectMode"
        :title="a.path || a.name"
        @click="onItemClick(a)"
        @dblclick="!selectMode && onAdd(a)"
        @contextmenu.prevent="onItemContextMenu($event, a)"
        @pointermove="onHoverMove($event, a)"
        @pointerleave="onHoverLeave(a)"
        @dragstart="onDragStart($event, a)"
      >
        <div class="mp-thumb" :class="{ scrubbing: hoverId === a.id }">
          <img v-if="a.thumb" :src="a.thumb" :alt="a.name" draggable="false" />
          <v-icon v-else :icon="kindIcon(a.kind)" size="22"></v-icon>
          <img v-if="hoverThumb(a)" class="mp-scrub-frame" :src="hoverThumb(a)" alt="" draggable="false" />
          <img v-else-if="hoverWave(a)" class="mp-scrub-frame wave" :src="hoverWave(a)" alt="" draggable="false" />
          <span v-if="hoverId === a.id" class="mp-scrub-line" :style="{ left: `${hoverRatio * 100}%` }"></span>
          <span v-if="hoverId === a.id" class="mp-scrub-time">{{ hoverTime(a) }}</span>
          <span v-if="metaOf(a.id).pinned" class="mp-pin" title="已置顶">
            <v-icon icon="mdi-pin" size="11"></v-icon>
          </span>
          <button
            v-if="selectMode"
            type="button"
            class="mp-check"
            :class="{ on: pickedSet.has(a.id) }"
            :title="pickedSet.has(a.id) ? '取消选择' : '选择'"
            @click.stop="togglePick(a)"
          >
            <v-icon :icon="pickedSet.has(a.id) ? 'mdi-check' : ''" size="13"></v-icon>
          </button>
          <button
            v-else
            type="button"
            class="mp-fav"
            :class="{ on: favorites.has(a.id) }"
            :title="favorites.has(a.id) ? '取消收藏' : '收藏'"
            @click.stop="toggleFav(a, $event)"
          >
            <v-icon :icon="favorites.has(a.id) ? 'mdi-star' : 'mdi-star-outline'" size="13"></v-icon>
          </button>
        </div>
        <div class="mp-info">
          <span class="mp-name">{{ a.name }}</span>
          <span class="mp-meta">
            {{ kindLabel(a.kind) }} · {{ dur(a) }}
            <template v-if="a.width"> · {{ a.width }}×{{ a.height }}</template>
            <template v-if="a.fps"> · {{ a.fps.toFixed(0) }}fps</template>
            <template v-if="a.hdr"> · HDR</template>
            <template v-if="a.size"> · {{ fileSize(a.size) }}</template>
          </span>
          <span v-if="metaOf(a.id).tags.length" class="mp-item-tags">
            <i v-for="t in metaOf(a.id).tags.slice(0, 2)" :key="t">#{{ t }}</i>
            <i v-if="metaOf(a.id).tags.length > 2" class="more">+{{ metaOf(a.id).tags.length - 2 }}</i>
          </span>
          <span v-if="a.hasAudio === false && a.kind === 'video'" class="mp-warn">这个文件里没有音轨</span>
          <span v-if="blockedReason(a) && !a.decodeError" class="mp-warn">{{ blockedReason(a) }}</span>
          <span v-if="a.decodeError" class="mp-warn" :title="a.decodeError">预览解不开：{{ a.decodeError }}</span>
          <span v-if="a.proxyState === 'pending'" class="mp-warn" :title="a.name">
            正在转码预览 {{ Math.round(a.proxyPercent) }}%（编码浏览器解不了，本机 ffmpeg 转一份 H.264 副本）
          </span>
          <span v-else-if="a.proxyState === 'failed'" class="mp-warn" :title="a.proxyError">
            预览转码失败：{{ a.proxyError }}
          </span>
        </div>
        <div v-if="!selectMode" class="mp-acts">
          <button type="button" class="mp-btn" title="加到时间线（也可直接拖）" @click.stop="onAdd(a)">
            <v-icon icon="mdi-plus" size="15"></v-icon>
          </button>
          <button
            v-if="a.kind === 'video' && a.hasAudio"
            type="button"
            class="mp-btn"
            title="只把声音铺到音频轨"
            @click.stop="onExtractAudio(a)"
          >
            <v-icon icon="mdi-music-note-plus" size="15"></v-icon>
          </button>
          <button
            v-if="a.proxyState === 'failed'"
            type="button"
            class="mp-btn"
            title="重新转码预览"
            @click.stop="onRetryProxy(a)"
          >
            <v-icon icon="mdi-refresh" size="15"></v-icon>
          </button>
          <button
            v-if="assetMissing(a)"
            type="button"
            class="mp-btn"
            title="重新指一次文件"
            @click.stop="onRelink(a)"
          >
            <v-icon icon="mdi-link-variant" size="15"></v-icon>
          </button>
          <button type="button" class="mp-btn danger" title="从素材库移出" @click.stop="onRemove(a)">
            <v-icon icon="mdi-close" size="15"></v-icon>
          </button>
        </div>
      </div>
    </div>

    <div v-if="panelTab === 'library' && selectMode && assets.length" class="mp-batch">
      <span class="mp-batch-count">已选 {{ picked.length }} 个</span>
      <button type="button" class="mp-batch-btn" @click="onSelectAllVisible">全选当前列表</button>
      <button type="button" class="mp-batch-btn" :disabled="!picked.length" @click="onOrganizePicked">
        标签 / 分组
      </button>
      <button type="button" class="mp-batch-btn" :disabled="!picked.length" @click="onAddPicked">依次加到时间线</button>
      <button type="button" class="mp-batch-btn danger" :disabled="!picked.length" @click="onRemovePicked">
        移出素材库
      </button>
      <button type="button" class="mp-batch-btn" @click="toggleSelectMode">退出多选</button>
    </div>

    <div v-if="panelTab === 'library' && detail" class="mp-detail">
      <p v-if="detail.hdr" class="mp-stems-note">
        HDR 素材：预览副本会色调映射成 SDR，导出成片也是 SDR；原始文件不会被改动。
      </p>
      <button
        v-if="!stemBlockedReason(detail)"
        type="button"
        class="mp-stems"
        :disabled="!!separating"
        @click="onSeparate(detail)"
      >
        <v-icon icon="mdi-call-split" size="14"></v-icon>
        {{ separating === detail.id ? "正在拆分…" : "分离人声 / 伴奏" }}
      </button>
      <p v-if="separateNote" class="mp-stems-note">{{ separateNote }}</p>
      <p v-else-if="stemBlockedReason(detail)" class="mp-stems-note warn">{{ stemBlockedReason(detail) }}</p>
    </div>

    <teleport to="body">
      <div
        v-if="ctxMenu"
        class="mp-ctx"
        :style="{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }"
        @contextmenu.prevent
      >
        <button type="button" class="mp-ctx-item" @click="onOrganizeFromMenu">
          <v-icon icon="mdi-tag-multiple-outline" size="14"></v-icon>
          标签 / 颜色 / 分组
        </button>
        <button type="button" class="mp-ctx-item" @click="onPinFromMenu">
          <v-icon :icon="ctxPinned ? 'mdi-pin-off-outline' : 'mdi-pin-outline'" size="14"></v-icon>
          {{ ctxPinned ? "取消置顶" : "置顶" }}
        </button>
        <button type="button" class="mp-ctx-item" @click="openAssetRename">
          <v-icon icon="mdi-rename-outline" size="14"></v-icon>
          重命名
        </button>
        <button type="button" class="mp-ctx-item" @click="openProperties">
          <v-icon icon="mdi-information-outline" size="14"></v-icon>
          属性
        </button>
      </div>
    </teleport>

    <v-dialog v-model="moreOpen" max-width="420">
      <v-card class="mp-props mp-more" rounded="lg">
        <v-card-title class="mp-props-title">
          <v-icon icon="mdi-tune-variant" size="16"></v-icon>
          更多
          <button type="button" class="mp-props-close" @click="moreOpen = false">
            <v-icon icon="mdi-close" size="16"></v-icon>
          </button>
        </v-card-title>
        <v-card-text class="mp-props-body mp-more-body">
          <div class="mp-more-sec">
            <span class="mp-more-label">导入顺序</span>
            <div class="mp-kinds">
              <button
                v-for="s in SORTS"
                :key="s.id"
                type="button"
                class="mp-kind"
                :class="{ on: sortBy === s.id }"
                @click="sortBy = s.id"
              >
                {{ s.name }}
              </button>
            </div>
          </div>

          <div class="mp-more-sec">
            <span class="mp-more-label">筛选</span>
            <div class="mp-kinds">
              <button type="button" class="mp-kind" :class="{ on: favOnly }" title="只看收藏" @click="favOnly = !favOnly">
                <v-icon :icon="favOnly ? 'mdi-star' : 'mdi-star-outline'" size="12"></v-icon> 收藏
              </button>
              <button
                type="button"
                class="mp-kind"
                :class="{ on: selectMode }"
                title="多选批量操作"
                @click="onToggleSelectMode"
              >
                <v-icon icon="mdi-checkbox-multiple-marked-outline" size="12"></v-icon>
                {{ selectMode ? "退出多选" : "多选" }}
              </button>
            </div>
          </div>

        </v-card-text>
      </v-card>
    </v-dialog>

    <v-dialog :model-value="!!renamingAsset" max-width="420" @update:model-value="renamingAsset = null">
      <v-card v-if="renamingAsset" class="mp-props" rounded="lg">
        <v-card-title class="mp-props-title">
          <v-icon icon="mdi-rename-outline" size="16"></v-icon>
          重命名素材
          <button type="button" class="mp-props-close" @click="renamingAsset = null">
            <v-icon icon="mdi-close" size="16"></v-icon>
          </button>
        </v-card-title>
        <v-card-text class="mp-props-body">
          <input
            v-model="renameAssetName"
            class="mp-rename-input"
            maxlength="120"
            @keydown.enter="commitAssetRename"
            @keydown.esc="renamingAsset = null"
          />
          <p class="mp-rename-hint">只改素材库里显示的名字，不会重命名磁盘上的文件。</p>
          <div class="mp-rename-actions">
            <button type="button" class="mp-col" @click="renamingAsset = null">取消</button>
            <button type="button" class="mp-col on" @click="commitAssetRename">保存</button>
          </div>
        </v-card-text>
      </v-card>
    </v-dialog>

    <v-dialog :model-value="!!propsAsset" max-width="460" @update:model-value="propsAsset = null">
      <v-card v-if="propsAsset" class="mp-props" rounded="lg">
        <v-card-title class="mp-props-title">
          <v-icon icon="mdi-file-outline" size="16"></v-icon>
          {{ propsAsset.name }}
          <button type="button" class="mp-props-close" @click="propsAsset = null">
            <v-icon icon="mdi-close" size="16"></v-icon>
          </button>
        </v-card-title>
        <v-card-text class="mp-props-body">
          <div class="mpd-row"><span>编码</span><b>{{ propsAsset.vcodec || "—" }} / {{ propsAsset.acodec || "—" }}</b></div>
          <div class="mpd-row"><span>路径</span><b class="path" :title="propsAsset.path">{{ propsAsset.path || "（浏览器调试，没有本机路径）" }}</b></div>
        </v-card-text>
      </v-card>
    </v-dialog>

    <v-dialog v-model="groupDialogOpen" max-width="420">
      <v-card class="mp-props" rounded="lg">
        <v-card-title class="mp-props-title">
          <v-icon :icon="editingGroup ? 'mdi-folder-edit-outline' : 'mdi-folder-plus-outline'" size="16"></v-icon>
          {{ editingGroup ? "编辑分组" : "新建分组" }}
          <button type="button" class="mp-props-close" @click="groupDialogOpen = false">
            <v-icon icon="mdi-close" size="16"></v-icon>
          </button>
        </v-card-title>
        <v-card-text class="mp-props-body">
          <input
            v-model="groupName"
            class="mp-rename-input"
            maxlength="40"
            placeholder="分组名称"
            @keydown.enter="commitGroup"
            @keydown.esc="groupDialogOpen = false"
          />
          <div class="mp-more-sec">
            <span class="mp-more-label">上级分组</span>
            <select v-model="groupParent" class="mp-select">
              <option value="">顶层</option>
              <option v-for="row in groupParentOptions" :key="row.group.id" :value="row.group.id">
                {{ "　".repeat(row.depth) }}{{ row.group.name }}
              </option>
            </select>
          </div>
          <p class="mp-rename-hint">
            分组可以多层嵌套。把素材拖到分组行上就能归类，也可以多选后点「标签 / 分组」批量移动；时间线引用不受影响。
          </p>
          <div class="mp-rename-actions">
            <button type="button" class="mp-col" @click="groupDialogOpen = false">取消</button>
            <button type="button" class="mp-col on" @click="commitGroup">保存</button>
          </div>
        </v-card-text>
      </v-card>
    </v-dialog>

    <MediaOrganizeDialog v-model:open="organizeOpen" :ids="organizeIds" />
    <MissingAssetsDialog v-model:open="relocateOpen" />
  </div>
</template>

<style scoped>
.media-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  padding: 10px;
  gap: 8px;
}
.mp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.mp-count {
  font-size: 11px;
  color: #9999aa;
}
.mp-folder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-folder:hover:not(:disabled) {
  border-color: #7b42f5;
  background: #2f2f40;
  color: #fff;
}
.mp-folder:disabled {
  opacity: 0.4;
  cursor: default;
}
.mp-tabs {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
  padding: 2px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
}
.mp-tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #9999aa;
  font-size: 12px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.mp-tab:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.mp-tab.on {
  background: rgba(123, 66, 245, 0.2);
  color: #f1ecff;
}
.mp-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ff4d6d;
  animation: mp-blink 1s ease-in-out infinite;
}
.mp-tab-dot.play {
  background: #6f8fe8;
  animation: mp-blink 1.6s ease-in-out infinite;
}
.mp-acquire-tip {
  font-size: 11px;
  line-height: 1.6;
  color: #9999aa;
}
.mp-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 5px;
}
.mp-tool {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 4px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-tool:hover {
  background: #2f2f40;
  border-color: #4a4a5e;
  color: #fff;
}
.mp-tool:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mp-record {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 9px;
  border: 1px solid rgba(229, 78, 94, 0.45);
  border-radius: 8px;
  background: rgba(229, 78, 94, 0.12);
  font-size: 11px;
  color: #ffb3ba;
}
.mp-capture {
  border-color: rgba(123, 66, 245, 0.5);
  background: rgba(123, 66, 245, 0.14);
  color: #ede7ff;
}
.mp-capture .mp-rec-dot {
  background: #7b42f5;
}
.mp-capture .mp-rec-hint {
  color: #d9ccff;
}
.mp-capture .mp-rec-btn {
  border-color: rgba(123, 66, 245, 0.5);
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mp-capture .mp-rec-btn.stop {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
}
.mp-rec-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #e54e5e;
  animation: mp-blink 1s ease-in-out infinite;
}
@keyframes mp-blink {
  50% {
    opacity: 0.25;
  }
}
.mp-rec-time {
  font-variant-numeric: tabular-nums;
  color: #fff;
}
.mp-rec-hint {
  flex: 1;
  min-width: 0;
  color: #ffc9d6;
}
.mp-rec-btn {
  padding: 3px 9px;
  border: 1px solid rgba(229, 78, 94, 0.45);
  border-radius: 6px;
  background: rgba(229, 78, 94, 0.14);
  color: #ffb3ba;
  font-size: 11px;
  cursor: pointer;
}
.mp-rec-btn.stop {
  background: #e54e5e;
  border-color: #e54e5e;
  color: #fff;
}
.mp-filter {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.mp-search {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #777788;
  transition: border-color 0.2s ease, background 0.2s ease;
}
.mp-search:hover {
  border-color: #4a4a5e;
}
.mp-search:focus-within {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.mp-search input {
  flex: 1;
  min-width: 0;
  padding: 5px 0;
  border: none;
  background: transparent;
  color: #e8e8f0;
  font-size: 12px;
  outline: none;
}
.mp-search-clear {
  display: inline-flex;
  border: none;
  background: transparent;
  color: #777788;
  cursor: pointer;
}
.mp-search-clear:hover {
  color: #e8e8f0;
}
.mp-kinds {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.mp-more-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}
.mp-kind {
  padding: 2px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: transparent;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-kind:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.mp-kind.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mp-col {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: transparent;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-col:hover {
  color: #e8e8f0;
  border-color: #7b42f5;
}
.mp-col.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mp-more {
  width: min(420px, 92vw);
}
.mp-more-body {
  gap: 14px !important;
}
.mp-more-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mp-more-label {
  font-size: 11px;
  color: #8b8ba2;
}
.mp-fav {
  position: absolute;
  top: 2px;
  right: 2px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: rgba(10, 10, 14, 0.55);
  color: #7f7f95;
  cursor: pointer;
  opacity: 0;
}
.mp-item:hover .mp-fav,
.mp-fav.on {
  opacity: 1;
}
.mp-fav.on {
  color: #ffd166;
}
.mp-check {
  position: absolute;
  top: 3px;
  left: 3px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid #6b6b80;
  border-radius: 4px;
  background: rgba(10, 10, 14, 0.7);
  color: #fff;
  cursor: pointer;
}
.mp-check.on {
  border-color: #7b42f5;
  background: #7b42f5;
}
.mp-item.picked {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.14);
}
.mp-batch {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  padding: 5px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #232330;
}
.mp-batch-count {
  margin-right: auto;
  font-size: 11px;
  color: #9999aa;
}
.mp-batch-btn {
  padding: 3px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-batch-btn:hover:not(:disabled) {
  border-color: #7b42f5;
  color: #fff;
}
.mp-batch-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.mp-batch-btn.danger {
  border-color: rgba(229, 78, 94, 0.45);
  color: #ff8a96;
}
.mp-batch-btn.danger:hover:not(:disabled) {
  background: rgba(229, 78, 94, 0.16);
  border-color: #e54e5e;
  color: #ffb3ba;
}
.mp-audio-cats {
  flex-wrap: wrap;
}
.mp-audio-item {
  cursor: default;
}
.mp-audio-play {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border: 1px solid #333344;
  border-radius: 50%;
  background: #2b2b38;
  color: #cfcede;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-audio-play:hover {
  background: #2f2f40;
  border-color: #7b42f5;
  color: #fff;
}
.mp-audio-play.on {
  border-color: #7b42f5;
  background: #7b42f5;
  color: #fff;
}
.mp-note {
  font-size: 11px;
  color: #ffd166;
}
.mp-broken {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border: 1px solid rgba(229, 78, 94, 0.28);
  border-radius: 6px;
  background: rgba(229, 78, 94, 0.1);
  color: #ffb3ba;
  font-size: 11px;
  line-height: 1.6;
}
.mp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 30px 10px;
  color: #777788;
  text-align: center;
}
.mp-empty p {
  font-size: 13px;
  color: #9999aa;
}
.mp-empty span {
  font-size: 11px;
}
.mp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #2b2b38;
  cursor: grab;
  transition: background 0.2s ease, border-color 0.2s ease;
}
.mp-item:active {
  cursor: grabbing;
}
.mp-item:hover {
  border-color: #4a4a5e;
  background: #2f2f40;
}
.mp-item.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.14);
}
.mp-item.broken {
  border-color: rgba(229, 78, 94, 0.5);
}
.mp-thumb {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 62px;
  height: 38px;
  border-radius: 6px;
  overflow: hidden;
  background: #191922;
  color: #777788;
  pointer-events: none;
}
.mp-thumb.scrubbing {
  box-shadow: inset 0 0 0 1px #7b42f5;
}
.mp-scrub-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.mp-scrub-frame.wave {
  object-fit: fill;
  padding: 3px 0;
  background: #101016;
  box-sizing: border-box;
}
.mp-scrub-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  margin-left: -1px;
  background: #7b42f5;
  box-shadow: 0 0 4px rgba(0, 0, 0, 0.65);
}
.mp-scrub-time {
  position: absolute;
  right: 2px;
  bottom: 1px;
  padding: 0 3px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.66);
  color: #fff;
  font-size: 9px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}
.mp-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.mp-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mp-name {
  font-size: 12px;
  color: #e8e8f0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mp-meta {
  font-size: 10px;
  color: #9999aa;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mp-warn {
  font-size: 10px;
  color: #ff8a96;
}
.mp-acts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s ease;
}
.mp-item:hover .mp-acts,
.mp-item:focus-within .mp-acts {
  opacity: 1;
  pointer-events: auto;
}
.mp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #232330;
  color: #cfcede;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-btn:hover {
  background: #2f2f40;
  border-color: #7b42f5;
  color: #fff;
}
.mp-btn.danger {
  color: #ff8a96;
}
.mp-btn.danger:hover {
  background: rgba(229, 78, 94, 0.16);
  border-color: #e54e5e;
  color: #ffb3ba;
}
.mp-detail {
  border-top: 1px solid #26262f;
  padding-top: 7px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.mpd-row {
  display: flex;
  gap: 6px;
  font-size: 10px;
  color: #8b8ba2;
}
.mpd-row b {
  font-weight: 500;
  color: #c3c3d6;
  min-width: 0;
}
.mpd-row b.path {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 右键菜单：素材列表只留「属性」，编码与路径都收进这里 */
.mp-ctx {
  position: fixed;
  z-index: 2500;
  min-width: 132px;
  padding: 4px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
}
.mp-ctx-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #e8e8f0;
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.mp-ctx-item:hover {
  background: #2f2f40;
  color: #fff;
}
.mp-props {
  background: #232330 !important;
  color: #e8e8f0;
}
.mp-props-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
}
.mp-props-close {
  margin-left: auto;
  display: inline-flex;
  padding: 3px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #9c9cb2;
  cursor: pointer;
}
.mp-props-close:hover {
  background: #2f2f40;
  color: #fff;
}
.mp-props-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 2px !important;
}
.mp-props .mpd-row b.path {
  white-space: normal;
  word-break: break-all;
}
.mp-rename-input {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 13px;
  outline: none;
  transition: border-color 0.2s ease, background 0.2s ease;
}
.mp-rename-input:hover {
  border-color: #4a4a5e;
}
.mp-rename-input:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.mp-rename-hint {
  margin: 0;
  font-size: 11px;
  color: #9999aa;
}
.mp-rename-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 4px;
}
.mp-stems {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 3px;
  padding: 5px 8px;
  border: 1px solid #7b42f5;
  border-radius: 6px;
  background: rgba(123, 66, 245, 0.16);
  color: #ede7ff;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-stems:hover:not(:disabled) {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
}
.mp-stems:disabled {
  opacity: 0.55;
  cursor: default;
}
.mp-stems-note {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: #9999aa;
}
/* 浏览器调试环境这类「能力不可用」的提示：柔和警示，不抢素材列表的视觉重心 */
.mp-stems-note.warn {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid rgba(255, 209, 102, 0.28);
  border-radius: 6px;
  background: rgba(255, 209, 102, 0.08);
  color: #d9c58f;
}
.mp-stems-note.warn::before {
  content: "⚠️";
  flex: 0 0 auto;
  font-size: 11px;
  line-height: 1.5;
}
.mp-music-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px solid #333344;
}
.mp-music-title {
  flex: 1;
  font-size: 11px;
  font-weight: 600;
  color: #e8e8f0;
}
.mp-music-dir {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: #9999aa;
  word-break: break-all;
}
.mp-music-list {
  flex: 0 0 auto;
  max-height: 240px;
}

/* 分组树：窄面板里限高滚动，不挤占素材列表 */

.mp-org {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 7px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #232330;
}
.mp-org-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mp-org-title {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: #8b8ba2;
}
.mp-org-add {
  margin-left: auto;
  display: inline-flex;
  padding: 2px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #9c9cb2;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.mp-org-add:hover {
  background: #2f2f40;
  color: #fff;
}
.mp-group-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 132px;
  overflow-y: auto;
}
.mp-group-row {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  min-height: 22px;
  padding: 2px 5px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #cfcede;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-group-row:hover {
  background: #2f2f40;
}
.mp-group-row.on {
  border-color: rgba(123, 66, 245, 0.5);
  background: rgba(123, 66, 245, 0.16);
  color: #f1ecff;
}
.mp-group-row.over {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.28);
}
.mp-group-row b {
  margin-left: auto;
  font-size: 10px;
  font-weight: 500;
  color: #8b8ba2;
}
.mp-group-row.on b {
  color: #cbbcff;
}
.mp-group-indent {
  flex: 0 0 auto;
}
.mp-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-group-caret {
  display: inline-flex;
  padding: 0;
  border: 0;
  background: transparent;
  color: #8b8ba2;
  cursor: pointer;
}
.mp-group-caret.empty {
  width: 12px;
}
.mp-group-caret:hover {
  color: #fff;
}
.mp-group-acts {
  display: none;
  align-items: center;
  gap: 1px;
}
.mp-group-row.has-acts:hover .mp-group-acts,
.mp-group-row.has-acts:focus-within .mp-group-acts {
  display: inline-flex;
}
.mp-group-acts button {
  display: inline-flex;
  padding: 1px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #9999aa;
  cursor: pointer;
}
.mp-group-acts button:hover {
  background: #3a3a4e;
  color: #fff;
}
.mp-tagbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.mp-tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: 100%;
  padding: 1px 7px;
  border: 1px solid #333344;
  border-radius: 999px;
  background: transparent;
  color: #9999aa;
  font-size: 10px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mp-tag-chip:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.mp-tag-chip.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mp-tag-chip i {
  font-size: 9px;
  font-style: normal;
  color: #777788;
}
.mp-tag-chip.on i {
  color: #cbbcff;
}
.mp-color-dot {
  width: 13px;
  height: 13px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  opacity: 0.72;
  cursor: pointer;
  transition: transform 0.15s ease, opacity 0.2s ease, box-shadow 0.2s ease;
}
.mp-color-dot:hover {
  opacity: 1;
  transform: scale(1.12);
}
.mp-color-dot.on {
  opacity: 1;
  box-shadow: 0 0 0 2px #232330, 0 0 0 3px #e8e8f0;
}
.mp-tag-clear {
  padding: 1px 7px;
  border: 1px solid #333344;
  border-radius: 999px;
  background: #2b2b38;
  color: #9999aa;
  font-size: 10px;
  cursor: pointer;
}
.mp-tag-clear:hover {
  border-color: #7b42f5;
  color: #fff;
}
.mp-item.marked {
  box-shadow: inset 3px 0 0 var(--mp-mark);
}
.mp-pin {
  position: absolute;
  top: 3px;
  left: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 5px;
  background: rgba(25, 25, 34, 0.72);
  color: #c9b6ff;
}
.mp-item-tags {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  overflow: hidden;
}
.mp-item-tags i {
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(123, 66, 245, 0.14);
  color: #bfa9ff;
  font-size: 9px;
  font-style: normal;
  line-height: 14px;
  white-space: nowrap;
}
.mp-item-tags i.more {
  padding: 0;
  background: transparent;
  color: #777788;
}
.mp-broken-btn {
  align-self: center;
  flex: 0 0 auto;
  margin-left: auto;
  padding: 1px 7px;
  border: 1px solid rgba(229, 78, 94, 0.45);
  border-radius: 5px;
  background: rgba(229, 78, 94, 0.14);
  color: #ffc2c8;
  font-size: 10px;
  cursor: pointer;
  transition: background 0.2s ease, color 0.2s ease;
}
.mp-broken-btn:hover {
  background: rgba(229, 78, 94, 0.26);
  color: #fff;
}
.mp-select {
  width: 100%;
  padding: 5px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 12px;
  outline: none;
}
.mp-select:focus {
  border-color: #7b42f5;
}

@media (max-width: 900px) {
  .mp-empty {
    padding: 18px 6px;
  }
}
</style>
