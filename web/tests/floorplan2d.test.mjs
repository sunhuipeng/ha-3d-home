/* floorplan2d 纯视图变换 / 命中检测单测。
 * 模块顶层依赖 window（HA/furnSpec），Node 里先 stub 再动态 import。 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = Object.assign(globalThis.window || {}, {
  devicePixelRatio: 1,
  PluginEngine: null,
  HA: { getState: () => null, deviceIsOn: () => false },
});
/* drawFloorPlan 里门窗/设备绘制直接引用裸全局 PluginEngine（浏览器里与 window.PluginEngine 同源），
 * Node 下补一个最小桩，避免 fill 计数测试炸在设备绘制上。 */
globalThis.PluginEngine = {
  devicePalette: () => ({ ink: '#000', fill: '#fff', accent: '#f00', accent2: '#f00', lw: 1 }),
};

const { makeView, hitTestDevice, computeWallExt, buildWallPolygons, drawFloorPlan, PLAN_PALETTES } = await import('../src/engine/floorplan2d.js');

/* 假画布：makeView 只读 width/height 与 devicePixelRatio，不碰 ctx */
function canvas(w = 800, h = 600) {
  return { width: w, height: h, getContext: () => null };
}

const floor = {
  walls: [
    { x1: 0, y1: 0, x2: 6, y2: 0, t: 0.24 },
    { x1: 6, y1: 0, x2: 6, y2: 4, t: 0.24 },
    { x1: 6, y1: 4, x2: 0, y2: 4, t: 0.24 },
    { x1: 0, y1: 4, x2: 0, y2: 0, t: 0.24 },
  ],
  rooms: [{ id: 'r1', pts: [[0, 0], [6, 0], [6, 4], [0, 4]], name: '客厅' }],
  devices: [
    { id: 'd1', x: 1, y: 1, type: 'light', entityId: 'light.a' },
    { id: 'd2', x: 5, y: 3, type: 'switch', entityId: 'switch.b' },
  ],
};

test('makeView: 无墙无设备返回 null', () => {
  assert.equal(makeView(canvas(), { walls: [], rooms: [], devices: [] }), null);
});

test('makeView: S 把设备世界坐标映射到画布，命中检测命中正确设备', () => {
  const cv = canvas();
  const V = makeView(cv, floor, { rotation: 0, offsetX: 0 });
  const [ax, ay] = V.S(1, 1);
  const [bx, by] = V.S(5, 3);
  assert.equal(hitTestDevice(cv, floor, { rotation: 0, offsetX: 0 }, ax, ay).id, 'd1');
  assert.equal(hitTestDevice(cv, floor, { rotation: 0, offsetX: 0 }, bx, by).id, 'd2');
  assert.equal(hitTestDevice(cv, floor, { rotation: 0, offsetX: 0 }, ax + 100, ay + 100), null);
});

test('hitTestDevice: 旋转后仍按同一变换命中（点绘制位置能中点）', () => {
  const cv = canvas();
  const opt = { rotation: 0.7, offsetX: -100 };
  const V = makeView(cv, floor, opt);
  const [x, y] = V.S(5, 3);   // 旋转+偏移后 d2 的屏幕位置
  assert.equal(hitTestDevice(cv, floor, opt, x, y).id, 'd2');
});

test('makeView: 窄屏 offsetY 把绘制中心上移，命中检测同步跟随', () => {
  const cv = canvas();
  const noOff = makeView(cv, floor, {});
  const up = makeView(cv, floor, { offsetY: -150 });
  const [, y0] = noOff.S(3, 2);
  const [, y1] = up.S(3, 2);
  assert.equal(Math.round(y1 - y0), -150, '中心整体上移 150px');
  const [hx, hy] = up.S(5, 3);
  assert.equal(hitTestDevice(cv, floor, { offsetY: -150 }, hx, hy).id, 'd2', '上移后点绘制位置仍命中');
  assert.equal(hitTestDevice(cv, floor, {}, hx, hy), null, '不带 offsetY 时同一点不再命中');
});

