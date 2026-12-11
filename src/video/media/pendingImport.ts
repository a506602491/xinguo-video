/**
 * 放给素材库/剪辑器的待导入清单。
 * 「打开剪辑」先写这里，再切到视频剪辑屏；剪辑屏 onMounted 后自行取走并清空。
 */
import { reactive } from "vue";

export interface PendingMediaImport {
  layout: "single" | "sequence";
  paths: string[];
  audios: { path: string; at: number }[];
  subtitles?: { start: number; duration: number; text: string }[];
}

const pending = reactive<{ value: PendingMediaImport | null }>({ value: null });

export function setVideoImport(next: PendingMediaImport): void {
  pending.value = next;
}

export function takeVideoImport(): PendingMediaImport | null {
  const v = pending.value;
  pending.value = null;
  return v;
}
