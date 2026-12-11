<script setup lang="ts">
/**
 * 无边框窗口的标题栏：拖动区、菜单、窗口控制。
 *
 * 只保留与视频剪辑相关的菜单（窗口大小、缩放、全屏、关于），
 * 原来的会话/模板中心/我的作品等视图入口随对应模块删除。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { getName, getVersion } from "@tauri-apps/api/app";

type MenuEntry =
  | { kind: "sep" }
  | { kind: "item"; label: string; accel?: string; checked?: boolean; action: () => void };
type Menu = { label: string; entries: MenuEntry[] };

// 浏览器里预览页面时没有 Tauri 运行时，此时窗口按钮只做展示。
const inTauri = isTauri();
const appWindow = inTauri ? getCurrentWindow() : null;
const webview = inTauri ? getCurrentWebview() : null;

const title = ref("HaiAi");
const version = ref("");
const maximized = ref(false);
const fullscreen = ref(false);
const zoom = ref(100);
const openMenu = ref(-1);
const showAbout = ref(false);
const notice = ref("");

// 剪辑器是独占整窗的深色界面，标题栏始终跟着走深色，免得顶上多出一条浅色
let noticeTimer = 0;
let unlistenResize: (() => void) | undefined;

function report(text: string) {
  notice.value = text;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (notice.value = ""), 4000);
}

async function guard(label: string, fn: () => Promise<void>) {
  if (!appWindow) {
    report(`${label}需要运行在 Tauri 窗口内`);
    return;
  }
  try {
    await fn();
  } catch (e) {
    report(`${label}失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

function minimize() {
  guard("最小化", () => appWindow!.minimize());
}

function toggleMaximize() {
  guard("最大化切换", () => appWindow!.toggleMaximize());
}

function close() {
  guard("关闭", () => appWindow!.close());
}

function resetSize() {
  closeMenu();
  guard("重置窗口大小", async () => {
    await appWindow!.setSize(new LogicalSize(800, 600));
    await appWindow!.center();
    await refreshWindowState();
  });
}

async function setZoom(percent: number) {
  const next = Math.min(200, Math.max(50, percent));
  if (!webview) {
    report("缩放需要运行在 Tauri 窗口内");
    return;
  }
  try {
    await webview.setZoom(next / 100);
    zoom.value = next;
  } catch (e) {
    report(`缩放失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

function toggleFullscreen() {
  closeMenu();
  guard("全屏切换", async () => {
    await appWindow!.setFullscreen(!fullscreen.value);
    await refreshWindowState();
  });
}

function copySelection() {
  if (!document.execCommand("copy")) report("没有选中的文本可复制");
  closeMenu();
}

function selectAll() {
  document.execCommand("selectAll");
  closeMenu();
}

async function openAbout() {
  closeMenu();
  if (!version.value) {
    version.value = await getVersion().catch(() => "未知");
  }
  showAbout.value = true;
}

const menus = computed<Menu[]>(() => [
  {
    label: "文件",
    entries: [
      { kind: "item", label: "重置窗口大小", action: resetSize },
      { kind: "sep" },
      { kind: "item", label: "退出", accel: "Ctrl+Q", action: close },
    ],
  },
  {
    label: "编辑",
    entries: [
      { kind: "item", label: "复制选中文本", accel: "Ctrl+C", action: copySelection },
      { kind: "item", label: "全选", accel: "Ctrl+A", action: selectAll },
    ],
  },
  {
    label: "视图",
    entries: [
      { kind: "item", label: "放大", accel: "Ctrl++", action: () => setZoom(zoom.value + 10) },
      { kind: "item", label: "缩小", accel: "Ctrl+-", action: () => setZoom(zoom.value - 10) },
      { kind: "item", label: "实际大小", accel: "Ctrl+0", action: () => setZoom(100) },
      { kind: "sep" },
      { kind: "item", label: "全屏", accel: "F11", checked: fullscreen.value, action: toggleFullscreen },
    ],
  },
  {
    label: "帮助",
    entries: [{ kind: "item", label: "关于", action: openAbout }],
  },
]);

function toggleMenu(index: number) {
  openMenu.value = openMenu.value === index ? -1 : index;
}

// 菜单已展开时，划过其它标题即切换，和桌面软件一致。
function hoverMenu(index: number) {
  if (openMenu.value !== -1) openMenu.value = index;
}

function closeMenu() {
  openMenu.value = -1;
}

function onDocumentMousedown(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest(".titlebar")) closeMenu();
}

async function refreshWindowState() {
  if (!appWindow) return;
  maximized.value = await appWindow.isMaximized();
  fullscreen.value = await appWindow.isFullscreen();
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    if (showAbout.value) showAbout.value = false;
    else closeMenu();
    return;
  }
  if (!e.ctrlKey && !e.metaKey) {
    if (e.key === "F11") {
      e.preventDefault();
      toggleFullscreen();
    }
    return;
  }
  const key = e.key.toLowerCase();
  if (key === "q") {
    e.preventDefault();
    close();
  } else if (key === "=" || key === "+") {
    e.preventDefault();
    setZoom(zoom.value + 10);
  } else if (key === "-") {
    e.preventDefault();
    setZoom(zoom.value - 10);
  } else if (key === "0") {
    e.preventDefault();
    setZoom(100);
  }
}

onMounted(async () => {
  document.addEventListener("mousedown", onDocumentMousedown);
  window.addEventListener("keydown", onKeydown);
  if (!appWindow) return;
  title.value = await getName().catch(() => title.value);
  await refreshWindowState();
  unlistenResize = await appWindow.onResized(() => void refreshWindowState());
});

onBeforeUnmount(() => {
  document.removeEventListener("mousedown", onDocumentMousedown);
  window.removeEventListener("keydown", onKeydown);
  unlistenResize?.();
  window.clearTimeout(noticeTimer);
});
</script>

<template>
  <header class="titlebar dark" data-tauri-drag-region="deep">
    <img class="app-icon" src="../assets/logo.png" alt="" />

    <nav class="menus">
      <div v-for="(menu, i) in menus" :key="menu.label" class="menu">
        <button
          type="button"
          class="menu-label"
          :class="{ active: openMenu === i }"
          @click="toggleMenu(i)"
          @mouseenter="hoverMenu(i)"
        >
          {{ menu.label }}
        </button>
        <ul
          v-show="openMenu === i"
          class="dropdown"
          role="menu"
          data-tauri-drag-region="false"
        >
          <template v-for="(entry, j) in menu.entries" :key="j">
            <li v-if="entry.kind === 'sep'" class="sep" role="separator"></li>
            <li v-else>
              <button type="button" role="menuitem" @click="entry.action()">
                <span class="check">{{ entry.checked ? "✓" : "" }}</span>
                <span class="label">{{ entry.label }}</span>
                <span class="accel">{{ entry.accel }}</span>
              </button>
            </li>
          </template>
        </ul>
      </div>
    </nav>

    <span v-if="notice" class="notice">{{ notice }}</span>

    <div class="spacer"></div>

    <div class="controls">
      <button type="button" class="ctrl" title="最小化" @click="minimize">
        <svg viewBox="0 0 10 10" width="10" height="10" shape-rendering="crispEdges">
          <line x1="0" y1="5" x2="10" y2="5" stroke="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        class="ctrl"
        :title="maximized ? '向下还原' : '最大化'"
        @click="toggleMaximize"
      >
        <svg
          v-if="!maximized"
          viewBox="0 0 10 10"
          width="10"
          height="10"
          shape-rendering="crispEdges"
        >
          <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" />
        </svg>
        <svg v-else viewBox="0 0 11 11" width="11" height="11" shape-rendering="crispEdges">
          <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" />
          <path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" fill="none" stroke="currentColor" />
        </svg>
      </button>
      <button type="button" class="ctrl close" title="关闭" @click="close">
        <svg viewBox="0 0 10 10" width="10" height="10" shape-rendering="crispEdges">
          <line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" />
          <line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" />
        </svg>
      </button>
    </div>

    <div
      v-if="showAbout"
      class="about"
      data-tauri-drag-region="false"
      @mousedown.self="showAbout = false"
    >
      <div class="about-card">
        <h2>{{ title }}</h2>
        <p>版本 {{ version || "未知" }}</p>
        <p class="hint">{{ inTauri ? "Tauri 2 + Vue 3" : "浏览器预览，未加载 Tauri 运行时" }}</p>
        <button type="button" class="about-ok" @click="showAbout = false">确定</button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.titlebar {
  display: flex;
  align-items: stretch;
  flex: none;
  height: 40px;
  background: var(--tb-bg);
  color: var(--tb-fg);
  border-bottom: 1px solid var(--tb-border);
  font-size: 13px;
  user-select: none;
}

/* 视频剪辑屏：与编辑区顶栏 .ve-bar 同色，菜单下拉也走同一套变量 */
.titlebar.dark {
  --tb-bg: #1b1b22;
  --tb-fg: #d6d6e0;
  --tb-border: #26262f;
  --tb-hover: rgba(255, 255, 255, 0.1);
  --tb-popover-bg: #26262f;
  --tb-warn: #ff8a80;
}

