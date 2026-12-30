# 给模型看的安装指南

这份文档是给**直接拿到仓库、被用户要求“帮我装上”的模型**看的。目标不是让用户回答一堆问题，而是先自己检测，再选 adapter。

## 0. 先检测，不要先问

在仓库根目录运行：

```bash
node agent-memory/install.mjs --dry-run --json
```

输出里有 `candidates` 和 `choice`。按这个顺序判断：

1. `choice.ok === true` → 直接用选中的 harness，执行下面的安装命令。
2. `choice.ambiguous === true` → 有多个 harness 都装过记忆。**这时才问用户**要用哪一个；不要替用户猜。
3. `candidates` 为空 → 核对 DSH / OpenCode / WorkBuddy / ZCode / Codex 的实际安装路径。
4. 只有一个候选但 `installed === false` → 说明软件在，但记忆没装过；可以装，但先确认用户要装的是这个。

## 1. 五个 adapter

### 可选的仓库直引模式

只在用户明确要求跟随本地仓库开发时加 `--from-repo`，日常使用保留独立包。下面是 WorkBuddy 的试算和安装示例。将 `workbuddy` 换成 `opencode`、`codex`、`dsh` 或 `zcode` 可选择其他端。

```powershell
node agent-memory/install.mjs --harness workbuddy --from-repo --dry-run
node agent-memory/install.mjs --harness workbuddy --from-repo
```

OpenCode 登记仓库插件目录。其他四端仍按各自宿主的正常流程注册，安装入口从固定的仓库绝对路径加载实现。只对受信任的仓库启用。任何能修改该目录的人或工具都能改变下次运行的代码，包括尚未提交的改动。移动或删除仓库会使直引入口失效。

