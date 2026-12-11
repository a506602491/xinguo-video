<script setup lang="ts">
/**
 * 自动成片（高光剪辑）弹窗：按目标时长从素材库里挑镜头，拼一条能继续手改的时间线。
 *
 * 分析全在本机做（抽帧、波形峰值），只列真的算得出的信号，不传后端。
 * 生成是一次普通编辑：按 Ctrl+Z 能回到生成前的时间线。
 */
import { computed, ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import type { MediaAsset, TransitionKind } from "../types";
import { assets } from "../media/library";
import { BUILTIN_TRACKS, importBuiltin } from "../media/builtinAudio";
import {
  applyHighlightPlan,
  highlightSourcePool,
  planHighlights,
  type HighlightOrder,
  type HighlightProgress,
} from "../highlights";
import { project } from "../project";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", v: boolean): void }>();

const { success: alertSuccess, error: alertError } = useAlert();
const { open: openConfirm } = useConfirm();

const TARGETS = [15, 30, 60, 90];
const TEMPOS = [
  { seconds: 1.5, name: "快" },
  { seconds: 2.5, name: "标准" },
  { seconds: 4, name: "慢" },
];
const ORDERS: { id: HighlightOrder; name: string }[] = [
  { id: "score", name: "精彩优先" },
  { id: "source", name: "素材顺序" },
];
const TRANSITIONS: { id: TransitionKind; name: string }[] = [
  { id: "none", name: "无" },
  { id: "fade", name: "淡化" },
  { id: "black", name: "闪黑" },
  { id: "zoomIn", name: "放大进入" },
];

const target = ref(30);
const tempo = ref(2.5);
const order = ref<HighlightOrder>("score");
const transition = ref<TransitionKind>("fade");
const keepAudio = ref(true);
const bgmId = ref("");
const bgmVolumePct = ref(30);

const running = ref(false);
const progress = ref<HighlightProgress | null>(null);
let generation = 0;

const bgmTracks = BUILTIN_TRACKS.filter((t) => t.category === "背景音乐");

const pool = computed(() => highlightSourcePool(assets));
const poolTotal = computed(() => pool.value.videos + pool.value.images);
const shotCount = computed(() => Math.max(1, Math.round(target.value / tempo.value)));
const percent = computed(() => {
  const p = progress.value;
  if (!p || !p.total) return 0;
  return Math.max(0, Math.min(1, p.index / p.total));
});
const clipTotal = computed(() => project.tracks.reduce((n, t) => n + t.clips.length, 0));

watch(
  () => props.open,
  (open) => {
    generation++;
    if (!open) return;
    progress.value = null;
    running.value = false;
  }
);

function close() {
  emit("update:open", false);
}

async function onGenerate() {
  if (running.value) return;
  if (!poolTotal.value) {
    alertError("素材库里还没有视频或图片，先导入一点素材再生成");
    return;
  }
  if (clipTotal.value) {
    const ok = await openConfirm({
      title: "生成高光成片",
      message: `当前时间线上有 ${clipTotal.value} 个片段。生成会换成一条新时间线，原时间线可以用 Ctrl+Z 退回。`,
      confirmText: "生成",
    });
    if (!ok || !props.open) return;
  }
  const run = ++generation;
  running.value = true;
  progress.value = { index: 0, total: poolTotal.value, name: "", phase: "准备分析" };
  try {
    const plan = await planHighlights(
      [...assets],
      {
        targetSeconds: target.value,
        shotSeconds: tempo.value,
        order: order.value,
        isCancelled: () => run !== generation || !props.open,
      },
      (p) => {
        if (run === generation) progress.value = p;
      }
    );
    if (run !== generation || !props.open) return;
    if (!plan.segments.length) {
      alertError("没从素材里挑出可用片段：可能是画面读不出来，换几条素材再试");
      return;
    }
    let bgm: MediaAsset | null = null;
    if (bgmId.value) {
      const track = bgmTracks.find((t) => t.id === bgmId.value);
      if (track) {
        progress.value = { index: 0, total: 0, name: track.name, phase: "准备背景音乐" };
        bgm = await importBuiltin(track);
      }
    }
    if (run !== generation || !props.open) return;
    applyHighlightPlan(plan, {
      transition: transition.value,
      transitionSeconds: 0.6,
      keepOriginalAudio: keepAudio.value,
      bgm,
      bgmVolume: bgmVolumePct.value / 100,
    });
    emit("update:open", false);
    const extra = plan.skipped ? `，${plan.skipped} 条素材读不出画面已跳过` : "";
    alertSuccess(
      `已生成 ${plan.segments.length} 段、共 ${plan.seconds.toFixed(1)} 秒${extra}。可继续手改，Ctrl+Z 退回生成前。`,
      4200
    );
  } catch (e) {
    if (run === generation && props.open) alertError(e instanceof Error ? e.message : "生成失败了");
  } finally {
    if (run === generation) {
      running.value = false;
      progress.value = null;
    }
  }
}
</script>

<template>
  <v-dialog :model-value="open" max-width="600" persistent @update:model-value="emit('update:open', $event)">
    <v-card class="hl-card" rounded="lg">
      <v-card-title class="hl-title">
        <v-icon icon="mdi-auto-fix" size="18"></v-icon>
        自动成片（高光剪辑）
        <button type="button" class="hl-close" title="关闭" @click="close">
          <v-icon icon="mdi-close" size="18"></v-icon>
        </button>
      </v-card-title>

      <v-card-text class="hl-body">
        <p class="hl-lead">
          从素材库里按画面动作、人物（肤色近似）、原声响度和节拍打分，挑出像高光的时间段，拼成目标时长。
          全在本机分析，不上传画面。
        </p>

        <div v-if="!poolTotal" class="hl-empty">
          <v-icon icon="mdi-filmstrip-off" size="28"></v-icon>
          <p>素材库里还没有视频或图片，先导入素材再来。</p>
        </div>

        <template v-else>
          <div class="hl-row">
            <span class="hl-label">目标时长</span>
            <div class="hl-chips">
              <button
                v-for="t in TARGETS"
                :key="t"
                type="button"
                class="hl-chip"
                :class="{ on: target === t }"
                :disabled="running"
                @click="target = t"
              >
                {{ t }} 秒
              </button>
            </div>
          </div>

          <div class="hl-row">
            <span class="hl-label">节奏</span>
            <div class="hl-chips">
              <button
                v-for="t in TEMPOS"
                :key="t.seconds"
                type="button"
                class="hl-chip"
                :class="{ on: tempo === t.seconds }"
                :disabled="running"
                @click="tempo = t.seconds"
              >
                {{ t.name }} · {{ t.seconds }}s/段
              </button>
            </div>
          </div>

          <div class="hl-row">
            <span class="hl-label">排序</span>
            <div class="hl-chips">
              <button
                v-for="o in ORDERS"
                :key="o.id"
                type="button"
                class="hl-chip"
                :class="{ on: order === o.id }"
                :disabled="running"
                @click="order = o.id"
              >
                {{ o.name }}
              </button>
            </div>
          </div>

          <div class="hl-row">
            <span class="hl-label">转场</span>
            <div class="hl-chips">
              <button
                v-for="t in TRANSITIONS"
                :key="t.id"
                type="button"
                class="hl-chip"
                :class="{ on: transition === t.id }"
                :disabled="running"
                @click="transition = t.id"
              >
                {{ t.name }}
              </button>
            </div>
          </div>

          <div class="hl-row">
            <span class="hl-label">声音</span>
            <div class="hl-sound">
              <label class="hl-check">
                <input v-model="keepAudio" type="checkbox" :disabled="running" />
                保留素材原声
              </label>
              <select v-model="bgmId" class="hl-select" :disabled="running">
                <option value="">不加背景音乐</option>
                <option v-for="t in bgmTracks" :key="t.id" :value="t.id">{{ t.name }}</option>
              </select>
              <template v-if="bgmId">
                <input
                  v-model.number="bgmVolumePct"
                  class="hl-range"
                  type="range"
                  min="0"
                  max="100"
                  step="5"
                  :disabled="running"
                />
                <span class="hl-unit">{{ bgmVolumePct }}%</span>
              </template>
            </div>
          </div>

          <p class="hl-summary">
            将分析 {{ pool.videos }} 条视频、{{ pool.images }} 张图片，挑约 {{ shotCount }} 段，目标 {{ target }} 秒。
            背景音乐会先导入素材库；生成后是一份普通时间线。
          </p>

          <div v-if="running" class="hl-progress">
            <div class="hl-bar"><div class="hl-bar-in" :style="{ width: `${Math.round(percent * 100)}%` }"></div></div>
            <p class="hl-progress-text">
              {{ progress?.phase || "分析中" }}
              <template v-if="progress?.total"> · {{ progress.index }}/{{ progress.total }}</template>
              <template v-if="progress?.name"> · {{ progress.name }}</template>
            </p>
          </div>
        </template>
      </v-card-text>

      <v-card-actions class="hl-actions">
        <button type="button" class="hl-btn ghost" @click="close">{{ running ? "取消分析" : "取消" }}</button>
        <button type="button" class="hl-btn primary" :disabled="running || !poolTotal" @click="onGenerate">
          {{ running ? "分析中…" : "生成成片" }}
        </button>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.hl-card {
  background: #1b1b22;
  color: #d6d6e0;
}
.hl-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px !important;
  font-size: 14px !important;
  border-bottom: 1px solid #26262f;
}
.hl-close {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #8b8ba2;
  cursor: pointer;
}
.hl-close:hover {
  background: #2b2b37;
  color: #fff;
}
.hl-body {
  padding: 12px 14px !important;
}
.hl-lead {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.6;
  color: #9a9ab0;
}
.hl-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 26px 12px;
  color: #7e7e96;
  text-align: center;
}
.hl-empty p {
  margin: 0;
  font-size: 12px;
}
.hl-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 9px;
}
.hl-label {
  flex: 0 0 58px;
  padding-top: 5px;
  font-size: 12px;
  color: #8b8ba2;
}
.hl-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.hl-chip {
  padding: 4px 10px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #1d1d26;
  color: #c8c8da;
  font-size: 12px;
  cursor: pointer;
}
.hl-chip:hover:not(:disabled) {
  border-color: #4a67b4;
}
.hl-chip.on {
  border-color: #4a67b4;
  background: #2c3a63;
  color: #e8edff;
}
.hl-chip:disabled {
  opacity: 0.55;
  cursor: default;
}
.hl-sound {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.hl-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #c8c8da;
  cursor: pointer;
}
.hl-check input {
  accent-color: #4a67b4;
}
.hl-select {
  padding: 4px 8px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #17171f;
  color: #e2e2f0;
  font-size: 12px;
  outline: none;
}
.hl-select:focus {
  border-color: #4a67b4;
}
.hl-range {
  width: 96px;
  accent-color: #4a67b4;
}
.hl-unit {
  font-size: 11px;
  color: #8b8ba2;
  min-width: 30px;
}
.hl-summary {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: #7e7e96;
}
.hl-progress {
  margin-top: 10px;
}
.hl-bar {
  height: 4px;
  border-radius: 2px;
  background: #26262f;
  overflow: hidden;
}
.hl-bar-in {
  height: 100%;
  background: #5b7bd5;
  transition: width 0.2s ease;
}
.hl-progress-text {
  margin: 6px 0 0;
  font-size: 11px;
  color: #9a9ab0;
}
.hl-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 14px 12px !important;
}
.hl-btn {
  padding: 6px 14px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-size: 12px;
  cursor: pointer;
}
.hl-btn.ghost {
  border-color: #2e2e39;
  background: transparent;
  color: #c8c8da;
}
.hl-btn.ghost:hover {
  background: #26262f;
}
.hl-btn.primary {
  background: #4a67b4;
  color: #fff;
}
.hl-btn.primary:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
