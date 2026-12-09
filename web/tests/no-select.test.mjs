import test from 'node:test';
import assert from 'node:assert/strict';
import { isSelectAllowed, installNoSelect } from '../src/services/noSelect.js';

/* 假元素：noSelect.js 只用到 nodeType / tagName / parentElement / isContentEditable /
 * classList.contains，用最小对象就能在 node 里跑（不需要 jsdom）。 */
function mk(tag, { cls = [], parent = null, editable = false } = {}) {
  return {
    nodeType: 1,
    tagName: tag,
    parentElement: parent,
    isContentEditable: editable,
    classList: { contains: (c) => cls.includes(c) },
  };
}

test('isSelectAllowed: 普通展示文本不放行（卡片文案 / 房间名）', () => {
  assert.equal(isSelectAllowed(mk('SPAN')), false);
  assert.equal(isSelectAllowed(mk('DIV')), false);
  assert.equal(isSelectAllowed(mk('BUTTON')), false);
});

test('isSelectAllowed: 输入类控件放行（否则点不进 / 改不了值）', () => {
  assert.equal(isSelectAllowed(mk('INPUT')), true);
  assert.equal(isSelectAllowed(mk('TEXTAREA')), true);
  assert.equal(isSelectAllowed(mk('SELECT')), true);
});

test('isSelectAllowed: 输入控件内的子节点靠祖先链放行', () => {
  // Element Plus 的 el-input 里文本节点偶尔会成为事件目标；真实 DOM 里是 input 本身，
  // 这里验证「向上找到白名单元素」这条链路成立。
  const ta = mk('TEXTAREA');
  const span = mk('SPAN', { parent: ta });
  assert.equal(isSelectAllowed(span), true);
});

test('isSelectAllowed: contenteditable 与 .selectable 白名单', () => {
  assert.equal(isSelectAllowed(mk('DIV', { editable: true })), true);
  const code = mk('CODE', { cls: ['selectable'], parent: mk('DIV', { cls: ['imp-key-row'] }) });
  assert.equal(isSelectAllowed(code), true);
});

test('isSelectAllowed: 白名单之外的祖先不放行（防误判整块容器）', () => {
  const btn = mk('BUTTON', { cls: ['tb-btn'] });
  const span = mk('SPAN', { parent: btn });
  assert.equal(isSelectAllowed(span), false);
});

test('isSelectAllowed: 非元素目标（null / document）一律不放行', () => {
  assert.equal(isSelectAllowed(null), false);
  assert.equal(isSelectAllowed({ nodeType: 9 }), false);
});

test('installNoSelect: node 环境没有 document 时安全跳过', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(installNoSelect(), false);
});
