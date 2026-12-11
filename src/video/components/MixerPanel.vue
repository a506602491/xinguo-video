<script setup lang="ts">
/**
 * 音频混合器：每条非文字轨一行，推子（0~2 倍）、声像（左右）、静音/独奏、实时电平。
 *
 * 电平和导出走的是同一路信号：预览里每条出声的元素接一颗 AnalyserNode，
 * 每 90ms 取 RMS 画表；关掉面板就断开采样，不白烧 CPU。
 * 声像用 StereoPanner，导出侧用等功率 pan 滤镜，两边是同一条 cos/sin 曲线。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { captureOnce, commitCapture, mutate, project, ui } from "../project";
import { defaultAudioFx, normalizeAudioFx } from "../audio/chain";
import { engine } from "../session";
import type { AudioProcessing, Track } from "../types";

const rows = computed(() => project.tracks.filter((t) => t.kind !== "text"));
const levels = ref<Record<string, number>>({});
/** 每轨的「音频处理」抽屉开合；不影响原有布局分区，只在行内展开 */
const openFx = ref<Record<string, boolean>>({});
let timer: ReturnType<typeof setInterval> | null = null;
let commitTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleCommit() {
  if (commitTimer) clearTimeout(commitTimer);
  commitTimer = setTimeout(() => {
    commitTimer = null;
    commitCapture();
  }, 700);
}

function edit(track: Track, patch: Partial<Pick<Track, "volume" | "pan">>) {
  captureOnce();
  if (patch.volume !== undefined) track.volume = Math.max(0, Math.min(2, patch.volume));
  if (patch.pan !== undefined) track.pan = Math.max(-1, Math.min(1, patch.pan));
  scheduleCommit();
}

/** 轨道级处理参数：走和工程保存同一套归一化，越界值不会写进工程 */
function editFx(track: Track, patch: Partial<AudioProcessing>) {
  captureOnce();
  if (!track.audioFx) track.audioFx = defaultAudioFx();
  Object.assign(track.audioFx, normalizeAudioFx({ ...track.audioFx, ...patch }));
  scheduleCommit();
}

function resetFx(track: Track) {
  mutate(() => {
    track.audioFx = defaultAudioFx();
  });
}

function toggleFxOpen(id: string) {
  openFx.value = { ...openFx.value, [id]: !openFx.value[id] };
}

/** 有任一处理开启时在轨道头上点一个紫点，收起抽屉也能看见 */
function fxOn(track: Track): boolean {
  const fx = track.audioFx;
  if (!fx) return false;
  return (
    fx.denoise > 0.001 ||
    fx.normalize ||
    fx.compOn ||
    fx.eq !== "none" ||
    Math.abs(fx.eqLow) > 0.05 ||
    Math.abs(fx.eqMid) > 0.05 ||
    Math.abs(fx.eqHigh) > 0.05
  );
}

function fx(track: Track): AudioProcessing {
  return track.audioFx ?? defaultAudioFx();
}

function toggleMute(track: Track) {
  mutate(() => {
    track.muted = !track.muted;
  });
}

function toggleSolo(track: Track) {
  mutate(() => {
    track.solo = !track.solo;
  });
}

function reset(track: Track) {
  mutate(() => {
    track.volume = 1;
    track.pan = 0;
  });
}

/** 电平条取最近一帧的最大值；没有 analyser（没在播）就归零 */
function levelOf(id: string): number {
  return Math.max(0, Math.min(1, levels.value[id] ?? 0));
}

function label(track: Track): string {
  return track.name || (track.kind === "audio" ? "音频轨" : "画面轨");
}

function dbText(v: number): string {
  if (v <= 0.0001) return "−∞ dB";
  const db = 20 * Math.log10(v);
  return `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
}

function panText(v: number): string {
  if (Math.abs(v) < 0.02) return "C";
  return v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`;
}

function signedDb(v: number): string {
  return `${v > 0 ? "+" : ""}${v.toFixed(1)}`;
}

function tick() {
  levels.value = engine.trackLevels();
}

onMounted(() => {
  engine.setMetering(true);
  // 新建 analyser 要重新接一遍链路：seek 一下让 applyAudio 立刻跑一次
  engine.seek(ui.playhead);
  timer = setInterval(tick, 90);
});

onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  timer = null;
  engine.setMetering(false);
  if (commitTimer) {
    clearTimeout(commitTimer);
    commitTimer = null;
    commitCapture();
  }
});
</script>

