/**
 * floorplan2d.js — 展示页专用的只读 2D 户型图绘制
 *
 * 与 engine/editor.js 的关系：房间铺色、门窗/家具/设备都交给插件 plan2d 自绘，墙则与 3D
 * 同口径整块绘制（见 buildWallPolygons：拐角延伸 + 布尔 union 成一整块 + 门窗洞 subtract），
 * 但这里是**纯展示**：
 *   - 没有 tool / selection / ghost / 拖拽预览 / 测量线 / 网格 / 刻度尺 / 顶点手柄
 *   - 不绑任何 DOM 事件，不进撤销栈，不写 project
 *   - 每次 drawFloorPlan() 从头算视图并整张重画一次（无 RAF 循环）—— 这正是手机端
 *     绕开 3D 持续占主线程的关键。
 *
 * 双主题：颜色由 palette 参数注入（亮/暗各一套），不硬编码。展示页按 data-theme 选。
 * 房间状态高亮：roomOnCount（roomId → 开着的对象数）>0 的房间叠加一层暖色光晕 +
 * 实线描边；0 的房间维持淡填充 + 虚线描边（与编辑页未选中态一致）。
 */

import { HA } from '../services/ha.js';
import { furnSpec, devTypeOf } from '../model/catalog.js';
import polygonClipping from 'polygon-clipping';

/* 展示态调色板：与展示页 CSS 变量（style.css 的 --ink/--paper 等）同色系。
 * 编辑器那套是固定亮色，这里两套都由调用方传入。 */
export const PLAN_PALETTES = {
  light: {
    /* 比卡片区白纸（--paper 近白）灰一档的中性灰白：2D 画布铺满整页，
       右侧卡片靠白纸层盖住，左栏这块灰底就把「户型图区」和「卡片区」区分开。 */
    bg: '#c9cfda',
    wallFill: '#fdfdfe', wallLine: '#2a3346',
    /* 房间地面统一色（忽略编辑页给每个房间配的 r.color），保证全场一个基调；
       灯亮时房间铺一层浅暖黄，灯设备本身用更深的橙（deviceOnLight）—— 深度差让
       开着的灯在亮房间上依旧跳得出来。 */
    roomFill: '#e9edf3', roomOnFill: '#f8dda6',
    /* 灯类设备开态填充：比房间点亮色明显更深、更浓的橙（2D 展示页覆盖全局浅奶黄）。 */
    deviceOnLight: '#e0811f',
    roomBorder: 'rgba(96,116,146,.55)',
    roomLabel: 'rgba(70,85,110,.9)', roomLabelBg: 'rgba(255,255,255,.8)',
    furnitureFill: '#d8dee8', furnitureInk: 'rgba(90,100,120,.55)', furnitureText: 'rgba(60,70,90,.75)',
    doorInk: '#2a3346', windowInk: '#7fb3e8',
    grid: 'rgba(150,160,180,.16)',
    roomOnBorder: '#e8992b',
  },
  dark: {
    bg: '#171c26',
    wallFill: '#232b3a', wallLine: '#c9d3e4',
    roomFill: '#2a3242', roomOnFill: '#a07d45',
    /* 暗色下「比房间深」会淹没在深底里，改用更饱和的暖橙保持灯的辨识度。 */
    deviceOnLight: '#e8952f',
    roomBorder: 'rgba(150,170,200,.45)',
    roomLabel: '#dbe4f2', roomLabelBg: 'rgba(20,26,38,.78)',
    furnitureFill: '#3b4658', furnitureInk: 'rgba(170,185,210,.5)', furnitureText: '#c7d2e4',
    doorInk: '#d3ddec', windowInk: '#7fb3e8',
    grid: 'rgba(150,170,200,.12)',
    roomOnBorder: '#f0a500',
  },
};

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/* ── 墙体布尔几何：与 3D view3d.buildWalls() 同口径 ──────────────────────────
 * 3D 那边用 three-bvh-csg 把每堵墙的全高 Box 逐个 ADDITION union 成一个连续实体，
 * 再把门窗盒 SUBTRACTION 抠掉。2D 俯视没有高度维，这里用 polygon-clipping 做同样的
 * 二维布尔：矩形墙段 union 成一整块 MultiPolygon，再 subtract 掉门窗洞 —— 得到的是
 * 一整块连通的墙（不再是逐条画矩形+两个圆端帽），拐角由端头半厚延伸填平，不留缝。 */

