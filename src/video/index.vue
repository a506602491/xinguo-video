<script setup lang="ts">
/**
 * 视频剪辑这一屏（应用首页，打开即进）。
 *
 * 布局照着剪映那类工具走：最左边一条竖图标栏切功能，紧挨着功能面板，中间预览，
 * 右边属性，下面时间线。顶上一条工具栏放工程名、播放控制、存盘与导出。
 *
 * 全部素材都在本机，不上传：预览靠 asset 协议直接流式读本机文件，
 * 导出靠本机 ffmpeg 混音封装（见 export/exporter.ts 顶上那段说明）。
 *
 * 离开这一屏要把引擎 dispose 掉：它往 document.body 上挂了最多十个 <video>，
 * 不释放就会一直占着解码器，回来再进一次就又占十个。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { useAlert } from "../useAlert";
import { useConfirm } from "../useConfirm";
import { setLeaveGuard } from "../store";
import { matchShortcut, shortcutGuard } from "./shortcuts";
import ExportDialog from "./components/ExportDialog.vue";
import EffectPanel from "./components/EffectPanel.vue";
import HighlightDialog from "./components/HighlightDialog.vue";
import HistoryDialog from "./components/HistoryDialog.vue";
import InspectorPanel from "./components/InspectorPanel.vue";
import MediaPanel from "./components/MediaPanel.vue";
import MixerPanel from "./components/MixerPanel.vue";
import MulticamPanel from "./components/MulticamPanel.vue";
import PreviewStage from "./components/PreviewStage.vue";
import PrompterOverlay from "./components/PrompterOverlay.vue";
import ShortcutsDialog from "./components/ShortcutsDialog.vue";
import SubtitlePanel from "./components/SubtitlePanel.vue";
import TemplateDialog from "./components/TemplateDialog.vue";
import TextPanel from "./components/TextPanel.vue";
import TimelinePanel from "./components/TimelinePanel.vue";
import TransitionPanel from "./components/TransitionPanel.vue";
import WatermarkPanel from "./components/WatermarkPanel.vue";
import { assetById, assets, importPaths, releaseAll, restoreMediaLibrary, snapshotMediaLibrary } from "./media/library";
import { takeVideoImport } from "./media/pendingImport";
import { restoreCustomFonts } from "./media/fonts";
import { sweepTempCache } from "./media/cacheCleanup";
import {
  addAssetClip,
  addMarker,
  addTextBatch,
  canRedo,
  canUndo,
  captureOnce,
  clearSelection,
  commitCapture,
  copyAttrs,
  copySelected,
  dropCapture,
  duration as projectDuration,
  duplicateSelected,
  groupSelection,
  historyState,
  loadProject,
  nudge,
  pasteAttrs,
  pasteClip,
  project,
  redo,
  removeSelected,
  restoreHistory,
  rippleDeleteClip,
  rollClip,
  selectAllClips,
  selectedClip,
  selectionCount,
  setInPoint,
  setOutPoint,
  slideClip,
  slipClip,
  splitAllAtPlayhead,
  splitClip,
  trimToPlayhead,
  ui,
  undo,
  ungroupSelection,
} from "./project";
import { cancelJob, clearFinishedJobs, exportQueue } from "./export/exportQueue";
import { drawFrame } from "./render/composite";
import {
  applyText,
  autosaveCorrupt,
  autosaveError,
  autosaveResumeSilently,
  clearAutosave,
  forgetRecentProject,
  hasAutosave,
  openProjectFile,
  openProjectPath,
  packProject,
  projectJson,
  recentProjects,
  rememberRecentProject,
  restoreAutosave,
  saveProjectAs,
  saveProjectTo,
  setAutosaveResumeSilently,
  writeAutosave,
  type RecentProject,
} from "./projectFile";
import { applyTemplate, type VideoTemplate } from "./templates";
import { SUBTITLE_BASE } from "./presets";
import {
  activeTabId,
  coverFor,
  makeTabId,
  MAX_TABS,
  rememberCover,
  tabs,
  type ProjectTab,
} from "./projectTabs";
import {
  cancelPendingAutosave,
  dirty,
  engine,
  exporting,
  markLoaded,
  markSaved,
  projectName,
  projectPath,
  restoreSessionState,
  revision,
  savedRevision,
  startProjectWatch,
  stopProjectWatch,
  timecode,
} from "./session";

const { success: alertSuccess, error: alertError, warning: alertWarning } = useAlert();
const { open: openConfirm, openWithOption: openConfirmWithOption, dialog: confirmOpen } = useConfirm();

type LeftTab = "media" | "text" | "effect" | "transition" | "subtitle" | "watermark" | "multicam" | "mixer";
const leftTab = ref<LeftTab>("media");
const leftTabs: { id: LeftTab; label: string; icon: string }[] = [
  { id: "media", label: "素材", icon: "mdi-folder-multiple-outline" },
  { id: "text", label: "文字", icon: "mdi-format-text" },
  { id: "watermark", label: "水印", icon: "mdi-watermark" },
  { id: "effect", label: "效果", icon: "mdi-auto-fix" },
  { id: "transition", label: "转场", icon: "mdi-swap-horizontal-bold" },
  { id: "subtitle", label: "字幕", icon: "mdi-subtitles-outline" },
  { id: "multicam", label: "多机位", icon: "mdi-video-switch-outline" },
  { id: "mixer", label: "混音", icon: "mdi-tune-vertical" },
];
const exportOpen = ref(false);
const templateOpen = ref(false);
const highlightOpen = ref(false);
const shortcutsOpen = ref(false);
const historyOpen = ref(false);
const prompterOpen = ref(false);
const busy = computed(() => exporting.running);

/* ------------------------------------------------------------ 播放控制 */

/** J/K/L 的倍速和倒放大字要能刷新：引擎不是响应式的，这里手动同步显示 */
const shuttle = ref(1);
const reversePlay = ref(false);

function syncShuttle() {
  shuttle.value = engine.shuttleRate || 1;
  reversePlay.value = engine.isReverse;
}

const togglePlay = () => {
  engine.toggle();
  syncShuttle();
};

/** 预览主音量：拖到 0 也不静音状态，重新拉起来自动解除静音 */
const mutedIcon = computed(() =>
  ui.previewMuted || ui.previewVolume <= 0
    ? "mdi-volume-off"
    : ui.previewVolume < 0.5
      ? "mdi-volume-medium"
      : "mdi-volume-high"
);

function setPreviewVolume(value: number) {
  ui.previewVolume = Math.max(0, Math.min(1, value));
  if (ui.previewVolume > 0) ui.previewMuted = false;
}
const toStart = () => { engine.pause(); engine.seek(0); syncShuttle(); };
const toEnd = () => { engine.pause(); engine.seek(projectDuration.value); syncShuttle(); };
const stepBack = () => { engine.pause(); nudge(-1); syncShuttle(); };
const stepForward = () => { engine.pause(); nudge(1); syncShuttle(); };

/** L：正向 1/2/4 倍；J：倒放 1/2/4 倍；K：停 */
function onShuttleForward() {
  engine.shuttleForward();
  syncShuttle();
}

function onShuttleBackward() {
  engine.shuttleBackward();
  syncShuttle();
}

function onShuttleStop() {
  engine.pause();
  syncShuttle();
}

/** Q/W：把选中片段的左/右边剪到播放头；素材传进去是为了按素材实际时长兜住入出点 */
function onTrimEdge(edge: "start" | "end") {
  const clip = selectedClip.value;
  if (!clip) return alertWarning("先在时间线上选一段");
  const asset = clip.assetId ? assetById(clip.assetId) : undefined;
  if (!trimToPlayhead(edge, asset)) return alertWarning("播放头要落在这段里面才能剪");
}

/* ------------------------------------------------------------ 工程文件 */

/** 最近工程只在桌面版有意义（要能按路径回访），打开菜单时现取一次 */
const recentList = ref<RecentProject[]>([]);
/** 「工程」菜单展开时给入口按钮一个选中态，和模板/提词/成片保持同一套标签反馈 */
const projectMenuOpen = ref(false);

function refreshRecentProjects() {
  recentList.value = recentProjects();
}

function onProjectMenu(open: boolean) {
  projectMenuOpen.value = open;
  if (open) refreshRecentProjects();
}

/** 勾过「不再提示」后，工程菜单里还能改回来 */
const resumeSilently = ref(autosaveResumeSilently());

function toggleResumeSilently() {
  resumeSilently.value = !resumeSilently.value;
  setAutosaveResumeSilently(resumeSilently.value);
}

interface SaveSource {
  id: string;
  name: string;
  path: string;
  cover: string;
  revision: number;
}

