/**
 * 调色：3D LUT + RGB/亮度曲线 + HSL 二级调色。
 *
 * 预览和导出共用这一份。GPU 走 WebGL2：源画面上传成纹理，一次片元着色器里做完
 * LUT 采样、两条曲线、HSL 选区，再把结果画进一张暂存画布交回 2D 管线。
 * 没有 WebGL2（老内核 / 软件渲染）时退回 CPU 逐像素，长边封顶 960，宁可糊一点也不卡死。
 *
 * LUT 只认 .cube（3D，17~64 阶）。导入的 LUT 存在 localStorage，按 id 取用；
 * 内置几套是程序生成的，不占存储，也方便没有素材时先调出个样子。
 */
import { curveValue } from "../curve";
import type { CurvePoint, GradeCurves, HslSecondary } from "../types";

export interface LutData {
  id: string;
  name: string;
  /** 每边的格数；8 阶以下没法看，64 以上 localStorage 放不下 */
  size: number;
  /** RGB 顺序，长度 = size³×3 */
  data: Uint8Array;
}

export interface LutMeta {
  id: string;
  name: string;
  size: number;
  builtin?: boolean;
}

export interface GradeParams {
  lut: string;
  lutMix: number;
  curves: GradeCurves;
  hsl: HslSecondary;
  /** 白平衡偏暖/偏冷，-1~1 */
  temperature: number;
  /** 白平衡偏品红/偏绿，-1~1 */
  tint: number;
  /** 锐化 0~1 */
  sharpen: number;
}

export const LUT_STORAGE_KEY = "xinguo.video.luts";

const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

/* ---------------------------------------------------------------- 内置 LUT */

function buildLut(id: string, name: string, fn: (r: number, g: number, b: number) => [number, number, number]): LutData {
  const size = 17;
  const data = new Uint8Array(size * size * size * 3);
  let i = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [rr, gg, bb] = fn(r / (size - 1), g / (size - 1), b / (size - 1));
        data[i++] = Math.round(clamp01(rr) * 255);
        data[i++] = Math.round(clamp01(gg) * 255);
        data[i++] = Math.round(clamp01(bb) * 255);
      }
    }
  }
  return { id, name, size, data };
}

const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const builtins: LutData[] = [
  buildLut("warm-sun", "暖阳", (r, g, b) => [r * 1.06 + 0.02, g * 1.01 + 0.005, b * 0.92]),
  buildLut("cool-night", "冷夜", (r, g, b) => [r * 0.94, g * 0.99, b * 1.08 + 0.02]),
  // 青橙：暗部往青里推、亮部往橙里推，是人像/城市夜景最常用的一档
  buildLut("teal-orange", "青橙", (r, g, b) => {
    const l = luma(r, g, b);
    const shadow = 1 - l;
    const high = l;
    return [r + high * 0.1 - shadow * 0.04, g + shadow * 0.05, b + shadow * 0.12 - high * 0.08];
  }),
  buildLut("faded-film", "胶片褪色", (r, g, b) => [
    0.08 + r * 0.82,
    0.075 + g * 0.84,
    0.06 + b * 0.8,
  ]),
  buildLut("bw-film", "黑白胶片", (r, g, b) => {
    const l = luma(r, g, b);
    return [l * 1.04, l, l * 0.94];
  }),
  buildLut("vivid", "浓郁", (r, g, b) => {
    const l = luma(r, g, b);
    return [l + (r - l) * 1.35, l + (g - l) * 1.35, l + (b - l) * 1.35];
  }),
];

const builtinById = new Map(builtins.map((l) => [l.id, l]));

/* ---------------------------------------------------------------- 导入 / 存储 */

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