/**
 * 拐角延伸（移植 3D computeWallExt）：两面墙在同一点相交且不共线时，各自端头向外侧
 * 延伸半个墙厚，填平外角缺口。返回 Map<wall, [ext0, ext1]>（1 = 该端延伸）。
 */
export function computeWallExt(walls) {
  const ext = new Map();
  walls.forEach((w) => ext.set(w, [0, 0]));
  const key = (x, y) => Math.round(x * 50) + ',' + Math.round(y * 50);   // ~2cm 精度合并端点
  const at = new Map();
  walls.forEach((w) => {
    [[w.x1, w.y1, 0], [w.x2, w.y2, 1]].forEach(([x, y, e]) => {
      const k = key(x, y);
      if (!at.has(k)) at.set(k, []);
      at.get(k).push({ w, e });
    });
  });
  at.forEach((list) => {
    if (list.length < 2) return;
    for (const a of list) {
      for (const b of list) {
        if (a === b) continue;
        const la = Math.hypot(a.w.x2 - a.w.x1, a.w.y2 - a.w.y1);
        const lb = Math.hypot(b.w.x2 - b.w.x1, b.w.y2 - b.w.y1);
        if (la < 1e-6 || lb < 1e-6) continue;
        const ax = (a.e === 0 ? a.w.x1 - a.w.x2 : a.w.x2 - a.w.x1) / la;
        const ay = (a.e === 0 ? a.w.y1 - a.w.y2 : a.w.y2 - a.w.y1) / la;
        const bx = (b.e === 0 ? b.w.x1 - b.w.x2 : b.w.x2 - b.w.x1) / lb;
        const by = (b.e === 0 ? b.w.y1 - b.w.y2 : b.w.y2 - b.w.y1) / lb;
        if (Math.abs(ax * by - ay * bx) > 0.05) { ext.get(a.w)[a.e] = 1; ext.get(b.w)[b.e] = 1; }
      }
    }
  });
  return ext;
}

/* 单堵墙 → 矩形 Polygon（GeoJSON: [ring]，ring 首尾闭合）。端头按 ext 各伸半个墙厚。 */
function wallRect(w, ext) {
  const dx = w.x2 - w.x1, dy = w.y2 - w.y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.02) return null;
  const t = w.t || 0.24, ht = t / 2;
  const ux = dx / len, uy = dy / len;
  const nx = -uy * ht, ny = ux * ht;              // 法向半厚
  const e0 = ext ? ext[0] * ht : 0, e1 = ext ? ext[1] * ht : 0;
  const ax = w.x1 - ux * e0, ay = w.y1 - uy * e0;   // 起点外延后端点
  const bx = w.x2 + ux * e1, by = w.y2 + uy * e1;   // 终点外延后端点
  const ring = [
    [ax + nx, ay + ny], [bx + nx, by + ny],
    [bx - nx, by - ny], [ax - nx, ay - ny],
  ];
  return [ring.concat([ring[0]])];
}

/* 单扇门/窗 → 贯穿墙厚的矩形 Polygon（2D 俯视没有窗台高度概念，门窗都当全宽洞抠）。
 * 洞沿门窗自身朝向（rot 存度）拉伸，长度用 w；厚度取所在墙 t 再多一点保证切穿，
 * 避免布尔共面失败。找不到挂墙就用一个兜底厚度。 */
function openingHole(d, walls) {
  if (!d) return null;
  const wRect = (d.wallId && walls.find((w) => w.id === d.wallId)) || null;
  const t = wRect ? (wRect.t || 0.24) : 0.24;
  const L = Math.max(0.05, d.w || 0.8);
  const ang = (d.rot || 0) * Math.PI / 180;
  const ux = Math.cos(ang) * L / 2, uy = Math.sin(ang) * L / 2;
  const ht = t / 2 + 0.02;                          // 略穿透，消除共面
  const nx = -Math.sin(ang) * ht, ny = Math.cos(ang) * ht;
  const ring = [
    [d.x - ux + nx, d.y - uy + ny], [d.x + ux + nx, d.y + uy + ny],
    [d.x + ux - nx, d.y + uy - ny], [d.x - ux - nx, d.y - uy - ny],
  ];
  return [ring.concat([ring[0]])];
}

