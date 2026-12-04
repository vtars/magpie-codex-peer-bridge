import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SSH_TIMEOUT_MS = 15_000;
const MAX_WAIT_SECONDS = 45;
// 对话记录里最后一轮"开始了没结束"，但文件这么久没动，就认为那个进程已经不在了
const STALE_RUNNING_MS = 30 * 60 * 1000;

function applyStaleness(status, mtimeMs) {
  if (status === "running" && mtimeMs && Date.now() - mtimeMs > STALE_RUNNING_MS) return "stalled";
  return status;
}

function codexDir() {
  const envDir = process.env.CODEX_HOME?.trim();
  return envDir ? path.resolve(envDir) : path.join(os.homedir(), ".codex");
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function localRemoteControlEnvId() {
  const val = readJsonFile(path.join(codexDir(), ".codex-global-state.json"));
  const id = val?.["electron-local-remote-control-environment-id"];
  return typeof id === "string" && id.trim() ? id.trim() : null;
}

function isLocalHostAlias(hostId) {
  const trimmed = String(hostId || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "local") return true;
  if (trimmed.startsWith("remote-control:")) {
    const rest = trimmed.slice("remote-control:".length);
    const localEnv = localRemoteControlEnvId();
    if (localEnv && rest === localEnv) return true;
    return true;
  }
  return false;
}

function decodeHint(input) {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

// 插件自己的主机清单：没有 Codex Desktop 的机器（CVM 等）靠它找到其它机器。
// 格式：{"localName": "个人 CVM", "hosts": [{"id","name","sshTarget","sshPort","identityFile"}]}
function peerHostsFile() {
  return process.env.MAGPIE_PEER_HOSTS_FILE || path.join(os.homedir(), ".config", "magpie", "peer-bridge-hosts.json");
}

function readPeerHostsConfig() {
  const val = readJsonFile(peerHostsFile());
  return val && typeof val === "object" ? val : {};
}

function localDisplayName() {
  const name = readPeerHostsConfig().localName;
  return typeof name === "string" && name.trim() ? name.trim() : "Local";
}

function configuredRemoteHosts() {
  const raw = readPeerHostsConfig().hosts;
  if (!Array.isArray(raw)) return [];
  const hosts = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
    const target = String(entry.sshTarget || "").trim();
    if (!target) continue;
    const id = String(entry.id || target).trim();
    hosts.push({
      id,
      codexHostId: null,
      name: String(entry.name || id).trim(),
      sshTarget: target,
      sshPort: Number.isInteger(entry.sshPort) && entry.sshPort > 0 ? entry.sshPort : null,
      identityFile: typeof entry.identityFile === "string" && entry.identityFile.trim() ? entry.identityFile.trim() : null,
      connectTimeoutSec: Number.isInteger(entry.connectTimeoutSec) && entry.connectTimeoutSec > 0 ? entry.connectTimeoutSec : null,
      forcedAgent: entry.forcedAgent === true,
    });
  }
  return hosts;
}

function discoverRemoteHosts() {
  const hosts = codexDesktopRemoteHosts();
  const seen = new Set(hosts.flatMap((h) => [h.id, h.sshTarget]));
  for (const host of configuredRemoteHosts()) {
    if (seen.has(host.id) || seen.has(host.sshTarget)) continue;
    seen.add(host.id);
    seen.add(host.sshTarget);
    hosts.push(host);
  }
  return hosts;
}

function codexDesktopRemoteHosts() {
  const state = readJsonFile(path.join(codexDir(), ".codex-global-state.json"));
  const raw = state?.["codex-managed-remote-connections"];
  if (!Array.isArray(raw)) return [];
  const hosts = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const hostId = String(entry.hostId || "").trim();
    const target = String(entry.alias || entry.hostname || "").trim();
    if (!target) continue;
    const key = hostId || target;
    if (seen.has(key)) continue;
    seen.add(key);
    hosts.push({
      id: hostId || `remote-ssh-discovered:${target}`,
      codexHostId: hostId || null,
      name: String(entry.displayName || target).trim(),
      sshTarget: target,
      sshPort: Number.isInteger(entry.sshPort) && entry.sshPort > 0 ? entry.sshPort : null,
      identityFile: typeof entry.identity === "string" && entry.identity.trim() ? entry.identity.trim() : null,
    });
  }
  return hosts;
}

function resolveHostByHint(hostHint) {
  const raw = typeof hostHint === "string" ? hostHint.trim() : "";
  if (!raw) return null;
  const decoded = decodeHint(raw);
  if (isLocalHostAlias(decoded)) return { kind: "local" };

  const hosts = discoverRemoteHosts();
  for (const host of hosts) {
    if (
      host.codexHostId === decoded ||
      host.codexHostId === raw ||
      host.id === decoded ||
      host.sshTarget === decoded ||
      host.name === decoded
    ) {
      return { kind: "remote", host };
    }
    const stripped = decoded
      .replace(/^remote-ssh-discovered:/, "")
      .replace(/^remote-ssh-codex-managed:/, "");
    if (stripped !== decoded && (host.sshTarget === stripped || host.name === stripped || host.id === stripped)) {
      return { kind: "remote", host };
    }
  }
  return null;
}

function findLatestStateSqlite(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^state_\d+\.sqlite$/.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        const num = parseInt(f.slice("state_".length, -".sqlite".length), 10) || 0;
        const mtime = fs.statSync(full).mtimeMs;
        return { full, num, mtime };
      })
      .sort((a, b) => b.num - a.num || b.mtime - a.mtime);
    return files[0]?.full || null;
  } catch {
    return null;
  }
}

function cleanDisplayTitle(name, rawTitle) {
  const n = typeof name === "string" ? name.trim() : "";
  if (n) return n;
  const t = typeof rawTitle === "string" ? unwrapDelegationText(rawTitle.trim()).trim() : "";
  if (!t) return "(untitled)";
  const firstLine = t.split(/\r?\n/)[0].trim();
  return truncateChars(firstLine, 120);
}

function truncateChars(text, maxChars) {
  if (!text) return "";
  const arr = Array.from(text);
  if (arr.length <= maxChars) return text;
  return arr.slice(0, maxChars).join("") + "…";
}

// Codex Desktop renders the native "Sent by ChatGPT from another chat" badge only for
// user text that exactly matches this envelope (same format as its own
// send_message_to_thread). The <input> body must be XML-escaped: the client rejects
// any raw "<" inside it and then shows the raw tags instead.
const CODEX_DELEGATION_RE =
  /^<codex_delegation>\s*<source_thread_id>([^<]*)<\/source_thread_id>\s*(?:<source_orbit_id>([^<]*)<\/source_orbit_id>\s*)?<input>([\s\S]*)<\/input>\s*<\/codex_delegation>$/;

