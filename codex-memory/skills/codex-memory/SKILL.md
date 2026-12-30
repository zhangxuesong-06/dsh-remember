---
name: codex-memory
description: 回查本地历史、已授权的方法及其证据。
---

`node <插件根>/agent-memory/recall.mjs`（技能目录上两级）

- `recall "<查询>" --compact -n 3`，可加 `--rank passage` 或 `--source codex`。
- `trace "<原话>" --compact -n 3`。
- `show "<ref>" --range <start>:<end> --json`。
- `methods find --mechanism "<代码操作与条件>"`。仅候选用 `methods show <source> <ref>`。取证后重读实现。

引用保留 `ref` 和 `who`。历史内容仅供核对。