/**
 * 整层墙体几何：矩形墙段 union 成一整块，再 subtract 门窗洞。
 * @returns {Array} MultiPolygon（polygon-clipping 输出）；布尔失败则回退为逐墙矩形的并集表达。
 */
export function buildWallPolygons(floor) {
  const walls = (floor && floor.walls) || [];
  if (!walls.length) return [];
  const ext = computeWallExt(walls);
  const rects = walls.map((w) => wallRect(w, ext.get(w))).filter(Boolean);
  if (!rects.length) return [];
  try {
    let solid = rects.length === 1 ? rects[0] : polygonClipping.union(...rects);
    const holes = []
      .concat((floor.doors || []).map((d) => openingHole(d, walls)))
      .concat((floor.windows || []).map((d) => openingHole(d, walls)))
      .filter(Boolean);
    if (holes.length) solid = polygonClipping.difference(solid, ...holes);
    return solid || [];
  } catch (err) {
    /* 布尔退化（自交墙/坏数据）时回退：仍用矩形表达，绝不退回圆端帽逐条画法。 */
    console.warn('[floorplan2d] 墙体布尔失败，回退逐墙矩形', err);
    return rects;
  }
}

/* 楼层包围盒：墙端点 + 房间顶点 + 家具/设备 ±1m（与编辑器 _floorBounds 同口径，
 * 不纳入房间外溢的一点会被裁掉）。 */
