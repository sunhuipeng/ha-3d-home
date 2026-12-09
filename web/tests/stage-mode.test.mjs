import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODE_2D, MODE_3D, modeFromSearch, initialStageMode, canSwitchMode, nextMode,
} from '../src/model/stageMode.js';

test('modeFromSearch: 只认 show=2d / show=3d，大小写不敏感', () => {
  assert.equal(modeFromSearch('?show=2d'), MODE_2D);
  assert.equal(modeFromSearch('?show=3D'), MODE_3D);
  assert.equal(modeFromSearch('?show=2D&x=1'), MODE_2D);
  assert.equal(modeFromSearch('?weatherFx=rain'), '');
  assert.equal(modeFromSearch('?show=flat'), '');
  assert.equal(modeFromSearch(''), '');
});

test('initialStageMode: URL 覆盖优先，其次偏好，默认 3d', () => {
  assert.equal(initialStageMode('?show=2d', MODE_3D), MODE_2D);
  assert.equal(initialStageMode('?show=3d', MODE_2D), MODE_3D);
  assert.equal(initialStageMode('', MODE_2D), MODE_2D);
  assert.equal(initialStageMode('?x=1', MODE_3D), MODE_3D);
  assert.equal(initialStageMode('', undefined), MODE_3D);
});

test('canSwitchMode: 手机端（App 壳 + 窄屏）或 URL 调试才允许切换', () => {
  assert.equal(canSwitchMode(true, false, false), true);   // App 窄屏
  assert.equal(canSwitchMode(true, true, false), false);   // App 宽屏（TV 模式）
  assert.equal(canSwitchMode(false, false, false), false); // 手机浏览器：不开放长按
  assert.equal(canSwitchMode(false, true, true), true);    // PC + URL 调试
});

test('nextMode: 2d ↔ 3d', () => {
  assert.equal(nextMode(MODE_2D), MODE_3D);
  assert.equal(nextMode(MODE_3D), MODE_2D);
  assert.equal(nextMode('unknown'), MODE_2D);
});
