"""Private stdio transport for Codex hooks. The Node entry owns all memory behavior."""
import json
import os
import subprocess
import sys

COMMAND = [sys.argv[1], os.path.join(os.path.dirname(__file__), "hook.mjs"), *sys.argv[2:], "--stdio"]
EVENTS = ("UserPromptSubmit", "Stop", "PostToolUse", "PreToolUse")


def dispatch(method, params):
    if method == "initialize":
        return {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}},
                "serverInfo": {"name": "codex_memory_events", "version": "1"}}
    if method == "tools/list":
        return {"tools": []}
    if method == "ping":
        return {}
    if method != "tools/call" or params.get("name") != "capture":
        raise ValueError()
    event = params["arguments"]
    thread = params["_meta"]["threadId"]
    if not thread or thread != event.get("session_id") or event.get("hook_event_name") not in EVENTS:
        raise ValueError()
    result = subprocess.run(COMMAND, input=json.dumps(event).encode(), stdout=subprocess.PIPE, check=True,
                            timeout=13, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return {"content": [{"type": "text", "text": result.stdout.decode()}]}


for line in sys.stdin.buffer:
    try:
        request = json.loads(line)
        if not isinstance(request, dict) or "id" not in request:
            continue
        response = {"jsonrpc": "2.0", "id": request["id"]}
        try:
            response["result"] = dispatch(request["method"], request.get("params", {}))
        except (KeyError, TypeError, ValueError, AttributeError, OSError, subprocess.SubprocessError):
            response["error"] = {"code": -32603, "message": "Codex memory hook failed"}
        sys.stdout.buffer.write(json.dumps(response).encode() + b"\n")
        sys.stdout.buffer.flush()
    except ValueError:
        continue