<template>
  <div class="mx-panel">
    <div class="mx-head">
      <span class="mx-title">音频混合器</span>
      <span class="mx-sub">推子 / 声像 / 处理 / 电平</span>
    </div>

    <div v-if="!rows.length" class="mx-empty">还没有音频或画面轨</div>

    <div v-for="t in rows" :key="t.id" class="mx-row" :class="{ muted: t.muted, solo: t.solo }">
      <div class="mx-top">
        <button
          type="button"
          class="mx-name"
          :title="`${label(t)}：点一下把推子和声像归位`"
          @click="reset(t)"
        >
          {{ label(t) }}
        </button>
        <span class="mx-kind">{{ t.kind === "audio" ? "音频" : "画面" }}</span>
        <span v-if="fxOn(t)" class="mx-fx-dot" title="已启用音频处理"></span>
        <button
          type="button"
          class="mx-tag"
          :class="{ on: t.muted }"
          title="静音"
          @click="toggleMute(t)"
        >
          M
        </button>
        <button
          type="button"
          class="mx-tag solo-tag"
          :class="{ on: t.solo }"
          title="独奏：其它顶层轨全部静音"
          @click="toggleSolo(t)"
        >
          S
        </button>
      </div>

      <div class="mx-meter" :title="`峰值 ${Math.round(levelOf(t.id) * 100)}%`">
        <span class="mx-meter-fill" :style="{ width: `${levelOf(t.id) * 100}%` }"></span>
      </div>

      <div class="mx-line">
        <span class="mx-label">音量</span>
        <input
          class="mx-slider"
          type="range"
          min="0"
          max="2"
          step="0.01"
          :value="t.volume"
          :disabled="t.muted"
          @pointerdown="captureOnce()"
          @input="edit(t, { volume: Number(($event.target as HTMLInputElement).value) })"
          @change="commitCapture()"
        />
        <span class="mx-val">{{ dbText(t.volume) }}</span>
      </div>

      <div class="mx-line">
        <span class="mx-label">声像</span>
        <input
          class="mx-slider"
          type="range"
          min="-1"
          max="1"
          step="0.05"
          :value="t.pan"
          @pointerdown="captureOnce()"
          @input="edit(t, { pan: Number(($event.target as HTMLInputElement).value) })"
          @change="commitCapture()"
        />
        <span class="mx-val">{{ panText(t.pan) }}</span>
      </div>

      <button
        type="button"
        class="mx-fx-toggle"
        :class="{ on: fxOn(t) }"
        @click="toggleFxOpen(t.id)"
      >
        <span>音频处理</span>
        <span class="mx-fx-state">{{ fxOn(t) ? "已启用" : "未启用" }}</span>
        <span class="mx-chevron" :class="{ open: openFx[t.id] }">›</span>
      </button>

      <div v-if="openFx[t.id]" class="mx-fx">
        <div class="mx-line">
          <span class="mx-label">降噪</span>
          <input
            class="mx-slider"
            type="range"
            min="0"
            max="1"
            step="0.01"
            :value="fx(t).denoise"
            @pointerdown="captureOnce()"
            @input="editFx(t, { denoise: Number(($event.target as HTMLInputElement).value) })"
            @change="commitCapture()"
          />
          <span class="mx-val">{{ Math.round(fx(t).denoise * 100) }}%</span>
        </div>

        <div class="mx-line">
          <span class="mx-label">低频</span>
          <input
            class="mx-slider"
            type="range"
            min="-12"
            max="12"
            step="0.5"
            :value="fx(t).eqLow"
            @pointerdown="captureOnce()"
            @input="editFx(t, { eqLow: Number(($event.target as HTMLInputElement).value) })"
            @change="commitCapture()"
          />
          <span class="mx-val">{{ signedDb(fx(t).eqLow) }} dB</span>
        </div>

        <div class="mx-line">
          <span class="mx-label">中频</span>
          <input
            class="mx-slider"
            type="range"
            min="-12"
            max="12"
            step="0.5"
            :value="fx(t).eqMid"
            @pointerdown="captureOnce()"
            @input="editFx(t, { eqMid: Number(($event.target as HTMLInputElement).value) })"
            @change="commitCapture()"
          />
          <span class="mx-val">{{ signedDb(fx(t).eqMid) }} dB</span>
        </div>

        <div class="mx-line">
          <span class="mx-label">高频</span>
          <input
            class="mx-slider"
            type="range"
            min="-12"
            max="12"
            step="0.5"
            :value="fx(t).eqHigh"
            @pointerdown="captureOnce()"
            @input="editFx(t, { eqHigh: Number(($event.target as HTMLInputElement).value) })"
            @change="commitCapture()"
          />
          <span class="mx-val">{{ signedDb(fx(t).eqHigh) }} dB</span>
        </div>

        <div class="mx-fx-row">
          <button
            type="button"
            class="mx-toggle"
            :class="{ on: fx(t).compOn }"
            title="压缩器；开启后自动挂限幅保护峰值"
            @click="editFx(t, { compOn: !fx(t).compOn })"
          >
            压缩 / 限幅
          </button>
          <button
            type="button"
            class="mx-toggle"
            :class="{ on: fx(t).normalize }"
            title="响度归一化：预览为自动增益近似，导出为 loudnorm"
            @click="editFx(t, { normalize: !fx(t).normalize })"
          >
            响度归一化
          </button>
          <button type="button" class="mx-fx-reset" title="恢复这一轨的处理参数" @click="resetFx(t)">
            复位
          </button>
        </div>

        <div v-if="fx(t).normalize" class="mx-line">
          <span class="mx-label">目标</span>
          <input
            class="mx-slider"
            type="range"
            min="-24"
            max="-9"
            step="1"
            :value="fx(t).normalizeTarget"
            @pointerdown="captureOnce()"
            @input="editFx(t, { normalizeTarget: Number(($event.target as HTMLInputElement).value) })"
            @change="commitCapture()"
          />
          <span class="mx-val">{{ fx(t).normalizeTarget.toFixed(0) }} LUFS</span>
        </div>

        <div v-if="fx(t).compOn" class="mx-fx-grid">
          <div class="mx-line">
            <span class="mx-label">阈值</span>
            <input
              class="mx-slider"
              type="range"
              min="-60"
              max="0"
              step="1"
              :value="fx(t).compThreshold"
              @pointerdown="captureOnce()"
              @input="editFx(t, { compThreshold: Number(($event.target as HTMLInputElement).value) })"
              @change="commitCapture()"
            />
            <span class="mx-val">{{ fx(t).compThreshold.toFixed(0) }} dB</span>
          </div>
          <div class="mx-line">
            <span class="mx-label">比率</span>
            <input
              class="mx-slider"
              type="range"
              min="1"
              max="20"
              step="0.5"
              :value="fx(t).compRatio"
              @pointerdown="captureOnce()"
              @input="editFx(t, { compRatio: Number(($event.target as HTMLInputElement).value) })"
              @change="commitCapture()"
            />
            <span class="mx-val">{{ fx(t).compRatio.toFixed(1) }}:1</span>
          </div>
          <div class="mx-line">
            <span class="mx-label">启动</span>
            <input
              class="mx-slider"
              type="range"
              min="1"
              max="200"
              step="1"
              :value="fx(t).compAttack"
              @pointerdown="captureOnce()"
              @input="editFx(t, { compAttack: Number(($event.target as HTMLInputElement).value) })"
              @change="commitCapture()"
            />
            <span class="mx-val">{{ fx(t).compAttack.toFixed(0) }} ms</span>
          </div>
          <div class="mx-line">
            <span class="mx-label">释放</span>
            <input
              class="mx-slider"
              type="range"
              min="10"
              max="1000"
              step="5"
              :value="fx(t).compRelease"
              @pointerdown="captureOnce()"
              @input="editFx(t, { compRelease: Number(($event.target as HTMLInputElement).value) })"
              @change="commitCapture()"
            />
            <span class="mx-val">{{ fx(t).compRelease.toFixed(0) }} ms</span>
          </div>
        </div>

        <p class="mx-hint">
          参数随工程保存，作用于这一轨的所有片段；与片段自身的 EQ/压缩串接，不覆盖淡入淡出、音量包络与闪避。
          降噪与响度归一化在预览里为近似链路（门限/自动增益），导出用 afftdn / loudnorm。
        </p>
      </div>
    </div>

    <p class="mx-foot">电平取自预览实际出声的那一路；导出时按同样的音量、声像与处理链重新混。</p>
  </div>
