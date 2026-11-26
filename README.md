# magpie-codex-peer-bridge

All-in-one [Magpie](https://github.com/yetone/magpie) plugin for Codex workflows:

1. **Cross-thread MCP bridge (`index.mjs`)** — exposes 4 MCP tools at `/mcp/magpie/tools` (and auto-registers under **Library → MCP**), independent of CC Switch:
   - `list_threads`: list Codex threads across local machine and configured remote SSH hosts (reads `~/.codex/state_*.sqlite` directly).
   - `read_thread`: read recent turns and running/idle status directly from rollout JSONL.
   - `wait_threads`: poll threads until idle or timeout (up to 45s per call).
   - `send_message_to_thread`: send messages to any existing local or remote thread (prefers `~/.codex/ipc/ipc.sock` for live Codex Desktop UI sync; falls back to `~/.codex/app-server-control/app-server-control.sock`).
2. **`agy-cli` tool-budget middleware (`drop-codex-apps-for-agy.middleware.js`)** — drops `mcp__codex_apps__*` connector tools only when routing to `agy-cli`, preventing them from exhausting `agy`'s 20,000-token MCP tool budget and evicting `exec_command` / `apply_patch`. The Plaud namespace (`mcp__codex_apps__plaud` and its `list_files` / `get_file` / `get_transcript` / `get_note` tools) is kept.

## Install

```sh
magpie plugin add git+https://github.com/vtars/magpie-codex-peer-bridge.git
```

Installed via Git URL, Magpie automatically syncs and installs this plugin on every machine sharing your WebDAV / S3 / GitHub sync.