function escapeDelegationXml(str) {
  return String(str ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unescapeDelegationXml(str) {
  return String(str ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function wrapCodexDelegation(prompt, sourceThreadId) {
  if (parseCodexDelegation(prompt)) return prompt;
  return [
    "<codex_delegation>",
    `  <source_thread_id>${escapeDelegationXml(sourceThreadId || "")}</source_thread_id>`,
    `  <input>${escapeDelegationXml(prompt)}</input>`,
    "</codex_delegation>",
  ].join("\n");
}

function parseCodexDelegation(text) {
  if (typeof text !== "string") return null;
  const m = text.trim().match(CODEX_DELEGATION_RE);
  if (!m || m[3].includes("<")) return null;
  return { sourceThreadId: unescapeDelegationXml(m[1]).trim() || null, input: unescapeDelegationXml(m[3]) };
}

// Legacy "[Message from thread X]\n..." prefix from older bridge versions.
function parseLegacyThreadPrefix(text) {
  if (typeof text !== "string") return null;
  const m = text.match(/^\[Message from thread ([^\]\s]+)\]\r?\n([\s\S]*)$/);
  return m ? { sourceThreadId: m[1], input: m[2] } : null;
}

function unwrapDelegationText(text) {
  const d = parseCodexDelegation(text) || parseLegacyThreadPrefix(text);
  return d ? d.input : text;
}

function queryLocalThreads(archivedFilter, limit) {
  const dbPath = findLatestStateSqlite(codexDir());
  if (!dbPath) return [];
  let db;
  try {
    db = new Database(dbPath, { readonly: true });
    const cols = db
      .query("PRAGMA table_info(threads)")
      .all()
      .map((r) => r.name);
    const hasName = cols.includes("name");
    const hasPreview = cols.includes("first_user_message");
    const hasArchived = cols.includes("archived");
    const hasPinned = cols.includes("is_pinned");
    const hasRollout = cols.includes("rollout_path");

    const selectCols = [
      "id",
      hasName ? "name" : "NULL AS name",
      "title",
      hasPreview ? "first_user_message AS preview" : "title AS preview",
      "cwd",
      "updated_at",
      hasArchived ? "archived" : "0 AS archived",
      hasPinned ? "is_pinned" : "0 AS is_pinned",
      hasRollout ? "rollout_path" : "NULL AS rollout_path",
    ].join(", ");

    const where = archivedFilter === null || !hasArchived ? "" : `WHERE archived = ${archivedFilter ? 1 : 0}`;
    const rows = db
      .query(`SELECT ${selectCols} FROM threads ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(limit);

    return rows.map((r) => ({
      id: String(r.id || ""),
      name: r.name ? String(r.name) : null,
      title: String(r.title || ""),
      preview: String(r.preview || ""),
      cwd: String(r.cwd || ""),
      updatedAt: Number(r.updated_at || 0),
      archived: Boolean(r.archived),
      isPinned: Boolean(r.is_pinned),
      rolloutPath: r.rollout_path ? String(r.rollout_path) : null,
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function findLocalThread(threadId) {
  const dbPath = findLatestStateSqlite(codexDir());
  if (dbPath) {
    let db;
    try {
      db = new Database(dbPath, { readonly: true });
      const cols = db
        .query("PRAGMA table_info(threads)")
        .all()
        .map((r) => r.name);
      const hasName = cols.includes("name");
      const hasArchived = cols.includes("archived");
      const hasRollout = cols.includes("rollout_path");
      const selectCols = [
        "id",
        hasName ? "name" : "NULL AS name",
        "title",
        "cwd",
        "updated_at",
        hasArchived ? "archived" : "0 AS archived",
        hasRollout ? "rollout_path" : "NULL AS rollout_path",
      ].join(", ");
      const r = db.query(`SELECT ${selectCols} FROM threads WHERE id = ? LIMIT 1`).get(threadId);
      if (r) {
        return {
          id: String(r.id),
          name: r.name ? String(r.name) : null,
          title: String(r.title || ""),
          cwd: String(r.cwd || ""),
          updatedAt: Number(r.updated_at || 0),
          archived: Boolean(r.archived),
          rolloutPath: r.rollout_path ? String(r.rollout_path) : null,
        };
      }
    } catch {
      // fall through to rollout scan
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  const rollout = scanLocalRolloutFile(codexDir(), threadId);
  if (!rollout) return null;
  return {
    id: threadId,
    name: null,
    title: "",
    cwd: "",
    updatedAt: Math.floor(fs.statSync(rollout).mtimeMs / 1000),
    archived: rollout.includes(`${path.sep}archived_sessions${path.sep}`),
    rolloutPath: rollout,
  };
}

function scanLocalRolloutFile(baseDir, threadId) {
  let best = null;
  const walk = (dir, depth = 0) => {
    if (depth > 6) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl") && ent.name.includes(threadId)) {
        try {
          const mtime = fs.statSync(full).mtimeMs;
          if (!best || mtime > best.mtime) best = { full, mtime };
        } catch {}
      }
    }
  };
  for (const sub of ["sessions", "archived_sessions"]) {
    walk(path.join(baseDir, sub));
  }
  return best?.full || null;
}

function isAmbientHarnessMessage(role, text) {
  if (role !== "user") return false;
  const t = text.trim();
  return (
    t.startsWith("<environment_context>") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<collaboration_mode>") ||
    t.startsWith("<turn_aborted>") ||
    t.startsWith("# AGENTS.md instructions for ")
  );
}

function extractMessageText(payload) {
  const content = payload?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.text === "string") parts.push(item.text);
    else if (typeof item.input_text === "string") parts.push(item.input_text);
  }
  return parts.join("\n");
}

function lineRelevantForRollout(line, includeToolCalls) {
  if (
    line.includes('"session_meta"') ||
    line.includes('"task_started"') ||
    line.includes('"task_complete"') ||
    line.includes('"turn_aborted"')
  ) {
    return true;
  }
  if (!line.includes('"response_item"')) return false;
  if (line.includes('"message"') || line.includes("send_message_to_thread")) return true;
  if (
    includeToolCalls &&
    (line.includes('"function_call"') ||
      line.includes('"custom_tool_call"') ||
      line.includes('"function_call_output"') ||
      line.includes('"custom_tool_call_output"'))
  ) {
    return true;
  }
  return false;
}

function createRolloutParser(turnLimit, includeToolCalls, maxCharsPerItem, { query = "", turnOffset = 0 } = {}) {
  let cwd = "";
  let status = "idle";
  let ownThreadId = null;
  const callIds = new Set();
  const turns = [];
  let current = null;

  const ensureTurn = (turnId = null) => {
    if (!current) {
      current = { turnId, items: [] };
      turns.push(current);
    }
    return current;
  };

  function feedLine(line) {
    if (!line || !line.trim() || !lineRelevantForRollout(line, includeToolCalls)) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    const type = obj.type;
    const payload = obj.payload || {};

    if (type === "session_meta") {
      if (typeof payload.cwd === "string" && payload.cwd) cwd = payload.cwd;
      if (typeof payload.id === "string" && payload.id) ownThreadId = payload.id;
    } else if (type === "event_msg") {
      if (payload.type === "task_started") {
        status = "running";
        current = { turnId: payload.turn_id || null, items: [] };
        turns.push(current);
      } else if (payload.type === "task_complete" || payload.type === "turn_aborted") {
        status = "idle";
      }
    } else if (type === "response_item") {
      const ptype = payload.type;
      if (ptype === "message") {
        const role = String(payload.role || "");
        if (role !== "user" && role !== "assistant") return;
        const msgText = extractMessageText(payload).trim();
        if (!msgText || isAmbientHarnessMessage(role, msgText)) return;
        const turn = ensureTurn();
        const deleg = role === "user" ? parseCodexDelegation(msgText) || parseLegacyThreadPrefix(msgText) : null;
        if (deleg) {
          turn.items.push({
            role,
            fromThreadId: deleg.sourceThreadId,
            text: truncateChars(deleg.input.trim(), maxCharsPerItem),
          });
        } else {
          turn.items.push({ role, text: truncateChars(msgText, maxCharsPerItem) });
        }
      } else if (
        (ptype === "function_call_output" || ptype === "custom_tool_call_output") &&
        payload.name === "send_message_to_thread" &&
        typeof payload.output === "string" &&
        parseCodexDelegation(payload.output) &&
        !callIds.has(payload.call_id)
      ) {
        // Incoming native delegation (app-server >= 0.151 delivers it as an orphan tool
        // output). Own outbound sends have a matching function_call recorded above.
        const deleg = parseCodexDelegation(payload.output);
        const isOwnOutbound = !deleg.sourceThreadId || deleg.sourceThreadId === ownThreadId;
        if (isOwnOutbound) {
          if (includeToolCalls) {
            const turn = ensureTurn();
            turn.items.push({
              role: "tool_output",
              output: truncateChars(deleg.input.trim(), maxCharsPerItem),
            });
          }
        } else {
          const turn = ensureTurn();
          turn.items.push({
            role: "user",
            fromThreadId: deleg.sourceThreadId,
            text: truncateChars(deleg.input.trim(), maxCharsPerItem),
          });
        }
      } else if (ptype === "function_call" || ptype === "custom_tool_call") {
        if (payload.name === "send_message_to_thread" && payload.call_id) callIds.add(payload.call_id);
        if (!includeToolCalls) return;
        const turn = ensureTurn();
        turn.items.push({
          role: "tool_call",
          name: payload.name || "",
          arguments: truncateChars(
            typeof payload.arguments === "string"
              ? payload.arguments
              : typeof payload.input === "string"
                ? payload.input
                : JSON.stringify(payload.arguments ?? payload.input ?? ""),
            maxCharsPerItem
          ),
        });
      } else if (includeToolCalls && (ptype === "function_call_output" || ptype === "custom_tool_call_output")) {
        const turn = ensureTurn();
        const out = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "");
        turn.items.push({
          role: "tool_output",
          output: truncateChars(out, maxCharsPerItem),
        });
      }
    }
  }

  function finish() {
    const nonEmpty = turns.filter((t) => t.items.length > 0);
    const q = String(query || "").trim().toLowerCase();
    let pool = nonEmpty;
    let matchedTurns = null;
    if (q) {
      pool = nonEmpty.filter((t) =>
        t.items.some((it) => {
          const hay = `${it.text || ""}\n${it.name || ""}\n${it.arguments || ""}\n${it.output || ""}`.toLowerCase();
          return hay.includes(q);
        })
      );
      matchedTurns = pool.length;
    }
    const off = Math.max(0, Number(turnOffset) || 0);
    const end = Math.max(0, pool.length - off);
    const start = Math.max(0, end - turnLimit);
    const sliced = pool.slice(start, end);
    return {
      cwd,
      status,
      totalTurns: nonEmpty.length,
      ...(matchedTurns !== null ? { matchedTurns } : {}),
      turns: sliced,
    };
  }

  return { feedLine, finish };
}

function parseRolloutTurns(text, turnLimit, includeToolCalls, maxCharsPerItem, opts = {}) {
  const parser = createRolloutParser(turnLimit, includeToolCalls, maxCharsPerItem, opts);
  for (const line of text.split(/\r?\n/)) {
    parser.feedLine(line);
  }
  return parser.finish();
}

function parseRolloutFileStreaming(filePath, turnLimit, includeToolCalls, maxCharsPerItem, opts = {}) {
  const parser = createRolloutParser(turnLimit, includeToolCalls, maxCharsPerItem, opts);
  const fd = fs.openSync(filePath, "r");
  const chunkSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  let carry = "";
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      const chunk = carry + buf.toString("utf8", 0, n);
      const lines = chunk.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) parser.feedLine(line);
    }
    if (carry) parser.feedLine(carry);
  } finally {
    fs.closeSync(fd);
  }
  return parser.finish();
}

function remoteOpName(pyScript) {
  if (pyScript === REMOTE_LIST_THREADS_PY) return "list";
  if (pyScript === REMOTE_READ_THREAD_PY) return "read";
  if (pyScript === REMOTE_SEND_APP_SERVER_PY) return "send";
  return null;
}

// 受限登录用的固定脚本：对方 authorized_keys 里用 command= 锁死成只能跑它，
// 只能做 list / read / send 三件事，拿不到 shell。
function peerAgentSource() {
  const ops = {
    list: REMOTE_LIST_THREADS_PY,
    read: REMOTE_READ_THREAD_PY,
    send: REMOTE_SEND_APP_SERVER_PY,
  };
  const encoded = Object.entries(ops)
    .map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(Buffer.from(v, "utf8").toString("base64"))},`)
    .join("\n");
  return [
    "# 由 magpie-codex-peer-bridge 自动生成，插件每次加载时覆盖，不要手改。",
    "import base64, json, sys",
    "try:",
    "    sys.stdout.reconfigure(encoding='utf-8')",
    "except Exception:",
    "    pass",
    'MARKER = "@@MAGPIE_PEER@@"',
    "OPS = {",
    encoded,
    "}",
    "try:",
    "    REQ = json.loads(sys.stdin.read() or '{}')",
    "except Exception:",
    "    REQ = {}",
    "op = REQ.get('op')",
    "if op not in OPS:",
    "    print(MARKER + json.dumps({'__error__': 'unknown op: %s' % op}))",
    "    sys.exit(2)",
    "ARGS = REQ.get('args') or {}",
    "src = base64.b64decode(OPS[op]).decode('utf-8')",
    "try:",
    "    exec(compile(src, 'peer-' + op, 'exec'), {'ARGS': ARGS, 'MARKER': MARKER, 'json': json, 'base64': base64, 'sys': sys, '__name__': '__main__'})",
    "except SystemExit:",
    "    raise",
    "except Exception as _e:",
    "    print(MARKER + json.dumps({'__error__': str(_e)}, ensure_ascii=False))",
    "    sys.exit(1)",
    "",
  ].join("\n");
}

function peerAgentPath() {
  return path.join(os.homedir(), ".config", "magpie", "peer-bridge-agent.py");
}

function writePeerAgentFile(target = peerAgentPath()) {
  const src = peerAgentSource();
  try {
    if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === src) return target;
  } catch {}
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, src, { mode: 0o644 });
  fs.renameSync(tmp, target);
  return target;
}

function runRemotePython(host, pyScript, argsObj, timeoutMs = SSH_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const sshArgs = [
      "-o",
      "BatchMode=yes",
      "-o",
      `ConnectTimeout=${host.connectTimeoutSec || 8}`,
      "-o",
      "LogLevel=ERROR",
    ];
    if (host.sshPort) sshArgs.push("-p", String(host.sshPort));
    if (host.identityFile) sshArgs.push("-i", host.identityFile.replace(/^~(?=\/|$)/, os.homedir()));
    sshArgs.push(
      host.sshTarget,
      `PY=$(command -v python3 || command -v python); [ -n "$PY" ] || { echo "python3 not found" >&2; exit 3; }; PYTHONIOENCODING=utf-8 exec "$PY" -`
    );

    const payloadB64 = Buffer.from(JSON.stringify(argsObj), "utf8").toString("base64");
    const wrappedScript = [
      "import base64, json, sys",
      `ARGS = json.loads(base64.b64decode("${payloadB64}").decode("utf-8"))`,
      'MARKER = "@@MAGPIE_PEER@@"',
      "try:",
      ...pyScript.split("\n").map((l) => "    " + l),
      "except Exception as _e:",
      '    print(MARKER + json.dumps({"__error__": str(_e)}, ensure_ascii=False))',
      "    sys.exit(1)",
    ].join("\n");

    let stdinPayload = wrappedScript;
    if (host.forcedAgent) {
      const op = remoteOpName(pyScript);
      if (!op) return reject(new Error(`operation not allowed on restricted host ${host.name}`));
      stdinPayload = JSON.stringify({ op, args: argsObj });
    }

    const child = spawn("ssh", sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`SSH timeout (${timeoutMs}ms) to ${host.name}`));
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const markerLine = stdout
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.includes("@@MAGPIE_PEER@@"));
      if (markerLine) {
        const idx = markerLine.indexOf("@@MAGPIE_PEER@@") + "@@MAGPIE_PEER@@".length;
        try {
          const parsed = JSON.parse(markerLine.slice(idx));
          if (parsed && parsed.__error__) return reject(new Error(parsed.__error__));
          return resolve(parsed);
        } catch (e) {
          return reject(new Error(`Remote JSON parse failed: ${e.message}`));
        }
      }
      reject(new Error(stderr.trim() || `SSH exited with code ${code}`));
    });
    child.stdin.end(stdinPayload);
  });
}

