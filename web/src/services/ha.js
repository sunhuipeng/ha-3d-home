/*
 * services/ha.js — Home Assistant WebSocket 客户端（非 Vue 服务层）
 *
 * 这里不是引擎层：它不做绘制，只负责连接本服务同源的 /api/ha-ws（全代理，见
 * server/ha-proxy.js：服务端转发到 HA 并代管长期令牌，浏览器侧免 auth 步骤）→
 * subscribe_entities 实时推送，支持 get_states / call_service；未配置 HA 时进入
 * 演示模式（模拟实体）。WebSocket / pending Promise / 定时器 / entities Map 都是
 * 协议状态机，必须保持普通对象，不能进 Pinia reactive state。
 *
 * UI 需要的响应式投影在 stores/ha.js，由 bridge.js 在 status/change 事件边界写入；
 * 本文件末尾把 HA 挂到 window（供动态插件与旧调用点做特性检测），并注册回前台 /
 * 网络恢复的全局监听 —— 断线重连、退避、心跳与恢复全收在这里，两页入口不用各写一份。
 * 演示模式模拟器（假实体 + 服务调用模拟）已拆到 haDemo.js（审计 3.13）。
 */
import { startDemo, stopDemo, demoCall } from './haDemo.js';

/* 断线重连 / 回前台恢复的节奏常量（毫秒）。
 * 旧实现只有「ws.onclose → 固定 4s 定时器」：后台被冻结时这个定时器不跑，回前台
 * 还要空等 4s，再叠加 WS 握手 + auth + subscribe_entities 全量拉取，体感就是「卡几秒」。
 * 现在改成「首次 0ms 立即重试 → 指数退避到 4s 封顶」，并在回前台 / 网络恢复时
 * 绕过退避直接握手。心跳负责识别「链路已断但 readyState 仍是 OPEN」的僵尸连接
 * （容器掐链路却不派发 onclose 时，纯 onclose 重连永远不会启动）。
 * 常量集中在这里，别散落到各方法里。 */
const RETRY_DELAYS = [0, 300, 800, 1500, 2500, 4000];
const HB_INTERVAL = 15000;    // ping 周期；健康连接的 _lastRx 不会旧于一个周期
const HB_TIMEOUT = 5000;      // ping 发出后 5s 一个字节都没回来 → 判僵尸
const STALE_MS = 45000;       // 回前台时距上次收包超过 3 个周期 → 强制重连
const RESUME_DEBOUNCE = 250;  // visibilitychange / focus / online 会在同一次回前台叠加触发

/* 页面是否处于后台（浏览器标签隐藏，或桌面壳原生窗口被收起）。
 * 桌面壳（macOS NSPanel orderOut / makeKeyAndOrderFront）会显式更新
 * window.__ha3dHost.visible 并派发 ha3d:host-visibility；有宿主标记时以它为准，
 * 普通浏览器/手机 WebView 退回 document.hidden。
 * 关键点：WebKit 在窗口不可见/App Nap 时只冻结渲染和定时器，不会替页面停掉
 * WebSocket；隐藏期间若不断开连接，帧会积压到重新显示时一次性派发。 */
function pageHidden() {
  if (typeof window !== 'undefined' && window.__ha3dHost) {
    return window.__ha3dHost.visible === false;
  }
  return typeof document !== 'undefined' && document.hidden === true;
}

