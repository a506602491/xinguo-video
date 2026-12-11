<script setup lang="ts">
/**
 * 快捷键一览：分组列出全部键位，点键位后按新组合即可改绑。
 *
 * 改绑时监听的是 window 的捕获阶段并 stopPropagation：编辑器和预览也挂在 window 上，
 * 不拦下来就会出现「录键位的同时把时间线分割了」。弹窗打开期间另有 shortcutGuard 兜底，
 * 就算捕获阶段漏了，背后也不会响应。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  bindingOf,
  bindingOwner,
  eventBinding,
  formatBinding,
  labelOf,
  resetAllBindings,
  resetBinding,
  setBinding,
  shortcutGuard,
  shortcutOverrides,
  type ShortcutDef,
} from "../shortcuts";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", v: boolean): void }>();

const query = ref("");
const capturing = ref("");
const captureError = ref("");

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  const groups = SHORTCUT_GROUPS.map((group) => ({
    group,
    rows: SHORTCUTS.filter((def) => {
      if (def.group !== group) return false;
      if (!q) return true;
      return def.label.toLowerCase().includes(q) || formatBinding(bindingOf(def.id)).toLowerCase().includes(q);
    }),
  }));
  return groups.filter((g) => g.rows.length);
});

function isCustom(def: ShortcutDef): boolean {
  return shortcutOverrides[def.id] !== undefined;
}

function startCapture(id: string) {
  capturing.value = id;
  captureError.value = "";
}

function onKey(e: KeyboardEvent) {
  if (!props.open) return;
  if (!capturing.value) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  if (e.key === "Escape") {
    capturing.value = "";
    captureError.value = "";
    return;
  }
  if (MODIFIER_KEYS.has(e.key)) return;
  const binding = eventBinding(e);
  const owner = bindingOwner(binding, capturing.value);
  if (owner) {
    captureError.value = `${formatBinding(binding)} 已经被「${labelOf(owner)}」占用`;
    return;
  }
  setBinding(capturing.value, binding);
  capturing.value = "";
  captureError.value = "";
}

function onReset(def: ShortcutDef) {
  resetBinding(def.id);
  if (capturing.value === def.id) capturing.value = "";
}

function onResetAll() {
  resetAllBindings();
  capturing.value = "";
  captureError.value = "";
}

watch(
  () => props.open,
  (open) => {
    shortcutGuard.blocked = open;
    if (!open) {
      capturing.value = "";
      captureError.value = "";
      query.value = "";
    }
  }
);

onMounted(() => window.addEventListener("keydown", onKey, true));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey, true);
  shortcutGuard.blocked = false;
});
</script>

<template>
  <v-dialog :model-value="open" max-width="640" @update:model-value="emit('update:open', $event)">
    <v-card class="sc-card" rounded="lg">
      <v-card-title class="sc-title">
        <v-icon icon="mdi-keyboard-outline" size="18"></v-icon>
        快捷键
        <button type="button" class="sc-close" title="关闭" @click="emit('update:open', false)">
          <v-icon icon="mdi-close" size="18"></v-icon>
        </button>
      </v-card-title>

      <div class="sc-tools">
        <input v-model="query" class="sc-search" type="text" placeholder="搜索功能或键位" />
        <button type="button" class="sc-reset-all" @click="onResetAll">全部恢复默认</button>
      </div>

      <p v-if="captureError" class="sc-error">{{ captureError }}</p>

      <div class="sc-list">
        <section v-for="g in filtered" :key="g.group" class="sc-group">
          <h4 class="sc-group-title">{{ g.group }}</h4>
          <div v-for="def in g.rows" :key="def.id" class="sc-row" :class="{ recording: capturing === def.id }">
            <span class="sc-label">{{ def.label }}</span>
            <button
              type="button"
              class="sc-key"
              :class="{ recording: capturing === def.id }"
              :title="capturing === def.id ? '按 Esc 取消' : '点一下再按新的组合键'"
              @click="startCapture(def.id)"
            >
              {{ capturing === def.id ? "请按键…" : formatBinding(bindingOf(def.id)) }}
            </button>
            <button v-if="isCustom(def)" type="button" class="sc-reset" title="恢复默认键位" @click="onReset(def)">
              <v-icon icon="mdi-backup-restore" size="14"></v-icon>
            </button>
            <span v-else class="sc-reset-space"></span>
          </div>
        </section>
        <p v-if="!filtered.length" class="sc-empty">没有匹配的功能</p>
      </div>

      <p class="sc-note">
        Ctrl+Shift+Z 也能重做，Backspace 也能删除——这几组别名固定保留。
        键位只保存在本机，换台电脑要重新设。
      </p>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.sc-card {
  background: #1b1b22 !important;
  color: #e2e2f0;
  border: 1px solid #2a2a35;
  display: flex;
  flex-direction: column;
  max-height: min(82vh, 720px);
}
.sc-title {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 12px 14px !important;
  font-size: 14px !important;
  border-bottom: 1px solid #26262f;
  flex: 0 0 auto;
}
.sc-close {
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
.sc-close:hover {
  background: #2b2b37;
  color: #fff;
}
.sc-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px 6px;
  flex: 0 0 auto;
}
.sc-search {
  flex: 1;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid #2e2e39;
  border-radius: 8px;
  background: #17171f;
  color: #e2e2f0;
  font-size: 12px;
  outline: none;
}
.sc-search:focus {
  border-color: #4a67b4;
}
.sc-reset-all {
  flex: 0 0 auto;
  padding: 5px 10px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #21212a;
  color: #b8b8cc;
  font-size: 11.5px;
  cursor: pointer;
}
.sc-reset-all:hover {
  border-color: #4a67b4;
  color: #dfe7ff;
}
.sc-error {
  margin: 2px 14px 4px;
  padding: 5px 8px;
  border-radius: 6px;
  background: #3a2026;
  color: #f4a2a2;
  font-size: 11.5px;
}
.sc-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 4px 14px 10px;
}
.sc-group + .sc-group {
  margin-top: 6px;
}
.sc-group-title {
  margin: 10px 0 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #7d7d96;
}
.sc-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 2px 4px;
  border-radius: 7px;
}
.sc-row:hover {
  background: #21212a;
}
.sc-row.recording {
  background: #232a3f;
}
.sc-label {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
  color: #cfcede;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sc-key {
  flex: 0 0 auto;
  min-width: 76px;
  padding: 4px 9px;
  border: 1px solid #34343f;
  border-radius: 6px;
  background: #17171f;
  color: #b9c6ea;
  font-size: 11.5px;
  font-family: ui-monospace, Consolas, monospace;
  cursor: pointer;
}
.sc-key:hover {
  border-color: #4a67b4;
  color: #dfe7ff;
}
.sc-key.recording {
  border-color: #ffd166;
  color: #ffd166;
  background: #2b2818;
}
.sc-reset {
  flex: 0 0 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #8b8ba2;
  cursor: pointer;
}
.sc-reset:hover {
  background: #2b2b37;
  color: #dfe7ff;
}
.sc-reset-space {
  flex: 0 0 20px;
}
.sc-empty {
  margin: 18px 0;
  text-align: center;
  font-size: 12px;
  color: #6f6f86;
}
.sc-note {
  flex: 0 0 auto;
  margin: 0;
  padding: 9px 14px 12px;
  border-top: 1px solid #26262f;
  font-size: 11px;
  line-height: 1.6;
  color: #6f6f86;
}
</style>
