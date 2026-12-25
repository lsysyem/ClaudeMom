# Artifacts：复用官方 3p 本地引擎

本文记录商店版 Claude Desktop 3p（实测版本 `19.56994.1`，MSIX `AnthropicPBC.Claude`）内置 Artifact 机制，以及 ClaudeMom 如何复用这套实现。

## 1. 官方 3p 本地 TypedArtifact 是怎么实现的

官方 3p 的 Design / Slides 等本地作品**不依赖 claude.ai 的 `/api` 云端存储**，而是桌面端自带的离线服务：

1. **本地 worker 进程（`frame-local-worker`）**
   - 位置：`app.asar/.vite/build/frame-local-worker/frameLocalWorker.js`（配套 `dist/html_rewriter_bg.wasm`）。
   - 主进程通过 `utilityProcess.fork` 拉起，用 `MessageChannelMain` 建立 MessagePort RPC：
     - 控制通道：`init` / `list` / `api` / `page` / `tool`（回包 `init.reply` / `list.reply` / `api.reply` / `page.reply` / `tool.reply`）；
     - 事件通道：`{ type: "frame-local:events-port" }`，worker 回推 `changed`（`made` / `saved` / `deleted`）等。
   - worker 内部是一个离线 **Frame 模拟器 + 版本存储 + 文档/评论数据库 + MCP 工具后端**（运行期禁止网络访问）。
   - 类型资源在 `app.asar/resources/frame/types/`（`design`、`slides`，以及未随 Windows 包发布的 `dashboard` / `whiteboard` / `simple-animation` 会报 `ENOENT` 跳过）和 `resources/frame/runtime/`（kernel 与各能力模块、契约 JSON）。
   - 类型说明在类型目录的 `SKILL.md` 与 `artifact-type/reference/*.md`；内容文件位置（如 `project/deck.json`、`project/canvas.json`）由类型 `thumbnail.json` 声明（`content.kept_in: "files"`）。

2. **本地存储格式**
   - 路径：`<userData>/typed-artifacts/<account前8位>/<org前8位>/<uuid>/`。
   - `desktop.json`：`{ format: 1, type, title, createdTitle, createdBySessionId, ... }`。
   - `artifact.json`：`{ format: 1, versions: [...] }`，最后一项是当前 live 版本（没有单独的云端 draft 轨）。最近约 20 个版本带 `files: [[path, sha256, mime]]`，更早的改名 `past`。
   - `blobs/<sha256>`：内容寻址文件体（类型自带的 `artifact-type/*` 不入 blobs，只在读取时 overlay）。
   - `thumbnail.png`、`comments.db`（SQLite 评论）、`docs.db`（数据库 capability）。

3. **页面与协议**
   - 外层 shell：`app://localhost/code/artifact/<uuid>?chrome=none&...`（读 `ion-dist.asar` 根目录的 `frame-shell.html`），盖 `data-frame-uuid`、`data-frame-uchost`、`data-frame-ucscheme` 等属性。
   - 内层内容 iframe：`<ucscheme>//<uuid>.localhost/_f/<ver>/`，本地模式下由主进程 `protocol.handle('cowork-artifact', ...)` 直接调 `fD.page()` 返回内容（由 worker 注入 `window.__FRAME_PREAMBLE` 与 runtime kernel）。
   - 页面与宿主管理接口 `/api/frame/*` 在 `app://` 协议处理器内被 `localArtifactApi` 本地拦截；`/api/frame/<uuid>` 返回的 `ver` / `assetToken` / `capabilities.<cap>.token` 是后续资源与数据库请求凭证。

