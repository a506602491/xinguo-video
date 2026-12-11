<script setup lang="ts">
/**
 * 提词器：浮在预览画面下沿，台词大字往上滚。
 *
 * 只读预览画布上的一层 DOM，不参与合成，所以不会出现在导出的视频里；
 * 录音面板在左边切来切去也不影响它，录配音时可以一边录一边调字号与速度。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { prompter, savePrompter } from "../prompter";

const emit = defineEmits<{ (e: "close"): void }>();

const scrollEl = ref<HTMLElement | null>(null);
const editing = ref(!prompter.text.trim());
const running = ref(false);
const lines = computed(() => prompter.text.split(/\r?\n/));

let raf = 0;
let last = 0;

function tick(now: number) {
  if (!running.value) return;
  if (!last) last = now;
  const dt = Math.min(0.08, (now - last) / 1000);
  last = now;
  const el = scrollEl.value;
  if (el) {
    el.scrollTop += prompter.speed * dt;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) {
      running.value = false;
      return;
    }
  }
  raf = requestAnimationFrame(tick);
}

function start() {
  if (!scrollEl.value) return;
  running.value = true;
  last = 0;
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(tick);
}

function stop() {
  running.value = false;
  cancelAnimationFrame(raf);
}

function reset() {
  stop();
  if (scrollEl.value) scrollEl.value.scrollTop = 0;
}

async function toggleEdit() {
  stop();
  editing.value = !editing.value;
  if (!editing.value) {
    await nextTick();
    reset();
  }
}

function onClose() {
  stop();
  savePrompter();
  emit("close");
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => [prompter.text, prompter.fontSize, prompter.speed, prompter.mirror],
  () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(savePrompter, 400);
  },
);

onBeforeUnmount(() => {
  stop();
  if (saveTimer) clearTimeout(saveTimer);
  savePrompter();
});
</script>

<template>
  <div class="prompt-panel">
    <div class="pp-head">
      <span class="pp-title">
        <v-icon icon="mdi-text-box-outline" size="14"></v-icon>
        提词器
      </span>
      <div class="pp-group">
        <button
          type="button"
          class="pp-mini"
          title="字号减小"
          @click="prompter.fontSize = Math.max(18, prompter.fontSize - 2)"
        >
          A−
        </button>
        <button
          type="button"
          class="pp-mini"
          title="字号增大"
          @click="prompter.fontSize = Math.min(72, prompter.fontSize + 2)"
        >
          A＋
        </button>
      </div>
      <label class="pp-speed" title="滚动速度（像素/秒）">
        速度
        <input v-model.number="prompter.speed" type="range" min="8" max="200" step="2" />
        <span>{{ prompter.speed }}</span>
      </label>
      <button type="button" class="pp-btn" :class="{ on: editing }" @click="toggleEdit">
        {{ editing ? "完成编辑" : "编辑台词" }}
      </button>
      <button v-if="!editing" type="button" class="pp-btn primary" @click="running ? stop() : start()">
        {{ running ? "暂停" : "滚动" }}
      </button>
      <button v-if="!editing" type="button" class="pp-btn" title="把台词拉回开头" @click="reset">回到开头</button>
      <button
        type="button"
        class="pp-btn"
        :class="{ on: prompter.mirror }"
        title="镜像显示：给带分光镜的实体提词器用"
        @click="prompter.mirror = !prompter.mirror"
      >
        镜像
      </button>
      <button type="button" class="pp-btn pp-close" title="收起提词器" @click="onClose">
        <v-icon icon="mdi-close" size="13"></v-icon>
      </button>
    </div>

    <textarea
      v-if="editing"
      v-model="prompter.text"
      class="pp-edit"
      placeholder="把要念的台词粘进来，一行一句；写好后点「完成编辑」再点「滚动」"
    ></textarea>
    <div v-else class="pp-frame">
      <div ref="scrollEl" class="pp-scroll" :class="{ mirrored: prompter.mirror }" :style="{ fontSize: `${prompter.fontSize}px` }">
        <p v-if="!prompter.text.trim()" class="pp-blank">还没有台词，点上面的「编辑台词」把内容粘进来。</p>
        <p v-for="(line, i) in lines" v-else :key="i" class="pp-line">{{ line || " " }}</p>
      </div>
      <span class="pp-guide"></span>
    </div>
  </div>
</template>

<style scoped>
.prompt-panel {
  position: absolute;
  left: 50%;
  bottom: 14px;
  z-index: 8;
  display: flex;
  flex-direction: column;
  width: min(760px, calc(100% - 28px));
  max-height: calc(100% - 28px);
  transform: translateX(-50%);
  border: 1px solid rgba(120, 140, 200, 0.35);
  border-radius: 10px;
  background: rgba(12, 12, 18, 0.82);
  box-shadow: 0 10px 34px rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(6px);
  overflow: hidden;
}
.pp-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 6px 8px;
  border-bottom: 1px solid rgba(120, 140, 200, 0.22);
  background: rgba(24, 26, 38, 0.9);
}
.pp-title {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-right: 2px;
  color: #cfd7ff;
  font-size: 11px;
  white-space: nowrap;
}
.pp-group {
  display: inline-flex;
  gap: 2px;
}
.pp-mini {
  padding: 2px 6px;
  border: 1px solid #33354a;
  border-radius: 4px;
  background: #1f2130;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.pp-mini:hover {
  border-color: #4a67b4;
  color: #fff;
}
.pp-speed {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #8f93ad;
  font-size: 10px;
  white-space: nowrap;
}
.pp-speed input {
  width: 76px;
  accent-color: #6f8fe8;
}
.pp-speed span {
  min-width: 20px;
  color: #b9c3e6;
  font-variant-numeric: tabular-nums;
}
.pp-btn {
  padding: 2px 8px;
  border: 1px solid #33354a;
  border-radius: 5px;
  background: #1f2130;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.pp-btn:hover {
  border-color: #4a67b4;
  color: #fff;
}
.pp-btn.on {
  border-color: #6f8fe8;
  background: #2a3352;
  color: #eef2ff;
}
.pp-btn.primary {
  border-color: #4a67b4;
  background: #3c5bb0;
  color: #fff;
}
.pp-close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
}
.pp-edit {
  flex: 1;
  min-height: 150px;
  max-height: 40vh;
  padding: 10px 12px;
  border: none;
  background: rgba(10, 10, 15, 0.6);
  color: #e8e8f4;
  font-size: 13px;
  line-height: 1.7;
  resize: vertical;
  outline: none;
}
.pp-frame {
  position: relative;
  flex: 1;
  min-height: 140px;
  max-height: 44vh;
  overflow: hidden;
}
.pp-scroll {
  height: 100%;
  max-height: 44vh;
  overflow-y: auto;
  padding: 56px 18px 45%;
  scrollbar-width: thin;
  color: #fff;
  font-weight: 600;
  line-height: 1.45;
  text-align: center;
  text-shadow: 0 2px 8px rgba(0, 0, 0, 0.85);
}
.pp-scroll.mirrored {
  transform: scaleX(-1);
}
.pp-line {
  margin: 0 0 0.35em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.pp-blank {
  margin: 0;
  color: #9aa0bf;
  font-size: 14px;
  font-weight: 500;
}
.pp-guide {
  position: absolute;
  left: 12%;
  right: 12%;
  top: 34%;
  height: 1px;
  background: linear-gradient(90deg, transparent, rgba(255, 209, 102, 0.55), transparent);
  pointer-events: none;
}
</style>
