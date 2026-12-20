# 每日签到面板 — Docker 镜像（Node 运行时，不依赖 Cloudflare）
#
# 一套代码两种跑法：Cloudflare Workers（wrangler deploy）和 Docker（本镜像），
# 面板代码 src/ 完全共用，差异由 docker/adapter.mjs 抹平。

FROM node:24-slim

WORKDIR /app

# telegram（gramjs）是 Telegram 签到（MTProto 用户身份）要用的；
# 其他站点零依赖，node:sqlite 是 Node 24 内置模块。
# --ignore-scripts：telegram 把 bufferutil 列为普通依赖，slim 镜像里没有 Python，
#   装它会触发 node-gyp 编译失败；跳过安装脚本后 bufferutil/utf-8-validate
#   会自动用纯 JS 回退（fallback.js），功能不受影响。
COPY package.json ./
RUN npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

# 无头浏览器签到（可选组件，默认不装）：构建时 --build-arg INSTALL_HEADLESS=1
# 才下载 Lightpanda 官方二进制（lightpanda-io/browser，Zig 写的无头浏览器，
# 走 CDP 协议）+ puppeteer-core。只做签到用不着整套 Chromium：
# Lightpanda 二进制约 74~78MB，镜像增量约 80~90MB（Chromium 方案是
# 400~600MB），运行时内存约 40~60MB。固定版本 + sha256 校验，校验不过
# 构建直接失败。node:24-slim 是 Debian（glibc），官方 linux 二进制可直接跑。
# 运行时再设 HEADLESS_BROWSER=1 才启用；不装时镜像与原来完全一致，
# puppeteer-core 也不进 CF Worker 构建路径。
ARG INSTALL_HEADLESS=0
ARG TARGETARCH
ARG LIGHTPANDA_VERSION=1.0.10
RUN if [ "$INSTALL_HEADLESS" = "1" ]; then \
      case "$TARGETARCH" in \
        amd64) LP_ARCH=x86_64; LP_SHA256=72b2d02b9deddbd168e9aef5ee57636fd016585413d26f6d5846d48944343e82 ;; \
        arm64) LP_ARCH=aarch64; LP_SHA256=3e48324f29e8894e37794f32d6169b8f5a69bbbeda4744389f8511f0ce6c1260 ;; \
        *) echo "INSTALL_HEADLESS 不支持架构: $TARGETARCH（仅 amd64/arm64）" >&2; exit 1 ;; \
      esac \
      && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
      && curl -fsSL -o /usr/local/bin/lightpanda \
           "https://github.com/lightpanda-io/browser/releases/download/${LIGHTPANDA_VERSION}/lightpanda-${LP_ARCH}-linux" \
      && echo "${LP_SHA256}  /usr/local/bin/lightpanda" | sha256sum -c - \
      && chmod +x /usr/local/bin/lightpanda \
      && apt-get purge -y curl && apt-get autoremove -y \
      && rm -rf /var/lib/apt/lists/* \
      && npm install --no-save --ignore-scripts --no-audit --no-fund puppeteer-core; \
    fi
COPY src/ ./src/
COPY public/ ./public/
COPY docker/ ./docker/

ENV NODE_ENV=production \
    PORT=8787 \
    DB_PATH=/data/checkin.sqlite

VOLUME ["/data"]
EXPOSE 8787

# /api/status 无需登录，适合做健康检查
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/status').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "docker/server.mjs"]
