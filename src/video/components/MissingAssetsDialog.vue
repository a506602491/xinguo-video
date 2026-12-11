<script setup lang="ts">
/**
 * 丢失素材批量重定位向导。
 *
 * 工程打开后若有多条素材路径失效，这里一次性扫描目录、给出匹配建议，
 * 用户逐条看过（可以换文件、可以取消勾选）确认后再统一换路径。
 * 重连只换素材的路径与探测结果，素材 id 不变，所以时间线、复合片段里的引用都会自动恢复。
 * 只改路径，不搬文件，也不碰现有的打包 / 迁移流程。
 */
import { computed, ref, watch } from "vue";
import { open as openNativeDialog } from "@tauri-apps/plugin-dialog";
import { stat } from "@tauri-apps/plugin-fs";
import { useAlert } from "../../useAlert";
import { assetFingerprint, brokenAssets, relinkAssetTo } from "../media/library";
import { isShell } from "../media/localFiles";
import {
  baseNameOf,
  confidenceOf,
  dirOfPath,
  folderOf,
  matchMissingAssets,
  scanMediaDirs,
  type MatchCandidate,
  type MatchInput,
  type ScanFile,
} from "../media/relocate";
import { projectPath, fileSize } from "../session";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "update:open", value: boolean): void }>();

const { success: alertSuccess, error: alertError, warning: alertWarning } = useAlert();

interface Row {
  id: string;
  name: string;
  path: string;
  kind: string;
  size: number;
  duration: number;
  fingerprint: string;
  candidates: MatchCandidate[];
  chosen: ScanFile | null;
  score: number;
  reasons: string[];
  include: boolean;
  manual: boolean;
}

const rows = ref<Row[]>([]);
const extraDirs = ref<string[]>([]);
const useProjectDir = ref(true);
const useAssetDirs = ref(true);
const deepProbe = ref(false);
const useHash = ref(true);
const scanning = ref(false);
const applying = ref(false);
const note = ref("");

const kindLabel = (k: string) => (k === "audio" ? "音频" : k === "image" ? "图片" : "视频");

const scanRoots = computed(() => {
  const map = new Map<string, string>();
  const add = (dir: string) => {
    if (dir) map.set(dir.toLowerCase(), dir);
  };
  if (useProjectDir.value && projectPath.value) add(folderOf(projectPath.value));
  if (useAssetDirs.value) for (const a of brokenAssets.value) add(folderOf(a.path));
  for (const dir of extraDirs.value) add(dir);
  return [...map.values()];
});

const withFingerprint = computed(() => rows.value.filter((r) => !!r.fingerprint).length);
const chosenCount = computed(() => rows.value.filter((r) => r.include && r.chosen).length);

function resetRows() {
  rows.value = brokenAssets.value.map((a) => ({
    id: a.id,
    name: a.name,
    path: a.path,
    kind: a.kind,
    size: a.expectedSize || a.size || 0,
    duration: a.expectedDuration || a.duration || 0,
    fingerprint: a.fingerprint || assetFingerprint(a.id) || "",
    candidates: [],
    chosen: null,
    score: 0,
    reasons: [],
    include: false,
    manual: false,
  }));
  note.value = "";
}

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    extraDirs.value = [];
    resetRows();
  }
);

async function addDir() {
  const picked = await openNativeDialog({ directory: true, multiple: false, title: "添加一个要搜索的文件夹" });
  if (typeof picked === "string" && picked) {
    if (!extraDirs.value.some((d) => d.toLowerCase() === picked.toLowerCase())) extraDirs.value = [...extraDirs.value, picked];
  }
}

function removeDir(dir: string) {
  extraDirs.value = extraDirs.value.filter((d) => d !== dir);
}