const REMOTE_LIST_THREADS_PY = `
import glob, os, re, sqlite3
codex_dir = os.path.expanduser(os.environ.get("CODEX_HOME") or "~/.codex")
cands = []
for p in glob.glob(os.path.join(codex_dir, "state_*.sqlite")):
    m = re.search(r"state_(\\d+)\\.sqlite$", p)
    if m:
        cands.append((int(m.group(1)), os.path.getmtime(p), p))
cands.sort(reverse=True)
if not cands:
    print(MARKER + json.dumps({"threads": []}))
    raise SystemExit(0)
db = sqlite3.connect("file:" + cands[0][2] + "?mode=ro", uri=True)
cur = db.cursor()
cols = [r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()]
has_name = "name" in cols
has_prev = "first_user_message" in cols
has_arch = "archived" in cols
has_pin = "is_pinned" in cols
sel = ",".join([
    "id",
    "name" if has_name else "NULL",
    "title",
    "first_user_message" if has_prev else "title",
    "cwd",
    "updated_at",
    "archived" if has_arch else "0",
    "is_pinned" if has_pin else "0",
])
arch = 1 if ARGS.get("archived") else 0
where = f"WHERE archived = {arch}" if has_arch else ""
limit = int(ARGS.get("limit") or 20)
rows = cur.execute(f"SELECT {sel} FROM threads {where} ORDER BY updated_at DESC LIMIT ?", (limit,)).fetchall()
out = []
for r in rows:
    out.append({
        "id": r[0] or "",
        "name": r[1],
        "title": r[2] or "",
        "preview": r[3] or "",
        "cwd": r[4] or "",
        "updatedAt": int(r[5] or 0),
        "archived": bool(r[6]),
        "isPinned": bool(r[7]),
    })
print(MARKER + json.dumps({"threads": out}, ensure_ascii=False))
`;

