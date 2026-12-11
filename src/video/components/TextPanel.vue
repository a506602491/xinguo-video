<script setup lang="ts">
/**
 * 文字与贴纸：点一下就在播放头位置加一段文字轨片段。
 *
 * 贴纸按主题分包，全部是系统 emoji，渲染成文字层——缩放、动画、关键帧跟文字走同一套代码，
 * 导出也不用另备素材，同样没有素材包授权问题。自己的图案走「导入贴纸图」，
 * 进素材库后按小尺寸画中画铺到轨道上。
 */
import { computed, ref, type CSSProperties } from "vue";
import { DEFAULT_TEXT, STICKER_PACKS, TEXT_PRESETS, type TextPreset } from "../presets";
import { addAssetClip, addStickerClip, addTextClip, duration as projectDuration, patchClip, ui } from "../project";
import { assets, importPicked } from "../media/library";
import { kindOfName, pickMediaFiles } from "../media/localFiles";
import type { ShapeKind } from "../types";
import { useAlert } from "../../useAlert";
import { pushRecent, recentTools } from "../recentTools";

const { success: alertSuccess, error: alertError } = useAlert();

const packId = ref(STICKER_PACKS[0].id);
const currentPack = computed(() => STICKER_PACKS.find((p) => p.id === packId.value) ?? STICKER_PACKS[0]);

function onAddPreset(id: string) {
  const preset = TEXT_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  addTextClip({ ...preset.style });
  alertSuccess(`已加「${preset.name}」，在右边面板改内容和样式`);
}

function onAddPlain() {
  addTextClip({ ...DEFAULT_TEXT, text: "新文字" });
  alertSuccess("已加一段文字，在右边面板改内容");
}

function onAddSticker(emoji: string) {
  addStickerClip(emoji);
  alertSuccess("已加一个贴纸，可以拖位置、拉大小");
}

/* ------------------------------------------------ 贴纸搜索与最近使用 */

const stickerQuery = ref("");
const stickerHits = computed(() => {
  const q = stickerQuery.value.trim().toLowerCase();
  if (!q) return [];
  return STICKER_PACKS.flatMap((p) =>
    p.items
      .filter((s) => p.name.toLowerCase().includes(q) || s.toLowerCase().includes(q))
      .map((s) => ({ emoji: s, pack: p.name }))
  ).slice(0, 80);
});

function useSticker(emoji: string, pack: string) {
  pushRecent("sticker", `${pack}:${emoji}`, emoji, pack);
  onAddSticker(emoji);
}

const presetBtnStyle = (p: TextPreset): CSSProperties => ({ background: p.style.background || "#21212a" });

/** 标注图层：和文字同一条轨，拖出来的位置就是最终位置 */
const SHAPE_TOOLS: { id: ShapeKind; name: string; icon: string }[] = [
  { id: "rect", name: "矩形框", icon: "mdi-rectangle-outline" },
  { id: "ellipse", name: "椭圆圈", icon: "mdi-ellipse-outline" },
  { id: "arrow", name: "箭头", icon: "mdi-arrow-top-right" },
  { id: "line", name: "直线", icon: "mdi-vector-line" },
  { id: "freehand", name: "手绘", icon: "mdi-draw" },
];

function onShapeTool(kind: ShapeKind) {
  ui.shapeTool = ui.shapeTool === kind ? "" : kind;
}

/** 预览卡里的字：渐变用 background-clip 抄一遍，发光用 text-shadow 示意 */
function presetTextStyle(p: TextPreset): CSSProperties {
  const s = p.style;
  return {
    fontWeight: s.bold ? 700 : 400,
    fontStyle: s.italic ? "italic" : "normal",
    WebkitTextStroke: s.strokeWidth ? `1px ${s.strokeColor}` : "none",
    color: s.gradientOn ? "transparent" : s.color,
    backgroundImage: s.gradientOn ? `linear-gradient(180deg, ${s.gradientFrom}, ${s.gradientTo})` : undefined,
    WebkitBackgroundClip: s.gradientOn ? "text" : undefined,
    backgroundClip: s.gradientOn ? "text" : undefined,
    textShadow: s.glowSize ? `0 0 6px ${s.glowColor}` : undefined,
  };
}

/* ------------------------------------------------------------ 导入贴纸图 */

const stickerImporting = ref(false);

