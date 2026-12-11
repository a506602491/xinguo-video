<script setup lang="ts">
/**
 * 转场：接在「选中这一段的开头」，与同一轨道上上一段之间过渡。
 *
 * 只有同一条轨道、前面确实有片段时才成立；轨道的第一段前面是空的，
 * 加了也没东西可以擦过去，这时给一句说明而不是默默不生效。
 * 转场那一段的时长从上一段的出点之后借（素材余量），所以时长上限是 MAX_TRANSITION。
 */
import { computed, onBeforeUnmount, ref } from "vue";
import { useAlert } from "../../useAlert";
import { assetById } from "../media/library";
import { TRANSITIONS } from "../presets";
import { transitionClip } from "../render/composite";
import {
  captureOnce,
  commitCapture,
  findClip,
  MAX_TRANSITION,
  selectedClip,
  setTransition,
  setTransitionDuration,
  transitionInOpacity,
  transitionOffsets,
  transitionOutOpacity,
  type VisibleClip,
} from "../project";
import type { TransitionKind } from "../types";
import { pushRecent, recentTools } from "../recentTools";

const { success: alertSuccess, warning: alertWarning } = useAlert();

const clip = computed(() => selectedClip.value);

const prevClip = computed(() => {
  const c = clip.value;
  if (!c) return null;
  const found = findClip(c.id);
  if (!found) return null;
  return [...found.track.clips].reverse().find((x) => x.id !== c.id && x.start + x.duration <= c.start + 0.001) ?? null;
});

const hasPrev = computed(() => !!prevClip.value);
const current = computed<TransitionKind>(() => clip.value?.transition?.type ?? "none");

function onPick(kind: TransitionKind) {
  const c = clip.value;
  if (!c) return alertWarning("先在时间线上选一段");
  const preset = TRANSITIONS.find((t) => t.type === kind);
  if (kind !== "none" && !hasPrev.value) return alertWarning("这一段前面没有别的片段，转场接不上");
  setTransition(c.id, kind, preset?.duration ?? 0.6);
  if (kind !== "none") {
    if (preset) pushRecent("transition", preset.type, preset.name);
    alertSuccess(`已加「${preset?.name ?? kind}」，时长可以在下面或右边面板调`);
  }
}

/* ------------------------------------------------ 转场搜索与最近使用 */

const transitionQuery = ref("");
const transitionHits = computed(() => {
  const q = transitionQuery.value.trim().toLowerCase();
  if (!q) return TRANSITIONS;
  return TRANSITIONS.filter((t) => t.name.toLowerCase().includes(q) || t.type.toLowerCase().includes(q));
});

/* ------------------------------------------------------------ 悬停预览 */

/**
 * 鼠标停在某个转场上时，右侧浮一块小画布循环播一遍。
 * 两帧画面取所选片段与上一段素材的缩略图；透明度/位移/缩放/旋转/裁剪都复用导出那套
 * transitionIn/OutOpacity、transitionOffsets、transitionClip，所以这里的观感与成片一致，
 * 不是另做一套近似动画。
 */
const previewKind = ref<TransitionKind | null>(null);
const previewCanvas = ref<HTMLCanvasElement | null>(null);
const previewPos = ref({ left: 0, top: 0 });
const previewName = computed(() => TRANSITIONS.find((t) => t.type === previewKind.value)?.name ?? "");
const imageCache = new Map<string, HTMLImageElement>();
const PREVIEW_MS = 1200;
let raf = 0;
let startedAt = 0;

function imageFor(url: string): HTMLImageElement {
  const cached = imageCache.get(url);
  if (cached) return cached;
  const img = new Image();
  img.src = url;
  imageCache.set(url, img);
  return img;
}

function thumbOf(assetId?: string): string {
  return assetId ? assetById(assetId)?.thumb ?? "" : "";
}

function startPreview(e: MouseEvent, kind: TransitionKind) {
  if (kind === "none") return;
  const cell = e.currentTarget as HTMLElement | null;
  if (cell) {
    const r = cell.getBoundingClientRect();
    // 浮在面板右侧（预览区上方），上下夹在窗口里；pointer-events: none 不会挡住鼠标
    previewPos.value = {
      left: Math.round(Math.max(8, Math.min(window.innerWidth - 208, r.right + 8))),
      top: Math.round(Math.max(8, Math.min(window.innerHeight - 126, r.top))),
    };
  }
  previewKind.value = kind;
  startedAt = performance.now();
  if (!raf) raf = requestAnimationFrame(tick);
}

