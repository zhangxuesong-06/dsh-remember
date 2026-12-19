# zcode-memory

给 ZCode 用的长期记忆插件。钩子自动保存原话、工具调用与证据，需要回想时再调工具。

优先使用 `ZCODE_MEM_HOME`，其次使用已有的 `~/.agent-memory/zcode/`，否则沿用 `~/.zcode/memory/`。五端分别维护自己的账本，授权跨库查询见 [回查说明](../agent-memory/RECALL.md)。

从仓库根运行 `node agent-memory/install.mjs --harness zcode` 安装。制作独立发布目录时，运行 `node agent-memory/tools/build-package.mjs zcode <输出目录>`，由打包器写入共用运行模块。

## 组成

在安装目录运行 `node bin/cli.mjs --help` 可查看案例、回填与维护命令。

| 部分 | 作用 |
|---|---|
| `hooks/hooks.json` | 挂 6 个事件：SessionStart、UserPromptSubmit、PreToolUse、PostToolUse、PostToolUseFailure、Stop |
| `bin/hook.mjs` | 按事件启动进程，解析、记录证据并生成有界提示 |
| `bin/mcp.mjs` | 常驻 stdio MCP，暴露 `recall` / `trace` / `remember` / `memory_stats` / `memory_read` |
| `lib/*.mjs` | 内核：只增不改的流、切段、BM25 检索、身份锚/唤醒/到达/事实块、证据 blob |
| `tools/maintenance.mjs` | 校验、接纳基线、快照、保留 14 份、无引用 blob 清理、体积报告 |
| `bin/cli.mjs` | 人工核对：stats / health / maint / verify / show / recall / trace / replay / sync |

Windows 版 ZCode 可能先启一个独立进程发送 `server/discover`，再另开正式连接。插件只在首条消息、客户端、协议版本、探测编号和标准错误流都匹配时，回复 `-32601` 后结束探测进程。正式连接照常处理 `initialize` 和工具调用。配置 `MEMORY_CASE_SOURCES` 后还会注册方法查询和回读工具，实际访问受来源授权限制。

## 写入什么

- 用户原话（`user/message`），带 `ws`（规范化后的完整工作区路径）和 `wsName`（展示用）。
- 助手最后一段（`assistant/message`），完整保存、不截断。
- 工具调用与结果（`tool/call` / `tool/result`），入参与完整结果存成 `blobs/<sha256>`。
- 写入类工具改动过的文件（`artifact`），保存改前/改后两个版本。
- 每场会话第一条用户话顺手写一条 `session/title`，让检索有标题可用。

## 边界

- 只在 `hooks.json` 里挂的工具名上记工具（Bash / Write / Edit / ApplyPatch / MultiEdit / NotebookEdit），
  Read/Grep 之类只读调用不落盘——它们不进上下文，记了也只是噪声。
- 流超过 5 MB 后，钩子里不再建索引做预激活（函数仍然能用，只是不主动浮线索），
  避免每次输入多等几百毫秒。
- `verify` 的 OK 只证明已接纳字节没被改过，不证明内容真实，也不证明基线之前没丢过。

## 回填缺口

Stop 钩子在部分轮拿不到最后的回答（用户紧接着发下一条、轮被中断、长工具链结束时都可能）。
ZCode 自己的数据库里有完整正文，可以只读回填：

```bash
node zcode-memory/bin/cli.mjs backfill --dry-run
node zcode-memory/bin/cli.mjs backfill
node zcode-memory/bin/cli.mjs backfill --session sess_xxx --since 7d
```

回填按「用户消息 → 下一条用户消息」的时间窗取该轮最后一条 assistant 正文。按会话和轮次核对
已捕获的回答，回填与 Stop 共用 `eventKey`。不同轮出现相同回答时，各自保留出处。回填来源标
`db.backfill`，找不到正文的轮只计数。

子代理的证据链单独补：

```bash
node zcode-memory/bin/cli.mjs backfill --subagents --dry-run
node zcode-memory/bin/cli.mjs backfill --subagents
```

只读 `session.task_type='subagent_child'`：任务提示标成 `who:meta` / `type:subagent/task`，
然后补 `tool/call`、`tool/result` 和 `artifact`。**不写子代理与主模型之间的对话**，避免把
模型提示当成用户原话。运行中的工具先记调用，后续回填再补已完成或已失败的结果。产物只能拿
当前快照，`versions.before` 明确标 `unknown`。`--dry-run` 只试算补写数量，流与 blob 目录保持原样。

## 维护

Stop 会后台调度 `tools/maintenance.mjs --due`，默认 12 小时一次；
`ZCODE_DISABLE_MAINTENANCE=1` 关闭，`ZCODE_MEM_MAINTENANCE_INTERVAL_HOURS` 调间隔。

```bash
node zcode-memory/bin/cli.mjs health
node zcode-memory/bin/cli.mjs maint report     # 体积与分类计数
node zcode-memory/bin/cli.mjs maint verify
node zcode-memory/bin/cli.mjs maint sync       # 接纳合法尾巴为基线
node zcode-memory/bin/cli.mjs maint prune      # 只试算；加 --apply 才删
node zcode-memory/bin/cli.mjs maint backup     # 快照 + 保留 14 份
```

维护只处理已接纳的完整行：半行、坏 JSON、引用扫描失败时拒绝 prune，不猜。

## 手动验证

```bash
node zcode-memory/test.mjs
node zcode-memory/bin/cli.mjs stats
node zcode-memory/bin/cli.mjs health
node agent-memory/recall.mjs sources
```

## 配置

`~/.agent-memory/zcode/config.json`，首次运行自动生成。常用字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `capture` | `true` | 工具调用是否落盘 |
| `workspaces` | `[]` | 空 = 全部工作区；写路径则只记这些 |
| `exclude` | 临时目录 / node_modules / .git | 按子串排除 |
| `perTurnPriming` | `true` | 每轮给 0–3 条「这事以前碰过」 |
| `anchor` / `arrival` / `facts` | `true` | 新会话首条有效提示注入哪几块 |
| `redact` | `false` | 写入前抹掉明显的密钥（默认关，原话优先） |
| `maxBlobBytes` | 2 MiB | 单文件快照上限 |
