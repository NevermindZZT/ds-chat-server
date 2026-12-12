# DSH Chat plugin

`@nevermindzzt/dsh-chat-server` opens your self-hosted DeepSeek Chat inside DSH. Use **Chat** in the left navigation for the full page, or enable its entry in the right-sidebar guide from the plugin settings. The full panel can import the current conversation into a DSH Workspace; the plugin also bridges Chat Server Skills. MCP tools configured in Chat Server stay inside Chat Server; configure MCP directly in DSH when a DSH session needs it.

在 DSH 左侧的 **Chat** 中打开聊天页面，也可以在插件设置中启用右侧边栏入口。先配置服务端地址，再从网站 **设置 → DSH 插件配对** 生成一次性配对码并连接。聊天面板支持将当前会话导入指定的 DSH Workspace，同时提供 Skills 桥接。Chat Server 中配置的 MCP 工具只供 Chat Server 使用；DSH 会话需要 MCP 时请在 DSH 中直接配置。

## Install

From npm:

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server
```

If your pnpm uses a China mirror such as `registry.npmmirror.com` and reports `No matching version found`, install from the official registry or the npm tarball:

```sh
dsh plugin --profile web add @nevermindzzt/dsh-chat-server --registry=https://registry.npmjs.org

# or install the tarball directly
dsh plugin --profile web add https://registry.npmjs.org/@nevermindzzt/dsh-chat-server/-/dsh-chat-server-0.3.6.tgz
```

Or install `packages/dsh-plugin` as a local bundle in DSH **Plugins → Add plugin**, then enable **Chat**.

If an older `@local/dsh-chat-server` bundle is still installed, disable it in **Plugins** and remove it, otherwise both **Chat** entries appear:

```sh
dsh plugin --profile web remove @local/dsh-chat-server
```

## Recover from invalid credential keys

Plugin versions through 0.2.2 could write credential record keys with the invalid scope `local.dsh-chat-server`. DSH may then fail to start its credentials service, even if the plugin is disabled. Updating the plugin alone cannot repair a credential file that DSH cannot load.

1. Stop every DSH process sharing the affected `DSH_HOME`. Back up the complete credentials YAML file to a private local location outside cloud sync and version control. Do not paste its contents into chat or logs. The default on Windows is `%USERPROFILE%\.dsh\.credentials.yaml`; `DSH_HOME` or the credentials provider configuration can override it.
2. In a trusted editor, find only the keys directly under `records:`. If the destination keys do not already exist, rename `local.dsh-chat-server/access-token` to `dsh-chat-server/access-token` and `local.dsh-chat-server/base-url` to `dsh-chat-server/base-url`. Leave each value and all other records unchanged. Either old key may be absent.
3. If an old key and its destination both exist, do not overwrite or merge them: determine which record to keep first. Alternatively, back up the file and remove only the two old Chat records, then configure the server address and pair again. Never clear the entire credentials file.
4. Do not reactivate the old plugin version, which can recreate invalid keys. Install the corrected plugin version 0.2.3 or later, restart DSH, and verify other plugins and Chat. Keep the backup until verification succeeds.

### Windows 启动恢复

旧插件可能写入 `local.dsh-chat-server/access-token` 和 `local.dsh-chat-server/base-url` 两个不符合 DSH 格式的凭据键，导致凭据服务无法启动。请先退出所有使用同一 `DSH_HOME` 的 DSH 进程，备份默认位置 `%USERPROFILE%\.dsh\.credentials.yaml`（如自定义过路径则以实际配置为准），在可信编辑器中只将 `records:` 下这两个旧键分别改为 `dsh-chat-server/access-token` 和 `dsh-chat-server/base-url`，不要改变值或其他条目。若新旧键同时存在，不要覆盖或合并；也可备份后仅删除这两条旧记录，待安装修复版插件后重新配置地址和配对。不要将凭据文件或内容发给任何人，也不要重新启用旧插件。请安装 0.2.3 或更新的修复版，不要使用未经验证的版本豁免。

## Use

1. **插件 → Chat** 设置服务端地址（例如 `http://127.0.0.1:3000`），保存。默认只接受 HTTPS，回环地址可用明文 HTTP；局域网地址（例如 `http://192.168.1.10:10093`）需要先在同一页开启「允许内网明文 HTTP」，因为配对令牌会以明文传输，请只在可信网络中使用。
2. 在同一页面生成一次性配对码（Chat Server 网站 **设置 → DSH 插件配对**）并点击 **连接**。地址保存在 DSH credentials；修改地址会清除配对。
3. 左侧导航打开 **Chat**，即嵌入的网站聊天页面；首次使用在该页面登录 Chat Server。
4. 打开一个会话后，面板顶部选择 DSH Workspace 与 **DSH 会话模式**（Agent 预设），点击 **导入当前会话**，把网站当前可见分支写入 DSH Session。
5. 导入成功后 DSH 会话列表会立即刷新，并直接打开新会话，无需手动刷新页面。

导入时选择的 Agent 预设写进会话 header 的 `agentPreset`，DSH 后续续聊沿用该预设；没有 Agent 预设注册表时不显示该选项，会话按 Host 默认预设运行。

The panel reports the active session to the host from the embedded page, so import follows whichever conversation is open in the iframe.

面板在聊天页面就绪前显示加载骨架（转圈 + 「正在加载 Chat 界面…」），超过几秒后补充一句提示，因此首次打开不会出现没有反馈的空白；Chat 页面自身也在 HTML 里内联了首屏骨架，独立打开时同样有反馈。

