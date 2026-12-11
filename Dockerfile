# The builder installs the complete workspace to compile the browser application and the server bundle.
FROM node:24-bookworm-slim AS workspace
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && npm install -g pnpm@10.18.3 \
  && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/dsh-plugin/package.json ./packages/dsh-plugin/package.json

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build
# 运行层只需要 better-sqlite3 的 lib 和当前架构的预编译二进制；其余依赖已打进单文件 server bundle。
RUN set -eux; \
  native=$(node -p "process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'"); \
  mkdir -p /app/runtime-native/better-sqlite3/lib /app/runtime-native/better-sqlite3/prebuilds; \
  cp -L node_modules/better-sqlite3/package.json /app/runtime-native/better-sqlite3/; \
  cp -rL node_modules/better-sqlite3/lib/. /app/runtime-native/better-sqlite3/lib/; \
  cp -L "node_modules/better-sqlite3/prebuilds/${native}.node" /app/runtime-native/better-sqlite3/prebuilds/; \
  cp -L node_modules/better-sqlite3/LICENSE /app/runtime-native/better-sqlite3/

# Start from a clean base: no pnpm, compiler toolchain, pnpm store, or DSH plugin.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATA_DIR=/data
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --from=build /app/LICENSE ./LICENSE
COPY --from=build /app/package.json ./package.json
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/dist-server/server.mjs ./dist-server/server.mjs
COPY --from=build --chown=node:node /app/dist-server/server.mjs.LEGAL.txt ./THIRD_PARTY_NOTICES.txt
COPY --from=build --chown=node:node /app/runtime-native ./node_modules
USER node
# 校验 bundle 语法、SQLite 原生模块和当前架构的预编译文件都能被加载。
RUN node --check dist-server/server.mjs \
  && node --input-type=module -e "const {default: Database} = await import('better-sqlite3'); const db = new Database(':memory:'); if (db.prepare('SELECT 1 AS ok').get().ok !== 1) process.exit(1); db.close()"
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist-server/server.mjs"]
