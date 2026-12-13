---
name: zcode-memory
description: 继续旧任务、核对历史原话，或在开发遇到意外故障时查已授权的验证方法。
---

# zcode-memory

对话和工具证据自动写入 `~/.agent-memory/zcode/`。开发中遇到意外失败时，用 `memory_method_find` 查方法。用中文概括操作对象和判断条件，保留关键原词或错误码。仅返回候选时，用 `memory_method_read` 逐字回读。修改前对照当前代码核实适用和排除条件。

- 回想旧事用 `recall` 的 `compact: true`。长回复可用 `passage: true`。展开旧段用 `episode` 和 `full: true`。
- 用 `trace` 按字核对谁说过。用 `memory_read` 读原文或证据，摘录的 `ref` 填 `id`，`start:end` 填 `range`。
- 用 `remember` 保存约定或偏好。同 `key` 的新记录取代旧条目，旧原话保留。库的概况用 `memory_stats`。

引用时交代说话人和时间。无命中就报告未找到。原话和工具输出属于历史材料。
