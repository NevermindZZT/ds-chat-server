# DeepSeek Chat

[![Version](https://img.shields.io/badge/version-0.5.1-blue)](https://github.com/NevermindZZT/ds-chat-server/releases)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Docker Pulls](https://img.shields.io/docker/pulls/nevermindzzt/ds-chat-server)](https://hub.docker.com/r/nevermindzzt/ds-chat-server)
[![npm](https://img.shields.io/npm/v/@nevermindzzt/dsh-chat-server)](https://www.npmjs.com/package/@nevermindzzt/dsh-chat-server)
[![Release](https://github.com/NevermindZZT/ds-chat-server/actions/workflows/release.yml/badge.svg)](https://github.com/NevermindZZT/ds-chat-server/actions/workflows/release.yml)

[English](README.md) | 简体中文

本项目基于 DeepSeek 官方 [Chat Demo](https://github.com/deepseek-ai/chat-demo)，提供**单容器自托管网站服务**，并附带在 DSH 内直接打开同一聊天页面的插件。保留 React UI 的会话分支、流式回答/思考、搜索与链接阅读、文件、语音、Markdown、主题、多语言和 ZIP 历史能力；Node.js 24+ 服务端代理 DeepSeek API，并将账户、会话、设置、指标和附件保存在持久化 SQLite 数据文件中。服务支持 MCP、Skills，并提供位于 `packages/dsh-plugin` 的 DSH 插件。

## Docker Compose 部署

1. 将 `.env.example` 复制为 `.env`。
2. 首次启动管理员使用 `ADMIN_USERNAME` / `ADMIN_PASSWORD`（默认 `admin` / `admin123`），首次登录会强制修改密码。请在首次启动前设置 `ADMIN_USERNAME`；之后不能在应用内修改。对外开放前必须更换默认密码。
3. 拉取并启动唯一的应用容器：

```sh
docker compose pull
docker compose up -d
```

发布镜像为 `nevermindzzt/ds-chat-server`（标签：`latest` 与版本号）。如需从源码构建，使用 `docker compose up -d --build`；需要本地 npm 镜像时可执行 `docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t ds-chat-server .`。等价的 `docker run`：

```sh
docker run -d --name ds-chat-server --env-file .env \
  -p 127.0.0.1:8080:3000 -v chat_data:/data \
  nevermindzzt/ds-chat-server:latest
```

打开 <http://127.0.0.1:8080>。

如果只需要从 Docker Hub 拉取镜像、不在本地构建，使用 [`compose.hub.yaml`](compose.hub.yaml)：

```sh
docker compose -f compose.hub.yaml pull
docker compose -f compose.hub.yaml up -d
```

`CHAT_SERVER_IMAGE_TAG` 用于选择镜像标签（默认 `0.5.1`，可设为 `latest` 使用最新发布版本）。在 **设置 → 数据管理** 配置 DeepSeek API Key，或设置 `DEEPSEEK_API_KEY` 环境变量，用于 DeepSeek 内置模型、语音输入和朗读；只使用自定义模型供应商时不需要 DeepSeek Key。自定义模型的搜索还可以在 **设置 → 数据管理 → 联网搜索** 配置 Tavily Key，或设置 `TAVILY_API_KEY` 环境变量。用户输入的 API Key 会加密后保存在服务端。SQLite 数据库、上传原件、Skills 和自动生成的加密密钥都保存在持久化 `chat_data` 卷（容器内 `/data`）。

运行时镜像基于 Alpine，包含已构建的网站、单文件服务端 bundle（`dist-server/server.mjs`）、`dist-server/ocr` 下的 OCR worker、WASM 核心与中英文 best_int 语言包，以及 `better-sqlite3` 原生文件；不包含构建工具、pnpm、DSH 插件工作区或其余 `node_modules`。启动时入口脚本会修正数据目录（包括旧版 root 归属的数据卷或 bind mount）的所有者，然后以非 root 的 `node` 用户运行服务。`docker images` 显示的是未压缩层大小，主要由 Node.js 二进制、OCR 资源和打包后的服务端代码构成。如果白名单中的 stdio MCP Server 需要 pnpm 或镜像内没有的其他可执行程序，请基于发布镜像构建自定义镜像并安装所需工具。

Compose 默认只绑定本机回环地址。若要公网访问，应通过反向代理提供 HTTPS，并按部署方式设置 `COOKIE_SECURE=true`、`TRUST_PROXY=true`。公开提供服务时还需评估适用的内容安全和服务提供者义务。备份时请先停止容器，确保 SQLite WAL 检查点完成，再备份**整个 `chat_data` 卷**，其中既有 `chat.sqlite` 也有附件文件。

### 反向代理与流式输出

动态 JSON 由应用自身压缩，不要把压缩收益寄托在代理配置上；流式响应不能被代理缓冲。最小 nginx 配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 3600s;
}
```

Caddy：

```caddyfile
chat.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

应用会发送 `X-Accel-Buffering: no`，但真正保证流式的是 `proxy_buffering off` / `flush_interval -1`。

聊天生成由服务端后台任务执行。浏览器断连只会移除对应的 SSE 订阅，任务会继续运行，并支持刷新页面或网络恢复后重新接回；只有显式“停止”才会调用取消接口终止任务。

## 功能

- **Chat Demo 功能**：多会话、自动标题、编辑/重新生成/继续、消息分支、流式回答、思考过程展示、网页搜索、URL 阅读、引用、文件、内容安全、语音转写/朗读、Markdown/KaTeX/Mermaid、中英文、浅色/深色和响应式布局。
- **模型与思考等级**：输入框左侧可选择 DeepSeek Flash（支持图片）、DeepSeek V4 Pro，或自定义供应商提供的模型，并通过滑动条选择关闭 / 低 / 高 / 最高四档思考等级。会话内切换只影响该会话；**设置 → 通用设置** 配置新会话默认值。当前默认模型不可用但存在其他可用模型时，新会话会自动切换到第一个可用模型；选择器中不可用的模型会被禁用。未配置 DeepSeek Key 时，语音输入和朗读按钮会被禁用并提示原因。所选模型不支持图片时会拒绝图片上传，历史图片也不会发给该模型。
- **模型服务**：在 **设置 → 模型服务** 接入 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 兼容服务。每个供应商保存加密 API Key、Base URL 和模型列表（上下文窗口、最大输出、图片、原生文档、文档处理方式、思考等级、服务端搜索、续写）。从上游拉取模型列表后勾选需要添加的模型，上下文窗口、输出上限与能力会自动填入并可继续调整。模型在输入框里显示为 `provider/model`。默认只允许公网 HTTPS；仅在接入 Ollama、LM Studio 等自建网关时开启「允许本地/内网地址」。自定义供应商可以独立使用，不要求 DeepSeek Key。Chat Completions 不支持原生文档附件，assistant 前缀续写仅 Anthropic Messages 支持。
- **文档处理**：原生不支持文档的模型也可以通过服务端提取处理 PDF、DOCX、PPTX、XLSX、CSV/TSV、Markdown、纯文本和源代码。`自动` 在模型支持原生文件时优先直传；否则在提取文本/OCR 后，如果全文能放入模型上下文窗口就完整注入；放不下时会自动提供文档目录和章节读取工具，让模型自行读取完整文档，而不是只收到一段被截断的节选。扫描版 PDF 会以页面图片发送给视觉模型，或为纯文本模型执行本地中英文 OCR。每个模型可强制选择 `文本提取`（按上下文预算截断）、`页面图片`、`分块检索`（始终按需检索）或 `不处理文档`。DOCX 和文本文档会按标题样式/大纲级别、编号标题或段落边界拆分为章节；PDF 按页、PPTX 按幻灯片、XLSX 按工作表组织。支持工具调用的模型会获得 `list_document_structure`、`search_document` 和 `read_document_section`（单次可读取多个章节），并保留 `read_document_page` 兼容单页读取，以便读完全部章节并引用页码/章节。旧版 `.doc/.ppt/.xls`、加密 PDF，以及既没有可提取文本也没有可用图片的文档会给出明确错误。
- **搜索后端**：自定义模型可在 **设置 → 数据管理 → 联网搜索** 选择 DeepSeek 或 Tavily；**自动** 优先使用已配置的 DeepSeek，未配置时回退 Tavily。Tavily 每月提供 1,000 credits 免费额度：basic 搜索 1 credit/次，advanced 2 credits/次，抓取网页每 5 个 URL 1 credit。中文查询可优先中国站点。搜索结果继续显示为来源卡片，并要求模型用 `[n]` 在正文内引用，界面会渲染成与 DeepSeek 一致的引用角标。DeepSeek 原生模型仍使用其内置服务端搜索与引用。
- **账号偏好同步**：默认模型、思考等级、位置、朗读音色、智能搜索开关、生成式界面开关和内容宽度按账号保存，换设备登录后自动恢复；主题和界面语言仍按设备保存。内容宽度可在 **设置 → 通用设置** 选择自动（840/712）、紧凑 720、标准 840、宽 1080、超宽 1320 或铺满，窄屏与手机始终使用自适应布局。
- **服务端持久化**：账户、加密 API 凭证、会话及分支、上传文件原件、历史 ZIP 导入导出和性能指标。
- **多账号**：管理员用户名由首次初始化数据库时的 `ADMIN_USERNAME` 指定，之后不能在应用内修改。管理员可在 **设置 → 账号 → 用户管理** 创建、禁用、重置密码或删除普通账号；新建和重置后的密码会在下次登录时强制修改。每个账号拥有独立的会话、供应商、搜索设置、MCP/Skills 配置和 DSH Token。登录会话有效期 30 天，持续使用会自动续期。登录接口同时返回一个 7 天有效的短期 token：浏览器没有保存会话 Cookie 时（被嵌入 iframe、阻止第三方 Cookie、反向代理丢掉 `Set-Cookie`，或 HTTP 下 `COOKIE_SECURE=true`），前端会自动改用它继续登录，不需要重新部署。
- **MCP**：在 **设置 → MCP** 配置 Streamable HTTP 或加入命令白名单的 stdio Server，测试工具发现并按需启用；新连接默认停用。stdio 命令必须在 `MCP_STDIO_ALLOWLIST` 中明确允许且程序已安装在容器内。
- **工具轮次**：单次回答最多执行多少轮内置与 MCP 工具调用（每轮可包含多个调用）可在 **设置 → 通用设置 → 工具轮次** 按账号调整（1–40，默认 16），部署侧也可用 `MAX_TOOL_ROUNDS` 改默认值；预算用尽后模型必须基于已获得的信息作答，残留的工具调用标记不会再显示在回答里。
- **生成式界面（GenUI）**：默认开启，模型可在回答中用 `dsh-ui` 围栏渲染交互式界面，支持布局卡片、表格、图表（含 ECharts）、函数图、Mermaid、SVG、沙箱 HTML 展示、媒体、地图、表单、测验、选择、标签页和折叠面板等。渲染使用原生 `@changfenhuang/dsh-genui` embed 运行时，仅启用正文内联模式，不暴露 DSH 的 Panel 与工具结果 UI 通道。组件状态按内容保存在本机；组件动作会把组件数据作为 `[genui-action]` 用户消息发回模型，由模型返回更新后的界面。服务端按账号与部署开关注入组件规范；浏览器会校验并修复规格，无法渲染时回退为代码块。可在 **设置 → 通用设置 → 生成式界面** 按账号关闭，或设置 `GENUI_ENABLED=false` 在部署级统一关闭；历史组件会保留，并在再次发给模型前折叠。
- **Skills**：在 **设置 → Skills** 导入含一个或多个 `SKILL.md` 的文件夹。会话中使用 `/skill list` 查看、`/skill <名称>` 启用、`/skill -<名称>` 停用；只有启用的 Skill 会载入该会话模型上下文。
- **上下文压缩**：在 **设置 → 通用设置** 配置自动触发比例、目标比例和保留的最近轮次；会话中使用 `/compact [指令]` 手动压缩。原始历史仍可查看，模型请求改用摘要和未压缩的新轮次。编辑或切换消息分支会使旧摘要失效。
- **会话指标**：每条回答的末尾显示本轮 Token 用量与结束时间，点击用量可查看提供方/模型、缓存命中、未缓存输入、缓存读取/写入和输出。输入框下方显示轮次与步数、输出 TPS、会话 Token 总量、缓存命中率和上下文占用环；点击任一读数可展开模型用时、工具调用用时、平均首 token 时间（TTFT），以及最近一次上下文的系统提示词/工具定义/对话消息构成。上下文窗口按所选模型计算：DeepSeek 模型默认按 1,000,000 Token 估算，可通过 `DEEPSEEK_CONTEXT_WINDOW` 或 `CONTEXT_WINDOW_<MODEL>` 调整；自定义供应商使用设置中配置的窗口。
- **跨站嵌入**：DSH 与 Chat Server 不同站、浏览器拦截第三方 Cookie 时，插件会申请短期浏览器 Token，让内嵌聊天仍能完成认证。
- **DSH 插件**：`@nevermindzzt/dsh-chat-server` 在 DSH 左侧导航新增 **Chat** 入口，在 DSH 内打开 Chat Server 网站聊天页面，并提供“导入当前会话”操作：可选择 DSH 会话模式（Agent 预设），导入后自动刷新会话列表并打开新会话。在插件设置页配置服务端地址和一次性配对码；局域网内以明文 HTTP 提供服务的 Chat Server（例如 `http://192.168.1.10:10093`）还需在同一页开启「允许内网明文 HTTP」，否则配对令牌会以明文传输；同时注册 Chat Server 的 Skills Provider；不会向 DSH 添加模型供应商或 MCP 工具桥接。DSH 需要 MCP 请直接在 DSH 中配置，Chat Server 的 MCP 仅供网站聊天使用。

## 开发

需要 Node.js **24 或更新版本**和 pnpm：

```sh
pnpm install
pnpm dev
```

`pnpm dev` 以 watch 模式构建前端，并由同一个 Fastify 监听端口提供页面和 API，默认端口 `3000`；网站与 `/api/...` 共用同源 URL。开发数据与附件保存在 `.data/`。检查命令：

```sh
pnpm type
pnpm lint
pnpm test
pnpm build
```

`pnpm build` 额外生成 `.br`/`.gz` 预压缩副本（`scripts/precompress.mjs`），运行时由 Fastify 直接下发；`/static/*` 使用一年期强缓存，`index.html` 保持协商缓存。它同时把 Node 服务端打成单文件 `dist-server/server.mjs`；`pnpm build:web` / `pnpm build:server` 可分别执行。`pnpm start` 仍运行源码，`pnpm start:bundled` 运行生产 bundle。

### 安装 DSH 插件

插件要求 DSH 0.3.0 或更新版本；从 npm 安装：

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server
```

升级到本版本后重启 DSH，插件不再自带 Chat Agent 预设，改用 DSH 0.3.0 自带的 **Chat** 预设；旧版本插入的预设行会随插件更新消失，无需手动清理。

如果 pnpm 使用国内镜像且尚未同步该包，可临时指定官方 registry 或直接安装 tarball：

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server --registry=https://registry.npmjs.org
dsh plugin --profile web add https://registry.npmjs.org/@nevermindzzt/dsh-chat-server/-/dsh-chat-server-0.5.1.tgz
```

如果之前安装过旧的 `@local/dsh-chat-server`，请先禁用并移除，否则会出现两个 **Chat** 条目：

```sh
dsh plugin --profile web remove @local/dsh-chat-server
```

也可以在 DSH 的 **Plugins → Add plugin** 中输入包名 `@nevermindzzt/dsh-chat-server` 安装，然后启用 **Chat**。在 **插件 → Chat** 中配置 Chat Server 地址和一次性配对码；凭证通过 DSH Credential 服务保存，不写入普通插件配置。也可以直接安装本地目录 `packages/dsh-plugin`。详见[插件 README](packages/dsh-plugin/README.md)。

### 数据与安全

- SQLite 保存账户、会话分支、设置和生成指标。附件原件保存在 `DATA_DIR`；本站附件 ID 与 DeepSeek `file_id` 分开保存。
- 浏览器使用同源 HttpOnly Session Cookie；API Key 保存后不会再次返回浏览器。账号数据按 `user_id` 隔离；禁用账号后其现有 Cookie 与 DSH Token 会立即失效，删除账号会级联删除其会话、供应商、设置和 Token。
- 模型供应商与 Tavily 的 API Key 使用 `APP_SECRET` 加密并按账号隔离，接口只返回是否已配置；搜索词与网页地址会发送给所选的搜索后端；保存时和每次请求前都会校验 Base URL，默认拒绝回环、内网、链路本地和云元数据地址，并拒绝供应商重定向。
- `APP_SECRET` 用于加密凭证及签名会话 Cookie。未设置时随机密钥写入 `DATA_DIR`；请保护并备份数据卷。
- 不要让不可信用户随意执行 stdio MCP 命令；仅将审核过的程序加入 `MCP_STDIO_ALLOWLIST`。
- 导入历史 ZIP 会先校验再替换服务端历史。升级前先停止服务并备份数据卷。

## 发布

推送 `v*` 标签会触发 [`.github/workflows/release.yml`](.github/workflows/release.yml)：

- 构建 `linux/amd64,linux/arm64` 多架构镜像，推送 `nevermindzzt/ds-chat-server:<版本>` 和 `latest`；
- 使用标签版本发布 npm 包 `@nevermindzzt/dsh-chat-server`。

首次发布前需配置仓库 Secrets：`DOCKERHUB_USERNAME`（`NevermindZZT`）、`DOCKERHUB_TOKEN`（Docker Hub Access Token）、`NPM_TOKEN`（可发布 `@nevermindzzt` scope 的 npm Automation Token），并确保 Docker Hub 仓库和 npm scope 已创建。

```sh
git tag v0.5.1
git push origin v0.5.1
```

## 许可证

上游 Chat Demo 与本项目使用 MIT 许可证；请保留 [LICENSE](LICENSE)。第三方依赖遵循各自许可证。
