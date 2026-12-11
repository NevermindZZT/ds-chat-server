# ds-chat-server 重构可行性分析与方案选择

> 状态：阶段 1–2 已在工作区实施并验证（2026-12-11），尚未提交；阶段 3 待真实指标触发。  
> 日期：2026-12-11  
> 范围：`server/`、`src/`、`Dockerfile`、构建与部署链  
> 实测环境：Linux x86_64、Node.js 22.23.4、pnpm 12.21.0；本机没有 Docker，因此镜像的“基础层”为估算值，其余为实测值。

## 0. 结论摘要

1. **不建议换语言重写。** 当前链路是 I/O 密集的流式代理，Node 不是首要瓶颈；把 Go/Rust 重写一遍，能减小镜像，但不会自动解决长会话的读写放大。
2. **真正的性能问题有两个：会话被当成一个整体 JSON 来存储和传输；服务端依赖没有打包，原生模块把镜像撑大了。**
3. 推荐 **渐进式重构（方案 A）**，按“两个必做 + 一个条件触发”推进：
   - **必做（第 1–2 周）**：
     - **A1 服务端打包 + 原生依赖裁剪**：镜像从约 160 MB 降到约 90 MB（压缩后约 50 MB → 约 33 MB），启动从约 620 ms 降到约 410 ms。
     - **A2 应用层压缩 + ETag/304 + 客户端缓存优先**：不依赖反向代理的压缩配置；长会话打开不再每次全量下载。
   - **条件触发（第 3–4 周）**：**A3 消息级增量持久化**。用真实会话数据在两周后决策：p95 会话 > 3 MB、保存 p95 > 80 ms、打开 p95 > 500 ms、或最大会话 > 10 MB 时进入；对长会话卡顿敏感可下调到 2 MB / 50 ms / 300 ms。
   - **A4 运行加固**（并行）：上传流式落盘、优雅关闭、日志级别、WAL checkpoint。
4. **不做**：Go/Rust 重写、微服务/Postgres、cluster/worker、把聊天逻辑整体搬回纯前端。在 <100 MB 目标下，node:sqlite/alpine 也不是必需项；只有打包后实测超预算时才作为备选。

### 0.1 已确认的部署约束（2026-12-11）

- **反向代理**：nginx/Caddy，但不保证 gzip/brotli 和 HTTP/2。因此 **应用层压缩必须自带**；同时需要在部署文档里给出关闭 SSE 缓冲的最小配置（nginx `proxy_buffering off`，Caddy `flush_interval -1`）。
- **并发规模**：约 2–3 个用户。单进程 Node + SQLite 足够，不做 cluster/worker/独立数据库；优化重心是长会话体验和镜像，而不是吞吐。
- **镜像目标**：<100 MB。A1 的打包 + 裁剪即可达到；node:sqlite 和 alpine 暂不进入主线。
- **MCP**：暂不使用 stdio，接入以 HTTP(S) 为主。保留现有代码，但回归和文档以 HTTP(S) 为准；后续确认不需要 stdio 时再移除对应依赖。
- **多设备**：只需刷新后同步。服务端保持权威快照，不做 WebSocket/实时推送/CRDT；用 revision 做乐观并发，旧标签页保存冲突时重载或合并后重试。

### 0.2 实施状态（2026-12-11）

已完成并验证：

- **A1 打包 + 裁剪**：服务端 esbuild 单文件 `dist-server/server.mjs` 2.8 MB（gzip 0.54 MB）；运行镜像只复制 `dist`、该 bundle、`better-sqlite3` 的 `lib` 与当前架构预编译二进制。模拟运行目录约 12 MB，启动到 health 408 ms（未打包 622 ms）。
- **A2 压缩 + 条件请求**：应用层 br/gzip（SSE 默认排除）、会话 GET `ETag`/`304`、`Cache-Control: private, no-cache`；客户端摘要保存 revision，先读 IndexedDB 再带 `If-None-Match` 校验。浏览器实测：冷缓存 200 + br，刷新 304，打开会话不再触发额外全量 PUT。
- **A4 加固**：SIGTERM/SIGINT 优雅关闭并在退出前 `wal_checkpoint(TRUNCATE)`（实测 WAL 从 214 KB 归零）；请求日志只记录 API，健康检查和静态资源不刷屏。
- **文档**：README/README.zh-CN 增加 nginx/Caddy 的 SSE 关闭缓冲配置。

