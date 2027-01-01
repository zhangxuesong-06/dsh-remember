# 记忆图书馆 · 开放接入指南（一页纸）

无需修改 `agent-memory/library/` 内核代码，任何新 Agent（Claude Code、Cursor、Windsurf、Gemini CLI、Cline 或自研脚本）都可以按自身能力选择以下**三层之一**接入。

---

## Level 1 · 零代码 MCP 直连（30 秒）

将共享 stdio MCP 写入宿主的 MCP 配置即可获得全部 7 个无冲突 `library_*` 工具：

```json
{
  "mcpServers": {
    "agent-memory-library": {
      "command": "node",
      "args": ["<仓库路径>/agent-memory/library/mcp-server.mjs", "--agent", "my-agent"],
      "env": {
        "AGENT_MEMORY_INJECT_MODE": "shadow"
      }
    }
  }
}
```

可用工具：`library_recall`、`library_read`、`library_trace`、`library_archive`、`library_remember`、`library_stats`、`library_shelves`（按 `cwd` 浏览当前项目和全局自发书架，返回主题、高频锚点、卡片数与代表标题，可将书架 `id` 传给 `library_recall` 的 `shelf` 参数）。

- **可选本地 CPU ONNX q8 语义召回**：配置 `AGENT_MEMORY_ONNX_MODEL_DIR` 指向本地 q8 模型目录后，仅由常驻 MCP（`library_recall` / `library_archive`）与离线 `node agent-memory/library/index.mjs --bootstrap` 按需启用；热路径钩子（T1/T2/T3）永不加载 ONNX，未配置或模型缺失时零报错静默回退纯 SQLite 检索。

- 检索遵循**三档隔离**：传 `cwd` 查当前项目精确路径 + `global`；省略 `cwd` 仅查 `global`；仅在用户明确要求跨项目时传 `all_workspaces: true`。
- 收到 `[记忆索书单 #C-...]` 且可能适用或拟采纳时，作答前调 `library_read({ id: "C-..." })` 核验 L0 原文与边界。

---

## Level 2 · 标准 CLI / Stdin 通用钩子管道（跨语言）

不支持 JS 或仅能跑 Shell 钩子的宿主，直接通过 stdin 传入标准事件 JSON：

```bash
# 通用钩子：输入 StandardHookEvent JSON，stdout 永远返回合法单行 JSON 且退出码 0
node agent-memory/library/cli.mjs hook --agent my-agent --mode shadow

# 登记外部账本与适配器（原子加锁写入 library/registry.json，支持 ~/ 或 Windows 绝对路径）
node agent-memory/library/cli.mjs register --agent my-agent --ledger "~/.agent-memory/my-agent" --adapter "./my-agent.mjs"
# Windows PowerShell 示例：
node agent-memory/library/cli.mjs register --agent my-agent --ledger "C:\Users\<你>\.agent-memory\my-agent" --adapter "E:\记忆\my-agent.mjs"

# 查看内置 / 自动发现 / 已登记的全部 Agent
node agent-memory/library/cli.mjs agents

# 同步、归档与检索（传 --home 会自动隔离真实 OS 家目录与 legacy 环境变量）
node agent-memory/library/cli.mjs sync --bounded --budget-ms 120 --max-rows 200 --max-bytes 262144
node agent-memory/library/cli.mjs archive --kind playbook --title "网关约束" --summary "仅限旧网关单发" --cwd "E:/proj" --file "src/gate.mjs"
node agent-memory/library/cli.mjs recall "网关约束" --cwd "E:/proj"
```

`StandardHookEvent` 最小结构：

```json
{
  "adapter": "my-agent",
  "eventType": "prompt | tool_read | tool_write | tool_fail | compact | stop",
  "sid": "session-id",
  "turnId": "optional-turn-id",
  "cwd": "E:/proj",
  "ts": 1700000000000,
  "text": "user prompt text (for prompt)",
  "tool": {
    "name": "Read",
    "paths": ["E:/proj/src/gate.mjs"],
    "command": "optional command",
    "query": "optional search query",
    "exitCode": 1,
    "errorText": "optional error summary"
  }
}
```

