/**
 * 快捷键表：唯一的定义处，编辑器、预览全屏和「快捷键一览」弹窗都从这里取。
 *
 * 键位字符串统一成「ctrl+alt+shift+键」的小写形式，判断时把 e.key 也换成同一形式再逐字比较，
 * 不按修饰键组合去猜——以前 Ctrl+B 顺手也吃 Shift+B，改键以后这种「顺手」就成了冲突源。
 *
 * 用户改过的键位只存覆盖项（id → 键位），默认键位仍写在代码里；
 * 「恢复默认」就是删掉覆盖项，不依赖旧版本的存储内容。
 */
import { reactive } from "vue";

export type ShortcutGroup = "播放" | "时间线" | "源监视器" | "编辑" | "工程与导出";

export interface ShortcutDef {
  id: string;
  label: string;
  group: ShortcutGroup;
  /** 默认键位 */
  key: string;
}

/** 表里按分组顺序排，弹窗也照这个顺序显示 */
export const SHORTCUTS: ShortcutDef[] = [
  { id: "play", label: "播放 / 暂停", group: "播放", key: "space" },
  { id: "prevFrame", label: "上一帧", group: "播放", key: "arrowleft" },
  { id: "nextFrame", label: "下一帧", group: "播放", key: "arrowright" },
  { id: "prev10", label: "后退 10 帧", group: "播放", key: "shift+arrowleft" },
  { id: "next10", label: "前进 10 帧", group: "播放", key: "shift+arrowright" },
  { id: "toStart", label: "回到开头", group: "播放", key: "home" },
  { id: "toEnd", label: "跳到结尾", group: "播放", key: "end" },
  { id: "shuttleBack", label: "倒放（再按加快）", group: "播放", key: "j" },
  { id: "shuttleStop", label: "停止倍速播放", group: "播放", key: "k" },
  { id: "shuttleForward", label: "快放（再按加快）", group: "播放", key: "l" },
  { id: "fullscreen", label: "预览全屏", group: "播放", key: "f" },

  { id: "setIn", label: "把当前画面设为入点", group: "时间线", key: "i" },
  { id: "setOut", label: "把当前画面设为出点", group: "时间线", key: "o" },
  { id: "split", label: "在播放头分割", group: "时间线", key: "s" },
  { id: "splitAll", label: "分割全部轨道", group: "时间线", key: "ctrl+b" },
  { id: "trimStart", label: "剪掉选中片段的左半段", group: "时间线", key: "q" },
  { id: "trimEnd", label: "剪掉选中片段的右半段", group: "时间线", key: "w" },
  { id: "slip", label: "滑移内容（Slip）后一帧", group: "时间线", key: "y" },
  { id: "slipBack", label: "滑移内容（Slip）前一帧", group: "时间线", key: "shift+y" },
  { id: "slide", label: "滑动片段（Slide）后一帧", group: "时间线", key: "u" },
  { id: "slideBack", label: "滑动片段（Slide）前一帧", group: "时间线", key: "shift+u" },
  { id: "roll", label: "滚动剪辑点（Roll）后一帧", group: "时间线", key: "r" },
  { id: "rollBack", label: "滚动剪辑点（Roll）前一帧", group: "时间线", key: "shift+r" },
  { id: "remove", label: "删除选中片段", group: "时间线", key: "delete" },
  { id: "rippleDelete", label: "波纹删除（后面的片段前移）", group: "时间线", key: "shift+delete" },
  { id: "marker", label: "在播放头加标记", group: "时间线", key: "m" },
  { id: "selectAll", label: "全选片段", group: "时间线", key: "ctrl+a" },
  { id: "crop", label: "进入 / 退出画布裁剪", group: "时间线", key: "c" },

  // 源监视器开着并拿到焦点时，上面的播放 / 逐帧 / J-K-L / I / O 都作用于素材预览；
  // 下面这三个是它独有的动作，焦点不在源监视器上时不响应。
  { id: "sourceClearRange", label: "清除入出点（源监视器）", group: "源监视器", key: "shift+x" },
  { id: "sourceInsert", label: "把入出点区间插入时间线", group: "源监视器", key: "," },
  { id: "sourceOverwrite", label: "把入出点区间覆盖到时间线", group: "源监视器", key: "." },

  { id: "undo", label: "撤销", group: "编辑", key: "ctrl+z" },
  { id: "redo", label: "重做", group: "编辑", key: "ctrl+y" },
  { id: "copy", label: "复制片段", group: "编辑", key: "ctrl+c" },
  { id: "paste", label: "粘贴片段", group: "编辑", key: "ctrl+v" },
  { id: "duplicate", label: "原地复制一份", group: "编辑", key: "ctrl+d" },
  { id: "copyAttrs", label: "复制片段属性", group: "编辑", key: "ctrl+alt+c" },
  { id: "pasteAttrs", label: "粘贴片段属性", group: "编辑", key: "ctrl+alt+v" },
  { id: "group", label: "编组", group: "编辑", key: "ctrl+g" },
  { id: "ungroup", label: "取消编组", group: "编辑", key: "ctrl+shift+g" },

  { id: "save", label: "保存工程", group: "工程与导出", key: "ctrl+s" },
  { id: "saveAs", label: "另存为", group: "工程与导出", key: "ctrl+shift+s" },
  { id: "export", label: "导出成片", group: "工程与导出", key: "ctrl+e" },
  { id: "shortcuts", label: "快捷键一览", group: "工程与导出", key: "shift+?" },
];

