# Background Computer Use

Provides non-intrusive macOS desktop automation and a per-agent live preview panel inside Paseo so agents can observe and interact with background windows without raising them or stealing user focus.

## How it works

The plugin launches `src/broker-sidecar.mjs` from the local `codex-style-computer-use` runtime and connects over a local Unix domain socket (`~/.config/ocu/agy-cua.sock`) and localhost HTTP (`127.0.0.1`). Each Paseo agent receives an isolated preview scope (`paseo:<agentId>`), preventing concurrent sessions from overwriting each other's live mini-window target or frames.

From the per-agent **Computer Use** panel (in the workspace tabs or the right-hand Explorer sidebar), you can view the live preview stream for that agent inside Paseo Desktop/Web, pause or resume automation on mobile/standby views, start the local broker on demand, and open macOS Privacy & Security panes to inspect or grant required TCC permissions. Clicking a local Computer Use mini-window link in a completed assistant message opens the agent's Explorer panel inside Paseo instead of launching an external browser.

When opt-in MCP injection is enabled in plugin settings, the `agent.open.before` hook attaches the local stdio `mcp-server.mjs` (and optionally the sandboxed `mcp-repl-server.mjs` JavaScript REPL) to matching interactive agents on macOS, passing `AGY_CUA_HOST=paseo` and `AGY_CUA_PREVIEW_SCOPE=paseo:<agentId>`.

## Setup

- **Host requirements**: macOS 14 (Sonoma) or later on the daemon host and Paseo 0.18.2 or later.
- **Install the companion runtime (required)**: Registry installations contain only `paseo-plugin/`, while the plugin runs `src/broker-sidecar.mjs` from the full `codex-style-computer-use` runtime. The plugin never downloads or installs external software automatically. Clone the runtime repository and set it up locally:
  1. Clone `https://github.com/w893713584-ai/antigravity-computer-use`.
  2. Follow the dependency setup steps in the [repository README](https://github.com/w893713584-ai/antigravity-computer-use#readme), then run `npm run build:native` and `npm run install-agy` inside the cloned directory to compile the native helpers (`CUADesktopHelper.app` and `CUAScriptRunner.app`) and deploy the runtime to `~/.gemini/codex-style-computer-use`.
  3. Note that `npm run install-agy` also writes Antigravity's local MCP and Sidecar configuration alongside deploying the shared runtime directory.
- **Custom runtime folder**: By default, the plugin checks `~/.gemini/codex-style-computer-use` (or its parent checkout when loaded from a local clone of the full repository). To point the plugin at a different folder instead, enter that path in **Settings > Plugins > Computer Use > Runtime Directory (Optional)**.
- **macOS TCC permissions**: Grant **Accessibility** and **Screen Recording** permissions to `Paseo.app` and `Open Computer Use.app`, and grant **Accessibility**, **Screen Recording**, and **Input Monitoring** to `CUADesktopHelper.app` (inside `~/.gemini/codex-style-computer-use/native-runtime/`).
- **MCP auto-injection**: Disabled by default (`autoInjectMcp: false`) to avoid colliding with pre-existing MCP configurations. Enable it and choose target providers in **Settings > Plugins > Computer Use**.

## Capabilities, data access, and limitations

- **Agent panel, timeline links, and Command Center**: Adds a **Computer Use** panel (available in workspace tabs and the Explorer sidebar) showing the sandboxed local mini-window on Paseo Desktop/Web or standby/pause controls on mobile, and intercepts completed assistant Computer Use links to open the Explorer panel inside Paseo.
- **Data access**: Communicates only with the local broker socket (`~/.config/ocu/agy-cua.sock`) and localhost preview server (`127.0.0.1`) using the broker's per-session token. The plugin itself makes no external network requests. Screenshots and accessibility trees returned as MCP tool results during desktop automation are sent to whichever AI provider runs the active agent session.
- **Platform limitation**: Background desktop automation runs only on macOS hosts. On non-macOS hosts, the plugin loads safely and displays an unsupported-platform notice without modifying agent launches.
