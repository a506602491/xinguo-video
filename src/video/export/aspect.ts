/**
 * 画幅适配：把一帧按工程画幅画好的画面放进目标尺寸的画布。
 *
 * 默认（native）不动：现有导出是按目标画布重新排版每个片段的，行为和以前完全一样。
 * contain / cover / blur 只用于平台预设这种「工程画幅 ≠ 成片画幅」的场合：
 * 先用工程画幅把整帧画好，再整张缩放贴到成片上，画面构图不会被重排。
 */
import type { ExportAspectFit } from "../presets";

/**
 * 把 source 整张放进 ctx 的画布。
 * background 只在 contain 时用来填空边；blur 用画面自身的放大模糊版本垫底。
 */
export function drawFitted(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  fit: ExportAspectFit,
  background = "#000000"
): void {
  const W = ctx.canvas.width;
  const H = ctx.canvas.height;
  const sw = source.width;
  const sh = source.height;
  if (!sw || !sh || !W || !H) return;
  if (fit === "native") {
    ctx.drawImage(source, 0, 0, W, H);
    return;
  }
  const cover = Math.max(W / sw, H / sh);
  const contain = Math.min(W / sw, H / sh);
  if (fit === "cover") {
    const dw = sw * cover;
    const dh = sh * cover;
    ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
    return;
  }
  if (fit === "blur") {
    // 多铺 8% 遮住模糊后发虚的四条边
    const scale = cover * 1.08;
    const bw = sw * scale;
    const bh = sh * scale;
    ctx.save();
    ctx.filter = "blur(24px)";
    ctx.drawImage(source, (W - bw) / 2, (H - bh) / 2, bw, bh);
    ctx.restore();
  } else {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, W, H);
  }
  const dw = sw * contain;
  const dh = sh * contain;
  ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
}