export const SHORTCUT_GROUPS: ShortcutGroup[] = ["播放", "时间线", "源监视器", "编辑", "工程与导出"];

/**
 * 同一功能留的顺手别名。别名不可改，也不在弹窗里单独列一行：
 * Ctrl+Shift+Z 和 Backspace 是用户多年养成的习惯，改主键位时不该把它们弄丢。
 */
const ALIASES: Record<string, string> = {
  "ctrl+shift+z": "redo",
  backspace: "remove",
  "shift+backspace": "rippleDelete",
};

const STORAGE_KEY = "xinguo-video-shortcuts";

function readOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export const shortcutOverrides = reactive<Record<string, string>>(readOverrides());

/**
 * 弹窗打开或正在录音键位时，编辑器与预览不要再响应快捷键：
 * 否则在弹窗里按 S 会在背后把时间线分割了。
 */
export const shortcutGuard = reactive({ blocked: false });

function persist() {
  try {
    if (Object.keys(shortcutOverrides).length) localStorage.setItem(STORAGE_KEY, JSON.stringify(shortcutOverrides));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存不下只影响下次启动的键位，不影响这次编辑
  }
}

export function bindingOf(id: string): string {
  return shortcutOverrides[id] ?? SHORTCUTS.find((s) => s.id === id)?.key ?? "";
}

export function labelOf(id: string): string {
  return SHORTCUTS.find((s) => s.id === id)?.label ?? id;
}

export function setBinding(id: string, binding: string) {
  if (binding === SHORTCUTS.find((s) => s.id === id)?.key) delete shortcutOverrides[id];
  else shortcutOverrides[id] = binding;
  persist();
}

export function resetBinding(id: string) {
  delete shortcutOverrides[id];
  persist();
}

export function resetAllBindings() {
  for (const id of Object.keys(shortcutOverrides)) delete shortcutOverrides[id];
  persist();
}

/** 把 e.key 换成和键位字符串一致的写法 */
export function eventBinding(e: KeyboardEvent): string {
  const key = e.key === " " ? "space" : e.key.toLowerCase();
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

const KEY_LABELS: Record<string, string> = {
  space: "空格",
  arrowleft: "←",
  arrowright: "→",
  arrowup: "↑",
  arrowdown: "↓",
  delete: "Delete",
  backspace: "Backspace",
  home: "Home",
  end: "End",
  escape: "Esc",
  "?": "?",
};

/** 显示用：Ctrl+Shift+S、空格、← */
export function formatBinding(binding: string): string {
  if (!binding) return "未设置";
  return binding
    .split("+")
    .map((part) => {
      if (part === "ctrl") return "Ctrl";
      if (part === "alt") return "Alt";
      if (part === "shift") return "Shift";
      if (KEY_LABELS[part]) return KEY_LABELS[part];
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join("+");
}

/**
 * 这个键位被谁占了（除了 ignoreId 自己）。返回占用者的 id，
 * 没被占返回空串；别名也算占用，免得用户把别的功能改到固定别名上。
 */
export function bindingOwner(binding: string, ignoreId?: string): string {
  for (const def of SHORTCUTS) {
    if (def.id !== ignoreId && bindingOf(def.id) === binding) return def.id;
  }
  const alias = ALIASES[binding];
  if (alias && alias !== ignoreId) return alias;
  return "";
}

/** e 命中了哪个功能；没命中返回 null */
export function matchShortcut(e: KeyboardEvent): string | null {
  const binding = eventBinding(e);
  for (const def of SHORTCUTS) {
    if (bindingOf(def.id) === binding) return def.id;
  }
  return ALIASES[binding] ?? null;
}
