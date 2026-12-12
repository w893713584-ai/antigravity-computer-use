# Background Computer Use

Provides non-intrusive macOS desktop automation and a per-agent live preview panel inside Paseo so agents can observe and interact with background windows without raising them or stealing user focus.

## How it works

The plugin connects over a local Unix domain socket (`~/.config/ocu/agy-cua.sock`) and localhost HTTP (`127.0.0.1`) to the local `codex-style-computer-use` broker. Each Paseo agent receives an isolated preview scope (`paseo:<agentId>`), preventing concurrent sessions from overwriting each other's live mini-window target or frames.

From the per-agent **Computer Use** panel (in the workspace tabs or the right-hand Explorer sidebar), you can view the live preview stream for that agent inside Paseo Desktop/Web, pause or resume automation on mobile/standby views, start the local broker on demand, and open macOS Privacy & Security panes to inspect or grant required TCC permissions. Clicking a local Computer Use mini-window link in a completed assistant message opens the agent's Explorer panel inside Paseo instead of launching an external browser.

When opt-in MCP injection is enabled in plugin settings, the `agent.open.before` hook attaches the local stdio `mcp-server.mjs` (and optionally the sandboxed `mcp-repl-server.mjs` JavaScript REPL) to matching interactive agents on macOS, passing `AGY_CUA_HOST=paseo` and `AGY_CUA_PREVIEW_SCOPE=paseo:<agentId>`.

## Setup

- Requires macOS 14 (Sonoma) or later on the daemon host and Paseo 0.18.2 or later.
- Install the `open-computer-use` native runtime (`Open Computer Use.app`) separately as described in the repository README. The plugin never downloads or installs software automatically.
- Grant macOS **Accessibility** and **Screen Recording** permissions to `Paseo.app` and `Open Computer Use.app` (and **Input Monitoring**, **Accessibility**, and **Screen Recording** to `CUADesktopHelper.app` if using enhanced human-takeover sensors).
- Open **Settings > Plugins > Computer Use** if you want to enable automatic MCP server injection for specific providers (disabled by default to avoid colliding with pre-existing MCP configurations).

## Capabilities, data access, and limitations

- **Agent panel, timeline links, and Command Center**: adds a **Computer Use** panel (available in workspace tabs and the Explorer sidebar) showing the sandboxed local mini-window on Paseo Desktop/Web or standby/pause controls on mobile, and intercepts completed assistant Computer Use links to open the Explorer panel inside Paseo.
- **Data access**: communicates only with the local broker socket (`~/.config/ocu/agy-cua.sock`) and localhost preview server (`127.0.0.1`) using the broker's per-session token. The plugin itself makes no external network requests. Screenshots and accessibility trees returned as MCP tool results during desktop automation are sent to whichever AI provider runs the active agent session.
- **Platform limitation**: background desktop automation runs only on macOS hosts. On non-macOS hosts, the plugin loads safely and displays an unsupported-platform notice without modifying agent launches.
