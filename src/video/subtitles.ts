/**
 * 字幕与文字轨的共用逻辑：时间码、按时间线收集字幕、生成 SRT。
 *
 * 字幕面板的「导出 SRT」和导出弹窗里的「软字幕」共用这一份，
 * 免得两边的时间码格式或排序规则对不上。
 */
import { compoundById, localAtSource, project, sourceTimeAt } from "./project";
import type { Clip, Project, Track } from "./types";

export interface ParsedCue {
  start: number;
  duration: number;
  text: string;
}

/** 00:00:01,000 / 00:01.000 → 秒 */
function parseTime(raw: string): number {
  const clean = raw.replace(",", ".");
  const parts = clean.split(":").map((n) => Number(n) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

/** 解析 srt / vtt；没有时间码的纯文本按每行 3 秒顺排（base 是顺排起点） */
export function parseSubtitleText(text: string, base = 0): ParsedCue[] {
  const lines = text.replace(/\r/g, "").replace(/^\uFEFF/, "").split("\n");
  const cues: ParsedCue[] = [];
  const timeRe =
    /^\s*((?:\d{1,2}:)?\d{1,2}:\d{1,2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{1,2}[.,]\d{1,3})/;
  let i = 0;
  while (i < lines.length) {
    const m = timeRe.exec(lines[i]);
    if (!m) {
      i++;
      continue;
    }
    i++;
    const body: string[] = [];
    while (i < lines.length && lines[i].trim() !== "") {
      body.push(lines[i]);
      i++;
    }
    const start = parseTime(m[1]);
    const end = parseTime(m[2]);
    const content = body.join("\n").trim();
    if (content && end > start) cues.push({ start, duration: Math.max(0.3, end - start), text: content });
  }
  if (cues.length) return cues;
  let cursor = base;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^WEBVTT/i.test(line) || /^\d+$/.test(line)) continue;
    cues.push({ start: cursor, duration: 3, text: line });
    cursor += 3;
  }
  return cues;
}

/** 00:00:01,250——SRT 的时间码固定是「时:分:秒,毫秒」 */
export function srtStamp(sec: number): string {
  const ms = Math.max(0, Math.round(Number(sec) * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

export interface SubtitleCue {
  clip: Clip;
  start: number;
  end: number;
  text: string;
}

/**
 * 文字轨上所有带字的片段，按开始时间排；给了 range 就裁到这一段。
 * 空片段和出点之外的部分不出现——软字幕轨不该把整句拖到范围外。
 */
export function subtitleCues(proj: Project = project, range?: { start: number; end: number }): SubtitleCue[] {
  const lo = range?.start ?? 0;
  const hi = range?.end ?? Infinity;
  const out: SubtitleCue[] = [];

  /** mapTime 把这一层的时间映射回顶层时间轴；顶层就是恒等映射 */
  const walk = (tracks: Track[], mapTime: (t: number) => number, depth: number, visited: Set<string>) => {
    for (const track of tracks) {
      if (track.kind === "text") {
        for (const clip of track.clips) {
          // 双语字幕导出成两行：播放器认第二条为译文，没有就只出正文
          const main = (clip.text?.text ?? "").trim();
          const sub = (clip.subline ?? "").trim();
          const text = [main, sub].filter(Boolean).join("\n");
          if (!text) continue;
          const a = mapTime(clip.start);
          const b = mapTime(clip.start + clip.duration);
          const start = Math.max(Math.min(a, b), lo);
          const end = Math.min(Math.max(a, b), hi);
          if (end - start <= 0.02) continue;
          out.push({ clip, start, end, text });
        }
        continue;
      }
      // 复合片段里的文字轨也要进软字幕：按引用它的片段把时间映射回顶层
      for (const clip of track.clips) {
        if (!clip.compoundId || depth >= 4) continue;
        const comp = compoundById(clip.compoundId, proj);
        if (!comp || visited.has(comp.id)) continue;
        // 复合片段只用了内部时间轴的一段，映射前先夹到这段里，避免越界返回 null
        const from = Math.min(sourceTimeAt(clip, 0), sourceTimeAt(clip, clip.duration));
        const to = Math.max(sourceTimeAt(clip, 0), sourceTimeAt(clip, clip.duration));
        const childMap = (t: number) => {
          const local = localAtSource(clip, Math.max(from, Math.min(to, t)));
          return local === null ? mapTime(clip.start) : mapTime(clip.start + local);
        };
        visited.add(comp.id);
        walk(comp.tracks, childMap, depth + 1, visited);
        visited.delete(comp.id);
      }
    }
  };

  walk(proj.tracks, (t) => t, 0, new Set());
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** 生成 SRT 正文；有 range 时时间码按导出范围从 0 开始 */
export function buildSrt(proj: Project = project, range?: { start: number; end: number }): string {
  const offset = range?.start ?? 0;
  const cues = subtitleCues(proj, range);
  if (!cues.length) return "";
  const body = cues
    .map((c, i) => `${i + 1}\n${srtStamp(c.start - offset)} --> ${srtStamp(c.end - offset)}\n${c.text}`)
    .join("\n\n");
  return `${body}\n`;
}

/* -------------------------------------------------- 自动断句与标点优化 */

/** 断句单位的结尾标点：中英文都算，逗号也断，只是优先级低于句末标点 */
const PUNCT = "，。！？；：、,.!?;:…";
const LEADING_PUNCT = /^[，。！？；：、,.!?;:…\s]+/;

/** 标点优化：合并重复标点、去掉句首多余标点与首尾空白 */
export function tidyPunctuation(text: string): string {
  return text
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/\n+/g, " ")
    .replace(/([，。！？；：、,.!?;:…])\1+/g, "$1")
    .replace(LEADING_PUNCT, "")
    .trim();
}

/**
 * 把一句字幕切成不超过 maxChars 的几段：优先在标点后断，
 * 没有标点就按字数硬切；英文长单词也按字数切，不丢字。
 */
export function splitSubtitleText(text: string, maxChars: number): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  const limit = Math.max(2, Math.round(maxChars));
  const chars = Array.from(clean);
  if (chars.length <= limit) return clean ? [clean] : [];

  // 先按标点聚成「原子」，句末标点之后优先断开
  const atoms: string[] = [];
  let buf = "";
  for (let i = 0; i < chars.length; i++) {
    buf += chars[i];
    const ch = chars[i];
    const isPunct = PUNCT.includes(ch);
    const atEnd = i === chars.length - 1;
    if (isPunct || atEnd) {
      atoms.push(buf);
      buf = "";
    }
  }
  if (buf) atoms.push(buf);

  const pieces: string[] = [];
  let cur = "";
  const push = () => {
    const value = cur.trim();
    if (value) pieces.push(value);
    cur = "";
  };
  for (const atom of atoms) {
    const atomLen = Array.from(atom).length;
    if (atomLen > limit) {
      // 标点太少 —— 先把当前攒的收掉，再按字数硬切这一坨
      push();
      const chunk = Array.from(atom);
      for (let i = 0; i < chunk.length; i += limit) pieces.push(chunk.slice(i, i + limit).join(""));
      continue;
    }
    if (cur && Array.from(cur).length + atomLen > limit) push();
    cur += atom;
  }
  push();
  // 硬切可能切出一个只剩标点的段：并回上一段，别让标点单独成条或被清掉
  const merged: string[] = [];
  for (const piece of pieces) {
    const onlyPunct = Array.from(piece).every((ch) => PUNCT.includes(ch));
    if (onlyPunct && merged.length) merged[merged.length - 1] += piece;
    else merged.push(piece);
  }
  return merged.length ? merged : [clean];
}

/** 按字数比例切译文：主文字切成几段，译文就跟着切几段 */
function splitSublineByWeights(subline: string, weights: number[]): string[] {
  const chars = Array.from(subline.replace(/\s+/g, " ").trim());
  if (!chars.length) return [];
  const total = weights.reduce((n, w) => n + w, 0) || 1;
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      out.push(chars.slice(used).join("").trim());
      break;
    }
    const take = Math.max(1, Math.round((chars.length * weights[i]) / total));
    const end = Math.min(chars.length, used + take);
    out.push(chars.slice(used, end).join("").trim());
    used = end;
  }
  return out;
}

export interface SplitPiece {
  text: string;
  start: number;
  duration: number;
  subline?: string;
}

/** 一条字幕断句后的结果；original 用来在预览里对照 */
export interface SplitPlanItem {
  clipId: string;
  original: string;
  originalStart: number;
  originalDuration: number;
  pieces: SplitPiece[];
  changed: boolean;
}

export interface SplitOptions {
  /** 每段最多几个字 */
  maxChars: number;
  /** 每段最短时长（秒），末尾不够就往前匀 */
  minDuration: number;
  /** 每段最长时长（秒）；0/不填 = 只按字数断 */
  maxDuration?: number;
  /** 顺带清理标点 */
  tidy: boolean;
}

/**
 * 规划断句：每条字幕的起止时间不变，内部按字数比例分给切出来的几段。
 * 除了字数上限，还可以按「最长时长」继续拆——时间被拉长的那句也会被切开。
 * 只读计算，不改工程——面板先拿它做预览，确认后再落盘。
 */
export function planSubtitleSplit(
  items: { clipId: string; start: number; duration: number; text: string; subline?: string }[],
  opts: SplitOptions
): SplitPlanItem[] {
  const minDur = Math.max(0.2, opts.minDuration || 0.4);
  const maxDur = Math.max(0, opts.maxDuration ?? 0);
  return items.map((item) => {
    const base = opts.tidy ? tidyPunctuation(item.text) : item.text.replace(/\s+/g, " ").trim();
    const texts = splitSubtitleText(base, opts.maxChars)
      .map((t) => (opts.tidy ? tidyPunctuation(t) : t))
      .filter(Boolean);
    if (!texts.length) texts.push(base);
    // 按标点断完还太长：把最长的一段继续对半拆，直到满足「最长时长」
    if (maxDur > 0 && item.duration > maxDur) {
      const want = Math.ceil(item.duration / maxDur);
      while (texts.length < want) {
        let idx = -1;
        let best = 1;
        texts.forEach((t, i) => {
          const n = Array.from(t).length;
          if (n >= 2 && n > best) {
            best = n;
            idx = i;
          }
        });
        if (idx < 0) break;
        const parts = splitSubtitleText(texts[idx], Math.max(2, Math.ceil(best / 2)));
        if (parts.length < 2) break;
        texts.splice(idx, 1, ...parts);
      }
    }
    const weights = texts.map((t) => Math.max(1, Array.from(t).length));
    const total = weights.reduce((n, w) => n + w, 0) || 1;
    const subParts = item.subline ? splitSublineByWeights(item.subline, weights) : [];
    const pieces: SplitPiece[] = [];
    let cursor = item.start;
    let left = Math.max(0.1, item.duration);
    texts.forEach((text, i) => {
      const last = i === texts.length - 1;
      // 最后一段拿剩下的；中间段按字数占比分，并给后续段留够最短时长
      const remainMin = (texts.length - 1 - i) * minDur;
      let dur = last ? left : (item.duration * weights[i]) / total;
      if (!last) dur = Math.max(minDur, Math.min(dur, left - remainMin));
      dur = Math.max(0.1, Math.min(dur, left));
      const piece: SplitPiece = { text, start: cursor, duration: dur };
      const sub = subParts[i];
      if (sub) piece.subline = sub;
      pieces.push(piece);
      cursor += dur;
      left -= dur;
    });
    const changed =
      pieces.length > 1 ||
      pieces[0]?.text !== (item.text ?? "").trim() ||
      !!subParts.some((s, i) => s !== (pieces[i]?.subline ?? ""));
    return {
      clipId: item.clipId,
      original: item.text,
      originalStart: item.start,
      originalDuration: item.duration,
      pieces,
      changed,
    };
  });
}

