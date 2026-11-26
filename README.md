# magpie-codex-peer-bridge

All-in-one [Magpie](https://github.com/yetone/magpie) plugin for Codex workflows:

1. **Cross-thread MCP bridge (`index.mjs`)** — exposes 4 MCP tools at `/mcp/magpie/tools` (and auto-registers under **Library → MCP**), independent of CC Switch:
   - `list_threads`: list Codex threads across local machine and configured remote SSH hosts (reads `~/.codex/state_*.sqlite` directly).
   - `read_thread`: read recent turns and running/idle status directly from rollout JSONL.
   - `wait_threads`: poll threads until idle or timeout (up to 45s per call).
   - `send_message_to_thread`: send messages to any existing local or remote thread (prefers `~/.codex/ipc/ipc.sock` for live Codex Desktop UI sync; falls back to `~/.codex/app-server-control/app-server-control.sock`).
2. **`agy-cli` tool-budget middleware (`drop-codex-apps-for-agy.middleware.js`)** — when routing to `agy-cli`, packs tools into agy's 20,000-token budget by priority. `exec_command` and `apply_patch` are always sent. Plaud and GitHub fill the remaining room next. Longbridge, Figma, Gmail and the other bulky Codex Apps connectors are dropped without being measured, as are connector names agy will reject (longer than 64 characters after the `mcp_ide-tools_` prefix). Magpie aborts `onProvider` after 250ms and would otherwise forward every tool.

## Install

```sh
magpie plugin add git+https://github.com/vtars/magpie-codex-peer-bridge.git
```

Installed via Git URL, Magpie automatically syncs and installs this plugin on every machine sharing your WebDAV / S3 / GitHub sync.
