/**
 * 源监视器（素材预览）的共享状态。
 *
 * 这里只放「开没开、在看哪个素材、键盘焦点在谁身上」这三件事：
 * 素材面板双击/右键把素材指过来，index.vue 按 open 决定要不要在预览区旁边挂一块。
 * 播放本身留在 SourceMonitor.vue 里，不碰节目监视器用的播放引擎。
 */
import { reactive } from "vue";

export const sourceMonitor = reactive({
  open: false,
  assetId: "",
  /**
   * 键盘焦点：鼠标在源监视器上、或刚点过它里面的控件时为 true。
   * 这时播放/逐帧/入出点这些键归源监视器，其余工程类快捷键照旧走主界面。
   */
  focused: false,
});

/** 源监视器自己实现的那几个快捷键；主界面按焦点态把动作转过来 */
let commands: Record<string, (() => void) | undefined> = {};

export function openSourceMonitor(assetId: string) {
  if (!assetId) return;
  sourceMonitor.assetId = assetId;
  sourceMonitor.open = true;
  sourceMonitor.focused = true;
}

export function closeSourceMonitor() {
  sourceMonitor.open = false;
  sourceMonitor.focused = false;
}

/** 组件挂载时登记执行体；卸载时清掉，免得快捷键打到已经销毁的组件上 */
export function registerSourceCommands(next: Record<string, (() => void) | undefined>) {
  commands = next;
}

export function clearSourceCommands() {
  commands = {};
}

export function runSourceCommand(id: string) {
  commands[id]?.();
}
