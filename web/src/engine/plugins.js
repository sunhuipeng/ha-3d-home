/*
 * plugins.js — 有状态模型插件引擎
 *
 * 生命周期契约（审计 3.6）：模块级可变单例（defs / byId / instances / bgOptions /
 * bgFields / 各类缓存）。写入方约定：register / reset / loadAll 为状态变更唯一入口；
 * bgOptions / bgFields 由两页的 bindBgSettings（EditApp 的 useBackground、
 * useStageBoot）经 toRaw 注入同一引用 —— 引擎是宿主不是拷贝方。热刷新（重复
 * register）会注销旧 def 的全部实例（见 register 内注释）。监听器不落在本模块。
 *
 * 解决两类模型:
 *   1) 目录静态 GLB 家具（floors.furniture 的 mid → assets/models）—— 仍走 view3d 的
 *      buildFurniture，不经过本引擎；**想按参数动态绘制的家具**（如衣柜门数随长度变）
 *      做成 type:'furniture' 的插件，走下面同一条插件链路
 *   2) 固定类型、外观由插件代码决定（门/窗/灯/开关/空调…以及动态家具）—— 插件实现:
 *      - 静态部分用插件目录下的 GLB（可多个组合），动态部分（光圈/门扇/扇叶）由代码控制
 *      - 插件目录: assets/plugins/<id>/（内置）或 custom/plugins/<dir>/（自定义，同目录名覆盖内置），
 *        含 plugin.json（清单）+ plugin.js（注册代码）+ models/*.glb
 *      - 插件坐标系: model3d() 返回的 group 原点即锚点（门窗=门洞地面中心，设备=锚点离地点），
 *        摆放/旋转由引擎按户型数据设置，插件内部只管局部组装
 *      - 生命周期: model3d(ctx) → { group, update(), dispose() }；引擎在场景重建时 dispose，
 *        在 HA 实体状态变化时统一回调 update()
 *      - 实体监听: 插件在定义里声明 fields（界面把字段绑定到实体）+ obj.entityId；
 *        引擎只订阅一次 HA 'change'，任意实体变化都会对所有实例调 update()（不按键过滤，
 *        插件自己判断相关性即可）
 *
 * —— 一句话看懂「插件」是什么 ——
 *   插件 = 一个目录（清单 + 注册代码 + 可选模型），plugin.js 里调用一次
 *   PluginEngine.register({...}) 把「造型清单 + 画法」交给引擎。引擎只管：
 *   发现并加载插件、聚合造型、按实例创建 3D 对象、把状态变化分发下去、驱动逐帧动画、
 *   插件缺失/失败时放占位。**引擎里没有任何具体造型知识**（外形、图标、2D 符号全在插件）。
 *
 *   两类插件的注册面（逐字段手册见 assets/plugins/door/plugin.js 头部注释）：
 *     模型插件（设备 + 门/窗）  model3d(ctx) → { group, update?, dispose? }
 *                        可选 click（点击控制）/ stateText（标签文案）/ plan2d（2D 符号）/
 *                        isOn（顶层「开」判定，**唯一的判定入口**，可组合多实体）
 *                        门/窗只是 type:'door' / 'window' 的贴墙模型插件，能力与设备完全同构
 *     kind:'background'  不写 model3d，styles[] 每项 apply(ctx) → { group, update?, refresh? }
 *
 *   加载与缓存: 服务端 /api/plugins 扫清单 → loadAll() 用 <script> 逐个加载，
 *   URL 带 ?v=<plugin.json 的 version>，而服务端对带 ?v= 的资源长缓存 immutable ——
 *   所以改过 plugin.js 必须同时升 plugin.json 的 version，否则浏览器不会拉新文件。
 *
 * 插件注册示例:
 *   PluginEngine.register({
 *     id: 'door', type: 'door', name: '门',
 *     fields: [{ key: 'entityId', label: '门磁实体' }],
 *     async model3d(ctx) { ...; return { group, update(), dispose() }; }
 *   });
 *   id  = 插件标识（同 id 覆盖内置）
 *   builtin = 内置插件标记（assets/plugins 下的插件都要带）；不带 = 自定义，
 *             样式面板据此显示「自定义」角标
 *   kind= 只有 'background' 有意义（背景插件）；模型插件可省略或写 'device'
 *   type= 插件归属的类型键：HA 实体类型（light/switch…）或贴墙类型 door/window；
 *         同 type 的多个插件 styles 会合并展示（门窗「多插件」就是靠它）
 *
 * —— 本文件分区（按顺序读即可）——
 *   一、注册与加载     register / loadAll
 *   二、造型查询       defOf / defFor / styles / styleOf
 *   三、参数聚合       mergeOptions / styleOptionsOf / prefixItem（三类插件共用同一套）
 *   四、背景插件       bgKit / safeZone / applyBackground / 动态背景刷新
 *   五、点击与文案     clickSpec / labelOf / fieldBits
 *   六、上下文         _makeCtx —— 插件拿到的那一整套能力（THREE/几何/状态/扩展实体/animate）
 *   七、生命周期       _spawn / spawnDevice（设备与门/窗统一）/ 占位 / updateAll / tick / reset
 */
import * as THREE from 'three';
import { HA } from '../services/ha.js';
import { DEFAULT_FLOOR_H, devTypeOf } from '../model/catalog.js';
import { migrateBgStyleId } from '../model/bgId.js';


/* 门/窗放置缺省宽（米）: 插件 def.defaultW 未就绪/未声明时的引擎兜底。
 * 使用点: editor 放置门窗、view3d 掏洞、plugins 占位薄板 —— 三处必须同值，改这里一处。 */
export const DEFAULT_OPENING_W = { door: 0.9, window: 1.2 };

/* ---------------- options schema 的控件类型（唯一的类型白名单） ----------------
 * 只认 5 种：'range'（滑块+数字框）/ 'number'（数字框）/ 'select'（下拉，配 choices）/
 *            'checkbox'（复选框）/ 'text'（文本框）
 * 归一化在 register() 里做一次，下游（面板 / MCP / 预览）读到的 type 一定是这 5 个之一：
 *   · 没写 type、或写了不认识的值 → 'text'（文本框兜底，不再靠渲染层 v-else 猜）
 *   · 历史写法 'bool' → 'checkbox'（老插件代码不用改） */
export const OPT_TYPES = ['range', 'number', 'select', 'checkbox', 'text'];
export function normalizeOption(o) {
  if (!o || typeof o !== 'object') return o;
  const raw = String(o.type == null ? '' : o.type).toLowerCase();
  const type = raw === 'bool' ? 'checkbox' : (OPT_TYPES.indexOf(raw) >= 0 ? raw : 'text');
  return type === o.type ? o : Object.assign({}, o, { type });
}
export function normalizeOptions(list) {
  return (Array.isArray(list) ? list : []).map(normalizeOption);
}

/* 家具分类键（plugin 的 ftype）归一化：只做小写 + trim。
 * **这里不做枚举校验** —— 家具分类的唯一出处是 model/catalog.js 的 FURNITURE_TYPES
 * （运行时由 /api/catalog 下发），而 model 层已经 import 本引擎，反向 import 会成环。
 * 枚举外的值由 model 层的 furnTypeOfStyle() 统一归入「其他」，与目录条目同口径。 */
