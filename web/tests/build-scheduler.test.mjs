import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBuildGate, isInputActive, BUILD_QUIET_MS, BUILD_MAX_PAUSE_MS, INPUT_ACTIVE_MS,
  PHASE_SLICE_MS,
} from '../src/model/buildScheduler.js';

test('无输入：闸门恒放行', () => {
  const g = createBuildGate();
  assert.equal(g.shouldPause(0), false);
  assert.equal(g.shouldPause(10000), false);
  assert.equal(g.lastInputAt, -Infinity);
});

test('输入后 quietMs 内暂停，沉寂后放行', () => {
  const g = createBuildGate();
  g.noteInput(1000);
  assert.equal(g.shouldPause(1000), true);
  assert.equal(g.shouldPause(1000 + BUILD_QUIET_MS - 1), true);
  assert.equal(g.shouldPause(1000 + BUILD_QUIET_MS), false);
});

test('连续操作超过上限：强制放行，直到真正停手才解除', () => {
  const g = createBuildGate();
  g.noteInput(0);
  /* 每 quietMs-1 补一次输入，模拟一直点 / 一直拖。
     循环条件用「尚未强制放行」而非固定次数 —— 步长随 quietMs 变，写死步数会在
     调参后误判（曾因 quietMs 150→180 撞过一次）。 */
  let t = 0;
  let forcedAt = null;
  for (let i = 0; i < 1000; i++) {
    t += BUILD_QUIET_MS - 1;
    g.noteInput(t);
    if (g.shouldPause(t) === false) { forcedAt = t; break; }
  }
  /* 越过上限：即使还在连续输入也强制推进，避免永远看不到 3D */
  assert.ok(forcedAt !== null, '连续输入终会触发强制放行');
  assert.ok(forcedAt >= BUILD_MAX_PAUSE_MS, '强制放行不早于上限');
  t += BUILD_QUIET_MS - 1;
  g.noteInput(t);
  assert.equal(g.shouldPause(t), false);
  /* 真正停手超过 quietMs 后解除强制，下一轮输入重新享有暂停窗口 */
  assert.equal(g.shouldPause(t + BUILD_QUIET_MS), false);
  g.noteInput(t + BUILD_QUIET_MS + 10);
  assert.equal(g.shouldPause(t + BUILD_QUIET_MS + 10), true);
});

test('reset 清空输入与强制状态', () => {
  const g = createBuildGate();
  g.noteInput(0);
  assert.equal(g.shouldPause(1), true);
  g.reset();
  assert.equal(g.shouldPause(1), false);
  assert.equal(g.lastInputAt, -Infinity);
});

test('isInputActive：活跃期比构建静默窗口略长，覆盖惯性滚动', () => {
  assert.equal(isInputActive(-Infinity, 1000), false);
  assert.equal(isInputActive(1000, 1000 + INPUT_ACTIVE_MS - 1), true);
  assert.equal(isInputActive(1000, 1000 + INPUT_ACTIVE_MS), false);
  assert.ok(INPUT_ACTIVE_MS > BUILD_QUIET_MS);
});

test('阈值关系：切片预算远小于静默窗口，闸门才有意义', () => {
  /* 切片若接近或超过 quietMs，用户在两片之间点一下就可能来不及被闸门看到，
     重建已推进到下一片 —— 让帧密度必须显著高于输入响应窗口。 */
  assert.ok(PHASE_SLICE_MS * 10 <= BUILD_QUIET_MS);
  assert.ok(PHASE_SLICE_MS > 0 && BUILD_MAX_PAUSE_MS > BUILD_QUIET_MS);
});