async function onImportSticker() {
  if (stickerImporting.value) return;
  stickerImporting.value = true;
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
    for (const a of added) {
      const clip = addAssetClip(a, { at: ui.playhead });
      // 默认铺成小尺寸画中画：贴纸一般只占画面一角，太大还得自己缩
      patchClip(clip.id, { scale: 0.25, x: 0.72, y: 0.28 });
    }
    alertSuccess(`已导入 ${added.length} 张贴纸图，按 25% 大小铺在播放头位置`);
    if (failed.length) alertError(`这几个没读出来：${failed.join("；")}`);
  } catch (e) {
    alertError(e instanceof Error ? e.message : "导入贴纸图失败");
  } finally {
    stickerImporting.value = false;
  }
}

/* ------------------------------------------------------------ 片尾卡 / logo 水印 */

interface EndCard {
  id: string;
  title: string;
  sub: string;
}

const END_CARDS: EndCard[] = [
  { id: "thanks", title: "感谢观看", sub: "点赞 · 关注 · 收藏" },
  { id: "next", title: "下期见", sub: "关注不迷路" },
];

/** 片尾卡接在整个工程最后，黑底白字；之后还能单条改文案/字号 */
function onAddEndCard(card: EndCard) {
  const start = projectDuration.value;
  const title = addTextClip(
    { ...DEFAULT_TEXT, text: card.title, fontSize: 96, bold: true, strokeWidth: 0, shadow: false },
    { at: start, duration: 5 }
  );
  patchClip(title.id, { y: 0.44 });
  const sub = addTextClip(
    { ...DEFAULT_TEXT, text: card.sub, fontSize: 40, bold: false, color: "#c9c9d6", strokeWidth: 0, shadow: false },
    { at: start, duration: 5 }
  );
  patchClip(sub.id, { y: 0.58 });
  alertSuccess(`片尾卡已接在 ${Math.floor(start)} 秒之后，占 5 秒；文案在右边面板改`);
}
</script>

<template>
  <div class="text-panel">
    <div class="tp-section">
      <h4>新建文字</h4>
      <button type="button" class="tp-new" @click="onAddPlain">
        <v-icon icon="mdi-format-text" size="16"></v-icon>
        在播放头加一段文字
      </button>
    </div>

    <div class="tp-section">
      <h4>标注图层</h4>
      <div class="tp-shapes">
        <button
          v-for="t in SHAPE_TOOLS"
          :key="t.id"
          type="button"
          class="tp-shape"
          :class="{ on: ui.shapeTool === t.id }"
          @click="onShapeTool(t.id)"
        >
          <v-icon :icon="t.icon" size="16"></v-icon>
          {{ t.name }}
        </button>
      </div>
      <!-- <p class="tp-note">
        {{
          ui.shapeTool
            ? "在预览画面上按住拖出位置，可连续添加；点画面下沿的「完成」退出。"
            : "框、圈、箭头、线、手绘都铺在文字轨上，位置、大小、关键帧、进出场和文字是同一套。"
        }}
      </p> -->
    </div>

    <div class="tp-section">
      <h4>文字样式 / 花字</h4>
      <div class="tp-presets">
        <button
          v-for="p in TEXT_PRESETS"
          :key="p.id"
          type="button"
          class="tp-preset"
          :style="presetBtnStyle(p)"
          @click="onAddPreset(p.id)"
        >
          <span :style="presetTextStyle(p)">{{ p.name }}</span>
        </button>
      </div>
      <!-- <p class="tp-note">渐变、发光、立体厚度都是画布现画的，加进时间线后还能在右边继续调。</p> -->
    </div>

    <div class="tp-section">
      <h4>贴纸包</h4>
      <input v-model="stickerQuery" class="tp-search" placeholder="搜贴纸：包名或图案（如 动物 / ❤️）" />
      <div v-if="stickerQuery.trim()" class="tp-stickers">
        <button
          v-for="x in stickerHits"
          :key="`${x.pack}-${x.emoji}`"
          type="button"
          class="tp-sticker"
          :title="x.pack"
          @click="useSticker(x.emoji, x.pack)"
        >
          {{ x.emoji }}
        </button>
        <p v-if="!stickerHits.length" class="tp-note">没有匹配的贴纸，换个词试试。</p>
      </div>
      <template v-else>
        <div class="tp-packs">
          <button
            v-for="p in STICKER_PACKS"
            :key="p.id"
            type="button"
            class="tp-pack"
            :class="{ on: packId === p.id }"
            @click="packId = p.id"
          >
            {{ p.name }}
          </button>
        </div>
        <div class="tp-stickers">
          <button
            v-for="(s, i) in currentPack.items"
            :key="`${packId}-${i}`"
            type="button"
            class="tp-sticker"
            @click="useSticker(s, currentPack.name)"
          >
            {{ s }}
          </button>
        </div>
      </template>
      <div v-if="recentTools.sticker.length" class="tp-recents">
        <span class="tp-recents-label">最近</span>
        <button
          v-for="r in recentTools.sticker"
          :key="r.id"
          type="button"
          class="tp-recent"
          :title="r.meta || '最近用过'"
          @click="onAddSticker(r.label)"
        >
          {{ r.label }}
        </button>
      </div>
      <button type="button" class="tp-new tp-new-sub" :disabled="stickerImporting" @click="onImportSticker">
        <v-icon icon="mdi-image-plus" size="15"></v-icon>
        {{ stickerImporting ? "正在导入…" : "导入贴纸图（PNG / WebP）" }}
      </button>
      <!-- <p class="tp-note">贴纸包是系统 emoji，不占素材授权；自己的图案导入后会作为小尺寸画中画铺到播放头处。</p> -->
    </div>

    <div class="tp-section">
      <h4>片尾卡</h4>
      <div class="tp-cards">
        <button v-for="c in END_CARDS" :key="c.id" type="button" class="tp-card" @click="onAddEndCard(c)">
          <b>{{ c.title }}</b>
          <span>{{ c.sub }}</span>
        </button>
      </div>
      <!-- <p class="tp-note">片尾卡接在成片最后 5 秒；logo 水印和去水印在左侧「水印」面板。</p> -->
    </div>
  </div>