test('makeView: viewH 限制纵向缩放，窄屏户型压进可视带、不顶到 header', () => {
  const cv = canvas(480, 1000);   // 画布铺满整屏（h≈100dvh）
  const bandH = 300;              // 可视区只有顶部一条带
  const full = makeView(cv, floor, {});
  const band = makeView(cv, floor, { viewH: bandH });
  assert.ok(band.ppm < full.ppm, 'viewH 生效时按可视带取比例，缩放更小');
  const [, yTop] = band.S(0, 0);
  const [, yBot] = band.S(0, 4);
  assert.ok(Math.abs(yBot - yTop) <= bandH, '户型绘制高度不超过可视带');
  assert.equal(makeView(cv, floor, { viewH: 9999 }).ppm, full.ppm, 'viewH 被画布高夹住');
});

test('makeView: viewW 限制横向缩放，宽屏户型收进左列、不压到右侧竖栏', () => {
  const cv = canvas(900, 700);    // 宽屏临界宽度：画布铺满整页
  const colW = 546;               // 左列可视宽 = 900 - 340(竖栏) - 14(间隙)
  const full = makeView(cv, floor, {});
  const col = makeView(cv, floor, { viewW: colW, offsetX: Math.round(colW / 2 - 900 / 2) });
  assert.ok(col.ppm < full.ppm, 'viewW 生效时按左列宽取比例，缩放更小');
  // 户型左右两端都应落在左列内（画布 x ∈ [0, colW]）
  const [xL] = col.S(0, 2);
  const [xR] = col.S(6, 2);
  assert.ok(xL >= 0 && xR <= colW, `户型横向 ${xL.toFixed(0)}~${xR.toFixed(0)} 应落在左列 0~${colW} 内`);
  assert.equal(makeView(cv, floor, { viewW: 9999 }).ppm, full.ppm, 'viewW 被画布宽夹住');
});

test('makeView: 窄屏收紧 pad/fitPad 后户型放大，命中检测同步', () => {
  const cv = canvas(480, 1000);
  const roomy = makeView(cv, floor, { pad: 1.5, fitPad: 1 });
  const tight = makeView(cv, floor, { pad: 0.45, fitPad: 0.3, viewH: 340 });
  assert.ok(tight.ppm > roomy.ppm * 1.1, '收紧边距后缩放明显变大');
  // 命中检测必须带上同一组边距参数，否则放大后点不中
  const [x, y] = tight.S(5, 3);
  assert.equal(hitTestDevice(cv, floor, { pad: 0.45, fitPad: 0.3, viewH: 340 }, x, y).id, 'd2');
});

test('makeView: focusId 聚焦房间时锚点=房间中心、房间被放大，命中同步', () => {
  const cv = canvas(480, 1000);
  const all = makeView(cv, floor, { pad: 0.45, viewH: 340 });
  const focus = makeView(cv, floor, { pad: 0.45, viewH: 340, focusId: 'r1' });
  // 房间(0,0)-(6,4)中心(3,2) → 映到绘制中心；全屋包围盒中心也恰好(3,2)，故中心一致
  const [fx, fy] = focus.S(3, 2);
  assert.ok(Math.abs(fx - 240) < 1 && Math.abs(fy - 500) < 1, '房间中心落在画布中心(锚点)');
  assert.ok(focus.ppm > all.ppm, '聚焦房间后放大（ppm 变大）');
  // 命中检测带上 focusId，点设备位置仍精准
  const [dx, dy] = focus.S(5, 3);
  assert.equal(hitTestDevice(cv, floor, { pad: 0.45, viewH: 340, focusId: 'r1' }, dx, dy).id, 'd2');
});

test('makeView: focusId 找不到房间/为 null 时回退整层', () => {
  const cv = canvas();
  const all = makeView(cv, floor, {});
  assert.equal(makeView(cv, floor, { focusId: 'missing' }).ppm, all.ppm);
  assert.equal(makeView(cv, floor, { focusId: null }).ppm, all.ppm);
});

