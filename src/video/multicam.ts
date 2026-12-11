/**
 * 多机位：几段同一场拍摄的素材各占一条视频轨，切点表决定「这一刻播哪一路」。
 *
 * 不做真正的分片：每个机位的片段都完整躺在自己的轨道上，切点只是渲染/出声时的过滤条件。
 * 好处是切换机位不产生新片段、撤销只改切点表，时间线上还能单独挪某一路、改它的调色。
 */
import { planWaveformAlignment, type AlignResult } from "./audio/align";
import { findClip, multicamAngleAt, mutate, project, selectedClips, uid } from "./project";
import type { Clip, MulticamGroup, Project } from "./types";

/** 一个组里的所有机位片段 */
export function multicamClips(groupId: string, proj: Project = project): Clip[] {
  const out: Clip[] = [];
  for (const track of proj.tracks) for (const clip of track.clips) if (clip.multicam?.groupId === groupId) out.push(clip);
  return out;
}

/** 组里出现过哪些机位角标（按角标排序），每个角标取第一段片段当代表 */
export function multicamAngles(groupId: string, proj: Project = project): { angle: number; clip: Clip }[] {
  const seen = new Map<number, Clip>();
  for (const clip of multicamClips(groupId, proj)) {
    const angle = clip.multicam!.angle;
    if (!seen.has(angle)) seen.set(angle, clip);
  }
  return [...seen.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([angle, clip]) => ({ angle, clip }));
}

/** 当前播放头该用哪一路；没有切点返回 -1 */
export function activeAngle(groupId: string, time: number, proj: Project = project): number {
  return multicamAngleAt(groupId, time, proj);
}

export interface CreateMulticamResult {
  group: MulticamGroup | null;
  reason?: string;
  align?: AlignResult;
}

/**
 * 用选中的视频片段建一个多机位组。
 * 每个机位必须在不同的视频轨上（同一轨上的片段互相遮挡，没法靠切点切换），
 * 建组前默认按波形对齐，时间线起点的机位定为 1 号。
 */
export function createMulticamFromSelection(opts: { name?: string; align?: boolean } = {}): CreateMulticamResult {
  const clips = selectedClips.value.filter(
    (c) => c.kind === "video" && !!c.assetId && !c.compoundId && !c.adjustment && !c.freeze
  );
  if (clips.length < 2) return { group: null, reason: "先在时间线上选中至少两段视频当机位（每个机位占一条视频轨）" };
  if (new Set(clips.map((c) => c.trackId)).size !== clips.length) {
    return { group: null, reason: "每个机位要在不同的视频轨上：先把第二路素材铺到另一条视频轨，再一起选中" };
  }
  if (clips.some((c) => c.multicam)) return { group: null, reason: "选中的片段里已经有多机位成员，先解散原来的组" };

  const alignment = opts.align !== false ? planWaveformAlignment(clips) : undefined;
  const alignedStart = new Map(alignment?.moves.map((m) => [m.clip.id, m.start]) ?? []);
  const ordered = [...clips].sort((a, b) => (alignedStart.get(a.id) ?? a.start) - (alignedStart.get(b.id) ?? b.start) || a.id.localeCompare(b.id));
  const group = mutate(() => {
    if (alignment) {
      for (const move of alignment.moves) {
        const found = findClip(move.clip.id);
        if (found && !found.track.locked) found.clip.start = move.start;
      }
      for (const track of project.tracks) track.clips.sort((a, b) => a.start - b.start);
    }
    const g: MulticamGroup = {
      id: uid("mc"),
      name: opts.name?.trim() || `多机位 ${project.multicamGroups.length + 1}`,
      cuts: [],
    };
    ordered.forEach((c, i) => {
      const found = findClip(c.id);
      if (found) found.clip.multicam = { groupId: g.id, angle: i };
    });
    // 第一个切点压在组内最早的片段起点上，否则起点前没有任何机位在播
    g.cuts.push({ time: Math.max(0, alignedStart.get(ordered[0].id) ?? ordered[0].start), angle: 0 });
    project.multicamGroups.push(g);
    return g;
  });
  const align: AlignResult | undefined = alignment
    ? { moved: alignment.moved, skipped: alignment.skipped, offset: alignment.offset, reason: alignment.reason }
    : undefined;
  return { group, align };
}

/** 在某个时刻切到某一路；同一时刻已有的切点会被替换 */
export function addMulticamCut(groupId: string, time: number, angle: number): boolean {
  const group = project.multicamGroups.find((g) => g.id === groupId);
  if (!group) return false;
  if (!Number.isInteger(angle) || angle < 0) return false;
  if (!multicamAngles(groupId).some((a) => a.angle === angle)) return false;
  const t = Math.max(0, Math.round(time * 1000) / 1000);
  mutate(() => {
    group.cuts = group.cuts.filter((c) => Math.abs(c.time - t) > 0.05);
    group.cuts.push({ time: t, angle });
    group.cuts.sort((a, b) => a.time - b.time);
  });
  return true;
}

/** 删掉某个切点；只剩一个时不允许删，否则整组会没有可播的机位 */
export function removeMulticamCut(groupId: string, time: number): boolean {
  const group = project.multicamGroups.find((g) => g.id === groupId);
  if (!group) return false;
  const idx = group.cuts.findIndex((c) => Math.abs(c.time - time) <= 0.05);
  if (idx <= 0) return false;
  mutate(() => {
    group.cuts.splice(idx, 1);
  });
  return true;
}

export function renameMulticamGroup(groupId: string, name: string): boolean {
  const group = project.multicamGroups.find((g) => g.id === groupId);
  if (!group) return false;
  const next = name.trim().slice(0, 40);
  if (!next) return false;
  mutate(() => {
    group.name = next;
  });
  return true;
}

/** 解散：片段留在原轨道原来的位置，只是不再受切点控制 */
export function removeMulticamGroup(groupId: string): boolean {
  const idx = project.multicamGroups.findIndex((g) => g.id === groupId);
  if (idx < 0) return false;
  mutate(() => {
    for (const track of project.tracks) {
      for (const clip of track.clips) {
        if (clip.multicam?.groupId === groupId) delete clip.multicam;
      }
    }
    project.multicamGroups.splice(idx, 1);
  });
  return true;
}
