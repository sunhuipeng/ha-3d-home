<template>
  <!-- 2D 户型图（纯展示）：占据与 3D 相同的舞台容器，无编辑能力。
       画布尺寸由 ResizeObserver 同步；重画只在楼层/主题/HA 状态/尺寸/旋转变化时触发，
       没有 RAF 循环 —— 手机端卡顿的根因就是 3D 常驻渲染循环。
       手势：锚点恒在户型中心，单指/鼠标拖动只绕中心旋转，不平移、不缩放。 -->
  <canvas ref="cv" class="fp2d-canvas" :style="{ cursor: dragging ? 'grabbing' : 'grab' }"></canvas>
</template>

<script>
/* 只读绘制组件：不碰 project、不写 prefs、不进撤销栈。
 * 房间高亮数据由父级通过 roomOnCount（roomId → 开着的对象数）传入，
 * 与房间 tab 角标同源（roomTabsOf 的 badge 口径）。 */
import { drawFloorPlan, makeView, PLAN_PALETTES, hitTestDevice } from '../../../engine/floorplan2d.js';
import { narrowPlanViewport, STAGE_BAND_EVENT } from '../../../model/planViewport.js';
/* 宽屏左列宽与 3D 取景同源（stageMetricsOf 的 contentW 用同一组常量），
   别在组件里另写一套数字，否则临界宽度会和 3D 对不上。 */
import { RIGHT_PANEL_W, RIGHT_PANEL_GAP, CONTENT_MIN_W } from '../../../model/stageLayout.js';

/* 按下位移超过这个 CSS 像素才算「拖动旋转」，否则抬起时按「点击设备」处理。
   手指轻点常有几像素抖动，给 6px 容差，既不吃掉旋转也不误判点击。 */
const DRAG_THRESHOLD = 6;
/* 房间聚焦补间时长：约 360ms，easeInOutCubic。只在切换时跑 rAF，结束立即停止，
   不引入 2D 常驻渲染循环，保持手机端性能优势。 */
const FOCUS_ANIM_MS = 360;

