/**
 * 清一次性的应用缓存：预览副本留 14 天，两遍编码的中间片和软字幕留 1 天。
 *
 * 录音、录屏（xinguo-video-audio / xinguo-video-capture）不在这里——那些文件被工程直接
 * 引用，删掉时间线就空了。导出正常收尾会自己删中间文件，这里收拾的是崩溃或强退留下的残骸。
 */
import { invoke } from "@tauri-apps/api/core";
import { isShell } from "./localFiles";

const SIX_HOURS = 6 * 3600_000;
let lastRun = 0;

/** 进剪辑屏时静默跑一次；同一次运行里 6 小时内不重复扫 */
export function sweepTempCache(): void {
  if (!isShell()) return;
  if (Date.now() - lastRun < SIX_HOURS) return;
  lastRun = Date.now();
  // 清不掉只是占点磁盘，没必要打扰用户
  invoke<number>("cache_sweep").catch(() => {});
}