const REMOTE_READ_THREAD_PY = `
import glob, os, re, sqlite3
tid = ARGS["threadId"]
codex_dir = os.path.expanduser(os.environ.get("CODEX_HOME") or "~/.codex")
rollout = None
meta = {"id": tid, "name": None, "title": "", "cwd": "", "updatedAt": 0, "archived": False}
cands = []
for p in glob.glob(os.path.join(codex_dir, "state_*.sqlite")):
    m = re.search(r"state_(\\d+)\\.sqlite$", p)
    if m:
        cands.append((int(m.group(1)), os.path.getmtime(p), p))
cands.sort(reverse=True)
if cands:
    db = sqlite3.connect("file:" + cands[0][2] + "?mode=ro", uri=True)
    cur = db.cursor()
    cols = [r[1] for r in cur.execute("PRAGMA table_info(threads)").fetchall()]
    sel = ",".join([
        "id",
        "name" if "name" in cols else "NULL",
        "title",
        "cwd",
        "updated_at",
        "archived" if "archived" in cols else "0",
        "rollout_path" if "rollout_path" in cols else "NULL",
    ])
    row = cur.execute(f"SELECT {sel} FROM threads WHERE id = ? LIMIT 1", (tid,)).fetchone()
    if row:
        meta = {"id": row[0], "name": row[1], "title": row[2] or "", "cwd": row[3] or "", "updatedAt": int(row[4] or 0), "archived": bool(row[5])}
        if row[6] and os.path.exists(row[6]):
            rollout = row[6]
if not rollout:
    best = None
    for sub in ("sessions", "archived_sessions"):
        root = os.path.join(codex_dir, sub)
        if not os.path.isdir(root):
            continue
        for dp, _, fns in os.walk(root):
            for fn in fns:
                if fn.endswith(".jsonl") and tid in fn:
                    fp = os.path.join(dp, fn)
                    mt = os.path.getmtime(fp)
                    if not best or mt > best[0]:
                        best = (mt, fp)
    if best:
        rollout = best[1]
if not rollout or not os.path.exists(rollout):
    print(MARKER + json.dumps({"found": False}))
    raise SystemExit(0)
if ARGS.get("metaOnly"):
    print(MARKER + json.dumps({"found": True, "meta": meta, "rolloutMtime": os.path.getmtime(rollout)}, ensure_ascii=False))
    raise SystemExit(0)

turn_limit = min(max(int(ARGS.get("turnLimit") or 8), 1), 30)
turn_offset = max(int(ARGS.get("turnOffset") or 0), 0)
include_tools = bool(ARGS.get("includeToolCalls"))
max_chars = min(max(int(ARGS.get("maxCharsPerItem") or 2000), 200), 12000)
query = str(ARGS.get("query") or "").strip().lower()

DELEG_RE = re.compile(
    r"^<codex_delegation>\\s*<source_thread_id>([^<]*)</source_thread_id>\\s*(?:<source_orbit_id>([^<]*)</source_orbit_id>\\s*)?<input>([\\s\\S]*)</input>\\s*</codex_delegation>$"
)
LEGACY_RE = re.compile(r"^\\[Message from thread ([^\\]\\s]+)\\]\\r?\\n([\\s\\S]*)$")

def unesc(s):
    return s.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")

def parse_deleg(s):
    if not isinstance(s, str):
        return None
    m = DELEG_RE.match(s.strip())
    if not m or "<" in m.group(3):
        return None
    return (unesc(m.group(1)).strip() or None, unesc(m.group(3)))

def parse_legacy(s):
    if not isinstance(s, str):
        return None
    m = LEGACY_RE.match(s)
    return (m.group(1), m.group(2)) if m else None

def trunc(s, n):
    if not s:
        return ""
    return s if len(s) <= n else s[:n] + "…"

def is_ambient(role, t):
    if role != "user":
        return False
    ts = t.strip()
    return (
        ts.startswith("<environment_context>")
        or ts.startswith("<permissions instructions>")
        or ts.startswith("<collaboration_mode>")
        or ts.startswith("<turn_aborted>")
        or ts.startswith("# AGENTS.md instructions for ")
    )

def extract_text(payload):
    c = payload.get("content")
    if isinstance(c, str):
        return c
    if not isinstance(c, list):
        return ""
    parts = []
    for it in c:
        if isinstance(it, dict):
            if isinstance(it.get("text"), str):
                parts.append(it["text"])
            elif isinstance(it.get("input_text"), str):
                parts.append(it["input_text"])
    return "\\n".join(parts)

cwd = ""
status = "idle"
own_tid = None
call_ids = set()
turns = []
current = None

def ensure_turn(turn_id=None):
    global current
    if current is None:
        current = {"turnId": turn_id, "items": []}
        turns.append(current)
    return current

size = os.path.getsize(rollout)
with open(rollout, "rb") as fh:
    for raw_line in fh:
        if not raw_line.strip():
            continue
        if (
            b'"session_meta"' not in raw_line
            and b'"task_started"' not in raw_line
            and b'"task_complete"' not in raw_line
            and b'"turn_aborted"' not in raw_line
        ):
            if b'"response_item"' not in raw_line:
                continue
            if b'"message"' not in raw_line and b"send_message_to_thread" not in raw_line:
                if not include_tools or (
                    b'"function_call"' not in raw_line
                    and b'"custom_tool_call"' not in raw_line
                    and b'"function_call_output"' not in raw_line
                    and b'"custom_tool_call_output"' not in raw_line
                ):
                    continue
        try:
            obj = json.loads(raw_line.decode("utf-8", errors="replace"))
        except Exception:
            continue
        tp = obj.get("type")
        pl = obj.get("payload") or {}
        if tp == "session_meta":
            if isinstance(pl.get("cwd"), str) and pl["cwd"]:
                cwd = pl["cwd"]
            if isinstance(pl.get("id"), str) and pl["id"]:
                own_tid = pl["id"]
        elif tp == "event_msg":
            pt = pl.get("type")
            if pt == "task_started":
                status = "running"
                current = {"turnId": pl.get("turn_id") or None, "items": []}
                turns.append(current)
            elif pt in ("task_complete", "turn_aborted"):
                status = "idle"
        elif tp == "response_item":
            pt = pl.get("type")
            if pt == "message":
                role = str(pl.get("role") or "")
                if role not in ("user", "assistant"):
                    continue
                msg_text = extract_text(pl).strip()
                if not msg_text or is_ambient(role, msg_text):
                    continue
                t = ensure_turn()
                deleg = (parse_deleg(msg_text) or parse_legacy(msg_text)) if role == "user" else None
                if deleg:
                    t["items"].append({"role": role, "fromThreadId": deleg[0], "text": trunc(deleg[1].strip(), max_chars)})
                else:
                    t["items"].append({"role": role, "text": trunc(msg_text, max_chars)})
            elif (
                pt in ("function_call_output", "custom_tool_call_output")
                and pl.get("name") == "send_message_to_thread"
                and isinstance(pl.get("output"), str)
                and parse_deleg(pl.get("output")) is not None
                and pl.get("call_id") not in call_ids
            ):
                deleg = parse_deleg(pl.get("output"))
                is_own = (not deleg[0]) or (deleg[0] == own_tid)
                if is_own:
                    if include_tools:
                        ensure_turn()["items"].append({"role": "tool_output", "output": trunc(deleg[1].strip(), max_chars)})
                else:
                    ensure_turn()["items"].append({"role": "user", "fromThreadId": deleg[0], "text": trunc(deleg[1].strip(), max_chars)})
            elif pt in ("function_call", "custom_tool_call"):
                if pl.get("name") == "send_message_to_thread" and pl.get("call_id"):
                    call_ids.add(pl.get("call_id"))
                if not include_tools:
                    continue
                a_val = pl.get("arguments")
                if not isinstance(a_val, str):
                    a_val = pl.get("input") if isinstance(pl.get("input"), str) else json.dumps(pl.get("arguments") if pl.get("arguments") is not None else pl.get("input", ""), ensure_ascii=False)
                ensure_turn()["items"].append({"role": "tool_call", "name": pl.get("name") or "", "arguments": trunc(a_val, max_chars)})
            elif include_tools and pt in ("function_call_output", "custom_tool_call_output"):
                out_v = pl.get("output")
                out_s = out_v if isinstance(out_v, str) else json.dumps(out_v if out_v is not None else "", ensure_ascii=False)
                ensure_turn()["items"].append({"role": "tool_output", "output": trunc(out_s, max_chars)})

non_empty = [t for t in turns if t["items"]]
pool = non_empty
matched_turns = None
if query:
    pool = []
    for t in non_empty:
        for it in t["items"]:
            hay = "\\n".join([str(it.get("text") or ""), str(it.get("name") or ""), str(it.get("arguments") or ""), str(it.get("output") or "")]).lower()
            if query in hay:
                pool.append(t)
                break
    matched_turns = len(pool)

end_idx = max(0, len(pool) - turn_offset)
start_idx = max(0, end_idx - turn_limit)
sliced = pool[start_idx:end_idx]

res_obj = {
    "found": True,
    "parsed": True,
    "meta": meta,
    "cwd": cwd,
    "status": status,
    "totalTurns": len(non_empty),
    "turns": sliced,
    "rolloutMtime": os.path.getmtime(rollout),
    "rolloutBytes": size,
}
if matched_turns is not None:
    res_obj["matchedTurns"] = matched_turns
print(MARKER + json.dumps(res_obj, ensure_ascii=False))
`;

