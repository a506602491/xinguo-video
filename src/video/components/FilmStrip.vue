<script setup lang="ts">
/**
 * 时间线片段上的胶片条。
 *
 * 一格 = 素材里的一小段时间：格子宽度按素材画面比例算，所以图不会被拉扁或裁掉；
 * 每一格取的是「片内这一秒对应素材里的那一秒」的缩略图，取哪一段、变速多少都按同一套换算。
 *
 * 单独成一个组件是为了不跟着播放头重画：父级每帧都在动播放头，胶片只认缩放、滚动和片段参数。
 */
import { computed } from "vue";
import { assetById } from "../media/library";
import { ui } from "../project";
import type { Clip } from "../types";

const props = defineProps<{ clip: Clip; vpw: number }>();

/** 片段里的可用高度：轨道 56 − 上下各 3px − 上下各 1px 边框 */
const FILM_H = 48;

const tileW = computed(() => {
  const a = assetById(props.clip.assetId);
  const w = a?.width || 16;
  const h = a?.height || 9;
  return Math.max(14, Math.min(320, Math.round((FILM_H * w) / h)));
});

const span = computed(() => Math.max(200, props.vpw * 1.25));

/** 按「一屏多一点」为一段重算：滚一下重画所有片段太费，跨段时才换一批格子 */
const bucket = computed(() => Math.floor(ui.scrollLeft / span.value));

interface FilmTile { key: string; src: string; left: number; w: number }

const tiles = computed<FilmTile[]>(() => {
  const clip = props.clip;
  const asset = assetById(clip.assetId);
  const thumbs = asset?.thumbs ?? [];
  const clipW = Math.max(1, clip.duration * ui.zoom);
  const tw = tileW.value;
  // 抽帧失败时不留空 img：无 src 的 img 在 Chromium 里就是「图片丢失」那个小图标
  if (!thumbs.length) return [];
  const total = Math.max(1, Math.ceil(clipW / tw));
  // 只画可视区附近的格子：放大后一个长片段能有一两千格，全画会卡死
  const leftPx = bucket.value * span.value - clip.start * ui.zoom;
  // 滚动位置在同一段里可以是段尾，可视区会再往外伸一屏，右边多铺一屏才不露空白
  const rightPx = leftPx + span.value + props.vpw;
  const first = Math.max(0, Math.floor((leftPx - tw) / tw));
  const last = Math.min(total - 1, Math.ceil((rightPx + tw) / tw));
  const srcDur = Math.max(0.001, asset?.duration || 1);
  const speed = clip.speed || 1;
  const out: FilmTile[] = [];
  for (let i = first; i <= last; i++) {
    // 格子中心 → 片内秒数 → 素材秒数，再找最近的采样图
    const t = clip.sourceIn + (((i + 0.5) * tw) / ui.zoom) * speed;
    const idx = Math.min(thumbs.length - 1, Math.max(0, Math.floor((t / srcDur) * thumbs.length)));
    out.push({
      key: `${clip.id}-${i}`,
      src: thumbs[idx],
      left: i * tw,
      w: Math.min(tw, clipW - i * tw),
    });
  }
  return out;
});
</script>

<template>
  <div class="film">
    <div v-if="!tiles.length" class="film-empty">
      <v-icon icon="mdi-filmstrip" size="14"></v-icon>
      <span>缩略图待生成</span>
    </div>
    <img
      v-for="t in tiles"
      :key="t.key"
      :src="t.src"
      :style="{ left: `${t.left}px`, width: `${t.w}px` }"
      alt=""
      draggable="false"
    />
  </div>
</template>

<style scoped>
.film {
  position: absolute;
  inset: 0;
  overflow: hidden;
}
.film-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: #6d6d84;
  font-size: 11px;
  pointer-events: none;
}
.film img {
  position: absolute;
  top: 0;
  height: 100%;
  /* 格子宽度就是按画面比例算的，cover 只兜住像素取整的小数误差 */
  object-fit: cover;
  opacity: 0.94;
}
</style>