function captureSaveSource(): SaveSource | null {
  const tab = activeTab.value;
  if (!tab) return null;
  return {
    id: tab.id,
    name: projectName.value,
    path: projectPath.value,
    cover: tab.cover,
    revision: revision.value,
  };
}

/** 慢保存结束后只认来源标签；保存期间继续剪过的改动仍保持脏标记 */
function settleSavedSource(source: SaveSource, path: string) {
  const tab = tabs.value.find((t) => t.id === source.id);
  const isActive = activeTabId.value === source.id;
  if (tab) {
    tab.path = path;
    tab.savedRevision = source.revision;
    if (isActive) tab.revision = revision.value;
    tab.dirty = tab.revision !== tab.savedRevision;
    tab.updatedAt = Date.now();
  }
  if (isActive) markSaved(path, source.revision);
  rememberRecentProject(path, source.name);
  if (source.cover) rememberCover(path, source.cover);
  if (isActive && !dirty.value) void clearAutosave();
  refreshRecentProjects();
}

/** Ctrl+S：存过就直接覆盖，没存过才弹另存为 */
async function onSave() {
  const source = captureSaveSource();
  if (!source) return;
  if (!source.path) return onSaveAs();
  try {
    await saveProjectTo(source.path);
    settleSavedSource(source, source.path);
    alertSuccess("工程已保存");
  } catch (e) {
    alertError(e instanceof Error ? e.message : "存盘失败");
  }
}