- 新启动的钩子进程会读取新源码。已运行的 OpenCode、DSH 和 ZCode MCP 需要重启才会重新加载。改动钩子声明、技能说明、资源文件或入口位置后需重新安装。Codex 按提示审阅钩子。
- 此选项只选择代码来源，保留当前召回开关、工作区和授权。Codex 专用安装器可同时使用 `--test-evidence` 和 `--stdio-hooks`。后者直接运行 Node，带 Python 绝对路径时使用原有转接脚本。常驻进程重启后加载新代码。详见 [Codex 快速通道](../codex-memory/README.md#可选的本地快速通道)。
- 回退时从目标版本的仓库去掉 `--from-repo` 重装并重启。需要 OpenCode 独立包时先装好下方构建依赖。不要把直引产物作为独立发行包分发。

### 独立安装与升级

精简发行和升级时，在仓库根目录运行 `npm --prefix agent-memory install --include=dev --ignore-scripts --no-package-lock`，再运行目标宿主的安装命令。esbuild 仅供本地构建，五个包都不携带编译器。OpenCode 独立包装在 `~/.config/agent-memory/plugin/self-memory`。更新后重开宿主，再用隔离的合成会话核对加载和回读。

缺少构建依赖时，四端按原清单复制源码，OpenCode 首装直接登记当前仓库路径。已登记的 OpenCode 独立包需要构建依赖才能升级。可用 `node agent-memory/tools/build-package.mjs opencode <空目录>` 单独构建，用 `node agent-memory/probe-opencode-cases.mjs <CLI绝对路径> --compact --package` 验证隔离安装。源码模式省略最后的 `--package`。

Codex 常规安装不增加执行前钩子。如需从真实测试形成已验证案例，参阅 [Codex 单项测试取证](../codex-memory/README.md#可选的单项测试取证)。该选项会增加 Bash 调用耗时。支持 MCP 钩子的宿主可单独试用 [本地快速通道](../codex-memory/README.md#可选的本地快速通道)，会增加一个常驻 Python 进程。通用安装器保持默认命令钩子。

| harness | 识别标记 | 安装命令 | 生效方式 |
|---|---|---|---|
| `dsh` | `~/.dsh/profiles/desktop/package.json`、`~/.dsh/dsh-memory/config.json` | `node agent-memory/install.mjs --harness dsh --workspace "<工作区>"` | 重启 DSH |
| `opencode` | `~/.config/opencode/opencode.json`、`~/.opencode-mem/` | `node agent-memory/install.mjs --harness opencode` | 配置热加载；必要时 `/reload` |
| `workbuddy` | `~/.workbuddy/settings.json`、`~/.workbuddy/skills/self-memory/` | `node agent-memory/install.mjs --harness workbuddy` | 重开 WorkBuddy |
| `zcode` | `~/.zcode/cli/config.json`、`~/.agent-memory/zcode/` | `node agent-memory/install.mjs --harness zcode` | 生成 hx-local 市场并安装 `zcode-memory`，重启 ZCode |
| `codex` | `~/.codex/config.toml`（或 `CODEX_HOME`） | `node agent-memory/install.mjs --harness codex` | 安装本地 `codex-memory`，然后在 Codex 审阅钩子 |

Antigravity 目前通过独立的 MCP 与生命周期钩子入口接入，暂不纳入五端自动采集矩阵。可用下面的独立入口分别登记仓库版 MCP 和自动采集钩子。两者均保留其它配置，写入前备份，并支持 `--dry-run`：

```powershell
node agent-memory/tools/antigravity-mcp.mjs --dry-run
node agent-memory/tools/antigravity-mcp.mjs
node agent-memory/tools/antigravity-hooks.mjs --dry-run
node agent-memory/tools/antigravity-hooks.mjs
```

`antigravity-mcp.mjs` 只修改 `~/.gemini/config/mcp_config.json`，`antigravity-hooks.mjs` 只修改 `~/.gemini/config/hooks.json`（挂 `PreInvocation`、`PreToolUse`、`PostToolUse` 与 `Stop`，自动采集用户原话、文件写入前后快照、工具调用结果及 `transcript.jsonl`/`transcript_full.jsonl` 中的可见助手答复，不保存隐藏思考，写入共享目录 `~/.agent-memory/antigravity`）。当前运行中的 Antigravity 需要打开“插件 → 已安装”或新开/重启会话后生效。

`--dry-run` 只打印计划，不写文件。正式安装前先跑一次，确认 `adapter` 路径和动作对。

新增宿主时，在 `agent-memory/adapters/` 提供 `meta`、`plan()` 并在 `adapters/index.mjs` 登记。在 `detect.mjs` 加入该宿主可核实的安装标记。运行时复用共享来源、授权、索引和回读接口，独立包需带齐这些依赖。新账本可选用 [journal-v1](RECALL.md) 接入，分别验证事件采集、同项目提示、授权方法查询、原文回读和恢复。

每个 adapter 声明自己依赖的能力：

| adapter | capabilities |
|---|---|
| `dsh` | `session.event` / `systemPrompt.section` / `tools.register` |
| `opencode` | `session.hook` / `tool.transform` / `context.copy` |
| `workbuddy` | `hook.stdin` / `hook.process` / `pending.file` |
| `zcode` | `hook.stdin` / `hook.process` / `mcp.stdio` / `pending.file` |
| `codex` | `hook.stdin` / `hook.process` / `skill` |

## 2. 安装时选择，运行时校验

- **安装时**由安装器选 adapter，写进对应 harness 的配置。
- 每个 adapter 在 `meta.capabilities` 里声明自己依赖的能力（见下表）。
- **当前阶段**后端仍按各自实现启动；运行时能力校验要等共享 core 接入时再做，不要把它当成已经生效的保证。
- 不要靠 `ctx.app.name` 或包名猜；版本一升级就会猜错。

## 3. 安全规则（必须遵守）

1. **不要删除或覆盖任何 `stream.jsonl`、`marks.jsonl`、`blobs/`、`episodes.jsonl`。**
2. **不要运行** `compact --apply`、`dedup` 的改写模式；原始账本只追加。
3. 改 `settings.json` / `opencode.json` / profile `package.json` 前必须备份；安装器已经会备份，手动改也要备份。
4. 不要把用户原话、密钥、完整记忆库贴进对话或日志。
5. 安装失败时不要连续重试；先读错误，确认是路径、权限还是版本问题。
6. 只安装用户选择的宿主适配器。

## 4. 安装后验证

### DSH

```bash
node ~/.dsh/profiles/node_modules/dsh-memory/cli.mjs health "<工作区>"
node ~/.dsh/profiles/node_modules/dsh-memory/cli.mjs verify "<工作区>"
```

期望看到 `账本 OK` / `ledger=OK`。旧数据第一次会显示 `UNTRACKED`，检查后用 `sync` 建基线；`sync` 不改原始记录。

### OpenCode

```bash
node tools/mem.mjs health
node tools/mem.mjs verify
```

期望 `ledger=OK`。旧记录显示 `老记录无指纹` 是正常的，不代表损坏。

### WorkBuddy

```bash
node ~/.workbuddy/skills/self-memory/bin/mem.mjs health
node ~/.workbuddy/skills/self-memory/bin/mem.mjs verify
```

期望 `账本 OK` / `ledger=OK`。

### ZCode

```bash
node zcode-memory/bin/cli.mjs health
node zcode-memory/bin/cli.mjs maint verify
node zcode-memory/bin/cli.mjs maint report
```

期望 `ledger=OK`。`maint` 的其余子命令：`sync`（接纳合法尾巴）、`backup`（快照，保留 14 份）、
`prune`（默认只试算）、`due`（12 小时一次）。插件装好在 `plugins/cache/hx-local/zcode-memory/`，
maint 命令也可以直接对已安装副本跑。

如果 `coverage` 显示 ZCode 有硬缺口（`silent` > 0）：

```bash
node zcode-memory/bin/cli.mjs backfill --dry-run
node zcode-memory/bin/cli.mjs backfill
node zcode-memory/bin/cli.mjs maint verify
```

回填只读 `~/.zcode/cli/db/db.sqlite`；`--db` 可换路径，`--session` 可只补一场。

## 5. 装完怎么确认“真的在记”

不要只看日志说“已加载”。新开一个会话，说一句普通的话，然后查：

```bash
# OpenCode
node tools/mem.mjs trace "<刚说的那句话>"

# DSH
node ~/.dsh/profiles/node_modules/dsh-memory/cli.mjs trace "<工作区>" "<刚说的那句话>"

# WorkBuddy
node ~/.workbuddy/skills/self-memory/bin/mem.mjs trace "<刚说的那句话>"

# ZCode
node zcode-memory/bin/cli.mjs trace "<刚说的那句话>"
```

查到原话，才算真的落盘。查不到就检查：

- 工作区路径是否在配置里；
- 插件是否加载（`diag.log`）；
- 是否装完还没重启；
- WorkBuddy 的 `PostToolUse` 是否已挂上（重开后才生效）；
- ZCode 的 `plugins.enabledPlugins` 是否有 `zcode-memory@hx-local`，以及
  `plugins/marketplaces/hx-local/plugins/` 是否存在（只有清单会报
  “Unsupported or missing plugin source”）。

## 6. 常见失败

| 现象 | 先查什么 |
|---|---|
| `没有发现 ...` | 软件是否装过、路径是否在默认位置；用 `--json` 看 `markers` |
| `多个 harness 都装过记忆` | 不要猜，问用户；再用 `--harness` |
| OpenCode 配置是 JSONC | 安装器不会强改；手动把 `plugin/self-memory` 绝对路径加进 `plugins` |
| DSH 装完没反应 | 是否重启；`~/.dsh/dsh-memory/diag.log` 最后几行 |
| WorkBuddy 没有工具结果 | 是否重开；`settings.json` 的 `hooks.PostToolUse` 是否存在 |
| `ledger=UNTRACKED` | 旧数据还没建基线；检查后 `sync` |
| `ledger=BAD` | 不要 `sync`；保留现场，从备份恢复后排查 |

## 7. 一句话决策树

```text
运行 --dry-run --json
├─ choice.ok 且 harness=dsh        → 装 dsh，重启
├─ choice.ok 且 harness=opencode   → 装 opencode，热加载
├─ choice.ok 且 harness=workbuddy  → 装 workbuddy，重开
├─ choice.ok 且 harness=zcode      → 生成 hx-local 市场，装 zcode-memory，重启 ZCode
├─ ambiguous                       → 问用户选哪个
└─ 没有候选                         → 问用户实际用什么
```
