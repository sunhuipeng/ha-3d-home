'use strict';
/*
 * tests/auth-disabled.test.mjs — 未配置 HA3D_AUTH_USER/PASS 时的挂载行为。
 *
 * 关键点：鉴权开关在模块加载时定死，本文件独立起进程、清掉环境变量后再 require，
 * 验证「不挂 guard / 不挂全套 auth 路由，但仍保留 /auth/me 探测」。
 * 这样未启用时每个请求不再走 enabled 判断，也不会误把 login 等接口注册进来。
 */
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ha3d-auth-off-'));
process.env.HA3D_DATA_DIR = tmp;
process.env.HA3D_CUSTOM_DIR = path.join(tmp, 'custom');
delete process.env.HA3D_AUTH_USER;
delete process.env.HA3D_AUTH_PASS;
delete process.env.HA3D_AUTH_PASS_HASH;

const require = createRequire(import.meta.url);
const { createApp } = require('../server/index.js');

let home = null;
let base = '';

test.before(async () => {
  home = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => home.once('listening', resolve));
  base = 'http://127.0.0.1:' + home.address().port;
});

test.after(async () => {
  if (home) await new Promise((resolve) => home.close(resolve));
});

test('未启用鉴权：/api/auth/me 探测仍返回 enabled:false', async () => {
  const res = await fetch(base + '/api/auth/me');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { enabled: false, authenticated: true });
});

test('未启用鉴权：页面与 API（含编码路径）直接放行，不跳登录页', async () => {
  const page = await fetch(base + '/', { redirect: 'manual' });
  assert.notEqual(page.status, 302, '首页不该被 302 到登录页');
  const api = await fetch(base + '/%61pi/project');
  assert.notEqual(api.status, 401, '编码路径 /%61pi 不该被门禁拦');
});

test('未启用鉴权：全套 auth 路由不注册', async () => {
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 405, '未注册 auth.login 时应落到静态兜底的 405');
});
