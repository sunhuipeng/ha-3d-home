'use strict';
/* 一键启动：后端(8077, dev 认证) + 前端 Vite(5190, HMR)，无需额外依赖。
 * 后端用 node -r ./server/dev-auth.cjs 预加载默认管理员账号（admin/admin），
 *   与 npm run serve 的 -r 预加载等价，但不带 --watch（避免与 Vite HMR 双重重启）。
 * 前端 cwd 固定在 web/，且 Vite 配置里 fs.allow 已放开仓库根，可读 package.json。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const children = [];

function start(name, cmd, args, cwd) {
  const child = spawn(cmd, args, {
    cwd: cwd || root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  children.push(child);
  child.on('exit', (code) => {
    if (code && code !== 0) shutdown(code);
  });
}

function shutdown(code = 0) {
  children.forEach((c) => { if (!c.killed) c.kill(); });
  process.exit(code);
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

// 后端：预加载 dev-auth.cjs（默认 admin/admin），等价于 npm run serve
start('api', process.execPath, ['-r', './server/dev-auth.cjs', path.join(root, 'server', 'index.js')]);
// 前端：Vite HMR，代理 /api 到 8077
start('web', path.join(root, 'web', 'node_modules', '.bin', 'vite'), [], path.join(root, 'web'));