</template>

<style scoped>
.text-panel {
  padding: 10px;
  overflow-y: auto;
  height: 100%;
  min-height: 0;
}
.tp-section {
  margin-bottom: 14px;
}
.tp-section h4 {
  font-size: 11px;
  font-weight: 600;
  color: #a4a4bc;
  margin-bottom: 7px;
  letter-spacing: 0.4px;
}
.tp-new {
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
.tp-new:hover:not(:disabled) {
  border-color: #4a67b4;
  color: #fff;
}
.tp-new:disabled {
  opacity: 0.55;
  cursor: default;
}
.tp-new-sub {
  height: 28px;
  margin-top: 8px;
}
.tp-presets {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tp-shapes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: 5px;
}
.tp-shape {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #1d1d26;
  color: #c3c2d4;
  font-size: 12px;
  cursor: pointer;
}
.tp-shape:hover {
  border-color: #4a67b4;
  color: #fff;
}
.tp-shape.on {
  border-color: #ff3b30;
  background: #3a2320;
  color: #ffd9d6;
}
.tp-preset {
  padding: 9px 10px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  font-size: 15px;
  cursor: pointer;
  text-align: center;
}
.tp-preset:hover {
  border-color: #4a67b4;
}
.tp-packs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 7px;
}
.tp-pack {
  padding: 2px 9px;
  border: 1px solid #2e2e39;
  border-radius: 999px;
  background: transparent;
  color: #8b8ba2;
  font-size: 11px;
  cursor: pointer;
}
.tp-pack.on {
  border-color: #4a67b4;
  background: #2a3352;
  color: #dfe7ff;
}
.tp-search {
  width: 100%;
  height: 28px;
  margin-bottom: 7px;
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
  margin-top: 7px;
}
.tp-recents-label {
  font-size: 10px;
  color: #7d7d94;
}
.tp-recent {
  height: 24px;
  padding: 0 6px;
  border: 1px solid #2a2a35;
  border-radius: 6px;
  background: #1d1d26;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.tp-recent:hover {
  border-color: #4a67b4;
}
.tp-stickers {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
  gap: 5px;
}
.tp-sticker {
  height: 36px;
  border: 1px solid #2a2a35;
  border-radius: 7px;
  background: #1d1d26;
  font-size: 19px;
  line-height: 1;
  cursor: pointer;
}
.tp-sticker:hover {
  border-color: #4a67b4;
  background: #23232e;
}
.tp-note {
  margin-top: 7px;
  font-size: 10px;
  line-height: 1.6;
  color: #8b8ba2;
}
.tp-cards {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
  margin-bottom: 8px;
}
.tp-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 8px;
  border: 1px solid #2e2e39;
  border-radius: 7px;
  background: #111116;
  color: #e2e2f0;
  cursor: pointer;
  text-align: center;
}
.tp-card:hover {
  border-color: #4a67b4;
  background: #1a1a24;
}
.tp-card b {
  font-size: 14px;
  font-weight: 600;
}
.tp-card span {
  font-size: 10px;
  color: #8b8ba2;
}
</style>
