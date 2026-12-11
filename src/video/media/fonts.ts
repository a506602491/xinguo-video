/**
 * 自定义字体：用户自己挑字体文件（ttf / otf / woff / woff2），注册进当前 WebView 并拷一份到应用缓存，
 * 下次打开按 localStorage 里的清单重新注册。
 *
 * 版权口径：只读用户自己提供、自己机器上的文件，不下载、不打包、不再分发；
 * 导出的视频里用了这些字形，授权由用户自己负责。系统字体列表见 presets.ts 的 FONTS。
 */
import { computed, reactive, ref } from "vue";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { exists, mkdir, readFile, remove, writeFile } from "@tauri-apps/plugin-fs";
import { open } from "@tauri-apps/plugin-dialog";
import { FONTS, type FontOption } from "../presets";
import { isShell } from "./localFiles";

export interface CustomFont {
  id: string;
  label: string;
  /** canvas/CSS 里用的 family 名，统一 XGVP_<id>，避免和系统字体撞名 */
  family: string;
  fileName: string;
  /** 缓存里的绝对路径；浏览器调试版为空（只在本次会话有效） */
  path: string;
  size: number;
}

export const customFonts = reactive<CustomFont[]>([]);
export const fontBusy = ref(false);

const STORE_KEY = "xgvp.customFonts.v1";
const MAX_FONT_BYTES = 24 * 1024 * 1024;
const FONT_EXT = /\.(ttf|otf|woff2?|ttc)$/i;

/** 注册过的 FontFace，卸载字体时要按 id 找回它 */
const faces = new Map<string, FontFace>();

/** 下拉里的全部字体：系统字体在前，导入的字体单列一组 */
export const fontChoices = computed<FontOption[]>(() => [
  ...FONTS,
  ...customFonts.map((f) => ({ label: f.label, family: `"${f.family}"`, group: "导入的字体" })),
]);

export const fontGroups = computed(() => {
  const order: string[] = [];
  const map = new Map<string, FontOption[]>();
  for (const f of fontChoices.value) {
    const g = f.group || "常用";
    if (!map.has(g)) {
      map.set(g, []);
      order.push(g);
    }
    map.get(g)!.push(f);
  }
  return order.map((g) => ({ name: g, fonts: map.get(g)! }));
});

function saveList() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(customFonts.map(({ id, label, family, fileName, path, size }) => ({ id, label, family, fileName, path, size }))));
  } catch {
    // 存不进 localStorage 不影响本次会话，只是下次要重新导入
  }
}

function loadList(): CustomFont[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "[]") as Partial<CustomFont>[];
    return raw
      .filter((f) => f && typeof f.id === "string" && typeof f.family === "string" && typeof f.path === "string")
      .map((f) => ({
        id: String(f.id),
        label: String(f.label || "导入字体"),
        family: String(f.family),
        fileName: String(f.fileName || ""),
        path: String(f.path || ""),
        size: Number(f.size) || 0,
      }));
  } catch {
    return [];
  }
}

const baseName = (p: string) => p.replace(/\\/g, "/").split("/").pop() ?? p;

async function register(font: CustomFont, bytes: Uint8Array) {
  if (typeof FontFace === "undefined") throw new Error("当前环境不支持注册字体");
  // 拷进一块确定的 ArrayBuffer：插件读出来的是 ArrayBufferLike，FontFace 只收 BufferSource
  const data = new Uint8Array(bytes.length);
  data.set(bytes);
  const face = new FontFace(font.family, data.buffer);
  await face.load();
  document.fonts.add(face);
  faces.set(font.id, face);
}

/** 开机恢复：清单里的字体逐个注册；缓存被清掉的条目顺手从清单里摘掉，不拦启动 */
export async function restoreCustomFonts(): Promise<void> {
  if (!isShell()) return;
  const list = loadList();
  for (const font of list) {
    try {
      if (!font.path || !(await exists(font.path))) continue;
      await register(font, await readFile(font.path));
      customFonts.push(font);
    } catch {
      // 字体文件坏了或被删了：跳过这一条
    }
  }
}

interface PickedFont {
  name: string;
  path: string;
  file?: File;
}

function pickFontFiles(): Promise<PickedFont[]> {
  if (isShell()) {
    return open({
      multiple: true,
      title: "选择字体文件",
      filters: [{ name: "字体", extensions: ["ttf", "otf", "woff", "woff2", "ttc"] }],
    }).then((picked) => {
      const paths = picked ? (Array.isArray(picked) ? picked : [picked]) : [];
      return paths.map((path) => ({ name: baseName(path), path }));
    });
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".ttf,.otf,.woff,.woff2,.ttc";
    let settled = false;
    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("focus", onFocus);
      resolve(files.map((file) => ({ name: file.name, path: "", file })));
    };
    const onFocus = () => setTimeout(() => { if (!input.files?.length) finish([]); }, 800);
    input.onchange = () => finish([...(input.files ?? [])]);
    window.addEventListener("focus", onFocus, { once: true });
    input.click();
  });
}

export async function importCustomFonts(): Promise<{ ok: number; failed: string[] }> {
  if (fontBusy.value) return { ok: 0, failed: [] };
  fontBusy.value = true;
  const failed: string[] = [];
  let ok = 0;
  try {
    const entries = await pickFontFiles();
    let dir = "";
    if (isShell() && entries.length) {
      dir = await join(await appCacheDir(), "xinguo-video-fonts");
      await mkdir(dir, { recursive: true });
    }
    for (const e of entries) {
      if (!FONT_EXT.test(e.name)) {
        failed.push(`${e.name}：不是字体文件`);
        continue;
      }
      try {
        const bytes = e.file ? new Uint8Array(await e.file.arrayBuffer()) : await readFile(e.path);
        if (bytes.length > MAX_FONT_BYTES) {
          failed.push(`${e.name}：超过 24 MB，太大了`);
          continue;
        }
        if (customFonts.some((f) => f.fileName === e.name && f.size === bytes.length)) {
          failed.push(`${e.name}：已经导入过`);
          continue;
        }
        const id = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
        const family = `XGVP_${id}`;
        const label = e.name.replace(FONT_EXT, "");
        let path = "";
        if (isShell() && e.path) {
          path = await join(dir, `${id}-${e.name.replace(/[\\/:*?"<>|]/g, "_")}`);
          await writeFile(path, bytes);
        }
        const font: CustomFont = { id, label, family, fileName: e.name, path, size: bytes.length };
        await register(font, bytes);
        customFonts.push(font);
        ok++;
      } catch (err) {
        failed.push(`${e.name}：${err instanceof Error ? err.message : "注册失败"}`);
      }
    }
    if (ok) {
      saveList();
      if (!isShell()) failed.push("浏览器调试版不落盘：刷新后需要重新导入字体");
    }
    return { ok, failed };
  } finally {
    fontBusy.value = false;
  }
}

/** 从列表里拿掉并尽力释放：不删用户原来的字体文件，只删缓存副本 */
export async function removeCustomFont(id: string): Promise<void> {
  const idx = customFonts.findIndex((f) => f.id === id);
  if (idx < 0) return;
  const [font] = customFonts.splice(idx, 1);
  const face = faces.get(font.id);
  if (face) {
    try {
      document.fonts.delete(face);
    } catch {
      // 有些内核不允许删，留在内存里也只影响这一个会话
    }
    faces.delete(font.id);
  }
  saveList();
  if (font.path) {
    try {
      await remove(font.path);
    } catch {
      // 缓存文件删不掉就算了，反正清单里已经没有它
    }
  }
}