test('makeView: viewOverride 覆盖锚点与缩放，绘制/命中同步', () => {
  const cv = canvas(480, 1000);
  const ov = { cx: 1, cy: 1, ppm: 70 };
  const V = makeView(cv, floor, { viewOverride: ov });
  assert.equal(V.cx, 1); assert.equal(V.cy, 1); assert.equal(V.ppm, 70);
  const [x, y] = V.S(1, 1);   // 世界锚点 → 画布中心
  assert.ok(Math.abs(x - 240) < 1e-6 && Math.abs(y - 500) < 1e-6);
  // d1 恰在锚点；命中检测带同一 override 才能点中
  assert.equal(hitTestDevice(cv, floor, { viewOverride: ov }, x, y).id, 'd1');
  // 非法覆盖值全部忽略，回退正常取景
  const bad = makeView(cv, floor, { viewOverride: { cx: NaN, cy: Infinity, ppm: -1 } });
  assert.equal(bad.ppm, makeView(cv, floor, {}).ppm);
});

test('hitTestDevice: 两个设备重叠时取更近的那个', () => {
  const cv = canvas();
  const f = {
    walls: floor.walls,
    rooms: [],
    devices: [
      { id: 'near', x: 3, y: 2, type: 'light', entityId: 'light.n' },
      { id: 'far', x: 3.02, y: 2, type: 'light', entityId: 'light.f' },
    ],
  };
  const V = makeView(cv, f, {});
  const [x, y] = V.S(3.005, 2);
  assert.equal(hitTestDevice(cv, f, {}, x, y).id, 'near');
});

/* ── 整块墙几何（3D 同口径 union） ── */
test('computeWallExt: 共点垂直墙两端各延伸半个墙厚，共线墙不延伸', () => {
  const a = { x1: 0, y1: 0, x2: 6, y2: 0, t: 0.24 };
  const b = { x1: 6, y1: 0, x2: 6, y2: 4, t: 0.24 };   // 与 a 在 (6,0) 垂直相交
  const ext = computeWallExt([a, b]);
  assert.equal(ext.get(a)[1], 1);   // a 终点 (6,0) 与 b 垂直 → 延伸
  assert.equal(ext.get(b)[0], 1);   // b 起点 (6,0) 与 a 垂直 → 延伸
  assert.equal(ext.get(a)[0], 0);   // a 起点无共点 → 不延伸

  const c = { x1: 6, y1: 0, x2: 9, y2: 0, t: 0.24 };   // 与 a 在 (6,0) 共线
  const ext2 = computeWallExt([a, c]);
  assert.equal(ext2.get(a)[1], 0);  // 共线不算拐角 → 不延伸
  assert.equal(ext2.get(c)[0], 0);
});

test('buildWallPolygons: 四壁围成房间 union 成一个连通块（回字：外环+内环）', () => {
  const mp = buildWallPolygons(floor);   // floor 的四堵墙首尾相接成矩形
  assert.equal(mp.length, 1, '四段墙应合并为 1 个 polygon');
  assert.ok(mp[0].length >= 2, '整墙是回字形：外轮廓 + 内轮廓，不是 4 条独立矩形');
});

test('buildWallPolygons: 门窗洞被 subtract，墙从回字闭环切开成单环', () => {
  const withOpen = {
    walls: floor.walls,
    doors: [{ id: 'door1', wallId: 'w4', x: 0, y: 2, w: 0.9, rot: 90 }],
    windows: [],
  };
  const mp = buildWallPolygons(withOpen);
  assert.equal(mp.length, 1);
  assert.ok(mp[0].length < buildWallPolygons(floor)[0].length, '门洞切开内环，环数减少');
  assert.ok(mp[0][0].length > 5, '外轮廓沿门洞收边，顶点数增多');
});