async function onScan() {
  if (!isShell()) {
    alertWarning("批量重定位要在桌面版里用：浏览器拿不到本机目录");
    return;
  }
  if (!rows.value.length) {
    alertWarning("当前没有丢失的素材");
    return;
  }
  if (!scanRoots.value.length) {
    alertWarning("先勾选「工程所在目录 / 素材原目录」，或手动添加一个文件夹");
    return;
  }
  scanning.value = true;
  note.value = "正在扫描目录…";
  try {
    const files = await scanMediaDirs(scanRoots.value, (found, dir) => {
      note.value = `已找到 ${found} 个媒体文件（${dir}）`;
    });
    if (!files.length) {
      note.value = "这些目录里没找到视频 / 音频 / 图片文件";
      return;
    }
    note.value = `扫描到 ${files.length} 个文件，正在逐个匹配…`;
    const inputs: MatchInput[] = rows.value.map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      kind: r.kind,
      size: r.size,
      duration: r.duration,
      fingerprint: r.fingerprint,
    }));
    const results = await matchMissingAssets(
      inputs,
      files,
      { probeDuration: deepProbe.value, useHash: useHash.value },
      (done, total) => {
        note.value = `匹配中 ${done}/${total}…`;
      }
    );
    for (const res of results) {
      const row = rows.value.find((r) => r.id === res.input.id);
      if (!row) continue;
      row.candidates = res.candidates;
      const top = res.candidates[0] ?? null;
      row.chosen = top?.file ?? null;
      row.score = top?.score ?? 0;
      row.reasons = top?.reasons ?? [];
      row.include = res.confident && !!top;
      row.manual = false;
    }
    const found = rows.value.filter((r) => r.chosen).length;
    note.value = `匹配完成：${found}/${rows.value.length} 个素材有候选；默认勾选的是把握较大的，逐条确认后再应用。`;
  } catch (e) {
    alertError(e instanceof Error ? e.message : "扫描失败");
  } finally {
    scanning.value = false;
  }
}

const MEDIA_FILTERS = [
  {
    name: "媒体文件",
    extensions: [
      "mp4", "mov", "m4v", "webm", "mkv", "avi", "flv", "wmv", "ts", "m2ts", "3gp", "mpg", "mpeg",
      "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma", "aiff",
      "png", "jpg", "jpeg", "webp", "bmp", "gif", "svg", "avif",
    ],
  },
];

async function pickForRow(row: Row) {
  try {
    const picked = await openNativeDialog({
      multiple: false,
      directory: false,
      title: `为「${row.name}」选择文件`,
      filters: MEDIA_FILTERS,
    });
    if (!picked || typeof picked !== "string") return;
    const info = await stat(picked).catch(() => null);
    row.chosen = {
      path: picked,
      name: baseNameOf(picked),
      size: Number(info?.size ?? 0),
      dir: dirOfPath(picked),
    };
    row.manual = true;
    row.include = true;
    row.score = 0;
    row.reasons = ["手动指定"];
  } catch (e) {
    alertError(e instanceof Error ? e.message : "选不了这个文件");
  }
}

function clearRow(row: Row) {
  row.chosen = null;
  row.include = false;
  row.manual = false;
  row.score = 0;
  row.reasons = [];
}

async function onApply() {
  const targets = rows.value.filter((r) => r.include && r.chosen);
  if (!targets.length) return;
  applying.value = true;
  let ok = 0;
  let failed = 0;
  for (const row of targets) {
    try {
      const done = await relinkAssetTo(row.id, {
        name: row.chosen!.name,
        path: row.chosen!.path,
        size: row.chosen!.size,
      });
      if (done) ok++;
      else failed++;
    } catch {
      failed++;
    }
  }
  applying.value = false;
  emit("update:open", false);
  if (ok) {
    alertSuccess(`已重连 ${ok} 个素材，时间线上的引用自动恢复${failed ? `；${failed} 个没连上` : ""}`);
  } else {
    alertError("这次没能重连任何素材，可以换个目录再扫一次");
  }
}
</script>

