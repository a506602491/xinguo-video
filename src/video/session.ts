/**
 * 剪辑这一屏的会话级状态：播放引擎单例、当前工程文件、脏标记、自动存档。
 *
 * 引擎做成模块级单例而不是组件内 new：预览画布和导出用的是同一批 <video> 元素，
 * 各 new 一个就会把同一个素材解码两遍，导出时预览还在放，画面和进度条会互相抢。
 * 组件卸载时只 dispose 一次（见 index.vue），别在子组件里各自释放。
 */
import { computed, reactive, ref, watch } from "vue";
import { PlaybackEngine } from "./playback/engine";
import { project } from "./project";
import { writeAutosave } from "./projectFile";

export const engine = new PlaybackEngine();

/** 工程文件落盘在哪；空串 = 还没存过（这时「保存」直接走另存为） */
export const projectPath = ref("");

/**
 * 改动计数：工程被碰过就 +1，存盘时记下当时的值，两个数不等就是有未保存的改动。
 * 不拿序列化后的 JSON 比字符串——那份 JSON 每次比对都要重新 stringify 一遍，
 * 拖一下片段就比一次，白烧 CPU。
 */
export const revision = ref(0);
export const savedRevision = ref(-1);

export const dirty = computed(() => savedRevision.value < 0 || revision.value !== savedRevision.value);

/** 自动存档节流：拖动这种一秒改几十次的操作，不该每帧都往 localStorage 写一遍 */
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
let stopWatchingProject: (() => void) | null = null;

export function cancelPendingAutosave() {
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = null;
}

export function startProjectWatch() {
  if (stopWatchingProject) return;
  stopWatchingProject = watch(
    project,
    () => {
      revision.value++;
      if (autosaveTimer) clearTimeout(autosaveTimer);
      autosaveTimer = setTimeout(() => {
        autosaveTimer = null;
        // 已经存过盘、或刚载入的工程已经把改动词数对齐成「已保存」时不必再写：
        // 否则空工程 / 刚打开的工程也会留下一份自动存档，下次进来就弹「上次没剪完」
        if (dirty.value) writeAutosave();
      }, 2000);
    },
    { deep: true }
  );
}

export function stopProjectWatch() {
  stopWatchingProject?.();
  stopWatchingProject = null;
  cancelPendingAutosave();
}

/** 存盘之后调一次：只把保存开始时的改动词数记成「已保存」，保存期间的新改动仍然是脏的 */
export function markSaved(path: string, savedAtRevision = revision.value) {
  projectPath.value = path;
  savedRevision.value = savedAtRevision;
}

/** 读了另一份工程进来（打开 / 恢复存档），脏标记从头算 */
export function markLoaded(path = "", savedAtRevision = revision.value) {
  projectPath.value = path;
  savedRevision.value = savedAtRevision;
}

/** 多工程标签切换：换回那个标签自己的路径与改动词数 */
export function restoreSessionState(path: string, tabRevision: number, tabSavedRevision: number) {
  projectPath.value = path;
  revision.value = tabRevision;
  savedRevision.value = tabSavedRevision;
}

export const projectName = computed(() => project.name || "未命名剪辑");

/** 导出中：整屏禁用编辑与播放，进度条挂在导出弹窗上 */
export const exporting = reactive({ running: false, percent: 0, phase: "", note: "" });

/* ---------------------------------------------------------------- 时间显示 */

const pad = (n: number, w = 2) => String(Math.max(0, Math.floor(n))).padStart(w, "0");

/** 分:秒.帧，帧号按工程帧率换算——剪到某一帧时对帧比对毫秒有用 */
export function timecode(sec: number, fps = project.fps): string {
  const t = Math.max(0, Number(sec) || 0);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const f = Math.floor((t - Math.floor(t)) * fps);
  return `${pad(m)}:${pad(s)}.${pad(f)}`;
}

/** 只到 0.1 秒，属性面板上的时长/淡入淡出用它，比帧号好读 */
export function seconds(sec: number): string {
  return `${Math.max(0, Number(sec) || 0).toFixed(1)} 秒`;
}

export function fileSize(bytes: number): string {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