function base64ToBytes(text: string): Uint8Array {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

interface StoredLut extends LutMeta {
  data: string;
}

function readStore(): StoredLut[] {
  try {
    const raw = localStorage.getItem(LUT_STORAGE_KEY);
    const list = raw ? (JSON.parse(raw) as StoredLut[]) : [];
    return Array.isArray(list) ? list.filter((l) => l && l.data && l.id) : [];
  } catch {
    return [];
  }
}

function writeStore(list: StoredLut[]) {
  try {
    localStorage.setItem(LUT_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // 配额满：LUT 没存上，但内存里还能用这一份
  }
}

const imported = new Map<string, LutData>();

for (const l of readStore()) {
  imported.set(l.id, { id: l.id, name: l.name, size: Number(l.size) || 17, data: base64ToBytes(l.data) });
}

/** 面板里列 LUT 用：内置在前，导入的在后 */
export function allLuts(): LutMeta[] {
  const out: LutMeta[] = builtins.map((l) => ({ id: l.id, name: l.name, size: l.size, builtin: true }));
  for (const l of imported.values()) out.push({ id: l.id, name: l.name, size: l.size });
  return out;
}

export function getLut(id: string): LutData | undefined {
  return builtinById.get(id) ?? imported.get(id);
}

export function lutName(id: string): string {
  return getLut(id)?.name ?? "";
}

/** 解析 .cube：只收 3D，DOMAIN_MIN/MAX 默认 0~1，不认就按 0~1 处理 */
export function parseCube(text: string, fallbackName = "LUT"): LutData | null {
  const lines = String(text ?? "").split(/\r?\n/);
  let size = 0;
  let title = "";
  let domainMin = [0, 0, 0];
  let domainMax = [1, 1, 1];
  const values: number[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("TITLE")) {
      const m = /"([^"]*)"/.exec(line);
      if (m) title = m[1].trim();
      continue;
    }
    if (upper.startsWith("LUT_3D_SIZE")) {
      size = parseInt(line.split(/\s+/)[1] || "", 10) || 0;
      continue;
    }
    if (upper.startsWith("LUT_1D_SIZE")) return null;
    if (upper.startsWith("DOMAIN_MIN")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every((n) => Number.isFinite(n))) domainMin = p;
      continue;
    }
    if (upper.startsWith("DOMAIN_MAX")) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every((n) => Number.isFinite(n))) domainMax = p;
      continue;
    }
    // 剩下的只可能是三列数值
    const p = line.split(/\s+/).map(Number);
    if (p.length >= 3 && p.slice(0, 3).every((n) => Number.isFinite(n))) values.push(p[0], p[1], p[2]);
  }
  if (!size || size < 2 || size > 64) return null;
  const expect = size * size * size * 3;
  if (values.length < expect) return null;
  const data = new Uint8Array(expect);
  const span = [domainMax[0] - domainMin[0], domainMax[1] - domainMin[1], domainMax[2] - domainMin[2]];
  for (let i = 0; i < expect; i++) {
    const ch = i % 3;
    const s = span[ch] || 1;
    data[i] = Math.round(clamp01((values[i] - domainMin[ch]) / s) * 255);
  }
  return { id: `cube-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name: title || fallbackName, size, data };
}

/** 存进 localStorage 并登记；同名覆盖由调用方决定 */
export function importLut(text: string, name: string): LutMeta | null {
  const lut = parseCube(text, name);
  if (!lut) return null;
  if (!name) lut.name = lut.name || "导入 LUT";
  imported.set(lut.id, lut);
  const store = readStore().filter((l) => l.id !== lut.id);
  store.push({ id: lut.id, name: lut.name, size: lut.size, data: bytesToBase64(lut.data) });
  writeStore(store);
  return { id: lut.id, name: lut.name, size: lut.size };
}

export function removeLut(id: string) {
  if (builtinById.has(id)) return;
  imported.delete(id);
  writeStore(readStore().filter((l) => l.id !== id));
}

/* ---------------------------------------------------------------- 有没有调色 */

const curveActive = (pts: CurvePoint[] | undefined) => !!pts && pts.length > 0;

export function gradeActive(gp: GradeParams | null | undefined): boolean {
  if (!gp) return false;
  if (gp.lut && gp.lutMix > 0.001 && getLut(gp.lut)) return true;
  if (curveActive(gp.curves.r) || curveActive(gp.curves.g) || curveActive(gp.curves.b) || curveActive(gp.curves.l)) return true;
  if (gp.hsl.on && (Math.abs(gp.hsl.saturation) > 0.001 || Math.abs(gp.hsl.luminance) > 0.001)) return true;
  if (Math.abs(gp.temperature) > 0.001 || Math.abs(gp.tint) > 0.001 || gp.sharpen > 0.001) return true;
  return false;
}

/* ---------------------------------------------------------------- 曲线/HSL 小工具 */

function curveTable(points: CurvePoint[] | undefined): Uint8Array {
  const out = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    const y = points && points.length ? curveValue(points, x, x) : x;
    out[i] = Math.round(clamp01(y) * 255);
  }
  return out;
}

export function hslWeight(hueDeg: number, target: number, range: number): number {
  let d = Math.abs(((hueDeg - target) % 360 + 360) % 360);
  if (d > 180) d = 360 - d;
  if (d >= range) return 0;
  // 靠近目标色相的一侧全量，边缘 40% 平滑收掉
  const edge = range * 0.6;
  if (d <= edge) return 1;
  const t = (range - d) / (range - edge);
  return t * t * (3 - 2 * t);
}

/* ---------------------------------------------------------------- WebGL2 */

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uCurve;
uniform sampler3D uLut;
uniform float uLutOn;
uniform float uLutSize;
uniform float uLutMix;
uniform float uHslOn;
uniform float uHue;
uniform float uRange;
uniform float uSat;
uniform float uLum;
uniform float uTemp;
uniform float uTint;
uniform float uSharpen;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 fragColor;

vec3 rgb2hsl(vec3 c) {
  float mx = max(max(c.r, c.g), c.b);
  float mn = min(min(c.r, c.g), c.b);
  float h = 0.0, s = 0.0, l = (mx + mn) * 0.5;
  float d = mx - mn;
  if (d > 0.00001) {
    s = l > 0.5 ? d / max(0.00001, 2.0 - mx - mn) : d / max(0.00001, mx + mn);
    if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
    else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h /= 6.0;
  }
  return vec3(h, s, l);
}

vec3 hsl2rgb(vec3 hsl) {
  float h = hsl.x * 6.0;
  float s = hsl.y;
  float l = hsl.z;
  float c = (1.0 - abs(2.0 * l - 1.0)) * s;
  float x = c * (1.0 - abs(mod(h, 2.0) - 1.0));
  vec3 rgb;
  if (h < 1.0) rgb = vec3(c, x, 0.0);
  else if (h < 2.0) rgb = vec3(x, c, 0.0);
  else if (h < 3.0) rgb = vec3(0.0, c, x);
  else if (h < 4.0) rgb = vec3(0.0, x, c);
  else if (h < 5.0) rgb = vec3(x, 0.0, c);
  else rgb = vec3(c, 0.0, x);
  return rgb + (l - c * 0.5);
}

vec3 curvePass(vec3 c) {
  c.r = texture(uCurve, vec2(c.r, 0.5)).r;
  c.g = texture(uCurve, vec2(c.g, 0.5)).g;
  c.b = texture(uCurve, vec2(c.b, 0.5)).b;
  c.r = texture(uCurve, vec2(c.r, 0.5)).a;
  c.g = texture(uCurve, vec2(c.g, 0.5)).a;
  c.b = texture(uCurve, vec2(c.b, 0.5)).a;
  return c;
}

void main() {
  vec4 src = texture(uSrc, vUv);
  vec3 c = src.rgb;
  // 反锐化掩模用原图四邻域做低频，再在调色前把差值加回去
  if (uSharpen > 0.001) {
    vec3 blur = texture(uSrc, vUv + vec2(uTexel.x, 0.0)).rgb
              + texture(uSrc, vUv - vec2(uTexel.x, 0.0)).rgb
              + texture(uSrc, vUv + vec2(0.0, uTexel.y)).rgb
              + texture(uSrc, vUv - vec2(0.0, uTexel.y)).rgb;
    c = clamp(c + (c - blur * 0.25) * (uSharpen * 1.6), 0.0, 1.0);
  }
  vec3 graded = c;
  if (uLutOn > 0.5) {
    float s = max(1.0, uLutSize);
    vec3 uvw = (c * (s - 1.0) + 0.5) / s;
    vec3 lut = texture(uLut, uvw).rgb;
    graded = mix(graded, lut, uLutMix);
  }
  graded = curvePass(graded);
  if (uHslOn > 0.5) {
    vec3 hsl = rgb2hsl(graded);
    float w = 0.0;
    float d = abs(hsl.x * 360.0 - uHue);
    if (d > 180.0) d = 360.0 - d;
    if (d < uRange) {
      float edge = uRange * 0.6;
      if (d <= edge) w = 1.0;
      else {
        float t = (uRange - d) / max(0.0001, uRange - edge);
        w = t * t * (3.0 - 2.0 * t);
      }
    }
    if (w > 0.0) {
      hsl.y = clamp(hsl.y + uSat * w, 0.0, 1.0);
      hsl.z = clamp(hsl.z + uLum * w * 0.5, 0.0, 1.0);
      graded = mix(graded, hsl2rgb(hsl), w);
    }
  }
  // 白平衡放在最后：前面 LUT/曲线定风格，这里只把整体色温往暖/冷、品红/绿拨
  graded.r += uTemp * 0.12 + uTint * 0.04;
  graded.g += uTemp * 0.015 - uTint * 0.08;
  graded.b += -uTemp * 0.12 + uTint * 0.04;
  fragColor = vec4(clamp(graded, 0.0, 1.0), src.a);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

class GradeRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private srcTex: WebGLTexture | null = null;
  private curveTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;
  private lutKey = "";
  private vao: WebGLVertexArrayObject | null = null;
  private failed = false;

  private init(): boolean {
    if (this.failed) return false;
    if (this.gl) return true;
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2", { premultipliedAlpha: false, preserveDrawingBuffer: false });
      if (!gl) {
        this.failed = true;
        return false;
      }
      const vs = compile(gl, gl.VERTEX_SHADER, VERT);
      const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
      if (!vs || !fs) {
        this.failed = true;
        return false;
      }
      const program = gl.createProgram();
      if (!program) {
        this.failed = true;
        return false;
      }
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        this.failed = true;
        return false;
      }
      const vao = gl.createVertexArray();
      const buffer = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program, "aPos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      this.canvas = canvas;
      this.gl = gl;
      this.program = program;
      this.vao = vao;

      this.srcTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      this.curveTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(256 * 4));
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  private uploadCurve(gl: WebGL2RenderingContext, curves: GradeCurves) {
    if (!this.curveTex) return;
    const r = curveTable(curves.r);
    const g = curveTable(curves.g);
    const b = curveTable(curves.b);
    const l = curveTable(curves.l);
    const data = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      data[i * 4] = r[i];
      data[i * 4 + 1] = g[i];
      data[i * 4 + 2] = b[i];
      data[i * 4 + 3] = l[i];
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  private uploadLut(gl: WebGL2RenderingContext, lut: LutData | undefined) {
    if (!lut) return;
    const key = `${lut.id}:${lut.size}:${lut.data.length}`;
    if (this.lutTex && this.lutKey === key) return;
    if (!this.lutTex) this.lutTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    const rgba = new Uint8Array(lut.size * lut.size * lut.size * 4);
    for (let i = 0, j = 0; i < lut.data.length; i += 3, j += 4) {
      rgba[j] = lut.data[i];
      rgba[j + 1] = lut.data[i + 1];
      rgba[j + 2] = lut.data[i + 2];
      rgba[j + 3] = 255;
    }
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA,
      lut.size,
      lut.size,
      lut.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba
    );
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    this.lutKey = key;
  }

  render(src: CanvasImageSource, sw: number, sh: number, gp: GradeParams): HTMLCanvasElement | null {
    if (!this.init() || !this.gl || !this.canvas || !this.program) return null;
    const gl = this.gl;
    try {
      if (this.canvas.width !== sw || this.canvas.height !== sh) {
        this.canvas.width = sw;
        this.canvas.height = sh;
      }
      gl.viewport(0, 0, sw, sh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      // CanvasImageSource 里还有个 SVGImageElement，WebGL 传不了；实际调用方只会给画布/视频/图片
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src as TexImageSource);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

      this.uploadCurve(gl, gp.curves);
      const lut = gp.lut && gp.lutMix > 0.001 ? getLut(gp.lut) : undefined;
      if (lut) this.uploadLut(gl, lut);

      gl.useProgram(this.program);
      gl.bindVertexArray(this.vao);
      gl.uniform1i(gl.getUniformLocation(this.program, "uSrc"), 0);
      gl.uniform1i(gl.getUniformLocation(this.program, "uCurve"), 1);
      gl.uniform1i(gl.getUniformLocation(this.program, "uLut"), 2);
      gl.uniform1f(gl.getUniformLocation(this.program, "uLutOn"), lut ? 1 : 0);
      gl.uniform1f(gl.getUniformLocation(this.program, "uLutSize"), lut?.size ?? 2);
      gl.uniform1f(gl.getUniformLocation(this.program, "uLutMix"), clamp01(gp.lutMix));
      gl.uniform1f(gl.getUniformLocation(this.program, "uHslOn"), gp.hsl.on ? 1 : 0);
      gl.uniform1f(gl.getUniformLocation(this.program, "uHue"), gp.hsl.hue);
      gl.uniform1f(gl.getUniformLocation(this.program, "uRange"), Math.max(1, gp.hsl.range));
      gl.uniform1f(gl.getUniformLocation(this.program, "uSat"), gp.hsl.saturation);
      gl.uniform1f(gl.getUniformLocation(this.program, "uLum"), gp.hsl.luminance);
      gl.uniform1f(gl.getUniformLocation(this.program, "uTemp"), Math.max(-1, Math.min(1, gp.temperature || 0)));
      gl.uniform1f(gl.getUniformLocation(this.program, "uTint"), Math.max(-1, Math.min(1, gp.tint || 0)));
      gl.uniform1f(gl.getUniformLocation(this.program, "uSharpen"), clamp01(gp.sharpen));
      gl.uniform2f(gl.getUniformLocation(this.program, "uTexel"), 1 / Math.max(1, sw), 1 / Math.max(1, sh));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return this.canvas;
    } catch {
      // 跨源纹理/上下文丢失：这一帧不调色，别把整帧弄丢
      this.failed = true;
      return null;
    }
  }
}

/** 每份 render/lut 模块只有一个渲染器：同一帧里的多次调色是串行 drawImage，复用安全 */
let renderer: GradeRenderer | null = null;

/* ---------------------------------------------------------------- CPU 退路 */

function gradeCpu(src: CanvasImageSource, sw: number, sh: number, gp: GradeParams): HTMLCanvasElement | null {
  const k = Math.min(1, 960 / Math.max(1, sw, sh));
  const W = Math.max(1, Math.round(sw * k));
  const H = Math.max(1, Math.round(sh * k));
  let canvas = cpuCanvas;
  if (!canvas) {
    canvas = document.createElement("canvas");
    cpuCanvas = canvas;
  }
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(src, 0, 0, W, H);
    const img = ctx.getImageData(0, 0, W, H);
    const d = img.data;
    const rt = curveTable(gp.curves.r);
    const gt = curveTable(gp.curves.g);
    const bt = curveTable(gp.curves.b);
    const lt = curveTable(gp.curves.l);
    const lut = gp.lut && gp.lutMix > 0.001 ? getLut(gp.lut) : undefined;
    const mix = clamp01(gp.lutMix);
    const n = lut?.size ?? 0;
    const hslOn = gp.hsl.on && (Math.abs(gp.hsl.saturation) > 0.001 || Math.abs(gp.hsl.luminance) > 0.001);
    const temp = Math.max(-1, Math.min(1, gp.temperature || 0));
    const tint = Math.max(-1, Math.min(1, gp.tint || 0));
    const sharpen = clamp01(gp.sharpen);
    for (let i = 0; i < d.length; i += 4) {
      let r = rt[d[i]] / 255;
      let g = gt[d[i + 1]] / 255;
      let b = bt[d[i + 2]] / 255;
      r = lt[Math.round(r * 255)] / 255;
      g = lt[Math.round(g * 255)] / 255;
      b = lt[Math.round(b * 255)] / 255;
      if (lut && n > 1) {
        // 最近邻采样就够：CPU 退路本来只求「颜色大致对上」，不追求 GPU 级平滑
        const lr = Math.round(r * (n - 1));
        const lg = Math.round(g * (n - 1));
        const lb = Math.round(b * (n - 1));
        const o = ((lb * n + lg) * n + lr) * 3;
        r += (lut.data[o] / 255 - r) * mix;
        g += (lut.data[o + 1] / 255 - g) * mix;
        b += (lut.data[o + 2] / 255 - b) * mix;
      }
      if (hslOn) {
        const [h, s, l] = rgbToHsl(r, g, b);
        const w = hslWeight(h * 360, gp.hsl.hue, gp.hsl.range);
        if (w > 0) {
          const ns = clamp01(s + gp.hsl.saturation * w);
          const nl = clamp01(l + gp.hsl.luminance * w * 0.5);
          const rgb = hslToRgb(h, ns, nl);
          r += (rgb[0] - r) * w;
          g += (rgb[1] - g) * w;
          b += (rgb[2] - b) * w;
        }
      }
      d[i] = Math.round(clamp01(r + temp * 0.12 + tint * 0.04) * 255);
      d[i + 1] = Math.round(clamp01(g + temp * 0.015 - tint * 0.08) * 255);
      d[i + 2] = Math.round(clamp01(b - temp * 0.12 + tint * 0.04) * 255);
    }
    if (sharpen > 0.001) {
      // 3×3 十字反锐化：先留一份调色结果，避免邻域读到自己刚写出去的锐化值
      const from = new Uint8ClampedArray(d);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          const left = x > 0 ? i - 4 : i;
          const right = x < W - 1 ? i + 4 : i;
          const up = y > 0 ? i - W * 4 : i;
          const down = y < H - 1 ? i + W * 4 : i;
          for (let c = 0; c < 3; c++) {
            const blur = (from[left + c] + from[right + c] + from[up + c] + from[down + c]) * 0.25;
            d[i + c] = from[i + c] + (from[i + c] - blur) * sharpen * 1.6;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
  } catch {
    return null;
  }
}

let cpuCanvas: HTMLCanvasElement | null = null;

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  let h = 0;
  let s = 0;
  if (d > 1e-6) {
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (mx === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hh = h * 6;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 1) [r, g, b] = [c, x, 0];
  else if (hh < 2) [r, g, b] = [x, c, 0];
  else if (hh < 3) [r, g, b] = [0, c, x];
  else if (hh < 4) [r, g, b] = [0, x, c];
  else if (hh < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [r + m, g + m, b + m];
}

/* ---------------------------------------------------------------- 对外 */

/**
 * 把调色作用到一张已经画好的画面上，返回新的画面源；没有可做的调色就原样返回。
 * 返回值可能是 WebGL 画布，调用方应立刻 drawImage 用掉，不要长期持有。
 */
export function gradeSource(src: CanvasImageSource, sw: number, sh: number, gp: GradeParams): CanvasImageSource {
  if (!gradeActive(gp) || !sw || !sh) return src;
  if (!renderer) renderer = new GradeRenderer();
  const gpu = renderer.render(src, sw, sh, gp);
  if (gpu) return gpu;
  const cpu = gradeCpu(src, sw, sh, gp);
  return cpu ?? src;
}