export function normalizeFtype(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

/* ---------------- 灯具发光的统一参数（lightKit 唯一调参处） ----------------
 * 灯泡球 / 光晕 / 点光 / 聚光全由引擎 ctx.lightKit() 生成，插件只传 glowSize 与 opts。
 * 想整体调「灯够不够亮」只改这里，不要去逐个插件里改。
 * texSize   光晕贴图边长（越大边缘越细腻，256 足够）
 * haloScale 外晕相对插件传入 glowSize 的倍率（原来 1.0 太小，像贴纸）
 * coreScale 内核相对外晕的倍率；内核负责「亮核」，外晕负责「铺开的范围」
 * halo/coreOpacity 开灯满亮时的基准不透明度（再乘 brightness 与 gain）
 * bulbRadius 灯泡球半径；收小是为了让发光主力落在灯罩/面板（kit.addMat）
 * emissive  灯罩/面板的 emissiveIntensity（NoToneMapping 下 clamp，别拉太高）
 * emitterScale  贴面发光相对灯体尺寸的倍率（略大于发光面，让光铺出灯沿一点）
 * emitterOpacity 贴面发光满亮不透明度；面光是主角（跟灯旋转），Sprite 只做柔光氛围
 * spriteFade  有贴面发光时 Sprite 光晕的衰减系数（避免大圆斑盖过形状光） */
export const LAMP_GLOW = {
  texSize: 256,
  haloScale: 2.1,
  coreScale: 0.42,
  haloOpacity: 0.62,
  coreOpacity: 0.95,
  bulbRadius: 0.055,
  emissive: 1.8,
  emitterScale: 1.02,
  emitterOpacity: 0.78,
  beamOpacity: 0.22,         // 柔和模式：锥形体积光更淡、边缘更柔（旧强烈清晰=0.5）
  /* 有 emitter 的灯型关掉球形 Sprite 光晕：它是 billboard 永远面向相机、尺寸远大于灯体，
   * 低角度仰视时上半部分会绕到灯板背后，看着像光穿透了背板。贴面光自带柔和淡出，
   * 环境照明由点光源/聚光负责，不再需要球形晕。无 emitter 的旧插件不受此值影响。 */
  spriteFade: 0,
};

/* 灯光贴图模块级缓存（跨实例共享，全引擎只建一份）：
 *   glowTex  径向渐变球形光晕（Sprite）；
 *   emitterTex 贴面发光平顶渐变（面光 Plane/Circle）。
 * 之前声明在 _makeCtx() 函数体内，每盏灯各建一套 256² CanvasTexture——
 * 既没共享、又因 disposeGroup 不回收贴图而永不释放。提到模块级后
 * 整个会话最多各 1 张，随页面生命周期存在，无泄漏面。 */
let glowTexCache = null;
let emitterTexCache = null;
function makeGlowTex(T) {
  if (!glowTexCache) {
    const n = LAMP_GLOW.texSize, r = n / 2;
    const cv = document.createElement('canvas');
    cv.width = cv.height = n;
    const g = cv.getContext('2d');
    /* 多色标：中心近白暖黄给「亮核」，中段留一段实光，长尾淡出避免硬边。
     * 旧版只有 2 个 stop 且 64px，俯视就是一小团发糊的淡黄雾。 */
    const rg = g.createRadialGradient(r, r, 0, r, r, r);
    rg.addColorStop(0, 'rgba(255,248,222,1)');
    rg.addColorStop(0.10, 'rgba(255,232,170,.95)');
    rg.addColorStop(0.28, 'rgba(255,210,120,.55)');
    rg.addColorStop(0.55, 'rgba(255,190,84,.18)');
    rg.addColorStop(0.80, 'rgba(255,180,66,.05)');
    rg.addColorStop(1, 'rgba(255,176,60,0)');
    g.fillStyle = rg;
    g.fillRect(0, 0, n, n);
    glowTexCache = new T.CanvasTexture(cv);
  }
  return glowTexCache;
}
function makeEmitterTex(T) {
  if (!emitterTexCache) {
    const n = LAMP_GLOW.texSize, r = n / 2;
    const cv = document.createElement('canvas');
    cv.width = cv.height = n;
    const g = cv.getContext('2d');
    const rg = g.createRadialGradient(r, r, 0, r, r, r);
    rg.addColorStop(0, 'rgba(255,250,232,1)');
    rg.addColorStop(0.42, 'rgba(255,242,206,1)');
    rg.addColorStop(0.68, 'rgba(255,232,170,.96)');
    rg.addColorStop(0.86, 'rgba(255,214,132,.55)');
    rg.addColorStop(1, 'rgba(255,205,120,0)');
    g.fillStyle = rg;
    g.fillRect(0, 0, n, n);
    emitterTexCache = new T.CanvasTexture(cv);
  }
  return emitterTexCache;
}

export const PluginEngine = {
  defs: [],          // 已注册插件定义
  byId: {},          // id -> def
  instances: [],     // { def, obj, inst, anim }
  _ready: false,
  _loading: null,

  /* ---------------- 注册 ---------------- */
  register(def) {
    // 模型插件（设备 + 门/窗）需要 model3d()；背景插件不需要 model3d，但要声明 styles 数组
    // （每项实现 apply(ctx) → { group }，扁平/立体/动态都走这一套；两类插件注册参数统一叫 styles）
    const isBg = def && def.kind === 'background';
    if (!def || !def.id || (!isBg && typeof (def.model3d || def.create) !== 'function')) return;
    if (isBg && !Array.isArray(def.styles)) return;
    // 统一插件类: 门/窗只是 type:'door' / 'window' 的贴墙模型，能力与设备完全同构
    // （click / stateText / plan2d / isOn / 标签一套不差）。老写法 kind:'opening' 已废除。
    if (!isBg && !def.type && window.__HA_DBG === true) {   // 调试开关显式开启才提示（语义与 services/ha.js 一致）
      console.warn('[PluginEngine] 插件缺 type（HA 域或 door/window），styles 不会出现在样式面板:', def.id);
    }
    // 资源基准目录: 插件自带模型按 <base>models/xxx 引用；默认跟随 plugin.js 实际所在目录
    // （内置 /assets/plugins/<id>/，用户自定义 /custom/plugins/<dir>/），插件也可显式传 base 覆盖
    def.base = def.base || ((typeof document !== 'undefined' && document.currentScript && document.currentScript.src)
      ? document.currentScript.src.replace(/\?.*$/, '').replace(/plugin\.js$/, '')
      : '/assets/plugins/' + def.id + '/');
    /* GLB 客户端缓存版本（2026-11-19）：跟随 plugin.js 加载 URL 上的 ?v=<plugin.json version>。
     * api.glb() 引用 models/*.glb 时拼到 URL 尾部 —— 服务端对带 ?v= 的资源长缓存 immutable，
     * 升了 plugin.json 的 version，plugin.js 与其引用的全部 GLB 一起换新。 */
    def.ver = (def.version != null ? String(def.version)
      : ((typeof document !== 'undefined' && document.currentScript && document.currentScript.src)
        ? (document.currentScript.src.match(/[?&]v=([^&]+)/) || [])[1] || '1'
        : '1')) || '1';
    // 自定义标记以注册参数为准：内置插件显式声明 builtin:true，不带此参数的注册一律视为
    // 自定义 —— 样式面板 / 同类模型网格据此显示「自定义」角标。不依赖清单 id 与注册 id 的匹配，
    // 自定义代码爱用什么 id 注册都行。
    def.custom = !def.builtin;
    /* 3D 状态标签开关（注册时定死，实例不可改）:
     *   - 设备缺省显示（labels 缺省 true）
     *   - 门/窗/家具（非 HA 实体的展示型类型）缺省不显示 —— 门洞/家具上方挂状态牌很怪；
     *     插件想要就在 register 里显式传 labels:true 开启
     * 读取走 wantsLabel(type, styleId)（View3D 标签管线唯一入口）。 */
    def.labels = def.labels != null ? !!def.labels : !(def.type === 'door' || def.type === 'window' || def.type === 'furniture');
    /* 家具分类（ftype）归一化：只有 type:'furniture' 的插件用得到，值对应
     * assets/catalog.json 的 types 键（sofa/bed/table/cabinet/kitchen/bath/deco/other）。
     * 插件级 ftype 为默认分类，styles[].ftype 可以覆盖（一个插件出多个分类的家具造型，
     * 比如同插件里既有「衣柜(cabinet)」又有「书桌(table)」）。 */
    def.ftype = normalizeFtype(def.ftype);
    /* styles[].options 的 type 归一化（bool → checkbox；没写/写错 → text）：
       在这里做一次，样式面板、MCP 描述、预览引擎下游都不必再各自兜底 */
    if (Array.isArray(def.styles)) {
      def.styles = def.styles.map((s) => {
        if (!s || typeof s !== 'object') return s;
        const ft = normalizeFtype(s.ftype);
        const o = ft ? Object.assign({}, s, { ftype: ft }) : s;
        return Array.isArray(o.options) ? Object.assign({}, o, { options: normalizeOptions(o.options) }) : o;
      });
    }
    if (this.byId[def.id]) {   // 重复加载（热刷新）时替换
      const i = this.defs.indexOf(this.byId[def.id]);
      if (i >= 0) this.defs.splice(i, 1);
      /* 审计 3.8：旧 def 的已建实例一并注销 —— 热刷新只换 def 的话，旧 model3d
       * 闭包持有的旧代码还在 instances 里被每帧 update/tick 继续跑，改了插件
       * 看到的仍是旧行为（开发期影响）。dispose 释放旧实例资源、dead 标记作废
       * 仍在飞行中的异步加载回调；Three 资源由 view3d.disposeGroup 统一释放，
       * 与 reset() 同一口径。 */
      this.instances = this.instances.filter((rec) => {
        if (rec.def !== this.byId[def.id]) return true;
        rec.dead = true;
        if (rec.inst && rec.inst.dispose) { try { rec.inst.dispose(); } catch (e) { /* ignore */ } }
        return false;
      });
    }
    this._defCache = null;     // 插件集变了，defFor / styleOf 查询缓存整体失效
    this._styleCache = null;
    this.byId[def.id] = def;
    this.defs.push(def);
  },

  /* ---------------- 加载插件脚本 ----------------
   * loadAll()                       全量（编辑页用: 样式面板要列所有可选造型）
   * loadAll(neededIds)              按需（id 的 Set 或数组）
   * loadAll((list) => idSet)        按需（回调拿清单算 id 集合，清单只拉一次）
   *   neededIds 元素是插件 id（与 /api/plugins 清单的 id 对齐）。
   *   传空集 = 一个都不加载（空项目语义，不是错误）。
   * 按 id 匹配清单项、用清单项自带的 entry 加载 —— 兼容 id≠dir 的自定义包。
   * 幂等: 同一页面只加载一次（_loading），与原来行为一致。 */
  loadAll(needed) {
    /* 审计 1.10：_loading 此前永不重置 —— 首次按需集加载后，后续任何全量
     * loadAll() 都返回第一次的 Promise（参数被静默吞掉）。改为「同参复用、
     * 异参重载」：同参并发调用仍合并为一次请求（幂等不破坏），参数变了才
     * 重新拉清单 —— 新 defs 经 register 替换 + 注销旧实例（热刷新语义）。 */
    const key = needed == null ? 'all'
      : (typeof needed === 'function' ? 'cb' : [...(needed.has ? needed : new Set(needed))].sort().join(','));
    if (this._loading && this._loadingKey === key) return this._loading;
    this._loadingKey = key;
    this._loading = (async () => {
      let list = [];
      try {
        const r = await fetch('/api/plugins');
        list = (await r.json()).plugins || [];
      } catch (e) { /* 服务端不支持时无插件 */ }
      /* 按需过滤: 不传参保持全量。回调形式让调用方用同一份清单算 id 集合，不重复 fetch。 */
      let ids = needed;
      if (typeof needed === 'function') ids = needed(list);
      const useList = (ids == null) ? list : list.filter((p) => p && (
        typeof ids.has === 'function' ? ids.has(p.id) : ids.indexOf(p.id) >= 0
      ));
      await Promise.all(useList.map((p) => new Promise((res) => {
        const s = document.createElement('script');
        // 缓存: 用插件自带的 version 作为 ?v= 版本号（服务端对带 ?v= 的资源一律长缓存 immutable）。
        // 未声明 version 时回退 1，但 URL 仍带 ?v=1、同样长缓存一年 ——
        // 所以改过 plugin.js 就必须同时升 plugin.json 的 version，否则浏览器不会拉新。
        s.src = (p.entry || '/assets/plugins/' + encodeURIComponent(p.dir) + '/plugin.js') + '?v=' + encodeURIComponent(p.version || '1');
        s.onload = res; s.onerror = res;
        document.head.appendChild(s);
      })));
      // 引擎统一监听 HA 实体状态变化，分发给所有插件实例 + 背景的实体数据通道
      if (window.HA && HA.on) {
        HA.on('change', (ev) => {
          this.updateAll();
          /* full = HA 连上后的全量快照，首屏数据这时才到，强制补一次 onData；
             增量 / 批次不强制，靠绑定值快照对比去重（HA 事件不一定带实体 id）。 */
          this.notifyBackgroundData(!!(ev && ev.full));
        });
      }
      this._ready = true;
      this.updateAll();
    })();
    return this._loading;
  },

  get ready() { return this._ready; },

  /* ---------------- 造型/插件查询 ---------------- */
  /* 某类型的默认插件（typeOrKind 传设备 HA 类型或贴墙类型 door/window）:
   * 同 id 的插件优先（内置 door/window/light 都是 id 与 type 同名），否则取第一个 type 匹配的 */
  defOf(typeOrKind) {
    const same = this.byId[typeOrKind];
    if (same && same.kind !== 'background') return same;
    return this.defs.find((d) => d.kind !== 'background' && d.type === typeOrKind) || null;
  },

  /* 某个实例最终用哪个插件：样式条目自带 plugin（样式所属插件，如 mylamp 的造型），
   * 缺省回退默认插件。设备与门窗共用这一条规则 —— 切样式 = 换插件（含 fields / plan2d / click）。
   * 查询走 Map 缓存（2D 重绘每设备一次、3D 标签每帧一次，styles() 聚合不便宜）；
   * register / 热刷新时整体失效。 */
  defFor(typeOrKind, styleId) {
    if (!this._defCache) this._defCache = new Map();
    const k = typeOrKind + '|' + (styleId || '');
    if (this._defCache.has(k)) return this._defCache.get(k);
    const s = this.styleOf(typeOrKind, styleId);
    const v = (s && s.plugin && this.byId[s.plugin]) || this.defOf(typeOrKind);
    this._defCache.set(k, v);
    return v;
  },

  /* ---------------- 插件常用小工具（插件里不要再各写一份） ---------------- */
  /* 造型图标: 24×24 线性 SVG，颜色跟随主题（样式按钮里 v-html 渲染，不写 width/height） */
  ico(inner) {
    return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" '
      + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  },
  /* 二态判定: on / open 都算「开」（门磁、窗磁、人体感应的通用口径） */
  isOnState(st) { return !!(st && (st.state === 'on' || st.state === 'open')); },
  /* 运行态: 只要不是 off / unavailable 就算在运行（空调、热水器这类有多模式值的域）
   * opts.countOff=true 时 'off' 也按运行处理（个别域用 off 表示待机） */
  runningState(st, opts) {
    if (!st || !st.state) return false;
    if (st.state === 'off' && !(opts && opts.countOff)) return false;
    return st.state !== 'unavailable';
  },
  /* 标签文案底座: on/open/off/closed → 中文，其余状态原样；插件 stateText 第一句几乎都是它 */
  baseStateText(st, map) {
    if (!st) return '';
    const m = map || { on: '已开启', open: '已打开', off: '已关闭', closed: '已关闭' };
    return m[st.state] || st.state;
  },
  /* 某设备类型的全部插件造型（供 catalog.js 聚合到右侧样式面板）
   * 聚合 id 加插件前缀 '<插件id>:<造型id>'：多个插件（如 light / light_strip）都可能定义
   * id='strip' 的造型，前缀保证唯一；sid 保留插件内部原始 id，传给 model3d(ctx) 用
   * 参数 type 是「插件归属的类型键」：HA 实体类型（obj.type）或贴墙类型 door/window */
  styles(type) {
    const out = [];
    this.defs.forEach((def) => {
      // 统一插件类: type 直接匹配（HA 域或 door/window），一个 door 类型可由多个插件共同提供造型
      const hit = def.kind !== 'background' && def.type === type;
      if (!hit) return;
      (def.styles || []).forEach((s) => {
        if (s && s.id) out.push(this.prefixItem(def, s));
      });
    });
    return out;
  },

  /* 某个造型定义（实例的 style 形如 '<插件id>:<造型id>'，缺省取该类型第一个）。
   * 走 Map 缓存：2D 重绘每设备一次、plan 包装每次创建都会查，styles() 聚合不便宜 */
  styleOf(type, styleId) {
    if (!this._styleCache) this._styleCache = new Map();
    const k = type + '|' + (styleId || '');
    if (this._styleCache.has(k)) return this._styleCache.get(k);
    const list = this.styles(type);
    const v = (styleId && list.find((s) => s.id === styleId)) || list[0] || null;
    this._styleCache.set(k, v);
    return v;
  },

  /* ---------------- 参数与条目聚合（背景 / 门窗 / 设备三抽象层共用） ---------------- */

  /* options schema 归一化（见文件头 OPT_TYPES）：bool → checkbox、缺省/未知 type → text。
   * register() 已对插件声明的 styles.options 做过一次；面板拿到的自定义数据再走一遍更稳。
   * 属性简写直接指向模块级函数，不另包一层 */
  normalizeOptions,

  /* 参数取值合并: 插件 schema 声明默认值，已保存值覆盖（null/undefined/'' 回退默认）。
   * 背景参数（存 project.settings.backgroundOptions）与造型条目参数（存 obj.styleOpts）
   * 是同一套 schema（range/number/select/checkbox/text），合并规则一致 → 收敛在一个实现 */
  mergeOptions(schema, saved) {
    const out = {};
    (schema || []).forEach((o) => {
      const v = (saved || {})[o.key];
      out[o.key] = (v === undefined || v === null || v === '') ? o.def : v;
    });
    return out;
  },

  /* 造型条目 options 当前值 = 条目声明的默认值 + 实例已存值（obj.styleOpts）合并。
   * 同一样式（如门「单开门」）可声明 options（左/右开门、内开/外开…），
   * 每个实例各自的取值存在 obj.styleOpts = { key: value } 上，面板据此渲染控件，
   * model3d(ctx) / plan2d(c, p) 里通过 ctx.options / p.options 读到合并后的值。 */
  styleOptionsOf(style, obj) {
    return this.mergeOptions(style && style.options, obj && obj.styleOpts);
  },

  /* 聚合条目加插件命名空间: id = '<插件id>:<条目id>'（多个插件可能定义同 id 条目），
   * sid 保留插件内部原始 id —— 传给 model3d/plan2d 的插件代码不感知聚合命名空间 */
  prefixItem(def, it) {
    /* custom 随 def 透传：造型来自 custom/plugins 时，样式/同类模型网格显示「自定义」角标；
     * 背景面板则把它上移到插件分组标题（见 backgroundGroups），样式按钮里不再重复。
     * ftype 同理透传（造型级优先，回退插件级）：家具造型靠它归到家具分类页签。 */
    return Object.assign({}, it, {
      id: def.id + ':' + it.id,
      sid: it.id,
      plugin: def.id,
      custom: !!def.custom,
      ftype: it.ftype || def.ftype || '',
    });
  },

  /* ---------------- 背景插件共享工具（PluginEngine.bgKit） ----------------
   * kind:'background' 的插件几乎都要「程序化画一张无缝 tile → 铺满 2048² 大图 →
   * ctx.plane() 贴到 120m 平面」。这些底座原先在背景插件里各抄一份，
   * 收敛到这里，背景插件按需取用（不需要的函数可以不用）。 */
  bgKit: {
    /* 空白画布（正方形，缺省 256） */
    canvas(size) {
      const cv = document.createElement('canvas');
      cv.width = cv.height = size || 256;
      return cv;
    },
    /* 均匀噪点: 在 (canvas 上下文 c) 上撒 count 个颜色随机的小圆 */
    speckle(c, colors, count, sizeMin, sizeMax) {
      const S = c.canvas.width;
      for (let i = 0; i < count; i++) {
        c.fillStyle = colors[(Math.random() * colors.length) | 0];
        const r = sizeMin + Math.random() * (sizeMax - sizeMin);
        c.beginPath();
        c.arc(Math.random() * S, Math.random() * S, r, 0, Math.PI * 2);
        c.fill();
      }
    },
    /* 确定性随机（种子 → 可复现序列）: 同一栋房子每次重建道具位置不变 */
    seed(str) {
      let h = 2166136261;
      const s = String(str || '');
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      return h >>> 0;
    },
    rand(seed) {
      let s = (seed || 1) >>> 0;
      return function () {
        s ^= s << 13; s >>>= 0;
        s ^= s >> 17;
        s ^= s << 5; s >>>= 0;
        return s / 4294967296;
      };
    },
    /* 无缝 tile 铺满: 把 tile 画布 n×n 次画到大画布 cv 上 */
    retile(cv, tile, n) {
      const c = cv.getContext('2d'), S = cv.width, step = S / n;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          c.drawImage(tile, i * step, j * step, step, step);
        }
      }
      return cv;
    },
    /* tile → 铺满一张 2048² 大图（n = 每边平铺次数，自动夹取 1~40） */
    fullPlane(tile, n) {
      n = Math.max(1, Math.min(40, Math.round(n || 20)));
      return this.retile(this.canvas(2048), tile, n);
    },
    /* 扁平背景 = 平面网格贴画好的整图（ctx.plane 由引擎提供，已摆正/中心=背景中心/防闪面）
     * name 给 group 起个可辨识的名字（如 'background:flat'） */
    flat(ctx, cv, name) {
      const g = new ctx.THREE.Group();
      g.name = name || 'background:flat';
      g.add(ctx.plane(cv));
      return g;
    },
    /* 右侧面板「颗粒密度」参数（range 控件，key 固定 repeat） */
    repeatOpt(def) {
      return { key: 'repeat', label: '颗粒密度', type: 'range', min: 8, max: 40, step: 2, def };
    },
    /* 背景「位置参数」（三个引擎保留键，米）：offsetX / offsetZ 是水平偏移，
     * houseY 是房屋地板相对背景基准面 y=0 的高度（正=悬空/山上，负=低洼/下沉）。
     * 三者同属 styles[].options，值按 '<插件id>:<背景id>' 存进 project.settings.backgroundOptions，
     * 每个背景样式各自一份；引擎读 houseY 抬升整栋房屋（root.position.y），并把同一个值
     * 交给插件（ctx.options.houseY / ctx.house.y），插件据此画山顶平台或挖盆地。
     * defH 只影响 houseY 的默认值：插件声明平台的高度就传 H（如 6），低洼样式传负值。 */
    positionOpts(range, defH) {
      const m = range || 30;
      const h = (typeof defH === 'number' && isFinite(defH)) ? defH : 0;
      return [
        { key: 'offsetX', label: '东西偏移', type: 'range', min: -m, max: m, step: 0.5, def: 0, tip: '房屋在背景画面里东/西偏多少米（+西 = 往右拖背景左移，房屋相对偏东）' },
        { key: 'offsetZ', label: '南北偏移', type: 'range', min: -m, max: m, step: 0.5, def: 0, tip: '房屋在背景画面里南/北偏多少米（+北 = 往右拖背景上移，房屋相对偏南）' },
        { key: 'houseY', label: '离地高度', type: 'range', min: -10, max: 30, step: 0.5, def: h, tip: '房屋地板相对背景基准面的高度（米）：正值=房屋悬空/建在山顶平台，负值=房屋在低洼/下沉庭院。插件从 ctx.options.houseY 读同一个值来画脚下地形' },
      ];
    },
    /* 旧版两条水平偏移（保持兼容，老插件还能用）：新写的背景插件请用 positionOpts() */
    offsetOpts(range) {
      return this.positionOpts(range).slice(0, 2);
    },
  },

  /* 标题标签相对锚点的抬升高度。优先级: 实例 obj.labelOffset（View3D 处理）
   * > 造型 styles[].labelOffset > 插件 def.labelOffset 声明 > 引擎缺省 0.3m。
   * 门/窗插件的模型中部高度（door 1.05 / window 1.45）由各自插件声明 */
  labelOffset(type, styleId) {
    const s = this.styleOf(type, styleId);
    if (s && s.labelOffset != null) return s.labelOffset;
    const def = this.defFor(type, styleId);
    if (def && def.labelOffset != null) return def.labelOffset;
    return 0.3;
  },

  /* 标签锚点基准高度（3D 标签定位）: 插件 def.labelBaseY 声明（门/窗 = 模型竖直中部，
   * door 1.05 / window 1.45）；未声明返回 null，调用方回退 devY（设备 = 锚点上方） */
  labelBaseY(type, styleId) {
    const def = this.defFor(type, styleId);
    return def && def.labelBaseY != null ? def.labelBaseY : null;
  },

  /* 锚点热球（保底拾取热区）球心高度: 插件 def.hitY 声明（窗 1.4 / 门 1.1），缺省 0 = 锚点处 */
  hitY(type, styleId) {
    const def = this.defFor(type, styleId);
    return def && def.hitY != null ? def.hitY : 0;
  },

  /* 编辑器放置缺省宽度: 插件 def.defaultW 声明（door 0.9 / window 1.2），未声明返回 null */
  defaultW(type, styleId) {
    const def = this.defFor(type, styleId);
    return def && def.defaultW != null ? def.defaultW : null;
  },

  /* 该类型实例是否显示 3D 状态标签（register 时的 labels 参数，见 register 归一化）:
   * 设备缺省开、门/窗缺省关（要显示需插件显式 labels:true）。View3D 标签管线唯一入口。 */
  wantsLabel(type, styleId) {
    const def = this.defFor(type, styleId);
    return def ? !!def.labels : true;
  },

  /* ---------------- 「开 / 合」判定的唯一入口 ----------------
   * 插件只能声明一个判定函数: register 顶层的 isOn(obj, get)（与 plan2d 同级）。
   *   obj  放置数据（obj.entityId / fields 里声明的拓展实体 key 都在上面）
   *   get  (entityId) => 状态对象|null；不传时默认走 HA.getState
   * 设备、门、窗共用：
   *   设备  → isOn(obj,get) { return PluginEngine.runningState(get(obj.entityId)); }
   *   门窗  → 按 fields 绑定的多个实体组合（窗 = 开关 on 且开度>0 这类）
   * 返回 boolean|null：插件没实现（或返回 null）→ 调用方继续走默认规则（HA.isOn）。
   * 插件实现抛异常时 warn 并回退，不会中断渲染。
   * 调用方: HA.deviceIsOn（有实例）/ HA.entityIsOn（只有实体 id）/ view3d.toggleDevice（点击方向）。
   * click 只描述「点下去发什么服务」，不再参与判定。 */
  isOnOf(typeOrKind, styleId, obj, get) {
    const def = this.defFor(typeOrKind, styleId);
    if (def && typeof def.isOn === 'function') {
      const read = typeof get === 'function' ? get
        : (eid) => ((typeof HA !== 'undefined' && HA && HA.getState) ? HA.getState(eid) : null);
      try {
        const r = def.isOn(obj || {}, read);
        return r == null ? null : !!r;   // 插件返回 null/undefined = 我不判定，继续往下兜底
      } catch (e) {
        console.warn('[plugins] isOn 判定失败:', typeOrKind, e);
      }
    }
    return null;
  },

  /* ---------------- 卡片声明 ----------------
   * 插件在 register 顶层写 cards(ctx) → 返回**数组**（schema 见 engine/cards.js 头部）：
   *   [ {…} ]                    single：只有一个控件，容器层与其它插件的单元素一起平铺
   *   [ [{…}], [{…},{…}] ]       group：二维数组，每个子数组一行，columns 决定占列
   * 控件只声明「type / key / attr / action / param / …」，不写 UI、不写实体 id。
   * 引擎（window.CardEngine）负责 type→组件、action→call_service 与排版。
   * 约定：必须**同步**返回；返回 Promise / 抛异常视为「cards 无效」，按未声明处理。
   * 不实现 cards()（或无效）时：若插件可点击（clickSpec 非 null）由引擎兜底一张
   * 单元素 switch 卡（点击复用插件 click，见 CardEngine.defaultToggleCard）；
   * 纯展示类型（无可点）仍不出卡，由 useCards 过滤掉。 */
  cardsOf(typeOrKind, styleId, obj) {
    const def = this.defFor(typeOrKind, styleId);
    if (!def || typeof def.cards !== 'function') return null;
    const style = this.styleOf(typeOrKind, styleId);
    try {
      const r = def.cards({
        type: def.type || typeOrKind,
        obj: obj || {},
        style: (style || {}).sid,
        options: this.styleOptionsOf(style, obj),
        entityId: (obj || {}).entityId,
        getState: (eid) => ((typeof HA !== 'undefined' && HA && HA.getState) ? HA.getState(eid) : null),
        isOn: (eid) => ((typeof HA !== 'undefined' && HA && HA.isOn) ? !!HA.isOn(eid) : false),
      });
      if (!r || typeof r !== 'object' || typeof r.then === 'function') return null;
      return r;
    } catch (e) {
      console.warn('[plugin:' + def.id + '] cards 出错', e);
      return null;
    }
  },

  /* 设备 2D 模型的统一调色板: 状态/选中视觉全部由抽象层接管，插件 plan2d 只画中性线稿模型。
   *   st  { sel, on, hasState }
   * 返回:
   *   fill    状态填充色: 开=#fdeecb(暖琥珀) / 关=#fff —— **填在线稿封闭形状内部**（贴合线框，
   *           透明角落不着色），没有封闭形状的符号（灯带/窗帘）画一条贴合的圆角底条
   *   ink     描边主色: 正常=中灰 / 未连接=红（选中态由抽象层画蓝色虚线圈，不经 ink）
   *   accent  固定中性浅灰（活动部件）
   *   accent2 固定中性中灰（感应波/栅条/气流等次级部件）
   *   lw      固定 1.6（选中强调由虚线圈承担，线宽不变）
   * p.sel / p.on / p.hasState 仍会传入，插件只在「结构」上用（如某细节画不画），不再管颜色。 */
  devicePalette(st) {
    const on = !!st.on, has = st.hasState !== false;
    return {
      fill: on ? '#fdeecb' : '#fff',
      ink: has ? '#6b7280' : '#d94f4f',
      accent: '#c3cad6',
      accent2: '#9aa3b2',
      lw: 1.6,
    };
  },

  /* 设备的 2D 模型（平面简笔）: 与门窗一样交给插件自绘（def.plan2d(c, p)），编辑器只保留兜底。
   * 注意区别: 门窗插件有宽度属性（编辑器传 L = w*ppm，符号沿墙展开），
   * 设备是「点状物」没有宽度，插件按尺寸(米) × p.ppm 画自己的图形。
   *   c  CanvasRenderingContext2D，已 translate 到模型锚点并按水平旋转 rotate（不要自己再变换；
   *      门/窗则已 translate 到洞口中心、rotate 到墙方向）
   *   p  { sel: 是否选中, on: 是否开启（统一判定链 HA.deviceIsOn）, hasState: 是否连上实体,
   *        ppm: 像素/米（设备）/ L: 洞宽像素（门/窗）, type: 设备类型或 door/window,
   *        style: 造型内部 id, options: 造型条目参数（合并默认值）,
   *        entityId: 绑定实体 id, state: 绑定实体状态对象, obj: 放置数据(含拓展实体字段),
   *        getState: (entityId) => 状态对象|null —— 查任意/拓展实体状态,
   *        fill / ink / accent / accent2 / lw: 抽象层算好的调色板（见 devicePalette）}
   *   插件只画中性线稿：状态色用 p.fill 填进封闭形状内部，选中圈/描边强调由编辑器负责；
   *   不要再铺整圆背景，也不要画随机装饰（每次重绘会闪）。
   * 返回 (c, p) => 包围半径(像素)或 void（门/窗符号无包围圈）；插件没写 plan2d 时返回 null。
   * styleId 传实例的 obj.style：同 type 多插件时，2D 符号取「当前样式所属插件」那一份 */
  devicePlan(type, styleId) {
    const def = this.defFor(type, styleId);
    const fn = def && def.plan2d;
    if (!fn) return null;
    const style = this.styleOf(type, styleId);
    const sid = (style || {}).sid;
    return (c, p) => {
      try {
        /* style: 造型内部 id；options: 造型条目参数合并默认值（p.obj.styleOpts），2D 符号据此画差异 */
        return fn(c, planKit(c, Object.assign({ style: sid, type, options: this.styleOptionsOf(style, p.obj) }, p)));
      } catch (e) { console.warn('[plugins] plan2d 绘制失败:', type, sid, e); return null; }
    };
  },

  /* ---------------- 背景插件（kind: 'background'） ----------------
   * 背景 = 房屋外围的地面。**统一返回 3D 模型**: apply(ctx) → { group: THREE.Group }。
   * 不存在「平面 / canvas」两种模式 —— 扁平背景只是「比较扁的 3D 模型」:
   *   - 扁平地面: g.add(ctx.plane(画布|贴图))  ← 把画好的整图贴到 120m 平面网格上（最常用）
   *     是否平铺、颗粒密度等参数都在画图时自己消化，引擎不做任何 UV 假设
   *   - 立体造型: 在同一个 group 里再放起伏地形 / 草丛 / 石头等体块（参考草原插件）
   * 静态 / 动态由插件声明：
   *   refresh: 0 / 缺省  → 静态，只在切换时画一次（零每帧开销）
   *   refresh: 1..30     → 每秒回调 update(t, api) 这么多次（水面波动 / 落叶 / 云影）
   * ctx = { THREE, size, house, safe, houseY, options, refresh, plane(画布|贴图, 尺寸M?, hole?), planeSize }
   *   house: 背景坐标系里的房屋包围盒 { minX,maxX,minY,maxY,w,d,cx,cy,y,h,topY,floors,hash }
   *          y = 房屋地板高度（样式参数 houseY，可为负）、h = 房屋实体高、topY = y+h；
   *          三者只是高度信息，不改变任何水平方向的字段或判定。
   *          ⚠ 坐标系原点 = **背景中心**（不是房屋中心）：房屋可能偏在一边，
   *          cx/cy 就是偏移量（米），0/0 = 房屋正落在背景中心。
   *          画布/平面都要按它摆：canvas 中心 ↔ 背景中心，房屋画在 (cx, cy)
   *   safe : 安全边界 { inner, x0,x1,y0,y1, forbidden(x,z) }
   *          同样在背景坐标系里算（房屋外扩 1.5m = 禁放区）；外界不在这里 ——
   *          撒点用 forbidden() 排除房屋后，自己钳制在地面矩形内（|x|、|z| < planeSize/2 - margin）
   *   plane(): 引擎组装好的地面网格（默认 120m、中心对准背景中心、y=-0.05），add 进 group 即用。
   *           第三参 hole={x0,x1,z0,z1} 可挖矩形洞（低洼时地面会盖住房子），四块共享同一贴图。
   *   houseY: 与 ctx.options.houseY / ctx.house.y 同一个值（米，可为负）；引擎据此把整栋房屋
   *           抬到 y=houseY（设备/家具高度仍相对房屋），插件据此画脚下平台或挖下沉庭院。
   *   safe 新增 houseY/baseY/houseH/topY 四个纯数值；forbidden 的 2D 水平判定不变。
   * update(t, api) 的 api = { group, mesh, size }；动态改图请插件自己持有 CanvasTexture，
   *   改完直接 tex.needsUpdate = true（引擎不提供贴图回写通道）
   * def 顶层 fields / onData 是**插件级**契约（与 studio 的 proj.fields 同口径）：绑定值存
   *   settings.backgroundFields['<插件id>']，同一插件的所有 styles 共用一份，切样式不丢绑定；
   *   背景参数 options 仍按 '<插件id>:<样式id>' 存（各样式默认值可能不同）。
   * → 每个字段的含义、坐标换算、可复制示例见 assets/plugins/background/plugin.js 头部注释
 * 切换楼层 / 房屋尺寸变化 / 改层高 / 换背景 / 改位置参数时引擎自动重放背景
 * （见 view3d.build 的 bgKeyOf；重放失败会保留旧指纹，下次重建自动重试），
 * 插件不需要感知重建时机，但「按房屋尺寸摆的几何体」必须在 apply() 里现算 house.w/d。
 */

  bgAnim: null,     // 当前动态背景的运行记录 { id, hz, interval, acc, t, fn, api, errs }
  bgOptions: {},    // 背景参数值: { '<插件id>:<背景id>': { key: value } }（按样式独立，各样式默认值可能不同；app 注入 project.settings.backgroundOptions 的引用）
  bgFields: {},     // 背景实体绑定: { '<插件id>': { 字段key: entityId } } —— 同一插件的所有样式共用一份（app 注入 project.settings.backgroundFields 的引用）
  bgData: null,     // 当前 onData 运行记录 { id, fn, fields, api, snap, errs }

  /* 全部背景（带插件前缀；条目聚合与设备/门窗样式共用 prefixItem） */
  backgrounds() {
    const out = [];
    this.defs.forEach((def) => {
      if (def.kind !== 'background') return;
      (def.styles || []).forEach((b) => {
        if (!b || !b.id) return;
        out.push(Object.assign(this.prefixItem(def, b), {
          group: def.name || def.id,
          icon: b.icon || '🖼',
          hz: this.refreshOf(b),
          /* def 顶层契约桥接到聚合条目（prefixItem 只展开 style 条目，顶层字段到不了这里）:
           *   fields → 属性面板渲染「实体绑定」区；onData → 引擎的实体数据通道。
           * 顶层优先于条目同名键，避免插件把数据回调误写进 styles[].apply 的返回值里。 */
          fields: Array.isArray(def.fields) ? def.fields : [],
          onData: typeof def.onData === 'function' ? def.onData : null,
        }));
      });
    });
    return out;
  },

  /* 刷新率: 声明 refresh（Hz）；0/非法 = 静态。上限 30，避免插件把主线程写爆 */
  refreshOf(item) {
    const n = Number(item && item.refresh);
    if (!isFinite(n) || n <= 0) return 0;
    return Math.max(1, Math.min(30, Math.round(n)));
  },

  /* 安全边界: 房屋占地外扩 inner(m) 为禁放区（forbidden）；不设外圈半径/allowed ——
   * 旧版「距房屋中心 45m 圆」与地面矩形（planeSize 随偏移自适应放大）脱节，
   * 偏移大时圆会伸出地面、平面放大时又偏小。外界交给插件用 ctx.planeSize 钳制。
   * 传进来的 house 已经在「背景坐标系」里（cx/cy = 房屋相对背景中心的偏移），
   * 所以禁放矩形自动跟着偏移走。
   * ⚠ 水平方向（x/z）的字段与 forbidden 判定恒为 2D，不随高度变化 —— 新增的
   *   houseY / houseH / topY 只是给插件的**高度信息**（纯数值，米）。房屋悬空时想往
   *   房子底下画支撑柱 / 洞穴，由插件自己比较 y < houseY 并主动避开 forbidden(x,z)。 */
  safeZone(house) {
    const inner = 1.5;
    const x0 = house.minX - inner, x1 = house.maxX + inner;
    const y0 = house.minY - inner, y1 = house.maxY + inner;
    const baseY = Number(house.y) || 0;
    const houseH = Number(house.h) || 0;
    return {
      inner, x0, x1, y0, y1,
      /* 高度信息（只加数据，不加判定）：baseY = 房屋地板，houseH = 房屋实体高，topY = 屋顶 */
      houseY: baseY, baseY, houseH, topY: baseY + houseH,
      /* 是否落在禁放区（房屋占地 + 走廊）——签名与逻辑保持 2D 不变。
       * 可布置边界 = !forbidden(x,z) 且 |x|、|z| < ctx.planeSize/2 - margin（插件自己钳） */
      forbidden(x, zz) { return x > x0 && x < x1 && zz > y0 && zz < y1; },
    };
  },

  /* 按插件分组（面板直接渲染: [{ plugin, name, custom, items:[...] }]）
   * custom 随 def 透传到分组：同一插件下所有样式的 custom 一致，「自定义」角标
   * 只需在分组标题（插件名）右边显示一次，不必在每个样式按钮里重复。 */
  backgroundGroups() {
    const map = new Map();
    this.backgrounds().forEach((b) => {
      if (!map.has(b.plugin)) {
        map.set(b.plugin, { plugin: b.plugin, name: b.group, custom: !!b.custom, items: [] });
      }
      map.get(b.plugin).items.push(b);
    });
    return Array.from(map.values());
  },

  /* 背景聚合 id 归一化: 早期插件目录/注册 id 为 backdrop_ground，已更名为 background；
   * 旧项目里存的 'backdrop_ground:grass' 自动映射到 'background:grass'，参数键同步迁移。 */
  migrateBgId(id) { return migrateBgStyleId(id); },   // 映射唯一出处 model/bgId.js（审计 2.9）

  /* 背景实体绑定的存储键 = **插件 id**，不是 '<插件id>:<样式id>'。
   * 字段是插件顶层 def.fields 声明的（studio 里同样是 proj.fields 插件级），
   * 所以同一插件下切换石板 / 木栈道 / 草原… 共用同一份绑定，切样式不丢实体。
   * 背景参数 bgOptions 不同：它按样式声明、各样式默认值不同，仍按样式 id 存。 */
  bgFieldKey(id) {
    const key = this.migrateBgId(id);
    if (typeof key !== 'string' || !key) return '';
    const i = key.indexOf(':');
    return i < 0 ? key : key.slice(0, i);
  },

  /* 取某个背景当前生效的绑定：插件级优先；老存档 / 未迁移的运行时里可能还留着
   * '<插件id>:<样式id>' 的分样式键，这里做一次只读兜底（插件级键存在时即使为空也优先，
   * 否则会把用户刚解绑的实体又「复活」）。写入一律走 bgFieldKey，不再产生分样式键。 */
  bgBindings(id) {
    const bag = this.bgFields || {};
    const pk = this.bgFieldKey(id);
    if (pk && Object.prototype.hasOwnProperty.call(bag, pk)) return bag[pk] || {};
    const legacy = this.migrateBgId(id);
    return (legacy !== pk && bag[legacy] && typeof bag[legacy] === 'object') ? bag[legacy] : {};
  },

  /* 就地迁移项目设置（settings.background / settings.backgroundOptions 的键） */
  migrateProjectBg(settings) {
    if (!settings || typeof settings !== 'object') return;
    if (settings.background) settings.background = this.migrateBgId(settings.background);
    const remapKeys = (bag, merge) => {
      if (!bag || typeof bag !== 'object') return;
      Object.keys(bag).forEach((k) => {
        const nk = this.migrateBgId(k);
        if (nk === k) return;
        bag[nk] = merge ? Object.assign({}, bag[k], bag[nk] || {}) : bag[k];
        delete bag[k];
      });
    };
    remapKeys(settings.backgroundOptions, true);   // 新键已有的值优先
    remapKeys(settings.backgroundFields, true);    // 实体绑定按同一套背景 id 迁移
    this.consolidateBgFields(settings);            // 再按插件合并旧的分样式绑定
  },

  /* 老数据里 backgroundFields 按样式存（'background:grass' / 'background:stone'…），
   * 现统一成一个插件键 'background'。当前选中样式的绑定优先保留，避免多样式
   * 对同一字段绑了不同实体时随机取到一个；已经存在插件级键时以它为准，直接丢弃旧键。
   * 幂等：合并后所有键都没有 ':'，再跑一次不会有任何变化。 */
  consolidateBgFields(settings) {
    const bag = settings && settings.backgroundFields;
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return;
    const authoritative = new Set(Object.keys(bag));
    const legacy = Object.keys(bag).filter((k) => {
      const pk = this.bgFieldKey(k);
      return pk && pk !== k;
    });
    /* 当前选中的样式排最前（它的绑定就是用户眼前看到的那份） */
    const cur = settings && settings.background;
    legacy.sort((a, b) => (a === cur ? -1 : b === cur ? 1 : 0));
    legacy.forEach((k) => {
      const pk = this.bgFieldKey(k);
      /* 插件级键本来就在（新版写过）→ 它是权威值，旧的分样式键直接丢弃，
       * 不把用户已经解绑的实体又合并回来。 */
      if (!authoritative.has(pk)) {
        if (!bag[pk] || typeof bag[pk] !== 'object' || Array.isArray(bag[pk])) bag[pk] = {};
        const dst = bag[pk];
        const src = bag[k];
        if (src && typeof src === 'object' && !Array.isArray(src)) {
          /* 先写的不被覆盖（当前样式优先）：同一字段在不同样式绑了不同实体时取眼前那份 */
          Object.keys(src).forEach((f) => {
            if (src[f] != null && src[f] !== '' && (dst[f] == null || dst[f] === '')) dst[f] = src[f];
          });
        }
      }
      delete bag[k];
    });
  },

  backgroundOf(id) {
    if (!id) return null;
    const key = this.migrateBgId(id);
    return this.backgrounds().find((b) => b.id === key) || null;
  },

  /* 某个背景的参数定义（属性面板据此渲染控件） */
  optionsSchema(id) {
    const bd = this.backgroundOf(id);
    return (bd && bd.options) || [];
  },

  /* 参数当前值 = 插件声明的默认值 + 已保存值的合并（与造型条目参数共用 mergeOptions） */
  optionsOf(bd) {
    const saved = (this.bgOptions && this.bgOptions[bd.id]) || {};
    return this.mergeOptions(bd && bd.options, saved);
  },

  /* 应用背景: 只换地面；找不到插件/背景 → 回退默认地面（网格）。返回是否命中插件背景。
   * apply 只接受一种成品: { group }（扁平背景 = group 里放 ctx.plane(整图)）。
   * 没有 group 视为插件没画好，直接清空背景并返回 false。 */
  applyBackground(id, view3d) {
    const v3 = view3d || window.View3D || null;
    this.stopBackground();                       // 先停旧动画，避免它继续写已释放的贴图
    if (!v3 || !v3.scene) return false;

    const clearAll = () => {
      if (v3.clearBackdrop) v3.clearBackdrop();
      if (v3.setGridVisible) v3.setGridVisible(true);
      if (v3.setHouseY) v3.setHouseY(0);        // 回到默认地面：房屋落回 y=0
    };

    if (!id) { v3.bgId = ''; clearAll(); return false; }
    const bd = this.backgroundOf(id);
    if (!bd) { v3.bgId = ''; clearAll(); return false; }
    v3.bgId = bd.id;   // 记住当前背景（已归一化）: 房屋尺寸变化时 view3d.build 会据此重放
    /* def 顶层的数据通道：fields 是「绑定哪些实体」的声明，onData 是「数据变了怎么画」的回调 */
    const dataFn = typeof bd.onData === 'function' ? bd.onData : null;
    const dataFields = Array.isArray(bd.fields) ? bd.fields.filter((f) => f && f.key) : [];

    /* 真实房屋包围盒（世界坐标）。背景自己在「背景坐标系」里画，房屋可以不在画面中心，
     * 所以下面要把它换算到背景坐标系（原点 = 背景中心），换算量就是偏移参数。 */
    const real = v3.houseBounds ? v3.houseBounds() : null;

    /* 背景「位置参数」（三个引擎保留键，米）：offsetX / offsetZ 是水平偏移，
     * houseY = 房屋地板相对背景基准面 y=0 的高度（正=悬空/山上，负=低洼/下沉）。
     * 三者同属 styles[].options；houseY 同时驱动引擎抬升整栋房屋、插件画脚下地形。 */
    const bgOpts = this.optionsOf(bd);
    const clampOff = (v) => Math.max(-60, Math.min(60, Number(v) || 0));
    const clampH = (v) => Math.max(-10, Math.min(30, Number(v) || 0));
    const offX = clampOff(bgOpts.offsetX);
    const offZ = clampOff(bgOpts.offsetZ);
    let H = clampH(bgOpts.houseY);           // 权威源：用户保存值 > styles[].options[].def
    const houseH = (real && Number(real.h)) || DEFAULT_FLOOR_H;   // 房屋实体高度（当前楼层层高）

    /* house：背景坐标系里的房屋（cx/cy = 偏移量，不再是「世界中心」）。
     * y/h/topY 是新增的高度信息，与 ctx.options.houseY、safe 的 baseY/topY 同源；
     * 水平字段一字未动。 */
    const house = real ? {
      minX: real.minX - real.cx + offX, maxX: real.maxX - real.cx + offX,
      minY: real.minY - real.cy + offZ, maxY: real.maxY - real.cy + offZ,
      w: real.w, d: real.d,
      cx: offX, cy: offZ,
      y: H, h: houseH, topY: H + houseH,
      floors: real.floors,
      hash: real.hash,
    } : null;

    /* 平面默认边长：至少 120m；偏移把房子推到边缘时才自动放大，保证房屋整块踩在地面上 */
    const needHalf = house
      ? Math.max(Math.abs(offX) + house.w / 2, Math.abs(offZ) + house.d / 2) + 4
      : 0;
    const planeM = Math.max(120, needHalf * 2);

    /* ctx: 引擎把「房屋尺寸 + 安全边界 + 用户参数 + 地面网格工厂」交给插件，
     * 插件不需要自己测尺寸、摆平面，也不需要感知"何时该重建" */
    const mkPlane = (src, sizeM, hole) => {
      const T = THREE;
      const tex = (src && src.isTexture) ? src : new T.CanvasTexture(src);
      if (v3.renderer && v3.renderer.capabilities) {
        tex.anisotropy = Math.min(4, v3.renderer.capabilities.getMaxAnisotropy());
      }
      tex.needsUpdate = true;
      const m = sizeM || planeM;
      const mat = () => new T.MeshLambertMaterial({ map: tex });
      /* 低洼（houseY < 0）时整张地面会横穿房屋：插件可选传一个矩形洞
       * { x0, x1, z0, z1 }（背景坐标系，米），引擎用「回」字形四块平面拼出带洞地面，
       * 四块共享同一张贴图、按整图 UV 取样。挖不挖洞、坑壁画什么都交给插件；
       * 不传 hole 时行为与原来完全一致（单个 120m 平面网格）。 */
      if (hole && isFinite(hole.x0) && isFinite(hole.x1) && isFinite(hole.z0) && isFinite(hole.z1)) {
        const half = m / 2;
        const cl = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v)));
        const hx0 = cl(Math.min(hole.x0, hole.x1), -half, half);
        const hx1 = cl(Math.max(hole.x0, hole.x1), -half, half);
        const hz0 = cl(Math.min(hole.z0, hole.z1), -half, half);
        const hz1 = cl(Math.max(hole.z0, hole.z1), -half, half);
        const g = new T.Group();
        g.name = 'background:plane-hole';
        [[-half, half, -half, hz0], [-half, half, hz1, half],
          [-half, hx0, hz0, hz1], [hx1, half, hz0, hz1]].forEach(([a, b, c, d]) => {
          if (b - a <= 0.001 || d - c <= 0.001) return;
          const geo = new T.PlaneGeometry(b - a, d - c);
          const pos = geo.attributes.position, uv = geo.attributes.uv;
          for (let i = 0; i < pos.count; i++) {
            const wx = (a + b) / 2 + pos.getX(i);
            const wz = (c + d) / 2 - pos.getY(i);   // rotation.x=-PI/2: 局部 +y → 世界 -z
            uv.setXY(i, (wx + half) / m, (half - wz) / m);
          }
          uv.needsUpdate = true;
          const piece = new T.Mesh(geo, mat());
          piece.rotation.x = -Math.PI / 2;
          piece.position.set((a + b) / 2, -0.05, (c + d) / 2);
          g.add(piece);
        });
        return g;
      }
      const mesh = new T.Mesh(new T.PlaneGeometry(m, m), mat());
      mesh.rotation.x = -Math.PI / 2;
      /* 平面中心 = 背景中心（原点），不是房屋中心：房屋按 house.cx/cy 偏到一边 */
      mesh.position.set(0, -0.05, 0);   // 压到地板下方一点，避免 z-fighting
      return mesh;
    };
    const ctx = {
      THREE: THREE, size: 512, house,
      safe: house ? this.safeZone(house) : null,
      options: bgOpts,
      houseY: H,          // 与 ctx.options.houseY / ctx.house.y 同一个值，插件随手可取
      refresh: this.refreshOf(bd),
      plane: mkPlane,
      planeSize: planeM,   // 默认平面边长（米）：画布 ↔ 米 的换算用得上
    };

    let out = null;
    try {
      out = (typeof bd.apply === 'function' ? bd.apply(ctx) : bd) || {};
    } catch (e) {
      console.warn('[PluginEngine] 背景插件执行失败:', bd.id, e);
      clearAll();
      return false;
    }

    /* 刷新率: 条目声明优先，apply 返回值可覆盖；0 = 静态 */
    const hz = this.refreshOf(out.refresh != null ? out : bd);
    const upd = typeof out.update === 'function' ? out.update : null;

    /* 挂载: 统一 3D 模型 —— apply 必须返回 { group, update? }（扁平背景也是一个平面网格的 group） */
    if (!out.group) { clearAll(); return false; }

    /* 兜底：样式完全没声明 houseY 参数、但 apply 返回了 houseY 时，回填 ctx / house / safe
     * 的高度数值，保证 update / onData 与引擎抬升读到同一个 H。
     * 只要声明了参数，就以参数为准（ctx 在 apply 之前构造，返回值不能反过来覆盖用户滑杆）。 */
    const declaredH = (bd.options || []).some((o) => o && o.key === 'houseY');
    if (!declaredH && out.houseY != null && isFinite(Number(out.houseY))) {
      H = clampH(out.houseY);
      bgOpts.houseY = H;
      ctx.houseY = H;
      if (house) { house.y = H; house.topY = H + houseH; }
      if (ctx.safe) {
        ctx.safe.houseY = H; ctx.safe.baseY = H;
        ctx.safe.houseH = houseH; ctx.safe.topY = H + houseH;
      }
    }

    /* onData 专属子树：顶层数据通道只负责这部分元素（太阳 / 雨 / 天气牌…），
     * 与 styles[].apply 的时间通道 update(t, api) 物理隔离、各管各的子树。
     * 它挂在背景 group 下，重放时随 group 一起销毁重建 —— 插件不必缓存模块级引用，
     * 也就不会把元素写到已释放对象上。静态背景（refresh:0）同样会建。 */
    let overlay = null;
    if (dataFn && dataFields.length && THREE) {
      overlay = new THREE.Group();
      overlay.name = 'onData-overlay';
      out.group.add(overlay);
    }

    /* 落位：group 的局部原点 = 背景中心，摆到世界里的「房屋中心 − 偏移」处。
     * 于是世界里的房屋纹丝不动，背景整体绕着它偏 —— 等价于「房屋偏离背景中心」。
     * 方向沿用统一手感（往右拖 = 背景往左/上）：
     * offsetX +西 = 屏幕左，offsetZ +北 = 屏幕上（内部换算到 three.js +X=东 / +Z=南）。 */
    const base = real || { cx: 0, cy: 0 };
    out.group.position.set(base.cx - offX, 0, base.cy - offZ);

    const handle = v3.setBackdrop(out.group);
    if (!handle) return false;

    /* 房屋整体抬升到 H：设备 / 家具 / 门窗都是 root 的子节点，高度继续相对房屋，
     * 实例数据（d.z / obj.z / project.json）完全不写 H。背景 group 的 y 仍是 0 —— 山脚、
     * 河流、稻田留在基准面，插件自己在 y=H 画平台；H<0 时用上面的带洞地面挖出下沉庭院。
     * 走引擎 setter（审计 3.5：不再直写 root.position.y —— View3D.setHouseY 是唯一入口）。 */
    if (typeof v3.setHouseY === 'function') v3.setHouseY(H);

    /* 两个通道共用一份只读 api（数据通道多一个 overlayGroup） */
    const api = {
      group: handle.group || out.group || null,
      mesh: handle.mesh || null,
      size: out.size || 512,
      overlayGroup: overlay,
      options: bgOpts,
      ctx,
    };
    if (upd && hz > 0) this._startBackground(bd.id, hz, upd, api);
    if (dataFn && dataFields.length) this._startBackgroundData(bd.id, dataFn, dataFields, api, true);
    return true;
  },

  /* ---------------- 动态背景（refresh > 0 才会走到这里） ---------------- */
  /* api 由 applyBackground 统一构造（时间通道与数据通道共用一份只读引用） */
  _startBackground(id, hz, fn, api) {
    const rec = { id, hz, interval: 1 / hz, next: 1 / hz, t: 0, fn, api, errs: 0 };
    this.bgAnim = rec;
    try { fn(0, api); } catch (e) { this._bgFail(rec, e); }   // 立刻画一帧，避免首帧空白
    return rec;
  },

  /* ---------------- 背景实体数据通道（def 顶层 onData） ----------------
   * 与设备类「每实例 obj[key] + 实例级 update()」不同：背景是单实例、按场景重放，
   * 所以只在插件定义顶层订阅一次。HA 事件不一定带实体 id（batch 只说"有变化"），
   * 引擎对所有绑定字段做一次值快照对比，变了才回调 —— 顺带解决去重和「任意实体」通用性。
   * 没有 fields / onData 的老插件完全走原路径，零改动兼容。 */
  _startBackgroundData(id, fn, fields, api, initial) {
    const rec = { id, fn, fields, api, snap: null, errs: 0 };
    this.bgData = rec;
    if (initial) this.notifyBackgroundData(true);   // 首帧补一次（此时 HA 可能还没连上）
    return rec;
  },

  /* HA change / 首帧 / 用户改绑定时调用。force=true 跳过快照对比（全量快照、换绑定）。 */
  notifyBackgroundData(force) {
    const rec = this.bgData;
    if (!rec || typeof rec.fn !== 'function') return;
    /* 绑定按插件 id 存（rec.id = '<插件id>:<样式id>'，bgFieldKey 取冒号前那段），
     * 所以同一插件切样式后 onData 读到的仍是刚才绑的实体。 */
    const binds = this.bgBindings(rec.id);
    const A = window.HA;
    const vals = {};
    let sig = '';
    (rec.fields || []).forEach((f) => {
      const eid = String(binds[f.key] || '').trim();
      const st = eid && A && typeof A.getState === 'function' ? A.getState(eid) : null;
      /* 未绑定 / 实体状态还没推过来 → null，插件自己写回退值（首屏很常见） */
      const v = st ? { entity_id: eid, state: st.state, attributes: st.attributes || {} } : null;
      vals[f.key] = v;
      sig += '|' + f.key + '=' + (v ? JSON.stringify([v.state, v.attributes]) : '-');
    });
    if (!force && sig === rec.snap) return;
    rec.snap = sig;
    try { rec.fn(vals, rec.api); }
    catch (e) {
      rec.errs++;
      if (rec.errs === 1) console.warn('[PluginEngine] 背景 onData 出错:', rec.id, e);
    }
  },

  stopBackground() { this.bgAnim = null; this.bgData = null; },

  /* 由 view3d.startLoop → tick 每帧驱动，按各自刷新率节流；静态背景不进这里，零开销。
   * 用「下一次触发时刻」而不是累加器：60fps 下跑 10Hz 不会因为浮点漂移少触发。 */
  tickBackground(dt) {
    const a = this.bgAnim;
    if (!a) return;
    const d = Math.min(0.25, Math.max(0, dt || 0));   // 切回标签页时的长 dt 不追帧
    a.t += d;
    if (a.t < a.next) return;
    const steps = Math.floor((a.t - a.next) / a.interval) + 1;
    // 掉帧（steps 偏大）时只补一次并对齐到下一个间隔，避免连续补帧雪崩
    a.next = steps > 2 ? a.t + a.interval : a.next + steps * a.interval;
    try { a.fn(a.t, a.api); } catch (e) { this._bgFail(a, e); }
  },

  _bgFail(a, e) {
    a.errs++;
    if (a.errs === 1) console.warn('[PluginEngine] 背景刷新出错:', a.id, e);
    if (a.errs >= 3) { console.warn('[PluginEngine] 背景连续出错，已停止刷新:', a.id); this.bgAnim = null; }
  },

  /* ---------------- 点击控制规格 ----------------
   * 插件可在注册对象里声明 click（只描述「点下去发什么」，不做开/合判定）:
   *   click: {
   *     on:  'turn_on' | { service: 'media_play', domain: 'media_player' },
   *     off: 'turn_off',
   *     label: '播放 / 暂停',        // 可选: 属性面板勾选文案
   *     defaultOn: false            // 可选: 未勾选时是否默认可点击（默认 true）
   *   }
   * 「当前是不是开着」由插件顶层的 isOn(obj, get) 判定（见 PluginEngine.isOnOf）。
   * 未声明 click 时按 type 取内置默认（灯/开关/风扇/窗帘 toggle，热水器/空调 turn_on/off）。
   * 门/窗（type:'door'/'window'）同样可声明 click（如车库门卷帘 open_cover/close_cover），
   * 参数与设备完全同构；贴墙类型没有内置默认 —— 未声明即不可点击。
   * 返回 null 表示该类型不支持点击控制（如纯展示设备）。
   */
  CLICK_DEFAULTS: {
    light:        { on: 'toggle', off: 'toggle', label: '开 / 关' },
    switch:       { on: 'toggle', off: 'toggle', label: '开 / 关' },
    fan:          { on: 'toggle', off: 'toggle', label: '开 / 关' },
    cover:        { on: 'toggle', off: 'toggle', label: '开 / 关' },
    water_heater: { on: 'turn_on', off: 'turn_off', label: '开 / 关' },
    climate:      { on: 'turn_on', off: 'turn_off', label: '开 / 关' },
  },

  /* 点击规格: 插件注册的 click 优先，其次内置默认。
   * on/off 既可以是服务名字符串，也可以是自定义函数（高级用法，带参数 / 多步 / 条件动作）:
   *   on(obj, api) — obj 是实例数据，api = { call(dom,svc,data), get(eid), toast(msg), obj }
   * 方向判定（当前开着发 off、关着发 on）仍由引擎按顶层 isOn 统一驱动，函数只决定「怎么做」。
   * styleId 传设备 obj.style —— 同 type 多插件时按「当前样式所属插件」的 click 声明走 */
  clickSpec(type, styleId) {
    const def = this.defFor(type, styleId);
    const raw = (def && def.click) || this.CLICK_DEFAULTS[type];
    if (!raw) return null;
    const svc = (v, fb) => (typeof v === 'function' ? v : typeof v === 'string' ? v : (v && v.service) || fb);
    const declaredDomain = (v) => (v && typeof v === 'object' && v.domain) || '';
    /* 非 HA 实体域类型（门/窗/家具）不是 HA 域：domain 不回退 def.type，留给调用方按绑定实体
     * 前缀推导；插件在 click 里显式声明的 domain 仍然尊重。
     * 家具与门窗同理：CLICK_DEFAULTS 不含 furniture ⇒ 插件不声明 click 时 clickSpec 返回 null，
     * 即「默认不可点」，不会误发 furniture.* 服务。 */
    const nonDomain = type === 'door' || type === 'window' || type === 'furniture';
    const declared = declaredDomain(raw.on) || declaredDomain(raw.off);
    return {
      /* domain 有两个来源，发服务时必须区别对待（见 HA.toggle）:
       *   declared=true  → 插件在 click.on/off 里显式写了 domain（如 media_play→media_player），
       *                    必须尊重，即使绑定实体是别的域；
       *   declared=false → domain 只是框架从 def.type/type 回退出的「同类默认」，绑定实体域
       *                    不同（灯绑到 switch.*）时应让位给实体域。 */
      domainDeclared: !!declared,
      domain: declared || (nonDomain ? '' : ((def && def.type) || type)),
      on: svc(raw.on, 'toggle'),
      off: svc(raw.off, 'toggle'),
      label: raw.label || '开 / 关',
      feedback: raw.feedback === true,   // 无可见状态变化的动作（如刷新读数）执行后弹提示
      defaultOn: raw.defaultOn !== false,
    };
  },

  /* 实例级「能不能点」判定（引擎内唯一口径）。在 clickSpec（插件声明）之上叠加实例
   * 的覆盖字段：
   *   · d.click === false → 永远不可点；
   *   · d.click === true  → 强制可点（插件没声明 click 也认，配合 clickSvc 用）；
   *   · d.clickSvc        → 实例选了 HA 标准动作：只有 click === true 时保留 spec
   *                         （面板 setDevClickSvc 写入时必然同时置 click = true）；
   *   · 其余              → 插件声明了 click 且 defaultOn !== false 才可点。
   * 使用点: view3d 的标签 clickable / toggleDevice 门控、SelectionInspector 的
   * 「启用点击」勾选框、设备卡片标题右侧的电源开关（CardPowerToggle）—— 四处必须同一结论，
   * 改这里一处。注意 defaultOn:false 会让 instanceClickSpec 返回 null，
   * 即「3D 不可点」与「标题无电源开关」同时生效（见 PLUGIN-DEV.md §2.3）。 */
  instanceClickSpec(d, typeOrKind) {
    const type = typeOrKind || devTypeOf(d);
    if (d.click === false) return null;
    const spec = this.clickSpec(type, d.style);
    if (d.clickSvc) return d.click === true ? (spec || {}) : null;
    if (!spec) return null;
    if (d.click === true) return spec;
    return spec.defaultOn === false ? null : spec;
  },

  /* ---------------- 实例级点击动作（属性面板下拉，优先级最高） ----------------
   * 全局拉平一张表（不按设备域分流，绝对自由选）：{ on, off, label, feedback }，
   * on 服务名即选项 key。供两个地方共用:
   *   1. 编辑页属性面板「点击动作」下拉选项（SelectionInspector.vue 的 devClickSvcOpts）
   *   2. view3d.toggleDevice 解析实例 d.clickSvc 为实际服务（clickSvcPair）
   * 实例选了 clickSvc 后整体替换插件 click / 内置默认；不选（空值）走默认链路。
   * 发服务的域由绑定实体前缀决定（cover.garage → cover），与选项无关。
   */
  CLICK_ACTIONS: [
    { on: 'turn_on', off: 'turn_off', label: '开 / 关' },
    { on: 'toggle', off: 'toggle', label: '切换' },
    { on: 'open_cover', off: 'close_cover', label: '打开 / 关闭' },
    { on: 'stop_cover', off: 'stop_cover', label: '停止', feedback: true },
    { on: 'media_play', off: 'media_pause', label: '播放 / 暂停' },
    { on: 'volume_up', off: 'volume_down', label: '音量 + / −', feedback: true },
    { on: 'start', off: 'stop', label: '清扫 / 停止' },
    { on: 'return_to_base', off: 'return_to_base', label: '回充', feedback: true },
    { on: 'unlock', off: 'lock', label: '开锁 / 上锁' },
    { on: 'press', off: 'press', label: '按下', feedback: true },
  ],

  /* 下拉选项列表（全局拉平，绝对自由） */
  clickServiceOptions() {
    return this.CLICK_ACTIONS;
  },

  /* 按实例选择的 key（取 on 服务作标识）解析服务对；找不到返回 null（回落默认） */
  clickSvcPair(key) {
    if (!key) return null;
    return this.CLICK_ACTIONS.find((o) => o.on === key) || null;
  },

  /* ---------------- 状态文案 ----------------
   * 插件可声明 stateText(st, obj, get) → 返回标题标签上显示的状态文案（自带单位/百分比/图标），
   * 返回空值则调用方回退到通用规则（on/off + unit）。
   * 文案是各设备的领域知识（空调模式、扫地机状态、音量百分比…），放插件里，
   * 避免 view3d 里堆积按 type 分支的映射表。
   * st  = 主实体状态；obj = 设备/门窗数据（含扩展实体绑定字段）；
   * get = 便捷读取函数 (eid) => state，插件用它把扩展实体的数据拼进文案。
   * styleId 传设备 obj.style —— 同 type 多插件时文案由「当前样式所属插件」出
   */
  labelOf(type, st, obj, get, styleId) {
    const def = this.defFor(type, styleId);
    if (!def || typeof def.stateText !== 'function' || !st) return null;
    const read = typeof get === 'function' ? get : (eid) => (window.HA ? HA.getState(eid) : null);
    try {
      const t = def.stateText(st, obj || {}, read);
      return t || null;
    } catch (e) {
      console.warn('[plugin:' + def.id + '] stateText 出错', e);
      return null;
    }
  },

  /* 插件定义的绑定字段（驱动属性面板 UI）
   * 通用：fields 里的字段一律渲染成实体搜索框（entity-input），
   * 值存在 obj[field.key] 上，引擎据此监听状态并分发 update。
   * 主实体（obj.entityId）由「设备绑定」单独管理，不要重复声明在 fields 里。 */
  fieldsOf(def) { return (def && def.fields) || []; },

  /* 扩展实体读数拼接（供插件 stateText 复用）
   * list: [[fieldKey, (state, num|null) => '有人'|'45W'|''], ...]
   * 未绑定 / 实体不存在 / 格式化返回空 → 跳过；结果形如 ' · 有人 · 320lx' */
  fieldBits(obj, get, list) {
    if (!obj || typeof get !== 'function') return '';
    const parts = [];
    (list || []).forEach(([key, fmt]) => {
      const eid = obj[key];
      if (!eid) return;
      const st = get(eid);
      if (!st) return;
      const n0 = parseFloat(st.state);
      let t = '';
      try { t = fmt(st, isNaN(n0) ? null : n0) || ''; } catch (e) { t = ''; }
      if (t) parts.push(t);
    });
    return parts.length ? ' · ' + parts.join(' · ') : '';
  },

  /* ---------------- 上下文（传给插件 model3d 的能力集） ---------------- */
  _makeCtx(def, obj, view, extra) {
    const T = THREE;   // Three.js 命名空间（插件页面加载时已就绪）
    const self = this;
    const lambertF = (color, opts) => new T.MeshLambertMaterial(Object.assign({ color: new T.Color(color) }, opts || {}));
    /* 光晕/贴面贴图：模块级缓存（makeGlowTex / makeEmitterTex），跨实例共享 */
    const glowTexF = () => makeGlowTex(T);
    /* 贴面发光贴图（与球形光晕 glowTex 分开）：平顶渐变——中心大平台接近满亮，
     * 只在外圈柔和淡出。贴到 Plane/Circle 面光上时，整块发光面均匀发亮而不是
     * 只有一个亮核，方板/圆盘/长条看起来才是「整盏灯在发光」。跨实例共享。 */
    const emitterTexF = () => makeEmitterTex(T);
    /* 灯自身亮度（0..1）：lighting.js 算房间亮度用的也是 attributes.brightness/255，
     * 这里保持同口径，避免「地面亮了、灯还是一样亮」。没有 brightness 的实体按满亮。
     * 引擎自己读，插件 kit.set(on, rgb) 的调用方式不用改。 */
    const lampBrightness = () => {
      const eid = obj && obj.entityId;
      const st = eid && window.HA ? HA.getState(eid) : null;
      const raw = st && st.attributes ? Number(st.attributes.brightness) : NaN;
      if (!Number.isFinite(raw) || raw <= 0) return 1;
      return Math.max(0.08, Math.min(1, raw / 255));
    };
    const ctx = Object.assign({
      THREE: THREE,
      obj,                    // 门窗/设备数据对象（x/y/rot/entityId…）
      view,                   // View3D 引用
      wallH: view.wallH,
      baseUrl: def.base,
      /* 加载插件目录下 models/xx.glb（返回 Promise<scene|null>）
       * URL 带 ?v=<插件 version>：走服务端 immutable 长缓存；升 plugin.json 的
       * version 即可让新 GLB 生效，不必手工清缓存。
       * 注意: 缓存的是原型对象，每次返回 clone —— Three.js 对象只能有一个父节点，
       * 同一插件多实例（如 3 扇门共用 frame.glb）若直接 add 会互相"抢走"模型 */
      glb(file) { return view.loadModel(def.base + file + '?v=' + encodeURIComponent(def.ver || '1')).then((s) => (s ? s.clone(true) : null)); },
      /* 洞口框（门/窗通用）: 优先取插件目录下 models/frame.glb，按洞宽等比缩放
       *   ref     glb 对应的标准洞宽（窗 1.2m / 门 0.9m），L/ref 即缩放系数
       *   fallback(L) 可选，GLB 缺失时用代码盒条兜底；不传则用引擎内置兜底
       *           —— ref ≤ 1m 按门框（通高门套 '#d9d4c8'），否则按窗框（1.5m 居中窗套 '#9aa7b5'），
       *              几何与 door/window 插件原各自实现的兜底一致，插件无需再维护
       * 门框保持标准尺寸：内沿(±0.45×L/0.9)正好等于门宽一半、上梁下沿=洞高，
       * 与洞壁/洞顶共面会波纹——解法是**放大门洞**（见 view3d.js 的 OPENING_GAP），
       * 不是缩门框；缩门框会让门套整体陷进墙里、外沿退到洞壁附近看不见。
       * 返回是否用上了 GLB */
      async frame(g, L, ref, fallback) {
        const proto = await this.glb('models/frame.glb');
        if (proto) { proto.scale.x = L / (ref || 1.2); g.add(proto); return true; }
        if (typeof fallback !== 'function') fallback = frameFallback(this, g, ref || 1.2);
        fallback(L);
        return false;
      },
      /* 几何/材质 helpers */
      lambert(color, opts) { return new T.MeshLambertMaterial(Object.assign({ color: new T.Color(color) }, opts || {})); },
      box(parent, w, h, d, x, y, z, color, opts) {
        const m = new T.Mesh(new T.BoxGeometry(w, h, d), lambertF(color, opts));
        m.position.set(x, y, z);
        parent.add(m);
        return m;
      },
      cyl(parent, rt, rb, h, seg, x, y, z, color, opts) {
        const m = new T.Mesh(new T.CylinderGeometry(rt, rb, h, seg), lambertF(color, opts));
        m.position.set(x, y, z);
        parent.add(m);
        return m;
      },
      sphere(parent, r, x, y, z, color, opts) {
        const m = new T.Mesh(new T.SphereGeometry(r, 16, 10), lambertF(color, opts));
        m.position.set(x, y, z);
        parent.add(m);
        return m;
      },
      /* 径向渐变光晕贴图（共享） */
      glowTexture() { return glowTexF(); },
      /* 发光灯 kit: 灯泡 + 双层光晕 + 点光源 + 方向性聚光（灯具类插件用）
       * set(on, rgb, bright?) 一键切换；bright 不传时引擎自己读实体 brightness，
       * 让 1%~100% 亮度在光晕/自发光/点光上都连续变化。全局参数见 LAMP_GLOW。
       * ⚠ 纯光效 mesh（bulb/emitter/halo/core/beam）下面都打 userData.noPick：
       *   它们面积远大于灯体，且 Three r160 raycast 不看 visible（关灯隐藏的
       *   光锥照样命中）—— view3d.pick 据此跳过，点光不触发开关。
       *   真实灯体（插件造型）与锚点热球不带该标记，仍可点。
       * opts.dir 发光方向:
       *   'down'  向下锥形扩散（吸顶灯/吊灯/筒灯——从天花板向地面和四周）
       *   'wall'  向墙外斜下扩散（壁灯，局部 +Z 为墙外方向）
       *   'omni'  全向点光源（落地灯/灯带——灯罩四周透光）
       * opts.angle 锥角(弧度) / opts.dist 照射距离 / opts.strength 聚光强度 */
      lightKit(parent, y, glowSize, opts) {
        const mat = (c, o) => lambertF(c, o);
        // ⚠ 灯具补光强度不再手动 ×π：legacy 灯光口径由 three-legacy.js 的 applyLegacyRenderer（_useLegacyLights=true）
        //    在 renderer 层统一接管，等效旧 vendor three（r147）观感；这里只写「原始强度」，避免二次放大过曝。
        const dir = opts && opts.dir ? opts.dir : 'omni';
        const bulbMat = mat(0xfff3d6);
        bulbMat.emissiveIntensity = 0;
        const bulb = new T.Mesh(new T.SphereGeometry(LAMP_GLOW.bulbRadius, 16, 12), bulbMat);
        bulb.position.y = y;
        bulb.userData.noPick = true;
        /* 贴面发光（主角）：按灯的形状生成发光面，作为 parent 子对象 → 跟着灯一起旋转，
         * 位置贴在灯体上、形状匹配灯型；关灯隐藏、开灯随亮度/rgb 变化。
         * opts.emitter: { shape:'disc'|'rect'|'bar', w, h, y, extra:{x,z,rx,ry,rz} }
         *   shape 决定几何；w/h 为面尺寸；y 为相对 parent 的高度（缺省用 y 参数）；
         *   extra 可给方位偏移/旋转（壁灯斜面、灯带贴墙等）。不传则只保留旧 Sprite 光晕。 */
        let emitter = null;
        const em = opts && opts.emitter;
        if (em) {
          const es = em.shape || 'disc';
          const ew = (em.w || 0.5) * LAMP_GLOW.emitterScale;
          const eh = (em.h || em.w || 0.5) * LAMP_GLOW.emitterScale;
          let geo;
          if (es === 'rect') geo = new T.PlaneGeometry(ew, eh);
          else if (es === 'bar') geo = new T.PlaneGeometry(ew, eh);
          else geo = new T.CircleGeometry(ew / 2, 32);
          const emMat = new T.MeshBasicMaterial({
            map: emitterTexF(), transparent: true, opacity: 0, depthWrite: false,
            blending: T.AdditiveBlending, side: T.DoubleSide,
          });
          const mesh = new T.Mesh(geo, emMat);
          mesh.position.set((em.extra && em.extra.x) || 0, em.y != null ? em.y : y, (em.extra && em.extra.z) || 0);
          /* 水平发光面躺平朝下（rotation.x=+π/2 让面法线朝 -Y）；圆形/方形/灯带
           * 默认都躺平。extra.rx/ry/rz 供特殊朝向（如壁灯立起来）覆盖。 */
          mesh.rotation.x = em.extra && em.extra.rx != null ? em.extra.rx : Math.PI / 2;
          if (em.extra && em.extra.ry) mesh.rotation.y = em.extra.ry;
          if (em.extra && em.extra.rz) mesh.rotation.z = em.extra.rz;
          mesh.renderOrder = 1;
          mesh.visible = false;
          mesh.userData.noPick = true;
          parent.add(mesh);
          emitter = { mesh, m: emMat };
        }
        /* 光晕拆两层：外晕铺范围、内核给亮核，共用一张贴图做 Additive 叠加。
         * renderOrder 保证内核后画；Sprite 永远面向相机，俯视时是一团圆光而不是贴地光斑。 */
        const tex = glowTexF();
        const mkGlow = (order) => {
          const m = new T.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, blending: T.AdditiveBlending });
          const s = new T.Sprite(m);
          s.position.y = y;
          s.renderOrder = order;
          s.userData.noPick = true;
          parent.add(s);
          return { m, s };
        };
        const halo = mkGlow(1);
        const core = mkGlow(2);
        const glowMat = halo.m;          // 保留旧接口 kit.glowMat（手册里提到可直接微调）
        const gs = (glowSize || 0.8) * LAMP_GLOW.haloScale;
        /* 点光源作近场补光；方向性灯型降低强度，主照明交给聚光。
         * 光源从引擎池借（View3D.acquireLight，常驻场景、数量恒定）：切层重建时
         * 光源总数不变 → 全材质着色器程序缓存始终命中，不再整帧重编译。
         * 池不可用（旧引擎/单测桩）时退回原地 new，行为与旧版一致。 */
        const plight = view.acquireLight ? view.acquireLight('point') : new T.PointLight(0xffc247, 0, 4.5);
        plight.color.setHex(0xffc247);
        plight.distance = 4.5;
        plight.intensity = 0;
        plight.position.set(0, y - 0.05, 0);
        /* 有 emitter（贴面发光）时不再显示球形灯泡：面板灯/筒灯/吊灯等露一颗裸球很突兀，
         * 发光主角已是贴灯形的 emitter 面；无 emitter 的旧插件保留 bulb 行为不变。 */
        if (!em) parent.add(bulb, plight);
        else parent.add(plight);
        /* 方向性聚光 */
        let spot = null;
        if (dir === 'down' || dir === 'wall') {
          spot = view.acquireLight ? view.acquireLight('spot') : new T.SpotLight(0xffc247, 0, (opts && opts.dist) || 5.5, (opts && opts.angle) || 1.0, 0.55, 1.1);
          spot.color.setHex(0xffc247);
          spot.intensity = 0;
          spot.distance = (opts && opts.dist) || 5.5;
          spot.angle = (opts && opts.angle) || 1.0;
          spot.penumbra = 0.55;
          spot.decay = 1.1;
          spot.position.set(0, y, dir === 'wall' ? 0.15 : 0);
          const tgt = new T.Object3D();
          if (dir === 'wall') tgt.position.set(0, y - 0.9, 2.6);   // 墙外斜向下
          else tgt.position.set(0, y - 2.8, 0);                    // 垂直向下
          parent.add(tgt);
          spot.target = tgt;
          parent.add(spot);
        }
        /* 锥形体积光（方向性灯）：从灯口向下张开的半透明光锥，作为灯 group 子对象 → 跟灯一起旋转。
         * 只在有 emitter 且 dir=down/wall 时自动生成（旧插件无 emitter，行为完全不变）。
         * 渐变 shader：灯口亮、向下淡出、掠射角柔化边缘；additive 混合，暗背景下清晰可见。
         * 可用 opts.beam { h, r0, r1, opacity, tilt } 精细覆盖；beams 不参与深度写入。 */
        let beam = null;
        {
          const bc = (opts && opts.beam) || {};
          if (em && (dir === 'down' || dir === 'wall')) {
            const H = bc.h || 2.6;
            const r0 = bc.r0 || (dir === 'wall' ? 0.1 : 0.22);  // 灯口半径（吸顶灯面板开口更宽）
            const r1 = bc.r1 || (dir === 'wall' ? 0.72 : 2.0);  // 底部张开半径（吸顶灯张角加大）
            const tilt = bc.tilt != null ? bc.tilt : (dir === 'wall' ? -0.42 : 0);
            const geo = new T.CylinderGeometry(r0, r1, H, 28, 1, true);
            /* 把几何原点移到锥顶：这样 tilt 绕锥顶转、锥顶不跑偏；下方代码把锥顶对齐发光面 */
            geo.translate(0, -H / 2, 0);
            const mat = new T.ShaderMaterial({
              uniforms: {
                uColor: { value: new T.Color(0xffd9a0) },
                uOpacity: { value: 0 },
                uHeight: { value: H },
              },
              vertexShader: [
                'varying float vY; varying vec3 vN; varying vec3 vV;',
                'void main(){',
                '  vec4 wp = modelMatrix * vec4(position, 1.0);',
                '  vY = position.y;',
                '  vN = normalize(mat3(modelMatrix) * normal);',
                '  vV = cameraPosition - wp.xyz;',
                '  gl_Position = projectionMatrix * viewMatrix * wp;',
                '}',
              ].join('\n'),
              fragmentShader: [
                'uniform vec3 uColor; uniform float uOpacity; uniform float uHeight;',
                'varying float vY; varying vec3 vN; varying vec3 vV;',
                'void main(){',
                '  float t = clamp(1.0 + vY / uHeight, 0.0, 1.0);',   // 锥顶(0)→1、锥底(-H)→0
                '  float fade = t;',                           // 柔和模式：灯口最亮、向下缓慢淡出
                '  float facing = abs(dot(normalize(vN), normalize(vV)));',
                '  float edge = smoothstep(0.0, 0.8, facing);',                 // 边缘羽化：剪影处 alpha 归零
                '  float a = uOpacity * fade * edge;',
                '  gl_FragColor = vec4(uColor, a);',
                '}',
              ].join('\n'),
              transparent: true, depthWrite: false, blending: T.AdditiveBlending, side: T.DoubleSide,
            });
            const cone = new T.Mesh(geo, mat);
            /* 锥顶对齐 emitter 发光面中心（吸顶=面板底、壁灯=灯罩口），保证贴合灯体 */
            const ex = (em.extra && em.extra.x) || 0;
            const ey = em.y != null ? em.y : y;
            const ez = (em.extra && em.extra.z) || 0;
            cone.position.set(ex, ey, ez);
            cone.rotation.x = tilt;                          // 壁灯绕锥顶朝墙外斜下
            cone.renderOrder = 0;
            cone.userData.noPick = true;
            parent.add(cone);
            beam = { mesh: cone, m: mat, strength: bc.opacity != null ? bc.opacity : LAMP_GLOW.beamOpacity };
          }
        }
        const ptBase = dir === 'omni' ? 0.9 : dir === 'wall' ? 0.3 : 0.35;
        const extraMats = [];
        const kit = {
          bulbMat, glowMat, haloMat: halo.m, coreMat: core.m, plight, spot,
          addMat(m) { extraMats.push(m); return m; },
          /* set(on, rgb, bright?)：第三参可显式给 0..1；不传则引擎自己读实体 brightness
           * （与 lighting.js 算房间亮度同口径），所以插件 kit.set(on, rgb) 不用改。
           * gain 由 engine/lighting.js 写在 View3D.lightingGain 上，切模式会触发 updateAll()
           * 让这里重算。kit.set 每次 HA change 都会全量重写强度，任何系数只能在这个
           * 读取点算，别在别处临时改 light.intensity（会被覆盖）。 */
          set(on, rgb, bright) {
            const gain = (view && typeof view.lightingGain === 'number') ? view.lightingGain : 1;
            const b = on ? (Number.isFinite(bright) ? Math.max(0, Math.min(1, bright)) : lampBrightness()) : 0;
            /* 亮度同时影响强度与范围；lit 最低 0.25，微亮时也能看出灯在发光 */
            const lit = on ? 0.25 + 0.75 * b : 0;
            const glowGain = Math.min(1.6, 0.7 + 0.3 * gain);
            /* 有贴面发光时，球形光晕只留一层柔光氛围（避免大圆斑盖过形状光）；
             * 没有贴面发光（旧插件/自定义）时保持原样，行为完全兼容。 */
            const spriteFade = emitter ? LAMP_GLOW.spriteFade : 1;
            const s = gs * (on ? 0.78 + 0.22 * b : 0.78);
            halo.s.scale.set(s, s, 1);
            core.s.scale.set(s * LAMP_GLOW.coreScale, s * LAMP_GLOW.coreScale, 1);
            halo.m.opacity = Math.min(1, LAMP_GLOW.haloOpacity * lit * glowGain) * spriteFade;
            core.m.opacity = Math.min(1, LAMP_GLOW.coreOpacity * lit * glowGain) * spriteFade;
            /* 贴面发光：整块面随亮度发光，形状/朝向由几何固定、跟着灯一起旋转 */
            if (emitter) {
              emitter.mesh.visible = on;
              emitter.m.opacity = Math.min(1, LAMP_GLOW.emitterOpacity * lit * glowGain);
            }
            /* 锥形体积光：随亮度变化、与贴面光同色；关灯隐藏 */
            if (beam) {
              beam.mesh.visible = on;
              beam.m.uniforms.uOpacity.value = on ? Math.min(1, beam.strength * lit * glowGain) : 0;
            }
            /* 灯泡球不再是主角：关灯压灰、开灯高 emissive，发光主力在灯罩/面板上 */
            bulbMat.color.setHex(on ? 0xfff3d6 : 0x8a8a86);
            bulbMat.emissive.setHex(on ? 0xffc247 : 0x000000);
            bulbMat.emissiveIntensity = on ? LAMP_GLOW.emissive * lit : 0;
            if (on && rgb && rgb.length >= 3) {
              const r = rgb[0] / 255, g = rgb[1] / 255, bl = rgb[2] / 255;
              bulbMat.emissive.setRGB(r, g, bl);
              /* 光晕贴图本身是暖黄：直接乘纯色（如蓝 [0,0,255]）会几乎变黑，
               * 所以只向目标色偏 65%、留 35% 白底，彩灯也不会显得「灯不亮」。 */
              const tint = (m) => m.color.setRGB(0.35 + 0.65 * r, 0.35 + 0.65 * g, 0.35 + 0.65 * bl);
              tint(halo.m); tint(core.m);
              if (emitter) tint(emitter.m);
              if (beam) beam.m.uniforms.uColor.value.setRGB(r, g, bl);
              plight.color.setRGB(r, g, bl);
              if (spot) spot.color.setRGB(r, g, bl);
            } else {
              halo.m.color.setHex(0xffffff);
              core.m.color.setHex(0xffffff);
              if (emitter) emitter.m.color.setHex(0xffffff);
              if (beam) beam.m.uniforms.uColor.value.setHex(0xffd9a0);
              plight.color.setHex(0xffc247);
              if (spot) spot.color.setHex(0xffc247);
            }
            plight.intensity = on ? ptBase * gain * lit : 0;
            if (spot) spot.intensity = on ? ((opts && opts.strength) || 0.9) * gain * lit : 0;
            extraMats.forEach((m) => {
              m.emissive.setHex(on ? 0xffc247 : 0x000000);
              m.emissiveIntensity = on ? LAMP_GLOW.emissive * lit : 0;
              if (on && rgb && rgb.length >= 3) m.emissive.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
            });
          },
          /* 归还借用的池灯（场景重建时引擎 reclaimPoolLights 也会统一兜底回收） */
          release() {
            if (view.releaseLight) {
              view.releaseLight('point', plight);
              if (spot) view.releaseLight('spot', spot);
            }
          },
        };
        parent.userData.pluginLightKit = kit;
        return kit;
      },
      /* 状态读取 */
      getState(eid) { return window.HA ? HA.getState(eid) : undefined; },
      isOn(eid) { return window.HA ? HA.isOn(eid) : false; },
      /* 二态开度: on/open = 1，其余 = 0；未绑定/无状态返回 null（调用方保持静态姿态） */
      binaryRatio(eid) {
        const st = eid ? this.getState(eid) : null;
        if (!st) return null;
        return (st.state === 'on' || st.state === 'open') ? 1 : 0;
      },
      /* 任意值 → 数字: 非数值 / unknown / unavailable 一律 null，便于 `x != null` 判断 */
      toNum(v) {
        if (v == null) return null;
        const s = String(v);
        if (s === '' || s === 'unknown' || s === 'unavailable') return null;
        const n = parseFloat(s);
        return isNaN(n) ? null : n;
      },

      /* ------ 扩展实体字段（插件 fields 声明，界面绑定后值存在 obj[key]） ------
       * 用途：一个设备除了主实体，还能挂功率/电量/温湿度/人体/曲目等实体，
       * 插件把这些数据呈现在模型屏幕、标签或动画上。未绑定一律返回空/ null，
       * 插件不需要自己判空串。示例：
       *   const w = ctx.fieldNum('powerEntity');            // 45.2
       *   ctx.fieldText('powerEntity')                      // '45.2 W'
       *   if (ctx.fieldOn('motionEntity')) { ... }          // 人体感应为 on
       */
      field(key) { return (obj && obj[key]) || null; },
      hasField(key) { return !!(obj && obj[key]); },
      fieldState(key) { const eid = obj && obj[key]; return eid ? ctx.getState(eid) : null; },
      fieldOn(key) { const eid = obj && obj[key]; return eid ? ctx.isOn(eid) : false; },
      /* 字段数值: 非数值 / unknown / unavailable 一律 null，便于 `x != null` 判断 */
      fieldNum(key) {
        const st = ctx.fieldState(key);
        if (!st || st.state == null) return null;
        const s = String(st.state);
        if (s === '' || s === 'unknown' || s === 'unavailable') return null;
        const n = parseFloat(s);
        return isNaN(n) ? null : n;
      },
      /* 字段文本: '45.2 W' / '有雨' / 未绑定 '' */
      fieldText(key) {
        const st = ctx.fieldState(key);
        if (!st) return '';
        return st.state + HA.unitOf(st);
      },
      render() { view.render(); },
      /* 每帧回调（fn(dt秒)），场景重建或 dispose 时自动注销 */
      animate(fn) { rec.anim = fn; },
    }, extra || {});
    const rec = { def, obj, inst: null, anim: null };
    return { ctx, rec };
  },

  /* ---------------- 生命周期 ---------------- */
  /* 跑插件 model3d 并把结果统一成 { group, update, dispose }：
   * 插件省略 update / dispose 时代码补上（空实现），插件里就不用再写 `dispose() {}` 样板。
   * 返回 rec（异步接管），失败只打日志不抛。 */
  _spawn(def, obj, view, place, extra) {
    const { ctx, rec } = this._makeCtx(def, obj, view, extra);
    /* 楼层标记：懒加载层缓存按它区分「当前层实例」（重建时注销）与
       「暂存层实例」（保留，随缓存 root 挂起）。view 未传 / 无楼层概念时为 null。 */
    rec.floorIdx = (view && typeof view.currentFloorIdx === 'number') ? view.currentFloorIdx : null;
    let inst;
    try { inst = (def.model3d || def.create)(ctx); } catch (e) { console.error('[plugin:' + def.id + ']', e); return null; }
    if (!inst) return null;
    /* 同步入列（inst 暂为 null）：异步 GLB 加载完成前的空窗期也要被 reset() 覆盖，
       否则重建发生在加载途中时，飞行中的 rec 收不到 dead 标记，回调会把模型塞进
       已 dispose 的旧 group 并永久留在 instances 里被每帧 update（光源池失效 →
       shader 重编译卡顿）。消费方（updateAll/tick/reset）都按 rec.inst 判空，安全。 */
    this.instances.push(rec);
    const _discard = () => {   // 失败即回收，不留 inst:null 的空壳
      this.instances = this.instances.filter((r) => r !== rec);
    };
    Promise.resolve(inst).then((it) => {
      if (!it || !it.group) { _discard(); return; }
      if (rec.dead) return;   // 场景已重建，丢弃过期实例（reset 已把它从 instances 移除）
      const api = Object.assign({}, it, {
        group: it.group,
        update: typeof it.update === 'function' ? it.update : null,
        dispose: typeof it.dispose === 'function' ? it.dispose : () => {},
      });
      rec.inst = api;
      place(api.group);
      if (api.update) { try { api.update(); } catch (e) { console.error(e); } }
      view.render();
    }).catch((e) => { _discard(); console.error('[plugin:' + def.id + ']', e); });
    return rec;   // 异步接管: 调用方视为已接管，插件失败仅打日志
  },

  /* 门窗与设备共用: 样式 → 所属插件 → model3d；没有插件（或实例创建失败）时走 fallback 占位 */
  _spawnFor(obj, typeOrKind, view, place, fallback) {
    const style = this.styleOf(typeOrKind, obj.style);
    const def = (style && style.plugin && this.byId[style.plugin]) || this.defOf(typeOrKind);
    if (def) {
      // 插件内部只认自己的造型 id（不带插件前缀），避免插件代码感知聚合命名空间
      const local = style ? Object.assign({}, style, { id: style.sid || style.id }) : null;
      // 样式条目 options（如门的开向/铰链侧）合并默认值后经 ctx.options 交给插件
      if (this._spawn(def, obj, view, place, { style: local, options: this.styleOptionsOf(style, obj) })) return true;
    }
    fallback();
    return true;
  },

  /* 模型插件统一建造入口（设备与门/窗同一条路径）:
   *   d    放置数据（设备 {entityId,type,x,y,...}；门/窗是贴墙设备 {entityId,x,y,w,rot,...}）
   *   type HA 实体类型（light/switch…）或贴墙类型 door/window —— 全部按 defFor(type) 找插件
   * body  view3d 建好的造型节点（缩放/水平旋转/贴墙定位由 view3d 负责，插件只管造型本身）
   * 无对应插件（或插件创建失败）时由引擎放占位 —— 调用方不关心成败。 */
  spawnDevice(d, type, view, body) {
    return this._spawnFor(d, type, view, (g) => body.add(g), () => this.devicePlaceholder(d, view, body, type));
  },

  /* 通用占位（无插件 / 插件创建失败时）—— 这是引擎的职责，不属于任何具体 type：
   * 不做造型还原，只保证「有东西可点、位置正确」。插件可用 def.placeholder 声明
   * 占位薄板 { w, h, color, y }（门/窗贴墙薄板就是这么来的），未声明且是设备时放锚点小立方；
   * 自定义 GLB 照常加载。 */
  devicePlaceholder(d, view, body, type) {
    const put = (obj) => { body.add(obj); view.render(); };
    const def = this.defFor(type, d.style);
    const ph = def && def.placeholder;
    if (ph) {   // 插件声明的占位薄板（门/窗贴墙类型；缺省值由插件声明给，引擎不按 type 分支）
      const L = d.w || ph.w || DEFAULT_OPENING_W.door;   // 占位薄板缺省宽 = 门宽兜底
      const H = ph.h || 2.0;
      const panel = new THREE.Mesh(
        new THREE.BoxGeometry(L, H, 0.04),
        new THREE.MeshLambertMaterial({
          color: ph.color != null ? ph.color : 0xd8c9b4,
          transparent: true,
          opacity: 0.45,
        })
      );
      panel.position.y = ph.y != null ? ph.y : H / 2;
      put(panel);
      return;
    }
    if (d.model && view.loadModel) {
      view.loadModel(d.model).then((proto) => {
        if (!proto) { put(this._unknownBox()); return; }
        const inst = proto.clone(true);
        const box = new THREE.Box3().setFromObject(inst);
        const size = box.getSize(new THREE.Vector3());
        const s = (d.scale || 0.5) / (Math.max(size.x, size.y, size.z) || 1);
        inst.scale.multiplyScalar(s);
        inst.position.y = -box.min.y * s;
        put(inst);
      });
      return;
    }
    put(this._unknownBox());
  },

  /* 未知设备标记：锚点处的小立方（挂在 body 里，随比例/旋转走） */
  _unknownBox() {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(0.16, 0.16, 0.16),
      new THREE.MeshLambertMaterial({ color: 0xdfe4ea, transparent: true, opacity: 0.55 })
    );
    return m;
  },

  /* 实体状态变化 → 回调所有实例的 update() */
  updateAll() {
    this.instances.forEach((rec) => {
      if (rec.inst && rec.inst.update) {
        try { rec.inst.update(); } catch (e) { console.error('[plugin:' + rec.def.id + ']', e); }
      }
    });
  },

  /* 每帧动画（View3D.startLoop 调用；curFloor = 当前楼层号，懒加载层缓存用）。
   * 暂存层实例的 anim 跳过：它们的 mesh 不在场景里，画了也看不见，白烧 CPU。 */
  tick(dt, curFloor) {
    this.tickBackground(dt);   // 动态背景按自身刷新率节流（静态背景无开销）
    this.instances.forEach((rec) => {
      if (!rec.inst) return;   // 异步加载中（同步入列的空壳）：动画等实体就位再跑
      if (!rec.anim) return;
      if (rec.floorIdx != null && curFloor != null && rec.floorIdx !== curFloor) return;
      try { rec.anim(dt); } catch (e) { /* 忽略帧错误 */ }
    });
  },

  /* 场景重建: 注销实例（Three 资源由 view3d.disposeGroup 统一释放）。
   * keepFloors（Set<number>，可选）：懒加载层缓存用 —— 暂存层的实例 mesh 还活在
   * 缓存 root 里，dispose 会把缓存场景掏空；这些实例保留（HA 状态广播继续喂它们，
   * 回场即最新），只注销其余楼层 / 未标记楼层的实例。不传 = 全部注销（旧语义）。 */
  reset(keepFloors) {
    this.instances = this.instances.filter((rec) => {
      if (keepFloors && rec.floorIdx != null && keepFloors.has(rec.floorIdx)) return true;
      rec.dead = true;   // 作废仍在飞行中的异步加载回调
      if (rec.inst && rec.inst.dispose) { try { rec.inst.dispose(); } catch (e) { /* ignore */ } }
      return false;
    });
  },
};

