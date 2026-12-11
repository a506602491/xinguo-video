<script setup lang="ts">
/**
 * 水印：加 logo 水印和去除水印都收在这一页，左侧导航直接能看见。
 * 这里只放入口和最常用的几项，大小、透明度、强度、跟踪仍在右侧属性面板调。
 */
import { computed, ref } from "vue";
import { useAlert } from "../../useAlert";
import {
  addOverlayClip,
  captureOnce,
  clipAtTime,
  commitCapture,
  displayTracks,
  duration as projectDuration,
  patchClip,
  selectClip,
  selectedClip,
  ui,
} from "../project";
import { assetById, assetUsable, assets, importPicked } from "../media/library";
import { kindOfName, pickMediaFiles } from "../media/localFiles";
import type { Clip, WmMode } from "../types";

const { success: alertSuccess, error: alertError } = useAlert();

/* ------------------------------------------------------------ 加 logo 水印 */

const logoImages = computed(() => assets.filter((a) => a.kind === "image" && assetUsable(a)));
const logoId = ref("");
const logoAsset = computed(() => logoImages.value.find((a) => a.id === logoId.value) ?? logoImages.value[0] ?? null);
const logoImporting = ref(false);

async function onImportLogo() {
  if (logoImporting.value) return;
  logoImporting.value = true;
  try {
    const picked = (await pickMediaFiles()).filter((p) => kindOfName(p.name) === "image");
    if (!picked.length) return;
    const before = new Set(assets.map((a) => a.id));
    const { failed } = await importPicked(picked);
    const added = assets.filter((a) => !before.has(a.id) && a.kind === "image");
    if (!added.length) {
      alertError(failed.length ? `这些图没导进来：${failed.join("；")}` : "没有可以用的图片");
      return;
    }
    logoId.value = added[0].id;
    alertSuccess(`已导入 ${added.length} 张 logo 图，挑一个角就能铺成水印`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入 logo 失败");
  } finally {
    logoImporting.value = false;
  }
}

interface WatermarkSpot {
  id: string;
  name: string;
  x: number;
  y: number;
}

const WATERMARK_SPOTS: WatermarkSpot[] = [
  { id: "tl", name: "左上", x: 0.1, y: 0.1 },
  { id: "tr", name: "右上", x: 0.9, y: 0.1 },
  { id: "bl", name: "左下", x: 0.1, y: 0.9 },
  { id: "br", name: "右下", x: 0.9, y: 0.9 },
];

/** 水印铺满整条：0 秒开始、时长等于当前成片，落在单独一条视频轨上 */
function onAddWatermark(spot: WatermarkSpot) {
  const asset = logoAsset.value;
  if (!asset) {
    alertError("先在素材库导入一张 logo 图片，或用上面的「导入 logo」");
    return;
  }
  const total = Math.max(1, projectDuration.value);
  addOverlayClip(asset, {
    at: 0,
    duration: total,
    patch: { scale: 0.12, x: spot.x, y: spot.y, opacity: 0.75 },
  });
  alertSuccess(`已把「${asset.name}」铺成${spot.name}角水印，占满整条时间线`);
}

/* ------------------------------------------------------------ 去除水印 */

const WM_MODE_CHOICES: { id: WmMode; label: string; hint: string }[] = [
  { id: "blur", label: "模糊", hint: "把框里的画面糊掉，水印淡到看不清；背景细节也会一起糊" },
  { id: "mosaic", label: "马赛克", hint: "压成格子，能明显看出是刻意遮住的" },
  { id: "inpaint", label: "修复", hint: "拿四周像素往里补；纯色墙、天空、桌面最好，复杂纹理会糊" },
];

/** 当前选中的片段能不能去水印：视频、有素材、非复合片段、非调整层 */
const target = computed<Clip | null>(() => {
  const c = selectedClip.value;
  return c && c.kind === "video" && c.assetId && !c.compoundId && !c.adjustment ? c : null;
});
const targetName = computed(() => (target.value?.assetId ? assetById(target.value.assetId)?.name : "") || "未命名片段");

/** 播放头处最上面那段能去水印的视频：没选中时一键替用户选上 */
const playheadClip = computed<Clip | null>(() => {
  for (const track of displayTracks.value) {
    if (track.kind !== "video" || track.hidden) continue;
    const c = clipAtTime(track, ui.playhead);
    if (c && c.kind === "video" && c.assetId && !c.compoundId && !c.adjustment) return c;
  }
  return null;
});

function pickAtPlayhead() {
  const c = playheadClip.value;
  if (!c) return;
  selectClip(c.id);
  alertSuccess("已选中播放头处的视频，点「在画面上框水印」");
}

/** 框选和画布上的其它拖动工具互斥，逻辑和属性面板一致 */
function onToggleBox() {
  const next = !ui.wmEdit;
  if (next) {
    ui.maskEdit = "";
    ui.mosaicPaint = false;
    ui.erasePaint = false;
    ui.cropMode = false;
  }
  ui.wmEdit = next;
}

function editWm(patch: Partial<Clip>) {
  const c = target.value;
  if (!c) return;
  captureOnce();
  patchClip(c.id, patch);
  commitCapture();
}
</script>

<template>
  <div class="wm-panel">
    <div class="wm-sec">
      <h4>加 logo 水印</h4>
      <div class="wm-row">
        <select v-if="logoImages.length" v-model="logoId" class="wm-select">
          <option v-for="a in logoImages" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
        <span v-else class="wm-empty">素材库里还没有图片</span>
        <button type="button" class="wm-btn" :disabled="logoImporting" @click="onImportLogo">
          <v-icon icon="mdi-image-plus" size="14"></v-icon>
          {{ logoImporting ? "导入中…" : "导入 logo" }}
        </button>
      </div>
      <div class="wm-spots">
        <button
          v-for="s in WATERMARK_SPOTS"
          :key="s.id"
          type="button"
          class="wm-btn"
          :disabled="!logoAsset"
          :title="`把 logo 铺到${s.name}角，占满整条时间线`"
          @click="onAddWatermark(s)"
        >
          {{ s.name }}角
        </button>
      </div>
    </div>

    <div class="wm-sec">
      <h4>去除水印</h4>
      <template v-if="target">
        <p class="wm-target">当前片段：{{ targetName }}</p>
        <div class="wm-row">
          <button
            type="button"
            class="wm-btn primary"
            :class="{ on: ui.wmEdit }"
            :title="ui.wmEdit ? '退出框选' : '在预览画面上按住拉一个框，框住水印'"
            @click="onToggleBox"
          >
            <v-icon icon="mdi-selection-drag" size="14"></v-icon>
            {{ ui.wmEdit ? "结束框选" : "在画面上框水印" }}
          </button>
          <button
            type="button"
            class="wm-btn"
            :class="{ on: target.wmOn }"
            title="这一段是否处理水印框里的画面"
            @click="editWm({ wmOn: !target.wmOn })"
          >
            <v-icon :icon="target.wmOn ? 'mdi-toggle-switch' : 'mdi-toggle-switch-off-outline'" size="14"></v-icon>
            {{ target.wmOn ? "已开启" : "开启" }}
          </button>
        </div>
        <div class="wm-modes">
          <button
            v-for="m in WM_MODE_CHOICES"
            :key="m.id"
            type="button"
            class="wm-btn"
            :class="{ on: target.wmMode === m.id }"
            :title="m.hint"
            @click="editWm({ wmMode: m.id, wmOn: true })"
          >
            {{ m.label }}
          </button>
        </div>
      </template>
      <template v-else>
        <p class="wm-note">先选中时间线上的视频片段，也可以直接选播放头处的画面。</p>
        <button
          type="button"
          class="wm-btn"
          :disabled="!playheadClip"
          :title="playheadClip ? '选中播放头处最上面的视频片段' : '把播放头拖到有视频的位置'"
          @click="pickAtPlayhead"
        >
          <v-icon icon="mdi-cursor-default-click-outline" size="14"></v-icon>
          {{ playheadClip ? "选中播放头处的视频" : "播放头处没有视频" }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.wm-panel {
  padding: 10px;
  overflow-y: auto;
  height: 100%;
  min-height: 0;
}
.wm-sec {
  margin-bottom: 16px;
}
.wm-sec h4 {
  font-size: 11px;
  font-weight: 600;
  color: #a4a4bc;
  margin-bottom: 7px;
  letter-spacing: 0.4px;
}
.wm-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 7px;
}
.wm-select {
  flex: 1;
  min-width: 0;
  padding: 5px 7px;
  border: 1px solid #2e2e39;
  border-radius: 6px;
  background: #1d1d26;
  color: #e2e2f0;
  font-size: 11px;
}
.wm-select option {
  background: #1d1d26;
  color: #e2e2f0;
}
.wm-empty {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: #7d7d94;
}
.wm-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 9px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: #21212a;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
}
.wm-btn:hover:not(:disabled) {
  background: #2b2b37;
  color: #fff;
}
.wm-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.wm-btn.on {
  border-color: #4a67b4;
  background: #26304a;
  color: #fff;
}
.wm-btn.primary {
  border-color: #3f5da8;
  background: #24345c;
  color: #fff;
}
.wm-spots {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 5px;
}
.wm-spots .wm-btn {
  justify-content: center;
  padding: 6px 0;
  border-radius: 6px;
}
.wm-modes {
  display: flex;
  gap: 5px;
  margin-bottom: 7px;
}
.wm-modes .wm-btn {
  flex: 1;
  justify-content: center;
  border-radius: 6px;
}
.wm-target {
  margin-bottom: 6px;
  overflow: hidden;
  color: #cfcede;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wm-note {
  margin-top: 6px;
  color: #7d7d94;
  font-size: 10px;
  line-height: 1.5;
}
</style>
