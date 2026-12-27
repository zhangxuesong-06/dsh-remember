---
name: codex-memory
description: 回查本地历史。遇到意外失败时，修改前查已授权的方法。
---

用绝对路径调用插件根目录（技能目录向上两级）的 `agent-memory/recall.mjs`。

- 历史：`recall "<查询>" --compact -n 3`；关键词加 `--rank passage`，可用 `--source codex`。
- 逐字核对：`trace "<原话片段>" --compact -n 3`。
- 回读：`show "<ref>" --range <start>:<end> --json`，需上下文时再读整条。
- 失败：`methods find --mechanism "<中文概括，保留原词或错误码>"`，唯一候选用 `methods show <source> <ref>`。修改前核对适用和排除条件。