</template>

<style scoped>
.mx-panel {
  height: 100%;
  overflow-y: auto;
  padding: 10px;
  color: #cfcede;
  font-size: 11px;
}
.mx-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 8px;
}
.mx-title {
  font-size: 12px;
  font-weight: 600;
}
.mx-sub {
  font-size: 10px;
  color: #7b7b93;
}
.mx-empty {
  padding: 24px 6px;
  text-align: center;
  color: #7b7b93;
  font-size: 11px;
}
.mx-row {
  border: 1px solid #26262f;
  border-radius: 7px;
  padding: 7px 8px 8px;
  margin-bottom: 7px;
  background: #1b1b22;
}
.mx-row.muted {
  opacity: 0.62;
}
.mx-row.solo {
  border-color: #7b42f5;
}
.mx-top {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.mx-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  border: none;
  background: transparent;
  color: #e2e1ee;
  font-size: 11px;
  cursor: pointer;
}
.mx-name:hover {
  color: #fff;
  text-decoration: underline dotted;
}
.mx-kind {
  font-size: 9px;
  color: #6f6f88;
  border: 1px solid #2e2e39;
  border-radius: 3px;
  padding: 0 4px;
}
.mx-fx-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: #7b42f5;
  box-shadow: 0 0 5px rgba(123, 66, 245, 0.75);
}
.mx-tag {
  width: 20px;
  height: 18px;
  border: 1px solid #33334a;
  border-radius: 4px;
  background: #21212a;
  color: #8b8ba2;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
}
.mx-tag.on {
  background: #5a2740;
  border-color: #a04468;
  color: #ffd9e4;
}
.mx-tag.solo-tag.on {
  background: #4a4120;
  border-color: #b4963a;
  color: #fff1b8;
}
.mx-meter {
  height: 5px;
  border-radius: 3px;
  background: #141419;
  overflow: hidden;
  margin-bottom: 6px;
}
.mx-meter-fill {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #3fa46b 0%, #9ad04a 62%, #e0b43a 82%, #d45050 100%);
  transition: width 90ms linear;
}
.mx-line {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 4px;
}
.mx-label {
  width: 26px;
  flex: none;
  font-size: 10px;
  color: #8b8ba2;
}
.mx-slider {
  flex: 1;
  min-width: 0;
  height: 14px;
  accent-color: #7b42f5;
}
.mx-slider:disabled {
  opacity: 0.4;
}
.mx-val {
  width: 52px;
  flex: none;
  text-align: right;
  font-size: 9px;
  color: #9a9ab2;
  font-variant-numeric: tabular-nums;
}
.mx-foot {
  margin: 8px 2px 0;
  font-size: 9px;
  line-height: 1.6;
  color: #6f6f88;
}
.mx-fx-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  margin-top: 6px;
  padding: 3px 6px;
  border: 1px solid #2e2e3a;
  border-radius: 5px;
  background: #202028;
  color: #9a9ab2;
  font-size: 10px;
  cursor: pointer;
  transition: background 200ms ease, border-color 200ms ease, color 200ms ease;
}
.mx-fx-toggle:hover {
  background: #2f2f40;
  color: #d8d8e6;
}
.mx-fx-toggle.on {
  border-color: #7b42f5;
  background: #2a2140;
  color: #ded2ff;
}
.mx-fx-state {
  flex: 1;
  text-align: left;
  font-size: 9px;
  color: #777788;
}
.mx-fx-toggle.on .mx-fx-state {
  color: #a98cf5;
}
.mx-chevron {
  font-size: 12px;
  line-height: 1;
  transform: rotate(90deg);
  transition: transform 200ms ease;
}
.mx-chevron.open {
  transform: rotate(-90deg);
}
.mx-fx {
  margin-top: 5px;
  padding-top: 5px;
  border-top: 1px dashed #2e2e3a;
}
.mx-fx-row {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 7px;
}
.mx-toggle {
  flex: 1;
  min-width: 0;
  padding: 3px 4px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #21212a;
  color: #9a9ab2;
  font-size: 9px;
  cursor: pointer;
  transition: background 200ms ease, border-color 200ms ease, color 200ms ease;
}
.mx-toggle:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.mx-toggle.on {
  border-color: #7b42f5;
  background: #33265a;
  color: #e6dbff;
}
.mx-fx-reset {
  flex: none;
  padding: 3px 7px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: transparent;
  color: #777788;
  font-size: 9px;
  cursor: pointer;
  transition: background 200ms ease, color 200ms ease;
}
.mx-fx-reset:hover {
  background: #2f2f40;
  color: #cfcede;
}
.mx-fx-grid {
  margin-top: 2px;
}
.mx-hint {
  margin: 7px 0 0;
  font-size: 9px;
  line-height: 1.6;
  color: #6f6f88;
}
</style>
