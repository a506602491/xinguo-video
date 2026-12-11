<script setup lang="ts">
/**
 * 自动存档历史版本：桌面版每分钟最多留一份快照（只留最近 30 份），
 * 剪崩了/改飞了可以挑一份回滚，不必指望自己记得存过文件。
 *
 * 回滚本身由外层执行（它知道怎么装工程、怎么重置引擎），这里只负责选版本和读内容。
 */
import { ref, watch } from "vue";
import { useAlert } from "../../useAlert";
import { useConfirm } from "../../useConfirm";
import { isShell } from "../media/localFiles";
import { autosaveVersions, readAutosaveVersion, type AutoVersion } from "../projectFile";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: "update:open", v: boolean): void;
  (e: "restore", text: string, label: string): void;
}>();

const { error: alertError } = useAlert();
const { open: openConfirm } = useConfirm();

const rows = ref<AutoVersion[]>([]);
const loading = ref(false);
const busy = ref(0);

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function fmt(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const day = d.toDateString() === today.toDateString() ? "今天" : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function load() {
  loading.value = true;
  rows.value = await autosaveVersions();
  loading.value = false;
}

watch(
  () => props.open,
  (v) => {
    if (v) void load();
  }
);

async function restore(v: AutoVersion) {
  const ok = await openConfirm({
    title: "回到这一版",
    message: `把当前工程换成 ${fmt(v.savedAt)} 的自动快照？还没另存到文件的改动会被这一版盖掉，可以先取消、手动存一份再回来。`,
    confirmText: "恢复这一版",
  });
  if (!ok) return;
  busy.value = v.id;
  const text = await readAutosaveVersion(v.id);
  busy.value = 0;
  if (!text) {
    alertError("这份快照读不出来，可能已经被清理掉了");
    return;
  }
  emit("restore", text, fmt(v.savedAt));
  emit("update:open", false);
}
</script>

<template>
  <v-dialog :model-value="open" max-width="560" persistent @update:model-value="emit('update:open', $event)">
    <v-card class="hv-card" rounded="lg">
      <v-card-title class="hv-title">
        <v-icon icon="mdi-history" size="18"></v-icon>
        自动存档历史版本
        <button type="button" class="hv-close" title="关闭" @click="emit('update:open', false)">
          <v-icon icon="mdi-close" size="18"></v-icon>
        </button>
      </v-card-title>

      <v-card-text class="hv-body">
        <p class="hv-lead">剪的时候每分钟最多留一份快照（内容变了才留），最多 30 份。挑一份能把当前工程换回去。</p>

        <div v-if="!isShell()" class="hv-empty">
          <v-icon icon="mdi-monitor-off" size="28"></v-icon>
          <p>浏览器预览版没有历史版本：自动存档只能落在 localStorage 里。装桌面版才有 SQLite 快照。</p>
        </div>

        <div v-else-if="loading" class="hv-empty">
          <v-icon icon="mdi-loading" size="24" class="hv-spin"></v-icon>
          <p>正在读存档库…</p>
        </div>

        <div v-else-if="!rows.length" class="hv-empty">
          <v-icon icon="mdi-history" size="28"></v-icon>
          <p>还没有历史版本。剪满一分钟、内容有改动之后会自动留第一份。</p>
        </div>

        <ul v-else class="hv-list">
          <li v-for="v in rows" :key="v.id" class="hv-row">
            <div class="hv-main">
              <span class="hv-time">{{ fmt(v.savedAt) }}</span>
              <span class="hv-name" :title="v.name">{{ v.name || "未命名剪辑" }}</span>
            </div>
            <span class="hv-size">{{ size(v.bytes) }}</span>
            <button type="button" class="hv-btn" :disabled="!!busy" @click="restore(v)">
              {{ busy === v.id ? "读取中…" : "恢复" }}
            </button>
          </li>
        </ul>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.hv-card {
  background: #1b1b22;
  color: #d6d6e0;
}
.hv-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px !important;
  font-size: 14px !important;
  border-bottom: 1px solid #26262f;
}
.hv-close {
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
.hv-close:hover {
  background: #2b2b37;
  color: #fff;
}
.hv-body {
  padding: 12px 14px !important;
}
.hv-lead {
  margin: 0 0 10px;
  font-size: 11px;
  line-height: 1.6;
  color: #9a9ab2;
}
.hv-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 26px 10px;
  color: #7b7b93;
  font-size: 11px;
  text-align: center;
}
.hv-empty p {
  margin: 0;
  max-width: 380px;
  line-height: 1.6;
}
.hv-spin {
  animation: hv-rotate 1.1s linear infinite;
}
@keyframes hv-rotate {
  to {
    transform: rotate(360deg);
  }
}
.hv-list {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 360px;
  overflow-y: auto;
}
.hv-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid #26262f;
  margin-bottom: 5px;
}
.hv-row:hover {
  border-color: #3a3a4c;
  background: #20202a;
}
.hv-main {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.hv-time {
  font-size: 11px;
  color: #cfcede;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.hv-name {
  font-size: 10px;
  color: #8b8ba2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hv-size {
  font-size: 10px;
  color: #6f6f88;
  font-variant-numeric: tabular-nums;
}
.hv-btn {
  height: 24px;
  padding: 0 12px;
  border: 1px solid #3d4a6b;
  border-radius: 5px;
  background: #27304a;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
}
.hv-btn:hover:not(:disabled) {
  border-color: #4a67b4;
  background: #2f3c5c;
  color: #fff;
}
.hv-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
