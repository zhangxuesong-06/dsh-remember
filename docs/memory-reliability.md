# 自动记忆的证据与恢复

## 参考实现

本轮对照代码和已有测试后采用的是以下机制，没有运行这些上游项目的完整服务或测试环境，不能据此声称本插件效果已经被上游保证。VTube 不作为验证依据；本轮没有复制这些项目的实现代码。

| 来源与检查版本 | 可复用的机制 | 本地落点 |
|---|---|---|
| [dsh-hippocampus](https://github.com/coner13/dsh-hippocampus/tree/09c332c7445ad8e05deda9542f253e5758acf61e) | 原始记录与检索索引分离，索引可丢失，原文可回查 | 保存完整文本，自动背景只放有界摘录和编号 |
| [ebbingflow 的 CDC 测试](https://github.com/MMX920/ebbingflow/blob/a71e253d59e18f548ee7916393c764f559b89a5a/tests/test_cdc_outbox.py) 与 [事件证据测试](https://github.com/MMX920/ebbingflow/blob/a71e253d59e18f548ee7916393c764f559b89a5a/tests/test_event_evidence_chain.py) | 持久事件、递增版本、事件关联原始消息；处理失败后能够重试 | 先提交工具结果，再生成产物索引；按来源事件 ID 重放去重 |
| [dsh-world memoryStore](https://github.com/chenkezhen480/dsh-world/blob/ce9af0993c8af10a1cb50d33cdbe1b1760a73487/src/memoryStore.ts) | 引用携带来源 ID 与内容哈希；正文变化要能发现 | 保存 SHA-256 对应的前后版本字节，读证据时重新校验 |

OpenCode 接口依据 [V2 服务插件文档](https://opencode.ai/v2/docs/build/plugins/server) 及 2.2.5 的插件声明。`context` 修改发出的副本；`execute.after` 明确区分 completed/error；公开文本结束事件携带消息 ID 和内容序号。

## 数据约定

- 用户与助手的文本原文不截断；保存来源会话、消息 ID、文本序号。相同消息重放按来源去重，相同开头的不同消息分别保存。规范上下文中未完成回复的可见文本也会补记为 observed，不能将其视为完成答复。
- 用户文本以 `prompt` 钩子为主路径：它在消息被接纳时触发，且只触发一次。`session.inbox.enqueued` 只作补充——实测同一会话里直接提交的提示不一定再发该事件，只靠事件会漏掉整句。规范会话上下文不包含用户消息，所以不能用 `context` 回填用户文本。
- 助手文本以文本结束事件为主路径；`context` 补记规范会话里已经可见的文本，包含被中断的回复。流式中间版本只保留首次观察和最终完成两版，不按正文 hash 逐版落盘。
- 工具输入与返回值保存为本地完整 JSON 证据。这里的完整是钩子实际拿到的值；工具或宿主此前截断的内容无法恢复。工具完成不等于测试通过，进程退出码等结论要回看结果正文。
- 明确路径的 write/edit/patch 才自动保存文件前后版本。失败操作记录错误和观察结果，不生成成功产物索引。执行后才加载插件的调用会标成未配对，前版本未知。
- 单文件快照上限 8 MiB。超限、缺失、不可读明确标注。shell、外部编辑器、后台任务的文件变化不推断为已捕获版本。并发外部编辑时快照是观察值，不是文件系统事务。
- 任务记录通过用户消息、助手回答、工具事件和产物 ID 关联；摘要是派生观察，不是发言原文或决策。为什么选某个方案只能回到当时回答核对；没有证据就保持未知。
- 不保存模型隐藏推理。附件本体和完整原始网络响应也不在本轮捕获范围内。

## 校验与恢复

`stream.jsonl`、`tools.jsonl`、`episodes.jsonl`、`marks.jsonl` 只追加。写入采用跨进程锁，先持久化正文，再原子替换检查点；文件证据先写临时文件并同步，再按哈希发布。别名和钉住状态也在锁内原子更新，但它们是可变状态，不属于四个原始账本。

`verify` 检查记录 JSON、已接纳的原始字节、正文哈希和被引用的 blob。能检测中部修改、元数据变化、整行删除、重排、截尾、坏 JSON、缺失或损坏证据。它不证明内容真实、不防同时改写数据和检查点，也不能发现从未到达钩子的事件。旧数据首次建基线只证明从该时刻开始的字节状态；`noHash` 仍单列。

| 状态 | 处理 |
|---|---|
| OK | 当前纳入基线的数据一致 |
| UNTRACKED | 有历史数据尚未建基线；检查来源后执行 `sync` |
| PENDING | 原有前缀一致，但有合法未提交尾部；检查后 `sync` 接纳，再 `replay` 补索引 |
| BAD | 原字节或证据不一致；保留现场，从可信副本恢复到另一个目录检查。`sync` 拒绝损坏的账本字节 |

`sync` 不修复、删除或重写原始记录，也不证明新增尾部来源可信。损坏或失踪的 blob 需要从可信副本补回；重新设置检查点不能修复它。若最后一行写到一半（进程在 `write` 中途退出），`verify` 会显示未接纳尾部，`sync` 会拒绝接纳；先备份整个目录，再人工确认那一行是否完整，不要直接让检查点吞掉它。

### 同机多客户端并发写入

OpenCode、Codex、DSH、WorkBuddy 和 ZCode 可以同时提交事件。各端按现有配置选择账本，不同账本可并行写入。多个进程写同一账本时，共用该目录的 `.journal-lock`，依次检查来源事件、追加正文、更新检查点。WorkBuddy 和 ZCode 的独立钩子在各自的尾部窗口内查重。

DSH 对账时可合并同一账本内的短会话，每批最多写入 128 条。每批在释放锁前为实际追加的行更新检查点，批间允许其他客户端接写。已使用严格检查点的账本会保留最大序号并校验已有记录。ZCode 独立钩子在追加前流文件已达 2 MiB 时，只有原检查点完整覆盖写入前的文件才会推进检查点。没有基线或有未确认尾部时，先用 `verify` 检查来源和完整性，确认后再用 `sync` 接纳。

`verify` 只读，写入期间可能看到尚未更新检查点的尾部。常规账本写入默认等锁 8 秒，`node tools/mem.mjs add` 最多等 60 秒。`ELOCKED` 表示等锁超时，`EPERM` 和 `EACCES` 表示系统拒绝文件操作。超时后要根据宿主日志和来源事件确认是否需要补记。

Windows 在上一进程释放目录的瞬间可能短暂拒绝创建锁或读取持有者信息。申请锁时遇到连续的 `EPERM` 最多重试 8 次，仍受原等待时限约束。进入写入区后发生的错误直接返回，避免重做已经落盘的操作。等待者每 200 毫秒复查持有者，持续竞争时用空目录 `.journal-lock.waiting` 提示写入者在释放锁后停一个轮询间隔。该目录只帮助其他写入者获得机会，不能授予写权限，也不保证严格先进先出。

写入和手动 `unlock` 共用回收逻辑。确认持锁进程已退出，或持锁信息缺失、格式异常且目录超过 30 秒未变时，回收方会再次核对目录身份、修改时间和进程号。锁已交给新进程时停止回收。有效持锁进程存活期间始终保留其锁。

OpenCode 挂载时不扫描历史账本。恢复回合、关联工具和生成任务时，优先使用仍匹配的内存快照。没有快照时按块扫描消息和工具账本，只解析可能属于该会话的行。跨会话的全文检索仍按原范围工作。首次调用需要派生记录的记忆工具时会按需重放，后台维护也可补齐已落盘的事件。手动补齐可执行 `node tools/mem.mjs replay`。重放不能重建从未记录的原始工具结果。连接中断期间未保存的助手原文，只有仍在规范会话上下文中才可自动补记。

### 五端快照隔离恢复

在仓库根目录运行完整合成演练。需要支持 SQLite FTS5 的 Node.js，本轮在 Windows 的 Node v24.19.0 验证。

```powershell
node --test agent-memory/restore-memory.test.mjs
```

演练使用各端的 `--backup` 入口创建快照，复制到独立目录，再移开合成源库。每端从同一份快照恢复两次，并验证旧版清单、完整原文、角色、会话、物理行、`case:` 引用和证据字节。OpenCode、DSH、WorkBuddy、ZCode 第一次重放补一条产物记录，第二次字节不变。Codex 对同一组捕获事件重试两次，`stream.jsonl` 和 `tools.jsonl` 都不增加记录。案例索引从账本重建。DSH 也检查 `state.json` 重建和 `seqs.json` 保留。

| 适配器 | 对合成账本创建快照 |
| --- | --- |
| OpenCode、Codex | `node tools/mem-maintenance.mjs --root "<合成账本>" --backup` |
| DSH | `node dsh-memory/tools/maintenance.mjs --dir "<合成账本>" --backup` |
| WorkBuddy | `node workbuddy-memory/bin/mem-maintenance.mjs --root "<合成账本>" --backup` |
| ZCode | 在测试进程把 `ZCODE_MEM_HOME` 指向合成账本，再运行 `node zcode-memory/tools/maintenance.mjs --backup` |

已有一份可信的合成备份时，在仓库根目录的新 PowerShell 窗口执行下面命令。`$snapshot` 指向含 `manifest.json` 的 `--backup` 产物，`$workspace` 填该夹具的原工作区。旧案例引用仍要求原工作区路径可以解析。DSH 用原工作区名称和路径计算账本名，多身份线同时设置当时的 `HIPPO_LINE`。

```powershell
$repo = (Get-Location).Path
$adapter = 'opencode'             # 或 codex、dsh、workbuddy、zcode
$snapshot = 'C:\scratch\synthetic-snapshot'
$workspace = 'C:\scratch\original-synthetic-project'
$output = Join-Path ([IO.Path]::GetTempPath()) 'memory-recovery'
New-Item -ItemType Directory -Force -Path $output | Out-Null
$json = node "$repo\agent-memory\restore-memory.mjs" --adapter $adapter --snapshot $snapshot --output $output
if ($LASTEXITCODE -ne 0) { throw '快照恢复失败' }
$restored = $json | ConvertFrom-Json
$restored.verification

$env:AGENT_MEMORY_HOME = $restored.root
$env:OPENCODE_MEM_HOME = Join-Path $restored.root 'opencode'
$env:DSH_HOME = Join-Path $restored.root 'dsh-host'
$env:DSH_MEMORY_HOME = Join-Path $restored.root 'dsh'
$env:CODEX_MEMORY_HOME = Join-Path $restored.root 'codex'
$env:WORKBUDDY_MEM_HOME = Join-Path $restored.root 'workbuddy'
$env:ZCODE_MEM_HOME = Join-Path $restored.root 'zcode'
$env:HIPPO_LINE = ''              # DSH 身份线夹具可填当时的线名
$env:MEMORY_DISABLE_MAINTENANCE = '1'
$env:MEMORY_CASE_RECALL = 'manual'
$env:MEMORY_CASE_RESTORE = '1'

Push-Location -LiteralPath $workspace
try {
    switch ($adapter) {
        'opencode'  { node "$repo\tools\mem-maintenance.mjs" --root $restored.ledger --case-index-rebuild }
        'codex'     { node "$repo\agent-memory\recall.mjs" case-index-rebuild }
        'dsh'       { node "$repo\dsh-memory\cli.mjs" case-index-rebuild $workspace }
        'workbuddy' { node "$repo\workbuddy-memory\bin\mem.mjs" case-index-rebuild }
        'zcode'     { node "$repo\zcode-memory\bin\cli.mjs" case-index-rebuild }
    }
    if ($LASTEXITCODE -ne 0) { throw '案例索引重建失败' }
} finally {
    Pop-Location
}
```

启用 `MEMORY_CASE_RESTORE=1` 后，旧 `case:` 引用在快照已校验的字节范围内沿用生成时的账本身份。再次备份和恢复时，快照记录各代账本身份和对应的字节上界，后续新增记录归各自副本。五端分别验证了连续两代恢复及恢复分支隔离。从原工作区使用重建索引时对应 CLI 的 `show $ref` 回读，DSH 在 `show` 后先传 `$workspace`，OpenCode 使用 `node "$repo\tools\mem.mjs" show $ref`。物理行引用可用 `node "$repo\agent-memory\recall.mjs" show $ref --json` 回读。旧版清单使用其绝对 `root` 或 `dir`。如果制备备份时使用过目录别名，旧清单缺少规范路径，旧 `case:` 引用可能需要重新生成。

脚本每次在指定父目录新建恢复库，按字节复制文件和 blob。它在原始日志与完整性检查点通过校验后才返回恢复路径。缺证据返回 `MISSING_BLOB`，证据字节不符返回 `CORRUPT_BLOB`，日志、检查点或 DSH 段索引结构损坏返回 `CORRUPT_SNAPSHOT`，仍有未接纳记录返回 `UNVERIFIED_SNAPSHOT`。这些失败退出码为 `1`，本次创建的副本会清理。新清单列出已备份文件及 blob 哈希，可变状态文件的内容哈希待补。校验沿用整流扫描，超出 Node 字符串上限的日志会拒绝恢复。五端已用源码 CLI 和合成备份验证，超大账本和正式宿主重新挂载待验。

桌面服务实测存在模块缓存：仅改变 import 的 URL 参数不能可靠刷新依赖。插件为整套 `mem-*.mjs` 生成内容版本目录后加载，确保依赖来自同一版本；旧目录保留供已发出的请求使用。修改工具源码后要让插件入口重新加载。无需为了这个改动重启服务。

## 验证

```bash
node --test tools/tests/memory.test.mjs
node tools/mem.mjs health
node tools/mem.mjs verify
node tools/eval-recall.mjs            # 真实提问 → 当时回答的召回评测
node tools/eval-recall.mjs --grid     # 对比打分参数
node --test agent-memory/recall.test.mjs
node --test agent-memory/migrate.test.mjs
node agent-memory/migrate.mjs         # 共享仓库 dry-run
```

测试使用独立临时库，不修改真实记忆。覆盖完整长文本、重复来源、成功/失败操作、前后版本、投影中断重放、损坏检测、合法尾部恢复、并发进程、背景副本、最后回答事件及工作区过滤。

`eval-recall` 只读真实账本，用「用户原话 → 那一轮的回答」做判定：命中算的是 top-k 里有没有当时的回答，不是有没有包含查询词。2026-11-13 的基线（102 条配对，K=8）：

| 打分方式 | hit@1 | hit@8 | MRR | top-8 字符 | 老记录 hit@8 |
|---|---:|---:|---:|---:|---:|
| 时间衰减（旧默认） | 0.549 | 0.814 | 0.650 | 10,280 | 0.790 |
| 新鲜加分（现默认） | 0.657 | 0.892 | 0.742 | 9,247 | 0.889 |
| 完全不加时间 | 0.667 | 0.892 | 0.749 | 8,822 | 0.889 |
| 覆盖率阈值 0.3 | 0.676 | 0.873 | 0.757 | 6,416 | 0.864 |

结论：旧衰减会把 40 天前的记录压到只剩 5%，老话题被永久埋掉；改成「新鲜最多加 1.5 倍」后，老记录命中 +9.9 个点，近三天命中不变。覆盖率 0.3 能再省 30% 字符，但 102 条里有 3 条直接空召回——宁可多给，不假装没有，所以默认仍是 0.2。需要旧行为时传 `rank: { recency: { mode: 'decay' } }`。

## 另外两个 harness

同一套证据原则已经落到 DSH 和 WorkBuddy，但按各自的事件模型改写，不共享运行时代码：

| harness | 完整原文 | 来源去重 | 工具证据 | 产物版本 | 校验/恢复 |
|---|---|---|---|---|---|
| OpenCode | 是 | 消息 ID + 文本序号 | `tools.jsonl` + `blobs/` | 前后 SHA-256 | `verify` / `sync` / `replay` |
| DSH | 是（旧版 6000 字上限已移除） | `sid:seq` / relay gid | `blobs/` + 结果摘要 | 前后 SHA-256 | `cli.mjs verify` / `health` / `sync` / `replay` |
| WorkBuddy | 是（默认不截断） | hook 事件 ID / 消息 ID | `blobs/` + 结果摘要 | 前后 SHA-256 | `mem.mjs verify` / `health` / `sync` / `replay` |

DSH 的 `session/event` 在同一进程连续到达，调用/结果用内存 Map 配对；进程重启会丢掉配对，此时结果仍落盘，但前版本标 `unknown`。WorkBuddy 每个 hook 是独立进程，所以配对写在 `pending.json`，超过 6 小时未配对的条目会被清掉。

两个实现都保留“旧数据不改写”：首次 `sync` 只建立当前基线，`noHash` / `UNTRACKED` 会明确显示；`dedup` / `compact --apply` 不再改写原始账本。已用隔离临时库验证长文本、来源去重、成功/失败写入、前后版本、篡改/删行/截尾检测、合法尾部接纳和重放幂等。DSH 原有 `selftest` 100/100、`smoke` 59/59 仍通过；WorkBuddy 新增测试 13/13 通过。实机只做了只读打开、`sync` 建基线和 `verify`/`health`，没有伪造真实会话做端到端召回测试。

## 跨 harness 只读查询

`agent-memory/recall.mjs` 用同一套 BM25 同时查三个库，但不合并、不改写：

```bash
node agent-memory/recall.mjs sources
node agent-memory/recall.mjs recall "kgnav 孤岛" -n 8
node agent-memory/recall.mjs recall "题库" --source workbuddy --since 30d
node agent-memory/recall.mjs trace "扫码走局域网"
node agent-memory/recall.mjs show dsh:812
```

边界：

- 只调用 `readFileSync` / `statSync` / `readdirSync`，不建目录、不拿锁、不写缓存；
- 不 import `mem-core` / `mem-journal`，分词来自独立的 `mem-tokenize.mjs`；
- 三个库各自仍是唯一真相，结果只标 `opencode` / `dsh` / `workbuddy`；
- 默认只收对话、笔记、决策、段落、产物；DSH 和 WorkBuddy 的流里九成是工具行，要用 `--with-tools` 显式打开；
- 引用用 JSONL 行号（只追加，所以稳定）；DSH 多工作区时是 `dsh:<工作区>:<行号>`。

实测（2026-11-14，OpenCode 2,657 + DSH 1,077 + WorkBuddy 1,145 条）：单次查询约 85–110 ms，六次查询含冷启动约 535 ms。测试 13/13 通过，其中包括“运行前后三个 `stream.jsonl` 哈希与目录列表完全一致”的只读断言。当前不做别名跨库扩展、不做自动注入；需要时由模型显式调用。

共享仓库把三条流放进同一个根：

```text
~/.agent-memory/
  manifest.json
  opencode/stream.jsonl
  dsh/<工作区>/stream.jsonl
  workbuddy/stream.jsonl
```

`agent-memory/migrate.mjs` 默认 dry-run，`--apply` 才复制；先写 staging、校验文件数和大小、再原子改名。只复制不移动，旧目录保留；`runtime` / `snapshots` / `assoc.json` / `index.db` 不搬。三个写入端在共享目录存在后自动切换。切换后还没有新记录时，删除 `~/.agent-memory` 即可回退；一旦共享库开始写入，先把共享流复制回旧路径再删。迁移必须在三个 harness 关闭时执行，复制期间检测到源库变化会中止。

## Token 与维护

OpenCode 的 `context` 钩子原来每次模型调用都注入约 976 字符（约 680–980 tokens）。现在：

- 每回合首次注入约 400–600 字符；
- 同一回合的工具续调只注入 40–80 字符的编号指针；
- `mem.recall` 每次返回约 420 字符摘录，完整原文用 `mem_read`；
- `MEMORY_COMPACT_REPEAT=0` 可关闭续调紧凑模式。

这些是输入 token，不增加模型调用次数；稳定前缀仍可被上下文缓存命中。

维护只由插件/软件触发：OpenCode 在 `setupMemory`、DSH 在 `apply`、WorkBuddy 在 `SessionStart` 以 detached 子进程运行 `--due`，多个工作区实例用锁和 `maintenance.json.lastRun` 收敛；默认 12 小时一次，`MEM_MAINTENANCE_INTERVAL_HOURS=0` / `DSH_MAINTENANCE_INTERVAL_HOURS=0` / `WORKBUDDY_MAINTENANCE_INTERVAL_HOURS=0` 可改为每次打开 harness 尝试。没有注册 Windows 计划任务。

`--backup` 复制 JSONL 与 `integrity.json`，blob 用同盘硬链接，因此快照几乎不额外占空间；默认保留 14 份。`--prune` 默认只试算，只清“未被任何记录引用且超过 30 天”的 blob；原始账本永不自动删除。`--verify` 写 `maintenance.json`，异常时退出码 1。

WorkBuddy 另有一层 SQLite FTS5 派生索引（`index.db`）。它只加速 hook 的检索：`SessionStart` 读 episode 元数据，`UserPromptSubmit` 先用 FTS 找候选；索引缺失、构建中、落后于 stream 或写入失败时自动回退到原来的全量读取。每次 append 增量更新索引，`SessionStart` 在索引超过 24 小时或 `meta.bytes` 与 `stream.jsonl` 大小不一致时后台重建；`index.db` 可随时删除，`stream.jsonl` 仍是唯一真相。50k 条合成数据上，hook 走索引约 195ms，全量回退约 440ms；主要固定成本仍是 Node 启动。