export const HA = {
  ws: null,
  /* 连接配置镜像已删（审计 1.15）：loadConfig 的返回值即唯一出处，
   * stores/ha.js 消费返回值；字段镜像此前只写不读。 */
  msgId: 10,
  pending: {},        // id -> {resolve, reject}
  entities: new Map(),// entity_id -> state object {state, attributes:{friendly_name,...}}
  connected: false,
  demo: false,
  demoTimer: null,    // 演示模式漂移定时器（实现在 haDemo.js，timer 仍挂 HA 上随 close() 清理）
  listeners: { change: [], status: [] },

  /* 连接恢复状态机（纯协议字段，绝不进 Pinia）：
   * _started      connect() 至少调用过一次，防止首屏 pageshow / focus 抢跑连第二次
   * _reconnecting 当前是「断线重连」而非首次连接（决定状态提示文案与轻提示）
   * _retryStep    退避档位，auth_ok 或回前台时归零，恢复快速通道
   * _lastRx       最后一次收到任何 WS 消息的时间戳（pong / 事件推送都算）
   * _resumeAt     回前台事件防抖时间戳 */
  _started: false,
  _reconnecting: false,
  _retryStep: 0,
  _lastRx: 0,
  _resumeAt: 0,
  /* 隐藏期间主动挂起实时连接（见 suspend/resume）；恢复时以最新全量快照对齐，
     不重放隐藏期间积压的旧 diff。_resumedAt 用于合并同一次显示触发的多个可见事件。 */
  _suspended: false,
  _resumedAt: 0,
  _hbTimer: null,
  _hbTimeout: null,
  _hbPending: false,

  /* 实体状态是否已就绪（初批 get_states / 订阅推送 / 演示模式填过 entities）。
   * 大屏/编辑页首帧渲染标签前先问它，避免出现「实体 id + 无数据」的闪现。 */
  loaded() { return this.entities.size > 0; },

  on(evt, fn) { this.listeners[evt].push(fn); },
  /* 与 on() 成对的移除（审计 3.7：lighting 等引擎模块卸载出口需要） */
  off(evt, fn) {
    const arr = this.listeners[evt];
    const i = arr ? arr.indexOf(fn) : -1;
    if (i >= 0) arr.splice(i, 1);
  },
  emit(evt, data) { this.listeners[evt].forEach((f) => { try { f(data); } catch (e) { console.error(e); } }); },

  async loadConfig() {
    /* 2026-11-19 起 GET /api/config 只回 {haUrl, hasToken}（令牌不下发，
     * WS 鉴权由服务端代理代管）。本方法只在编辑页「连接与服务」弹窗打开时调用；
     * 展示页 / 编辑页启动序列都不再请求它 —— HA 连接直接开 WS，是否已配置
     * 由服务端用关闭码 4400 告知（onclose → 演示模式）。 */
    const r = await fetch('/api/config');
    if (!r.ok) throw new Error('读取连接配置失败: HTTP ' + r.status);
    const c = await r.json();
    return c;
  },

  async saveConfig(haUrl, token) {
    /* 令牌只写不读：POST /api/config 仍接受 token（服务端对空字段回退已落盘的值）。
     * 调用方需要最新配置镜像时自己再 loadConfig() 一次。 */
    const r = await fetch('/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ haUrl, token }),
    });
    if (!r.ok) throw new Error('保存连接配置失败: HTTP ' + r.status);
    const c = await r.json();
    this._authInvalid = false;
    return c;
  },

  wsUrl() {
    /* 全代理（2026-11-19）：连本服务同源的 /api/ha-ws，由服务端转发到 HA 并代管鉴权。
     * 是否已配置 HA 由服务端用关闭码 4400 告知（onclose → 演示模式），前端不预判。 */
    return (location.origin || '').replace(/^http/, 'ws') + '/api/ha-ws';
  },

  connect() {
    this._started = true;
    this.close();
    clearTimeout(this._retry);
    this._retry = null;
    this.demo = false;
    /* 首次加载时窗口可能本来就是隐藏的（桌面壳启动时就预创建了隐藏浮层）：
       先不建连，等可见事件 resume() 再连，避免整个隐藏期都在积压推送。 */
    if (pageHidden()) {
      this._suspended = true;
      this.setStatus('connecting', '连接中…');
      return;
    }
    this._suspended = false;
    this.setStatus('connecting', this._reconnecting ? '重连中…' : '连接中…');
    this._lastRx = Date.now();   // 握手窗口内先别被判成僵尸
    /* 不再预判「是否已配置」：直接连服务端代理，未配置时服务端会以关闭码
     * 4400 断开（见 ha-proxy.js CLOSE_UNCONFIGURED），onclose 里进演示模式。 */
    let ws;
    try { ws = new WebSocket(this.wsUrl()); }
    catch (e) { this.setStatus('error', '地址无效: ' + e.message); this.scheduleRetry(); return; }
    this.ws = ws;
    const failTimer = setTimeout(() => { try { ws.close(); } catch (e) {} }, 8000);
    this._failTimer = failTimer;   // close() 里要能清掉，重连时不累积握手超时器

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;     // 旧 socket 的残留帧不参与状态判定 / 实体写入
      this._lastRx = Date.now();
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'auth_required') {
        /* HA 鉴权由服务端代理代管（服务端收到 auth_required 后代发 token），
           浏览器不再发送、也不再持有任何 HA 令牌。这里无事可做。 */
      } else if (msg.type === 'auth_ok') {
        clearTimeout(failTimer);
        this.connected = true;
        this._reconnecting = false;
        this._retryStep = 0;          // 连上了：下次断线重新走「立即重试」快速档
        this.startHeartbeat();
        this.send({ type: 'subscribe_entities' }).then((r) => {
          // subscribe_entities 会先推一份全量: r.entities = { eid: {state, attributes, ...} }
          if (this.ws !== ws) return;       // 连接已被重连替换：旧订阅的快照作废
          if (r && r.entities) {
            for (const [eid, st] of Object.entries(r.entities)) {
              this.entities.set(eid, this.norm(st, eid));
            }
            this.emit('change', { full: true });
          }
        }).catch(() => {
          /* 老版本 HA 没有 subscribe_entities: 退回一次性 get_states。
           * 二者不能并发——都是全量快照，晚到的旧快照会盖掉增量刚更新的实体。
           * 连接被替换时 _flushPending 会 reject 这个订阅，此时绝不能往新 socket
           * 补发 get_states（会和新订阅并发），所以先确认还是同一个 ws。 */
          if (!this.connected || this.ws !== ws) return;
          this.send({ type: 'get_states' }).then((r) => {
            if (this.ws !== ws || !Array.isArray(r.result)) return;
            r.result.forEach((s) => this.entities.set(s.entity_id, this.norm(s, s.entity_id)));
            this.emit('change', { full: true });
          }).catch(() => {});
        });
        this.setStatus('connected');
      } else if (msg.type === 'auth_invalid') {
        /* 服务端配置的 HA 令牌被 HA 拒绝（令牌在服务端，浏览器只负责展示错误） */
        clearTimeout(failTimer);
        this._authInvalid = true;
        this._reconnecting = false;
        this.stopHeartbeat();
        this.setStatus('error', 'HA 令牌无效（服务端已配置的长期访问令牌被 HA 拒绝）');
        this.startDemo();
      } else if (msg.type === 'event' && msg.event) {
        const ev2 = msg.event;
        /* 调试日志显式开启才打印（? 或注入 window.__HA_DBG=true）：
         * 旧写法 `!== false` 默认恒真，生产环境每个 WS 事件都序列化打印 */
        if (window.__HA_DBG === true) console.log('[HA-DBG] 收到 ws 事件:', JSON.stringify(ev2).slice(0, 300));
        /* subscribe_events 的 state_changed（完整事件格式） */
        if (ev2.event_type === 'state_changed' && ev2.data && ev2.data.entity_id) {
          const d = ev2.data;
          if (d.new_state) this.entities.set(d.entity_id, d.new_state);
          else this.entities.delete(d.entity_id);
          this.emit('change', { entity_id: d.entity_id, state: d.new_state });
        }
        /* subscribe_entities 增量: 缩写键 c=change / a=add / r=remove
         * 例: { c: { 'light.x': { s:'on', a:{...}, lc:... } } }，r 为实体 id 数组 */
        const applyMap = (map, isRemove) => {
          if (isRemove) {
            (Array.isArray(map) ? map : Object.keys(map)).forEach((eid) => this.entities.delete(eid));
            return;
          }
          for (const [eid, st] of Object.entries(map)) {
            const prev = this.entities.get(eid);
            const nn = this.norm(st, eid);
            // 增量 attributes 是部分 diff，与旧属性合并（避免丢 friendly_name 等）
            if (prev && prev.attributes && nn && nn.attributes) nn.attributes = Object.assign({}, prev.attributes, nn.attributes);
            this.entities.set(eid, Object.assign(prev || { entity_id: eid, attributes: {} }, nn));
          }
        };
        let touched = false;
        if (ev2.c && typeof ev2.c === 'object') { applyMap(ev2.c, false); touched = true; }
        if (ev2.a && typeof ev2.a === 'object') { applyMap(ev2.a, false); touched = true; }
        if (ev2.r) { applyMap(ev2.r, true); touched = true; }
        if (touched) {
          this.emit('change', { batch: true });
          return;
        }
      } else if (msg.id && this.pending[msg.id]) {
        const p = this.pending[msg.id];
        delete this.pending[msg.id];
        clearTimeout(p.timer);   // 已结算，撤掉 15s 超时定时器
        if (msg.type === 'result' && !msg.success) p.reject(new Error(msg.error ? (msg.error.message || JSON.stringify(msg.error)) : '调用失败'));
        else p.resolve(msg);
      }
    };
    ws.onclose = (ev) => {
      clearTimeout(failTimer);
      this.stopHeartbeat();
      if (this.ws === ws) {
        this.ws = null; this.connected = false;
        this._flushPending('连接已关闭');
        /* 服务端明确告知「未配置 HA」（ha-proxy CLOSE_UNCONFIGURED）→ 演示模式，
           不走重连退避；其余（含 1006 网络不通）照旧退避重连。 */
        if (ev && (ev.code === 4400 || ev.reason === 'HA 未配置' || ev.reason === 'HA 令牌未配置')) {
          this._reconnecting = false;
          this.startDemo();
        } else {
          this.scheduleRetry();
        }
      }
    };
    ws.onerror = () => {};
  },

  norm(st, eid) {
    // subscribe_entities 增量可能是 diff 包装: {"+":{s,a,lc,c}}（键变更用 "+" 表示）
    if (st && st['+'] && typeof st['+'] === 'object') st = Object.assign({}, st['+']);
    if (!st || typeof st !== 'object') return st;
    // 全量精简格式: 带 s（状态）→ 统一为 HA state object
    if (st.s !== undefined) {
      return { entity_id: eid, state: st.s, attributes: st.a || {}, last_changed: st.lc ? new Date(st.lc * 1000).toISOString() : undefined };
    }
    // 属性 diff 格式（状态不变，只有 a/lu/c，无 s）→ 只取 attributes，由 applyMap 与旧属性合并
    if (st.a && typeof st.a === 'object') {
      return { entity_id: eid, attributes: st.a };
    }
    return {};   // 只有 lu/c 等元数据变化，状态与属性都没动
  },

  close() {
    clearTimeout(this._retry);
    clearTimeout(this._failTimer);
    this.stopHeartbeat();
    this._flushPending('连接已关闭');
    if (this.ws) { try { this.ws.onclose = null; this.ws.close(); } catch (e) {} this.ws = null; }
    this.connected = false;
    this.stopDemo();
  },

  /* 连接被替换 / 关闭时把挂起的请求一次性结算：否则 15s 超时定时器会留到重连之后，
   * 订阅 / 服务调用的 Promise 永远不落地（场景执行的回执 watcher 会一直等到超时）。
   * 调用方（cards / sceneRunner / toggle / 订阅链）都带 catch，reject 不会变成未处理异常。 */
  _flushPending(reason) {
    const pend = this.pending;
    this.pending = {};
    Object.keys(pend).forEach((id) => {
      const p = pend[id];
      if (p.timer) clearTimeout(p.timer);
      try { p.reject(new Error(reason)); } catch (e) { /* 已结算 */ }
    });
  },

  /* 断线自动重连：首次 0ms 立即重试，之后 300ms → 800ms → 1.5s → 2.5s → 4s 封顶。
   * 旧版固定 4s，且后台冻结期间定时器不跑 —— 回前台往往要空等 4s 以上。
   * auth_ok 或回前台（reconnectNow）把 _retryStep 归零，恢复快速通道。 */
  scheduleRetry() {
    if (this._authInvalid) return;
    this._reconnecting = true;
    this.setStatus('connecting', '重连中…');
    clearTimeout(this._retry);
    const i = Math.min(this._retryStep, RETRY_DELAYS.length - 1);
    this._retryStep = Math.min(this._retryStep + 1, RETRY_DELAYS.length - 1);
    this._retry = setTimeout(() => this.connect(), RETRY_DELAYS[i]);
  },

  /* 回前台 / 网络恢复：不等任何退避定时器，立即重新握手（0 等待）。
   * 关键是处理「僵尸连接」：容器把链路掐了却没派发 onclose，readyState 仍是 OPEN，
   * 旧实现既不会重连、也不会有任何状态变化；靠 _lastRx 与心跳把它认出来。 */
  reconnectNow() {
    if (!this._started || this.demo || this._authInvalid) return;
    if (pageHidden()) { this.suspend(); return; }
    const now = Date.now();
    if (now - this._resumeAt < RESUME_DEBOUNCE) return;   // 同一次回前台只处理一次
    this._resumeAt = now;
    const ws = this.ws;
    /* 链路确实活着（刚收到过消息）就别打断：否则每次切回前台都白白重连一次 */
    if (this.connected && ws && ws.readyState === 1 && (now - this._lastRx) < STALE_MS) return;
    clearTimeout(this._retry);
    this._retryStep = 0;
    this._reconnecting = true;
    this.connect();     // connect() 内部 close() 会顺手关掉僵尸 socket
  },

  /* 页面 / 宿主窗口隐藏：主动断开实时连接，保留已加载的 entities 与 3D 场景。
   * macOS 下 NSPanel orderOut 后 App Nap / WebKit 隐藏页节流会冻结渲染和定时器，
   * 但 WebSocket 连接不会停：ha3d-ha 的高频状态 diff 会积压在 WebContent / 代理
   * 发送缓冲区里，重新显示时一次性补跑，卡片数值就会按旧时间线快速闪动。
   * 隐藏时断开、显示时重连，只拉一份最新全量快照，不重放隐藏期间的增量。 */
  suspend() {
    if (!this._started || this.demo || this._authInvalid) return;
    if (this._suspended && !this.ws) { clearTimeout(this._retry); return; }
    this._suspended = true;
    clearTimeout(this._retry);
    this._retry = null;
    clearTimeout(this._failTimer);
    this._failTimer = null;
    this.stopHeartbeat();
    this._flushPending('页面已隐藏');
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) {
      /* 先摘回调再关：隐藏期间的 close 不触发 onclose 重连退避 */
      try { ws.onmessage = null; ws.onclose = null; ws.onerror = null; ws.close(); } catch (e) {}
    }
  },

  /* 页面 / 宿主窗口重新可见：立即重连并等最新全量快照。
   * force=true 时即使之前没收到隐藏事件也强制重连一次（清掉可能残留的旧帧队列）；
   * visibilitychange 与桌面壳宿主事件可能同时到达，用 _resumedAt 合并为一次。 */
  resume(force = false) {
    const wasSuspended = this._suspended;
    this._suspended = false;
    if (!this._started || this.demo || this._authInvalid) return;
    if (pageHidden()) { this._suspended = wasSuspended; return; }
    const now = Date.now();
    const justResumed = this._resumedAt > 0 && (now - this._resumedAt) < 1000;
    if (justResumed && !wasSuspended) return;
    if (wasSuspended || force) {
      this._resumedAt = now;
      clearTimeout(this._retry);
      this._retry = null;
      clearTimeout(this._failTimer);
      this._failTimer = null;
      this._retryStep = 0;
      this._reconnecting = true;
      this.connect();
      return;
    }
    this.reconnectNow();
  },

  /* ---------------- 心跳：识别不发 onclose 的假连接 ----------------
   * HA WebSocket 支持 {type:'ping'} → {type:'pong'}；老版本不支持时返回 result:false，
   * 也算「有响应」，不误判断线。只有 5s 内一个字节都没回来才强制重连。
   * 隐藏时跳过：WebView 后台会冻结 JS 定时器，恢复瞬间不能拿冻结前的时间戳误判。 */
  startHeartbeat() {
    this.stopHeartbeat();
    if (this.demo) return;
    this._hbTimer = setInterval(() => this._ping(), HB_INTERVAL);
  },
  stopHeartbeat() {
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null; }
    if (this._hbTimeout) { clearTimeout(this._hbTimeout); this._hbTimeout = null; }
    this._hbPending = false;
  },
  _ping() {
    const ws = this.ws;
    if (!this.connected || !ws || ws.readyState !== 1) return;
    if (pageHidden()) return;
    if (this._hbPending) return;
    this._hbPending = true;
    this._hbTimeout = setTimeout(() => {
      this._hbTimeout = null;
      if (!this._hbPending) return;
      this._hbPending = false;
      this._staleReconnect();
    }, HB_TIMEOUT);
    /* send 自带 15s 超时太慢，这里用上面那个 5s 独立的短超时判定 */
    this.send({ type: 'ping' }).then(() => this._onPong(), () => this._onPong());
  },
  _onPong() {
    if (this._hbTimeout) { clearTimeout(this._hbTimeout); this._hbTimeout = null; }
    this._hbPending = false;
  },
  _staleReconnect() {
    if (!this.connected) return;
    this._reconnecting = true;
    clearTimeout(this._retry);
    this._retryStep = 0;
    this.connect();
  },

  send(payload) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('WebSocket 未连接'));
      const id = ++this.msgId;
      /* 超时 timer 记进 pending，结算（成功/失败/超时）时清掉 —— 不留 no-op 定时器 */
      const timer = setTimeout(() => {
        if (this.pending[id]) { delete this.pending[id]; reject(new Error('请求超时')); }
      }, 15000);
      this.pending[id] = { resolve, reject, timer };
      this.ws.send(JSON.stringify(Object.assign({ id }, payload)));
    });
  },

  /* ---------------- 历史数据（数据卡 hover 曲线） ----------------
   * 走现有 WS 的 history/history_during_period：服务端代理已透传任意指令且代办 HA auth，
   * 前端无需 token、服务端无需新路由。返回 HA 原始 { "<eid>": [{s,t},...] }（解析交给
   * model/historySeries.js），失败时 reject，调用方显示错误态。
   * 缓存 5 分钟：hover 反复进出不重复打 HA 的 recorder（重查询），
   * 缓存只放内存（不写 storage），刷新页面即失效。演示模式没有 recorder，直接返回空。 */
  _histCache: {},

  async historyOf(eid, hours) {
    if (!eid) return [];
    const h = Number(hours) > 0 ? Number(hours) : 24;
    const key = eid + '|' + h;
    const cached = this._histCache[key];
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.data;
    if (this.demo || !this.connected) throw new Error('HA 未连接');
    const start = new Date(Date.now() - h * 3600 * 1000).toISOString();
    /* HA 现行命令（history 集成）：history/history_during_period + entity_ids 数组。
       老命令 history/period 已移除，发了会报 unknown_command。
       返回 result 是 { "<eid>": [{s,t},...] } 字典；解析在 historySeries.parseHistory。 */
    const r = await this.send({
      type: 'history/history_during_period', entity_ids: [eid],
      start_time: start, minimal_response: true, no_attributes: true,
    });
    const data = (r && r.result) || {};
    this._histCache[key] = { at: Date.now(), data };
    return data;
  },

  /* 调用服务。data = 服务数据（entity_id 自动拆到 target，其余进 service_data）。
   * HA websocket 的 call_service 要求 target（实体定位：entity_id/device_id/area_id）
   * 与 service_data（服务参数，如 brightness_pct/temperature）分开传 —— 混在 target 里
   * 会被 HA 拒绝：not a valid option at 'target.xxx' */
  async callService(domain, service, data) {
    const d = Object.assign({}, data || {});
    const eid = d.entity_id;
    delete d.entity_id;
    const target = eid ? { entity_id: eid } : {};
    if (this.demo) return demoCall(this, domain, service, target, d);
    return this.send({ type: 'call_service', domain, service, target, service_data: d });
  },

  /* ---------------- 演示模式（实现在 haDemo.js，薄委托保持方法签名不变） ---------------- */
  startDemo() { return startDemo(this); },
  stopDemo() { return stopDemo(this); },

  /* retrying 供 UI 区分「断线重连」与「首次连接」——展示页据此显示轻提示。
   * 其余字段保持原样，bridge.js 把整个对象写进 ha store。 */
  setStatus(s, msg) {
    this.emit('status', { status: s, message: msg || '', retrying: s === 'connecting' && this._reconnecting });
  },

  /* 工具 */
  getState(eid) { return eid ? this.entities.get(eid) : undefined; },
  isOn(eid) { const s = this.getState(eid); return s && (s.state === 'on' || (s.state !== 'off' && s.state !== 'unavailable' && s.state !== 'closed' && ['light', 'switch', 'fan'].includes((eid || '').split('.')[0]))); },
  /* 实体可读名的唯一出处：friendly_name 优先；取不到回退实体 id 尾段（下划线转空格，
   * 与 engine/cards.js 的标题兜底同一语义 —— 别再各自发明第三种拼法） */
  friendly(eid) { const s = this.getState(eid); return (s && s.attributes && s.attributes.friendly_name) || (eid || '').split('.').pop().replace(/_/g, ' '); },
  all() { return Array.from(this.entities.values()); },
  /* 单位拼接: ' °C' / ' %'（带前导空格，直接拼在 state 后面）；无单位 → '' */
  unitOf(st) {
    const u = st && st.attributes && st.attributes.unit_of_measurement;
    return u ? ' ' + u : '';
  },
  /* ---------------- 「开 / 合」判定统一入口 ----------------
   * 插件侧只有一个判定函数：register 顶层的 isOn(obj, get)。引擎侧只有 PluginEngine.isOnOf。
   * 这里再按上下文包两层，供 UI 直接调用：
   *   deviceIsOn(d)       有实例（2D 绘制 / 3D 标签高亮 / 统计）—— d = { entityId, type, style }
   *   entityIsOn(eid, t)  只有实体 id（设备列表 / 大屏快捷设备），合成 { entityId, type } 交给插件
   * 都回退到 HA.isOn（默认规则）。插件异常已在 PluginEngine.isOnOf 里 warn 并兜底，不会向外冒泡
   * （2D 是在重绘循环里逐个设备调的，一个异常会打断整个平面层的绘制）。 */
  deviceIsOn(d) {
    if (!d || !d.entityId) return false;
    const pe = window.PluginEngine;
    if (!pe || !pe.ready || typeof pe.isOnOf !== 'function') return !!this.isOn(d.entityId);
    // 老实例可能没写 type（放置早于该字段），按实体域兜底；门/窗调用方都会显式传 door/window
    const type = d.type || String(d.entityId).split('.')[0];
    const p = pe.isOnOf(type, d.style, d, (eid) => this.getState(eid));
    return p != null ? p : !!this.isOn(d.entityId);
  },

  /* 同一个判定，但只有实体 id（实体列表、大屏快捷设备这类没有实例/造型的场景）。
   * 插件 isOn 里依赖 fields 的判定拿不到绑定值，按「未绑定」处理 —— 插件侧要写宽容。 */
  entityIsOn(eid, type) {
    const pe = window.PluginEngine;
    const t = type || String(eid || '').split('.')[0];
    if (!pe || !pe.ready || typeof pe.isOnOf !== 'function') return !!this.isOn(eid);
    const p = pe.isOnOf(t, null, { entityId: eid, type: t }, (x) => this.getState(x));
    return p != null ? p : !!this.isOn(eid);
  },

  /* 卡片标题电源开关的统一入口：完全复用插件的 isOn 与 click（与 3D/2D 点击同一套）。
   * 与 view3d.toggleDevice 同判定：PluginEngine.clickSpec 决定发什么服务（插件 click / 内置默认），
   * deviceIsOn 决定当前开着发 off、关着发 on，callService 发出去。
   * obj = { entityId, type?, style? }；type 缺则按实体域兜底。无 click / 无默认 → 不可点。 */
  /* 点击 → 发服务（设备 / 门窗 / 卡片标题电源开关 / 兜底单开关的唯一实现）。
   * 门控与「发什么服务」全部问 PluginEngine，三处调用方不再各写一份：
   *   instanceClickSpec = 实例级「能不能点」（click:false / click:true / clickSvc / defaultOn）；
   *   clickSvcPair      = 实例在属性面板选的 HA 标准动作（优先级最高，整体替换插件 click）；
   *   clickSpec         = 插件声明 click / 内置默认（on/off/label/feedback/domain）。
   * on/off 可以是字符串服务名，也可以是插件自定义函数 fn(obj, api)：方向仍由 deviceIsOn 决定，
   * api 给 call/get/toast —— 函数可自由执行，且**无实体也允许**（不走域/实体校验）。
   * view3d.toggleDevice 只是本方法的转发。 */
  toggle(obj, typeOrKind) {
    if (!obj) return;
    const pe = window.PluginEngine;
    if (!pe || typeof pe.instanceClickSpec !== 'function') return;
    const type = typeOrKind || String(obj.entityId || '').split('.')[0];
    const spec = pe.instanceClickSpec(obj, type);   // 不可点 → 直接返回
    if (!spec) return;
    const entDomain = () => (String(obj.entityId || '').includes('.') ? String(obj.entityId).split('.')[0] : null);
    /* 域的来源（见 PluginEngine.clickSpec 的 domainDeclared）:
     *   插件显式声明 → 尊重（如 speaker 的 media_player.media_play）；
     *   框架回退的插件类型域 → 让位给绑定实体域。灯常被绑到 switch.*，
     *   若仍发 light.turn_off，服务端按域一致性跳过 → 有 WS 事件但状态不变。 */
    const ent = entDomain();
    const domain0 = spec.domainDeclared ? spec.domain : (ent || spec.domain);
    let on = spec.on || 'toggle';
    let off = spec.off || 'toggle';
    let label = spec.label;
    let feedback = spec.feedback === true;
    let domain = domain0;
    if (obj.clickSvc) {   // 实例级覆盖（面板「点击动作」下拉，优先级最高）
      const pair = (typeof pe.clickSvcPair === 'function') ? pe.clickSvcPair(obj.clickSvc) : null;
      if (pair) {
        on = pair.on; off = pair.off; label = pair.label; feedback = pair.feedback === true;
        domain = entDomain() || domain0;
      }
    }
    /* 方向判定必须把**完整实例**交给 deviceIsOn：复合 isOn（如「主实体开 且
     * 功率 > 0」）要读实例上的 fields 绑定（powerEntity 等）。这里若只挑
     * {entityId,type,style} 重建，插件 isOn 里的 obj.powerEntity 为 undefined
     * → 恒判「关」→ 运行中点关反而发出 turn_on，表现为「点了没反应」。
     * type 用上面归一化过的值覆盖，其余字段（fields 绑定）原样保留。 */
    const onNow = this.deviceIsOn(Object.assign({}, obj, { type }));
    const svc = onNow ? off : on;
    if (typeof svc === 'function') {           // 自定义函数形态（高级用法）：方向由 isOn 驱动
      const api = {
        obj,
        call: (dom, service, data) => this.callService(dom, service, data || {}),
        get: (eid) => (typeof this.getState === 'function' ? this.getState(eid) : null),
        toast: (msg) => { if (window.App) App.toast(String(msg)); },
      };
      try {
        Promise.resolve(svc.call(null, obj, api)).catch((err) => {
          if (window.App) App.toast('控制失败: ' + (err && err.message ? err.message : err));
        });
      } catch (err) {
        if (window.App) App.toast('控制失败: ' + (err && err.message ? err.message : err));
      }
      return;
    }
    if (!domain || !obj.entityId) return;
    this.callService(domain, svc, { entity_id: obj.entityId })
      .then(() => { if (feedback && window.App) App.toast((obj.name || this.friendly(obj.entityId) || '设备') + ' · ' + (label || svc)); })
      .catch((err) => { if (window.App) App.toast('控制失败: ' + (err && err.message ? err.message : err)); });
  },
};