const REMOTE_SEND_APP_SERVER_PY = `
import os, socket, struct
tid = ARGS["threadId"]
text = ARGS["prompt"]
codex_dir = os.path.expanduser(os.environ.get("CODEX_HOME") or "~/.codex")
sock_path = os.path.realpath(os.path.join(codex_dir, "app-server-control", "app-server-control.sock"))
if not os.path.exists(sock_path):
    raise RuntimeError(f"app-server socket not found: {sock_path}")

def ws_connect(p):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(25)
    s.connect(p)
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET / HTTP/1.1\\r\\nHost: localhost\\r\\nUpgrade: websocket\\r\\n"
        f"Connection: Upgrade\\r\\nSec-WebSocket-Key: {key}\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"
    )
    s.sendall(req.encode())
    head = b""
    while b"\\r\\n\\r\\n" not in head:
        c = s.recv(1)
        if not c:
            raise RuntimeError("handshake closed")
        head += c
    return s

def ws_send(s, body):
    data = body.encode("utf-8")
    mask = os.urandom(4)
    n = len(data)
    if n < 126:
        hdr = bytes([0x81, 0x80 | n])
    elif n < 65536:
        hdr = bytes([0x81, 0x80 | 126]) + struct.pack(">H", n)
    else:
        hdr = bytes([0x81, 0x80 | 127]) + struct.pack(">Q", n)
    s.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def recv_exact(s, n):
    b = b""
    while len(b) < n:
        c = s.recv(n - len(b))
        if not c:
            raise RuntimeError("socket closed")
        b += c
    return b

def ws_recv(s):
    msg = b""
    while True:
        b1, b2 = recv_exact(s, 2)
        op = b1 & 0x0F
        n = b2 & 0x7F
        if n == 126:
            n = struct.unpack(">H", recv_exact(s, 2))[0]
        elif n == 127:
            n = struct.unpack(">Q", recv_exact(s, 8))[0]
        mask = recv_exact(s, 4) if (b2 & 0x80) else None
        payload = recv_exact(s, n)
        if mask:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if op == 9:
            pm = os.urandom(4)
            s.sendall(bytes([0x8A, 0x80 | len(payload)]) + pm + bytes(b ^ pm[i % 4] for i, b in enumerate(payload)))
            continue
        if op == 8:
            raise RuntimeError("server closed")
        msg += payload
        if b1 & 0x80:
            return msg.decode("utf-8")

sock = ws_connect(sock_path)
seq = 0
def call(method, params):
    global seq
    seq += 1
    mid = seq
    ws_send(sock, json.dumps({"jsonrpc": "2.0", "id": mid, "method": method, "params": params}))
    while True:
        m = json.loads(ws_recv(sock))
        if m.get("id") == mid and "method" not in m:
            if "error" in m:
                raise RuntimeError(f"{method}: {json.dumps(m['error'], ensure_ascii=False)}")
            return m["result"]

call("initialize", {"clientInfo": {"name": "magpie-codex-peer", "version": "0.1.0"}})
ws_send(sock, json.dumps({"jsonrpc": "2.0", "method": "initialized"}))

# 同一个对话不能被两个 Codex 进程同时加载：各自在内存里有一份历史，会互相看不到对方写的轮次。
# 加载中的进程会一直开着对话记录文件，用这个判断还有谁在用它。
def find_rollout():
    best = None
    for sub in ("sessions", "archived_sessions"):
        root = os.path.join(codex_dir, sub)
        if not os.path.isdir(root):
            continue
        for dp, _, fns in os.walk(root):
            for fn in fns:
                if fn.endswith(".jsonl") and tid in fn:
                    fp = os.path.join(dp, fn)
                    mt = os.path.getmtime(fp)
                    if not best or mt > best[0]:
                        best = (mt, fp)
    return best[1] if best else None

def holder_pids(fp):
    real = os.path.realpath(fp)
    pids = set()
    if os.path.isdir("/proc/self/fd"):
        me = os.getuid()
        for d in os.listdir("/proc"):
            if not d.isdigit():
                continue
            try:
                if os.stat("/proc/" + d).st_uid != me:
                    continue
                for fd in os.listdir("/proc/" + d + "/fd"):
                    try:
                        if os.readlink("/proc/" + d + "/fd/" + fd) == real:
                            pids.add(int(d))
                            break
                    except OSError:
                        pass
            except OSError:
                pass
    else:
        import subprocess
        try:
            out = subprocess.run(["lsof", "-t", "--", real], capture_output=True, text=True, timeout=10).stdout
            pids = {int(x) for x in out.split() if x.strip().isdigit()}
        except Exception:
            pass
    pids.discard(os.getpid())
    return pids

def holder_names(pids):
    names = []
    for p in sorted(pids):
        try:
            import subprocess
            names.append(subprocess.run(["ps", "-o", "comm=", "-p", str(p)], capture_output=True, text=True, timeout=5).stdout.strip() or str(p))
        except Exception:
            names.append(str(p))
    return names

force = bool(ARGS.get("force"))
loaded_here = True
t = None
try:
    t = call("thread/read", {"threadId": tid, "includeTurns": False})
    if (((t.get("thread") or t).get("status") or {}).get("type")) == "notLoaded":
        loaded_here = False
except RuntimeError as e:
    if "not loaded" not in str(e):
        raise
    loaded_here = False
rollout_path = ((t or {}).get("thread") or {}).get("path") or find_rollout()

if rollout_path and not force:
    holders = holder_pids(rollout_path)
    # 这里已经加载时，holders 里有本机 app-server 自己；多于一个才说明别处也开着
    if (holders and not loaded_here) or len(holders) > 1:
        raise RuntimeError(
            "BUSY_ELSEWHERE: 这个对话正被另一个 Codex 进程加载着（" + ", ".join(holder_names(holders)) + "）。"
            "两个进程同时往一个对话里写会互相看不到对方的轮次，所以没有发送。"
            "插件会把消息放进待发队列，等对方松开后自动发出。"
        )

if not loaded_here:
    call("thread/resume", {"threadId": tid, "excludeTurns": True})
    t = call("thread/read", {"threadId": tid, "includeTurns": False})

thread_obj = t.get("thread", t)
status_type = (thread_obj.get("status") or {}).get("type")
inp = [{"type": "text", "text": text}]

if status_type == "active":
    turns = call("thread/turns/list", {"threadId": tid, "limit": 1})
    rows = turns.get("data") or turns.get("turns") or []
    if rows:
        try:
            r = call("turn/steer", {"threadId": tid, "expectedTurnId": rows[0]["id"], "input": inp})
            print(MARKER + json.dumps({"via": "app_server_sock", "mode": "steer", "turnId": r.get("turnId")}))
            raise SystemExit(0)
        except RuntimeError:
            pass

try:
    call("thread/resume", {"threadId": tid, "excludeTurns": True})
except RuntimeError:
    pass
r = call("turn/start", {"threadId": tid, "input": inp})
turn_id = (r.get("turn") or {}).get("id") or r.get("turnId")
print(MARKER + json.dumps({"via": "app_server_sock", "mode": "start", "turnId": turn_id}))
`;

function resolveDesktopIpcSock() {
  const direct = path.join(codexDir(), "ipc", "ipc.sock");
  if (fs.existsSync(direct)) return direct;
  if (typeof process.getuid === "function") {
    const fallback = path.join(os.tmpdir(), "codex-ipc", `ipc-${process.getuid()}.sock`);
    if (fs.existsSync(fallback)) return fallback;
  }
  return null;
}

class DesktopIpcClient {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = new Map();
    this.closed = false;

