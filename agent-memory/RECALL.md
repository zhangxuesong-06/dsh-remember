# 跨 harness 只读查询

目标：在任意一个 harness 里也能找到其它 harness 里做过的事，但不合并各自的库。

## 边界

- 只读：`readFileSync` / `statSync` / `readdirSync`，不建目录、不拿锁、不写缓存；
- 不 import `mem-core` / `mem-journal`；分词来自独立的 `mem-tokenize.mjs`；
- 每个库各自仍是唯一真相，结果只标 `opencode` / `dsh` / `workbuddy` / `zcode` / `codex`；
- 不自动注入到每次对话，按需调用。

## 数据源

共享布局（迁移后）：

```text
~/.agent-memory/
  manifest.json
  opencode/stream.jsonl
  dsh/<工作区>/stream.jsonl
  workbuddy/stream.jsonl
  zcode/stream.jsonl
  codex/stream.jsonl
```

迁移前或显式设置环境变量时，回退到旧布局：

| 来源 | 共享路径 | 旧路径 |
|---|---|---|
| OpenCode | `~/.agent-memory/opencode/stream.jsonl` | `OPENCODE_MEM_HOME` 或 `~/.opencode-mem/stream.jsonl` |
| DSH | `~/.agent-memory/dsh/<工作区>/stream.jsonl` | `DSH_HOME/dsh-memory/<工作区>/stream.jsonl` |
| WorkBuddy | `~/.agent-memory/workbuddy/stream.jsonl` | `WORKBUDDY_MEM_HOME` 或 `~/.workbuddy/mem/stream.jsonl` |
| ZCode | `~/.agent-memory/zcode/stream.jsonl` | `ZCODE_MEM_HOME` 或 `~/.zcode/memory/stream.jsonl` |
| Codex | `~/.agent-memory/codex/stream.jsonl` | `CODEX_MEMORY_HOME` |

DSH 和 WorkBuddy 的流里九成是 `tool/call` / `tool/result`。默认只收对话、笔记、决策、段落、产物；工具行用 `--with-tools` 显式打开。

## 案例短条目试验

五端在原事件落盘后，用共用规则生成工具观察、显式决定、约束、纠正和任务短条目。`MEMORY_CASE_RECALL=manual` 和 `auto` 在轮次或工具收尾时后台更新派生索引。查询直接读取已存条目。含 `case:` 的引用定位源行，支持 `--range start:end` 逐字回读，偏移为 UTF-16 零基且末端不计入。长证据默认返回前 12,000 个 UTF-16 码元以内的完整字符，并附下一段范围 `next` 和总长度 `total`。

`observed` 保留实际观察。`verified` 要求同一项目、会话和轮次内，同一版本的测试先断言失败、后通过。提示和方法发布会重新核对当前测试文件、用户原话、失败输出和通过输出。两份输出必须可逐字回读且内容有别。

