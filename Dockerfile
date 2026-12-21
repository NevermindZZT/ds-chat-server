# The builder installs the complete workspace to compile the browser application and the server bundle.
FROM node:24-bookworm-slim AS workspace
WORKDIR /app
# better-sqlite3 ships prebuilt binaries and esbuild downloads one, so the builder
# needs no compiler toolchain (and skipping apt keeps builds independent of Debian mirrors).
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV NPM_CONFIG_REGISTRY=$NPM_REGISTRY
RUN npm install -g pnpm@10.18.3
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/dsh-plugin/package.json ./packages/dsh-plugin/package.json

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# 运行层只需要 better-sqlite3 的 lib 和当前架构的预编译二进制；其余依赖（含 unpdf、
# tesseract.js API 与独立 OCR worker）已打进 server bundle / dist-server/ocr。
# 运行时使用 Alpine（musl），因此复制 linuxmusl-* 预编译文件，避免再带一层 glibc。
RUN set -eux; \
  native=$(node -p "process.arch === 'arm64' ? 'linuxmusl-arm64' : 'linuxmusl-x64'"); \
  mkdir -p /app/runtime-native/better-sqlite3/lib /app/runtime-native/better-sqlite3/prebuilds; \
  cp -L node_modules/better-sqlite3/package.json /app/runtime-native/better-sqlite3/; \
  cp -rL node_modules/better-sqlite3/lib/. /app/runtime-native/better-sqlite3/lib/; \
  cp -L "node_modules/better-sqlite3/prebuilds/${native}.node" /app/runtime-native/better-sqlite3/prebuilds/; \
  cp -L node_modules/better-sqlite3/LICENSE /app/runtime-native/better-sqlite3/

# Alpine keeps the runtime layer small; the entrypoint repairs existing volume
# ownership and then drops privileges, so old root-owned chat_data volumes still boot.
FROM node:24-alpine AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATA_DIR=/data HOME=/home/node
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/dist-server/server.mjs ./dist-server/server.mjs
COPY --from=build --chown=node:node /app/dist-server/ocr ./dist-server/ocr
COPY --from=build --chown=node:node /app/dist-server/server.mjs.LEGAL.txt ./THIRD_PARTY_NOTICES.txt
COPY --from=build --chown=node:node /app/runtime-native ./node_modules
COPY --from=build --chown=node:node /app/docker-entrypoint.mjs ./docker-entrypoint.mjs
# 校验 bundle 语法、SQLite 原生模块和 musl 预编译文件都能被加载。
RUN node --check dist-server/server.mjs && node --check dist-server/ocr/worker.cjs \
  && node --input-type=module -e "const {default: Database} = await import('better-sqlite3'); const db = new Database(':memory:'); if (db.prepare('SELECT 1 AS ok').get().ok !== 1) process.exit(1); db.close()"
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "/app/docker-entrypoint.mjs"]