    socket.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this._drain();
    });
    socket.on("error", (err) => this._failAll(err));
    socket.on("close", () => this._failAll(new Error("IPC socket closed")));
  }

  static connect(sockPath, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(sockPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error("Connect ipc.sock timeout"));
      }, timeoutMs);
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(new DesktopIpcClient(sock));
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  _writeFrame(obj) {
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    const hdr = Buffer.allocUnsafe(4);
    hdr.writeUInt32LE(payload.length, 0);
    this.socket.write(Buffer.concat([hdr, payload]));
  }

  _drain() {
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len === 0 || len > 32 * 1024 * 1024) {
        this._failAll(new Error(`Invalid IPC frame length: ${len}`));
        this.close();
        return;
      }
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let msg;
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch {
        continue;
      }
      if (msg.type === "client-discovery-request" && msg.requestId) {
        this._writeFrame({
          type: "client-discovery-response",
          requestId: msg.requestId,
          response: { canHandle: false },
        });
      } else if (msg.type === "response" && msg.requestId) {
        const waiter = this.waiters.get(msg.requestId);
        if (waiter) {
          this.waiters.delete(msg.requestId);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    }
  }

  _failAll(err) {
    if (this.closed) return;
    this.closed = true;
    for (const [, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiters.clear();
  }

  request(clientId, method, version, params, { targetClientId = null, hostId = null, timeoutMs = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("IPC client closed"));
      const reqId = crypto.randomUUID();
      const envelope = {
        type: "request",
        requestId: reqId,
        sourceClientId: clientId,
        version,
        method,
        params,
        timeoutMs,
      };
      if (targetClientId) envelope.targetClientId = targetClientId;
      if (hostId && hostId !== "local") envelope.hostId = hostId;
      const timer = setTimeout(() => {
        this.waiters.delete(reqId);
        reject(new Error(`IPC ${method} timeout`));
      }, timeoutMs + 2000);
      this.waiters.set(reqId, { resolve, reject, timer });
      this._writeFrame(envelope);
    });
  }

  close() {
    this._failAll(new Error("IPC closed"));
    try {
      this.socket.destroy();
    } catch {}
  }
}

async function sendViaDesktopIpc(hostId, threadId, cwd, wrappedPrompt, modelOverride, effortOverride) {
  const sockPath = resolveDesktopIpcSock();
  if (!sockPath) throw new Error("~/.codex/ipc/ipc.sock not found");
  const client = await DesktopIpcClient.connect(sockPath, 3000);
  try {
    const initResp = await client.request("initializing-client", "initialize", 0, { clientType: "cli" }, { timeoutMs: 3000 });
    const clientId = initResp?.result?.clientId;
    if (!clientId) throw new Error("IPC initialize missing clientId");

    const disc = await client.request(
      clientId,
      "thread-owner-discovery",
      1,
      { hostId, conversationId: threadId },
      { timeoutMs: 4000 }
    );
    if (disc?.resultType !== "success" || !disc?.handledByClientId) {
      throw new Error(`Desktop does not hold thread (${disc?.error || "no-client-found"})`);
    }
    const owner = disc.handledByClientId;
    const isRemote = hostId !== "local";
    const baseVer = (v) => (isRemote ? v + 1 : v);

    if (modelOverride || effortOverride) {
      const settings = {};
      if (modelOverride) settings.model = modelOverride;
      if (effortOverride) settings.effort = effortOverride;
      try {
        await client.request(
          clientId,
          "thread-follower-update-thread-settings",
          baseVer(2),
          { conversationId: threadId, threadSettings: settings },
          { targetClientId: owner, hostId, timeoutMs: 5000 }
        );
      } catch {}
    }

    const msgId = crypto.randomUUID();
    const input = [{ type: "text", text: wrappedPrompt, text_elements: [] }];
    const restoreMessage = {
      id: msgId,
      text: wrappedPrompt,
      context: {
        prompt: wrappedPrompt,
        addedFiles: [],
        fileAttachments: [],
        ideContext: null,
        imageAttachments: [],
        workspaceRoots: [cwd || ""],
      },
      cwd: cwd || "",
      createdAt: Date.now(),
    };

    const steer = await client.request(
      clientId,
      "thread-follower-steer-turn",
      baseVer(1),
      {
        conversationId: threadId,
        clientUserMessageId: msgId,
        input,
        attachments: [],
        restoreMessage,
      },
      { targetClientId: owner, hostId, timeoutMs: 12000 }
    );
    if (steer?.resultType === "success") {
      return { via: "desktop_ipc", mode: "steer", result: steer.result ?? null };
    }

    const turnReq = { threadId, input, clientUserMessageId: msgId };
    if (modelOverride) turnReq.model = modelOverride;
    if (effortOverride) turnReq.effort = effortOverride;

    const start = await client.request(
      clientId,
      "thread-follower-start-turn",
      baseVer(2),
      {
        conversationId: threadId,
        turnStart: {
          request: turnReq,
          context: {
            restoreMessage,
            attachments: [],
            inheritThreadSettings: true,
          },
        },
      },
      { targetClientId: owner, hostId, timeoutMs: 25000 }
    );
    if (start?.resultType === "success") {
      return { via: "desktop_ipc", mode: "start", result: start.result ?? null };
    }
    throw new Error(`start-turn failed: ${start?.error || "unknown-ipc-error"}`);
  } finally {
    client.close();
  }
}