async function onSaveAs() {
  const source = captureSaveSource();
  if (!source) return;
  try {
    const path = await saveProjectAs();
    if (!path) return;
    settleSavedSource(source, path);
    alertSuccess(`工程已存到 ${path}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "存盘失败");
  }
}

const packing = ref(false);
const openingProject = ref(false);

/** 工程 + 素材打包：工程里的素材路径改成相对路径，整包拷走能直接打开 */
async function onPack() {
  if (packing.value) return;
  packing.value = true;
  try {
    const res = await packProject();
    if (!res) return;
    const size = res.bytes >= 1024 * 1024 ? `${(res.bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(res.bytes / 1024))} KB`;
    if (res.missing.length) {
      const head = res.missing.slice(0, 4).join("；");
      alertWarning(`工程已打包到 ${res.dir}，复制了 ${res.copied} 个素材（${size}）；这些没进包：${head}${res.missing.length > 4 ? "…" : ""}`);
    } else {
      alertSuccess(`工程已打包到 ${res.dir}，素材 ${res.copied} 个（${size}），整个文件夹拷走就能打开`);
    }
  } catch (e) {
    alertError(e instanceof Error ? e.message : "打包失败");
  } finally {
    packing.value = false;
  }
}

async function onOpen() {
  if (openingProject.value) return;
  if (tabs.value.length >= MAX_TABS) {
    alertWarning(`最多同时开 ${MAX_TABS} 个工程标签，先关掉一个再打开`);
    return;
  }
  const sourceId = activeTabId.value;
  captureCurrentTab();
  cancelPendingAutosave();
  openingProject.value = true;
  try {
    const picked = await openProjectFile();
    if (!picked) return;
    if (activeTabId.value !== sourceId) throw new Error("打开期间工程标签变了，请重新打开");
    if (picked.path) rememberRecentProject(picked.path, picked.name);
    const tab = adoptAsNewTab(picked.name, picked.path || "");
    engine.pause();
    engine.seek(0);
    void settleLoadedTab(tab.id, picked.path || "");
    alertSuccess(`在新标签里打开了「${picked.name}」，工程里记着 ${picked.assets} 个素材`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "打不开这个工程");
  } finally {
    openingProject.value = false;
  }
}

async function onOpenRecent(item: RecentProject) {
  if (openingProject.value) return;
  if (tabs.value.length >= MAX_TABS) {
    alertWarning(`最多同时开 ${MAX_TABS} 个工程标签，先关掉一个再打开`);
    return;
  }
  const sourceId = activeTabId.value;
  captureCurrentTab();
  cancelPendingAutosave();
  openingProject.value = true;
  try {
    const picked = await openProjectPath(item.path);
    if (!picked) return;
    if (activeTabId.value !== sourceId) throw new Error("打开期间工程标签变了，请重新打开");
    rememberRecentProject(picked.path, picked.name);
    const tab = adoptAsNewTab(picked.name, picked.path || item.path);
    engine.pause();
    engine.seek(0);
    void settleLoadedTab(tab.id, picked.path || item.path);
    alertSuccess(`在新标签里打开了「${picked.name}」，工程里记着 ${picked.assets} 个素材`);
  } catch (e) {
    // 多半是文件被移走/删掉了：从最近里摘掉，免得一直点一直报错
    if (activeTabId.value === sourceId) {
      forgetRecentProject(item.path);
      refreshRecentProjects();
    }
    alertError(e instanceof Error ? `打不开「${item.name}」：${e.message}` : `打不开「${item.name}」`);
  } finally {
    openingProject.value = false;
  }
}

function onForgetRecent(path: string) {
  forgetRecentProject(path);
  refreshRecentProjects();
}

function onNew() {
  if (openingProject.value) return;
  if (tabs.value.length >= MAX_TABS) {
    alertWarning(`最多同时开 ${MAX_TABS} 个工程标签，先关掉一个再新建`);
    return;
  }
  captureCurrentTab();
  cancelPendingAutosave();
  restoreMediaLibrary({ assets: [], picked: [], fingerprints: [] });
  loadProject({});
  markLoaded("");
  engine.pause();
  engine.seek(0);
  const tab = adoptAsNewTab(projectName.value, "");
  void settleLoadedTab(tab.id, "");
  alertSuccess("已新开一条空工程标签");
}

/** 套模板会整份换掉工程，和新建/打开一样先问「丢不丢改动」 */
async function onApplyTemplate(tpl: VideoTemplate) {
  const ok = await confirmDiscard();
  if (!ok) return;
  try {
    const res = applyTemplate(tpl);
    // 套模板等于换了一份内容：和打开工程一样等一拍再落「已保存」，否则刚套完就显示未保存
    void settleLoadedTab(activeTabId.value, projectPath.value);
    engine.pause();
    engine.seek(0);
    templateOpen.value = false;
    if (res.missing) {
      alertWarning(`已套用「${res.name}」：${res.bound} 个素材位按当前素材库补上了，还有 ${res.missing} 个因为没有同类素材空着`);
    } else {
      alertSuccess(`已套用「${res.name}」：${res.bound} 个素材位按当前素材库补上了`);
    }
  } catch (e) {
    alertError(e instanceof Error ? e.message : "套模板失败");
  }
}

/* ------------------------------------------------------------ 多工程标签 */

const activeTab = computed(() => tabs.value.find((t) => t.id === activeTabId.value) ?? null);
const switchingTab = ref(false);

/** 标签上显示的名字/脏点：当前标签跟着实时工程走，其它标签用切走时存下的 */
function tabName(t: ProjectTab): string {
  return t.id === activeTabId.value ? projectName.value : t.name;
}

function tabDirty(t: ProjectTab): boolean {
  return t.id === activeTabId.value ? dirty.value : t.revision !== t.savedRevision;
}

/** 把内存里的工程写回它所属的标签；切走、关掉、新建前都要先做这一步 */
function captureCurrentTab() {
  const t = activeTab.value;
  if (!t) return;
  t.snapshot = projectJson();
  t.media = snapshotMediaLibrary();
  t.history = historyState();
  t.name = projectName.value;
  t.path = projectPath.value;
  t.revision = revision.value;
  t.savedRevision = savedRevision.value;
  t.dirty = dirty.value;
  t.updatedAt = Date.now();
}

function makeTab(name: string, path: string): ProjectTab {
  return {
    id: makeTabId(),
    name,
    snapshot: projectJson(),
    media: snapshotMediaLibrary(),
    history: historyState(),
    path,
    dirty: false,
    revision: revision.value,
    savedRevision: revision.value,
    cover: coverFor(path),
    updatedAt: Date.now(),
  };
}

/** 打开/新建之后：当前工程已经是新内容了，把它记成一个新标签，原来的标签原样留着 */
function adoptAsNewTab(name: string, path: string): ProjectTab {
  const t = makeTab(name || "未命名剪辑", path);
  tabs.value.push(t);
  activeTabId.value = t.id;
  return t;
}

/**
 * 载入新内容（新建 / 打开）后，把会话路径和「脏」标记落到新标签上。
 * 等一拍再写：工程深监听在下一拍还会把改动词数 +1，先写会被它顶成「未保存」。
 * 异步完成后只认启动时的标签，不再读取当时的 activeTab。
 */
async function settleLoadedTab(tabId: string, path: string) {
  const tab = tabs.value.find((t) => t.id === tabId);
  if (!tab) return;
  const loaded = { name: tab.name, path, cover: tab.cover, revision: tab.revision };
  await nextTick();
  const current = tabs.value.find((t) => t.id === tabId);
  if (!current || activeTabId.value !== tabId) return;
  current.name = loaded.name;
  current.path = loaded.path;
  current.cover = loaded.cover;
  current.revision = Math.max(loaded.revision, revision.value);
  current.savedRevision = current.revision;
  current.dirty = false;
  current.updatedAt = Date.now();
  restoreSessionState(loaded.path, current.revision, current.savedRevision);
}

/** 窗口刚打开时建第一条标签：内容可能是空的，也可能是刚恢复的自动存档 */
function initTabs() {
  if (tabs.value.length) return;
  const t = makeTab(projectName.value, projectPath.value);
  tabs.value.push(t);
  activeTabId.value = t.id;
  void settleLoadedTab(t.id, projectPath.value);
}

async function switchTab(id: string) {
  if (id === activeTabId.value || switchingTab.value) return;
  if (openingProject.value) {
    alertWarning("正在打开工程，等它读完再切标签");
    return;
  }
  if (exporting.running) {
    alertWarning("导出正在跑，先等它结束再切工程标签");
    return;
  }
  const target = tabs.value.find((t) => t.id === id);
  if (!target) return;
  const targetState = {
    snapshot: target.snapshot,
    media: target.media,
    history: target.history,
    name: target.name,
    path: target.path,
    cover: target.cover,
    revision: target.revision,
    savedRevision: target.savedRevision,
  };
  switchingTab.value = true;
  try {
    // 取消上一个工程还没落盘的自动存档，否则两秒后会写进刚切进来的工程
    cancelPendingAutosave();
    captureCurrentTab();
    activeTabId.value = id;
    applyText(targetState.snapshot, targetState.name);
    restoreMediaLibrary(targetState.media);
    restoreHistory(targetState.history);
    engine.pause();
    engine.seek(0);
    await nextTick();
    const current = tabs.value.find((t) => t.id === id);
    if (!current || activeTabId.value !== id) return;
    current.name = targetState.name;
    current.path = targetState.path;
    current.cover = targetState.cover;
    restoreSessionState(targetState.path, targetState.revision, targetState.savedRevision);
  } catch (e) {
    alertError(e instanceof Error ? `切换标签失败：${e.message}` : "切换标签失败");
  } finally {
    switchingTab.value = false;
  }
}

async function closeTab(id: string) {
  if (switchingTab.value || openingProject.value) return;
  if (exporting.running) {
    alertWarning("导出正在跑，先等它结束再关标签");
    return;
  }
  const idx = tabs.value.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const t = tabs.value[idx];
  const isActive = id === activeTabId.value;
  if (isActive) captureCurrentTab();
  const saved = !tabDirty(t);
  const ok = await openConfirm({
    title: "关掉这个标签",
    message: saved
      ? `确定要关闭当前工程「${tabName(t)}」吗？`
      : `「${tabName(t)}」在这个标签里还有没保存的改动，关掉后这份改动就没了（自动存档只留当前工程）。确定要关闭当前工程吗？`,
    confirmText: "关闭",
  });
  if (!ok) return;
  const isActiveNow = activeTabId.value === id;
  tabs.value.splice(idx, 1);
  if (!tabs.value.length) {
    cancelPendingAutosave();
    restoreMediaLibrary({ assets: [], picked: [], fingerprints: [] });
    loadProject({});
    engine.pause();
    engine.seek(0);
    const fresh = makeTab(projectName.value, "");
    tabs.value.push(fresh);
    activeTabId.value = fresh.id;
    // 和新建一样等一拍再落「已保存」，别让刚建好的空标签顶着「未保存」
    void settleLoadedTab(fresh.id, "");
    return;
  }
  if (isActiveNow) await switchTab(tabs.value[Math.min(idx, tabs.value.length - 1)].id);
}

/** 用当前预览帧做工程封面：320px 宽的小图，标签页和最近工程列表都能看见 */
function onSetCover() {
  if (!projectDuration.value) return alertWarning("时间线还是空的，没有画面可以当封面");
  const t = activeTab.value;
  if (!t) return;
  const w = 320;
  const h = Math.max(2, Math.round((w * project.height) / project.width));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return alertError("封面画布还没准备好");
  drawFrame(ctx, ui.playhead, engine.sourcesAt(ui.playhead));
  const data = canvas.toDataURL("image/jpeg", 0.72);
  t.cover = data;
  rememberCover(projectPath.value, data);
  alertSuccess(projectPath.value ? "已把当前帧设为这个工程的封面" : "封面已设好，存盘后会记到这个工程的路径上");
}

/** 有没保存的改动时问一句，别一点就把人剪了半天的东西清了 */
async function confirmDiscard(): Promise<boolean> {
  if (!dirty.value) return true;
  return openConfirm({
    title: "有没保存的改动",
    message: `「${projectName.value}」改过还没存盘，继续的话这些改动就没了（自动存档里还留着一份，但也只到上一次自动存的时候）。确定继续吗？`,
    confirmText: "丢掉改动",
  });
}

/**
 * 离开剪辑屏（切视图、退回工具目录、关窗）前的守卫：
 * 有未保存改动就先冲一次自动存档，再问一句。切屏/关窗都不会静默地把活丢了。
 */
async function confirmLeave(): Promise<boolean> {
  captureCurrentTab();
  const unsaved = tabs.value.filter((t) => tabDirty(t));
  if (!unsaved.length) return true;
  const current = activeTab.value;
  const currentName = current?.name || projectName.value;
  const currentDirty = !!current && tabDirty(current);
  // 自动存档只容纳当前工程；当前标签干净时不要拿它覆盖掉别的标签最后的机会
  if (currentDirty) await writeAutosave();
  const multiple = unsaved.length > 1;
  const otherDirty = unsaved.length - (currentDirty ? 1 : 0);
  const otherNote = currentDirty ? `另有 ${otherDirty} 个脏标签` : `${otherDirty} 个脏标签`;
  const message = multiple
    ? `当前标签${currentDirty ? `「${currentName}」已写入自动存档` : "没有未保存改动"}；${otherNote}只存在本窗口，离开后会丢失。确定现在离开吗？`
    : currentDirty
      ? `「${currentName}」还有没存盘的改动。自动存档里已经留了一份，下次进来能接着剪，确定现在离开吗？`
      : `「${unsaved[0].name}」还有没存盘的改动，但它不是当前标签，自动存档留不住这份改动，离开后会丢失。确定现在离开吗？`;
  return openConfirm({
    title: "离开剪辑",
    message,
    confirmText: "离开",
    cancelText: "留在这里",
  });
}

async function tryRestoreAutosave() {
  if (!(await hasAutosave())) return;
  const resume = async () => {
    if (!(await restoreAutosave())) return false;
    // 工程深监听在下一拍还会把改动词数 +1；首屏还没建标签时由 initTabs 收尾
    if (activeTabId.value) void settleLoadedTab(activeTabId.value, "");
    alertSuccess("已恢复上次的工程");
    return true;
  };
  // 勾过「不再提示」：直接按接着剪处理
  if (autosaveResumeSilently()) {
    if (!(await resume())) {
      // 存档读不出来时别清：那是唯一一份，留着还能去历史版本里挑一份回滚
      if (autosaveCorrupt.value) alertWarning("自动存档读不出来，已先留在这台机器上。可以先开空工程，或到「历史版本」里挑一份回滚");
      else {
        clearAutosave();
        startEmptySession();
      }
    }
    return;
  }
  const { ok, checked } = await openConfirmWithOption({
    title: "上次没剪完",
    message: "本机还留着一份自动存档，要不要接着上次的继续剪？选「不」就从一条空工程开始。",
    confirmText: "接着剪",
    cancelText: "从空工程开始",
    checkLabel: "不再提示，下次直接接着剪",
  });
  if (checked) setAutosaveResumeSilently(true);
  if (ok) {
    if (await resume()) return;
    if (autosaveCorrupt.value) {
      alertWarning("自动存档读不出来，已先留在这台机器上。可以先开空工程，或到「历史版本」里挑一份回滚");
      return;
    }
  }
  clearAutosave();
  startEmptySession();
}

/**
 * 不恢复自动存档时真正回到一条空工程。
 * project / tabs 都是模块级单例，离开剪辑屏不会销毁；这里不主动清，
 * 同一个进程里再进剪辑屏看到的还是上一份工程和旧标签。
 */
function startEmptySession() {
  tabs.value = [];
  cancelPendingAutosave();
  restoreMediaLibrary({ assets: [], picked: [], fingerprints: [] });
  loadProject({});
  markLoaded("");
  const t = makeTab(projectName.value, "");
  tabs.value.push(t);
  activeTabId.value = t.id;
  engine.pause();
  engine.seek(0);
  void settleLoadedTab(t.id, "");
}

/** 历史版本回滚：和历史弹窗里的一次确认配合，这里只负责把工程换掉并同步自动存档 */
function onRestoreVersion(text: string, label: string) {
  try {
    applyText(text, projectName.value || "未命名剪辑");
    // 深监听下一拍还会 +1，等一拍再落「已保存」
    void settleLoadedTab(activeTabId.value, projectPath.value);
    engine.pause();
    engine.seek(0);
    writeAutosave();
    alertSuccess(`已回到 ${label} 的自动快照`);
  } catch (e) {
    alertError(e instanceof Error ? `这份快照读不出来：${e.message}` : "这份快照读不出来");
  }
}

/* ------------------------------------------------------------ 片段操作 */

function onSplit() {
  const clip = selectedClip.value;
  if (!clip) return alertWarning("先在时间线上选一段");
  if (!splitClip(clip.id, ui.playhead)) alertWarning("播放头不在这一段里，切不了");
}

function onDuplicate() {
  if (!selectedClip.value) return alertWarning("先在时间线上选一段");
  if (!duplicateSelected()) alertWarning("没有可复制的片段");
}

function onCopy() {
  if (!copySelected()) return alertWarning("先在时间线上选一段");
  alertSuccess("已拷贝，Ctrl+V 粘到播放头");
}

function onPaste() {
  const pasted = pasteClip();
  if (!pasted) return alertWarning("剪贴板里还没有片段，先选一段按 Ctrl+C");
  alertSuccess(`已粘贴到 ${timecode(pasted.start)}`);
}

function onCopyAttrs() {
  if (!copyAttrs()) return alertWarning("先在时间线上选一段");
  alertSuccess("已复制这一段的调色/特效/变换等属性");
}

function onPasteAttrs() {
  if (!pasteAttrs()) return alertWarning("还没复制过属性，先选一段按 Ctrl+Alt+C");
  alertSuccess("属性已套到这一段");
}

function onRippleDelete() {
  const clip = selectedClip.value;
  if (!clip) return alertWarning("先在时间线上选一段");
  if (rippleDeleteClip(clip.id)) alertSuccess("已删掉这一段，后面的片段前移补齐");
}

function onSplitAll() {
  const n = splitAllAtPlayhead();
  if (!n) return alertWarning("播放头处没有可切的片段");
  alertSuccess(`已在播放头切开 ${n} 段`);
}

function onRemove() {
  if (!selectedClip.value) return alertWarning("先在时间线上选一段");
  const n = selectionCount.value;
  if (!removeSelected()) return alertWarning("删不掉选中的片段");
  if (n > 1) alertSuccess(`已删掉 ${n} 段`);
}

function onAddMarker() {
  const m = addMarker();
  ui.selectedMarkerId = m.id;
  alertSuccess(`已在 ${timecode(m.time)} 打了标记「${m.label}」`);
}

function onGroup() {
  if (groupSelection()) alertSuccess(`已把 ${selectionCount.value} 段编成一组`);
  else alertWarning("至少要选两段才能编组");
}

function onUngroup() {
  if (ungroupSelection()) alertSuccess("已取消编组");
}

function onExport() {
  if (!projectDuration.value || !project.tracks.some((t) => t.clips.length)) {
    return alertWarning("时间线上还什么都没有，先导点素材进来");
  }
  exportOpen.value = true;
}

/* ------------------------------------------------------------ 后台导出队列 */

const queueJobs = computed(() => exportQueue.jobs);
const activeJobs = computed(() => exportQueue.jobs.filter((j) => j.status === "waiting" || j.status === "running"));
const queuePercent = computed(() => {
  const job = exportQueue.jobs.find((j) => j.id === exportQueue.currentId);
  return job ? Math.round(job.progress.percent * 100) : 0;
});

const STATUS_LABEL: Record<string, string> = {
  waiting: "排队中",
  running: "导出中",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

/** 把当前预览那一帧存成 PNG：封面、截图分享都用得上 */
async function onSnapshot() {
  if (!isTauri()) return alertWarning("截图要在桌面版里做：得写到本机磁盘");
  if (!projectDuration.value) return alertWarning("时间线还是空的，没有画面可截");
  const canvas = document.querySelector<HTMLCanvasElement>(".preview-canvas");
  if (!canvas) return alertError("预览画布还没准备好");
  // 预览档可能是 1/2 或 1/4：截图另画一张工程分辨率的，别把低清预览当成品存
  const full = document.createElement("canvas");
  full.width = project.width;
  full.height = project.height;
  const fctx = full.getContext("2d");
  if (!fctx) return alertError("截图没准备好");
  drawFrame(fctx, ui.playhead, engine.sourcesAt(ui.playhead));
  const picked = await save({
    title: "保存当前帧",
    defaultPath: `${project.name}-${timecode(ui.playhead).replace(/[:.]/g, "-")}.png`,
    filters: [{ name: "PNG 图片", extensions: ["png"] }],
  });
  if (!picked) return;
  try {
    const data = full.toDataURL("image/png");
    await invoke<string>("write_binary_file", { path: picked, base64: data.slice(data.indexOf(",") + 1) });
    alertSuccess(`当前帧已存到 ${picked}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "截图没存下来");
  }
}

