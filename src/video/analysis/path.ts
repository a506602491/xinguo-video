/**
 * 运动轨迹：主体跟踪结果与防抖补偿量都存成 MotionPoint[]（t 是片段内 0~1 的相对位置）。
 * 取某一帧的值、裁剪/分割后重切一段都在这里，渲染与工程操作共用同一份口径。
 */
import type { MotionPoint } from "../types";

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

function clean(points: MotionPoint[] | undefined): MotionPoint[] {
  if (!Array.isArray(points)) return [];
  return points
    .filter((p) => p && Number.isFinite(p.t) && Number.isFinite(p.x) && Number.isFinite(p.y))
    .map((p) => ({ t: clamp01(p.t), x: p.x, y: p.y }))
    .sort((a, b) => a.t - b.t);
}

/** 取相对位置 x 处的值；两端按端点值夹住，中间线性插值 */
export function samplePath(points: MotionPoint[] | undefined, x: number): { x: number; y: number } | null {
  const list = points;
  if (!list || !list.length) return null;
  const t = clamp01(x);
  if (t <= list[0].t) return { x: list[0].x, y: list[0].y };
  const last = list[list.length - 1];
  if (t >= last.t) return { x: last.x, y: last.y };
  let lo = 0;
  let hi = list.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = list[lo];
  const b = list[hi];
  const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
}

/**
 * 把整段轨迹切到 [from,to]（0~1）并重新归一化。
 * 切点落在两个采样之间时按插值补一个端点，裁完轨迹仍然贴住画面。
 */
export function slicePath(points: MotionPoint[] | undefined, from: number, to: number): MotionPoint[] {
  const list = clean(points);
  if (!list.length) return [];
  const a = clamp01(Math.min(from, to));
  const b = clamp01(Math.max(from, to));
  if (b - a < 1e-4) return [];
  const head = samplePath(list, a);
  const tail = samplePath(list, b);
  const inner = list.filter((p) => p.t > a && p.t < b).map((p) => ({ t: (p.t - a) / (b - a), x: p.x, y: p.y }));
  const out: MotionPoint[] = [];
  if (head) out.push({ t: 0, x: head.x, y: head.y });
  out.push(...inner);
  if (tail) out.push({ t: 1, x: tail.x, y: tail.y });
  return out.length >= 2 ? out : [];
}

/** 读工程文件时的清洗：丢掉脏点、排序、夹到 0~1 */
export function normalizePath(points: MotionPoint[] | undefined, limit = 240): MotionPoint[] {
  return clean(points).slice(0, limit);
}
