<script setup lang="ts">
/**
 * 曲线编辑器：速度曲线、音量包络共用。
 *
 * 点存的是归一化的 x（0~1 片段内位置）与值；这里只负责画和改，语义归调用方。
 * 双击空白加点、上下拖改值、Alt+单击删点；拖的时候靠近左右邻居就停住，点不会叠在一起。
 */
import { computed, ref } from "vue";
import { curveValue } from "../curve";
import type { CurvePoint } from "../types";

const props = withDefaults(
  defineProps<{
    points: CurvePoint[];
    min?: number;
    max?: number;
    fallback?: number;
    color?: string;
    /** 数值怎么显示，比如 1.25× / 80% */
    format?: (v: number) => string;
    /** 没点的时候画一条对角线（调色曲线用；速度/音量没点就是平线） */
    diagonal?: boolean;
  }>(),
  { min: 0, max: 1, fallback: 1, color: "#6f8fe8", format: undefined, diagonal: false }
);

const emit = defineEmits<{
  (e: "update", points: CurvePoint[]): void;
  (e: "commit"): void;
}>();

const W = 240;
const H = 84;
const svgEl = ref<SVGSVGElement | null>(null);

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const fmt = (v: number) => (props.format ? props.format(v) : v.toFixed(2));

const active = computed(() => props.points.length > 0);
const flat = computed(() => clamp(props.fallback, props.min, props.max));

const xOf = (x: number) => x * W;
const yOf = (v: number) => (1 - (clamp(v, props.min, props.max) - props.min) / (props.max - props.min)) * H;

/** 画折线：没点就是一条水平线，表示「按默认值」；调色曲线没点时是对角线（输入=输出） */
const path = computed(() => {
  if (!active.value) {
    if (props.diagonal) return `M 0 ${H.toFixed(1)} L ${W} 0`;
    return `M 0 ${yOf(flat.value).toFixed(1)} L ${W} ${yOf(flat.value).toFixed(1)}`;
  }
  let d = "";
  const steps = 80;
  for (let i = 0; i <= steps; i++) {
    const x = i / steps;
    const y = yOf(curveValue(props.points, x, flat.value));
    d += `${i ? "L" : "M"} ${xOf(x).toFixed(1)} ${y.toFixed(1)} `;
  }
  return d;
});

const dots = computed(() => props.points.map((p) => ({ x: xOf(p.x), y: yOf(p.v), raw: p })));

let dragIdx = -1;

function pointFromEvent(e: PointerEvent): { x: number; v: number } | null {
  const rect = svgEl.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  const x = clamp((e.clientX - rect.left) / rect.width, 0, 1);
  const v = props.min + (1 - clamp((e.clientY - rect.top) / rect.height, 0, 1)) * (props.max - props.min);
  return { x, v };
}

function onDotDown(e: PointerEvent, idx: number) {
  e.stopPropagation();
  e.preventDefault();
  if (e.altKey) {
    const next = props.points.filter((_, i) => i !== idx);
    emit("update", next);
    emit("commit");
    return;
  }
  dragIdx = idx;
  (e.target as Element).setPointerCapture?.(e.pointerId);
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragUp);
  window.addEventListener("pointercancel", onDragUp);
}

function onDragMove(e: PointerEvent) {
  if (dragIdx < 0) return;
  const at = pointFromEvent(e);
  if (!at) return;
  const list = props.points.map((p) => ({ ...p }));
  const prev = list[dragIdx - 1];
  const next = list[dragIdx + 1];
  const lo = prev ? prev.x + 0.01 : 0;
  const hi = next ? next.x - 0.01 : 1;
  list[dragIdx] = { x: clamp(at.x, Math.min(lo, hi), Math.max(lo, hi)), v: at.v };
  emit("update", list);
}

function onDragUp() {
  if (dragIdx < 0) return;
  dragIdx = -1;
  window.removeEventListener("pointermove", onDragMove);
  window.removeEventListener("pointerup", onDragUp);
  window.removeEventListener("pointercancel", onDragUp);
  emit("commit");
}

function onAdd(e: MouseEvent) {
  const rect = svgEl.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return;
  const x = clamp((e.clientX - rect.left) / rect.width, 0, 1);
  const v = props.min + (1 - clamp((e.clientY - rect.top) / rect.height, 0, 1)) * (props.max - props.min);
  const list = [...props.points.map((p) => ({ ...p })), { x, v }].sort((a, b) => a.x - b.x);
  emit("update", list);
  emit("commit");
}
</script>

<template>
  <div class="curve" :style="{ '--curve-color': color }">
    <svg
      ref="svgEl"
      class="curve-svg"
      :viewBox="`0 0 ${W} ${H}`"
      preserveAspectRatio="none"
      @dblclick="onAdd"
    >
      <line class="grid" x1="0" :y1="yOf((min + max) / 2)" :x2="W" :y2="yOf((min + max) / 2)" />
      <line class="grid" x1="0" :y1="yOf(min + (max - min) * 0.25)" :x2="W" :y2="yOf(min + (max - min) * 0.25)" />
      <line class="grid" x1="0" :y1="yOf(min + (max - min) * 0.75)" :x2="W" :y2="yOf(min + (max - min) * 0.75)" />
      <path class="line" :d="path" />
      <circle
        v-for="(d, i) in dots"
        :key="i"
        class="dot"
        :cx="d.x"
        :cy="d.y"
        r="4.5"
        @pointerdown="onDotDown($event, i)"
      />
    </svg>
    <div class="curve-foot">
      <span>{{ fmt(min) }}</span>
      <span class="curve-tip">{{ active ? `双击加点 · 拖动改值 · Alt+单击删点（${points.length} 个点）` : diagonal ? "双击加点，不点就保持原样" : "双击加点，不点就按默认值" }}</span>
      <span>{{ fmt(max) }}</span>
    </div>
  </div>
</template>

<style scoped>
.curve {
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #1a1a22;
  overflow: hidden;
}
.curve-svg {
  display: block;
  width: 100%;
  height: 84px;
  touch-action: none;
  cursor: crosshair;
}
.grid {
  stroke: #26262f;
  stroke-width: 1;
  stroke-dasharray: 3 3;
  vector-effect: non-scaling-stroke;
}
.line {
  fill: none;
  stroke: var(--curve-color);
  stroke-width: 2;
  vector-effect: non-scaling-stroke;
}
.dot {
  fill: #dfe7ff;
  stroke: var(--curve-color);
  stroke-width: 2;
  cursor: ns-resize;
  vector-effect: non-scaling-stroke;
}
.curve-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 7px;
  border-top: 1px solid #26262f;
  font-size: 10px;
  color: #7d7d94;
  font-variant-numeric: tabular-nums;
}
.curve-tip {
  color: #8b8ba2;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
