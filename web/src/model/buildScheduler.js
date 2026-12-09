/**
 * buildScheduler.js — 3D 重建的「输入感知」调度判据（零 DOM / THREE，可 Node 单测）
 *
 * 背景：展示页卡片先上屏、3D 后建。重建即便拆成相位让帧，用户的点击 / 触摸 / 拖动
 * 仍要等当前同步段跑完才出队 —— requestAnimationFrame 只保证浏览器有机会绘制一帧，
 * 不保证输入事件被处理。所以让帧点必须再问一句「用户此刻有没有在操作」：有就继续
 * 让帧、不推进重建；停手了再往下走。
 *
 * 本模块只放判据（纯函数 + 闭包状态机），监听 DOM 与 await rAF 都在 engine/view3d.js。
 */

/* 输入沉寂阈值：距上次输入不足这么久，判定「用户正在操作」，重建暂停。
   2026-12-09 调 150→180→250：慢设备上一次点击后过早推进，事件尾巴仍在排；
   多留一段时间让卡片操作真正落地，3D 晚一点点出现无感。 */
export const BUILD_QUIET_MS = 250;
/* 连续暂停上限：用户一直点 / 拖也不能永远看不到 3D，超时强制推进 */
export const BUILD_MAX_PAUSE_MS = 1800;
/* 渲染循环里可省的逐帧轻负载（标签 DOM / 插件动画）在输入活跃期跳过，render 保留。
   调 240→320，覆盖更长的操作尾巴（惯性滚动 + 长按抬起）。 */
export const INPUT_ACTIVE_MS = 320;
/* 单个相位内的时间切片预算：累计到这个毫秒数就 yield 一帧（同步 build 驱动无感）。
   2026-12-09 调 10→6→2：压到 2ms 后，慢设备一个设备 heavier build 也能单独成片、
   单片内几乎塞不下第二个 —— 让帧点密度接近「每个设备一次」，事件排队最浅；
   同步 build 路径只是多调几次 next()，行为不变。 */
export const PHASE_SLICE_MS = 2;

/**
 * 重建闸门：记录最近输入时刻，回答「现在该不该继续暂停重建」。
 * now 一律由调用方传 performance.now()（单测可传虚拟时间），本模块不读时钟。
 */
export function createBuildGate({ quietMs = BUILD_QUIET_MS, maxPauseMs = BUILD_MAX_PAUSE_MS } = {}) {
  let lastInputAt = -Infinity;
  let pauseStart = 0;
  let forced = false;

  return {
    noteInput(now) {
      lastInputAt = now;
      if (!pauseStart) pauseStart = now;
    },
    shouldPause(now) {
      /* 输入已沉寂：结束本轮暂停，同时解除强制放行（下轮输入重新计时） */
      if (now - lastInputAt >= quietMs) {
        pauseStart = 0;
        forced = false;
        return false;
      }
      if (!pauseStart) pauseStart = now;
      /* 一直按着 / 拖着不放：超时后持续放行，直到输入真正停手 */
      if (forced) return false;
      if (now - pauseStart >= maxPauseMs) {
        forced = true;
        return false;
      }
      return true;
    },
    reset() {
      lastInputAt = -Infinity;
      pauseStart = 0;
      forced = false;
    },
    get lastInputAt() { return lastInputAt; },
  };
}

/** 渲染循环用：判断当前是否处于输入活跃期（比 BUILD_QUIET_MS 略长，覆盖惯性滚动） */
export function isInputActive(lastInputAt, now, activeMs = INPUT_ACTIVE_MS) {
  return now - lastInputAt < activeMs;
}