function stopPreview(kind?: TransitionKind) {
  if (kind && previewKind.value !== kind) return;
  previewKind.value = null;
  if (raf) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

function tick(now: number) {
  raf = 0;
  const kind = previewKind.value;
  if (!kind) return;
  const canvas = previewCanvas.value;
  if (!canvas) {
    // 浮层刚插进 DOM 时 canvas 可能还没挂上，下一帧再画
    raf = requestAnimationFrame(tick);
    return;
  }
  drawPreview(canvas, kind, ((now - startedAt) / PREVIEW_MS) % 1);
  raf = requestAnimationFrame(tick);
}

type TransitionOffsets = ReturnType<typeof transitionOffsets>;

function drawStillContent(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  assetId: string | undefined,
  c1: string,
  c2: string,
  letter: string
) {
  const thumb = thumbOf(assetId);
  if (thumb) {
    const img = imageFor(thumb);
    if (img.complete && img.naturalWidth) {
      const s = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const dw = img.naturalWidth * s;
      const dh = img.naturalHeight * s;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      return;
    }
  }
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, c1);
  g.addColorStop(1, c2);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "rgba(255,255,255,.82)";
  ctx.font = `700 ${Math.round(H * 0.3)}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(letter, W / 2, H / 2);
}

function drawLayer(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  assetId: string | undefined,
  c1: string,
  c2: string,
  letter: string,
  offs: TransitionOffsets,
  alpha: number,
  kind: TransitionKind,
  p: number,
  role: "in" | "out"
) {
  if (alpha <= 0.001) return;
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  if (role === "in") {
    transitionClip(ctx, { transitionProgress: p, role, transitionType: kind } as VisibleClip, W, H);
  }
  ctx.translate(W / 2 + offs.offsetX * W, H / 2 + offs.offsetY * H);
  if (offs.extraScale !== 1) ctx.scale(offs.extraScale, offs.extraScale);
  if (offs.extraRotate) ctx.rotate((offs.extraRotate * Math.PI) / 180);
  if (offs.extraBlur > 0.001) ctx.filter = `blur(${(offs.extraBlur * 7).toFixed(1)}px)`;
  if (offs.extraShake > 0.001) {
    ctx.translate(
      (Math.random() - 0.5) * W * 0.04 * offs.extraShake,
      (Math.random() - 0.5) * H * 0.04 * offs.extraShake
    );
  }
  ctx.translate(-W / 2, -H / 2);
  drawStillContent(ctx, W, H, assetId, c1, c2, letter);
  ctx.restore();
}

function drawPreview(canvas: HTMLCanvasElement, kind: TransitionKind, p: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.filter = "none";
  ctx.fillStyle = "#0d0d12";
  ctx.fillRect(0, 0, W, H);
  drawLayer(
    ctx, W, H, prevClip.value?.assetId, "#26334f", "#4a6199", prevClip.value?.kind === "text" ? "文" : "A",
    transitionOffsets(kind, p, "out"), transitionOutOpacity(kind, p), kind, p, "out"
  );
  drawLayer(
    ctx, W, H, clip.value?.assetId, "#3a2b4e", "#7d5ea8", clip.value?.kind === "text" ? "文" : "B",
    transitionOffsets(kind, p, "in"), transitionInOpacity(kind, p), kind, p, "in"
  );
  if (kind === "black" || kind === "white") {
    ctx.globalAlpha = Math.max(0, Math.min(1, p < 0.5 ? p * 2 : (1 - p) * 2));
    ctx.fillStyle = kind === "black" ? "#000000" : "#ffffff";
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 1;
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;

function onDuration(value: number) {
  const c = clip.value;
  if (!c?.transition) return;
  captureOnce();
  setTransitionDuration(c.id, value);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    commitCapture();
  }, 500);
}

// 拖到一半切走：把这一下收口，别让 pending 快照挂去和后面的操作并成一步
onBeforeUnmount(() => {
  stopPreview();
  if (!timer) return;
  clearTimeout(timer);
  timer = null;
  commitCapture();
});

function onClear() {
  const c = clip.value;
  if (c) setTransition(c.id, "none");
}
</script>

<template>
  <div class="trans-panel">
    <div v-if="!clip" class="tp-empty">
      <v-icon icon="mdi-swap-horizontal-bold" size="28"></v-icon>
      <p>先在时间线上选一段</p>
      <span>转场挂在「后一段」上，选好再来挑</span>
    </div>

    <template v-else>
      <div class="tp-current">
        <span class="tc-label">当前：{{ current === "none" ? "无转场" : (TRANSITIONS.find((t) => t.type === current)?.name ?? current) }}</span>
        <button v-if="current !== 'none'" type="button" class="tc-clear" @click="onClear">
          <v-icon icon="mdi-close" size="13"></v-icon> 去掉
        </button>
      </div>
      <p v-if="!hasPrev" class="tp-warn">这一段前面没有别的片段，转场接不上。</p>
      <p v-else class="tp-prev">上一段：{{ prevClip?.text?.text?.slice(0, 14) || "素材片段" }}</p>

      <input v-model="transitionQuery" class="tp-search" placeholder="搜转场名（如 擦除 / 缩放）" />
      <div v-if="recentTools.transition.length" class="tp-recents">
        <span class="tp-recents-label">最近</span>
        <button
          v-for="r in recentTools.transition"
          :key="r.id"
          type="button"
          class="tc-chip"
          :disabled="!hasPrev"
          @click="onPick(r.id as TransitionKind)"
        >
          {{ r.label }}
        </button>
      </div>
      <div class="tp-grid">
        <button
          v-for="t in transitionHits"
          :key="t.type"
          type="button"
          class="tp-cell"
          :class="{ on: current === t.type, disabled: !hasPrev && t.type !== 'none' }"
          :title="t.duration ? `默认 ${t.duration.toFixed(1)} 秒` : '去掉转场'"
          @click="onPick(t.type)"
          @mouseenter="startPreview($event, t.type)"
          @mouseleave="stopPreview(t.type)"
        >
          <v-icon :icon="t.icon" size="18"></v-icon>
          <span>{{ t.name }}</span>
        </button>
      </div>
      <p v-if="!transitionHits.length" class="tp-prev">没有匹配的转场。</p>

      <div v-if="clip.transition" class="tp-duration">
        <label>时长 {{ clip.transition.duration.toFixed(1) }} 秒</label>
        <input
          class="range"
          type="range"
          min="0.1"
          :max="MAX_TRANSITION"
          step="0.1"
          :value="clip.transition.duration"
          @input="onDuration(Number(($event.target as HTMLInputElement).value))"
        />
        <p class="tp-note">上一段后面留的素材余量不够时，转场会自动短一截。</p>
      </div>
    </template>

    <div
      v-if="previewKind"
      class="tp-float"
      :style="{ left: `${previewPos.left}px`, top: `${previewPos.top}px` }"
    >
      <canvas ref="previewCanvas" width="400" height="236"></canvas>
      <span class="tp-float-name">{{ previewName }}</span>
    </div>
  </div>
</template>

<style scoped>
.trans-panel {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}
.tp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 26px 8px;
  color: #6d6d84;
  text-align: center;
}
.tp-empty p {
  font-size: 13px;
  color: #a4a4bc;
}
.tp-empty span {
  font-size: 11px;
}
.tp-current {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.tc-label {
  font-size: 12px;
  color: #e2e2f0;
}
.tc-clear {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.tc-clear:hover {
  border-color: #7d3348;
  color: #ffd9e2;
}
.tp-warn {
  font-size: 11px;
  color: #ff9db1;
  margin-bottom: 8px;
}
.tp-prev {
  font-size: 10px;
  color: #7d7d94;
  margin-bottom: 8px;
}
.tp-search {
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
.tp-search:focus {
  border-color: #4a67b4;
}
.tp-recents {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
}
.tp-recents-label {
  font-size: 10px;
  color: #7d7d94;
}
.tc-chip {
  height: 22px;
  padding: 0 9px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.tc-chip:hover:not(:disabled) {
  border-color: #4a67b4;
  color: #fff;
}
.tc-chip:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.tp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
  gap: 5px;
}
.tp-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 9px 4px;
  border: 1px solid #2a2a35;
  border-radius: 7px;
  background: #1d1d26;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.tp-cell:hover {
  border-color: #4a67b4;
  background: #23232e;
}
.tp-cell.on {
  border-color: #ffd166;
  background: #2e2a1c;
  color: #ffe6a8;
}
.tp-cell.disabled {
  opacity: 0.42;
}
.tp-duration {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid #23232d;
}
.tp-float {
  position: fixed;
  z-index: 2500;
  width: 200px;
  border: 1px solid #383848;
  border-radius: 8px;
  overflow: hidden;
  background: #0d0d12;
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.55);
  pointer-events: none;
}
.tp-float canvas {
  display: block;
  width: 100%;
  height: auto;
}
.tp-float-name {
  position: absolute;
  left: 6px;
  bottom: 5px;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.62);
  color: #e2e2f0;
  font-size: 10px;
  line-height: 1.6;
}
.tp-duration label {
  display: block;
  font-size: 11px;
  color: #9a9ab0;
  margin-bottom: 5px;
}
.range {
  width: 100%;
  accent-color: #4a67b4;
}
.tp-note {
  margin-top: 4px;
  font-size: 10px;
  line-height: 1.6;
  color: #7d7d94;
}
</style>
