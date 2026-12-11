<script setup lang="ts">
/**
 * 多机位：选中几条视频轨上的片段建组，播放中点机位就在播放头切一路。
 * 切点只影响「播哪一路」，片段本身都不动；画面、音量跟着当前机位走，导出也按切点出声。
 */
import { computed, ref, watch } from "vue";
import { assetById } from "../media/library";
import {
  activeAngle,
  addMulticamCut,
  createMulticamFromSelection,
  multicamAngles,
  multicamClips,
  removeMulticamCut,
  removeMulticamGroup,
  renameMulticamGroup,
} from "../multicam";
import { project, seek, ui } from "../project";
import { timecode } from "../session";
import { useAlert } from "../../useAlert";

const { success: alertSuccess, warning: alertWarning, error: alertError } = useAlert();

const groupId = ref("");

watch(
  () => project.multicamGroups.map((g) => g.id).join(","),
  () => {
    if (!project.multicamGroups.some((g) => g.id === groupId.value)) groupId.value = project.multicamGroups[0]?.id ?? "";
  },
  { immediate: true }
);

const group = computed(() => project.multicamGroups.find((g) => g.id === groupId.value) ?? null);
const angles = computed(() => (group.value ? multicamAngles(group.value.id) : []));
const clips = computed(() => (group.value ? multicamClips(group.value.id) : []));
const playingAngle = computed(() => (group.value ? activeAngle(group.value.id, ui.playhead) : -1));

const thumbOf = (angle: number): string => {
  const hit = angles.value.find((a) => a.angle === angle);
  return hit?.clip.assetId ? assetById(hit.clip.assetId)?.thumb || "" : "";
};

const nameOf = (angle: number): string => {
  const hit = angles.value.find((a) => a.angle === angle);
  return (hit?.clip.assetId ? assetById(hit.clip.assetId)?.name : "") || `机位 ${angle + 1}`;
};

function onCreate() {
  const res = createMulticamFromSelection();
  if (!res.group) {
    alertWarning(res.reason || "建不了多机位组");
    return;
  }
  groupId.value = res.group.id;
  const aligned = res.align && res.align.moved ? `，已按波形对齐 ${res.align.moved} 路` : "";
  alertSuccess(`已建立「${res.group.name}」：${clips.value.length} 路素材${aligned}。播放中点机位按钮就能切画面`);
}

function onCut(angle: number) {
  if (!group.value) return;
  if (!addMulticamCut(group.value.id, ui.playhead, angle)) {
    alertError("这个机位已经没有片段了，先检查时间线");
    return;
  }
  alertSuccess(`已在 ${timecode(ui.playhead)} 切到「${nameOf(angle)}」`);
}

function onRemoveCut(time: number) {
  if (!group.value) return;
  if (!removeMulticamCut(group.value.id, time)) alertWarning("至少留一个切点，不然这组没有可播的机位");
}

function onRename(e: Event) {
  if (!group.value) return;
  const value = (e.target as HTMLInputElement).value;
  if (!renameMulticamGroup(group.value.id, value)) (e.target as HTMLInputElement).value = group.value.name;
}

function onRemove() {
  if (!group.value) return;
  const name = group.value.name;
  if (removeMulticamGroup(group.value.id)) alertSuccess(`已解散「${name}」，各路片段都留在原轨道上`);
}

function seekCut(time: number) {
  seek(time);
}
</script>

<template>
  <div class="mc-panel">
    <div class="mc-head">
      <!-- <p class="mc-lead">
        几条机位素材各占一条视频轨，建组后播放中点机位就能切画面；切点写在这组里，片段本身不动。
      </p> -->
      <button type="button" class="mc-create" @click="onCreate">
        <v-icon icon="mdi-camcorder" size="16"></v-icon>
        用选中片段建多机位
      </button>
      <p class="mc-note">先选中至少两段视频，每段在一条自己的视频轨上；建组时会按波形自动对齐。</p>
    </div>

    <div v-if="!project.multicamGroups.length" class="mc-empty">
      <v-icon icon="mdi-video-switch-outline" size="30"></v-icon>
      <p>还没有多机位组</p>
      <span>把双机位/访谈的两路素材铺到两条视频轨，再一起选中</span>
    </div>

    <template v-else>
      <div class="mc-groups">
        <button
          v-for="g in project.multicamGroups"
          :key="g.id"
          type="button"
          class="mc-group"
          :class="{ on: g.id === groupId }"
          @click="groupId = g.id"
        >
          {{ g.name }}
          <span>{{ multicamClips(g.id).length }} 路</span>
        </button>
      </div>

      <template v-if="group">
        <div class="mc-name">
          <input :value="group.name" type="text" maxlength="40" @change="onRename" />
          <button type="button" class="mc-danger" title="解散后片段留在原轨道" @click="onRemove">解散</button>
        </div>

        <div class="mc-angles">
          <button
            v-for="a in angles"
            :key="a.angle"
            type="button"
            class="mc-angle"
            :class="{ live: playingAngle === a.angle }"
            :title="`在 ${timecode(ui.playhead)} 切到这一路`"
            @click="onCut(a.angle)"
          >
            <span class="mc-thumb">
              <img v-if="thumbOf(a.angle)" :src="thumbOf(a.angle)" alt="" />
              <v-icon v-else icon="mdi-video-outline" size="18"></v-icon>
            </span>
            <b>机位 {{ a.angle + 1 }}</b>
            <i>{{ nameOf(a.angle) }}</i>
            <em v-if="playingAngle === a.angle">正在播</em>
          </button>
        </div>

        <p class="mc-note">点一下＝在播放头打一个切点；播放中也能点，画面和声音会立刻换到这一路。</p>

        <div class="mc-cuts-head">
          <h5>切点 {{ group.cuts.length }}</h5>
          <span>点时间码跳过去</span>
        </div>
        <div class="mc-cuts">
          <div v-for="cut in group.cuts" :key="`${cut.time}-${cut.angle}`" class="mc-cut">
            <button type="button" class="mc-time" @click="seekCut(cut.time)">{{ timecode(cut.time) }}</button>
            <span>{{ nameOf(cut.angle) }}</span>
            <button type="button" class="mc-del" title="删掉这个切点" @click="onRemoveCut(cut.time)">
              <v-icon icon="mdi-close" size="13"></v-icon>
            </button>
          </div>
        </div>

        <p class="mc-note">
          切点只决定播哪一路；每路的画面、调色、音量还在时间线上各自那段里改，导出按切点出声。
        </p>
      </template>
    </template>
  </div>
