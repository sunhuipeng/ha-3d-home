/**
 * stageMode.js — 展示页 2D/3D 模式的纯判定（零 DOM / 零 Vue，可 Node 单测）
 *
 * 规则：
 *   1. URL ?show=2d / ?show=3d 是调试覆盖，优先级最高（任何设备都生效，方便 PC 调试）；
 *   2. 没有覆盖时，读持久化偏好 stageMode；
 *   3. 「切换能力」本身只在手机端开放（App 壳内且窄屏）—— 普通浏览器虽然能用 URL
 *      强制看 2D，但长按图标不切换，避免 PC 上误触。
 */

export const MODE_3D = '3d';
export const MODE_2D = '2d';

/** URL 覆盖：?show=2d / ?show=3d（大小写不敏感），非法/缺失返回 '' */
export function modeFromSearch(search) {
  const v = new URLSearchParams(typeof search === 'string' ? search : '').get('show');
  const s = v ? String(v).toLowerCase() : '';
  return s === MODE_2D || s === MODE_3D ? s : '';
}

/** 初始模式：URL 覆盖 > 持久化偏好 > 默认 3D */
export function initialStageMode(search, saved) {
  return modeFromSearch(search) || (saved === MODE_2D ? MODE_2D : MODE_3D);
}

/** 是否允许在界面上切换（长按图标）：手机端 = App 壳内 且 窄屏；URL 调试另算 */
export function canSwitchMode(inApp, wide, hasUrlOverride) {
  return !!hasUrlOverride || (!!inApp && !wide);
}

/** 切换后的目标（2D ↔ 3D） */
export function nextMode(mode) {
  return mode === MODE_2D ? MODE_3D : MODE_2D;
}
