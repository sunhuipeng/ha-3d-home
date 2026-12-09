/* 窄屏 2D 户型图的可视区计算。
 * 画布始终铺满全屏，真正可显示的区域是「顶栏底边 → 当前舞台带下沿」。
 * 卡片上拖时舞台带会压缩，但画布尺寸不变，必须由手势主动通知 2D 重算。 */
export const STAGE_BAND_EVENT = 'ha3d:stage-band';

export function narrowPlanViewport({
  canvasH, headBottom, stageBottom, viewportH, bandRatio, gap = 4, topPad = 0,
}) {
  const H = Math.max(1, Number(canvasH) || 0);
  const bottom = Number(stageBottom);
  /* 布局未稳定时用 CSS 舞台占比兜底；正常拖动走实测的舞台下沿。 */
  const band = Number(bandRatio) > 0 ? Number(bandRatio) : 0.38;
  const stage = Number.isFinite(bottom) && bottom > 0
    ? Math.max(0, Math.min(H, bottom))
    : Math.max(0, Math.min(H, (Number(viewportH) || H) * band));
  const head = Math.max(0, Math.min(stage, Number(headBottom) || 0))
    + Math.max(0, Number(topPad) || 0);
  const visibleH = Math.max(1, stage - head);
  /* 正常大小沿用固定 4px 边距；压缩到很小的残余区域时按比例收边，避免负高度。 */
  const safe = Math.min(Math.max(0, gap), visibleH * 0.12);
  const viewH = Math.max(1, visibleH - safe * 2);
  const centerY = head + visibleH / 2;
  return { viewH, offsetY: Math.round(centerY - H / 2), visibleH };
}