/* ctx.frame 的内置代码兜底: ref ≤ 1m 按门框（通高门套），否则按窗框（1.5m 居中窗套）。
 * 几何取自 door/window 插件原各自的兜底实现，收敛到引擎后插件不必再维护 */
export function frameFallback(ctx, g, ref) {
  const door = ref <= 1.0;
  const col = door ? '#d9d4c8' : '#9aa7b5';
  const d = door ? 0.12 : 0.1;
  return (W) => {
    if (door) {
      ctx.box(g, 0.07, 2.1, d, -W / 2 - 0.035, 1.05, 0, col);
      ctx.box(g, 0.07, 2.1, d, W / 2 + 0.035, 1.05, 0, col);
      ctx.box(g, W + 0.14, 0.07, d, 0, 2.085, 0, col);
    } else {
      ctx.box(g, W + 0.08, 0.07, d, 0, 0.925, 0, col);
      ctx.box(g, W + 0.08, 0.07, d, 0, 2.075, 0, col);
      ctx.box(g, 0.07, 1.22, d, -W / 2 - 0.035, 1.5, 0, col);
      ctx.box(g, 0.07, 1.22, d, W / 2 + 0.035, 1.5, 0, col);
      ctx.box(g, 0.05, 1.1, 0.07, 0, 1.5, 0, col);
    }
  };
}

/* plan2d 的公共绘制原语: 插件不用再各自复制圆角矩形，也不用每次手写 fill+stroke 三行。
 *   p.rrect(x, y, w, h, rad)  只建路径（不 fill/stroke），可继续接自己的 c.stroke()
 *   p.draw(fn, opts)          fn 里只建路径，结束后统一按调色板填色 + 描边
 *                             opts.fill/opts.stroke 传 false 可只填或只描 */
export function planKit(c, p) {
  return Object.assign({}, p, {
    rrect(x, y, w, h, rad) {
      rad = Math.min(rad || 0, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + rad, y);
      c.arcTo(x + w, y, x + w, y + h, rad);
      c.arcTo(x + w, y + h, x, y + h, rad);
      c.arcTo(x, y + h, x, y, rad);
      c.arcTo(x, y, x + w, y, rad);
      c.closePath();
    },
    draw(fn, opts) {
      const o = opts || {};
      c.beginPath();
      fn();
      if (o.fill !== false) { c.fillStyle = p.fill || '#fff'; c.fill(); }
      if (o.stroke !== false) { c.strokeStyle = p.ink || '#2a3346'; c.lineWidth = p.lw || 1.6; c.stroke(); }
    },
  });
}

window.PluginEngine = PluginEngine;