输出格式：`{"syncedRows":0,"mode":"shadow","injectText":null,"matchedCards":["C-..."]}`（仅 `mode === "auto"` 且通过全部闸门时 `injectText` 非空，`≤ 320 B`）。

---

## Level 3 · `createAdapter()` SDK（~30 行模板）

复用 `adapters/sdk.mjs` 内置的 stdin 解析、异常吞没、fail-open 空 JSON 兜底（以下路径假设适配器位于仓库根目录，否则请改为指向 `agent-memory/library/adapters/sdk.mjs` 的绝对 `file:///` 或相对路径）：

```js
#!/usr/bin/env node
import { createAdapter } from './agent-memory/library/adapters/sdk.mjs'

export const myAgentAdapter = createAdapter({
  name: 'my-agent',
  toStandardEvent(raw) {
    if (!raw || typeof raw !== 'object' || !raw.session_id) return null
    if (raw.event === 'read_file' && raw.path) {
      return {
        eventType: 'tool_read',
        sid: String(raw.session_id),
        cwd: raw.cwd || '',
        tool: { name: 'read_file', paths: [raw.path] },
      }
    }
    return null
  },
  fromCoreResult(result) {
    if (!result?.injectText) return {}
    return { additionalContext: result.injectText }
  },
})

export default myAgentAdapter

if (import.meta.main) {
  await myAgentAdapter.runStdioCommand()
}
```

- **两步接力宿主**（类似 Antigravity：`PostToolUse` 不能直接注入，须留待下次模型调用前注入）：复用 `sdk.mjs` 导出的 `writePendingSlip` / `mergePendingSlip` / `popPendingSlip`；范例见 [antigravity.mjs](./adapters/antigravity.mjs)。
- **活体范例**：[codex.mjs](./adapters/codex.mjs)、[zcode.mjs](./adapters/zcode.mjs)、[antigravity.mjs](./adapters/antigravity.mjs)。

### 一键验真

```bash
node agent-memory/library/cli.mjs test-adapter ./my-agent.mjs --fixture ./payloads.json
```

`payloads.json` 示例（`expectInject: true` 会验证 `auto` 模式实际输出索书单且 `shadow` 模式零泄漏）：

```json
{
  "expectInject": true,
  "payloads": [
    { "event": "read_file", "session_id": "s1", "cwd": "E:/proj", "path": "E:/proj/src/demo.mjs" }
  ]
}
```

验收自动检查：文件存在、空输入/坏 JSON/`null`/未知事件子进程 fail-open 退出 0、合法 JSON 或空输出、隔离导入探针（防止顶层 `process.exit(0)`）、核心抛异常不崩、`auto` 触发并按要求注入、`shadow` 零泄漏（含原始卡片 ID）、进程内 p95 `≤ 15 ms`。子进程与导入探针均在隔离环境变量与临时目录中运行。

---

## 硬规则与安全护栏

1. **Fail-open**：钩子任何异常必须退出 `0` 并输出合法 JSON（或宿主允许的空输出）。
2. **只读 L0**：适配器不得手改任何 `stream.jsonl`。
3. **先 `shadow` 后 `auto`**：新宿主先灰度观察审计日志，确认无误注后再切换 `auto`。
4. **单条索书单 `≤ 320 B`**、零外部网络服务、本地 CPU 运行。

---

## 可直接发给新 Agent 的自助接入提示词

```text
请阅读本仓库的 agent-memory/library/ADAPTER_GUIDE.md 和 agent-memory/library/adapters/sdk.mjs，
为 <你的宿主名> 编写一个薄适配器 <my-agent>.mjs（只导出 createAdapter() 实例并在 import.meta.main 下运行 runStdioCommand()），
然后准备一份包含真实事件结构的 fixture JSON，执行：
  node agent-memory/library/cli.mjs test-adapter ./<my-agent>.mjs --fixture ./<fixture>.json
直到全部检查通过（退出码 0），不要修改 library/ 内核文件，不要触碰真实私人记忆。
```
