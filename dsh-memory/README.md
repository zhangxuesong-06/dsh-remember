# dsh-memory

给 DSH 用的长期记忆插件。**模型不用记得去记**——每句话自动落盘，需要时按线索翻出来。

基于 [dsh-hippocampus](https://github.com/coner13/dsh-hippocampus)（MIT, © coner13）改造，加了用途分类和记忆库概览工具。

---

## 它做什么

| 层 | 是什么 | 谁负责 |
|---|---|---|
| **流** | 每句话、每次动手，发生时就追加到 `stream.jsonl` | 插件（不经过模型） |
| **证据** | 完整工具输出和文件前后版本，按 SHA-256 存在 `blobs/` | 插件 |
| **段** | 按「一次见面 / 一件事」切开，只挂标题和编号 | 插件 |
| **线索** | 每轮最多 3 行「这事你以前碰过」，只给编号和日期 | 插件 |
| **锚** | 从你自己说过的话里挑 4 句，放系统提示区，整场冻结 | 插件 |

**摘要只当索引，不当内容。** `recall` 返回的永远是当时的原话，带会话号和行号；要完整原文、工具结果或文件版本，用 `memory_read` / `cli.mjs show`。

---

## 装

```powershell
cd <这个目录>
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Profile desktop -Workspace "D:\你的工作区"
```

然后：

1. 打开安装器打印的 `config.json`。按工作区启用时填 `workspaces` 或 `lines`。同一用户跨工作区使用时，将顶层字段设为 `"scope": "personal"`。
2. 重启 DSH

Web 端使用 `-Profile web`。如果 DSH 启动器设置了 `DSH_HOME` 或 `DSH_MEMORY_HOME`，在同样的环境下运行安装器。`-Workspace` 只在首次创建配置时写入。

所选 profile 由 pnpm 管理时（其目录内有 `pnpm-workspace.yaml`），安装器会登记 `link:../node_modules/dsh-memory` 本地依赖，供 DSH「插件 → 已安装」列表识别。升级复用同一链接。找不到 pnpm 时，用 `-PnpmEntry` 或 `DSH_PNPM_ENTRY` 指定 DSH 自带的 `pnpm.cjs`。

在仓库根目录运行 `node agent-memory/install.mjs --harness dsh --json`，可查看各 profile 的 `registered`（已登记 bundle）和 `packageAvailable`（能解析插件入口及补丁）。

零依赖，不需要 `npm install`。

**卸载：**

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

卸载会取消所选 profile 的 bundle 登记并移除其 pnpm 依赖（如有），再删除共享插件目录。记忆数据留在安装器打印的目录（默认 `~/.dsh/dsh-memory/`，共享布局下是 `~/.agent-memory/dsh/`）。

---

## 个人模式

在安装器打印的记忆配置 `config.json` 中设置 `"scope": "personal"`，并保持 `"enabled": true`。新建普通工作区和会话会自动接入。`recall` 按线索跨个人工作区返回简短摘录，`trace` 按原文找出处。把 `dsh:` 引用和 `start:end` 范围交给 `memory_read` 可逐字回读。开场提示、按段号回查和 `recall` 的 `full: true`、`cases: true` 以当前账本为范围。

已有原文保留在各工作区账本。开启 `backfillOnMount` 时，个人模式在首次查找时补录本 DSH 数据目录里仍可读取的普通会话，后续查询跳过本进程已处理的未变日志。第一次查询的耗时取决于历史量。`lines` 登记的目录由对应身份线使用。默认跳过归档会话，`includeArchived` 可修改这一设置。切回 `"scope": "workspace"` 可恢复按登记工作区使用，切换后建议重开会话以刷新开场内容。

已验证方法可在同一配置中用 `methodSources` 登记，字段与 `MEMORY_CASE_SOURCES` 一致。`fromProject` 填消费方工作区的绝对目录，命名身份线再填 `fromLine`，每个来源明确设 `methods: true`。配置字段存在时覆盖环境变量，设为 `{}` 可撤销所有来源。首次配置后打开新会话，以注册 `memory_method_find` 和 `memory_method_read`。已注册工具在每次调用时检查最新授权。未显式设置 `MEMORY_CASE_RECALL` 时，配置登记的方法可以手动查询。

---

## 用

装好之后有五个工具，模型会自己调：

| 工具 | 干什么 |
|---|---|
| `recall` | 按一句话 / 日期 / 段号，翻出**原话** |
| `trace` | **按字**查，一字不差；结果分「他说的 / 他转发的 / 我说的 / 只是操作」 |
| `remember` | 特意记下，不让它变淡（承诺、稳定信息） |
| `memory_stats` | 看一眼库：多少句、多少段、多大、账本状态 |
| `memory_read` | 按行号/ID 读完整原文，或按证据哈希读工具输出/文件版本 |

只需少量原文时用 `recall` 的 `compact: true`。记得长回复里的具体措辞时用 `passage: true`。把摘录的 `ref` 和 `start:end` 传给 `memory_read` 的 `ref` 和 `range` 可逐字回读。CLI 对应 `recall <工作区> "线索" --compact --rank passage` 和 `show <工作区> <行号> --range start:end`。

**`recall` 管意思，`trace` 管归属。** 问「你是不是答应过我」只认 `trace` 里「他说的」那一类。

命令行也能核对：

```powershell
node cli.mjs verify "D:\你的工作区"
node cli.mjs health "D:\你的工作区"
node cli.mjs show   "D:\你的工作区" 123
node cli.mjs replay "D:\你的工作区"
node cli.mjs sync   "D:\你的工作区"
node tools/maintenance.mjs --due
node tools/maintenance.mjs --backup
node tools/maintenance.mjs --verify
node tools/maintenance.mjs --prune
```

`verify` 校验已接纳字节、正文指纹和证据，异常时退出码 1。`sync` 只在检查通过后接纳历史基线/合法尾部，不修复坏字节。`replay` 从工具结果补齐缺失的产物索引，重复执行不会重复写。

`tools/maintenance.mjs --due` 会校验、生成快照（JSONL 复制，blob 硬链接）、按 `--keep` 清理旧快照；默认 12 小时一次，由插件在回合结算后的后台进程自动触发，并只传入当前账本目录，避免扫描共享根下的其他账本。指定 `--dir` 时，维护时间戳也保存在该账本自己的 `maintenance.json`，多个工作区互不跳过。手动不带 `--dir` 时仍维护根下所有账本。`--prune` 默认只试算，只清未被任何记录引用且超过 30 天的 blob；原始账本不自动删除。没有注册 Windows 计划任务。

---

## 怎么确认它在工作

1. 新开一个会话，问：「看看记忆库现在什么样」→ 应该调 `memory_stats`
2. 或者看 `%USERPROFILE%\.dsh\dsh-memory\diag.log`，最后几行应该有 `挂上 <会话>` 和 `预激活 ...`
3. 聊几句之后再看 `memory_stats`，`记录` 和 `段` 的数字应该在涨

**数字不涨** → 八成是 `workspaces` 没填对，或者 `enabled` 是 false。

---

## 数据在哪

```
~/.dsh/dsh-memory/
├─ config.json
├─ diag.log                      诊断
└─ <工作区名>-<哈希>/
   ├─ stream.jsonl               只增不改的原始记录（真相）
   ├─ blobs/                     完整工具输出、文件前后版本（按 SHA-256）
   ├─ integrity.json             当前接纳基线
   ├─ state.json                 索引缓存（删了会重建，不丢数据）
   └─ marks.jsonl                remember 写下的
```

**备份**：复制整个 `~/.dsh/dsh-memory/`。
**清空某条线**：删掉那个工作区目录。
**换机器**：把整个目录拷过去，改一下 `config.json` 里的路径。

---

## 已知限制

- 检索是**词法**的（BM25 + 中文 bigram），不懂同义词。「电脑」不一定搜得到「笔记本」。
- 段号会随规则升级重排，`recall #N` 里的 N 可能变。原话不变。
- 不做知识图谱、不做 embedding、不调模型。这是刻意的：先积累真实数据，再决定加什么。
- 文本默认完整保存；索引只留前 1600 字，全文按偏移回读。旧版已经截断的内容无法恢复。
- 文件版本只覆盖有明确路径的写入工具（write/edit/patch/ops_replace）。shell 改文件只有调用和结果证据；单文件快照上限 8 MiB，超限会标 `oversize`。
- 子代理的历史回填以父会话归属为准。回填时采集的是路径的当前快照，调用时的文件版本标为 `unknown`。
- `verify` 的 OK 只证明“接纳基线之后字节没被改/删/重排/截尾”，不证明内容真实，也不证明基线之前没丢过。
- `dedup` 只做试算，不改写流；原始账本只追加。

---

## 和上游的关系

算法（切段、幂律衰减、锚、归属规则）来自 dsh-hippocampus，MIT 协议。
本仓库的改动：

1. 数据目录改为 `~/.dsh/dsh-memory`（避免和上游冲突）
2. 新增 `memory_stats` 工具
3. 每段加 `domain` 分类（chat / study / research / build）
4. 测试输出改成 ASCII 的 `PASS/FAIL`，方便在 GBK 控制台看

上游版权声明保留在 `LICENSE`。
