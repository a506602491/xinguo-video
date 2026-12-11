/**
 * 归一化曲线：速度曲线与音量包络共用这一份插值、积分、切片。
 *
 * 点的 x 是片段内 0~1 的相对位置，v 是值。两端按住最近的点（不外推），
 * 中间线性插值。积分用于「这段用掉了多少素材秒」，切片用于裁剪/分割后重新归一化。
 */
import type { CurvePoint } from "./types";

const EPS = 1e-6;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 排序、夹到 0~1、去掉过近的重复点；少于两个点也算合法（平坦曲线） */
export function normalizeCurve(points: CurvePoint[] | undefined, min: number, max: number): CurvePoint[] {
  if (!Array.isArray(points) || !points.length) return [];
  const list = points
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.v))
    .map((p) => ({ x: clamp(p.x, 0, 1), v: clamp(p.v, min, max) }))
    .sort((a, b) => a.x - b.x);
  const out: CurvePoint[] = [];
  for (const p of list) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 1e-4) {
      last.v = p.v;
      continue;
    }
    out.push(p);
  }
  return out;
}

/** 取 x 处的值；空曲线返回 fallback */
export function curveValue(points: CurvePoint[], x: number, fallback = 1): number {
  if (!points.length) return fallback;
  if (x <= points[0].x) return points[0].v;
  const last = points[points.length - 1];
  if (x >= last.x) return last.v;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (x >= a.x && x <= b.x) {
      const span = b.x - a.x;
      if (span <= EPS) return b.v;
      return a.v + ((b.v - a.v) * (x - a.x)) / span;
    }
  }
  return last.v;
}

/** 从 0 积到 x 的定积分；空曲线按平坦 fallback 算 */
export function curveIntegral(points: CurvePoint[], x: number, fallback = 1): number {
  if (x <= 0) return 0;
  if (!points.length) return x * fallback;
  let area = 0;
  let cursor = 0;
  let value = points[0].v;
  if (points[0].x > 0) {
    // 第一个点之前按住它的值
    const end = Math.min(x, points[0].x);
    area += value * end;
    cursor = end;
  }
  for (let i = 0; i < points.length - 1 && cursor < x; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (b.x <= cursor) continue;
    const from = Math.max(cursor, a.x);
    const to = Math.min(x, b.x);
    if (to <= from) continue;
    const span = b.x - a.x;
    const v0 = span > EPS ? a.v + ((b.v - a.v) * (from - a.x)) / span : a.v;
    const v1 = span > EPS ? a.v + ((b.v - a.v) * (to - a.x)) / span : b.v;
    area += ((v0 + v1) / 2) * (to - from);
    cursor = to;
    value = v1;
  }
  const last = points[points.length - 1];
  if (cursor < x) {
    const v = x > last.x ? last.v : value;
    area += v * (x - cursor);
  }
  return area;
}

/** 整条曲线的平均值 = 积分到 1；用于把曲线折成一个匀速倍速 */
export function curveAverage(points: CurvePoint[], fallback = 1): number {
  return curveIntegral(points, 1, fallback);
}

/**
 * 切一段曲线并重新归一化到 0~1。
 * 裁剪或分割后调用，形状保持不变，只是看点落在新片段的哪个相对位置。
 */
export function sliceCurve(points: CurvePoint[], from: number, to: number, fallback = 1): CurvePoint[] {
  const a = clamp(from, 0, 1);
  const b = clamp(to, 0, 1);
  if (b - a <= EPS) return [];
  const out: CurvePoint[] = [
    { x: 0, v: curveValue(points, a, fallback) },
    { x: 1, v: curveValue(points, b, fallback) },
  ];
  for (const p of points) {
    if (p.x > a + EPS && p.x < b - EPS) out.push({ x: (p.x - a) / (b - a), v: p.v });
  }
  return out;
}

/** 整体缩放曲线的数值（改平均倍速但保留形状），用于变速滑杆叠在已有曲线上时 */
export function scaleCurve(points: CurvePoint[], factor: number, min: number, max: number): CurvePoint[] {
  return points.map((p) => ({ x: p.x, v: clamp(p.v * factor, min, max) }));
}