待验证：Docker 实际镜像构建（本机无 Docker）、MCP HTTP(S)/Provider/搜索/TTS/ASR/ZIP 导入的全量回归；**阶段 3 尚未实施**，等真实会话指标。

---

## 1. 现状与约束

### 1.1 实际运行结构

```
浏览器 React SPA (src/)
  ├─ 渲染、Markdown/KaTeX/Mermaid、分支切换、输入、语音
  ├─ 会话状态在 Zustand，整会话副本在 IndexedDB
  └─ HTTP/SSE ──► Fastify (server/)
                    ├─ 认证、多账号、加密凭据
                    ├─ 会话/附件/指标持久化 (SQLite)
                    ├─ 模型代理：DeepSeek 原生 + OpenAI Chat/Responses/Anthropic 适配
                    ├─ MCP 工具轮次、Skills、压缩、搜索
                    └─ 静态站点 + 预压缩资源
```

聊天渲染仍然在浏览器里；服务端负责认证、代理、持久化、工具轮次和压缩。**所以“前端代码改成后端”并不是准确描述**：真正变化的是“无状态 Demo → 有状态、多账号服务”，而持久化单元直接沿用了 Demo 里“一个 Session 对象”的形态。

### 1.2 必须保持的能力

- 单容器、单 SQLite 文件（项目约束，不引入独立数据库容器）。
- Node.js 24+；现有 DSH 插件、历史 ZIP 导入导出、分支/重新生成/续写、自动压缩、Skills、MCP、搜索、多账号。
- 现有 API 与旧版客户端/插件至少保持一个版本的兼容。

---

## 2. 实测基线

### 2.1 镜像组成