.app-icon {
  flex: none;
  width: 46px;
  height: 46px;
  margin: auto 8px auto 10px;
}

.menus,
.menu {
  display: flex;
}

.menu {
  position: relative;
}

.menu-label {
  height: 100%;
  padding: 0 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  box-shadow: none;
  cursor: default;
}

.menu-label:hover,
.menu-label.active {
  background: var(--tb-hover);
  border-color: transparent;
}

.dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 40;
  min-width: 200px;
  margin: 0;
  padding: 4px 0;
  list-style: none;
  background: var(--tb-popover-bg);
  color: var(--tb-fg);
  border: 1px solid var(--tb-border);
  border-radius: 6px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.22);
}

.dropdown li button {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 12px 6px 8px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  box-shadow: none;
  cursor: default;
}

.dropdown li button:hover {
  background: var(--tb-hover);
  border-color: transparent;
}

.check {
  flex: none;
  width: 12px;
  text-align: center;
}

.label {
  flex: 1;
  white-space: nowrap;
  text-align: left;
}

.accel {
  font-size: 12px;
  opacity: 0.6;
}

.sep {
  height: 1px;
  margin: 4px 8px;
  background: var(--tb-border);
}

.notice {
  display: flex;
  align-items: center;
  margin-left: 12px;
  color: var(--tb-warn);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
}

.spacer {
  flex: 1;
}

.controls {
  display: flex;
}

.ctrl {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  box-shadow: none;
  cursor: default;
}

.ctrl:hover {
  background: var(--tb-hover);
  border-color: transparent;
}

.ctrl.close:hover {
  background: #c42b1c;
  color: #fff;
}

.about {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
}

.about-card {
  width: 280px;
  padding: 20px 22px;
  background: var(--tb-popover-bg);
  color: var(--tb-fg);
  border: 1px solid var(--tb-border);
  border-radius: 10px;
  text-align: center;
}

.about-card h2 {
  margin: 0 0 8px;
  font-size: 16px;
}

.about-card p {
  margin: 2px 0;
  font-size: 13px;
}

.about-card .hint {
  opacity: 0.65;
}

.about-ok {
  margin-top: 14px;
  padding: 5px 22px;
}
</style>
