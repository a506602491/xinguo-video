/**
 * 丢失素材的批量重定位：扫描目录 → 收集媒体候选 → 按文件名 / 大小 / 时长 / 内容指纹打分。
 *
 * 这里只负责「算」，不直接改素材：界面先把匹配结果摆出来让用户逐条确认，
 * 确认后才走 library.relinkAssetTo 换路径。素材 id 不变，时间线引用自动恢复。
 * 判据里最硬的是内容指纹（大小 + 头尾采样哈希，见 src-tauri 的 file_fingerprint）：
 * 同名同大小但指纹不同的，直接判成「不是同一份」，不给用户误连的机会。
 */
import { invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { readDir, stat } from "@tauri-apps/plugin-fs";
import { kindOfName } from "./localFiles";

export interface ScanFile {
  path: string;
  name: string;
  size: number;
  /** 所在目录，用来判断「还在原来的文件夹里」 */
  dir: string;
}

/** 待匹配的丢失素材（从工程清单里拿到的原始信息） */
export interface MatchInput {
  id: string;
  name: string;
  path: string;
  kind: string;
  /** 原文件大小；0 = 老工程没记 */
  size: number;
  /** 原时长；0 = 未知（图片本来就没有） */
  duration: number;
  /** 内容指纹；空串 = 老工程没记或算不出来 */
  fingerprint: string;
}

export interface MatchCandidate {
  file: ScanFile;
  score: number;
  reasons: string[];
  /** 深度匹配时探测到的时长；0 = 没探 */
  duration: number;
  /** 深度匹配时算出的指纹；空串 = 没算 */
  hash: string;
}

export interface MatchResult {
  input: MatchInput;
  /** 按分数从高到低；指纹明确不一致的已经剔除 */
  candidates: MatchCandidate[];
  /** 是否建议直接采用第一条 */
  confident: boolean;
}

export interface MatchOptions {
  /** 探测媒体时长（更准，但每个候选都要起一次 ffmpeg，慢） */
  probeDuration: boolean;
  /** 比对内容指纹（只在工程里记过指纹、且候选大小一致时算） */
  useHash: boolean;
}

const MAX_DEPTH = 8;
const MAX_FILES = 4000;
const MAX_CANDIDATES = 8;
const PROBE_BUDGET = 24;
const HASH_BUDGET = 40;

export function baseNameOf(path: string): string {
  return path.replace(/\\/g, "/").split("/").pop() || path;
}

/** 原始写法的所在目录：拿去 readDir 用，不能小写化 */
export function folderOf(path: string): string {
  return path.replace(/[\\/][^\\/]*$/, "");
}

export function dirOfPath(path: string): string {
  return folderOf(path).replace(/\\/g, "/").toLowerCase();
}

function stemOf(name: string): string {
  return name.replace(/\.[^.]+$/, "").toLowerCase();
}

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

/** 递归扫目录，只收媒体文件；读不了的目录跳过，不让一个坏目录毁掉整次扫描 */
export async function scanMediaDirs(
  dirs: string[],
  onProgress?: (found: number, dir: string) => void
): Promise<ScanFile[]> {
  const out: ScanFile[] = [];
  const seen = new Set<string>();
  const walk = async (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
    let entries: Awaited<ReturnType<typeof readDir>>;
    try {
      entries = await readDir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return;
      if (!entry.name || entry.name.startsWith(".")) continue;
      const path = await join(dir, entry.name).catch(() => "");
      if (!path) continue;
      if (entry.isDirectory) {
        await walk(path, depth + 1);
        continue;
      }
      if (!kindOfName(entry.name)) continue;
      const key = path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let size = 0;
      try {
        size = Number((await stat(path)).size ?? 0);
      } catch {
        // 拿不到大小就按 0 算，匹配时只少一条判据
      }
      out.push({ path, name: entry.name, size, dir: dirOfPath(path) });
      onProgress?.(out.length, dir);
    }
  };
  for (const dir of dirs) {
    if (!dir) continue;
    await walk(dir, 0);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

/** 探一次媒体时长；失败返回 0 */
async function probeDuration(path: string): Promise<number> {
  try {
    const text = await invoke<string>("ffmpeg_probe", { path });
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  } catch {
    return 0;
  }
}

async function fingerprintOf(path: string): Promise<string> {
  try {
    return await invoke<string>("file_fingerprint", { path });
  } catch {
    return "";
  }
}

function preScore(input: MatchInput, file: ScanFile): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  if (file.name.toLowerCase() === input.name.toLowerCase()) {
    score += 60;
    reasons.push("同名");
  } else if (stemOf(file.name) === stemOf(input.name)) {
    score += 25;
    reasons.push("主名相同");
  } else if (stemOf(file.name).includes(stemOf(input.name)) || stemOf(input.name).includes(stemOf(file.name))) {
    score += 8;
    reasons.push("名字相近");
  }

  if (input.size > 0 && file.size > 0) {
    if (file.size === input.size) {
      score += 30;
      reasons.push("大小一致");
    } else if (Math.abs(file.size - input.size) / input.size <= 0.01) {
      score += 10;
      reasons.push("大小接近");
    } else {
      // 差得离谱基本不是同一份；同名也只是名字撞了
      score -= 25;
    }
  }

  if (extOf(file.name) === extOf(input.name) && extOf(input.name)) score += 5;
  if (input.path && file.dir === dirOfPath(input.path)) {
    score += 8;
    reasons.push("原目录");
  }
  return { score, reasons };
}

export function confidenceOf(score: number): { label: string; tone: "high" | "mid" | "low" } {
  if (score >= 105) return { label: "确定", tone: "high" };
  if (score >= 70) return { label: "很可能", tone: "high" };
  if (score >= 40) return { label: "可能", tone: "mid" };
  return { label: "低", tone: "low" };
}

/**
 * 给每个丢失素材找候选。候选按分数排序，第一条就是建议；
 * 分数够高且不是「并列第一」才算 confident，界面只对这种情况默认勾选。
 */
export async function matchMissingAssets(
  inputs: MatchInput[],
  files: ScanFile[],
  options: MatchOptions,
  onProgress?: (done: number, total: number) => void
): Promise<MatchResult[]> {
  const out: MatchResult[] = [];
  let probeLeft = PROBE_BUDGET;
  let hashLeft = HASH_BUDGET;

  for (const [index, input] of inputs.entries()) {
    const scored = files
      .map((file) => {
        const { score, reasons } = preScore(input, file);
        return { file, score, reasons, duration: 0, hash: "" };
      })
      .filter((c) => c.score >= 20)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_CANDIDATES);

    if (options.useHash && input.fingerprint) {
      for (const cand of scored) {
        if (hashLeft <= 0) break;
        if (input.size > 0 && cand.file.size > 0 && cand.file.size !== input.size) continue;
        if (cand.score < 55) continue;
        hashLeft--;
        const hash = await fingerprintOf(cand.file.path);
        if (!hash) continue;
        cand.hash = hash;
        if (hash === input.fingerprint) {
          cand.score += 100;
          cand.reasons.unshift("内容指纹一致");
        } else {
          // 指纹不一致：同名同大小也只是巧合，直接出局
          cand.score -= 200;
          cand.reasons.push("内容不一致");
        }
      }
    }

    if (options.probeDuration && input.duration > 0) {
      for (const cand of scored) {
        if (probeLeft <= 0) break;
        if (cand.score < 25) continue;
        probeLeft--;
        const d = await probeDuration(cand.file.path);
        if (!d) continue;
        cand.duration = d;
        const diff = Math.abs(d - input.duration);
        if (diff <= 0.25) {
          cand.score += 25;
          cand.reasons.push("时长一致");
        } else if (diff <= 1) {
          cand.score += 10;
          cand.reasons.push("时长接近");
        }
      }
    }

    const candidates = scored
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((c) => ({ file: c.file, score: c.score, reasons: c.reasons, duration: c.duration, hash: c.hash }));

    const top = candidates[0];
    const second = candidates[1];
    const confident = !!top && top.score >= 70 && (!second || top.score - second.score >= 10);
    out.push({ input, candidates, confident });
    onProgress?.(index + 1, inputs.length);
  }
  return out;
}