function runLocalPython(pyScript, argsObj, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const payloadB64 = Buffer.from(JSON.stringify(argsObj), "utf8").toString("base64");
    const wrappedScript = [
      "import base64, json, sys",
      `ARGS = json.loads(base64.b64decode("${payloadB64}").decode("utf-8"))`,
      'MARKER = "@@MAGPIE_PEER@@"',
      "try:",
      ...pyScript.split("\n").map((l) => "    " + l),
      "except Exception as _e:",
      '    print(MARKER + json.dumps({"__error__": str(_e)}, ensure_ascii=False))',
      "    sys.exit(1)",
    ].join("\n");

    const child = spawn("python3", ["-"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`Local python timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const markerLine = stdout
        .split(/\r?\n/)
        .reverse()
        .find((l) => l.includes("@@MAGPIE_PEER@@"));
      if (markerLine) {
        const idx = markerLine.indexOf("@@MAGPIE_PEER@@") + "@@MAGPIE_PEER@@".length;
        try {
          const parsed = JSON.parse(markerLine.slice(idx));
          if (parsed && parsed.__error__) return reject(new Error(parsed.__error__));
          return resolve(parsed);
        } catch (e) {
          return reject(new Error(`Local JSON parse failed: ${e.message}`));
        }
      }
      reject(new Error(stderr.trim() || `python3 exited with code ${code}`));
    });
    child.stdin.end(wrappedScript);
  });
}

async function handleListThreads(args = {}) {
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
  const archived = Boolean(args.archived);
  const target = resolveHostByHint(args.hostId);
  const allThreads = [];
  const unavailableHosts = [];

  if (!target || target.kind === "local") {
    for (const row of queryLocalThreads(archived, limit)) {
      allThreads.push({
        id: row.id,
        kind: "codex",
        hostId: "local",
        hostDisplayName: localDisplayName(),
        title: cleanDisplayTitle(row.name, row.title),
        preview: truncateChars(row.preview.trim(), 180),
        cwd: row.cwd,
        updatedAt: row.updatedAt,
        archived: row.archived,
        isPinned: row.isPinned,
      });
    }
  }

  const remoteHosts =
    target?.kind === "local"
      ? []
      : target?.kind === "remote"
        ? [target.host]
        : discoverRemoteHosts();

  await Promise.all(
    remoteHosts.map(async (host) => {
      try {
        const res = await runRemotePython(host, REMOTE_LIST_THREADS_PY, { archived, limit });
        for (const item of res?.threads || []) {
          if (!item?.id) continue;
          allThreads.push({
            id: item.id,
            kind: "codex",
            hostId: host.id,
            hostDisplayName: host.name,
            title: cleanDisplayTitle(item.name, item.title),
            preview: truncateChars(String(item.preview || "").trim(), 180),
            cwd: String(item.cwd || ""),
            updatedAt: Number(item.updatedAt || 0),
            archived: Boolean(item.archived),
            isPinned: Boolean(item.isPinned),
          });
        }
      } catch (err) {
        unavailableHosts.push({
          hostId: host.id,
          hostDisplayName: host.name,
          reason: err?.message || String(err),
        });
      }
    })
  );

  allThreads.sort((a, b) => b.updatedAt - a.updatedAt);
  const pinnedThreads = allThreads.filter((t) => t.isPinned);
  return {
    schemaVersion: 4,
    pinnedThreads,
    threads: allThreads.slice(0, limit),
    unavailableHosts,
  };
}

function readLocalThreadPayload(threadId, turnLimit, includeToolCalls, maxCharsPerItem, opts = {}) {
  const row = findLocalThread(threadId);
  if (!row) return null;
  const rolloutPath = row.rolloutPath && fs.existsSync(row.rolloutPath) ? row.rolloutPath : scanLocalRolloutFile(codexDir(), threadId);
  let parsed = { cwd: "", status: "idle", totalTurns: 0, turns: [] };
  let mtimeMs = 0;
  let rolloutBytes = 0;
  if (rolloutPath && fs.existsSync(rolloutPath)) {
    try {
      const stat = fs.statSync(rolloutPath);
      mtimeMs = stat.mtimeMs;
      rolloutBytes = stat.size;
    } catch {}
    parsed = parseRolloutFileStreaming(rolloutPath, turnLimit, includeToolCalls, maxCharsPerItem, opts);
  }
  parsed.status = applyStaleness(parsed.status, mtimeMs);
  return {
    threadId: row.id,
    hostId: "local",
    hostDisplayName: localDisplayName(),
    title: cleanDisplayTitle(row.name, row.title),
    cwd: parsed.cwd || row.cwd,
    status: parsed.status,
    updatedAt: row.updatedAt,
    totalTurns: parsed.totalTurns,
    ...(parsed.matchedTurns !== undefined ? { matchedTurns: parsed.matchedTurns } : {}),
    rolloutBytes,
    turns: parsed.turns,
  };
}

async function readRemoteThreadPayload(host, threadId, turnLimit, includeToolCalls, maxCharsPerItem, opts = {}) {
  const res = await runRemotePython(host, REMOTE_READ_THREAD_PY, {
    threadId,
    turnLimit,
    includeToolCalls,
    maxCharsPerItem,
    query: opts.query || "",
    turnOffset: opts.turnOffset || 0,
  });
  if (!res?.found) return null;
  const meta = res.meta || {};
  const parsed = res.parsed
    ? {
        cwd: res.cwd || "",
        status: res.status || "idle",
        totalTurns: Number(res.totalTurns || 0),
        ...(res.matchedTurns !== undefined ? { matchedTurns: Number(res.matchedTurns) } : {}),
        turns: Array.isArray(res.turns) ? res.turns : [],
      }
    : parseRolloutTurns(res.raw || "", turnLimit, includeToolCalls, maxCharsPerItem, opts);
  parsed.status = applyStaleness(parsed.status, Number(res.rolloutMtime || 0) * 1000);
  return {
    threadId,
    hostId: host.id,
    hostDisplayName: host.name,
    title: cleanDisplayTitle(meta.name, meta.title),
    cwd: parsed.cwd || meta.cwd || "",
    status: parsed.status,
    updatedAt: Number(meta.updatedAt || 0),
    totalTurns: parsed.totalTurns,
    ...(parsed.matchedTurns !== undefined ? { matchedTurns: parsed.matchedTurns } : {}),
    ...(res.rolloutBytes !== undefined ? { rolloutBytes: Number(res.rolloutBytes) } : {}),
    turns: parsed.turns,
  };
}

async function handleReadThread(args = {}) {
  const threadId = String(args.threadId || "").trim();
  if (!threadId) throw new Error("threadId is required");
  const turnLimit = Math.min(Math.max(Number(args.turnLimit) || 8, 1), 30);
  const turnOffset = Math.max(Number(args.turnOffset) || 0, 0);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const includeToolCalls = Boolean(args.includeToolCalls);
  const maxCharsPerItem = Math.min(Math.max(Number(args.maxCharsPerItem) || 2000, 200), 12000);
  const opts = { query, turnOffset };
  const target = resolveHostByHint(args.hostId);

  if (!target || target.kind === "local") {
    const local = readLocalThreadPayload(threadId, turnLimit, includeToolCalls, maxCharsPerItem, opts);
    if (local) return local;
    // Note: Codex Desktop `@thread` mentions on remote chats pass hostId="local"
    // meaning the user's Desktop machine (e.g. Mac). If not found on this gateway
    // host, fall through and search configured remote hosts instead of failing.
  }

  const remoteHosts = target?.kind === "remote" ? [target.host] : discoverRemoteHosts();
  for (const host of remoteHosts) {
    try {
      const remote = await readRemoteThreadPayload(host, threadId, turnLimit, includeToolCalls, maxCharsPerItem, opts);
      if (remote) return remote;
    } catch {}
  }
  throw new Error(`Thread not found on local or remote hosts: ${threadId}`);
}

async function handleWaitThreads(args = {}, signal) {
  const rawIds = Array.isArray(args.threadIds)
    ? args.threadIds
    : typeof args.threadId === "string"
      ? [args.threadId]
      : [];
  const threadIds = rawIds.map((id) => String(id || "").trim()).filter(Boolean);
  if (threadIds.length === 0) throw new Error("threadIds (non-empty array) is required");

  const timeoutSec = Math.min(Math.max(Number(args.timeoutSeconds) || 30, 1), MAX_WAIT_SECONDS);
  const deadline = Date.now() + timeoutSec * 1000;
  let lastSnapshots = [];

  while (true) {
    lastSnapshots = await Promise.all(
      threadIds.map(async (threadId) => {
        try {
          const info = await handleReadThread({
            threadId,
            hostId: args.hostId,
            turnLimit: 2,
            includeToolCalls: false,
            maxCharsPerItem: 800,
          });
          return {
            threadId,
            hostId: info.hostId,
            status: info.status,
            title: info.title,
            lastTurn: info.turns[info.turns.length - 1] || null,
          };
        } catch (err) {
          return { threadId, status: "error", error: err?.message || String(err) };
        }
      })
    );

    const anyRunning = lastSnapshots.some((s) => s.status === "running");
    if (!anyRunning || Date.now() >= deadline || signal?.aborted) {
      return {
        timedOut: anyRunning,
        threads: lastSnapshots,
      };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function handleSendMessage(args = {}) {
  const threadId = String(args.threadId || "").trim();
  const prompt = String(args.prompt || "").trim();
  if (!threadId) throw new Error("threadId is required");
  if (!prompt) throw new Error("prompt is required");

  const sourceThreadId = typeof args.sourceThreadId === "string" && args.sourceThreadId.trim() ? args.sourceThreadId.trim() : null;
  // Always wrap: Codex Desktop shows its native "sent from another chat" badge for this
  // envelope (an empty source_thread_id still shows the badge, just without a jump link).
  const wrappedPrompt = wrapCodexDelegation(prompt, sourceThreadId);
  const modelOverride = typeof args.model === "string" && args.model.trim() ? args.model.trim() : null;
  const effortOverride = typeof args.effort === "string" && args.effort.trim() ? args.effort.trim() : null;
  const force = args.force === true;

  // Locate target host & cwd
  const targetHint = resolveHostByHint(args.hostId);
  let resolvedHost = targetHint;
  let cwd = "";

  if (!resolvedHost || resolvedHost.kind === "local") {
    const local = findLocalThread(threadId);
    if (local) {
      resolvedHost = { kind: "local" };
      cwd = local.cwd || "";
    } else if (resolvedHost?.kind === "local") {
      // Allow fallback to remote hosts when Codex Desktop `@` mention passes hostId="local"
      resolvedHost = null;
    }
  }
  if (!resolvedHost) {
    for (const host of discoverRemoteHosts()) {
      try {
        const res = await runRemotePython(host, REMOTE_READ_THREAD_PY, { threadId, metaOnly: true });
        if (res?.found) {
          resolvedHost = { kind: "remote", host };
          cwd = res.meta?.cwd || "";
          break;
        }
      } catch {}
    }
  }
  if (!resolvedHost) {
    throw new Error(`Could not locate thread ${threadId} on local or remote hosts`);
  }

  const canonicalHostId = resolvedHost.kind === "local" ? "local" : resolvedHost.host.id;
  const job = {
    id: crypto.randomUUID(),
    hostId: canonicalHostId,
    threadId,
    cwd,
    prompt: wrappedPrompt,
    model: modelOverride,
    effort: effortOverride,
    createdAt: Date.now(),
  };
  try {
    return await deliverMessage(job, resolvedHost, force);
  } catch (err) {
    const msg = err?.message || String(err);
    if (!msg.includes("BUSY_ELSEWHERE") || args.queueIfBusy === false) throw err;
    enqueueOutbox(job, msg);
    return {
      ok: true,
      queued: true,
      queueId: job.id,
      hostId: canonicalHostId,
      threadId,
      reason: msg,
      note: `对话正被桌面版占用，消息已进待发队列，对方松开后自动发出（每 ${OUTBOX_RETRY_MS / 1000} 秒检查一次，最多等 ${OUTBOX_MAX_AGE_MS / 3600000} 小时）。用 list_pending_messages 查看。`,
    };
  }
}

// ---- 待发队列：对话被别的进程占着时先存起来，松开后自动发 ----
const OUTBOX_RETRY_MS = 20_000;
const OUTBOX_MAX_AGE_MS = 6 * 60 * 60 * 1000;
let outboxTimer = null;
let outboxRunning = false;

function outboxPath() {
  return path.join(os.homedir(), ".config", "magpie", "peer-bridge-outbox.json");
}

function readOutbox() {
  const v = readJsonFile(outboxPath());
  return v && Array.isArray(v.pending) ? v : { pending: [], done: [] };
}

function writeOutbox(box) {
  box.done = (box.done || []).slice(-50);
  const p = outboxPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(box, null, 2));
  fs.renameSync(tmp, p);
}

function enqueueOutbox(job, reason) {
  const box = readOutbox();
  box.pending.push({ ...job, attempts: 1, lastError: reason, lastTriedAt: Date.now() });
  writeOutbox(box);
  ensureOutboxTimer();
}

function ensureOutboxTimer() {
  if (outboxTimer) return;
  outboxTimer = setInterval(() => {
    flushOutbox().catch(() => {});
  }, OUTBOX_RETRY_MS);
  if (typeof outboxTimer.unref === "function") outboxTimer.unref();
}

function hostForJob(job) {
  if (job.hostId === "local") return { kind: "local" };
  const host = discoverRemoteHosts().find((h) => h.id === job.hostId);
  return host ? { kind: "remote", host } : null;
}

async function flushOutbox() {
  if (outboxRunning) return;
  outboxRunning = true;
  try {
    const box = readOutbox();
    if (!box.pending.length) {
      clearInterval(outboxTimer);
      outboxTimer = null;
      return;
    }
    const keep = [];
    for (const job of box.pending) {
      if (Date.now() - job.createdAt > OUTBOX_MAX_AGE_MS) {
        box.done.push({ ...job, status: "expired", finishedAt: Date.now() });
        continue;
      }
      const target = hostForJob(job);
      if (!target) {
        keep.push({ ...job, lastError: `host ${job.hostId} not configured` });
        continue;
      }
      try {
        const res = await deliverMessage(job, target, false);
        box.done.push({ ...job, status: "sent", finishedAt: Date.now(), turnId: res.turnId || null, via: res.via || null });
      } catch (err) {
        const msg = err?.message || String(err);
        keep.push({ ...job, attempts: (job.attempts || 0) + 1, lastError: msg, lastTriedAt: Date.now() });
      }
    }
    // 处理期间可能有新入队的
    const latest = readOutbox();
    const seen = new Set(box.pending.map((j) => j.id));
    for (const j of latest.pending) if (!seen.has(j.id)) keep.push(j);
    writeOutbox({ pending: keep, done: box.done });
  } finally {
    outboxRunning = false;
  }
}

function handleListPending(args = {}) {
  const box = readOutbox();
  const brief = (j) => ({
    queueId: j.id,
    hostId: j.hostId,
    threadId: j.threadId,
    prompt: truncateChars(unwrapDelegationText(j.prompt), 200),
    createdAt: j.createdAt,
    attempts: j.attempts,
    lastError: j.lastError ? truncateChars(j.lastError, 200) : null,
    status: j.status || "pending",
    turnId: j.turnId || null,
  });
  if (args.cancelQueueId) {
    const before = box.pending.length;
    box.pending = box.pending.filter((j) => j.id !== args.cancelQueueId);
    if (box.pending.length !== before) writeOutbox(box);
  }
  return { pending: box.pending.map(brief), recent: (box.done || []).slice(-10).map(brief) };
}

async function deliverMessage(job, resolvedHost, force) {
  const { hostId: canonicalHostId, threadId, cwd, prompt: wrappedPrompt, model: modelOverride, effort: effortOverride } = job;
  // 1. Try local Codex Desktop IPC first so desktop UI stays in sync
  let ipcError = null;
  try {
    const res = await sendViaDesktopIpc(canonicalHostId, threadId, cwd, wrappedPrompt, modelOverride, effortOverride);
    return { ok: true, hostId: canonicalHostId, threadId, ...res };
  } catch (err) {
    ipcError = err?.message || String(err);
  }

  // 2. Fallback to app-server-control.sock (local Linux / remote SSH host)
  if (resolvedHost.kind === "remote") {
    const res = await runRemotePython(resolvedHost.host, REMOTE_SEND_APP_SERVER_PY, {
      threadId,
      prompt: wrappedPrompt,
      force,
    }, 40_000);
    return { ok: true, hostId: canonicalHostId, threadId, ipcFallbackReason: ipcError, ...res };
  }

  const localRes = await runLocalPython(REMOTE_SEND_APP_SERVER_PY, {
    threadId,
    prompt: wrappedPrompt,
    force,
  }, 40_000);
  return { ok: true, hostId: "local", threadId, ipcFallbackReason: ipcError, ...localRes };
}

export const CodexPeerBridgePlugin = async () => {
  try {
    writePeerAgentFile();
  } catch {}
  try {
    if (readOutbox().pending.length) ensureOutboxTimer();
  } catch {}
  return pluginDefinition();
};

const pluginDefinition = () => ({
  tool: {
    list_threads: {
      description:
        "List Codex threads across local machine and configured remote SSH hosts (reads state_*.sqlite directly, works for old/sidebar threads).",
      args: {
        type: "object",
        properties: {
          hostId: { type: "string", description: "Optional host filter ('local', remote hostId, SSH alias, or display name)." },
          archived: { type: "boolean", description: "Whether to list archived threads (default false)." },
          limit: { type: "integer", description: "Max threads to return (1-50, default 20)." },
        },
      },
      async execute(args) {
        return await handleListThreads(args);
      },
    },
    read_thread: {
      description:
        "Read conversation turns and running status of any local or remote Codex thread directly from its full rollout JSONL (supports keyword search via `query` and backward pagination via `turnOffset`).",
      args: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Target Codex thread ID." },
          hostId: { type: "string", description: "Optional host hint ('local' or remote hostId/alias). If 'local' is not found on this gateway host, remote hosts are searched automatically." },
          turnLimit: { type: "integer", description: "Number of turns to return (1-30, default 8)." },
          turnOffset: { type: "integer", description: "Optional number of most-recent turns to skip for backward pagination (default 0)." },
          query: { type: "string", description: "Optional case-insensitive keyword to filter matching turns across the entire thread history." },
          includeToolCalls: { type: "boolean", description: "Include tool calls and outputs (default false)." },
          maxCharsPerItem: { type: "integer", description: "Max characters per message item (default 2000)." },
        },
        required: ["threadId"],
      },
      async execute(args) {
        return await handleReadThread(args);
      },
    },
    wait_threads: {
      description:
        "Poll one or more Codex threads until they become idle or timeout (up to 45s per call).",
      args: {
        type: "object",
        properties: {
          threadIds: {
            type: "array",
            items: { type: "string" },
            description: "List of Codex thread IDs to wait on.",
          },
          hostId: { type: "string", description: "Optional host hint." },
          timeoutSeconds: { type: "integer", description: "Max seconds to wait (1-45, default 30)." },
        },
        required: ["threadIds"],
      },
      async execute(args, ctx) {
        return await handleWaitThreads(args, ctx?.abort);
      },
    },
    send_message_to_thread: {
      description:
        "Send a message to any existing local or remote Codex thread through that machine's shared Codex app-server (app-server-control.sock; old Codex Desktop IPC is tried first when present). If another Codex process (e.g. the ChatGPT desktop app showing that thread) has it loaded, the message is queued and delivered automatically once it is released (result has queued: true).",
      args: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Target Codex thread ID." },
          prompt: { type: "string", description: "Message text to send to the target thread." },
          hostId: { type: "string", description: "Optional host hint ('local' or remote hostId/alias)." },
          sourceThreadId: { type: "string", description: "Your own (caller) Codex thread ID. Strongly recommended: the target's Codex Desktop shows the native 'Sent by ChatGPT from another chat' badge, and this ID makes the badge link back to your thread." },
          model: { type: "string", description: "Optional model override when sending via Desktop IPC." },
          effort: { type: "string", description: "Optional reasoning effort override when sending via Desktop IPC." },
          force: { type: "boolean", description: "Send even if another Codex process (e.g. a desktop app not sharing the app-server, or codex exec) currently has the thread loaded. Default false; only use after confirming it is safe." },
          queueIfBusy: { type: "boolean", description: "Default true: when the thread is busy elsewhere, queue and deliver later. false: return the BUSY_ELSEWHERE error instead." },
        },
        required: ["threadId", "prompt"],
      },
      async execute(args) {
        return await handleSendMessage(args);
      },
    },
    list_pending_messages: {
      description:
        "List messages waiting in this bridge's outbox (queued because the target thread was busy in another Codex process) and the last delivered/expired ones. Pass cancelQueueId to drop one pending message.",
      args: {
        type: "object",
        properties: {
          cancelQueueId: { type: "string", description: "Optional queueId of a pending message to cancel." },
        },
      },
      async execute(args) {
        return handleListPending(args);
      },
    },
  },
});

export default CodexPeerBridgePlugin;