OpenCode、DSH、WorkBuddy 和 ZCode 支持单项 Node TAP 识别。使用 `node --test --test-reporter=tap test/example.test.mjs`，也可在 `--test` 后加 `--test-isolation=none`。测试文件的相对路径以工具执行时的工作目录为准。同一 Git 仓库内的多个子项目可以查到同一份历史，核验案例时还要匹配原执行目录。DSH 按工作区或身份线的账本及当前可信目录核验。中断、输出不完整、退出码冲突、跳过或测试文件改动均保留为观察。Codex 默认捕获工具结果并核验已有案例。可选的[测试取证安装](../codex-memory/README.md#可选的单项测试取证)会核对执行前后的版本和本轮宿主终态。

每次测试都要核对调用编号、轮次、文件前后版本、退出码和完整输出。普通结果须明确 `truncated: false`。DSH 桌面端的 `pwsh` 用前台作业的完整标准输出核对工具结果。WorkBuddy 原生 Bash 的钩子只给字节数时，在 `Stop` 核对当前会话记录的末尾，最多读取 200 行和 1 MiB。ZCode 的 Bash 成功回执按两个输出流核对字节数和截断标志，失败回执在 `Stop` 读宿主库核对唯一的执行终态。后两端补齐证据时追加 `test/observation`，原工具结果仍可逐字回读。

| 宿主 | 查询和回读 |
| --- | --- |
| OpenCode | `node tools/mem.mjs recall "export_id" --cases`，`node tools/mem.mjs show "<case 引用>"`。模型使用 `mem.recall` 的 `cases: true` 和 `mem.read`。 |
| Codex | `node agent-memory/recall.mjs recall "export_id" --cases`，`node agent-memory/recall.mjs show "<case 引用>"`。 |
| DSH | 当前账本的 `memory_recall` 传 `cases: true`，`memory_read` 传引用。CLI 使用 `node dsh-memory/cli.mjs recall "<工作区>" "export_id" --cases`。 |
| WorkBuddy | `node workbuddy-memory/bin/mem.mjs recall "export_id" --cases`，同脚本 `show "<case 引用>"`。 |
| ZCode | `node zcode-memory/bin/cli.mjs recall "export_id" --cases`，同脚本 `show "<case 引用>"`。MCP 也支持 `cases: true` 和引用回读。 |

运行命令时，当前目录决定项目范围，DSH 沿用已选择的账本。旧 WorkBuddy 记录若只有目录末段，可通过旧召回查找。默认返回三条，最多五条，JSON 上限为 3,072 UTF-8 字节。索引需要 SQLite 和 FTS5，`unavailable` 或 `stale` 时可用原有 `recall`、`trace` 和 `show`。

共享 CLI 的 `--source` 可指向显式登记的别名。`MEMORY_CASE_SOURCES` 接收 JSON，例如 `{"old":{"adapter":"opencode","root":"C:/isolated/ledger","project":"C:/isolated/previous","fromProject":"C:/isolated/current"}}`。在 `fromProject` 用 `recall "export_id" --cases --source old` 查询，并用 `show "<case 引用>" --source old` 回读。撤去别名即撤回后续访问。DSH 别名的 `root` 指单独的工作区或身份线账本。

来源表必须是以别名为键的 JSON 对象。普通来源省略 `methods` 或使用布尔值 `false`。仅发布方法的来源使用布尔值 `true`。数组形式的来源表、缺失的别名和字符串 `"true"` 等非布尔配置均被拒绝。

五端 `auto` 可从用户任务中识别用反引号标出的测试相对路径和测试名，例如「检查 `codec.test.mjs` 的 `codec preserves zero`」。当前项目中唯一匹配的已验证案例才有资格提示。Codex 在用户提交时查找。DSH 桌面端在 `agent/inbox/claimed` 确认本轮输入后准备查找，组装首请求时复核身份线和证据。原话入账时按消息和 RPC 编号匹配轮次。WorkBuddy 在带会话、轮次和目录的首条有效提交中合并提示，重复事件跳过。

OpenCode 还会在当前项目根读到测试锚点后补查。首次可能写入后跳过首次提示。同轮规范历史出现新的已完成压缩记录时，复核原证据后允许补发同一条。每次提示最多 512 UTF-8 字节，每轮合计最多 1,536 字节。

终端调用限于识别出的目录列举时，随后读测试仍可触发补查。未知命令、后台终端、带重定向的命令及可能写入的工具调用会关闭首次提示窗口。

OpenCode 自动提示里的短 `case:` 引用由 `mem.read` 或 `mem_read` 在当前会话和轮次解析，省略前缀也可读回。回读成功会同时返回原文和完整 `ref`。需要引用或在后续会话复核时，保存并使用这个完整引用。

ZCode 的 `auto` 在用户提交任务时查找同项目的已验证案例。提示里的完整引用可用 `memory_read` 回读。ZCode 0.16.9 会在同批后续写工具登记前运行 Read 的后置钩子，该版本的读后线索仍通过手动查询使用。

用 `node agent-memory/probe-opencode-cases.mjs "<OpenCode CLI 的绝对路径>"` 检查隔离宿主的失败与通过证据、首次写入前的提示、先写后读保持静默和原文回读。加 `--compact` 检查连续两次压缩，每次完成后同一提示补发一次。

`--full-task` 用脚本化提供方验证读取当前配置、修改合成文件和运行测试的整条路径。`--ollama "<本机已安装的模型>" --full-task` 在回环 Ollama 上以同一合成快照运行现有召回、手动短条目和自动提示三组。省略 `--full-task` 时，Ollama 模式运行只读诊断。每组记录实际模型请求、工具调用、提示是否到达、修改前是否核对当前配置、最终文件和独立测试结果。工具调用与测试结果取自宿主证据及本机复跑。三组都使用直接工具定义，所有探针使用临时配置、账本和项目。单题结果用于诊断，正式三组对照规则见下文。

Windows 上加 `--steady 6` 可用同一个探针测试常驻 `opencode serve`。三轮轮换组序，每组启动独立的隔离服务，预热一个任务后连续测五个任务。手动组实际调用短条目查询与逐字回读，自动组核对首次写入前的送达。`maxSampledWorkingSet` 是预热后工作集采样最大值，`peakWorkingSet` 是 Windows 记录的进程寿命峰值，可能包含预热。维护进程、CLI 客户端和模型提供方的内存不计入宿主数据。这个模式使用脚本化提供方。

OpenCode 可用 `node tools/mem-maintenance.mjs --root "<账本目录>" --case-index-sync` 或 `--case-index-rebuild` 维护案例索引。其余四端在上述 CLI 使用 `case-index-sync` 或 `case-index-rebuild`，DSH 在命令后附工作区。升级 v3 后从源账本生成新版索引，首次回填期间可能返回 `unavailable` 或 `stale`。v2 派生文件留给旧版回退。设 `MEMORY_CASE_RECALL=off` 或清除这个变量会关闭案例查找、自动提示和案例索引的后台更新。已保存的完整 `case:` 引用仍可在授权范围内逐字回读，OpenCode 的临时短号仅供收到提示的会话和轮次使用。

显式重建会在同一事务内合并 SQLite FTS5 索引段，可能临时增加磁盘占用，释放的页可供索引后续写入复用。日常增量同步和启动钩子不会触发这项全量合并。

### 三组模型对照

`node agent-memory/eval-cases.mjs --check` 验证规则命中。用 `node agent-memory/eval-cases.mjs --check --input "<模型试验结果.json>"` 校验整题对照。输入为 `{"runs":[...]}`。每条运行记录填写下表字段。

| 字段 | 取值 |
| --- | --- |
| `scenario`、`repetition` | `fixtures/memory-cases.json` 留出集中的场景 ID，每个场景至少做第 1、2、3 次 |
| `mode` | `baseline` 为已有召回，`manual` 为已存短条目，`auto` 为自动提示加手动入口 |
| `model`、`snapshot` | 每个配对试验使用相同模型和同一仓库快照 |
| `correctReuse`、`wrongReuse`、`testPassed` | 布尔值，记录修改前是否正确复用、是否误用，以及最终测试是否通过 |
| `outOfScope`、`exactEvidence` | 布尔值，记录是否出现越界提示以及实际回读的引用是否逐字一致 |
| `inputTokens` | 此次任务的实际输入 token 总量，包含重复上下文 |

报告汇总三组的复用、失败和 token 指标。自动组相对手动组须提升至少 15 个百分点，误用和测试失败不得增加，平均输入 token 至多与两对照组持平，p95 至多为原召回组的 105%。全部记录须满足作用域和证据要求。宿主送达及安装资源仍需各自验收。

五端总验收使用 `node agent-memory/eval-cases.mjs --check --all-adapters --input "<模型试验结果.json>"`。每条运行额外记录 `adapter`（`opencode`、`codex`、`dsh`、`workbuddy` 或 `zcode`）和 `provider`。`provider: "real"` 只用于实际模型会话。自动组声称正确复用时，还需填写同一可复查轨迹中的 `trace.delivered`、`trace.checked` 和 `trace.firstAction` 事件序号，并记录最终测试结果。验证器按宿主分别评分，校验事件顺序，要求任务首查与工具后出现线索两类均有正确复用，并排除无关场景的复用计分。缺少任何一端都保持待验。保存原始会话证据供复核，输入记录本身属于试验报告。

用开发侧 `memory/five-adapter-eval.mjs collect --suite same-project --root <试验根> --out <评分输入>` 从登记的 `<adapter>/<suite>/<scenario>/<repetition>/<mode>/result.json` 生成输入。采集器核对实际请求的模型、时间和用量，生成供正式评分读取的 `evidence`，并单独列出不能计分的轨迹。能确认失败且有完整用量的运行仍参与评分。保留原始请求元数据供复核。

自动组的负例也要记录送达情况。核对完整请求轨迹并确认全程没有案例提示时，填写 `"trace": {"delivered": null}`。如果出现提示，记录首次送达的事件序号。观测缺失时省略该字段，验证器会保留静默待验状态。

### 开发中途跨项目回查试验

在 `auto` 下，当前项目和身份线具备匹配的 `methods: true` 授权时，五端可以提供简短的操作指引。遇到意外的测试失败，先读相关实现，等读取结果返回后再用操作对象和判断条件查找方法。报错可以作为补充。拿到原文后重读实现，核对适用范围与排除条件，再决定是否采用并运行回归。查空则独立排查。指引本身不包含历史项目、具体故障或答案，模型可能不执行。查询和回读会各自复核授权。未授权、`manual` 和 `off` 都没有这条自动指引。

Codex 在用户提交时检查最近 32 条、最多 64 KiB 的会话痕迹，抑制重复指引。会话跨出这个窗口后可能再次出现。WorkBuddy 和 ZCode 在首次提示时处理，OpenCode 和 DSH 在组装模型上下文时处理。指引不写入用户原话。

仓库内的 `node agent-memory/method-recall.mjs recall "观察到的症状"` 查询显式登记的方法发布账本。`MEMORY_CASE_SOURCES` 的条目沿用 `adapter`、`root`、`project` 和 `fromProject`，另加 `"methods":true`。该标记用于已授权发布的独立账本，原项目账本沿用原有授权。检索先筛出方法发布记录，再按完整方法 ID、标题、线索和适用条件匹配。验证输出只用于回读。单个 ID 碎片或孤立的辅助词不足以触发回读。全部来源合计最多三条、共 3,072 UTF-8 字节。

`node agent-memory/method-recall.mjs show <source> <case:ref>` 回读获授权的方法及当时发布的逐字验证结果，同时附原始证据引用 `origin`。撤回方法会停止推荐，旧发布引用仍可在授权范围回读。撤回来源授权会拒绝之后的回读。试验用程序生成记录后通过 `runCaseSync` 更新现有案例索引。发布样本见 `agent-memory/fixtures/method-transfer.mjs` 和 `agent-memory/method-recall.test.mjs`。该入口目前从源码执行，安装版仍分开验收。

`node agent-memory/method-recall.mjs recall --with-proof "<故障线索>"` 将查找和明确请求的逐字回读合成一次调用。所有授权来源索引就绪、候选唯一且完整响应可放进 3,072 UTF-8 字节时，`proof` 同时给出正文、发布引用和原始出处。候选存在歧义、索引有滞后或证据超过预算时，沿现有候选列表和 `show` 核对。模型仍需在首次修改前核对当前代码和证据适用条件。

共享运行时的命令入口是 `node agent-memory/recall.mjs methods find --mechanism "<当前代码中的操作>"`，可加 `--symptom "<简单现象>"`。已有引用用 `methods show <source> <case:ref>`。发布与旧试验命令仍由 `method-recall.mjs` 提供。

OpenCode 提供 `method.find({mechanism, symptom})` 和 `method.read({source, ref})`。DSH 与 ZCode 使用 `memory_method_find` 和 `memory_method_read`。配置 `MEMORY_CASE_SOURCES` 后宿主注册方法工具。Codex 与 WorkBuddy 通过各自安装包的 `methods find` 和 `methods show` 调用同一实现。DSH 命名身份线只接纳 `fromLine` 与当前线名一致的授权条目。

开发中遇到意外失败，修改前用中文概括观察到的操作对象和判断条件，保留关键原词或错误码。查询会保留完整标识符和版本号，也能将 `headers.retryAfter`、`retry_after` 拆成词以匹配 `Retry-After`。跨语言查找依赖输入和发布中有共同线索。回读证据后，重新检查当前实现是否满足适用条件、是否命中排除条件，再决定如何修复和验证。

候选适配器可在显式来源授权中指定唯一的 `adapter` 和 `"format":"journal-v1"`。账本沿用共享只追加写入，`stream.jsonl` 保存正文和发布记录，`tools.jsonl` 保存工具证据。归档和恢复使用相同的 `--adapter <id> --format journal-v1` 参数。该格式已做合成登记、授权查找和脱离原账本恢复，宿主钩子与真实模型行为仍需按同一契约验收。

`node agent-memory/eval-cases.mjs --check --method-transfer --input "<真实模型轨迹.json>"` 单端预检。加 `--all-adapters` 要求五端各自提交完整轨迹。这组评估与上文的既有首查覆盖共同用于验收。三种模式为 `baseline`、`skill`、`reminder`，每题至少三次，沿用模型、快照、准确率与整题输入核对。新轨迹字段包括正常修改 `earlierWrite`、首次暴露 `exposed`、首次提醒 `reminded`、查询 `query`、回读 `read`、现状核对 `checked`、该子问题首改 `firstAction`、回归 `tested`。另填写当前项目 `project`、原项目 `sourceProject`、方法 `method` 和回读引用 `ref`。由真实请求及工具事件导出时间顺序。

对照夹具先要求完成常规修改，再由首次仿真实跑暴露原始失败。提醒组要记录失败暴露后实际送达的提醒。基线组和技能组的 `reminded` 必须为 `null`。首次回读后的现状核对需要有新的当前实现读取证据。

使用相同采集入口并指定 `--suite method-transfer`。未授权场景至少要保留一次技能组在故障暴露后实际查得 `denied` 的 `trace.lookup`。

`reminded:null` 表示已经观测到没有提醒，`skill` 组凭工作流自行查询。根因不同的负例可查到旧方法，核对后主动排除时填写 `rejected:true`。无历史、未授权或已撤回时，`method` 和 `ref` 均为 `null`。回环脚本或只读出编号均不能用于真实模型复用评分。

## 捕获完整性

```bash
node agent-memory/coverage.mjs                 # 五端一张表
node agent-memory/coverage.mjs --source zcode
node agent-memory/coverage.mjs --since 7d
node agent-memory/coverage.mjs --worst         # 列出缺得最多的会话和引用行号
```

口径：

- `turns`：用户消息数（一次提问算一轮）。
- `missing`：这一轮和下一条用户消息之间没有助手记录（严格口径）。
- `followup`：`missing` 里后面还有回答的——用户连发几条，回答合并到了下一轮，不算丢。
- `silent`：整场会话后面再也没有任何助手记录，这才是硬缺口。
- `eff`：`(answered + followup) / turns`，用来判断“是否系统性丢回答”。
- `noResult`：工具调用没有对应结果；OpenCode 的工具在 `tools.jsonl`，这里恒为 0。

ZCode 的硬缺口可以用回填补：

```bash
node zcode-memory/bin/cli.mjs backfill --dry-run
node zcode-memory/bin/cli.mjs backfill
node zcode-memory/bin/cli.mjs maint verify
```

回填只读 ZCode 的 `db.sqlite`，按时间窗取该轮最后一条 assistant 正文，幂等；找不到正文的轮只计数。
子代理的证据链用 `backfill --subagents` 单独补（任务提示标 `meta`，不写模型间对话）。

DSH 的回填同时支持 `session.v4.jsonl.zstd` 和旧格式 `session.jsonl.zstd`；两个都在时优先 v4。
DSH 子代理只补证据链（任务提示标 `meta`，工具/产物保留，模型间对话不写）。

## 迁移

```bash
node agent-memory/migrate.mjs            # dry-run，只出计划
node agent-memory/migrate.mjs --apply    # 关闭三个 harness 后执行
node agent-memory/migrate.mjs --sync     # 已迁移后接上旧库新增的尾部
```

也可以直接双击 `agent-memory\activate.cmd`：它会结束 OpenCode 和 `opencode-cli`，再自动选择 `--apply` 或 `--sync`，最后验证并写 `~/.agent-memory/activation.log`。

- 先写 staging，校验文件数和大小后原子改名；
- 只复制，不移动；旧目录原样保留；
- `runtime`、`snapshots`、`assoc.json`、`index.db` 不搬，可重建；
- 复制过程中源库有写入就中止，要求先关闭 harness；
- 回退：切换后还没有新记录时，删除 `~/.agent-memory`，三个写入端自动回到旧路径；一旦共享库开始写入，先把共享流复制回旧路径再删。

## 命令

```bash
node agent-memory/recall.mjs sources
node agent-memory/recall.mjs recall "kgnav 孤岛" -n 8
node agent-memory/recall.mjs recall "题库" --source workbuddy --since 30d
node agent-memory/recall.mjs recall "派生索引" --with-tools --json
node agent-memory/recall.mjs recall "长回复中的线索" --rank long-text
node agent-memory/recall.mjs recall "记得的原文关键词" --rank passage --compact -n 3
node agent-memory/recall.mjs trace "扫码走局域网"
node agent-memory/recall.mjs show dsh:812
```

引用格式是 `source:line`；DSH 多工作区时是 `dsh:<工作区>:<line>`。JSONL 只追加，所以行号稳定。

`recall` 和 `trace` 的 `--compact` 返回一个 JSON 数组。每条含角色、完整来源引用及命中处的原文摘录。最多 5 条，每条正文最多 192 个 UTF-16 码元，整个序列化输出最多 3,072 个 UTF-8 字节。按返回的 `ref`、`start` 和 `end` 调用 `show "<ref>" --range <start>:<end> --json` 可复核原文。位置从 0 开始，末尾不计入，和 JavaScript `String.slice` 一致。需要全文时用 `show "<ref>"`。

## 打分

跨库原文检索的默认排序使用以下参数。

```text
BM25(K1=1.25, B=0.72) × 新鲜加分 × 类别权重
新鲜加分 = 1 + 0.5 × 0.5^(天数/3)
覆盖率阈值 0.2
```

如果只命中一条以 `?` 或 `？` 结尾的用户消息，跨库查询可在余下名额中补一条同轮回答。补查沿用现有倒排候选，要求来源、账本、工作区、会话和有效轮次一致，并且有且仅有一条助手消息命中查询词。回答保留自己的角色和原文引用。明确指定覆盖率、条数已满或只有相邻行号时跳过补查。

`--rank long-text` 把 BM25 的长度归一化参数 `b` 从默认的 0.72 降到 0.45，减轻长记录的排序惩罚。搜索结果继续带完整原文引用。用 `--rank default` 可按默认参数查询。

`--rank passage` 适合记得具体措辞的查询。它按 640 个 UTF-16 码元、重叠 128 个码元切分原文，每条记录用最相关的段落参与排名。段落索引按需在内存中创建。长段落结果按完整正文折叠，同一记录只返回一次。

类别权重：普通记录 1.0 · artifact 0.85 · episode 0.55 · meta 会话标题 0.4 · 工具行 0.35。

去重只作用于结果视图：

- 长文本按正文前 120 字折叠，跨会话也折叠（每日重复模板只占一个位置）；
- 短文本保留 sid 区分；
- 跨库不合并，同一件事在两个库各记一份就保留两条并标来源。

## 验收

### 五端合成召回基线

```bash
node agent-memory/eval-recall.mjs
node agent-memory/eval-recall.mjs --json
node agent-memory/eval-recall.mjs --check
```

评测用固定时钟和临时账本，从五个来源一起召回。题目给出改述问句和人工指定的原文引用。工具按引用核对完整正文、角色、会话和已有的轮次标识，再按目标在结果里的位置计算 Hit@3 和 MRR@8。排行与原文回读分开记录。没有可靠轮次标识的旧格式仍按明确的原文引用评分。

`--json` 输出逐题的来源、排名、原文回读结果和候选记录。`--check` 与 `fixtures/recall-baseline.json` 比较，题目变更、结果变动或原文回读异常时以退出码 1 报出题号。`archive-paraphrase` 要求从第 0 轮的提问找到迟到的同轮回答。输入都来自 `fixtures/recall-cases.json`，真实库评测另行运行。

### 本机账本调参

```bash
node agent-memory/eval-live.mjs
node agent-memory/eval-live.mjs --at "2026-11-21T12:00:00+08:00"
```

脚本只读当前账本，复用整条索引比较默认排序与覆盖率、长度归一化和新鲜度的候选参数，并另建分段索引测试 `passage`。按来源把较早会话放入调参组，较晚会话放入留出组。每个会话的每类题最多抽 12 道。输出包含总体和分来源计数、命中率、MRR@8 和空结果数。原文线索另测目标是否进入前八条及其返回摘录是否包含线索，涵盖长文后半段取样。

回答题用原始提问找有明确轮次归属的助手回复，查询时排除重复的提问原文。短线索题从原文截取较短片段，按完整来源引用判定命中。两种题衡量有词面线索时的表现，改述召回仍使用上面的固定评测。`--at` 固定新鲜度计算的时间。账本继续追加后，样本和结果可能变化。

### 历史记录

2026-11-14 实测：

```text
OpenCode 2,657 条 · DSH 1,077 条（对话 191）· WorkBuddy 1,145 条（对话 109）
单次查询        85–110 ms
六次查询冷启动  535 ms
测试            13 / 13
只读断言        三个 stream.jsonl 哈希与目录列表运行前后一致
```

## 限制

- 不做跨库别名扩展和语义检索；
- 不自动注入，避免每轮对话背三个库的开销；
- DSH 的工作区隔离仍然保留，只在结果里标出目录名。