<template>
  <v-dialog :model-value="open" max-width="780" scrollable @update:model-value="emit('update:open', $event)">
    <v-card class="mr-card" rounded="lg">
      <v-card-title class="mr-title">
        <v-icon icon="mdi-link-variant-off" size="16"></v-icon>
        批量重定位丢失素材
        <span class="mr-count">{{ rows.length }} 个</span>
        <button type="button" class="mr-close" @click="emit('update:open', false)">
          <v-icon icon="mdi-close" size="16"></v-icon>
        </button>
      </v-card-title>

      <v-card-text class="mr-body">
        <p class="mr-tip">
          扫一遍目录，按文件名、大小、时长（可选内容指纹）找出最可能的对应文件。
          确认后只换素材路径，素材 id 不变，时间线、复合片段里的引用都会自动恢复；磁盘上的文件不搬也不改。
        </p>

        <div class="mr-sec">
          <span class="mr-label">搜索范围</span>
          <div class="mr-roots">
            <label class="mr-check">
              <input v-model="useProjectDir" type="checkbox" />
              工程所在目录
              <span v-if="projectPath" class="mr-hint">{{ folderOf(projectPath) }}</span>
              <span v-else class="mr-hint">工程还没存过盘</span>
            </label>
            <label class="mr-check">
              <input v-model="useAssetDirs" type="checkbox" />
              素材原来的目录
            </label>
          </div>
          <div v-if="extraDirs.length" class="mr-chips">
            <span v-for="dir in extraDirs" :key="dir" class="mr-chip" :title="dir">
              {{ dir }}
              <button type="button" title="移除" @click="removeDir(dir)">
                <v-icon icon="mdi-close" size="11"></v-icon>
              </button>
            </span>
          </div>
          <div class="mr-roots">
            <button type="button" class="mr-btn" @click="addDir">
              <v-icon icon="mdi-folder-plus-outline" size="13"></v-icon>
              添加目录…
            </button>
            <label class="mr-check">
              <input v-model="deepProbe" type="checkbox" />
              探测时长（更准，稍慢）
            </label>
            <label class="mr-check">
              <input v-model="useHash" type="checkbox" />
              比对内容指纹
            </label>
          </div>
          <span v-if="useHash && withFingerprint < rows.length" class="mr-hint">
            有 {{ rows.length - withFingerprint }} 个素材在工程里没记内容指纹（老工程保存的），这些只能按名字 / 大小 / 时长匹配。
          </span>
        </div>

        <div class="mr-actions">
          <button type="button" class="mr-btn primary" :disabled="scanning || !rows.length" @click="onScan">
            <v-icon :icon="scanning ? 'mdi-loading mdi-spin' : 'mdi-magnify-scan'" size="14"></v-icon>
            {{ scanning ? "正在扫描…" : "开始扫描并匹配" }}
          </button>
          <span v-if="note" class="mr-note">{{ note }}</span>
        </div>

        <div v-if="!isShell()" class="mr-warn">批量重定位要在桌面版里用：浏览器拿不到本机目录。单个素材仍可在列表里点「重连」。</div>

        <div v-if="rows.length" class="mr-list">
          <div v-for="row in rows" :key="row.id" class="mr-row" :class="{ skip: !row.include, off: !row.chosen }">
            <label class="mr-row-check">
              <input v-model="row.include" type="checkbox" :disabled="!row.chosen" />
            </label>
            <div class="mr-asset">
              <span class="mr-name" :title="row.name">{{ row.name }}</span>
              <span class="mr-meta">
                {{ kindLabel(row.kind) }}
                <template v-if="row.size"> · 原 {{ fileSize(row.size) }}</template>
                <template v-if="row.duration"> · {{ row.duration.toFixed(1) }} 秒</template>
                <template v-if="row.fingerprint"> · 有指纹</template>
              </span>
              <span class="mr-path" :title="row.path">{{ row.path }}</span>
            </div>
            <div class="mr-match">
              <template v-if="row.chosen">
                <span class="mr-cand" :title="row.chosen.path">{{ row.chosen.name }}</span>
                <span class="mr-cand-path" :title="row.chosen.path">{{ row.chosen.path }}</span>
                <span class="mr-reasons">
                  <i v-for="reason in row.reasons" :key="reason">{{ reason }}</i>
                </span>
              </template>
              <span v-else class="mr-none">未找到匹配</span>
            </div>
            <div class="mr-side">
              <span v-if="row.chosen && !row.manual" class="mr-conf" :class="confidenceOf(row.score).tone">
                {{ confidenceOf(row.score).label }}
              </span>
              <button type="button" class="mr-mini" @click="pickForRow(row)">换一个…</button>
              <button v-if="row.chosen" type="button" class="mr-mini" @click="clearRow(row)">清除</button>
            </div>
          </div>
        </div>
        <div v-else class="mr-empty">现在没有丢失的素材。</div>
      </v-card-text>

      <div class="mr-footer">
        <span class="mr-footer-note">将重连 {{ chosenCount }} 个</span>
        <button type="button" class="mr-btn" @click="emit('update:open', false)">取消</button>
        <button type="button" class="mr-btn primary" :disabled="applying || !chosenCount" @click="onApply">
          <v-icon :icon="applying ? 'mdi-loading mdi-spin' : 'mdi-link-variant'" size="14"></v-icon>
          {{ applying ? "正在重连…" : "应用重定位" }}
        </button>
      </div>
    </v-card>
  </v-dialog>