## DSH Chat agent preset / DSH Chat 预设

The bundle also supplies a separate **Chat** agent preset (`chat`). Select it when creating a DSH conversation; it does not replace Standard, change the default preset, or change the Chat Server website's own conversations. Existing sessions keep their original preset revision. This preset uses a concise complete persona, retains workspace and global instruction files, and includes compaction, `read`, `read_image`, `write`, `edit`, `glob`, `grep`, `web_search`, `web_fetch`, `ask_user_question`, and `present` when their dependencies are available. Search needs a configured and ready DSH web backend; image reads need an image-capable model and attachment storage. Required runtime context and tool schemas may still be sent to the model.

在 DSH 中新建会话时可选择独立的 **Chat** Agent 预设。它不会替换 Standard、修改默认预设或改变网站自身的聊天模式。预设采用精简提示词，保留工作区指令和上下文压缩，默认提供网页检索、文件读写与搜索、提问和文件交付工具；具体工具是否可用取决于 DSH 的服务配置和模型能力。已有会话保留原预设版本。

### Tool configuration / 工具配置

In the current DSH version, **Settings → Agent presets → View configuration** is read-only. To change this preset, use Creator mode or install a separate override bundle that replaces the complete `preset-chat` configuration, preserving the full plugin list and changing its `chat-tool-policy` entry. Do not edit the installed package directly. `allowedGlobalTools` is an array of **exact tool names** additionally allowed (including individual MCP tools); it defaults to `[]`, so new third-party/global tools are not automatically allowed. `disabledTools` is an array of exact names to deny, and takes priority over the built-in and additional allow lists. For example:

```yaml
allowedGlobalTools:
  - mcp__example__search
disabledTools:
  - write
  - edit
```

These names are examples, not guaranteed to exist. Discover the exact registered name for each MCP tool. The policy matches names rather than trusted provider identities: a global tool with the same name as a built-in tool can be exposed if its preset-local counterpart is disabled. New global registrations are masked when DSH emits a tool change; an execution guard rejects non-allowed names through DSH's shared tool pipeline. Agent-local registrations and transient change notifications can still expose schemas. In particular, `disabledTools` blocks execution of preset-local tools but **may not remove their schemas**; to remove a built-in tool from the model's tool list, also disable that tool on its own preset plugin row (for example set `tool-fs`'s `write: false`). These controls are not a sandbox or a substitute for DSH permission and filesystem policies; file writes are real mutations. Changes to a preset take effect for new agents, so test with a new conversation.

当前 DSH 的「设置 → Agent 预设 → 查看配置」为只读。需要调整时，请使用创造模式或安装单独的覆盖 bundle；覆盖 `preset-chat` 时需保留完整预设配置及插件列表，再修改其中的 `chat-tool-policy`。不要直接修改已安装插件。`allowedGlobalTools` 按工具的完整名称额外放行（包括 MCP 工具），默认为空；`disabledTools` 指定要拒绝的名称，优先于允许列表。名称区分具体注册名，并非按来源验证身份。全局工具变化后会更新隐藏列表，执行时还有作用域 guard；但工具描述可能在变化瞬间或 Agent 自身注册时仍可见。对预设自带工具，`disabledTools` 只保证通过共享执行管线时拒绝调用，不保证隐藏工具描述：若要同时减少工具 schema，请在对应工具插件的配置中关闭它。此功能不是安全沙箱，文件操作仍受 DSH 当前权限和文件系统策略约束。修改预设后请新建会话验证。

## Settings

The bundle settings page in **插件 → Chat** follows DSH's settings rows and provides:

- Server address, saved through the Host plugin route.
- A switch for the Chat entry in the right-sidebar guide.
- Connection status and credential expiry.
- One-time pairing code, connect and disconnect.

The pairing token is held by DSH's credential service. For embedded sessions, a short-lived browser token is passed in the iframe URL fragment and stored in sessionStorage; protect access to the DSH instance and use HTTPS for remote deployments.

## Host actions

The page and iframe talk to the Host through `POST /api/dsh-chat-server/plugin` on the authenticated DSH Connection Fetch carrier:

`get-settings`, `save-settings`, `status`, `browser-token`, `pair`, `disconnect`, `sessions`, `session`, `create-session`, `save-session`, `delete-session`, `metrics`, `workspaces`, `import`.

When third-party cookies are blocked, `browser-token` obtains a 12-hour Chat Server bearer token and passes it to the iframe in the URL fragment; the website stores it in sessionStorage and uses it for same-origin API requests. The fragment is removed from the address bar immediately and is never sent to the server in the request URL.

Chat Server endpoints: `POST /api/v1/dsh/pair`, `POST /api/v1/dsh/revoke`, Skills Gateway, session CRUD, metrics, and attachment reads during import. The plugin does not register a model provider in DSH; use the **Chat** page for those conversations. The Host never forwards a Client-supplied upstream URL or Authorization header.

## Verification limits

- Installed and enabled in the current DSH profile; the **Chat** entry, iframe panel, and settings rows were checked in the running Web UI.
- Pairing against a real Chat Server and a full import are left for the logged-in user to verify because the agent has no Chat Server credentials.
- The embedded page uses a short-lived browser token for authenticated API requests when paired. Browser and network policies can still block iframe embedding; use the **Open in new tab** action if needed.
