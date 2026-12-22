# DeepSeek Chat

[![Version](https://img.shields.io/badge/version-0.5.2-blue)](https://github.com/NevermindZZT/ds-chat-server/releases)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Docker Pulls](https://img.shields.io/docker/pulls/nevermindzzt/ds-chat-server)](https://hub.docker.com/r/nevermindzzt/ds-chat-server)
[![npm](https://img.shields.io/npm/v/@nevermindzzt/dsh-chat-server)](https://www.npmjs.com/package/@nevermindzzt/dsh-chat-server)
[![Release](https://github.com/NevermindZZT/ds-chat-server/actions/workflows/release.yml/badge.svg)](https://github.com/NevermindZZT/ds-chat-server/actions/workflows/release.yml)

[English](README.md) | [简体中文](README.zh-CN.md)

A self-hosted DeepSeek Chat web service built on the official [DeepSeek Chat Demo](https://github.com/deepseek-ai/chat-demo), with a DSH plugin that opens the same chat inside DeepSeek Harness. The React UI keeps the Demo's conversation branches, streaming/thinking, DeepSeek search and link reading, file input, voice features, Markdown, themes, localization, and ZIP history workflow. A Node.js 24+ server proxies DeepSeek requests and stores sessions, settings, metrics, and attachments in a persistent SQLite database/file volume. The service also provides MCP and Skills extensions and includes an installable DSH plugin under `packages/dsh-plugin`.

## Docker Compose

1. Copy `.env.example` to `.env`.
2. The first administrator uses `ADMIN_USERNAME` / `ADMIN_PASSWORD` (default `admin` / `admin123`); first login forces a password change. Set `ADMIN_USERNAME` before the first start; it cannot be changed in the app. Change the default password before exposing the site.
3. Pull and start the published single application container:

```sh
docker compose pull
docker compose up -d
```

The published image is `nevermindzzt/ds-chat-server` (tags: `latest` and release versions). To build from source instead, run `docker compose up -d --build`. When a local npm mirror is required, build with `docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t ds-chat-server .`. The equivalent `docker run` is:

```sh
docker run -d --name ds-chat-server --env-file .env \
  -p 127.0.0.1:8080:3000 -v chat_data:/data \
  nevermindzzt/ds-chat-server:latest
```

Open <http://127.0.0.1:8080>.

For an image-only deployment that never builds locally, use [`compose.hub.yaml`](compose.hub.yaml):

```sh
docker compose -f compose.hub.yaml pull
docker compose -f compose.hub.yaml up -d
```

`CHAT_SERVER_IMAGE_TAG` selects the image tag (default `0.5.2`; use `latest` for the newest release). Set a DeepSeek API Key in **Settings → Data**, or provide `DEEPSEEK_API_KEY` in `.env`, when you use built-in DeepSeek models, voice input, or read-aloud. A deployment that only uses custom model providers does not need a DeepSeek key. Custom-model search can optionally use a Tavily key from **Settings → Data → Web search** or the `TAVILY_API_KEY` environment variable. User-entered keys are encrypted at rest. SQLite, uploaded originals, Skills, and the generated encryption secret live in the persistent `chat_data` volume under `/data`.

The runtime image is based on Alpine and contains the compiled website, a single-file server bundle (`dist-server/server.mjs`), the bundled OCR worker, WASM cores and best_int Chinese/English language data under `dist-server/ocr`, and only the `better-sqlite3` native files; build tools, pnpm, the DSH plugin workspace, and the rest of `node_modules` are not included. On startup the entrypoint repairs ownership of the data directory (including an existing root-owned volume or bind mount) and then runs the server as the unprivileged `node` user. `docker images` reports an uncompressed size dominated by the Node.js binary, OCR assets, and bundled server code. If an allowlisted stdio MCP server needs pnpm or another executable not present in the image, supply a custom derived image with the required tools installed.

The Compose port binds to loopback by default. For public access, terminate TLS at a reverse proxy, set `COOKIE_SECURE=true` and `TRUST_PROXY=true` as appropriate, and review applicable content-safety and service-provider obligations. **Stop the container before copying the SQLite data volume** so the WAL is checkpointed. Back up the complete `chat_data` volume; it contains both `chat.sqlite` and attachment files.

### Reverse proxy and streaming

Dynamic JSON is compressed by the application itself; do not rely on the proxy for compression. Streaming responses must not be buffered. A minimal nginx location:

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

Caddy:

```caddyfile
chat.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

The app sends `X-Accel-Buffering: no`, but `proxy_buffering off` / `flush_interval -1` is what guarantees streaming through the proxy.

Chat generation runs as a server-owned background job. A dropped browser connection only removes its SSE subscriber: the job keeps running and can be resumed after reload or network recovery. Explicit **Stop** calls the generation cancel endpoint.

## Features

- **Chat Demo parity:** multi-conversation history, automatic titles, edit/regenerate/continue, branches, streaming, reasoning display, web search, URL reading, citations, files, content safety, ASR/TTS, Markdown/KaTeX/Mermaid, Chinese/English, light/dark, and responsive layouts.
- **Models & reasoning effort:** choose DeepSeek Flash (supports images), DeepSeek V4 Pro, or any model exposed by a configured provider, and Off / Low / High / Max thinking with a slider in the composer. A conversation keeps its own choice; **Settings → General** sets the defaults for new conversations. If the default model is unavailable while another model is configured, new conversations automatically switch to the first available model. Unavailable models are disabled in the picker. DeepSeek-only voice input and read-aloud controls are disabled with an explanation when no DeepSeek key is configured. Image uploads are refused when the selected model has no vision support, and historical images are skipped for such models.
- **Model providers:** connect OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages compatible services in **Settings → Model providers**. Each provider stores an encrypted API key, a base URL, and a model list with context window, output limit, vision, native document input, document handling mode, thinking levels, server-side web search, and prefix continuation. Fetch the model list from the provider and tick the models to add; context window, output limit, and capabilities are filled in automatically and stay editable. Models appear in the composer as `provider/model`. Public HTTPS endpoints are required by default; enable **Allow private network** only for self-hosted gateways such as Ollama or LM Studio. Custom providers work without a DeepSeek key. Chat Completions endpoints do not accept native document attachments, and assistant-prefix continuation is available only through Anthropic Messages.
- **Document processing:** models without native document support can read PDF, DOCX, PPTX, XLSX, CSV/TSV, Markdown, plain text, and source code through server-side extraction. `Auto` prefers native file input when the model supports it, otherwise injects the complete extracted text when it fits the model context window. If the full text does not fit, `Auto` automatically exposes the document outline and section-reading tools so the model can read the whole document on demand instead of receiving a silently truncated excerpt. Scanned PDFs are sent as page images to vision models, or processed by local Chinese/English OCR for text-only models. The per-model document mode can force `Text extraction` (with context-budget truncation), `Page images`, `Chunk retrieval` (always on-demand), or `No documents`. DOCX and text files are split into sections using heading styles/outline levels, numbered headings, or paragraph boundaries; PDFs by page, slides by slide, spreadsheets by sheet. Tool-capable models receive `list_document_structure`, `search_document`, and `read_document_section` (multiple sections per call), with `read_document_page` kept as a legacy single-page reader, so they can read all sections and cite page/section labels. Legacy `.doc/.ppt/.xls`, encrypted PDFs, and documents with no extractable text or images fail with an explicit error.
- **Search backends:** custom models can use DeepSeek Search or Tavily in **Settings → Data → Web search**. **Auto** prefers a configured DeepSeek key and falls back to Tavily. Tavily includes 1,000 free credits per month; a basic search costs 1 credit, advanced costs 2, and page extraction costs 1 credit per 5 URLs. Chinese queries can prioritize Chinese sources. Results appear as source cards, and the model is asked to cite them inline as `[n]`; the UI turns those markers into the same citation badges used by DeepSeek. Native DeepSeek models keep their built-in server-side search and citations.
- **Account preferences:** the default model, reasoning effort, location, read-aloud voice, smart-search switch, generative-UI switch, and content width are stored per account and restored on new devices. Theme and interface language remain device-local. Content width is chosen in **Settings → General** (auto 840/712, compact 720, standard 840, wide 1080, extra wide 1320, or full width); narrow screens and phones always use the responsive layout.
- **Server persistence:** account, encrypted API credentials, conversation branches, uploaded file originals, history ZIP import/export, and session metrics.
- **Accounts:** the administrator username is fixed by `ADMIN_USERNAME` when the database is first initialized and cannot be changed in the app. Administrators can create, disable, reset passwords for, and delete regular accounts under **Settings → Account → User management**. New and reset passwords must be changed at the next sign-in. Every account has its own sessions, providers, search settings, MCP/Skills configuration, and DSH tokens. Sessions last 30 days and renew automatically. Sign-in also returns a 7-day bearer token: when the browser cannot keep the session cookie (embedded iframe, blocked third-party cookies, a proxy dropping `Set-Cookie`, or `COOKIE_SECURE=true` over plain HTTP), the UI falls back to that token and stays signed in.
- **MCP:** configure Streamable HTTP or allowlisted stdio servers in **Settings → MCP**; test discovery and enable tools individually by server. Connections are disabled until explicitly enabled. Stdio requires `MCP_STDIO_ALLOWLIST` and an executable present in the app container.
- **Tool rounds:** how many rounds of built-in and MCP tool calls one answer may run (a round may contain several calls) is set per account in **Settings → General → Tool rounds** (1–40, default 16); `MAX_TOOL_ROUNDS` changes the deployment default. Once the budget is spent the model must answer from what it already gathered, and leftover tool-call markup is never shown in the reply.
- **Generative UI:** on by default, the model can render interactive `dsh-ui` blocks — layouts, cards, tables, charts (including ECharts), plots, Mermaid, SVG, sandboxed HTML visuals, media, maps, forms, quizzes, choices, tabs, accordions, and more. It uses the native `@changfenhuang/dsh-genui` embed runtime in inline-only mode; DSH panel and tool-result UI channels are not exposed. Component state is persisted locally per block; actions send the component data back to the model as a `[genui-action]` user message so it can return an updated UI. The server injects the component contract according to the account switch; the browser validates and repairs specs, falling back to a code block when unrenderable. Turn it off per account under **Settings → General → Generative UI**, or set `GENUI_ENABLED=false` to disable it for the whole deployment; historical blocks stay in history and are collapsed before being resent to the model.
- **Skills:** import a folder containing one or more `SKILL.md` files in **Settings → Skills**. In a conversation, use `/skill list`, `/skill <name>` to enable, or `/skill -<name>` to disable a Skill. Only enabled Skills are loaded into that conversation's model context.
- **Context compaction:** configure the automatic trigger percentage, target percentage, and number of recent turns in **Settings → General**. Use `/compact [instructions]` in a conversation for manual compaction. Original messages remain visible; the model receives the saved summary plus unsummarized turns. Editing or switching branches invalidates the summary.
- **Performance:** each reply ends with its own token usage and end time; click the usage pill for the provider/model, cache hit, uncached input, cache read/write, and output. The composer footer shows turn/step counts with output TPS, session token totals with cache-hit rate, and a context-usage ring. Clicking a reading opens its details: model time, tool time, average TTFT, and the system-prompt/tool-definition/message composition of the latest context. The context window comes from the selected model: DeepSeek models default to 1,000,000 tokens and can be adjusted with `DEEPSEEK_CONTEXT_WINDOW` (or a model-specific `CONTEXT_WINDOW_<MODEL>` variable), while provider models use the window configured in Settings.
- **Cross-site embedding:** when DSH and the Chat Server are on different sites and the browser blocks third-party cookies, the DSH plugin requests a short-lived browser token so the embedded chat still authenticates.
- **DSH:** the `@nevermindzzt/dsh-chat-server` plugin adds a **Chat** entry to DSH's left navigation that opens the Chat Server website inside DSH, plus an **import current conversation** action that can pick a DSH session mode (agent preset) and then refreshes the Session list and opens the imported Session. Configure the address and one-time pairing code in the plugin settings. A Chat Server on your LAN over plain HTTP (for example `http://192.168.1.10:10093`) also needs **Allow plain HTTP on the local network** in the same settings page, because the pairing token would otherwise travel unencrypted. It also registers the Chat Server Skills provider; it adds neither a model provider nor an MCP tool bridge to DSH. Configure MCP in DSH directly, or in Chat Server for the Chat page only.

## Development

Use Node.js **24 or later** and pnpm:

```sh
pnpm install
pnpm dev
```

`pnpm dev` builds the frontend in watch mode and serves it with the API from the same Fastify listener on port `3000`; `/api/...` routes and the website share one origin. Local development stores SQLite and uploads under `.data/`. Useful checks:

```sh
pnpm type
pnpm lint
pnpm test
pnpm build
```

`pnpm build` 额外生成 `.br`/`.gz` 预压缩副本（`scripts/precompress.mjs`），运行时由 Fastify 直接下发；`/static/*` 使用一年期强缓存，`index.html` 保持协商缓存。它同时把 Node 服务端打成单文件 `dist-server/server.mjs`；`pnpm build:web` / `pnpm build:server` 可分别执行。`pnpm start` 仍运行源码，`pnpm start:bundled` 运行生产 bundle。

### DSH plugin

The plugin requires DSH 0.3.0 or newer. Install it from npm:

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server
```

After upgrading to this version, restart DSH: the plugin no longer ships a Chat agent preset and the **Chat** preset comes from DSH 0.3.0 itself, so the row the older version inserted disappears with the update and needs no manual cleanup.

If pnpm uses a China mirror that has not synced this package yet, add the official registry or install the tarball:

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server --registry=https://registry.npmjs.org
dsh plugin --profile web add https://registry.npmjs.org/@nevermindzzt/dsh-chat-server/-/dsh-chat-server-0.5.2.tgz
```

Remove an older `@local/dsh-chat-server` bundle to avoid duplicate **Chat** entries:

```sh
dsh plugin --profile web remove @local/dsh-chat-server
```

Or install it through DSH **Plugins → Add plugin** using the package name `@nevermindzzt/dsh-chat-server`, then enable **Chat**. Open **插件 → Chat** to set the Chat Server address and one-time pairing code; changes are stored by DSH's credential service, not in ordinary plugin configuration. The same bundle can be installed from the local directory `packages/dsh-plugin`. See the [plugin README](packages/dsh-plugin/README.md) for details.

### Data and security

- SQLite stores accounts, session branches, settings, and generation metrics. Uploaded originals are stored under `DATA_DIR`; DeepSeek `file_id` values are maintained separately from local attachment IDs.
- The browser uses an HttpOnly same-origin session cookie. API keys are never returned to the browser after being saved. Accounts are isolated by `user_id`; disabling an account invalidates its existing cookies and DSH tokens, and deleting it cascades its sessions, providers, settings, and tokens.
- Model-provider and Tavily keys are encrypted with `APP_SECRET`, scoped to the signed-in account, and reported only as configured or not. Search queries and page URLs are sent to the selected search backend. Base URLs are validated when saved and before every request; loopback, private, link-local, and cloud metadata addresses are rejected unless the provider explicitly enables private-network access. Provider redirects are refused.
- `APP_SECRET` protects encrypted credentials and session cookies. If omitted, a random secret is created in `DATA_DIR`; keep that volume private and backed up.
- Never expose stdio MCP command execution to untrusted users. Add only reviewed executables to `MCP_STDIO_ALLOWLIST`.
- History ZIP imports are validated before replacing the server-side history. Keep a stopped-volume backup before upgrades.

## Release

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml):

- builds a multi-arch `linux/amd64,linux/arm64` image and pushes `nevermindzzt/ds-chat-server:<version>` plus `latest`;
- sets the plugin version from the tag and publishes `@nevermindzzt/dsh-chat-server` to npm.

Configure these repository secrets first: `DOCKERHUB_USERNAME` (`NevermindZZT`), `DOCKERHUB_TOKEN` (Docker Hub access token), and `NPM_TOKEN` (npm automation token for the `@nevermindzzt` scope). The Docker Hub repository and npm scope must exist for the first release.

```sh
git tag v0.5.2
git push origin v0.5.2
```

## License

The upstream Chat Demo and this project are MIT-licensed; retain [LICENSE](LICENSE). Third-party dependencies remain subject to their respective licenses.