</template>

<style scoped>
.mr-card {
  background: #232330 !important;
  color: #e8e8f0;
  display: flex;
  flex-direction: column;
  max-height: 86vh;
}
.mr-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
}
.mr-count {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(229, 78, 94, 0.16);
  color: #ffb3ba;
  font-size: 10px;
  line-height: 16px;
}
.mr-close {
  margin-left: auto;
  display: inline-flex;
  padding: 3px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #9c9cb2;
  cursor: pointer;
}
.mr-close:hover {
  background: #2f2f40;
  color: #fff;
}
.mr-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow-y: auto;
}
.mr-tip {
  margin: 0;
  font-size: 11px;
  line-height: 1.7;
  color: #9999aa;
}
.mr-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #1f1f2a;
}
.mr-label {
  font-size: 11px;
  color: #8b8ba2;
}
.mr-roots {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.mr-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: #cfcede;
  cursor: pointer;
}
.mr-check input {
  accent-color: #7b42f5;
}
.mr-hint {
  font-size: 10px;
  color: #777788;
  word-break: break-all;
}
.mr-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.mr-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 4px 2px 8px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 10px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mr-chip button {
  display: inline-flex;
  padding: 1px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #9999aa;
  cursor: pointer;
}
.mr-chip button:hover {
  background: #2f2f40;
  color: #fff;
}
.mr-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.mr-note {
  font-size: 10px;
  color: #9999aa;
  min-width: 0;
  word-break: break-all;
}
.mr-warn {
  padding: 6px 9px;
  border: 1px solid rgba(255, 209, 102, 0.28);
  border-radius: 6px;
  background: rgba(255, 209, 102, 0.08);
  color: #d9c58f;
  font-size: 11px;
}
.mr-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mr-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid #333344;
  border-radius: 8px;
  background: #2b2b38;
  transition: border-color 0.2s ease, opacity 0.2s ease;
}
.mr-row.skip {
  opacity: 0.62;
}
.mr-row.off {
  border-color: rgba(229, 78, 94, 0.32);
}
.mr-row-check {
  padding-top: 2px;
}
.mr-row-check input {
  accent-color: #7b42f5;
}
.mr-asset {
  flex: 0 0 34%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mr-name {
  font-size: 12px;
  color: #e8e8f0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mr-meta {
  font-size: 10px;
  color: #9999aa;
}
.mr-path,
.mr-cand-path {
  font-size: 10px;
  color: #777788;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mr-match {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mr-cand {
  font-size: 12px;
  color: #cbbcff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mr-none {
  font-size: 11px;
  color: #ff8a96;
}
.mr-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
}
.mr-reasons i {
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(123, 66, 245, 0.14);
  color: #bfa9ff;
  font-size: 9px;
  font-style: normal;
  line-height: 15px;
}
.mr-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  flex: 0 0 auto;
}
.mr-conf {
  font-size: 9px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 4px;
}
.mr-conf.high {
  background: rgba(76, 187, 127, 0.16);
  color: #7fe0a8;
}
.mr-conf.mid {
  background: rgba(255, 209, 102, 0.14);
  color: #e5c97a;
}
.mr-conf.low {
  background: rgba(229, 78, 94, 0.14);
  color: #ff9aa5;
}
.mr-mini {
  padding: 2px 6px;
  border: 1px solid #333344;
  border-radius: 5px;
  background: #232330;
  color: #cfcede;
  font-size: 10px;
  cursor: pointer;
  white-space: nowrap;
}
.mr-mini:hover {
  border-color: #7b42f5;
  color: #fff;
}
.mr-empty {
  padding: 24px 10px;
  text-align: center;
  font-size: 12px;
  color: #777788;
}
.mr-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid #333344;
}
.mr-footer-note {
  margin-right: auto;
  font-size: 11px;
  color: #9999aa;
}
.mr-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border: 1px solid #333344;
  border-radius: 6px;
  background: #2b2b38;
  color: #cfcede;
  font-size: 11px;
  cursor: pointer;
  transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease;
}
.mr-btn:hover:not(:disabled) {
  border-color: #7b42f5;
  color: #fff;
}
.mr-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.mr-btn.primary {
  border-color: #7b42f5;
  background: rgba(123, 66, 245, 0.2);
  color: #ede7ff;
}
.mr-btn.primary:hover:not(:disabled) {
  background: #7b42f5;
  color: #fff;
}
</style>
