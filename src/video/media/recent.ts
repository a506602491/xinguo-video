/**
 * 最近使用：只记本机素材库里的使用时间，不进工程文件。
 * 素材真正铺到时间线时才记一笔；存 localStorage，写不进去就只在本次会话里生效。
 */
import { ref } from "vue";

const RECENT_KEY = "xinguo-video-recent-assets";

function loadRecent(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, number> = {};
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof at === "number" && Number.isFinite(at)) out[id] = at;
    }
    return out;
  } catch {
    return {};
  }
}

export const recentUsed = ref<Record<string, number>>(loadRecent());

function saveRecent() {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recentUsed.value));
  } catch {
    // 隐私模式/配额满：只在本次会话里记住
  }
}

/** 素材被移出素材库时顺手清掉使用记录，别留指向不存在文件的条目 */
export function forgetAssets(ids: string[]) {
  let touched = false;
  for (const id of ids) {
    if (recentUsed.value[id] !== undefined) {
      delete recentUsed.value[id];
      touched = true;
    }
  }
  if (touched) saveRecent();
}

/** 素材真正铺进时间线时调一次；列表按「最近使用」排序就靠这个时间戳 */
export function noteAssetUsed(id: string) {
  if (!id) return;
  recentUsed.value = { ...recentUsed.value, [id]: Date.now() };
  saveRecent();
}

export function lastUsedAt(id: string): number {
  return recentUsed.value[id] ?? 0;
}