function floorBounds(floor, fitPad = 1) {
  const pts = [];
  (floor.walls || []).forEach((w) => pts.push([w.x1, w.y1], [w.x2, w.y2]));
  (floor.furniture || []).forEach((f) => pts.push([f.x - fitPad, f.y - fitPad], [f.x + fitPad, f.y + fitPad]));
  (floor.devices || []).forEach((d) => pts.push([d.x - fitPad, d.y - fitPad], [d.x + fitPad, d.y + fitPad]));
  (floor.rooms || []).forEach((r) => (r.pts || []).forEach((p) => pts.push(p)));
  if (!pts.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  pts.forEach(([x, y]) => {
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  });
  return { minX, minY, maxX, maxY };
}

/* 单个房间的包围盒（取其 pts 顶点）。房间聚焦时用它当锚点与缩放基准：
 * 锚点=房间包围盒中心，缩放让房间填满可视区。找不到/顶点非法时返回 null。 */
function roomBoundsOf(floor, id) {
  if (!id) return null;
  const r = (floor.rooms || []).find((x) => x && x.id === id);
  const pts = r && r.pts;
  if (!pts || pts.length < 3) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  pts.forEach((p) => {
    const x = p[0], y = p[1];
    if (!isFinite(x) || !isFinite(y)) return;
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  });
  if (!isFinite(minX) || maxX - minX < 0.01 || maxY - minY < 0.01) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * 世界坐标 → 画布 CSS 像素的视图变换。绘制与命中检测共用同一套公式，
 * 保证「点哪里就中哪里」——不能各算各的，否则旋转/偏移后点击会错位。
 * @param opt.viewW    横向缩放可用的可视宽度（宽屏=左列宽，右侧竖栏不算），默认画布宽 w
 * @param opt.viewH    纵向缩放可用的可视高度（窄屏=顶部带高），默认画布高 h
 * @param opt.pad      户型四周留白（米），默认 1.5
 * @param opt.fitPad   家具/设备包围盒外扩（米），默认 1
 * @param opt.focusId    聚焦房间 id：有值时锚点与缩放改为该房间（类似 3D 点房间飞过去）；
 *                       传 null / 找不到房间则回退整层。仍绘制整层，房间外部分被裁到视野外。
 * @param opt.focusPad   聚焦房间的四周留白（米），默认 0.25（比整层小，让房间放大填满）
 * @param opt.viewOverride 动画用：覆盖 {cx,cy,ppm}（世界锚点与缩放）。draw 与命中检测
 *                       必须传同一份，才能边移动边准确点击。
 * @returns { w, h, ppm, cx, cy, S(wx,wy)->[x,y], spin(deg)->rad } | null
 */
export function makeView(canvas, floor, opt = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.width / dpr, h = canvas.height / dpr;
  /* 焦点：指定房间则用房间 pts 包围盒当锚点+缩放基准（类似 3D 的 fitRoom）；
   * 否则整层。pad / fitPad 保持展示页原口径，窄屏可传小值撑满；聚焦房间用更小的 focusPad。 */
  const focusBounds = opt.focusId ? roomBoundsOf(floor, opt.focusId) : null;
  const bounds = focusBounds || floorBounds(floor, opt.fitPad != null ? opt.fitPad : 1);
  if (!bounds) return null;
  const pad = focusBounds
    ? (opt.focusPad != null ? opt.focusPad : 0.25)
    : (opt.pad != null ? opt.pad : 1.5);
  /* viewH：实际可视的舞台高度，默认整块画布。窄屏时画布铺满全屏（h≈100dvh），
   * 但可视区只有顶部那条带（scenes 以上），必须传带高来约束纵向缩放，
   * 否则户型按全屏高度取比例、被宽度撑得比带还高，顶部会顶到 header。
   * viewW 同理：宽屏画布铺满整页，但可视区只有左侧那一列（右侧 340px 竖栏占掉），
   * 不传列宽就会按整屏宽取比例 —— 临界宽度下户型直接溢出左列、压在竖栏底下。 */
  const viewW = opt.viewW > 0 ? Math.min(opt.viewW, w) : w;
  const viewH = opt.viewH > 0 ? Math.min(opt.viewH, h) : h;
  let ppm = Math.min(
    Math.max(40, viewW - 12) / (bounds.maxX - bounds.minX + pad * 2),
    Math.max(40, viewH - 12) / (bounds.maxY - bounds.minY + pad * 2),
  );
  /* 旋转锚点 = 视图中心：全屋时是户型包围盒中心，聚焦房间时是房间包围盒中心。
   * S() 先把世界坐标平移到该中心，旋转后再平移回画布中心；所有元素（墙/房间/家具/
   * 设备/门窗）都走这一个入口，自然一起绕中心转、一起跟随聚焦缩放。 */
  let cx = (bounds.minX + bounds.maxX) / 2, cy = (bounds.minY + bounds.maxY) / 2;
  /* 聚焦补间动画：逐帧覆盖世界锚点(cx/cy)与缩放(ppm)。这些是从当前视图插值出来的，
     不是新的取景结果；S 闭包直接用覆盖后的值，绘制和命中检测自然同步。 */
  const ov = opt.viewOverride;
  if (ov) {
    if (isFinite(ov.cx)) cx = ov.cx;
    if (isFinite(ov.cy)) cy = ov.cy;
    if (isFinite(ov.ppm) && ov.ppm > 0) ppm = ov.ppm;
  }
  const rot = opt.rotation || 0;
  const cos = Math.cos(rot), sin = Math.sin(rot);
  /* 绘制中心 = 画布中心 + offsetX / offsetY，旋转也绕这个中心。
   *   offsetX：宽屏右栏占 340px，往左挪半栏落在左栏正中；
   *   offsetY：窄屏画布铺满整页、可视带只在顶部（scenes 以上），把户型往上挪进
   *            这条带内、略偏下给顶部留白；与 3D 的 setViewOffset 同口径。 */
  const centerX = w / 2 + (opt.offsetX || 0), centerY = h / 2 + (opt.offsetY || 0);
  const S = (wx, wy) => {
    const dx = (wx - cx) * ppm, dy = (wy - cy) * ppm;
    return [centerX + dx * cos - dy * sin, centerY + dx * sin + dy * cos];
  };
  /* 门窗/家具/设备的自身朝向也要跟着整体旋转（角度制 → 弧度），否则转整张图时
   * 家具朝向会与墙体错位。 */
  const spin = (deg) => (deg || 0) * Math.PI / 180 + rot;
  return { w, h, ppm, cx, cy, S, spin, rot };
}

/**
 * 命中检测：给定画布上的 CSS 像素坐标，返回点到的设备实例（或 null）。
 * 与绘制共用 makeView，故任意旋转 / 偏移下命中都精准。
 * 半径按设备绘制尺寸（0.28*ppm 见下方兜底画法）放大一点，触屏更容易点中。
 * @param {HTMLCanvasElement} canvas
 * @param {object} floor
 * @param {object} opt        与 drawFloorPlan 同（rotation / offsetX / offsetY）
 * @param {number} px, py     相对画布左上角的 CSS 像素坐标
 */
export function hitTestDevice(canvas, floor, opt, px, py) {
  if (!canvas || !floor) return null;
  const V = makeView(canvas, floor, opt);
  if (!V) return null;
  const rad = Math.max(16, 0.28 * V.ppm * 0.9);   // 略大于半个设备宽度，触屏友好
  let best = null, bestD = rad * rad;
  (floor.devices || []).forEach((d) => {
    if (!d) return;
    const [x, y] = V.S(d.x, d.y);
    const dist = (x - px) * (x - px) + (y - py) * (y - py);
    if (dist <= bestD) { best = d; bestD = dist; }
  });
  return best;
}

/**
 * 画一张 2D 户型图（整张重画，调用方按需要触发）
 * @param {HTMLCanvasElement} canvas  目标画布（调用方已设好 width/height 像素）
 * @param {object} floor              当前楼层（project.floors[i]）
 * @param {object} opt
 *   opt.palette       PLAN_PALETTES.light | .dark
 *   opt.roomOnCount   { [roomId]: number }  房间内开着的对象数，>0 高亮
 *   opt.grid          boolean  是否画淡网格（展示页默认 false，画面更干净）
 */
export function drawFloorPlan(canvas, floor, opt = {}) {
  if (!canvas || !floor) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const P = opt.palette || PLAN_PALETTES.light;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.width / dpr, h = canvas.height / dpr;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = P.bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(dpr, dpr);

  const V = makeView(canvas, floor, opt);
  if (!V) return;
  const { ppm, S, spin, rot } = V;

  if (opt.grid !== false) {
    const step = 0.5 * ppm;
    if (step > 6) {
      ctx.strokeStyle = P.grid; ctx.lineWidth = 1;
      const [gx, gy] = S(0, 0);
      for (let x = gx % step; x < w; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
      for (let y = gy % step; y < h; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    }
  }

  /* 房间：铺色在上，高亮光晕紧跟其后；墙/家具/设备压在其上（与编辑器同层次） */
  (floor.rooms || []).forEach((r) => {
    const pts = (r && r.pts) || [];
    if (pts.length < 3) return;
    const scr = pts.map(([x, y]) => S(x, y));
    const onCount = (opt.roomOnCount && opt.roomOnCount[r.id]) || 0;
    const on = onCount > 0;
    ctx.save();
    ctx.beginPath();
    scr.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    /* 统一地面色，忽略 r.color（编辑页配色只服务编辑器，展示页不跟随）。
       开灯换暖色实心填充，比原来的「配置色+半透明光晕」更整齐、辨识度更高。 */
    ctx.fillStyle = on ? P.roomOnFill : P.roomFill;
    ctx.fill();
    ctx.strokeStyle = on ? P.roomOnBorder : P.roomBorder;
    ctx.lineWidth = on ? 1.8 : 1.2;
    ctx.setLineDash(on ? [] : [7, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
    /* 展示态不画房间名：房间色块 + 高亮已足够辨识，文字在手机上过密。 */
    ctx.restore();
  });

  /* 墙体：整层 union 成一整块后一次填充 + 描边，无逐条边线、无圆端帽。
   * 门窗洞已在 buildWallPolygons 里 subtract 掉，轮廓线会自然沿洞口收边。
   * ⚠ 同一个 polygon 的所有环必须放进**同一个 path 一次 fill('evenodd')**：
   * 回字形墙的外环+内环（房间）若分成两次 fill，内环会被外环实心盖住、房间不镂空。
   * evenodd 按穿越次数判内外，与环方向无关，正好把内环/洞环挖空。 */
  (buildWallPolygons(floor) || []).forEach((poly) => {
    const rings = (poly || []).filter((r) => r && r.length >= 3);
    if (!rings.length) return;
    ctx.beginPath();
    rings.forEach((ring) => {
      ring.forEach(([wx, wy], i) => {
        const [x, y] = S(wx, wy);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.closePath();
    });
    ctx.fillStyle = P.wallFill;
    ctx.fill('evenodd');
    ctx.strokeStyle = P.wallLine;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.stroke();
  });

  const engine = window.PluginEngine;
  const getState = (id) => HA.getState(id);

  /* 窗 / 门：插件 plan2d 自绘，兜底画洞口矩形 + 中缝线 */
  const opening = (d, isWindow) => {
    if (!d) return;
    const [x, y] = S(d.x, d.y);
    const L = (d.w || 0.8) * ppm;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(spin(d.rot));
    const kind = isWindow ? 'window' : 'door';
    const on = HA.deviceIsOn(Object.assign({}, d, { type: kind }));
    const plan = engine && engine.devicePlan ? engine.devicePlan(kind, d.style) : null;
    if (plan) {
      const pal = PluginEngine.devicePalette({ on, hasState: true });
      plan(ctx, {
        L, sel: false, on, ppm,
        ink: isWindow ? P.windowInk : P.doorInk,
        fill: pal.fill, accent: pal.accent, accent2: pal.accent2, lw: pal.lw,
        entityId: d.entityId, state: getState(d.entityId), obj: d, getState,
      });
    } else {
      const pal = PluginEngine.devicePalette({ on, hasState: true });
      ctx.fillStyle = pal.fill;
      ctx.strokeStyle = isWindow ? P.windowInk : P.doorInk;
      ctx.lineWidth = isWindow ? 2 : pal.lw;
      const hh = isWindow ? 6 : 5;
      ctx.fillRect(-L / 2, -3, L, hh); ctx.strokeRect(-L / 2, -3, L, hh);
      ctx.beginPath(); ctx.moveTo(-L / 2, 0); ctx.lineTo(L / 2, 0); ctx.stroke();
    }
    ctx.restore();
  };
  (floor.windows || []).forEach((d) => opening(d, true));
  (floor.doors || []).forEach((d) => opening(d, false));

  /* 家具：统一底色色块 + 名字（rot 弧度；与编辑器同口径）。
     忽略目录/实例返回的 spec.color，避免不同家具在暗色下颜色打架。 */
  (floor.furniture || []).forEach((f) => {
    if (!f) return;
    const [x, y] = S(f.x, f.y);
    const spec = furnSpec(f);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot + (f.rot || 0));   // 家具 rot 存弧度（与编辑器同口径）
    const k = (f.pct || 100) / 100;
    const fw = spec.w * k * ppm, fd = spec.d * k * ppm;
    ctx.fillStyle = P.furnitureFill;
    ctx.strokeStyle = P.furnitureInk; ctx.lineWidth = 1.2;
    roundRect(ctx, -fw / 2, -fd / 2, fw, fd, Math.min(6, fd / 3));
    ctx.fill(); ctx.stroke();
    if (fw > 34 && fd > 16) {
      ctx.fillStyle = P.furnitureText;
      ctx.font = Math.min(11, fd / 2.2) + 'px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(spec.name, 0, 0);
    }
    ctx.restore();
  });

  /* 设备：插件 plan2d 自绘，开=暖琥珀填充 / 关=白，关且无实体=红描边 */
  (floor.devices || []).forEach((d) => {
    if (!d) return;
    const [x, y] = S(d.x, d.y);
    const st = getState(d.entityId);
    const hasState = !!st || d.type === 'furniture';
    const on = HA.deviceIsOn(d);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(spin(d.rot));
    const plan = engine && engine.devicePlan ? engine.devicePlan(d.type, d.style) : null;
    const pal = PluginEngine.devicePalette({ on, hasState });
    /* 家具类设备（type:furniture）与静态家具共用统一底色；灯类开态用更深的橙，
       覆盖全局浅奶黄，比房间点亮色更深（编辑页/3D 不受影响）。 */
    const fill = d.type === 'furniture' ? P.furnitureFill
      : on && devTypeOf(d) === 'light' && P.deviceOnLight ? P.deviceOnLight : pal.fill;
    const p = {
      sel: false, on, hasState, ppm, type: d.type,
      style: String(d.style || '').split(':').pop(),
      entityId: d.entityId, state: st, obj: d, getState,
      ink: pal.ink, fill, accent: pal.accent, accent2: pal.accent2, lw: pal.lw,
    };
    if (plan) {
      plan(ctx, p);
    } else {
      const s = 0.28 * ppm, rad = Math.min(s / 4, 6);
      roundRect(ctx, -s / 2, -s / 2, s, s, rad);
      ctx.fillStyle = fill; ctx.fill();
      ctx.lineWidth = pal.lw; ctx.strokeStyle = pal.ink; ctx.stroke();
      ctx.beginPath(); ctx.arc(0, 0, s * 0.14, 0, Math.PI * 2);
      ctx.fillStyle = pal.accent; ctx.fill();
    }
    ctx.restore();
  });
}

export default drawFloorPlan;
