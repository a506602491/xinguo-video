<script setup lang="ts">
/**
 * 素材整理弹窗：标签、颜色标记、置顶、所属分组。
 *
 * 单个素材进来就是编辑它的现状；多选进来时标签/颜色/置顶/分组都按「不修改」起步，
 * 只应用用户明确点过的项，避免批量操作把每个素材各自的标签冲掉。
 * 这里只改素材库的组织信息，不动素材 id，所以时间线上怎么引用都不受影响。
 */
import { computed, ref, watch } from "vue";
import { assets } from "../media/library";
import {
  ASSET_COLORS,
  addTagToAssets,
  allTags,
  groupRows,
  metaOf,
  removeTagFromAssets,
  setAssetColor,
  setAssetPinned,
  setAssetsColor,
  setAssetsGroup,
  setAssetsPinned,
  setAssetTags,
  type AssetColor,
} from "../media/organize";

const props = defineProps<{ open: boolean; ids: string[] }>();
const emit = defineEmits<{ (e: "update:open", value: boolean): void }>();

const nameOf = (id: string) => assets.find((a) => a.id === id)?.name ?? "素材";

const single = computed(() => props.ids.length === 1);
const title = computed(() =>
  single.value ? `整理「${nameOf(props.ids[0] ?? "")}」` : `整理 ${props.ids.length} 个素材`
);

/** 颜色：空串 = 不修改（批量时默认） */
const colorDraft = ref<AssetColor | "">("");
/** 置顶：null = 不修改 */
const pinDraft = ref<boolean | null>(null);
/** 分组：null = 不修改；空串 = 未分组 */
const groupDraft = ref<string | null>(null);
/** 标签操作：加 / 去；批量时只对点过的标签生效 */
const addTags = ref<string[]>([]);
const removeTags = ref<string[]>([]);
const tagInput = ref("");

/** 多选时显示的是「共同标签」，单选时就是这个素材的标签 */
const baseTags = computed(() => {
  const metas = props.ids.map((id) => metaOf(id));
  if (!metas.length) return [];
  if (metas.length === 1) return [...metas[0].tags];
  return metas[0].tags.filter((t) => metas.every((m) => m.tags.includes(t)));
});

const shownTags = computed(() => {
  const out = baseTags.value.filter((t) => !removeTags.value.includes(t));
  for (const t of addTags.value) if (!out.includes(t)) out.push(t);
  return out;
});

const groupOptions = computed(() => groupRows(new Set()).map((row) => ({ id: row.group.id, name: row.group.name, depth: row.depth })));
const libraryTags = computed(() => allTags.value.map((t) => t.tag));

function reset() {
  const metas = props.ids.map((id) => metaOf(id));
  const first = metas[0];
  const allSame = (a: string | boolean, b: string | boolean) => a === b;
  if (single.value && first) {
    colorDraft.value = first.color;
    pinDraft.value = first.pinned;
    groupDraft.value = first.groupId;
  } else {
    colorDraft.value = first && metas.every((m) => allSame(m.color, first.color)) ? first.color : "";
    pinDraft.value = first && metas.every((m) => allSame(m.pinned, first.pinned)) ? first.pinned : null;
    groupDraft.value = first && metas.every((m) => allSame(m.groupId, first.groupId)) ? first.groupId : null;
  }
  addTags.value = [];
  removeTags.value = [];
  tagInput.value = "";
}

watch(
  () => props.open,
  (open) => {
    if (open) reset();
  }
);

function toggleShownTag(tag: string) {
  if (addTags.value.includes(tag)) {
    addTags.value = addTags.value.filter((t) => t !== tag);
    return;
  }
  if (baseTags.value.includes(tag)) removeTags.value = [...removeTags.value, tag];
  else addTags.value = [...addTags.value, tag];
}

function toggleLibraryTag(tag: string) {
  if (addTags.value.includes(tag)) addTags.value = addTags.value.filter((t) => t !== tag);
  else {
    removeTags.value = removeTags.value.filter((t) => t !== tag);
    addTags.value = [...addTags.value, tag];
  }
}