export default {
  name: 'FloorPlan2d',
  emits: ['tap-device'],
  props: {
    floor: { type: Object, default: null },
    dark: { type: Boolean, default: false },
    /* 宽屏下左栏居中偏移（px）：画布铺满整页，可视区只有左栏 */
    offsetX: { type: Number, default: 0 },
    /* 版面模式：窄屏画布铺满整页、可视带只在顶部，需要把户型上移到带内 */
    wide: { type: Boolean, default: false },
    /* App 模式：通知栏以下的整个顶部区域都可展示户型；电脑窄屏仍避开顶栏 */
    inApp: { type: Boolean, default: false },
    /* 聚焦房间 id（null=全屋）：锚点切到房间中心、放大到填满可视区，类似 3D 点房间 */
    focusId: { type: String, default: null },
    roomOnCount: { type: Object, default: () => ({}) },
    /* HA 推送的版本号：只作为重绘触发信号，不参与绘制 */
    revision: { type: Number, default: 0 },
  },
  data() {
    return { rotation: 0, dragging: false, offsetY: 0, viewH: 0, viewW: 0, viewOx: 0 };
  },
  computed: {
    /* 绘制边距（米）：由版面模式派生，纯展示参数、不作为组件状态保存。
       宽屏保持展示页原口径 1.5/1；窄屏收紧让户型撑满红框。
       draw 与命中检测都读这两个值，故放大后点击依然精准。 */
    pad() { return this.wide ? 1.5 : 0.45; },
    fitPad() { return this.wide ? 1 : 0.3; },
  },
  watch: {
    floor() { this._resetView(); this.$nextTick(this.draw); },
    dark() { this.draw(); },
    wide() { this.resize(); },
    inApp() { this.resize(); },
    focusId() { this._animateFocus(); },
    roomOnCount: { deep: true, handler() { this.draw(); } },
    revision() { this.draw(); },
  },
  mounted() {
    const el = this.$refs.cv;
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(el);
    /* 卡片上拖压缩舞台带时画布尺寸不变，靠现有手势广播触发同步缩放。 */
    window.addEventListener(STAGE_BAND_EVENT, this.resize);
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('pointercancel', this.onUp);
    this.resize();
  },
  beforeUnmount() {
    this._cancelViewAnim();
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    window.removeEventListener(STAGE_BAND_EVENT, this.resize);
    const el = this.$refs.cv;
    if (el) {
      el.removeEventListener('pointerdown', this.onDown);
      el.removeEventListener('pointermove', this.onMove);
      el.removeEventListener('pointerup', this.onUp);
      el.removeEventListener('pointercancel', this.onUp);
    }
  },
  methods: {
    resize() {
      const el = this.$refs.cv;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.round(r.width * dpr), ph = Math.round(r.height * dpr);
      if (el.width !== pw || el.height !== ph) { el.width = pw; el.height = ph; }
      /* 窄屏可视区 = 顶栏(.p-head)底边 → 快捷按钮(.p-scenes)顶边这一整块（红框区域）。
         注意上边界必须从 header 底算起，不能从画布顶算 —— 顶栏浮在画布上，
         把它算进来会让户型整体偏上、贴着 header。
         缩放高度 viewH 用这块可视区（不是整屏高），并按上下各 GAP 固定安全边微收；
         同时收紧四周留白 pad 与设备包围盒外扩 fitPad，让户型尽量撑满红框。
         中心取可视区几何中心。量不到边界（展示项为空 / 布局未稳）时退回 --p-band 比例，
         再兜底整屏。宽屏维持展示页原口径（pad 1.5 / fitPad 1）。 */
      let oy = 0, viewH = r.height, viewW = r.width, ox = 0;
      if (this.wide) {
        /* 宽屏可视区 = 左列：画布左边 → 右侧竖栏(340px)之前，中间留 14px 间隙。
           与 3D stageMetricsOf 的 contentW 完全同口径（临界宽度由 CONTENT_MIN_W 托底）。
           不这么做的话，ppm 会按整屏宽取比例 —— 临界宽度下左列只有 540 多像素，
           户型却按 900 像素画，直接溢出左列、压在右侧卡片竖栏底下。 */
        viewW = Math.max(CONTENT_MIN_W, r.width - RIGHT_PANEL_W - RIGHT_PANEL_GAP);
        ox = Math.round(viewW / 2 - r.width / 2);   // 绘制中心从左列中心算，而非整屏中心
      } else {
        const shell = document.querySelector('.p-shell');
        const head = shell && shell.querySelector('.p-head');
        const scenes = shell && (shell.querySelector('.p-scenes') || shell.querySelector('.p-rooms'));
        const shellTop = shell ? shell.getBoundingClientRect().top : 0;
        /* App 的通知栏由原生绘制，Web 页面从通知栏下方开始；标题栏浮在画布上，
           不占展示高度。电脑窄屏仍从 .p-head 底边起算，维持现有构图。 */
        const headBottom = head && !this.inApp ? head.getBoundingClientRect().bottom - shellTop : 0;
        /* 卡片上拖时 scenes 顶边就是被压缩后的舞台下沿；不能用初始 --p-band 常量。 */
        const stageBottom = scenes ? scenes.getBoundingClientRect().top - shellTop : 0;
        const band = shell
          ? parseFloat(getComputedStyle(shell).getPropertyValue('--p-band')) : 0;
        const vp = narrowPlanViewport({
          canvasH: r.height, headBottom, stageBottom,
          viewportH: window.innerHeight, bandRatio: band, gap: 4,
          topPad: this.inApp ? 30 : 0,   // App 顶部再留一段，避开原生通知栏
        });
        viewH = vp.viewH;
        oy = vp.offsetY;
      }
      this.viewH = viewH;
      this.viewW = viewW;
      this.viewOx = ox;
      this.offsetY = oy;
      this._resetView();                     // 尺寸/版面变了，取消旧动画并清掉旧视图参数
      this.draw();
    },
    /* 基础绘制参数（不含动画 override）；makeView 用它算目标视图 */
    _viewOpts() {
      return {
        palette: this.dark ? PLAN_PALETTES.dark : PLAN_PALETTES.light,
        roomOnCount: this.roomOnCount,
        grid: false,
        rotation: this.rotation,
        /* 宽屏用实测左列中心（viewOx），比父级写死的半栏宽更准：临界宽度下左列被
           CONTENT_MIN_W 托底，中心并不在「整屏中心左移 170px」那个位置。 */
        offsetX: this.wide ? this.viewOx : this.offsetX,
        offsetY: this.offsetY,
        viewW: this.viewW,
        viewH: this.viewH,
        pad: this.pad,
        fitPad: this.fitPad,
        focusId: this.focusId,
      };
    },
    /* 实际绘制/命中参数：动画中把当前插值视图作为 override。
       draw 与 hitTest 共用它，保证移动过程中点击也精准。 */
    _drawOpts() {
      return { ...this._viewOpts(), viewOverride: this._view || undefined };
    },
    draw() {
      const el = this.$refs.cv;
      if (!el || !this.floor || !el.width || !el.height) return;
      drawFloorPlan(el, this.floor, this._drawOpts());
      /* 首次/重置后没有当前视图：用目标视图初始化，作为下一次动画的起点。
         动画进行中 _view 已存在，不重置。 */
      if (!this._view) {
        const V = makeView(el, this.floor, this._viewOpts());
        if (V) this._view = { cx: V.cx, cy: V.cy, ppm: V.ppm };
      }
    },
    _cancelViewAnim() {
      if (this._viewRaf) cancelAnimationFrame(this._viewRaf);
      this._viewRaf = 0;
    },
    _resetView() {
      this._cancelViewAnim();
      this._view = null;
    },
    /* 房间聚焦补间：从当前显示的视图(cx/cy/ppm)平滑插值到目标视图。
       rAF 只在 360ms 动画期间运行，结束立即停止；中途再切从当前帧继续，不跳变。
       视图状态放实例属性（与 _ro/_ptr 一样），不进 data、不持久化。 */
    _animateFocus() {
      const el = this.$refs.cv;
      if (!el || !this.floor || !el.width || !el.height) return;
      const V = makeView(el, this.floor, this._viewOpts());
      if (!V) { this.draw(); return; }
      const to = { cx: V.cx, cy: V.cy, ppm: V.ppm };
      const from = this._view ? { ...this._view } : to;
      this._cancelViewAnim();
      const reduce = typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const same = Math.abs(from.cx - to.cx) < 0.001
        && Math.abs(from.cy - to.cy) < 0.001 && Math.abs(from.ppm - to.ppm) < 0.001;
      if (reduce || same) { this._view = to; this.draw(); return; }
      const t0 = performance.now();
      const step = (now) => {
        const t = Math.min(1, (now - t0) / FOCUS_ANIM_MS);
        const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;  // easeInOutCubic
        this._view = {
          cx: from.cx + (to.cx - from.cx) * e,
          cy: from.cy + (to.cy - from.cy) * e,
          ppm: from.ppm + (to.ppm - from.ppm) * e,
        };
        this.draw();
        if (t < 1) this._viewRaf = requestAnimationFrame(step);
        else { this._viewRaf = 0; this._view = to; this.draw(); }
      };
      this._viewRaf = requestAnimationFrame(step);
    },
    /* 绕画布中心旋转：按下记起点角度，移动时两段角度差累加到 rotation。
     * 角度以「指针相对画布中心」的极角计算，所以手指在任意位置拖动都是自然的
     * 转盘手感，且中心永远固定（无平移分量）。 */
    polar(e) {
      const r = this.$el.getBoundingClientRect();
      /* 旋转锚点必须和绘制中心一致：宽屏用左列中心 viewOx，否则转起来会绕偏一点 */
      const ox = this.wide ? this.viewOx : this.offsetX;
      const cx = r.left + r.width / 2 + ox, cy = r.top + r.height / 2 + this.offsetY;
      return Math.atan2(e.clientY - cy, e.clientX - cx);
    },
    onDown(e) {
      if (e.button != null && e.button !== 0) return;
      this._ptr = e.pointerId;
      this._angle0 = this.polar(e);
      this._rot0 = this.rotation;
      this._x0 = e.clientX;
      this._y0 = e.clientY;
      this._moved = false;
      this.dragging = true;
      try { this.$el.setPointerCapture(e.pointerId); } catch (_) { /* 老 WebView 忽略 */ }
      if (e.cancelable) e.preventDefault();
    },
    onMove(e) {
      if (!this.dragging || e.pointerId !== this._ptr) return;
      /* 位移超过阈值才算旋转：轻点设备时手指的微抖不该触发整图转动 */
      if (!this._moved
        && Math.hypot(e.clientX - this._x0, e.clientY - this._y0) > DRAG_THRESHOLD) {
        this._moved = true;
      }
      if (this._moved) {
        this.rotation = this._rot0 + (this.polar(e) - this._angle0);
        this.draw();
      }
      if (e.cancelable) e.preventDefault();
    },
    onUp(e) {
      if (!this.dragging || e.pointerId !== this._ptr) return;
      const wasDrag = this._moved;
      this.dragging = false;
      this._ptr = null;
      try { this.$el.releasePointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
      if (wasDrag) return;              // 拖动过：本次是旋转，不触发设备点击
      /* 点击：命中画布上的设备 → emit 给父级执行 HA 动作；点空白无动作 */
      const r = this.$el.getBoundingClientRect();
      const dev = hitTestDevice(this.$refs.cv, this.floor, this._drawOpts(),
        e.clientX - r.left, e.clientY - r.top);
      if (dev) this.$emit('tap-device', dev);
    },
  },
};
</script>

<style scoped>
.fp2d-canvas { display: block; width: 100%; height: 100%; touch-action: none; }
</style>