4. **模型侧工具**
   - 本地 typed 工具以 in-process MCP server `cowork` 暴露给模型（`mcp__cowork__create_from_type`、`describe_type`、`publish_files`、`list_files`、`read_file`、`db_write` 等），条件是会话满足 `hostLoopMode` 且 `sessionType` 为 `chat` / `undefined` / `scheduled`，且对应类型开关开启。
   - 配置开关来自本地托管配置（`configLibrary/*.json` 的扁平键）：`artifactsEnabled`、`artifactsDesignEnabled`、`artifactsSlidesEnabled`、`chatTabEnabled`（不能同时开启 `coworkFileReadCheck` / `workspace.fileReadCheck`）。
   - 1p 模式下桌面还有 Live Artifact 工具 `mcp__cowork__create_artifact` / `update_artifact` / `list_artifacts`（受 GrowthBook `2940196192` 与 `/api/desktop/features` 控制），落盘在 `coworkUserFilesPath/Artifacts/<id>/index.html`，通过原生 `WebContentsView`（`cowork-artifact://local/<id>/index.html`）查看，页面内提供 `window.cowork.callMcpTool` / `askClaude`。

## 2. ClaudeMom 的集成方式

### 2.1 复用官方 worker 内核渲染 Design / Slides

- `official-assets.mjs` 的 `createFrameAssets` 新增 `readAppMember` / `listFrameMembers` / `readFrameMember`。
- `frame-worker-host.mjs` 从本机 `app.asar` 把 `frameLocalWorker.js`、`html_rewriter_bg.wasm` 与 `resources/frame/` 物化到本地缓存目录，用 Node `worker_threads`（提供与 Electron `parentPort` 一致的垫片）运行官方 worker。
  - **仓库不分发官方代码**，全部运行时从用户本机安装的 Claude 读取。
- `artifacts.mjs`：
  - `useOfficialWorker`（默认由 `artifactsNative` 设置开启）时，`design` / `slides` 作品通过 `create_from_type` 创建、通过官方 `publish_files` 写入版本；`GET /api/frame/<uuid>`（boot）与 `/_f/<ver>/` 内容请求转发给 worker 的 `api` / `page`，自带 `__FRAME_PREAMBLE`、kernel、版本与 token。
  - 普通 HTML 作品（`engine: "html"`）与 Design System 继续走轻量本地存储，避免被塞进画布播放器壳子；顶层打开查看器时直接渲染 HTML 或全屏 shell。
  - 同步把作品镜像一份到官方 Live Artifact 目录（`coworkUserFilesPath/Artifacts/`），兼容原生窗口查看。

### 2.2 模型工具如何到达模型

- **完整功能模式（模拟 1p 登录）**
  - Chat 页签（`/claudeai-rpc` → `conversation-service.mjs`）：模型调用 `mcp__claude-artifacts__*` 工具后，工具循环支持 `publish_files` / `create_from_type` 并异步落盘；本轮回复末尾自动附上作品链接，配合 `artifact-page-enhance.js` 在页面里渲染成可点击卡片。
  - 内置 Agent 会话（Cowork / Code / 本地任务）：在 `claude_desktop_config.json` 的 `mcpServers` 注入受管的 `claude-artifacts` stdio 桥（`artifacts-mcp-stdio.mjs`），桌面主进程自动把它挂给内置 CLI，模型即可调用 `mcp__claude-artifacts__*`；停止/恢复 profile 时自动移除（不会动用户自己的同名配置，仅当指向本程序桥脚本时移除）。
  - `/api/desktop/features` 下发 `2940196192`（`coworkArtifacts`）与 `1143815894`（`hostLoopMode`）为 true，开启官方 Live Artifact 相关能力。
- **本机版（3P 模式）**
  - `gateway_config_entry` 写入 `chatTabEnabled`、`artifactsEnabled`、`artifactsDesignEnabled`、`artifactsSlidesEnabled`、`liveArtifactsEnabled`，让官方 3p 自带的本地服务与内置工具直接工作（模型请求经本地推理网关转发到第三方上游）。

### 2.3 开关与测试

- 设置项 `artifactsNative`（默认 `true`，界面标题「Artifact 原生引擎」）：开启时使用官方 worker 内核；关闭或本机找不到官方 worker 资源时自动回退到 Node 存储实现。
- 测试：`node --test crates/claude-local/runtime/artifacts-official-worker.test.mjs`（本机装有商店版 Claude 时运行，断言产物确实由 `frame-worker` 创建、boot 的 `ver` 与发布版本一致、HTML 含 `__FRAME_PREAMBLE`）。
