# agent-memory

给单人长期使用的 agent 保存跨会话记忆。五个适配器采集宿主事件，共享基座生成短条目，模型可以沿引用回读已保存的原文。检索和发布范围见 [召回说明](agent-memory/RECALL.md)。

| 目录 | 是什么 | 装在哪 |
|---|---|---|
| `agent-memory/` | 通用安装/识别层：检测 harness，选对应 adapter | 仓库根目录运行 |
| `codex-memory/` | Codex 插件，采集用户提示、末条助手回复和工具结果 | 本地 `local-agent-memory` 市场 |
| `dsh-memory/` | DSH 插件，挂 `session/event` 自动落盘，支持个人范围和命名身份线 | `~/.dsh/profiles/node_modules/` |
| `plugin/self-memory/` | OpenCode 插件：全局一个库，挂 `prompt` / `context` / 工具事件 | 全局 `opencode.json` 的 `plugins` |
| `workbuddy-memory/` | WorkBuddy skill：hook 每次起进程，前后配对靠 `pending.json` | `~/.workbuddy/skills/self-memory/` |
| `zcode-memory/` | ZCode 插件：6 个钩子瘦写入 + 常驻 MCP 检索；与其它 harness 共用共享库 | `~/.zcode/local-marketplace`（hx-local 市场） |
| `tools/` | OpenCode 的存储与检索（CLI 和插件共用） | — |

宿主事件触发写入。每端保留自己的账本和权限边界，跨项目方法复用需要显式授权发布来源。

---

## 通用安装器：先识别，再选 adapter

制作精简发行包时，先在仓库根目录运行 `npm --prefix agent-memory install --include=dev --ignore-scripts --no-package-lock`，再执行所需的安装命令。esbuild 只参与构建，宿主运行时无需安装它。离线源码安装的区别见[安装指南](agent-memory/INSTALL.md)。

```bash
node agent-memory/install.mjs --dry-run
node agent-memory/install.mjs --harness codex
node agent-memory/install.mjs --harness dsh --workspace "D:\deepseek harness"
node agent-memory/install.mjs --harness opencode
node agent-memory/install.mjs --harness workbuddy
node agent-memory/install.mjs --harness zcode
```

`--dry-run` 只打印识别结果和计划，不写文件。默认 `auto` 只自动选“已经装过记忆”的那一个；多个就要求显式 `--harness`，不猜。

如果用户直接把仓库丢给模型，让它读 [`agent-memory/INSTALL.md`](agent-memory/INSTALL.md)——那份是给模型看的安装指南，包含识别规则、adapter 选择、安全约束和验证命令。

OpenCode 与 Codex 共用 `tools/mem-journal-write.mjs`。DSH、ZCode 和 WorkBuddy 共用 `dsh-memory/lib/evidence-files.mjs`。五端在 `tools/mem-journal-files.mjs` 校验账本，在 `dsh-memory/lib/memory-case-source.mjs` 解析来源和原文引用，在 `memory-case-index.mjs` 维护可重建索引。

---

## 本地记忆星图

在仓库根目录安装依赖并启动本机服务。

```powershell
npm.cmd --prefix agent-memory/dashboard ci --ignore-scripts
node agent-memory/dashboard/server.mjs
```

打开 `http://127.0.0.1:7331/`。需要换端口时使用 `--port=端口号`。按 `Ctrl+C` 停止。

