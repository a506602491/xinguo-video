/**
 * 示波器：RGB 波形 + 矢量图（Cb/Cr 散布）。
 *
 * 只在属性面板打开时按需抓预览画布算一次，不参与逐帧合成。
 * 采样量封顶 4 万像素：4K 预览整幅扫一遍只为看个分布，太浪费。
 */
const SAMPLE_LIMIT = 40000;

export interface ScopeSample {
  wave: Uint16Array;
  /** 每列的高度（波形图） */
  waveH: number;
  /** 每段宽度 */
  waveW: number;
  vec: Uint16Array;
  vecSize: number;
}

function grab(source: CanvasImageSource): ImageData | null {
  const sw = (source as HTMLCanvasElement).width || (source as HTMLVideoElement).videoWidth || 0;
  const sh = (source as HTMLCanvasElement).height || (source as HTMLVideoElement).videoHeight || 0;
  if (!sw || !sh) return null;
  const k = Math.min(1, 480 / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(source, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  } catch {
    return null;
  }
}

/** 算一遍分布；调用方自己决定多久算一次 */
export function sampleScopes(source: CanvasImageSource): ScopeSample | null {
  const img = grab(source);
  if (!img) return null;
  const { width: w, height: h, data } = img;
  const waveW = 256;
  const waveH = 160;
  const vecSize = 160;
  const wave = new Uint16Array(3 * waveW * waveH);
  const vec = new Uint16Array(vecSize * vecSize);
  const step = Math.max(1, Math.floor((w * h) / SAMPLE_LIMIT));
  const thirdW = waveW / 3;
  const half = vecSize / 2;

  for (let i = 0, px = 0; i < data.length; i += 4, px++) {
    if (px % step !== 0) continue;
    const x = px % w;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    // RGB 波形：三条并排，每条按自己的通道值画点
    for (let ch = 0; ch < 3; ch++) {
      const v = ch === 0 ? r : ch === 1 ? g : b;
      const col = Math.min(waveW - 1, Math.floor((x / w) * thirdW) + Math.floor(ch * thirdW));
      const row = Math.min(waveH - 1, Math.floor((1 - v / 255) * (waveH - 1)));
      const idx = ch * waveW * waveH + row * waveW + col;
      if (wave[idx] < 60000) wave[idx]++;
    }
    // 矢量图：Cb/Cr 落在圆心为 128 的平面上
    const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
    const vx = Math.round((cb / 127.5) * (half - 2) + half);
    const vy = Math.round((cr / 127.5) * (half - 2) + half);
    if (vx >= 0 && vx < vecSize && vy >= 0 && vy < vecSize) {
      const idx = (vecSize - 1 - vy) * vecSize + vx;
      if (vec[idx] < 60000) vec[idx]++;
    }
  }
  return { wave, waveH, waveW, vec, vecSize };
}

/** 画到目标画布：左侧 RGB 波形，右侧矢量图 */
export function drawScopes(target: HTMLCanvasElement, source: CanvasImageSource | null): boolean {
  const ctx = target.getContext("2d");
  if (!ctx) return false;
  const W = target.width;
  const H = target.height;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(255,255,255,0.09)";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = (H * i) / 4;
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(W, y + 0.5);
    ctx.stroke();
  }
  if (!source) {
    ctx.fillStyle = "rgba(255,255,255,0.35)";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("没有画面", W / 2, H / 2);
    return false;
  }
  const sample = sampleScopes(source);
  if (!sample) return false;

  const waveW = Math.round(W * 0.62);
  const waveH = H - 10;
  const waveTop = 5;
  const img = ctx.createImageData(waveW, waveH);
  const d = img.data;
  const colors = [
    [255, 90, 90],
    [90, 235, 130],
    [110, 150, 255],
  ];
  for (let row = 0; row < waveH; row++) {
    const sy = Math.min(sample.waveH - 1, Math.floor((row / waveH) * sample.waveH));
    for (let col = 0; col < waveW; col++) {
      const sx = Math.min(sample.waveW - 1, Math.floor((col / waveW) * sample.waveW));
      let best = 0;
      let ch = 0;
      for (let c = 0; c < 3; c++) {
        const n = sample.wave[c * sample.waveW * sample.waveH + sy * sample.waveW + sx];
        if (n > best) {
          best = n;
          ch = c;
        }
      }
      if (!best) continue;
      const a = Math.min(1, best * 0.55);
      const o = (row * waveW + col) * 4;
      d[o] = colors[ch][0];
      d[o + 1] = colors[ch][1];
      d[o + 2] = colors[ch][2];
      d[o + 3] = Math.round(a * 255);
    }
  }
  const tmp = document.createElement("canvas");
  tmp.width = waveW;
  tmp.height = waveH;
  tmp.getContext("2d")?.putImageData(img, 0, 0);
  ctx.drawImage(tmp, 0, waveTop);

  // 矢量图：圆形网格 + 点阵
  const size = Math.min(H - 16, W - waveW - 24);
  const cx = waveW + (W - waveW) / 2;
  const cy = H / 2;
  const radius = size / 2;
  ctx.strokeStyle = "rgba(255,255,255,0.16)";
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, radius * 0.5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.stroke();

  const vecCtx = ctx;
  vecCtx.save();
  vecCtx.beginPath();
  vecCtx.arc(cx, cy, radius, 0, Math.PI * 2);
  vecCtx.clip();
  for (let y = 0; y < sample.vecSize; y++) {
    for (let x = 0; x < sample.vecSize; x++) {
      const n = sample.vec[y * sample.vecSize + x];
      if (!n) continue;
      const px = cx - radius + (x / sample.vecSize) * radius * 2;
      const py = cy - radius + (y / sample.vecSize) * radius * 2;
      vecCtx.globalAlpha = Math.min(0.9, n * 0.35);
      vecCtx.fillStyle = "#7fe0c8";
      vecCtx.fillRect(px, py, 1.6, 1.6);
    }
  }
  vecCtx.restore();
  return true;
}