/* 暴露到 window: 其它模块（插件引擎/实体搜索组件）用 window.HA 做特性检测 */
window.HA = HA;

/* 页面显隐 / 桌面壳宿主可见性 / 网络恢复的全局监听（模块单例，只注册一次）。
 * - 隐藏（标签页不可见 / macOS 浮层被 orderOut / App Nap 节流）→ suspend() 主动断开
 *   WebSocket，避免隐藏期间的增量堆积到重新显示时一次性补跑；
 * - 可见 → resume() 立即重连并等最新全量快照（10s 内多个可见事件只重连一次）；
 * - 桌面壳事件 ha3d:host-visibility 由原生窗口显隐时派发，force=true 强制丢弃旧队列。
 * _started 由 connect() 置位，避免首屏 pageshow / focus 抢在 bootStage 之前连第二次。 */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) HA.suspend();
    else HA.resume(false);
  });
  window.addEventListener('ha3d:host-visibility', (ev) => {
    const visible = !!(ev && ev.detail && ev.detail.visible);
    if (visible) HA.resume(true);
    else HA.suspend();
  });
  window.addEventListener('online', () => HA.reconnectNow());
  window.addEventListener('focus', () => HA.reconnectNow());
  window.addEventListener('pageshow', (ev) => { if (ev && ev.persisted) HA.reconnectNow(); });
}
