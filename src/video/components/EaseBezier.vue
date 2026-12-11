<script setup lang="ts">
/**
 * 关键帧自定义缓动的小编辑器：两个手柄拖出 cubic-bezier(x1, y1, x2, y2)。
 * 和属性面板里的滑杆一样，拖动过程连续发 input，松手再发 commit 合并成一步撤销。
 */
import { computed, ref } from "vue";

const props = defineProps<{ value: [number, number, number, number] }>();
const emit = defineEmits<{
  input: [value: [number, number, number, number]];
  commit: [];
}>();

const W = 148;
const H = 138;
const PAD = 12;
const PLOT_W = W - PAD * 2;
const PLOT_H = H - PAD * 2;
/** 纵向留出超调空间，回弹曲线的手柄不会顶到框外 */
const Y_MIN = -0.6;
const Y_MAX = 1.6;
const Y_SPAN = Y_MAX - Y_MIN;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const sx = (x: number) => PAD + x * PLOT_W;
const sy = (y: number) => PAD + ((Y_MAX - y) / Y_SPAN) * PLOT_H;

const curve = computed(
  () =>
    `M ${sx(0)} ${sy(0)} C ${sx(props.value[0])} ${sy(props.value[1])}, ${sx(props.value[2])} ${sy(props.value[3])}, ${sx(1)} ${sy(1)}`
);

const svg = ref<SVGSVGElement | null>(null);
const drag = ref<0 | 1 | null>(null);

function onDown(which: 0 | 1, e: PointerEvent) {
  drag.value = which;
  (e.currentTarget as Element).setPointerCapture(e.pointerId);
  onMove(e);
}

function onMove(e: PointerEvent) {
  const which = drag.value;
  if (which === null || !svg.value) return;
  const box = svg.value.getBoundingClientRect();
  const x = clamp((e.clientX - box.left - PAD) / PLOT_W, 0, 1);
  const y = clamp(Y_MAX - ((e.clientY - box.top - PAD) / PLOT_H) * Y_SPAN, Y_MIN, Y_MAX);
  const next: [number, number, number, number] = [...props.value];
  next[which === 0 ? 0 : 2] = x;
  next[which === 0 ? 1 : 3] = y;
  emit("input", next);
}

function onUp() {
  if (drag.value === null) return;
  drag.value = null;
  emit("commit");
}
</script>

<template>
  <div class="ease-bezier">
    <svg
      ref="svg"
      :width="W"
      :height="H"
      :viewBox="`0 0 ${W} ${H}`"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
    >
      <rect :x="PAD" :y="PAD" :width="PLOT_W" :height="PLOT_H" class="eb-frame" />
      <line :x1="sx(0)" :y1="sy(0)" :x2="sx(1)" :y2="sy(1)" class="eb-diag" />
      <line :x1="sx(0)" :y1="sy(0)" :x2="sx(value[0])" :y2="sy(value[1])" class="eb-arm" />
      <line :x1="sx(1)" :y1="sy(1)" :x2="sx(value[2])" :y2="sy(value[3])" class="eb-arm" />
      <path :d="curve" class="eb-curve" />
      <circle :cx="sx(0)" :cy="sy(0)" r="3.5" class="eb-end" />
      <circle :cx="sx(1)" :cy="sy(1)" r="3.5" class="eb-end" />
      <circle
        :cx="sx(value[0])"
        :cy="sy(value[1])"
        r="6"
        class="eb-handle p1"
        @pointerdown="onDown(0, $event)"
      />
      <circle
        :cx="sx(value[2])"
        :cy="sy(value[3])"
        r="6"
        class="eb-handle p2"
        @pointerdown="onDown(1, $event)"
      />
    </svg>
    <span class="eb-note">拖两个圆点调曲线</span>
  </div>
</template>

<style scoped>
.ease-bezier {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 0 6px 24px;
}
.eb-frame {
  fill: #16161c;
  stroke: #2e2e39;
}
.eb-diag {
  stroke: #2a2a35;
  stroke-dasharray: 3 3;
}
.eb-arm {
  stroke: #3d3d4c;
  stroke-width: 1;
}
.eb-curve {
  fill: none;
  stroke: #6f8fe8;
  stroke-width: 2;
}
.eb-end {
  fill: #8b8ba2;
}
.eb-handle {
  stroke: #16161c;
  stroke-width: 2;
  cursor: grab;
}
.eb-handle:active {
  cursor: grabbing;
}
.eb-handle.p1 {
  fill: #6f8fe8;
}
.eb-handle.p2 {
  fill: #e8a15f;
}
.eb-note {
  font-size: 10px;
  color: #7d7d94;
  line-height: 1.5;
}
</style>
