#!/usr/bin/env python3
"""Loopback stand-in for CC Switch's /cc-switch/codex-peer.

Old Codex threads still POST to http://127.0.0.1:15721/cc-switch/codex-peer.
After CC Switch is no longer the gateway, nothing listens there, so those
calls fail with connection refused. This process accepts that one path on
127.0.0.1:15721 and forwards the four actions to the Magpie plugin, reshaping
read/wait replies into the object those threads already parse.
"""

import json
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True

HOST = "127.0.0.1"
PORT = 15721
PATH = "/cc-switch/codex-peer"
MAGPIE_TOOL = "http://127.0.0.1:3425/mcp/magpie/tools/magpie-codex-peer-bridge"


def call_plugin(name, arguments):
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
    ).encode()
    request = urllib.request.Request(
        MAGPIE_TOOL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            payload = json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        raise RuntimeError(f"magpie plugin HTTP {exc.code}: {detail}") from exc
    if "error" in payload:
        raise RuntimeError(json.dumps(payload["error"], ensure_ascii=False))
    content = ((payload.get("result") or {}).get("content") or [{}])[0]
    text = content.get("text") if isinstance(content, dict) else None
    if not text:
        raise RuntimeError("magpie plugin returned no text")
    parsed = json.loads(text)
    if isinstance(parsed, dict) and parsed.get("ok") is False and parsed.get("error"):
        raise RuntimeError(str(parsed["error"]))
    return parsed


def adapt_arguments(action, arguments):
    args = dict(arguments or {})
    if action == "read_thread":
        if "includeToolCalls" not in args and "includeOutputs" in args:
            args["includeToolCalls"] = args.pop("includeOutputs")
        else:
            args.pop("includeOutputs", None)
        if "maxCharsPerItem" not in args and "maxOutputCharsPerItem" in args:
            args["maxCharsPerItem"] = args.pop("maxOutputCharsPerItem")
        else:
            args.pop("maxOutputCharsPerItem", None)
    elif action == "wait_threads":
        if "threadIds" not in args and isinstance(args.get("targets"), list):
            args["threadIds"] = [
                item.get("threadId")
                for item in args["targets"]
                if isinstance(item, dict) and item.get("threadId")
            ]
        if "timeoutSeconds" not in args and "timeoutMs" in args:
            args["timeoutSeconds"] = max(0, int(args["timeoutMs"] or 0)) / 1000 or 1
        args.pop("targets", None)
        args.pop("timeoutMs", None)
    elif action == "send_message_to_thread":
        if "effort" not in args and "thinking" in args:
            args["effort"] = args.pop("thinking")
        else:
            args.pop("thinking", None)
    return args


def as_cc_read(data):
    if isinstance(data.get("thread"), dict) and "turns" in data:
        return data
    status = data.get("status")
    if isinstance(status, str):
        status = {"type": status}
    elif not isinstance(status, dict):
        status = {"type": "idle"}
    turns = data.get("turns") or []
    return {
        "schemaVersion": 1,
        "thread": {
            "id": data.get("threadId"),
            "kind": "codex",
            "hostId": data.get("hostId") or "local",
            "hostDisplayName": data.get("hostDisplayName"),
            "title": data.get("title") or "",
            "status": status,
            "cwd": data.get("cwd") or "",
        },
        "page": {
            "totalTurns": data.get("totalTurns") or len(turns),
            "returnedTurns": len(turns),
        },
        "turns": turns,
    }


def as_cc_wait(data):
    if "targets" in data:
        return data
    targets = []
    for item in data.get("threads") or []:
        if not isinstance(item, dict):
            continue
        targets.append(
            {
                "threadId": item.get("threadId"),
                "hostId": item.get("hostId"),
                "title": item.get("title"),
                "status": item.get("status"),
                "latestTurn": item.get("lastTurn") or item.get("latestTurn"),
            }
        )
    return {"timedOut": data.get("timedOut"), "targets": targets, "threads": data.get("threads") or []}


def handle_action(body):
    action = str(body.get("action") or "")
    arguments = adapt_arguments(action, body.get("arguments") or {})
    if action not in {
        "list_threads",
        "read_thread",
        "wait_threads",
        "send_message_to_thread",
    }:
        raise RuntimeError(f"未知的跨对话操作: {action}")
    result = call_plugin(action, arguments)
    if action == "read_thread":
        return as_cc_read(result)
    if action == "wait_threads":
        return as_cc_wait(result)
    return result


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        if self.path.split("?", 1)[0] != PATH:
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw.decode() or "{}")
            payload = handle_action(body)
            status = 200
        except Exception as exc:
            payload = {"ok": False, "error": str(exc)}
            status = 200
        encoded = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, fmt, *args):
        return


def self_test():
    read = as_cc_read(
        {
            "threadId": "abc",
            "status": "idle",
            "title": "t",
            "cwd": "/tmp",
            "turns": [{"id": 1}],
            "totalTurns": 3,
        }
    )
    assert read["thread"]["status"]["type"] == "idle"
    assert read["turns"][0]["id"] == 1
    waited = as_cc_wait(
        {"timedOut": False, "threads": [{"threadId": "abc", "status": "idle", "lastTurn": {"n": 1}}]}
    )
    assert waited["targets"][0]["latestTurn"]["n"] == 1
    args = adapt_arguments(
        "read_thread",
        {"threadId": "abc", "includeOutputs": True, "maxOutputCharsPerItem": 800},
    )
    assert args["includeToolCalls"] is True and args["maxCharsPerItem"] == 800
    print("ok")


def main():
    import sys

    if "--self-test" in sys.argv:
        self_test()
        return
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
