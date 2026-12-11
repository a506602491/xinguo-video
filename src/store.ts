/**
 * 剪辑器的离开守卫。
 *
 * 首页就是剪辑器，没有上层视图可退回；关窗拦截在 video/index.vue 里直接走 confirmLeave。
 * 这里保留守卫的注册/执行入口，供以后新增离开入口时复用。
 */
import { useAlert } from "./useAlert";

export type LeaveGuard = () => Promise<boolean> | boolean;

let leaveGuard: LeaveGuard | null = null;

/** 编辑器挂载时注册、卸载时摘掉，只有真在剪辑器里才会拦 */
export function setLeaveGuard(fn: LeaveGuard | null) {
  leaveGuard = fn;
}

/** 走一遍离开守卫；任何要离开编辑器的入口都复用它 */
export async function runLeaveGuard(): Promise<boolean> {
  if (!leaveGuard) return true;
  try {
    return await leaveGuard();
  } catch (e) {
    // 守卫里那次「先冲存」抛了（写盘失败等）就一屏都不切；只 return false 的话
    // 界面看着像按了没反应，所以把原因喊出来，让人知道是没存上才拦住的。
    useAlert().error(`离开编辑器前的处理出错：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
