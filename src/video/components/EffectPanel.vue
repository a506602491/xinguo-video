<script setup lang="ts">
/**
 * 画面效果：调色滤镜 + 一键调节预设 + 动态特效。
 *
 * 调色预设存的是 CSS filter 串，预览和导出吃同一份，所以列表里看到的色块是什么味道，
 * 成片就是什么味道。动态特效按时间求值（抖动/心跳/颗粒/故障…），同样在合成器里只算一次。
 * 更细的亮度/对比度/饱和度/色相/模糊/暗角在右边属性面板里逐项调。
 */
import { computed, onBeforeUnmount, ref } from "vue";
import { useAlert } from "../../useAlert";
import { ADJUST_PRESETS, EFFECTS, effectByType, FILTERS } from "../presets";
import { pushRecent, recentTools } from "../recentTools";
import {
  captureOnce,
  clearClipEffects,
  commitCapture,
  MAX_EFFECTS,
  removeClipEffect,
  selectedClip,
  setAdjust,
  setClipEffect,
  setClipEffectAmount,
  setClipFilter,
} from "../project";
import type { EffectKind } from "../types";

const { success: alertSuccess, warning: alertWarning } = useAlert();

const clip = computed(() => selectedClip.value);
const currentFilter = computed(() => clip.value?.filter || "none");

function onPickFilter(id: string) {
  const c = clip.value;
  if (!c) return alertWarning("先在时间线上选一段");
  if (c.kind === "text") return alertWarning("文字层不走调色，颜色和描边在右边面板改");
  if (c.kind === "audio") return alertWarning("音频片段没有画面可调");
  setClipFilter(c.id, id);
  const preset = FILTERS.find((f) => f.id === id);
  if (preset) pushRecent("filter", preset.id, preset.name);
}

/* ------------------------------------------------ 滤镜搜索与最近使用 */

const filterQuery = ref("");
const filterHits = computed(() => {
  const q = filterQuery.value.trim().toLowerCase();
  if (!q) return FILTERS;
  return FILTERS.filter((f) => f.name.toLowerCase().includes(q) || f.id.toLowerCase().includes(q));
});

const fxClip = computed(() => (clip.value && clip.value.kind === "video" ? clip.value : null));
const activeEffects = computed(() => fxClip.value?.effects ?? []);

function amountOf(type: EffectKind): number {
  return fxClip.value?.effects.find((e) => e.type === type)?.amount ?? 0;
}

function onToggleEffect(type: EffectKind) {
  const c = fxClip.value;
  if (!c) {
    if (clip.value?.kind === "text") return alertWarning("文字层用自己的进出场动画，动态特效只给画面片段");
    if (clip.value?.kind === "audio") return alertWarning("音频片段没有画面");
    return alertWarning("先在时间线上选一段");
  }
  const preset = EFFECTS.find((e) => e.type === type);
  if (!preset) return;
  if (amountOf(type) > 0) {
    removeClipEffect(c.id, type);
    return;
  }
  if (c.effects.length >= MAX_EFFECTS) {
    return alertWarning(`一个片段最多叠 ${MAX_EFFECTS} 条特效，先去掉一条再加`);
  }
  setClipEffect(c.id, type, preset.amount);
  alertSuccess(`已加上「${preset.name}」，强度在下面拖`);
}

let amountTimer: ReturnType<typeof setTimeout> | null = null;

function onAmount(type: EffectKind, value: number) {
  const c = fxClip.value;
  if (!c) return;
  // 键盘方向键改滑条不会触发 pointerdown，这里也补一次 captureOnce
  captureOnce();
  setClipEffectAmount(c.id, type, value);
  if (amountTimer) clearTimeout(amountTimer);
  amountTimer = setTimeout(() => {
    amountTimer = null;
    commitCapture();
  }, 500);
}

// 拖到一半切到别的标签：把这一下收口，别让 pending 快照挂在那儿和后面的操作混成一步
onBeforeUnmount(() => {
  if (!amountTimer) return;
  clearTimeout(amountTimer);
  amountTimer = null;
  commitCapture();
});

function onRemoveEffect(type: EffectKind) {
  const c = fxClip.value;
  if (c) removeClipEffect(c.id, type);
}

function onClearEffects() {
  const c = fxClip.value;
  if (c && c.effects.length) clearClipEffects(c.id);
}

function onPickAdjust(id: string) {
  const c = clip.value;
  if (!c) return alertWarning("先在时间线上选一段");
  if (c.kind !== "video") return alertWarning("这个片段没有画面可调");
  const preset = ADJUST_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  setAdjust(c.id, {
    brightness: preset.brightness,
    contrast: preset.contrast,
    saturation: preset.saturation,
    hue: preset.hue,
    blur: preset.blur,
    vignette: preset.vignette,
  });
  alertSuccess(`已应用「${preset.name}」，细项在右边面板`);
}
</script>