/* ------------------------------------------------------------ 拖文件进窗口 */

let unlistenDrop: UnlistenFn | null = null;
let unlistenClose: UnlistenFn | null = null;
let unmounted = false;

async function onDroppedPaths(paths: string[]) {
  if (!paths.length) return;
  try {
    const { ok, failed } = await importPaths(paths);
    if (ok) alertSuccess(`已导入 ${ok} 个素材`);
    if (failed.length) alertError(`这几个没读出来：${failed.join("；")}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入失败");
  }
}

function setupDropListener() {
  if (!isTauri()) return;
  void getCurrentWebview()
    .onDragDropEvent((event) => {
      if (event.payload.type === "drop") void onDroppedPaths(event.payload.paths);
    })
    .then((fn) => {
      if (unmounted) fn();
      else unlistenDrop = fn;
    });
}

/* ------------------------------------------------------------ 快捷键 */

function isTyping(el: EventTarget | null): boolean {
  const node = el as HTMLElement | null;
  if (!node) return false;
  const tag = node.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || node.isContentEditable;
}

/** slip / slide / roll 的键盘微调：一次一帧；方向反了就用 Shift 版本 */
function onEdgeNudge(kind: "slip" | "slide" | "roll", dir: 1 | -1) {
  const clip = selectedClip.value;
  if (!clip) return alertWarning("先在时间线上选一段");
  const step = dir / Math.max(1, project.fps);
  const assetOf = (c: typeof clip) => (c.assetId ? assetById(c.assetId) : undefined);
  captureOnce();
  let ok = false;
  if (kind === "slip") {
    ok = slipClip(clip.id, step, assetOf(clip));
  } else if (kind === "slide") {
    ok = slideClip(clip.id, step, assetOf);
  } else {
    // 优先滚离播放头近的那条边；这条没邻居就试另一边
    const nearStart = ui.playhead < clip.start + clip.duration / 2;
    for (const edge of (nearStart ? ["start", "end"] : ["end", "start"]) as ("start" | "end")[]) {
      const base = edge === "start" ? clip.start : clip.start + clip.duration;
      if (rollClip(clip.id, edge, base + step, assetOf)) {
        ok = true;
        break;
      }
    }
  }
  if (ok) commitCapture();
  else {
    dropCapture();
    alertWarning(
      kind === "slip"
        ? "已经到素材头/尾了，滑不动"
        : kind === "slide"
          ? "邻居没有余量再让了"
          : "这条边没有相连的片段可以滚动"
    );
  }
}

/**
 * 功能 id → 执行体。键位表（shortcuts.ts）只管「哪个键对哪个 id」，
 * 这里负责做事：改键位不碰业务逻辑，两边可以各自演进。
 */
const shortcutActions: Record<string, () => void> = {
  play: togglePlay,
  prevFrame: () => { engine.pause(); nudge(-1); },
  nextFrame: () => { engine.pause(); nudge(1); },
  prev10: () => { engine.pause(); nudge(-10); },
  next10: () => { engine.pause(); nudge(10); },
  toStart,
  toEnd,
  shuttleBack: onShuttleBackward,
  shuttleStop: onShuttleStop,
  shuttleForward: onShuttleForward,
  setIn: () => setInPoint(ui.playhead),
  setOut: () => setOutPoint(ui.playhead),
  split: onSplit,
  splitAll: onSplitAll,
  trimStart: () => onTrimEdge("start"),
  trimEnd: () => onTrimEdge("end"),
  slip: () => onEdgeNudge("slip", 1),
  slipBack: () => onEdgeNudge("slip", -1),
  slide: () => onEdgeNudge("slide", 1),
  slideBack: () => onEdgeNudge("slide", -1),
  roll: () => onEdgeNudge("roll", 1),
  rollBack: () => onEdgeNudge("roll", -1),
  remove: onRemove,
  rippleDelete: onRippleDelete,
  marker: onAddMarker,
  selectAll: () => {
    if (!selectAllClips()) alertWarning("时间线上还没有片段");
  },
  crop: () => {
    // 进/出画布裁剪：选中的得是有源画面的片段
    if (selectedClip.value && selectedClip.value.kind !== "text" && selectedClip.value.assetId) {
      ui.cropMode = !ui.cropMode;
    }
  },
  undo,
  redo,
  copy: onCopy,
  paste: onPaste,
  duplicate: onDuplicate,
  copyAttrs: onCopyAttrs,
  pasteAttrs: onPasteAttrs,
  group: onGroup,
  ungroup: onUngroup,
  save: () => void onSave(),
  saveAs: () => void onSaveAs(),
  export: onExport,
  shortcuts: () => (shortcutsOpen.value = true),
};

/**
 * 有没有弹窗/菜单盖在上面。弹窗开着时全局快捷键要停手：在导出弹窗里按 Delete
 * 不该把后面的片段删掉。这里只认对话框和菜单，snackbar 提示条不挡快捷键。
 */
function overlayOpen(): boolean {
  if (exportOpen.value || templateOpen.value || highlightOpen.value || shortcutsOpen.value || historyOpen.value || confirmOpen.value) {
    return true;
  }
  return !!document.querySelector(".v-overlay--active .v-dialog, .v-overlay--active .v-menu");
}

function onKeydown(e: KeyboardEvent) {
  if (shortcutGuard.blocked || isTyping(e.target) || overlayOpen()) return;
  // Esc 是「退出当前模式」的固定键，不参与改键：裁剪/画笔里只退模式，别顺手清掉选区
  if (e.key === "Escape") {
    if (ui.cropMode) ui.cropMode = false;
    else if (ui.mosaicPaint) ui.mosaicPaint = false;
    else if (ui.erasePaint) ui.erasePaint = false;
    else if (ui.wmEdit) ui.wmEdit = false;
    else if (ui.maskEdit) ui.maskEdit = "";
    else clearSelection();
    return;
  }
  const action = matchShortcut(e);
  if (!action) return;
  const run = shortcutActions[action];
  // 全屏归预览自己处理（PreviewStage 也查这张表），这里别抢着 preventDefault
  if (!run) return;
  e.preventDefault();
  run();
}

/* ------------------------------------------------------------ 生命周期 */

/** 自动存档连续失败时少唠叨：一分钟最多提示一次 */
let autosaveAlertAt = 0;
watch(autosaveError, (msg) => {
  if (!msg) return;
  if (Date.now() - autosaveAlertAt < 60_000) return;
  autosaveAlertAt = Date.now();
  alertWarning(`自动存档没写进去：${msg}。请尽快用「保存」把工程存成文件`);
});

/**
 * 从短剧编辑器「打开剪辑」带过来的素材：章节成片整段，或全部分镜按顺序铺轨，
 * 配音单独走音频轨。取走即清空，重复进屏不会重复铺。
 */
async function consumePendingImport() {
  const pending = takeVideoImport();
  if (!pending) return;
  try {
    const { ok, failed } = await importPaths(pending.paths);
    if (failed.length) alertError(`这几个素材没读出来：${failed.join("；")}`);
    if (!ok) return;
    let at = pending.layout === "sequence" ? 0 : Math.max(0, ui.playhead);
    let added = 0;
    for (const path of pending.paths) {
      const asset = assets.find((a) => a.path === path);
      if (!asset) continue;
      addAssetClip(asset, { at });
      added++;
      if (pending.layout === "sequence") at += asset.duration || 4;
    }
    if (pending.audios.length) {
      const { ok: okAudio, failed: badAudio } = await importPaths(pending.audios.map((a) => a.path));
      if (badAudio.length) alertError(`配音没读出来：${badAudio.join("；")}`);
      if (okAudio) {
        for (const item of pending.audios) {
          const asset = assets.find((a) => a.path === item.path);
          if (asset) {
            addAssetClip(asset, { at: item.at, audioOnly: true });
            added++;
          }
        }
      }
    }
    if (pending.subtitles?.length) {
      added += addTextBatch(pending.subtitles.map((c) => ({ ...c, style: SUBTITLE_BASE })));
    }
    alertSuccess(`已把 ${added} 个素材载入剪辑器`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "载入短剧素材失败");
  }
}

onMounted(() => {
  startProjectWatch();
  window.addEventListener("keydown", onKeydown);
  setupDropListener();
  setLeaveGuard(confirmLeave);
  // 关窗也要问：Tauri 的 beforeunload 不弹网页那套确认，得自己拦 close 请求
  if (isTauri()) {
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        // 别的标签也可能是脏的：只看当前标签会让关窗一问不问就把它们丢了
        captureCurrentTab();
        if (!tabs.value.some((t) => tabDirty(t))) return;
        event.preventDefault();
        try {
          if (!(await confirmLeave())) return;
          await getCurrentWindow().destroy();
        } catch (e) {
          // destroy 要 core:window:allow-destroy（见 capabilities/default.json）；
          // 这步已经被 preventDefault 拦过，再静默失败就是「点了离开没反应」。
          alertError(`关闭窗口失败：${e instanceof Error ? e.message : String(e)}`);
        }
      })
      .then((fn) => {
        if (unmounted) fn();
        else unlistenClose = fn;
      });
  }
  void tryRestoreAutosave()
    .then(initTabs)
    .then(() => void consumePendingImport());
  // 上次导入的字体要重新注册进 document，不然老工程里的花字会悄悄退回系统字体
  void restoreCustomFonts();
  // 转码/编码缓存随用随长，进屏时顺手清一次陈年残骸
  sweepTempCache();
  engine.seek(0);
});

onBeforeUnmount(() => {
  unmounted = true;
  stopProjectWatch();
  setLeaveGuard(null);
  unlistenDrop?.();
  unlistenDrop = null;
  unlistenClose?.();
  unlistenClose = null;
  window.removeEventListener("keydown", onKeydown);
  // 只有真的还有没保存的改动才落自动存档：空工程、刚存过的工程不该在下次进来时弹「上次没剪完」
  if (dirty.value) writeAutosave();
  // 裁剪是给这一屏用的编辑模式，离开时收掉，下次进来别一开就是裁剪框
  ui.cropMode = false;
  ui.mosaicPaint = false;
  ui.erasePaint = false;
  ui.wmEdit = false;
  ui.maskEdit = "";
  engine.dispose();
  releaseAll();
});
</script>

<template>
  <div class="video-editor" :class="{ busy }">
    <header class="ve-bar">
      <div class="vb-left">
        <input
          v-model="project.name"
          class="vb-name"
          type="text"
          title="工程名（存盘时当文件名）"
          placeholder="未命名剪辑"
        />
        <span v-if="dirty" class="vb-dirty" title="有没保存的改动">未保存</span>
        <span v-else-if="projectPath" class="vb-saved" :title="projectPath">已保存</span>
      </div>

      <div class="vb-transport">
        <button type="button" class="vb-btn vb-jump" title="回到开头 (Home)" :disabled="busy" @click="toStart">
          <v-icon icon="mdi-skip-backward" size="17"></v-icon>
        </button>
        <button type="button" class="vb-btn" title="上一帧 (←)" :disabled="busy" @click="stepBack">
          <v-icon icon="mdi-step-backward" size="17"></v-icon>
        </button>
        <button
          type="button"
          class="vb-btn play"
          :class="{ playing: ui.playing }"
          :title="ui.playing ? '暂停 (空格)' : '播放 (空格)'"
          :disabled="busy"
          @click="togglePlay"
        >
          <v-icon :icon="ui.playing ? 'mdi-pause' : 'mdi-play'" size="22"></v-icon>
        </button>
        <button type="button" class="vb-btn" title="下一帧 (→)" :disabled="busy" @click="stepForward">
          <v-icon icon="mdi-step-forward" size="17"></v-icon>
        </button>
        <button type="button" class="vb-btn vb-jump" title="跳到结尾 (End)" :disabled="busy" @click="toEnd">
          <v-icon icon="mdi-skip-forward" size="17"></v-icon>
        </button>
        <button type="button" class="vb-btn vb-loop" :class="{ on: ui.loop }" title="循环播放" :disabled="busy" @click="ui.loop = !ui.loop">
          <v-icon icon="mdi-repeat" size="17"></v-icon>
        </button>
        <span class="vb-time" :title="`当前 ${timecode(ui.playhead)}，总长 ${timecode(projectDuration)}`">
          {{ timecode(ui.playhead) }}<span class="vb-total"> / {{ timecode(projectDuration) }}</span>
        </span>
        <span v-if="shuttle > 1 || reversePlay" class="vb-rate" :class="{ rev: reversePlay }" title="J 倒放 · K 停 · L 快放">
          {{ reversePlay ? "◀ " : "" }}{{ shuttle }}×
        </span>
      </div>

      <div class="vb-right">
        <button type="button" class="vb-btn" title="撤销 (Ctrl+Z)" :disabled="!canUndo || busy" @click="undo">
          <v-icon icon="mdi-undo" size="16"></v-icon>
        </button>
        <button type="button" class="vb-btn" title="重做 (Ctrl+Y)" :disabled="!canRedo || busy" @click="redo">
          <v-icon icon="mdi-redo" size="16"></v-icon>
        </button>
        <span class="vb-sep"></span>
        <span class="vb-vol" title="预览主音量：只影响预览，不影响导出">
          <button
            type="button"
            class="vb-btn"
            :class="{ on: ui.previewMuted }"
            :title="ui.previewMuted ? '取消静音' : '静音预览'"
            @click="ui.previewMuted = !ui.previewMuted"
          >
            <v-icon :icon="mutedIcon" size="15"></v-icon>
          </button>
          <input
            class="vb-volrange"
            type="range"
            min="0"
            max="1"
            step="0.05"
            :value="ui.previewVolume"
            :title="`主音量 ${Math.round(ui.previewVolume * 100)}%`"
            @input="setPreviewVolume(Number(($event.target as HTMLInputElement).value))"
          />
        </span>
        <div class="vb-quality" title="预览分辨率：只影响预览流畅度，导出永远按工程分辨率重画">
          <button
            v-for="q in [1, 0.5, 0.25]"
            :key="q"
            type="button"
            class="vb-q"
            :class="{ on: ui.previewQuality === q }"
            @click="ui.previewQuality = q"
          >
            {{ q === 1 ? "1×" : `1/${Math.round(1 / q)}` }}
          </button>
        </div>
        <button type="button" class="vb-btn" :class="{ on: ui.showSafe }" title="显示三分线与安全框" :disabled="busy" @click="ui.showSafe = !ui.showSafe">
          <v-icon icon="mdi-grid" size="15"></v-icon>
        </button>
        <button type="button" class="vb-btn" title="导出封面帧：把当前帧存成 PNG 快照" :disabled="busy" @click="onSnapshot">
          <v-icon icon="mdi-camera-outline" size="15"></v-icon>
        </button>
        <v-menu v-if="queueJobs.length" location="bottom end" offset="6">
          <template #activator="{ props }">
            <button
              type="button"
              class="vb-btn"
              v-bind="props"
              :class="{ on: exportQueue.running }"
              title="后台导出队列：排着的任务一条条跑，剪的时间照常用"
            >
              <v-icon icon="mdi-tray-full" size="15"></v-icon>
              队列{{ activeJobs.length ? " " + activeJobs.length : "" }}
              <span v-if="exportQueue.running" class="vb-q-pct">{{ queuePercent }}%</span>
            </button>
          </template>
          <v-list density="compact" class="vb-menu q-menu">
            <v-list-item v-for="job in queueJobs" :key="job.id">
              <v-list-item-title class="q-title">
                <span class="q-name">{{ job.name }}</span>
                <span class="q-status" :class="job.status">
                  {{ STATUS_LABEL[job.status] }}<template v-if="job.status === 'running'"> {{ Math.round(job.progress.percent * 100) }}%</template>
                </span>
              </v-list-item-title>
              <v-list-item-subtitle class="q-sub" :title="job.outPath">{{ job.outPath }}</v-list-item-subtitle>
              <v-list-item-subtitle v-if="job.range || job.coverResult || job.coverError" class="q-sub">
                <span v-if="job.range">片段 {{ timecode(job.range.start) }} – {{ timecode(job.range.end) }}</span>
                <span v-if="job.coverResult"> · 封面已存</span>
                <span v-else-if="job.coverError" class="q-cover-err"> · 封面失败</span>
              </v-list-item-subtitle>
              <template #append>
                <v-btn
                  v-if="job.status === 'waiting' || job.status === 'running'"
                  icon
                  size="x-small"
                  variant="text"
                  title="取消这条导出"
                  @click="cancelJob(job.id)"
                >
                  <v-icon icon="mdi-close" size="15"></v-icon>
                </v-btn>
              </template>
            </v-list-item>
            <v-divider class="my-1"></v-divider>
            <v-list-item prepend-icon="mdi-broom" title="清掉已结束的任务" @click="clearFinishedJobs" />
          </v-list>
        </v-menu>
        <span class="vb-sep"></span>
        <button
          type="button"
          class="vb-btn vb-tab"
          :class="{ on: templateOpen }"
          title="模板：把当前结构存成模板，或套用一份剪同款"
          :disabled="busy"
          @click="templateOpen = true"
        >
          <v-icon icon="mdi-view-dashboard-outline" size="15"></v-icon>
          模板
        </button>
        <button
          type="button"
          class="vb-btn vb-tab"
          :class="{ on: prompterOpen }"
          title="提词器：大字台词浮在预览上，录配音时也能用"
          :disabled="busy"
          @click="prompterOpen = !prompterOpen"
        >
          <v-icon icon="mdi-text-box-outline" size="15"></v-icon>
          提词
        </button>
        <button
          type="button"
          class="vb-btn vb-tab"
          :class="{ on: highlightOpen }"
          title="自动成片：按目标时长从素材库挑高光片段，拼一条新时间线"
          :disabled="busy"
          @click="highlightOpen = true"
        >
          <v-icon icon="mdi-auto-fix" size="15"></v-icon>
          成片
        </button>
        <button type="button" class="vb-btn" title="快捷键一览（?）：可以改键位" @click="shortcutsOpen = true">
          <v-icon icon="mdi-keyboard-outline" size="15"></v-icon>
        </button>
        <v-menu location="bottom end" offset="6" :close-on-content-click="true" @update:model-value="onProjectMenu">
          <template #activator="{ props }">
            <button
              type="button"
              class="vb-btn vb-tab"
              v-bind="props"
              :class="{ on: projectMenuOpen }"
              title="工程文件：新建 / 打开 / 保存 / 另存为"
              :disabled="busy"
            >
              <v-icon icon="mdi-folder-cog-outline" size="15"></v-icon>
              工程
              <v-icon icon="mdi-chevron-down" size="14" class="vb-caret"></v-icon>
            </button>
          </template>
          <v-list density="compact" class="vb-menu">
            <v-list-item prepend-icon="mdi-file-plus-outline" title="新建工程" subtitle="从一条空时间线重新开始" @click="onNew" />
            <v-list-item prepend-icon="mdi-folder-open-outline" title="打开工程…" subtitle="读一个 .xgvp 文件" @click="onOpen" />
            <v-divider class="my-1"></v-divider>
            <v-list-item prepend-icon="mdi-content-save-outline" title="保存" subtitle="Ctrl + S" @click="onSave" />
            <v-list-item prepend-icon="mdi-content-save-cog-outline" title="另存为…" subtitle="存到另一个文件" @click="onSaveAs" />
            <v-list-item
              prepend-icon="mdi-image-outline"
              title="用当前帧做工程封面"
              subtitle="标签页和最近工程列表里显示这张小图"
              @click="onSetCover"
            />
            <v-list-item
              prepend-icon="mdi-package-variant-closed"
              title="打包工程（含素材）…"
              :subtitle="packing ? '正在复制素材…' : '把用到的素材复制到工程旁边，换电脑也能打开'"
              :disabled="packing"
              @click="onPack"
            />
            <v-divider class="my-1"></v-divider>
            <v-list-item
              prepend-icon="mdi-history"
              title="历史版本…"
              subtitle="回到最近 30 份自动快照中的一份"
              @click="historyOpen = true"
            />
            <v-list-item
              prepend-icon="mdi-file-restore-outline"
              title="启动时接着上次剪"
              :subtitle="resumeSilently ? '有自动存档就直接恢复，不再询问' : '打开时问一句要不要恢复自动存档'"
              @click="toggleResumeSilently"
            >
              <template #append>
                <v-icon :icon="resumeSilently ? 'mdi-checkbox-marked' : 'mdi-checkbox-blank-outline'" size="18"></v-icon>
              </template>
            </v-list-item>
            <template v-if="recentList.length">
              <v-divider class="my-1"></v-divider>
              <v-list-subheader>最近工程</v-list-subheader>
              <v-list-item
                v-for="r in recentList"
                :key="r.path"
                :title="r.name"
                :subtitle="r.path"
                @click="onOpenRecent(r)"
              >
                <template #prepend>
                  <img v-if="coverFor(r.path)" :src="coverFor(r.path)" class="vr-cover" alt="" />
                  <v-icon v-else icon="mdi-history" size="20"></v-icon>
                </template>
                <template #append>
                  <v-btn
                    icon="mdi-close"
                    variant="text"
                    size="x-small"
                    title="从最近列表里移除（不会删文件）"
                    @click.stop="onForgetRecent(r.path)"
                  ></v-btn>
                </template>
              </v-list-item>
            </template>
          </v-list>
        </v-menu>
        <button type="button" class="vb-btn primary" title="导出成 MP4 (Ctrl+E)" :disabled="busy" @click="onExport">
          <v-icon icon="mdi-export-variant" size="15"></v-icon> 导出
        </button>
      </div>
    </header>

    <div v-if="busy" class="ve-busy">
      <span class="dot"></span>
      正在导出 {{ Math.round(exporting.percent * 100) }}%（{{ exporting.phase }}{{ exporting.note ? " · " + exporting.note : "" }}）——导出期间不要动时间线
    </div>

    <div class="ve-main">
      <div class="ve-left">
        <nav class="vl-rail">
          <button
            v-for="t in leftTabs"
            :key="t.id"
            type="button"
            class="vl-tab"
            :class="{ on: leftTab === t.id }"
            :title="t.label"
            @click="leftTab = t.id"
          >
            <v-icon :icon="t.icon" size="20"></v-icon>
            <span>{{ t.label }}</span>
          </button>
        </nav>
        <aside class="vl-panel">
          <div class="vl-body">
            <MediaPanel v-if="leftTab === 'media'" />
            <TextPanel v-else-if="leftTab === 'text'" />
            <EffectPanel v-else-if="leftTab === 'effect'" />
            <TransitionPanel v-else-if="leftTab === 'transition'" />
            <SubtitlePanel v-else-if="leftTab === 'subtitle'" />
            <WatermarkPanel v-else-if="leftTab === 'watermark'" />
            <MixerPanel v-else-if="leftTab === 'mixer'" />
            <MulticamPanel v-else />
          </div>
        </aside>
      </div>

      <div class="ve-stage">
        <div class="ve-tabs">
          <div class="vt-list">
            <button
              v-for="t in tabs"
              :key="t.id"
              type="button"
              class="vt-tab"
              :class="{ on: t.id === activeTabId }"
              :title="t.path || '这个标签还没存盘；切标签不会丢，关掉窗口就没了'"
              @click="switchTab(t.id)"
            >
              <img v-if="t.cover" :src="t.cover" class="vt-cover" alt="" />
              <v-icon v-else icon="mdi-movie-open-outline" size="13"></v-icon>
              <span class="vt-name">{{ tabName(t) }}</span>
              <span v-if="tabDirty(t)" class="vt-dot" title="有没保存的改动"></span>
              <span class="vt-close" title="关掉这个标签" @click.stop="closeTab(t.id)">
                <v-icon icon="mdi-close" size="12"></v-icon>
              </span>
            </button>
          </div>
          <button
            type="button"
            class="vt-add"
            :disabled="tabs.length >= MAX_TABS"
            :title="`新开一条空工程标签（最多 ${MAX_TABS} 个）`"
            @click="onNew"
          >
            <v-icon icon="mdi-plus" size="14"></v-icon>
          </button>
          <!-- <span class="vt-hint">标签只在本窗口保留，离开剪辑前记得保存要留的工程</span> -->
        </div>

        <div class="ve-work">
          <section class="ve-center">
            <PreviewStage />
            <PrompterOverlay v-if="prompterOpen" @close="prompterOpen = false" />
          </section>

          <aside class="ve-right">
            <InspectorPanel />
          </aside>
        </div>
      </div>
    </div>

    <footer class="ve-bottom">
      <TimelinePanel />
    </footer>

    <ExportDialog v-model:open="exportOpen" />
    <TemplateDialog v-model:open="templateOpen" @apply="onApplyTemplate" />
    <HighlightDialog v-model:open="highlightOpen" />
    <ShortcutsDialog v-model:open="shortcutsOpen" />
    <HistoryDialog v-model:open="historyOpen" @restore="onRestoreVersion" />
  </div>
</template>

<style scoped>
.video-editor {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: #191922;
  color: #e8e8f0;
}
.video-editor.busy {
  cursor: progress;
}

/* ------------------------------------------------------------ 顶栏 */
.ve-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  row-gap: 6px;
  flex: 0 0 auto;
  flex-wrap: wrap;
  padding: 7px 12px;
  border-bottom: 1px solid #333344;
  background: #232330;
}

/* ------------------------------------------------------------ 多工程标签 */
.ve-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  padding: 4px 10px;
  border-bottom: 1px solid #333344;
  background: #232330;
}
.vt-list {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.vt-list::-webkit-scrollbar {
  display: none;
}
.vt-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  max-width: 200px;
  padding: 3px 5px 3px 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.vt-tab:hover {
  border-color: #7b42f5;
  background: #2f2f40;
  color: #e8e8f0;
}
.vt-tab.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.16);
  color: #f1ecff;
}
.vt-cover {
  flex: 0 0 auto;
  width: 24px;
  height: 15px;
  border-radius: 3px;
  object-fit: cover;
}
.vt-name {
  max-width: 118px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.vt-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ffd166;
}
.vt-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  border-radius: 4px;
  color: #7d7d94;
  opacity: 0;
}
.vt-tab:hover .vt-close,
.vt-tab.on .vt-close {
  opacity: 1;
}
.vt-close:hover {
  background: rgba(229, 78, 94, 0.18);
  color: #ffb3ba;
}
.vt-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border: 1px dashed #3a3a4a;
  border-radius: 6px;
  background: transparent;
  color: #8b8ba2;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.vt-add:hover:not(:disabled) {
  border-color: #7b42f5;
  background: #2f2f40;
  color: #fff;
}
.vt-add:disabled {
  opacity: 0.4;
  cursor: default;
}
.vt-hint {
  margin-left: auto;
  font-size: 10px;
  color: #777788;
  white-space: nowrap;
}
.vr-cover {
  width: 34px;
  height: 22px;
  margin-right: 10px;
  border-radius: 4px;
  object-fit: cover;
}
@media (max-width: 1200px) {
  .vt-hint {
    display: none;
  }
}

.vb-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 150px;
  min-width: 160px;
  max-width: 320px;
}
.vb-name {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #e8e8f0;
  font-size: 13px;
  font-family: inherit;
  transition: background 0.2s ease, border-color 0.2s ease;
}
.vb-name:hover {
  border-color: #333344;
  background: #2b2b38;
}
.vb-name:focus {
  outline: none;
  border-color: #7b42f5;
  background: #2b2b38;
}
.vb-dirty,
.vb-saved {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 6px;
  white-space: nowrap;
}
.vb-dirty {
  background: rgba(255, 209, 102, 0.14);
  color: #ffd166;
}
.vb-saved {
  background: rgba(95, 191, 139, 0.14);
  color: #9be6b6;
}

.vb-transport {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  padding: 0 10px;
  border-left: 1px solid #333344;
  border-right: 1px solid #333344;
}
.vb-time {
  margin-left: 8px;
  padding: 2px 6px;
  border-radius: 6px;
  background: #2b2b38;
  font-size: 11px;
  color: #c9c9dc;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.vb-total {
  color: #777788;
}
.vb-rate {
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 6px;
  background: rgba(123, 66, 245, 0.2);
  color: #e2d8ff;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.vb-rate.rev {
  background: rgba(229, 78, 94, 0.18);
  color: #ffb3ba;
}
.vb-quality {
  display: inline-flex;
  border: 1px solid #333344;
  border-radius: 6px;
  overflow: hidden;
}
.vb-q {
  height: 25px;
  padding: 0 6px;
  border: none;
  background: #2b2b38;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
  transition: background 0.2s ease, color 0.2s ease;
}
.vb-q + .vb-q {
  border-left: 1px solid #333344;
}
.vb-q:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.vb-q.on {
  background: rgba(123, 66, 245, 0.22);
  color: #e6dbff;
  box-shadow: inset 0 -2px 0 #7b42f5;
}
.vb-q-pct {
  margin-left: 2px;
  color: #c9b4ff;
  font-variant-numeric: tabular-nums;
}
.q-menu {
  min-width: 300px;
  max-width: 380px;
}
.q-title {
  display: flex;
  align-items: center;
  gap: 8px;
}
.q-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.q-status {
  flex: 0 0 auto;
  margin-left: auto;
  font-size: 10px;
  color: #9a9ab0;
  font-variant-numeric: tabular-nums;
}
.q-status.running {
  color: #ffd166;
}
.q-status.done {
  color: #9be6b6;
}
.q-status.failed {
  color: #ff9db1;
}
.q-sub {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.q-cover-err {
  color: #e57c86;
}

.vb-right {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex: 0 0 auto;
}
.vb-vol {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.vb-volrange {
  width: 62px;
  height: 4px;
  accent-color: #7b42f5;
  cursor: pointer;
}
.vb-sep {
  width: 1px;
  height: 18px;
  background: #333344;
  margin: 0 4px;
}
.vb-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 27px;
  padding: 0 7px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.vb-btn:hover:not(:disabled) {
  background: #2f2f40;
  border-color: #4a4a5e;
  color: #e8e8f0;
}
/* 播放控制组：hover 时统一向品牌紫靠拢，和播放态的紫色高亮呼应 */
.vb-transport .vb-btn:hover:not(:disabled) {
  border-color: #7b42f5;
  color: #fff;
}
.vb-btn:disabled {
  opacity: 0.38;
  cursor: not-allowed;
}
.vb-btn.on {
  background: rgba(123, 66, 245, 0.18);
  border-color: #7b42f5;
  color: #ede7ff;
}
.vb-btn.play {
  width: 34px;
  justify-content: center;
}
.vb-btn.play.playing {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.22);
}
.vb-btn.play:hover:not(:disabled) {
  border-color: #8c5cff;
  color: #fff;
}
.vb-btn.play.playing:hover:not(:disabled) {
  background: #8c5cff;
}
.vb-btn.primary {
  background: #7b42f5;
  border-color: #7b42f5;
  color: #fff;
}
.vb-btn.primary:hover:not(:disabled) {
  background: #8c5cff;
  border-color: #8c5cff;
}
/* 模板 / 提词 / 成片 / 工程：保持按钮尺寸，改成下划线式标签的视觉反馈 */
.vb-btn.vb-tab {
  position: relative;
  border-color: transparent;
  background: transparent;
  color: #9999aa;
}
.vb-btn.vb-tab:hover:not(:disabled) {
  border-color: transparent;
  background: #2f2f40;
  color: #e8e8f0;
}
.vb-btn.vb-tab.on {
  border-color: transparent;
  background: transparent;
  color: #f1ecff;
}
.vb-btn.vb-tab.on::after {
  content: "";
  position: absolute;
  left: 7px;
  right: 7px;
  bottom: -1px;
  height: 2px;
  border-radius: 2px;
  background: #7b42f5;
}
.vb-caret {
  opacity: 0.7;
}
/* 「工程」下拉：菜单项按两行排（标题 + 一句说明），点起来不费眼 */
.vb-menu {
  min-width: 252px;
  padding: 5px !important;
  background: #232330 !important;
  color: #e8e8f0;
  border: 1px solid #333344;
}
:deep(.vb-menu .v-list-item) {
  border-radius: 6px;
  padding-inline: 10px;
  transition: background 0.2s ease;
}
:deep(.vb-menu .v-list-item-title) {
  font-size: 13px;
  color: #e8e8f0;
}
:deep(.vb-menu .v-list-item-subtitle) {
  font-size: 11px;
  color: #9999aa;
  opacity: 1;
}
:deep(.vb-menu .v-list-item:hover > .v-list-item__overlay) {
  opacity: 0.08;
}
:deep(.vb-menu .v-icon) {
  color: #9999aa;
  opacity: 1;
}
:deep(.vb-menu .v-divider) {
  border-color: #333344;
  opacity: 1;
}

.ve-busy {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  padding: 6px 12px;
  background: #2e2a1c;
  color: #ffe6a8;
  font-size: 12px;
  border-bottom: 1px solid #4a3d16;
}
.ve-busy .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ffd166;
  animation: pulse 1s ease-in-out infinite;
}
@keyframes pulse {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}

/* ------------------------------------------------------------ 三栏 */
.ve-main {
  display: flex;
  flex: 1;
  min-height: 0;
}
/* 左栏顶到工具栏下面：工程标签只占预览与属性栏上方那一行，紧挨着配置右边 */
.ve-stage {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.ve-work {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.ve-left {
  display: flex;
  /* 必须给死宽度：flex-basis auto 时内容里的长路径会把左栏撑到全宽，中间预览被挤成 0×0 */
  flex: 0 0 320px;
  width: 320px;
  min-width: 0;
  border-right: 1px solid #333344;
  background: #191922;
}
.vl-rail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 0 0 56px;
  padding: 6px 0 8px;
  border-right: 1px solid #333344;
  background: #232330;
  /* 窗口矮到 600 时五颗标签刚好差十几px：允许竖滚，别把「字幕」裁掉 */
  overflow-y: auto;
  scrollbar-width: none;
}
.vl-rail::-webkit-scrollbar {
  width: 0;
}
.vl-tab {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 7px 2px 6px;
  border: none;
  border-left: 2px solid transparent;
  background: transparent;
  color: #9999aa;
  font-size: 10.5px;
  cursor: pointer;
  transition: color 0.2s ease, background 0.2s ease;
}
.vl-tab:hover {
  color: #e8e8f0;
  background: rgba(123, 66, 245, 0.14);
}
.vl-tab.on {
  color: #fff;
  border-left-color: #7b42f5;
  background: #7b42f5;
}
.vl-panel {
  display: flex;
  flex-direction: column;
  flex: 0 0 264px;
  min-width: 0;
}
.vl-body {
  flex: 1;
  min-height: 0;
}
.ve-center {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
}
.ve-right {
  flex: 0 0 288px;
  min-width: 0;
  min-height: 0;
}
.ve-bottom {
  flex: 0 0 268px;
  min-height: 0;
  display: flex;
}
.ve-bottom > * {
  flex: 1;
  min-width: 0;
}

/* 窗口窄的时候先把面板与属性栏收窄，别把预览挤没。
   剪辑这一屏已经不挂左侧任务栏，viewport 宽度就是编辑区宽度，媒体查询够用。 */
@media (max-width: 1180px) {
  .ve-left { flex-basis: 294px; width: 294px; }
  .vl-panel { flex-basis: 238px; }
  .ve-right { flex-basis: 252px; }
  .vb-left { max-width: 270px; }
}
@media (max-width: 1000px) {
  /* 先收「回开头/跳结尾」：Home / End 一样能用 */
  .vb-jump { display: none; }
  .ve-left { flex-basis: 282px; width: 282px; }
  .vl-panel { flex-basis: 226px; }
  .ve-right { flex-basis: 240px; }
  .vb-left { max-width: 250px; }
}
@media (max-width: 860px) {
  /* 时间码只留当前时间，总长放进悬停提示 */
  .vb-total { display: none; }
  .ve-left { flex-basis: 270px; width: 270px; }
  .vl-panel { flex-basis: 214px; }
  .ve-right { flex-basis: 226px; }
  .vb-left { max-width: 230px; }
}
@media (max-width: 740px) {
  .vb-loop { display: none; }
  .ve-left { flex-basis: 262px; width: 262px; }
  .vl-panel { flex-basis: 206px; }
  .ve-right { flex-basis: 214px; }
  .vb-left { max-width: 210px; }
}
/* 窗口矮的时候把时间线收一些，给预览留高度（壳默认只有 600 高） */
@media (max-height: 720px) {
  .ve-bottom { flex-basis: 228px; }
}
@media (max-height: 620px) {
  .ve-bottom { flex-basis: 196px; }
}
</style>

<style>
/* 这一屏整屏深色，但外层文档在浅色系统下是白底：滚动条槽留透明时会透出白底，
   在最右边缘留下一条几毫米的白边。面板自己的滚动条刷成 #191922（属性栏与时间线同色），
   Vuetify 给 html 加的常驻文档滚动条槽也一样——它不在 .video-editor 里，只能用 :has 认屏。 */
.video-editor ::-webkit-scrollbar-track,
.video-editor ::-webkit-scrollbar-corner,
html:has(.video-editor)::-webkit-scrollbar-track,
html:has(.video-editor)::-webkit-scrollbar-corner {
  background: #191922;
}
html:has(.video-editor) {
  background: #191922;
}
</style>
