# HA 3D Home — 轻量全屋智能 3D 可视化
#
# 镜像即全部内置资产：assets（模型 + 插件）直接打进镜像，升级镜像 = 升级内置资产。
# 用户数据全部走挂载卷：
#   /data           连接配置 + 户型项目 + 贴图（首启缺什么补什么，已有不动）
#   /custom         用户自定义模型与插件（models/ plugins/；家具走 studio 发布的家具包），
#                   镜像只建目录，永不写入，升级/重启不丢
#
# 前端构建：web/ 用 Vite 打包，产物（index/edit.html / 资源）落到镜像的 public/，
# 由后端 serveStatic 的 PUBLIC_DIR 默认根托管。bundle 资源目录改名为 static，
# 与数据目录 /assets/、/custom/ 不冲突：serveStatic 只对这两个前缀走特殊根目录，其余都回
# PUBLIC_DIR 根查找，即 /static/*.js 命中 /app/public/static/*。vite.config.js 不改，只在
# 构建命令里传 --assetsDir static，前端默认 base 仍是 /，dev 不受影响。

# npm 源：默认走国内镜像。构建机直连 registry.npmjs.org 会 ETIMEDOUT（2026-12-09 实测
# splaytree 拉不下来直接失败），npmmirror 是同一份 tarball（integrity 不变）。
# 需要换回官方源：docker build --build-arg NPM_REGISTRY=https://registry.npmjs.org .
ARG NPM_REGISTRY=https://registry.npmmirror.com

# ---------- Stage 1: 前端构建 ----------
FROM node:22-alpine AS web-build
ARG NPM_REGISTRY
WORKDIR /web
COPY web/package.json web/package-lock.json ./
# replace-registry-host=npmjs：lock 里若还残留 registry.npmjs.org 的 resolved（历史 install
# 混进来的），安装时一并改写到上面这个源，否则 npm ci 仍会去撞官方源。
RUN npm config set registry "$NPM_REGISTRY" \
 && npm config set replace-registry-host npmjs \
 && npm config set fetch-retries 5 \
 && npm config set fetch-retry-mintimeout 20000 \
 && npm config set fetch-retry-maxtimeout 120000 \
 && npm ci --no-audit --no-fund
COPY web/ ./
# web/src/version.js 在编译期 import '../../package.json'（唯一版本出处 = 仓库根 package.json）。
# 容器里 /web/src 上溯两级是 /，必须把根 package.json 放到 /package.json，否则 Rollup 会报
# Could not resolve "../../package.json"。push-image.sh 先升版再 build，所以内联的版本号与镜像 tag 一致。
COPY package.json /package.json
# bundle 资源目录改为 static，不与数据目录 /assets/、/custom/ 冲突（不改 vite.config.js）
RUN npm run build -- --assetsDir static

# ---------- Stage 2: 运行层 ----------
FROM node:22-alpine
ARG NPM_REGISTRY
WORKDIR /app

# 生产模式: 默认不打印任何日志（排查时 docker run -e HA3D_LOG=1 打开）
ENV NODE_ENV=production \
    PORT=8099 \
    HA3D_DATA_DIR=/data

# 服务端入口 server/ 与各模块；express 是唯一生产依赖
COPY server ./server
COPY package.json ./
RUN npm config set registry "$NPM_REGISTRY" \
 && npm config set replace-registry-host npmjs \
 && npm config set fetch-retries 5 \
 && npm install --omit=dev --no-audit --no-fund

# 前端构建产物 → public/（后端以 PUBLIC_DIR 为默认根托管；
# 资源在 /static/ 下，不与数据目录 /assets/、/custom/ 冲突，也不会覆盖内置资产）
COPY --from=web-build /web/dist ./public

# 内置数据资产（模型 + 插件 + catalog）：直接打进镜像，升级镜像即升级资产
COPY assets ./assets

# 默认数据种子（config.json / project.json）
COPY deploy/seed/data ./seed/data

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data /custom

VOLUME ["/data", "/custom"]
EXPOSE 8099

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server/index.js"]
