import test from 'node:test';
import assert from 'node:assert/strict';
import { narrowPlanViewport } from '../src/model/planViewport.js';

test('narrowPlanViewport: 正常舞台保持顶栏下到快捷按钮上的可视区', () => {
  const v = narrowPlanViewport({ canvasH: 900, headBottom: 60, stageBottom: 380, gap: 4 });
  assert.equal(v.visibleH, 320);
  assert.equal(v.viewH, 312);
  assert.equal(v.offsetY, 220 - 450);
});

test('narrowPlanViewport: 上拖压缩舞台时可视高度与缩放同步缩小', () => {
  const full = narrowPlanViewport({ canvasH: 900, headBottom: 60, stageBottom: 380 });
  const squeezed = narrowPlanViewport({ canvasH: 900, headBottom: 60, stageBottom: 220 });
  assert.equal(squeezed.visibleH, 160);
  assert.ok(squeezed.viewH < full.viewH);
  assert.ok(squeezed.offsetY < full.offsetY, '中心跟随舞台下沿向上移动');
});

test('narrowPlanViewport: 压到最小残余区域不产生负高度，安全边按比例收缩', () => {
  const v = narrowPlanViewport({ canvasH: 900, headBottom: 60, stageBottom: 70, gap: 4 });
  assert.equal(v.visibleH, 10);
  assert.equal(v.viewH, 7.6);
  assert.ok(v.viewH > 0 && v.viewH <= v.visibleH);
});

test('narrowPlanViewport: 舞台越过顶栏时可见高度兜底为 1px', () => {
  const v = narrowPlanViewport({ canvasH: 900, headBottom: 60, stageBottom: 40 });
  assert.equal(v.visibleH, 1);
  assert.equal(v.viewH, 1);
});

test('narrowPlanViewport: App 顶部安全留白使可视区缩小且中心下移', () => {
  const base = narrowPlanViewport({ canvasH: 900, headBottom: 0, stageBottom: 380 });
  const app = narrowPlanViewport({ canvasH: 900, headBottom: 0, stageBottom: 380, topPad: 30 });
  assert.equal(app.visibleH, base.visibleH - 30);
  assert.equal(app.offsetY, base.offsetY + 15);
});

test('narrowPlanViewport: 未布局时按舞台占比兜底', () => {
  const v = narrowPlanViewport({ canvasH: 900, viewportH: 900, bandRatio: 0.38, headBottom: 0 });
  assert.equal(v.visibleH, 342);
  assert.equal(v.viewH, 334);
});
