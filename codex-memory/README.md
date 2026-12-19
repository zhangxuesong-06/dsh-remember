# Codex 记忆插件

插件使用 `UserPromptSubmit` 和 `Stop` 保存用户提示和 Codex 提供的最后一条助手回复。原话、换行、会话和轮次写入独立的追加式账本。同一轮的相同事件重试只写一次。默认库为 `~/.agent-memory/codex/stream.jsonl`，可用 `AGENT_MEMORY_HOME` 切换共享根，或用 `CODEX_MEMORY_HOME` 指定 Codex 库。

```powershell
node codex-memory/install.mjs
```

安装器打包本地 marketplace，再用 `codex plugin` 注册并安装。安装后打开新会话，在 Codex 的 Hooks 页面审阅 `UserPromptSubmit`、`Stop` 和 `PostToolUse`。插件从受信后的新事件开始记录。

`PostToolUse` 把调用参数和结果写入 `tools.jsonl`。两者合计序列化超过 128 KiB 时，账本保留调用标识和 `sample` 标记。默认将工具结果作为观察保存，`auto` 可核验已有案例。

### 可选的本地快速通道

Windows 默认命令钩子每次经 PowerShell 启动 Node。支持 `mcp_tool` 钩子的 Codex 可以试用下面的选项。它需要本机已有可用的 Python 3，不会下载解释器。

```powershell
$python = (Get-Command python.exe).Source
node codex-memory/install.mjs --package-only "--stdio-hooks=$python"
```

去掉 `--package-only` 才会安装。安装器先用指定解释器做一次握手，失败时保留旧包。包内固定了本机 Python 和 Node 的绝对路径，迁移机器或更换解释器后要重建。可同时使用 `--test-evidence`。安装后在新会话审阅 MCP 和钩子，若宿主不支持或握手失败，请去掉 `--stdio-hooks` 重新安装并复核钩子。不会在同一事件上同时运行两套钩子。

该选项在会话中保留一个本地 Python 转接进程。它不监听端口，不向模型列出写入工具，仅转交与宿主线程匹配的事件。记录、授权、检索和原文核对仍由原 Node 钩子执行。部分宿主在退出时会立即结束子进程。为此，开启案例索引时，快速通道在 `Stop` 返回前先提交一批增量，最多处理 1 MiB 新记录，另有已读前缀的完整性复核。大库首次回填可用 `case-index-sync`，索引未追上时不会把旧结果当成最新证据。

### 可选的单项测试取证

`node codex-memory/install.mjs --test-evidence` 会额外注册匹配 `Bash` 的 `PreToolUse`，每次命令多启动一次钩子。仅制作候选包时加 `--package-only`。实际安装后请重新审阅变更的钩子。恢复默认安装时去掉 `--test-evidence` 并重装。

在 `MEMORY_CASE_RECALL=manual` 或 `auto` 下，使用 `exec_command` 明确指定当前工作目录，运行 `node --test --test-reporter=tap test/example.test.mjs`。允许在 `--test` 后加 `--test-isolation=none`。同轮同版本的单项测试先断言失败再通过，才可能生成已验证案例。

执行前后核对测试文件摘要。符合条件的原输出按内容保存一份，由工具记录和验证记录共用。`Stop` 仅在存在相应测试记录时，读取当前 `CODEX_HOME/sessions` 下本次会话的末尾，工具账本和会话记录各限 200 行、1 MiB。核对轮次、调用编号、命令、目录、退出码和输出字节。临时会话、记录不全或证据矛盾时仅保留观察。

按需使用 `codex-memory` 技能，或从仓库直接调用共享检索和体检。

```powershell
node agent-memory/recall.mjs recall "线索" --source codex
node agent-memory/recall.mjs show codex:1
node agent-memory/coverage.mjs --source codex
```

`node codex-memory/install.mjs --package-only` 生成本地包。`node --test codex-memory/test.mjs` 使用临时账本验证打包后的脚本。
