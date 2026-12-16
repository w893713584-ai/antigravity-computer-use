# 后台无感 Computer Use

在 Paseo 中提供 macOS 后台无感桌面自动化控制与按会话隔离的实时小窗预览面板，让 Agent 可以在后台观察与操作目标应用窗口，不置顶窗口、不抢占用户焦点。

## 工作方式

插件会从本地 `codex-style-computer-use` 运行时启动 `src/broker-sidecar.mjs`，并通过本机 Unix Domain Socket（`~/.config/ocu/agy-cua.sock`）和回环地址（`127.0.0.1`）连接本地 Broker。每个 Paseo 会话都会分配独立的预览作用域（`paseo:<agentId>`），避免多个并发会话的小窗画面互相串扰。

在每个 Agent 的 **Computer Use** 面板（支持工作区标签页与右侧 Explorer 边栏）中，可在 Paseo Desktop/Web 内直接查看当前会话对应的实时小窗，在移动端或待机态下暂停/恢复 AI 桌面操作、按需启动本地 Broker，并一键打开 macOS 隐私与安全性设置页排查权限。点击助手已完成回复中的 Computer Use 本地小窗链接时，插件会在 Paseo 内部拉开对应 Agent 的右侧 Explorer 小窗，不再跳出系统默认浏览器。

在插件设置中开启自动 MCP 注入后，`agent.open.before` 钩子会为匹配到的交互式 Agent 注入本地 stdio `mcp-server.mjs`（以及可选的沙盒 JS REPL `mcp-repl-server.mjs`），自动传递 `AGY_CUA_HOST=paseo` 与 `AGY_CUA_PREVIEW_SCOPE=paseo:<agentId>`。

## 环境准备

- **宿主环境**：宿主机需为 macOS 14（Sonoma）及以上版本，且 Paseo 版本不低于 0.18.2。
- **安装配套运行库（必需）**：通过插件库安装仅包含 `paseo-plugin/` 目录，不包含底层运行库；插件也不会在运行期间自动下载或安装外部软件。请提前克隆完整运行库并在本机部署：
  1. 克隆仓库 `https://github.com/w893713584-ai/antigravity-computer-use`。
  2. 按[仓库 README](https://github.com/w893713584-ai/antigravity-computer-use#readme)完成依赖准备后，在克隆目录中运行 `npm run build:native` 与 `npm run install-agy`，编译原生组件（`CUADesktopHelper.app` 与 `CUAScriptRunner.app`）并将共享运行库部署至 `~/.gemini/codex-style-computer-use`。
  3. 注意：`npm run install-agy` 除了部署共享运行库目录外，还会同时写入 Antigravity 的本地 MCP 与 Sidecar 配置。
- **指定自定义运行目录**：未填写时默认查找 `~/.gemini/codex-style-computer-use`（或本地完整仓库检出目录）。若需指向其他路径，请在 **设置 → 插件 → Computer Use → Runtime Directory (Optional)** 中填写目标目录。
- **macOS 隐私权限**：在「系统设置 → 隐私与安全性」中为 `Paseo.app` 与 `Open Computer Use.app` 授予**辅助功能**与**录屏与系统录音**权限，并为 `~/.gemini/codex-style-computer-use/native-runtime/CUADesktopHelper.app` 授予**辅助功能**、**录屏与系统录音**及**输入监控**权限。
- **自动 MCP 注入**：默认关闭（`autoInjectMcp: false`），以免与已手动配置的 MCP 服务冲突；需要为 `claude`、`codex`、`opencode` 等自动注入时，可在 **设置 → 插件 → Computer Use** 中按需开启。

## 功能、数据流向与限制

- **Agent 面板、对话链接拦截与命令中心**：在 Agent 内新增支持工作区与 Explorer 右侧边栏的 **Computer Use** 面板（Desktop/Web 端内嵌沙盒化本地小窗，移动端展示状态与暂停开关），并拦截助手已完成回复中的 Computer Use 小窗链接，直接在 Paseo 右侧边栏内打开。
- **数据流向**：插件仅与本机 Broker Socket 及 `127.0.0.1` 本地预览服务通信，不向外部发起任何网络请求。桌面自动化工具返回的窗口截图与无障碍树内容会作为工具结果发送给当前会话所选的 AI 模型服务商。
- **平台限制**：仅支持 macOS 宿主机；在非 macOS 宿主机上会安全加载并显示平台提示，不会改动 Agent 启动配置。
