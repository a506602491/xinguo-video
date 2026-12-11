/**
 * 贴纸 / 字体 / 滤镜 / 转场的「最近使用」。
 *
 * 只在浏览器本地记一组 id，不写进工程文件：换一台机器没有这些记录也不影响工程打开。
 * 每组最多 8 条，重复用同一个会提到最前。
 */
import { reactive } from "vue";

export type ToolGroup = "sticker" | "font" | "filter" | "transition";

export interface RecentTool {
  id: string;
  label: string;
  /** 补充信息：贴纸记所属包名，字体记分组 */
  meta?: string;
}

const KEY = "xinguo-video-recent-tools";
const LIMIT = 8;

function emptyGroups(): Record<ToolGroup, RecentTool[]> {
  return { sticker: [], font: [], filter: [], transition: [] };
}

function load(): Record<ToolGroup, RecentTool[]> {
  const out = emptyGroups();
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Record<string, unknown>;
    for (const group of Object.keys(out) as ToolGroup[]) {
      const list = raw?.[group];
      if (!Array.isArray(list)) continue;
      out[group] = list
        .filter(
          (x): x is RecentTool =>
            !!x && typeof (x as RecentTool).id === "string" && typeof (x as RecentTool).label === "string"
        )
        .slice(0, LIMIT);
    }
  } catch {
    // 记录坏了就当没有，功能本身不受影响
  }
  return out;
}

export const recentTools = reactive<Record<ToolGroup, RecentTool[]>>(load());

export function pushRecent(group: ToolGroup, id: string, label: string, meta = "") {
  if (!id) return;
  const next = recentTools[group].filter((r) => r.id !== id);
  next.unshift({ id, label, meta });
  recentTools[group] = next.slice(0, LIMIT);
  try {
    localStorage.setItem(KEY, JSON.stringify(recentTools));
  } catch {
    // 存不下只是下次看不到记录，不影响编辑
  }
}
