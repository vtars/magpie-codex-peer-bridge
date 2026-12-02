# magpie-codex-peer-bridge

All-in-one [Magpie](https://github.com/yetone/magpie) plugin for Codex workflows:

1. **Cross-thread MCP bridge (`index.mjs`)** — exposes 4 MCP tools at `/mcp/magpie/tools` (and auto-registers under **Library → MCP**), independent of CC Switch:
   - `list_threads`: list Codex threads across local machine and configured remote SSH hosts (reads `~/.codex/state_*.sqlite` directly).
   - `read_thread`: read recent turns and running/idle status directly from rollout JSONL.
   - `wait_threads`: poll threads until idle or timeout (up to 45s per call).
   - `send_message_to_thread`: send messages to any existing local or remote thread (prefers `~/.codex/ipc/ipc.sock` for live Codex Desktop UI sync; falls back to `~/.codex/app-server-control/app-server-control.sock`).
     Messages are wrapped in Codex's native `<codex_delegation>` envelope, so the target shows the built-in **「由 ChatGPT 从另一个聊天发送」** badge and the badge links back to your thread (pass `sourceThreadId`). `read_thread` unwraps both that envelope and the legacy `[Message from thread …]` prefix, and surfaces native delegations as `fromThreadId`.
2. **`agy-cli` tool-budget middleware (`drop-codex-apps-for-agy.middleware.js`)** — when a **Codex** request is routed to `agy-cli`, packs tools into agy's 20,000-token budget by priority. Every Codex native tool is kept. A missing `apply_patch` is added as the custom tool Magpie turns back into Codex's `custom_tool_call`. Plaud and GitHub fill the remaining room next. Longbridge and the other bulky Codex Apps connectors are dropped. DeepSeek Harness and any other client are not rewritten: Magpie already names the caller (`ctx.agent` is `codex` or `dsh`), and their own tool schemas must reach agy intact.

## Install

```sh
magpie plugin add git+https://github.com/vtars/magpie-codex-peer-bridge.git
```

Installed via Git URL, Magpie automatically syncs and installs this plugin on every machine sharing your WebDAV / S3 / GitHub sync.

## 没有 Codex Desktop 的机器（CVM 等）

插件默认从 Codex Desktop 的远程主机列表找其它机器。没有 Codex Desktop 的机器上，
在 `~/.config/magpie/peer-bridge-hosts.json`（或 `MAGPIE_PEER_HOSTS_FILE`）里写主机清单：

```json
{
  "localName": "个人 CVM",
  "hosts": [
    {"id": "mac", "name": "MacBook", "sshTarget": "user@127.0.0.1", "sshPort": 22022, "connectTimeoutSec": 4},
    {"id": "gpu-l20", "name": "GPU 开发机 L20", "sshTarget": "root@host", "sshPort": 36000}
  ]
}
```

两份清单合并，Codex Desktop 的优先。子节点的 Codex 可以直接把 MCP 指到主节点的
`http://<主节点>:3425/mcp/magpie/tools/magpie-codex-peer-bridge`，带上网关 key。

## 发消息怎么走

- 每台机器都靠自己的 Codex app-server（`~/.codex/app-server-control/app-server-control.sock`）收消息。
  Linux 开发机上 Codex Desktop 远程连接时会自动起这个服务；Mac 上要自己起一个（launchd 常驻
  `codex -c features.code_mode_host=true app-server --listen unix://`），并让 ChatGPT/Codex 桌面版
  用同一个服务（`launchctl setenv CODEX_APP_SERVER_USE_LOCAL_DAEMON 1` 后重启桌面版），这样桌面版界面实时显示。
- 同一个对话如果正被别的 Codex 进程加载着（ChatGPT 桌面版正打开着它、`codex exec` 等），插件不直接写，
  而是放进待发队列（`~/.config/magpie/peer-bridge-outbox.json`），每 20 秒重试，对方松开后自动发出，最多等 6 小时。
  `list_pending_messages` 查看/取消；`queueIfBusy: false` 改为直接报 `BUSY_ELSEWHERE`；`force: true` 强制写。
- Mac 上在 `~/.codex/config.toml` 顶层设 `thread_unload_delay_secs = 60`：ChatGPT 不再显示的对话 60 秒后释放，排队消息就能发出。
  ChatGPT 桌面版因为总是带配置覆盖参数，不会用共享 app-server（`CODEX_APP_SERVER_USE_LOCAL_DAEMON` 无效）。
- 对话记录里最后一轮没结束、但文件 30 分钟没动，状态显示为 `stalled`（进程多半已经不在了）。

## 受限登录

主机清单里 `"forcedAgent": true` 的机器，插件只发 `{"op","args"}`，对方 `authorized_keys` 用
`command="PYTHONIOENCODING=utf-8 /usr/bin/python3 ~/.config/magpie/peer-bridge-agent.py",restrict`
锁死，只能 list / read / send，拿不到 shell。`peer-bridge-agent.py` 由插件每次加载时生成。
