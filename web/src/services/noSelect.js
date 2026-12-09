/*
 * noSelect.js — 全局禁止文本选中（展示页 / 编辑页 / 登录页共用）
 *
 * 为什么要做：展示页遍地是 pointer 拖拽手势（拖房间、上拖压缩舞台、横滚场景条）。
 * 页面文本默认 user-select: auto，鼠标拖着手势划过文字就把沿途文字拖蓝；手机上
 * 长按还会弹出「拷贝 / 查询 / 分享」系统气泡，手势本身也被打断。用户要求整个
 * 页面都不能选中文本，桌面与手机一致。
 *
 * 三层保险（缺一层就会在某些内核上漏）：
 *   1) style.css / login.css 的 `*` 规则：user-select: none + -webkit-touch-callout: none。
 *      主流 Chromium / WebKit 到这一步就够了 —— 文本不再起选区，长按也不再弹菜单。
 *   2) 本文件在 document 捕获阶段拦 selectstart：部分老 Android WebView / 国产内核
 *      对 CSS 的 user-select 支持不完整（或只对 body 生效），一个 preventDefault
 *      比赌内核实现更稳。
 *   3) 触屏设备再拦 contextmenu：Android WebView 长按文字的系统菜单走 contextmenu，
 *      纯 CSS 管不到。桌面鼠标右键刻意不动，保留「检查元素」等调试入口。
 *
 * 例外（必须放行，否则功能会坏）：
 *   - input / textarea / select：输入框要能点进去、要能选中一段改值；
 *   - contenteditable：富文本编辑位；
 *   - .selectable：显式开口子的展示文本（导入弹窗的安装密钥要一键全选）。
 */

/* 白名单标签：用 tagName 判断而不是 querySelector，便于在 node 测试里用假对象跑。 */
const ALLOW_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/**
 * 该节点是否允许起选区（自身或任一祖先命中白名单）。
 * @param {any} el 事件目标（可能是元素、document，甚至 null）
 * @returns {boolean}
 */
export function isSelectAllowed(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (ALLOW_TAGS.has(n.tagName)) return true;
    if (n.isContentEditable) return true;
    const cls = n.classList;
    if (cls && typeof cls.contains === 'function' && cls.contains('selectable')) return true;
  }
  return false;
}

/* 触屏判据：主指针是 coarse（手指）就认作移动端。桌面触屏笔记本的主指针通常仍是
 * fine（鼠标/触控板），会走桌面分支、保留右键菜单，不影响开发调试。 */
function coarsePointer() {
  return !!(typeof window !== 'undefined' && window.matchMedia
    && window.matchMedia('(pointer: coarse)').matches);
}

let installed = false;

/**
 * 装全局拦截。三个入口各调一次即可，重复调用无副作用（幂等）。
 * node 环境（单测）没有 document，直接跳过并返回 false。
 * @returns {boolean} 是否真的装上了
 */
export function installNoSelect() {
  if (installed || typeof document === 'undefined') return false;
  installed = true;

  // 拖动/长按起的选区：白名单外一律掐断。捕获阶段拦，避免被组件自己的监听截胡。
  document.addEventListener('selectstart', (e) => {
    if (!isSelectAllowed(e.target)) e.preventDefault();
  }, true);

  // 触屏长按的系统菜单（Android WebView 的「复制/全选/分享」走这条）。
  document.addEventListener('contextmenu', (e) => {
    if (!coarsePointer()) return;          // 桌面右键不动
    if (!isSelectAllowed(e.target)) e.preventDefault();
  }, true);

  return true;
}
