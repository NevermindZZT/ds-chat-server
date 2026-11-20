# The builder installs the complete workspace to compile the browser application.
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

# Only the root server's production dependencies belong in the runtime image.
# better-sqlite3@13.2.0 ships Linux prebuilds for amd64 and arm64 in the lockfile.
FROM workspace AS production-dependencies
RUN pnpm --filter ds-chat-server install --prod --frozen-lockfile

# Start from a clean base: no pnpm, compiler toolchain, pnpm store, or DSH plugin.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 DATA_DIR=/data
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/LICENSE ./LICENSE
USER node
# Check all direct runtime imports and the SQLite prebuild for each target architecture.
RUN node --input-type=module -e "await Promise.all(['fastify','@fastify/multipart','@fastify/static','@modelcontextprotocol/sdk/client/index.js','fflate'].map((name) => import(name))); const {default: Database} = await import('better-sqlite3'); const db = new Database(':memory:'); if (db.prepare('SELECT 1 AS ok').get().ok !== 1) process.exit(1); db.close()"
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
