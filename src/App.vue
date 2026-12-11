<script setup lang="ts">
/**
 * 壳层只保留视频剪辑：顶栏 + 剪辑器 + 全局弹窗。
 * 打开应用直接进剪辑器，中间不再经过常用工具目录页。
 */
import AppTitlebar from "./components/AppTitlebar.vue";
import VideoEditorView from "./video/index.vue";
import AlertToast from "./components/AlertToast.vue";
import ConfirmDialog from "./components/ConfirmDialog.vue";
</script>

<template>
  <AppTitlebar />
  <div class="workbench">
    <VideoEditorView />
  </div>
  <ConfirmDialog />
  <AlertToast />
</template>

<style>
:root {
  --tb-bg: #f0f0f0;
  --tb-fg: #1a1a1a;
  --tb-border: #d8d8d8;
  --tb-hover: rgba(0, 0, 0, 0.08);
  --tb-popover-bg: #ffffff;
  --tb-warn: #b3261e;

  --bg: #ffffff;
  --panel-bg: #f7f7f8;
  --panel-border: #e5e5e9;
  --card-bg: #ffffff;
  --fg: #1f1f23;
  --muted: #6b6b73;
  --hover: rgba(0, 0, 0, 0.05);
  --active: rgba(79, 110, 247, 0.12);
  --accent: #4f6ef7;
  --accent-soft: #eef1fe;
  --accent-line: #c4ccfa;

  font-family: Inter, "Segoe UI", "Microsoft YaHei", Avenir, Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  color: var(--fg);
  background-color: var(--bg);

  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  -webkit-text-size-adjust: 100%;
}

html,
body,
#app {
  height: 100%;
  margin: 0;
}

#app {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 滚动条：WebView2 默认是白底灰条，在深色外壳右边缘很扎眼。
   只改伪元素颜色，不写 scrollbar-width / scrollbar-color——各处已有的
   「隐藏 / 细条」自定义样式选择器更具体，仍然优先。 */
::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

::-webkit-scrollbar-thumb {
  background: rgba(120, 120, 140, 0.35);
  border-radius: 4px;
}

::-webkit-scrollbar-thumb:hover {
  background: rgba(140, 140, 165, 0.55);
}

::-webkit-scrollbar-corner {
  background: transparent;
}

button,
textarea,
input {
  font: inherit;
  color: inherit;
}

@media (prefers-color-scheme: dark) {
  :root {
    --tb-bg: #2b2b2b;
    --tb-fg: #f2f2f2;
    --tb-border: #3d3d3d;
    --tb-hover: rgba(255, 255, 255, 0.12);
    --tb-popover-bg: #333336;
    --tb-warn: #ff8a80;

    --bg: #1f2023;
    --panel-bg: #26272b;
    --panel-border: #3a3b41;
    --card-bg: #2d2e33;
    --fg: #e8e8ea;
    --muted: #9a9aa3;
    --hover: rgba(255, 255, 255, 0.08);
    --active: rgba(120, 145, 255, 0.2);
    --accent: #7c96ff;
    --accent-soft: #2b3040;
    --accent-line: #46506e;
  }
}
</style>

<style scoped>
.workbench {
  display: flex;
  flex: 1;
  min-height: 0;
}
</style>