</template>

<style scoped>
.mc-panel {
  padding: 10px;
  overflow-y: auto;
  height: 100%;
  min-height: 0;
}
.mc-head {
  margin-bottom: 12px;
}
.mc-lead {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.6;
  color: #9a9ab0;
}
.mc-create {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 32px;
  border: 1px dashed #3d3d4c;
  border-radius: 7px;
  background: #1d1d26;
  color: #cfcede;
  font-size: 12px;
  cursor: pointer;
}
.mc-create:hover {
  border-color: #4a67b4;
  color: #fff;
}
.mc-note {
  margin: 6px 0 0;
  font-size: 11px;
  line-height: 1.55;
  color: #7f7f95;
}
.mc-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 26px 10px;
  color: #6b6b80;
  text-align: center;
}
.mc-empty p {
  margin: 0;
  font-size: 12px;
  color: #a4a4bc;
}
.mc-empty span {
  font-size: 11px;
  line-height: 1.5;
}
.mc-groups {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 10px;
}
.mc-group {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: transparent;
  color: #8b8ba2;
  font-size: 11px;
  cursor: pointer;
}
.mc-group span {
  color: #5f5f73;
}
.mc-group.on {
  border-color: #4a67b4;
  background: #2a3352;
  color: #dfe7ff;
}
.mc-name {
  display: flex;
  gap: 6px;
  margin-bottom: 10px;
}
.mc-name input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid #2e2e39;
  border-radius: 6px;
  background: #1b1b23;
  color: #d6d6e0;
  font-size: 12px;
}
.mc-danger {
  padding: 0 10px;
  border: 1px solid #4a2a2a;
  border-radius: 6px;
  background: #2a1a1a;
  color: #ff9f9f;
  font-size: 11px;
  cursor: pointer;
}
.mc-angles {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mc-angle {
  display: grid;
  grid-template-columns: 46px 1fr auto;
  grid-template-areas: "thumb name live" "thumb file live";
  align-items: center;
  gap: 0 8px;
  padding: 6px;
  border: 1px solid #2e2e39;
  border-radius: 8px;
  background: #1b1b23;
  color: #d6d6e0;
  text-align: left;
  cursor: pointer;
}
.mc-angle:hover {
  border-color: #4a67b4;
}
.mc-angle.live {
  border-color: #ff3b30;
  background: #2a1d1d;
}
.mc-thumb {
  grid-area: thumb;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 30px;
  border-radius: 5px;
  overflow: hidden;
  background: #101016;
}
.mc-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.mc-angle b {
  grid-area: name;
  font-size: 12px;
  font-weight: 600;
}
.mc-angle i {
  grid-area: file;
  font-style: normal;
  font-size: 10px;
  color: #7f7f95;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mc-angle em {
  grid-area: live;
  font-style: normal;
  font-size: 10px;
  color: #ff8b84;
}
.mc-cuts-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 14px 0 6px;
}
.mc-cuts-head h5 {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  color: #a4a4bc;
}
.mc-cuts-head span {
  font-size: 10px;
  color: #6b6b80;
}
.mc-cuts {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.mc-cut {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 5px;
  border-radius: 5px;
  background: #1b1b23;
  font-size: 11px;
  color: #9a9ab0;
}
.mc-time {
  padding: 1px 6px;
  border: 1px solid #2e2e39;
  border-radius: 4px;
  background: #22222c;
  color: #cfcede;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.mc-del {
  margin-left: auto;
  border: none;
  background: transparent;
  color: #7f7f95;
  cursor: pointer;
}
.mc-del:hover {
  color: #ff8b84;
}
</style>