<template>
  <div class="effect-panel">
    <!-- <p class="ep-tip">
      <template v-if="!clip">先在时间线上选一段，再点下面的效果就应用到它身上。</template>
      <template v-else-if="isVisual">正在改：这一段画面</template>
      <template v-else>这一段没有画面，调色不适用。</template>
    </p> -->

    <div class="ep-section">
      <h4>调色滤镜</h4>
      <!-- <p class="ep-note">点一下套在整段画面上；预设之外还能在右边面板逐项微调。</p> -->
      <input v-model="filterQuery" class="ep-search" placeholder="搜滤镜名或 id（如 黑白 / cool）" />
      <div v-if="recentTools.filter.length" class="ep-recents">
        <span class="ep-recents-label">最近</span>
        <button
          v-for="r in recentTools.filter"
          :key="r.id"
          type="button"
          class="ep-chip ep-recent"
          @click="onPickFilter(r.id)"
        >
          {{ r.label }}
        </button>
      </div>
      <div class="ep-grid filters">
        <button
          v-for="f in filterHits"
          :key="f.id"
          type="button"
          class="ep-cell"
          :class="{ on: currentFilter === f.id }"
          @click="onPickFilter(f.id)"
        >
          <span class="swatch" :style="{ background: f.swatch, filter: f.css }"></span>
          <span>{{ f.name }}</span>
        </button>
      </div>
      <p v-if="!filterHits.length" class="ep-hint">没有匹配的滤镜。</p>
    </div>

    <div class="ep-section">
      <h4>一键调节</h4>
      <!-- <p class="ep-note">把亮度/对比度/饱和度/暗角组合成一档，点一下回到常见风格。</p> -->
      <div class="ep-adjusts">
        <button
          v-for="p in ADJUST_PRESETS"
          :key="p.id"
          type="button"
          class="ep-chip"
          @click="onPickAdjust(p.id)"
        >
          {{ p.name }}
        </button>
      </div>
    </div>

    <div class="ep-section">
      <h4>动态特效</h4>
      <!-- <p class="ep-note">会随时间动起来的效果，一个片段最多叠 {{ MAX_EFFECTS }} 条；强度决定幅度，预览与成片一致。</p> -->
      <div class="ep-grid fx-grid">
        <button
          v-for="p in EFFECTS"
          :key="p.type"
          type="button"
          class="ep-cell"
          :class="{ on: amountOf(p.type) > 0 }"
          :title="p.hint"
          @click="onToggleEffect(p.type)"
        >
          <v-icon :icon="p.icon" size="18"></v-icon>
          <span>{{ p.name }}</span>
        </button>
      </div>
      <p v-if="clip && clip.kind !== 'video'" class="ep-hint">文字层用自己的进出场动画；音频没有画面，动态特效都用不上。</p>
      <p v-else-if="fxClip && !fxClip.effects.length" class="ep-hint">点上面的特效就加到正在选的这一段。</p>

      <div v-if="activeEffects.length" class="fx-list">
        <div v-for="e in activeEffects" :key="e.type" class="fx-row">
          <span class="fx-name">{{ effectByType(e.type).name }}</span>
          <input
            class="range"
            type="range"
            min="0.05"
            max="1"
            step="0.05"
            :value="e.amount"
            @input="onAmount(e.type, Number(($event.target as HTMLInputElement).value))"
          />
          <span class="fx-val">{{ Math.round(e.amount * 100) }}%</span>
          <button type="button" class="fx-del" title="去掉这条特效" @click="onRemoveEffect(e.type)">
            <v-icon icon="mdi-close" size="13"></v-icon>
          </button>
        </div>
        <button type="button" class="fx-clear" @click="onClearEffects">清空全部特效</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.effect-panel {
  padding: 10px;
  overflow-y: auto;
  height: 100%;
  min-height: 0;
}
.ep-tip {
  font-size: 11px;
  line-height: 1.7;
  color: #ffd166;
  margin-bottom: 10px;
}
.ep-section {
  margin-bottom: 16px;
}
.ep-section h4 {
  font-size: 11px;
  font-weight: 600;
  color: #a4a4bc;
  letter-spacing: 0.4px;
  margin-bottom: 4px;
}
.ep-note {
  font-size: 10px;
  color: #7d7d94;
  margin-bottom: 7px;
  line-height: 1.6;
}
.ep-search {
  width: 100%;
  height: 28px;
  margin-bottom: 6px;
  padding: 0 9px;
  border: 1px solid #2e2e39;
  border-radius: 6px;
  background: #16161c;
  color: #d6d6e0;
  font-size: 11px;
  outline: none;
}
.ep-search:focus {
  border-color: #4a67b4;
}
.ep-recents {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
}
.ep-recents-label {
  font-size: 10px;
  color: #7d7d94;
}
.ep-recent {
  height: 22px;
  padding: 0 9px;
  font-size: 10px;
}
.ep-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(74px, 1fr));
  gap: 5px;
}
.ep-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 8px 4px;
  border: 1px solid #2a2a35;
  border-radius: 7px;
  background: #1d1d26;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.ep-cell:hover {
  border-color: #4a67b4;
  background: #23232e;
}
.ep-cell.on {
  border-color: #ffd166;
  background: #2e2a1c;
  color: #ffe6a8;
}
.swatch {
  width: 34px;
  height: 22px;
  border-radius: 4px;
  background-size: cover;
}
.ep-adjusts {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.ep-chip {
  height: 26px;
  padding: 0 11px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
}
.ep-chip:hover {
  border-color: #4a67b4;
  background: #2b2b37;
}
.ep-hint {
  margin-top: 7px;
  font-size: 10px;
  line-height: 1.6;
  color: #7d7d94;
}
.fx-list {
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid #23232d;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fx-row {
  display: flex;
  align-items: center;
  gap: 7px;
}
.fx-name {
  flex: 0 0 auto;
  min-width: 56px;
  font-size: 11px;
  color: #cfcede;
}
.range {
  flex: 1 1 auto;
  min-width: 0;
  accent-color: #d99a3c;
}
.fx-val {
  flex: 0 0 auto;
  width: 32px;
  text-align: right;
  font-size: 10px;
  color: #9a9ab0;
  font-variant-numeric: tabular-nums;
}
.fx-del {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid #2e2e39;
  border-radius: 5px;
  background: #21212a;
  color: #cfcede;
  cursor: pointer;
}
.fx-del:hover {
  border-color: #7d3348;
  color: #ffd9e2;
}
.fx-clear {
  align-self: flex-start;
  height: 24px;
  padding: 0 10px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.fx-clear:hover {
  border-color: #7d3348;
  color: #ffd9e2;
}
</style>