- **三维星团**默认显示全部可浏览的记录。使用 [Code Galaxies](https://github.com/anvaka/pm#your-own-graphs) 的 `ngraph` 三维布局引擎，同轮和显式引用相连的记录成团。每颗星的颜色代表记录来源。空闲时镜头缓慢绕行，悬停、拖拽和定位时暂停。刷新账本会按当前证据重新计算坐标。
- **搜索并定位**支持关键词、逐字匹配和来源引用。匹配后镜头移到首条记录，其他命中按排名和它们与焦点的三维距离逐渐降亮。可以从搜索结果跳到分散的星点。默认星图省略工具记录，搜索时可勾选「工具」查找并定位它们。
- **原话和证据**在选中记录后显示。证据线和侧栏指向同轮或显式引用的记录，点开即可回查原话。收藏只保存引用和校验指纹，默认位于 `~/.agent-memory/dashboard/favorites.json`，可用 `AGENT_MEMORY_HOME` 改变位置。

关闭「全量星点」可切换到 360 点视图。两个视图共用已发布坐标。[Windows 本地语义近邻的安装、验收和启用](agent-memory/dashboard/SEMANTIC.md)。

工作台只监听本机回环地址。三维渲染使用本地 Three.js，星点着色器移植自 [Gaia Sky](https://github.com/langurmonkey/gaiasky)，移植文件遵循随附的 [MPL-2.0](agent-memory/dashboard/gaia-sky-MPL-2.0.txt)。浏览器缺少 WebGL 2 时仍可使用检索和收藏。

## 共同的三条原则

1. **记录不经过模型。** 挂钩子，事件发生时直接追加。模型一忙就会漏，漏了那段就不存在。
2. **摘要只当索引。** 每轮只给「这事你以前碰过」的编号和日期；要细节就翻原话。
3. **真相永远回原文。** `trace` 按字查，核对消息角色；承诺还要看引用上下文。系统生成的任务摘要不能当作当事人的发言。

## 导出方法词表给 kgnav

五个 harness 共用记忆侧独立维护的 `methods.json` 记录方法名与别名。
普通同义词仍在 `aliases.json`，不会自动升级成方法，PMI 共现也不参与导出。

```bash
node agent-memory/methods.mjs set 手眼标定 handeye calibrateHandEye
node agent-memory/methods.mjs export --out <库外目录>/methods.json
```

导出兼容 kgnav 现有 `from_memory.py --methods`。这里只读方法表，不读私人原文、
不生成图或标签。完整命令、边界和无私人数据的端到端验证见 [方法词表说明](agent-memory/METHODS.md)。

---

## dsh-memory（DSH）

```powershell
cd dsh-memory
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Workspace "D:\你的工作区"
```

装完在安装器打印的 `config.json` 中选择登记 `workspaces`、设置 `lines` 或启用 `"scope": "personal"`，再重启 DSH。详见 [DSH 配置](dsh-memory/README.md)。

使用 `recall` 找线索、`trace` 按字查、`memory_read` 读证据、`remember` 主动记录、`memory_stats` 看库。

数据在 `~/.dsh/dsh-memory/<工作区>-<哈希>/`，`stream.jsonl` 是唯一真相。

---

## self-memory（OpenCode）

**必须装在全局**，不然只有当前工作区会记。加进 `~/.config/opencode/opencode.json`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/plugin/self-memory"]
}
```

插件按 location 实例化：每个工作区一份实例，`ctx.location.directory` 就是那个工作区。
数据全部写进同一个 `~/.opencode-mem/`，靠 `ws` 标签区分。

用户文本由 `prompt` 钩子在接纳时保存，用户入箱事件作补充；助手文本由文本结束事件保存，`context` 从规范会话补记可见文本，中断回复标作观察值，每次模型续调都注入有界背景副本。工具 before/after 保存调用、完成或错误证据，成功写入后关联文件前后版本。idle 和执行结束事件自动生成带来源链接的任务记录。

六个 `mem` 工具：`recall` / `read` / `trace` / `remember` / `map` / `alias`。检索先给摘录与编号，`read` 可分段读取完整原文、工具结果或文件版本。方案原因保留在助手原文中，自动任务记录不猜原因。

数据在 `~/.opencode-mem/`，**全局一个库**，每条带 `ws` 标签——换文件夹不该等于换一个人。

CLI 兜底：

```bash
node tools/mem.mjs brief
node tools/mem.mjs recall "分块多大"
node tools/mem.mjs trace "扫码走局域网"
node tools/mem.mjs add "结论" --kind decision
node tools/mem.mjs show 123 --offset 0 --limit 12000
node tools/mem.mjs verify
node tools/mem.mjs health
node tools/mem.mjs replay
node tools/eval-recall.mjs --grid
node agent-memory/recall.mjs sources
node agent-memory/recall.mjs recall "kgnav 孤岛"
node agent-memory/recall.mjs trace "扫码走局域网"
node agent-memory/migrate.mjs
node --test tools/tests/memory.test.mjs
node --test agent-memory/recall.test.mjs
node --test agent-memory/migrate.test.mjs
node --test agent-memory/coverage.test.mjs
```

跨 harness 查询是只读的：每个库各自仍是唯一真相，不合并、不改写、不自动注入。默认只查对话和派生记录，工具行加 `--with-tools`。结果里的 `opencode:2251`、`dsh:812`、`workbuddy:1002`、`zcode:41` 可以直接用 `show` 回读原文。

捕获是否完整，用共享体检看：

```bash
node agent-memory/coverage.mjs --worst
```

`silent` 才是硬缺口（整场后面都没有回答）；`followup` 是用户连发、回答合并到下一轮，不算丢。

迁移到共享仓库后，各库放在同一个根目录下：

```text
~/.agent-memory/
  manifest.json
  opencode/stream.jsonl
  dsh/<工作区>/stream.jsonl
  workbuddy/stream.jsonl
  zcode/stream.jsonl
```

`node agent-memory/migrate.mjs` 默认只做 dry-run；关闭三个 harness 后用 `--apply` 复制。旧目录保留不动；切换后如果还没有新记录，删除共享目录即可回退。一旦共享库开始写入，回退需要先把共享流复制回旧路径。三个写入端在 `~/.agent-memory/<harness>` 存在后自动切换，迁移前继续用旧路径。

最省事的方式是双击 `agent-memory\activate.cmd`：它会先结束 OpenCode 和 `opencode-cli`，再执行 `--apply` 或 `--sync`，最后打印 `sources` 和 `health`。

`stream.jsonl` 保存消息和可检索任务索引，`tools.jsonl` 保存操作事件，`episodes.jsonl` 保存任务关联，`blobs/` 保存按 SHA-256 寻址的完整工具证据和文件版本。原始工具证据不进入常规检索。`integrity.json` 是当前字节基线，能发现已纳入基线的记录被修改、删除、重排或截去尾部。

旧数据不改写；首次纳入基线不代表过去从未丢失。`verify` 和 `health` 对异常返回非零退出码。合法但未提交的尾部经检查后用 `sync` 接纳；坏 JSON 或旧字节损坏会拒绝接纳。`replay` 按来源 ID 补齐派生记录，重复执行不会重复生成。`compact --apply` 已禁用。

文件快照上限为 8 MiB，超限或不可读会明确标注。仅识别有明确路径的写入工具及 patch 增删改/移动；shell 改文件只有调用结果证据。旧版已截断的内容无法凭空恢复。背景护栏不能保证模型永远保持同一种文风。实现依据、边界和恢复步骤见 [可靠性说明](docs/memory-reliability.md)。

---

## zcode-memory（ZCode）

ZCode 使用 skills、hooks 和 MCP 扩展。它与 `dsh-memory` 共用分词、切段、检索和证据文件操作，各自处理宿主事件。数据写入 `~/.agent-memory/zcode/`。

```bash
node agent-memory/install.mjs --harness zcode
```

安装器生成 `hx-local` 市场并启用 `zcode-memory`。完全退出并重启 ZCode 后加载插件。需要同时安装 Superpowers 时，运行 `node agent-memory/tools/zcode-market.mjs --with-superpowers`。

钩子挂 6 个事件：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`Stop`。钩子进程只做追加（与库大小无关），检索放在常驻 MCP 里（每次调用前按字节偏移尾同步）。工具是 `recall` / `trace` / `remember` / `memory_stats` / `memory_read`。

数据在 `~/.agent-memory/zcode/`：`stream.jsonl` 原文，`blobs/` 证据，`pending.json` 跨进程工具配对，`sessions/` 每场会话的锚与已展示段。

```bash
node zcode-memory/test.mjs
node zcode-memory/bin/cli.mjs stats
node zcode-memory/bin/cli.mjs verify
```

---

## workbuddy-memory（WorkBuddy）

```powershell
cd workbuddy-memory
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本复制运行脚本与技能，并在 `~/.workbuddy/settings.json` 里挂六个 hook（`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`Stop`、`SubagentStop`）。更新前备份 settings。重新打开 WorkBuddy 后加载插件。

数据在 `~/.workbuddy/mem/`：`stream.jsonl` 是原文，`blobs/` 是完整工具证据和文件版本，`integrity.json` 是字节基线，`pending.json` 负责跨进程的工具前后配对。默认不截断文本；只有配置显式打开 `truncate` 才按 `capChars` 截。检索优先走 `index.db`（SQLite FTS5 派生索引），索引缺失/损坏时自动回退到全量读取；`index.db` 可以删除重建，原文不动。

```bash
M="$HOME/.workbuddy/skills/self-memory/bin/mem.mjs"
node "$M" stats
node "$M" recall "上次那个插件"
node "$M" trace "扫码走局域网"
node "$M" show 12
node "$M" verify
node "$M" health
node "$M" replay
node --test workbuddy-memory/test.mjs
```

## Token 开销与维护

插件不会额外调用模型，只增加请求输入。OpenCode 的实测开销：

```text
优化前：预激活平均 976 字符/次，约 680–980 tokens
优化后：每回合首次约 400–600 字符；同一回合的工具续调只给 40–80 字符指针
```

`mem.recall` 也改成索引优先：每次返回约 420 字符摘录，完整原文用 `mem_read #编号`。这样查找旧事时通常比“扫项目文件”省，日常对话的固定开销也比原来低。

排序默认「相关优先，新鲜只加分」：新记录最多加 1.5 倍，不会把旧话题按天数压死。改动前后用 `node tools/eval-recall.mjs` 在同一批真实「提问 → 当时回答」上对比，数字和取舍写在 `docs/memory-reliability.md`。

开关：

- `MEMORY_COMPACT_REPEAT=0`：关闭工具续调的紧凑指针，恢复每次全量注入；
- `MEM_MAINTENANCE_INTERVAL_HOURS=0`：每次打开 harness 都尝试维护；默认 12 小时。

维护只由插件/软件触发，不注册 Windows 计划任务：

```bash
node tools/mem-maintenance.mjs --root ~/.opencode-mem --due
node tools/mem-maintenance.mjs --root ~/.opencode-mem --backup
node tools/mem-maintenance.mjs --root ~/.opencode-mem --verify
node tools/mem-maintenance.mjs --root ~/.opencode-mem --prune
```

`--due` 会校验、生成快照（JSONL 复制，blob 硬链接）并按 `--keep` 清理旧快照，默认保留 14 份。`--prune` 默认只试算，清理范围限于未被引用且超过 30 天的 blob。原始账本长期保留。OpenCode 在执行结束或空闲时触发后台维护，DSH 在轮次或标题结算时触发，WorkBuddy 和 ZCode 在 `Stop` 时触发。多个实例通过锁和 `maintenance.json` 的 `lastRun` 协调。

---

## 五端如何采集和复用证据

原文只追加，摘要用于导航。自动记录区分实际观察和已验证修复。下表描述仓库代码所支持的事件。正式安装以各宿主实际启用的钩子为准。

| 适配器 | 事件与证据 | `auto` 下的案例提示 |
|---|---|---|
| OpenCode | 宿主工具事件、文件前后快照与结构化终态 | 首条任务、读取或 grep 线索，支持压缩后补发 |
| Codex | 用户提示、末条助手回复与 `PostToolUse`。过大载荷标 `sample` | 提交时核验已有案例。可选[单项测试取证](codex-memory/README.md#可选的单项测试取证) |
| DSH | 同进程按账本、会话和调用编号配对 | 用户消息入账前查选定身份线，发送上下文时复核授权 |
| WorkBuddy | 跨进程通过 `pending.json` 配对 | 首次接受带轮次的任务时查当前项目 |
| ZCode | 钩子写入，常驻 MCP 按当前授权回读 | 用户提交任务时查当前项目 |

`verify` 校验基线接纳后的字节完整性。判断某次修复是否适用，还要检查原始输出和当前代码。

---

## 工作区与身份线

OpenCode 使用全局库，按工作区标签过滤。DSH 默认按登记工作区或命名身份线读写。开启个人模式后，新建的普通工作区和会话自动接入，`recall` 和 `trace` 可跨个人工作区查找。命名身份线仍独立，案例首查限当前账本，跨项目方法按来源授权。

---

## 出处

`dsh-memory` 是 [dsh-hippocampus](https://github.com/coner13/dsh-hippocampus)（MIT, © coner13）的 fork。

切段、幂律衰减、身份锚、归属规则这些算法来自上游；本仓库的改动：

1. 数据目录改为 `~/.dsh/dsh-memory`，避免和上游冲突
2. 新增 `memory_stats` 工具
3. 每段加 `domain` 分类（chat / study / research / build）
4. 修了 Windows 上的 BOM 问题（配置文件和 PowerShell 脚本）
5. 测试输出改成 ASCII 的 `PASS/FAIL`，方便在 GBK 控制台看

`self-memory` 是照着同一套原则重写的，不共享代码。

---

## 仓库里没有什么

- 没有对话原文、没有记忆库、没有本机路径
- 没有早期语料分析的脚本和数据（含真实对话摘录，见 `.gitignore`）
- 没有 embedding、知识图谱、LLM 抽取

最后一条是刻意的：**先积累真实数据，再决定加什么。**