test('buildWallPolygons: 空墙返回空、单堵墙仍成一块', () => {
  assert.deepEqual(buildWallPolygons({ walls: [] }), []);
  const one = buildWallPolygons({ walls: [{ x1: 0, y1: 0, x2: 3, y2: 0, t: 0.24 }] });
  assert.equal(one.length, 1);
});

test('drawFloorPlan: 整墙只 fill 一次（不是逐墙矩形+圆端帽）', () => {
  /* 假 ctx 记录 fill 时的 fillStyle；墙色填充应恰好 1 次 = 整块一次画完。 */
  const fills = [];
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'fill' || k === 'fillRect') return () => fills.push(t.fillStyle);
      if (k === 'measureText') return () => ({ width: 0 });
      return () => {};
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  const cv = { width: 800, height: 600, getContext: () => ctx };
  drawFloorPlan(cv, floor, { palette: PLAN_PALETTES.light, grid: false });
  const wallFills = fills.filter((c) => c === PLAN_PALETTES.light.wallFill);
  assert.equal(wallFills.length, 1, '四壁 union 后整块墙只 fill 一次，无逐条边线');
});

/* ── 灯开态配色（2D 展示页覆盖全局浅奶黄） ── */
function recordFills(draw) {
  const fills = [];
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === 'fill' || k === 'fillRect') return () => fills.push(t.fillStyle);
      if (k === 'measureText') return () => ({ width: 0 });
      return () => {};
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  draw({ width: 800, height: 600, getContext: () => ctx });
  return fills;
}

test('灯开态用更深的橙覆盖全局浅奶黄，比房间点亮色更深', () => {
  const orig = window.HA.deviceIsOn;
  window.HA.deviceIsOn = () => true;   // 灯开
  try {
    const f = { walls: floor.walls, devices: [{ x: 1, y: 1, type: 'light', entityId: 'light.a' }] };
    const fills = recordFills((cv) => drawFloorPlan(cv, f, { palette: PLAN_PALETTES.light, grid: false }));
    assert.ok(fills.includes(PLAN_PALETTES.light.deviceOnLight), '开态灯填充用展示页深橙');
    assert.ok(!fills.includes('#fdeecb'), '不再用全局浅奶黄');
    // 深度（亮度）断言：灯比房间点亮色更深
    const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114; };
    assert.ok(lum(PLAN_PALETTES.light.deviceOnLight) < lum(PLAN_PALETTES.light.roomOnFill), '灯深于房间点亮色');
  } finally {
    window.HA.deviceIsOn = orig;
  }
});

test('家具底色按主题统一，忽略目录/实例颜色', () => {
  const f = {
    walls: floor.walls,
    furniture: [
      { mid: 'missing-sofa', x: 1, y: 1, color: '#ff0000' },
      { mid: 'missing-bed', x: 4, y: 2, color: '#00ff00' },
    ],
    devices: [{ x: 2, y: 2, type: 'furniture', style: 'server-color-style' }],
  };
  for (const theme of ['light', 'dark']) {
    const fills = recordFills((cv) => drawFloorPlan(cv, f, { palette: PLAN_PALETTES[theme], grid: false }));
    assert.equal(fills.filter((c) => c === PLAN_PALETTES[theme].furnitureFill).length, 3);
    assert.ok(!fills.includes('#ff0000') && !fills.includes('#00ff00'));
  }
});

test('灯关态 / 非灯设备开态不套用深橙', () => {
  const orig = window.HA.deviceIsOn;
  window.HA.deviceIsOn = () => true;
  try {
    const f = { walls: floor.walls, devices: [{ x: 1, y: 1, type: 'switch', entityId: 'switch.a' }] };
    const fills = recordFills((cv) => drawFloorPlan(cv, f, { palette: PLAN_PALETTES.light, grid: false }));
    assert.ok(!fills.includes(PLAN_PALETTES.light.deviceOnLight), '开关开态不套灯色');
  } finally {
    window.HA.deviceIsOn = orig;
  }
});