function commitTagInput() {
  for (const raw of tagInput.value.split(/[,，\s]+/)) {
    const tag = raw.trim().replace(/^#/, "").slice(0, 24);
    if (!tag) continue;
    if (!addTags.value.includes(tag)) addTags.value = [...addTags.value, tag];
    removeTags.value = removeTags.value.filter((t) => t !== tag);
  }
  tagInput.value = "";
}

function apply() {
  const ids = props.ids;
  if (!ids.length) {
    emit("update:open", false);
    return;
  }
  if (single.value) {
    setAssetTags(ids[0], shownTags.value);
  } else {
    for (const t of addTags.value) addTagToAssets(ids, t);
    for (const t of removeTags.value) removeTagFromAssets(ids, t);
  }
  if (colorDraft.value !== "") {
    if (single.value) setAssetColor(ids[0], colorDraft.value);
    else setAssetsColor(ids, colorDraft.value);
  }
  if (pinDraft.value !== null) {
    if (single.value) setAssetPinned(ids[0], pinDraft.value);
    else setAssetsPinned(ids, pinDraft.value);
  }
  if (groupDraft.value !== null) setAssetsGroup(ids, groupDraft.value);
  emit("update:open", false);
}
</script>

<template>
  <v-dialog :model-value="open" max-width="460" @update:model-value="emit('update:open', $event)">
    <v-card class="mo-card" rounded="lg">
      <v-card-title class="mo-title">
        <v-icon icon="mdi-tag-multiple-outline" size="16"></v-icon>
        {{ title }}
        <button type="button" class="mo-close" @click="emit('update:open', false)">
          <v-icon icon="mdi-close" size="16"></v-icon>
        </button>
      </v-card-title>
      <v-card-text class="mo-body">
        <div class="mo-sec">
          <span class="mo-label">颜色标记</span>
          <div class="mo-colors">
            <button
              type="button"
              class="mo-color none"
              :class="{ on: colorDraft === 'none' }"
              title="不标记颜色"
              @click="colorDraft = 'none'"
            >
              <v-icon icon="mdi-close" size="11"></v-icon>
            </button>
            <button
              v-for="c in ASSET_COLORS"
              :key="c.id"
              type="button"
              class="mo-color"
              :class="{ on: colorDraft === c.id }"
              :style="{ background: c.dot }"
              :title="c.name"
              @click="colorDraft = c.id"
            ></button>
          </div>
          <span v-if="!single" class="mo-hint">不点就是保持各素材原来的颜色</span>
        </div>

        <div class="mo-sec">
          <span class="mo-label">置顶</span>
          <div class="mo-chips">
            <button v-if="!single" type="button" class="mo-chip" :class="{ on: pinDraft === null }" @click="pinDraft = null">
              不修改
            </button>
            <button type="button" class="mo-chip" :class="{ on: pinDraft === true }" @click="pinDraft = true">
              <v-icon icon="mdi-pin" size="12"></v-icon> 置顶
            </button>
            <button type="button" class="mo-chip" :class="{ on: pinDraft === false }" @click="pinDraft = false">取消置顶</button>
          </div>
        </div>

        <div class="mo-sec">
          <span class="mo-label">所属分组</span>
          <select v-model="groupDraft" class="mo-select">
            <option v-if="!single" :value="null">不修改</option>
            <option value="">未分组</option>
            <option v-for="g in groupOptions" :key="g.id" :value="g.id">
              {{ "　".repeat(g.depth) }}{{ g.name }}
            </option>
          </select>
        </div>

        <div class="mo-sec">
          <span class="mo-label">标签</span>
          <div class="mo-chips">
            <button
              v-for="tag in shownTags"
              :key="tag"
              type="button"
              class="mo-chip tag"
              :title="`去掉「${tag}」`"
              @click="toggleShownTag(tag)"
            >
              #{{ tag }} <v-icon icon="mdi-close" size="11"></v-icon>
            </button>
            <span v-if="!shownTags.length" class="mo-hint">还没有标签</span>
          </div>
          <div class="mo-tag-input">
            <input
              v-model="tagInput"
              type="text"
              maxlength="120"
              placeholder="输入标签，回车或逗号添加"
              @keydown.enter.prevent="commitTagInput"
            />
            <button type="button" :disabled="!tagInput.trim()" @click="commitTagInput">添加</button>
          </div>
          <div v-if="libraryTags.length" class="mo-chips mo-lib-tags">
            <span class="mo-hint">已有标签：</span>
            <button
              v-for="tag in libraryTags"
              :key="tag"
              type="button"
              class="mo-chip"
              :class="{ on: addTags.includes(tag) }"
              @click="toggleLibraryTag(tag)"
            >
              #{{ tag }}
            </button>
          </div>
        </div>

        <div class="mo-actions">
          <button type="button" class="mo-btn" @click="emit('update:open', false)">取消</button>
          <button type="button" class="mo-btn primary" @click="apply">应用</button>
        </div>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.mo-card {
  background: #232330 !important;
  color: #e8e8f0;
}
.mo-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  min-width: 0;
}
.mo-close {
  margin-left: auto;
  display: inline-flex;
  padding: 3px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #9c9cb2;
  cursor: pointer;
}
.mo-close:hover {
  background: #2f2f40;
  color: #fff;
}
.mo-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 2px !important;
}
.mo-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mo-label {
  font-size: 11px;
  color: #8b8ba2;
}
.mo-hint {
  font-size: 10px;
  color: #777788;
}
.mo-colors {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.mo-color {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  color: #cfcede;
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.2s ease;
}
.mo-color:hover {
  transform: scale(1.1);
}
.mo-color.on {
  box-shadow: 0 0 0 2px #e8e8f0;
}
.mo-color.none {
  border-color: #4a4a5e;
  background: #2b2b38;
}
.mo-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.mo-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: transparent;
  color: #9999aa;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mo-chip:hover {
  background: #2f2f40;
  color: #e8e8f0;
}
.mo-chip.on {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.18);
  color: #ede7ff;
}
.mo-chip.tag {
  border-color: rgba(123, 66, 245, 0.45);
  background: rgba(123, 66, 245, 0.12);
  color: #cbbcff;
}
.mo-lib-tags {
  margin-top: 2px;
}
.mo-select {
  padding: 6px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 12px;
  outline: none;
}
.mo-select:focus {
  border-color: #7b42f5;
}
.mo-tag-input {
  display: flex;
  gap: 6px;
}
.mo-tag-input input {
  flex: 1;
  min-width: 0;
  padding: 6px 9px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #e8e8f0;
  font-size: 12px;
  outline: none;
  transition: border-color 0.2s ease;
}
.mo-tag-input input:focus {
  border-color: #7b42f5;
  box-shadow: 0 0 0 2px rgba(123, 66, 245, 0.16);
}
.mo-tag-input button {
  padding: 5px 10px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
}
.mo-tag-input button:hover:not(:disabled) {
  border-color: #7b42f5;
  color: #fff;
}
.mo-tag-input button:disabled {
  opacity: 0.45;
  cursor: default;
}
.mo-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}
.mo-btn {
  padding: 5px 12px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 12px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mo-btn:hover {
  border-color: #7b42f5;
  color: #fff;
}
.mo-btn.primary {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.2);
  color: #ede7ff;
}
.mo-btn.primary:hover {
  background: #7b42f5;
  color: #fff;
}
</style>