| 组成 | 大小 | 说明 |
|---|---:|---|
| 生产依赖 `node_modules` | **70 MB** | `pnpm --filter ds-chat-server install --prod` 实测（解引用后） |
| ├─ better-sqlite3 | 28 MB | 8 个平台的预编译二进制 17 MB + 内置 SQLite 源码 9.9 MB |
| ├─ @modelcontextprotocol/sdk 闭包 | 13 MB | SDK 4.8 MB + zod 7.4 MB + hono 2.8 MB + ajv 2.2 MB 等 |
| └─ Fastify 生态及其余 | 29 MB | fastify 7.5 MB、ajv、glob、body-parser、@fastify/* 等 |
| 前端产物 `dist/` | **6.9 MB** | JS 3.16 MB（br 0.82 MB）、CSS 0.13 MB、KaTeX 字体 1.2 MB、预压缩副本 1.8 MB |
| 服务端源码 | 约 0.25 MB | 打包前 |
| 基础镜像 `node:24-bookworm-slim` | 约 80 MB（估） | 本机无 Docker，未直接实测 |
| **合计（未压缩）** | **约 160 MB** | 压缩层估算：基础层约 27 MB + 依赖 18.1 MB + 应用 3.9 MB ≈ **49 MB** |

构建镜像里的 pnpm store、编译工具链不会进入运行镜像，这一点当前 Dockerfile 已经做对了。

### 2.2 启动与内存

| 指标 | 实测 |
|---|---:|
| 启动到 `/api/v1/health` 可用（未打包） | 622 ms |
| 启动到 health 可用（esbuild 打包后） | **408 ms** |
| 空载 RSS（刚启动） | 约 91 MB |
| PUT/GET 23 MB 会话后峰值 RSS | **417 MB** |
| 上述操作 3 秒后 RSS | 241 MB |

Node 基线约 35–40 MB；Fastify 冷导入约 124 ms/+17 MB，MCP SDK 客户端冷导入约 225 ms/+18 MB。

### 2.3 会话接口的规模效应

合成会话（消息正文 + 思考块），在本机 loopback 上测得：

| 会话 JSON | PUT | GET | 备注 |
|---:|---:|---:|---|
| 1.55 MB | 28 ms | 12 ms | 无压缩、无 ETag |
| 7.76 MB | 66 ms | 42 ms | 同上 |
| 23.28 MB | **288 ms** | **161 ms** | 峰值 RSS 417 MB |

补充测量：

- 服务端 `GET /api/v1/sessions/:id` 响应头只有 `content-type/content-length/date/connection`，**没有 `content-encoding`、`etag`、`cache-control`**；即使客户端声明 `Accept-Encoding: gzip, br`，仍返回完整 7.76 MB。
- 同一份数据在服务端做 `JSON.stringify` / `JSON.parse` 的耗时：1.6 MB 约 5.8/2.7 ms；7.8 MB 约 26/8.6 ms；23 MB 约 78/27 ms（桌面 CPU，单次）。
- 反复写入 1.5 MB + 7.8 MB + 23 MB 三个会话后，SQLite 主文件 54 MB、WAL 23 MB，而有效 payload 合计 32.5 MB；说明整行重写带来了明显的空间/写入放大。

> 这些数字来自合成数据，绝对值会随消息内容变化；但“随会话线性增长、每轮全量重写”的趋势是稳定的。

### 2.4 前端体积与首屏

| 资源 | 原始 | Brotli |
|---|---:|---:|
| `main.js` | 588 KB | 161 KB |
| `main.css` | 111 KB | 未单独统计（约 15–20 KB） |
| 全部 JS（含懒加载 chunk） | 3.16 MB | 0.82 MB |
| KaTeX 字体（ttf/woff/woff2 三套） | 1.2 MB | — |

首屏 161 KB br 属于可接受范围；主要问题是**长会话的整对象序列化**，不是首屏 bundle。

---

## 3. 瓶颈诊断（按影响排序）

### 3.1 会话整体 JSON 的读写放大（首要）

代码事实：

- `server/db.js` 的 `saveSession` 每次 `INSERT ... ON CONFLICT DO UPDATE data=stringify(session)`，整行重写。
- 浏览器每轮 `persist` 会：整会话 `JSON.stringify` → 整会话写入 IndexedDB → 整会话 `PUT` 到服务端（`src/services/chat/db.ts`）。
- 打开会话时远程优先，`GET /api/v1/sessions/:id` 返回整会话；没有 ETag/压缩/增量。
- `POST /api/anthropic/v1/messages` 为了读取 `activeSkills`，每条消息请求都会 `getSession` 并 `JSON.parse` 整个会话（`server/index.js:694`）。

后果：

- 第 T 轮要写/传约 T 轮累积的字节数，整场会话的总写入是 O(T²)；长会话每轮越来越慢。
- 浏览器主线程每轮至少一次全量 stringify（7.8 MB 约 26 ms，低端手机 3–5 倍），并伴随一次大对象 structured clone 和一次大请求上传。
- 打开会话要完整下载 + 解析 + 重建；移动网络下体感明显。
- 单进程 Node 在解析/序列化 23 MB 时会阻塞事件循环 27–78 ms，并发流式请求会出现首字抖动。

### 3.2 依赖没有打包，原生模块和多平台预编译撑大镜像（首要）

- 生产依赖 70 MB，其中真正每台机器需要的 better-sqlite3 二进制只有 2.2 MB（linux-x64）；镜像里却带了 8 个平台共 17 MB。
- MCP SDK 的安装闭包 13 MB，其中包含完整的 zod/hono/ajv/express 生态；服务端实际只用到客户端传输层。
- 运行镜像完全没必要保留 pnpm 的 `.pnpm` 目录结构、源码和未使用的传输实现。

**已验证的可行解**：用 esbuild 将 `server/index.js` 打成单文件 ESM，`better-sqlite3` 作为 external；实测产物 2.6 MB（gzip 0.5 MB），health/login/静态资源/上传/会话读写均正常；再把 better-sqlite3 裁剪到 `lib` + 当前架构的 `.node` 后仅约 2.3 MB。运行层从约 77 MB 降到约 12 MB。

### 3.3 传输层缺少压缩与条件请求（高性价比）

- JSON API 完全不压缩；文本型会话 JSON 通常可压 3–5 倍，5 MB 会话在 20 Mbps 链路上从约 2 s 降到约 0.4 s。
- 没有 ETag/If-None-Match：同一设备重复打开未变化的会话仍全量下载。
- 客户端远程优先：本地 IndexedDB 已有完整副本，却先等网络；网络失败才回退本地。

### 3.4 次要问题

- 大文件上传 `part.toBuffer()` 全量进内存（上限 64 MB），并发上传会放大峰值内存。
- `logger: true` 对每个请求打 JSON 日志，健康检查/静态资源也打；生产日志量和 I/O 偏大。
- 没有优雅关闭：`SIGTERM` 时未 `app.close()`、未 checkpoint WAL；备份/升级依赖“先停容器”。
- 前端字体带了三套格式；favicon.svg 49 KB；预压缩同时保留 br+gz（约 1.8 MB）。这些是边角收益。

### 3.5 不是瓶颈的部分

- SSE 逐帧转发、DSML 过滤、工具轮次的状态机：每帧是微秒级工作，相对于模型/网络延迟可以忽略。
- Node 单线程本身：在当前“个人/小团队自托管”的规模下完全够用；只有并发流数量和单会话体积同时上来时才需要进一步隔离。
- Markdown 渲染：已做按耗时节流，消息组件有 `memo`；没有虚拟列表，但主要成本仍是整会话序列化。

---

## 4. 方案空间

| 方案 | 核心动作 | 镜像 | 运行性能 | 工作量 | 风险 | 兼容性 |
|---|---|---|---|---|---|---|
| **A. 渐进式重构（推荐）** | 打包+裁剪、压缩/ETag、消息级存储、加固 | 约 160 → **约 90 MB** | 长会话保存/打开数量级改善 | 4–6 周 | 中 | 高（分阶段兼容） |
| B. 前端主导 / local-first | 服务端只做认证、代理、附件；会话由客户端组装、增量同步 | 约 90 MB | 服务端 CPU/内存最低 | 6–8 周 | 中高 | 中（DSH 导入、多设备要重做） |
| C. Go/Rust 重写 | 重写 HTTP/SSE/适配器/MCP/SQLite/导入导出 | 约 25–40 MB | 并发与内存更好 | 8–12 周 | 高 | 低（生态与行为要重建） |
| D. 静态/API 拆分 | 静态站点走 nginx/CDN，API 独立部署 | 基本不变 | 首屏/缓存更好 | 1 周 | 低 | 高（但运维变复杂） |
| E. 只调参数 | 加压缩、加索引、调日志 | 不变 | 小幅 | 2–3 天 | 低 | 高 |

### 4.1 方案 A 的分项

- **A1 服务端打包 + 原生依赖裁剪**：esbuild 单文件 + 只保留当前架构的 better-sqlite3；Docker 运行层不再需要 pnpm/node_modules 树。
- **A2 传输与缓存**：JSON 压缩（排除 SSE）、ETag/304、客户端缓存优先。
- **A3 消息级增量持久化**：会话元数据与消息分表；保存时 diff，只写变化的消息；GET 支持 ETag，后续支持按 revision 取增量。
- **A4 运行加固**：流式上传、优雅关闭、WAL checkpoint、日志级别、请求时延指标。
- **可选 A5**：`node:sqlite` 去掉最后一个原生依赖；alpine 基础镜像；字体只留 woff2。仅在 A1–A3 后仍未达到镜像目标时做。

### 4.2 为什么推荐 A 而不是 B/C

- **B（local-first）** 会把分支、压缩、导入导出、冲突处理重新摊回前端，和 DSH 导入、多设备同步、服务端权威历史冲突；收益主要是省服务端 CPU，而当前 CPU 并不是瓶颈。
- **C（Go/Rust）** 需要重建 SSE 适配、MCP、SQLite、ZIP、加密、账号体系；即使重写，如果仍然“整会话一个对象”，长会话问题依旧。除非未来有明确的并发/镜像硬指标，否则投入产出不成立。
- **D** 是部署优化，不解决数据形态；可以作为 A 的补充（反向代理负责 TLS/压缩/HTTP2），但不能替代 A。
- **E** 只能缓解表象，无法解决 O(n²)。

---

## 5. 推荐方案详细设计

### 5.1 阶段 0：基线与护栏（1–2 天）

- 准备固定测试数据：1.5 / 5 / 10 MB 会话，含分支、思考块、附件引用、压缩摘要、Skills。
- 记录基线：镜像大小（压缩/未压缩）、启动时间、空载/峰值 RSS、会话 API p50/p95、首字节、前端首屏。
- 增加两个 CI 预算：镜像大小、前端 bundle 大小；超出即失败。
- 加最小请求指标：路由、状态码、耗时、响应字节；慢请求（>500 ms）单独告警日志。

### 5.2 阶段 1：服务端打包 + 镜像裁剪（约 1 周）

**构建**

- 新增 devDependency：`esbuild`（固定版本）。
- 新增 `scripts/build-server.mjs`：
  - `entryPoints: ['server/index.js']`
  - `bundle: true`、`platform: 'node'`、`format: 'esm'`、`target: 'node24'`
  - `external: ['better-sqlite3']`
  - banner 注入 `createRequire`，保证 CJS 依赖可用
  - `legalComments: 'external'`，产出第三方许可证文件
  - 产物：`dist-server/server.mjs`
- `pnpm build` 串联：rspack → precompress → esbuild。

**运行镜像**

- 只复制：`dist/`、`dist-server/server.mjs`、裁剪后的 `better-sqlite3`（`package.json` + `lib/` + `prebuilds/linux-<arch>.node`）。
- 多架构用 `ARG TARGETARCH` 映射到 `x64` / `arm64`；在 builder 里生成裁剪目录，避免运行层做删除。
- 保留现有 healthcheck；启动命令改为 `node server/index.mjs`（或 `node dist-server/server.mjs`，相应调整 `ROOT`）。
- 运行层不再需要 pnpm、python、make、g++。

**已验证**

- 产物 2.8 MB（gzip 0.54 MB）。
- 启动 408 ms（对比 622 ms）。
- health、登录、静态 br、multipart 上传/下载、会话 PUT/GET、压缩、304、优雅关闭均通过。

**仍需回归**

- MCP HTTP(S)、Provider 适配、搜索、TTS/ASR、历史 ZIP 导入/替换、Skills 导入、DSH 配对与导入（stdio MCP 暂不在本次范围）。
- 打包后 stack trace 可读性：生产不带 sourcemap，构建产物保留 sourcemap 作为 CI artifact。
- 许可证：运行层附带 esbuild 的 `THIRD_PARTY_NOTICES.txt` 和 better-sqlite3 的 LICENSE；第三方依赖清单仍建议在发布前补全。

### 5.3 阶段 2：传输与缓存（必做；约 1 周，可与阶段 1 并行）

代理的压缩/HTTP2 状态不可控，所以压缩必须在应用内完成；代理只作为二次优化。

- 注册压缩：仅压缩 JSON/文本，阈值 1 KB；**显式排除 SSE**（`/api/anthropic/v1/messages`、`/api/v1/dsh/messages`），避免代理/插件缓冲破坏流式。
- 部署文档补充 SSE 配置：nginx `proxy_buffering off; proxy_read_timeout 3600s;`；Caddy `reverse_proxy` 的 `flush_interval -1`。应用已发送 `x-accel-buffering: no`，但不能假设代理一定遵守。
- `GET /api/v1/sessions/:id`：
  - `ETag: W/"<sessionId>-<revision>"`
  - `Cache-Control: private, no-cache`
  - 命中 `If-None-Match` 返回 304（空 body）
- 客户端：
  - 冷启动先读 IndexedDB 立即渲染，再带 `If-None-Match` 后台校验；304 不重写本地，200 替换并落盘。
  - 会话列表也做本地缓存优先（可选）。
- 验收：5 MB 会话首次打开传输量下降 3–5 倍；未变化会话二次打开接近 0 传输。

> 若代理已开启压缩，应用层压缩的边际收益会变小（通常不会重复压缩）；但 ETag/304 和客户端缓存优先仍然有效。实现时以“代理不压缩”为默认假设。

### 5.4 阶段 3：消息级增量持久化（约 2 周）

**Schema v2**

```sql
CREATE TABLE session_messages (
  user_id    TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  position   INTEGER NOT NULL,
  payload    TEXT NOT NULL,          -- 单条消息的 JSON（含 blocks/usage/error 等）
  PRIMARY KEY (user_id, session_id, message_id)
);
CREATE INDEX session_messages_order
  ON session_messages(user_id, session_id, position);

-- chat_sessions 保留元数据：
-- title, created_at, updated_at, revision, root_message_id,
-- model, effort, active_skills, compaction
```

- 消息仍以 JSON 存储，不把 block 拆表：block 类型还在演进，拆表会让迁移和导入导出变脆。
- `parentId` / `selectedChildId` 放在 payload 内，保持分支语义不变。
- `active_skills` 独立成列，聊天请求不再解析整会话。

**写入**

- 保留 `PUT /api/v1/sessions/:id` 的整会话格式（旧客户端/插件兼容）：
  - 服务端读取现有 message_id 集合与 payload 哈希，只 upsert 变化的消息、删除缺失的消息。
  - 单事务内更新元数据并 `revision += 1`。
- 新增增量格式（可选，阶段 4 客户端使用）：
  - `POST /api/v1/sessions/:id/messages`：`{ baseRevision, messages: [...], removedIds: [...] }`
  - 冲突返回 409 + 当前 revision；客户端拉取最新会话，按 message id 合并本端未保存的新消息后重试一次；无法合并则重载并提示。
- 多设备只要求刷新同步：不需要推送通道；服务端 revision 是唯一权威版本。旧标签页的保存必须带 `baseRevision`（或 `If-Match`），避免静默覆盖其他设备的新消息。
- 导入/替换仍走批量事务，一次写入所有消息。

**读取**

- `getSession` 由 meta + 按 position 排序的 rows 组装，返回结构不变。
- ETag 用 revision；后续可加 `?since=<revision>` 返回增量，但第一阶段不必做。
- 迁移：新增 `schema_meta`；启动时若存在旧 `chat_sessions.data`，先复制数据库备份，再逐会话解析、写入消息行、清空 data。迁移失败要能明确报错并保留旧数据。
- 回滚：发布说明要求升级前备份；降级需恢复备份（新写入的行旧版本读不到）。这是本方案最大的数据风险，必须用真实旧库做迁移演练。

**预期收益**

- 单轮写入从整会话（5 MB 级）降到变化消息（KB 级）。
- DB/WAL 增长接近线性；23 MB 会话的 PUT/GET 不再触发数百毫秒的整行重写。
- 仍保留整会话 GET 的兼容性；后续再决定是否分页。

### 5.5 阶段 4：客户端增量同步（约 1–2 周）

- `persist` 带 dirty 信息：新增/更新的 message id、删除的 id、元数据是否变化；没有 dirty 信息时回退全量 PUT。
- IndexedDB 可继续保持整会话（改动小），也可以升级为按消息存储（主线程 structured clone 更小）；建议先做服务端增量，再按实测决定是否拆本地存储。
- 409 冲突：拉取服务端最新会话，按 message id 合并本端尚未保存的新消息；若无法安全合并，替换本地缓存并提示一次。聊天场景以服务端为准，不做 CRDT。
- 刷新同步语义：页面刷新/重新打开时以服务端快照为准；标签页保持打开时不接收其他设备的实时更新（符合“刷新后同步”的要求）。
- 缓存优先：`ensureSessionLoaded` 先读本地，再后台校验；切换会话时不再等待网络。

### 5.6 阶段 5：运行加固（约 3–5 天，可并行）

- 上传：`pipeline(part.file, createWriteStream(tmp))` 流式落盘；需要传给 Provider 时再按需读取，避免 64 MB 双份 buffer。
- 优雅关闭：`SIGTERM/SIGINT` → 停止接收 → `app.close()` → `PRAGMA wal_checkpoint(TRUNCATE)` → `db.close()`。
- 日志：`LOG_LEVEL` 环境变量；health/static 不打 info；慢请求单独记录。
- SQLite：保持 WAL、`busy_timeout`；大批量导入后 checkpoint；定期 `PRAGMA optimize`。
- 内存：Compose 增加 `mem_limit` 建议值；Node `--max-old-space-size` 可配置。

### 5.7 可选 A5（<100 MB 目标下暂不做）

- **先以 A1 实测镜像为准**：预计约 90 MB，落在预算内；不需要为了体积引入数据库或基础镜像风险。
- 如果打包后仍略超 100 MB，按优先级选择：
  1. 字体只保留 woff2、favicon 压缩、只保留 br：约 1.5 MB；
  2. alpine：可再省约 25–30 MB；因为暂不使用 stdio MCP，musl 的主要兼容风险已经消除，但仍需回归 HTTP(S) MCP、时区、DNS 和 better-sqlite3 的 musl 预编译；
  3. `node:sqlite`：可去掉最后 2.3 MB 原生依赖，但需在 Node 24 上验证 WAL/事务/错误语义，暂不作为主线。

---

## 6. 里程碑与验收

| 阶段 | 时间 | 交付 | 验收 |
|---|---|---|---|
| 0 | 1–2 天 | 基线脚本、真实会话埋点、CI 预算 | 数字可重复 |
| 1 | 1 周 | 打包 + 裁剪镜像 | 未压缩 < 100 MB；启动 < 500 ms；全功能回归 |
| 2 | 1 周 | 应用层压缩/ETag/缓存优先 + SSE 部署说明 | 5 MB 会话二次打开 304；首次传输下降 ≥ 3× |
| 3 | 条件触发，2 周 | 消息级存储 + 迁移 | 5 MB 会话单轮写 < 10 ms；迁移演练通过 |
| 4 | 条件触发，1–2 周 | 客户端增量 + revision 冲突处理 | 单轮请求体 < 100 KB（常规轮次） |
| 5 | 3–5 天 | 加固与压测 | 2–3 用户并发下无事件循环长阻塞 |

**阶段 3 决策门（第 2 周末）**：从真实使用中采集会话大小、保存耗时、打开耗时。满足任一条件即进入阶段 3：
- p95 会话 > 3 MB，或最大会话 > 10 MB；
- 保存 p95 > 80 ms；
- 打开 p95 > 500 ms；
- 出现同账号多标签页/多设备覆盖，或用户可感知的长会话卡顿。

如果对卡顿更敏感，可把阈值下调到 2 MB / 50 ms / 300 ms。否则先发布阶段 1+2，阶段 3 排入下一迭代。按当前 2–3 用户规模，阶段 1+2 约 2 周可上线；阶段 3 不阻塞前两步。

**目标值（建议）**

- 镜像：未压缩 < 100 MB，压缩后 < 35 MB。
- 启动：< 500 ms 到 health。
- 会话：5 MB 会话首次打开（20 Mbps、gzip）< 1.5 s；未变化会话 < 50 ms；单轮保存 < 10 ms。
- 内存：10 MB 会话操作后 RSS < 200 MB；空载 < 120 MB。
- 兼容：历史 ZIP 导入导出、DSH 导入、MCP、Provider、搜索、TTS/ASR、上传全部回归通过。

---

## 7. 风险清单

| 风险 | 影响 | 缓解 |
|---|---|---|
| 打包后动态导入/资源路径失效 | 某些 MCP 传输或静态资源 500 | 全功能回归；保留未打包启动方式作为回退；CI 冒烟 |
| better-sqlite3 裁剪错架构 | 容器启动失败 | 用 `TARGETARCH` 明确映射；启动自检；多架构构建验证 |
| 许可证/合规 | 分发风险 | esbuild `legalComments: external` + 第三方许可证清单 |
| 数据迁移失败/丢失 | 严重 | 迁移前自动备份；事务；真实旧库演练；失败保留旧列；发布说明 |
| 增量同步冲突 | 覆盖其他设备修改 | 保存带 baseRevision/If-Match；409 → 合并本端新消息或重载提示 |
| 压缩影响 SSE | 流式卡顿/延迟 | 明确排除 SSE 路由；部署文档给出 nginx/Caddy 关缓冲配置；经真实代理实测 |
| ETag + Cookie 认证 | 共享缓存泄露 | `Cache-Control: private`；不引入共享缓存 |
| node:sqlite 稳定性 | 数据库行为差异 | 暂不做；仅超预算时评估 |
| alpine 兼容性 | musl 下 HTTP(S) MCP/时区/DNS 差异 | <100 MB 目标下不做；仅超预算时作为备选并回归 |
| 长会话仍有上限 | 极端会话内存高 | 自动压缩已有；增加会话大小告警/软上限 |

---

## 8. 已确认与待验证

**已确认**

- 代理：nginx/Caddy；压缩/HTTP2 不保证 → 应用层压缩 + SSE 部署说明。
- 并发：约 2–3 用户 → 单进程；不做 cluster/worker。
- 镜像：<100 MB 足够 → 打包 + 裁剪即可。
- MCP：暂不做 stdio，以 HTTP(S) 为主。
- 多设备：只需刷新后同步 → 服务端权威快照 + revision 校验，不做实时推送。

**待验证**

1. **真实最大会话**：阶段 0 埋点 1–2 周，决定阶段 3 是否触发。
2. **打包后的实际镜像**：本机无 Docker，预计约 90 MB；若超过 100 MB，再评估字体裁剪或 alpine。
3. **代理是否可改配置**：SSE 必须关闭缓冲；如果代理配置不可控，需要把这条列为部署前置条件。
4. **同账号多设备的使用频率**：如果几乎不存在，revision 冲突处理可以更简单（冲突直接重载）。

---

## 9. 附：测量方法与复现

- 镜像组成：在临时目录用 `pnpm --filter ds-chat-server install --prod --frozen-lockfile --ignore-scripts` 安装，`du -shL node_modules`；依赖闭包按 `.pnpm` 目录解引用统计。
- 会话接口：临时 `DATA_DIR` + 独立端口启动服务，登录后 `PUT/GET /api/v1/sessions/:id`，用 `curl -w` 记录 `time_total`/`size_download`。
- JSON 成本：Node `JSON.stringify/parse` 循环 5 次取平均。
- 打包验证：esbuild 0.28.2，`--bundle --platform=node --format=esm --target=node24 --external:better-sqlite3`；产物放入临时运行目录，复制 `dist` 后跑 health/login/静态/上传/会话。
- 未做：Docker 镜像实际构建（本机无 Docker）、真实用户数据、移动端实测、2–3 用户并发压测。这些应在阶段 0 补齐。
