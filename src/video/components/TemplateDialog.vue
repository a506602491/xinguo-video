<script setup lang="ts">
/**
 * 模板（剪同款）弹窗：把当前工程存成本机模板，或挑一份模板套到时间线上。
 *
 * 存模板时只留结构（轨道、片段位置、转场、特效、文字排版），素材 id 一律抹掉；
 * 套用时按当前素材库同类素材循环填坑（见 templates.ts），所以模板可以换素材复用。
 * 模板存在 localStorage，只在这一台机器上。
 */
import { computed, ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import { project } from "../project";
import { listTemplates, removeTemplate, saveTemplate, type VideoTemplate } from "../templates";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: "update:open", v: boolean): void;
  (e: "apply", tpl: VideoTemplate): void;
}>();

const { success: alertSuccess, error: alertError } = useAlert();
const { open: openConfirm } = useConfirm();

const templates = ref<VideoTemplate[]>([]);
const name = ref("");

const defaultName = () => (project.name || "剪辑工程").slice(0, 40);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    templates.value = listTemplates();
    name.value = defaultName();
  }
);

/** 顶层的片段数：判断「工程里有没有东西可存」用，复合片段内部的不再展开 */
const clipTotal = computed(() => project.tracks.reduce((n, t) => n + t.clips.length, 0));

function fmtTime(sec: number): string {
  const t = Math.max(0, Number(sec) || 0);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function onSave() {
  if (!clipTotal.value) {
    alertError("时间线上还没有片段，先剪一段再存成模板");
    return;
  }
  try {
    const tpl = saveTemplate(name.value);
    templates.value = listTemplates();
    alertSuccess(`已存成模板「${tpl.name}」：${tpl.clipCount} 个片段、${tpl.slots.length} 个素材坑位`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "模板存不进去");
  }
}

async function onDelete(tpl: VideoTemplate) {
  const ok = await openConfirm({
    title: "删除模板",
    message: `删掉「${tpl.name}」？只删这份模板，不影响当前工程。`,
    confirmText: "删除",
  });
  if (!ok) return;
  try {
    removeTemplate(tpl.id);
    templates.value = listTemplates();
  } catch (e) {
    alertError(e instanceof Error ? e.message : "删不掉这份模板");
  }
}

function onApply(tpl: VideoTemplate) {
  // 不在这里关窗：宿主还要问一句「丢不丢改动」，用户改主意时弹窗该还留着
  emit("apply", tpl);
}
</script>

<template>
  <v-dialog :model-value="open" max-width="560" @update:model-value="emit('update:open', $event)">
    <v-card class="tp-card" rounded="lg">
      <v-card-title class="tp-title">
        <v-icon icon="mdi-view-dashboard-outline" size="18"></v-icon>
        模板（剪同款）
        <button type="button" class="tp-close" @click="emit('update:open', false)">
          <v-icon icon="mdi-close" size="18"></v-icon>
        </button>
      </v-card-title>

      <v-card-text class="tp-body">
        <div class="tp-save">
          <div class="tp-save-row">
            <input
              v-model="name"
              class="tp-input"
              type="text"
              maxlength="40"
              placeholder="模板名"
              @keydown.enter="onSave"
            />
            <v-btn size="small" variant="flat" color="#4a67b4" rounded="pill" @click="onSave">存当前工程为模板</v-btn>
          </div>
          <p class="tp-hint">
            只存结构：轨道、位置、转场、特效、文字排版。素材不跟着存，套用时从当前素材库按类型补位。
          </p>
        </div>

        <div v-if="!templates.length" class="tp-empty">
          <v-icon icon="mdi-view-dashboard-outline" size="28"></v-icon>
          <p>还没有模板。剪好一份工程后点上面那个按钮，就会出现在这里。</p>
        </div>

        <ul v-else class="tp-list">
          <li v-for="tpl in templates" :key="tpl.id" class="tp-item">
            <div class="tp-meta">
              <div class="tp-name" :title="tpl.name">{{ tpl.name }}</div>
              <div class="tp-sub">
                {{ tpl.width }}×{{ tpl.height }} · {{ fmtTime(tpl.seconds) }} · {{ tpl.clipCount }} 个片段 ·
                {{ tpl.slots.length }} 个素材位
              </div>
              <div class="tp-date">{{ fmtDate(tpl.createdAt) }}</div>
            </div>
            <div class="tp-actions">
              <v-btn size="x-small" variant="flat" color="#4a67b4" rounded="pill" @click="onApply(tpl)">套用</v-btn>
              <v-btn size="x-small" variant="text" rounded="pill" @click="onDelete(tpl)">删除</v-btn>
            </div>
          </li>
        </ul>

        <p class="tp-note">模板存在本机浏览器存储里，不上传，也不会跟着 .xgvp 工程文件走。</p>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.tp-card {
  background: #1b1b22;
  color: #d6d6e0;
}
.tp-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px !important;
  font-size: 14px !important;
  border-bottom: 1px solid #26262f;
}
.tp-close {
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
.tp-close:hover {
  background: #2b2b37;
  color: #fff;
}
.tp-body {
  padding: 12px 14px !important;
}
.tp-save {
  padding: 10px;
  border: 1px solid #26262f;
  border-radius: 9px;
  background: #1d1d26;
  margin-bottom: 12px;
}
.tp-save-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tp-input {
  flex: 1;
  min-width: 0;
  padding: 6px 9px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #17171f;
  color: #e2e2f0;
  font-size: 12px;
  outline: none;
}
.tp-input:focus {
  border-color: #4a67b4;
}
.tp-hint {
  margin: 7px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: #8b8ba2;
}
.tp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 22px 12px;
  color: #7e7e96;
  text-align: center;
}
.tp-empty p {
  margin: 0;
  font-size: 12px;
}
.tp-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 300px;
  overflow-y: auto;
}
.tp-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border: 1px solid #26262f;
  border-radius: 9px;
  background: #1d1d26;
  margin-bottom: 6px;
}
.tp-meta {
  flex: 1;
  min-width: 0;
}
.tp-name {
  font-size: 13px;
  color: #e6e6f2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tp-sub,
.tp-date {
  font-size: 11px;
  color: #8b8ba2;
  margin-top: 2px;
}
.tp-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.tp-note {
  margin: 10px 0 0;
  font-size: 11px;
  color: #6f6f86;
  line-height: 1.5;
}
</style>
