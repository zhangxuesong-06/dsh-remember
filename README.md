# memory-library

零外部服务、纯本地 CPU 运行的多 Agent 长期记忆图书馆（Node 24 原生 `node:sqlite` + FTS5，可选本地 CPU ONNX q8 语义召回）。

它把各端自动采集的**原始账本（L0）**编目为可重建的**统一索引（L1）**、高密度**经验卡片与自发书架（L2）**，在任务开始、读取源码、执行报错前（即使没有任何报错），按需递送不超过 `320 B` 的**记忆索书单**，并让模型沿物理引用回读原文证据。

---

## 核心架构（L0 / L1 / L2）

- **L0 · 只追加原始账本**：`stream.jsonl`（用户/助手原话）、`tools.jsonl`（工具调用与测试证据）、`blobs/`（SHA-256 完整证据与文件前后快照）以及 `library/cards.jsonl`（带跨进程锁与去重键的卡片事件日志）。
- **L1 · 可重建统一索引**：`~/.agent-memory/library/library.sqlite`（WAL + FTS5），随时可删库并从 L0 与 `cards.jsonl` 完整重放恢复。
- **L2 · 经验卡片与自发书架**：`playbook` / `dead_end` / `decision` / `open_thread` 四类结构化卡片，配合确定性加权标签传播聚类出的主题书架（`library_shelves`）。
- **零报错主动召回闭环**：`T1_prompt` / `T2_read` / `T3_failure` 触发 → 输出 `≤ 320 B` `[记忆索书单 #C-...]`（标注为摘要而非全文）→ 可能适用或拟采纳前调 `library_read({ id: "C-..." })` 核对 L0 原文与边界 → 根据实际曝光/打开率自动校准、降级与恢复。
- **三档工作区隔离**：传 `cwd` 时仅检索当前项目精确路径与 `global`；省略 `cwd` 时仅检索 `global`；跨项目检索须显式传入 `all_workspaces: true`。

---

## 快速开始

### 1. 安装三端伴生版（Codex / ZCode / Antigravity）

伴生安装器只新增独立的 `agent-memory-library` 配置与插件，**绝不覆写既有旧插件、旧钩子或旧 MCP**：

```bash
# 先做只读预览（推荐）
node agent-memory/library/adapters/install.mjs --target all --mode shadow --dry-run

# 确认后以 shadow 模式灰度伴生安装（零注入，仅记录审计）
node agent-memory/library/adapters/install.mjs --target all --mode shadow
```

- **Codex**：默认使用 `combined` 单进程传输（包体 `< 4 KiB`），兼任 7 个 `library_*` 工具与内部钩子分发；若 `codex` 不在 `PATH` 中，可加 `--codex-exe <绝对路径>`；首次安装后需在宿主完成一次钩子信任授权。
- **ZCode**：独立伴生插件 `zcode-memory-library@hx-local-library`，与旧 `hx-local` 互不覆盖。
- **Antigravity**：在 `~/.gemini/config/hooks.json` 中新增独立键 `antigravity-memory-library`（两步接力，`PreInvocation(invocationNum > 0)` 快路径不加载 SQLite），并在 `mcp_config.json` 中新增 `agent-memory-library`。
- **灰度模式**：`--mode off | shadow | auto`，默认建议先跑 `shadow` 观察命中质量与资源占用，再按需切换 `auto`。

### 2. 面向任意未来 Agent 的三层开放接入

完整说明见 [开放接入指南](agent-memory/library/ADAPTER_GUIDE.md)：

1. **Level 1 · 零代码 MCP 直连**：将 `node <仓库路径>/agent-memory/library/mcp-server.mjs --agent <name>` 配置为 stdio MCP，立即获得 7 个无冲突工具：`library_recall`、`library_read`、`library_trace`、`library_archive`、`library_remember`、`library_shelves`、`library_stats`。
2. **Level 2 · 标准 CLI / Stdin 通用管道**：
   ```bash
   node agent-memory/library/cli.mjs register --agent my-agent --ledger "~/.agent-memory/my-agent" --adapter "./my-agent.mjs"
   node agent-memory/library/cli.mjs agents
   node agent-memory/library/cli.mjs sync --bounded --budget-ms 120 --max-rows 200 --max-bytes 262144
   node agent-memory/library/cli.mjs archive --kind playbook --title "示例规则" --summary "仅限旧网关单发" --cwd "<项目路径>" --file "src/gate.mjs"
   node agent-memory/library/cli.mjs recall "示例规则" --cwd "<项目路径>"
   node agent-memory/library/cli.mjs hook --agent my-agent --mode shadow
   node agent-memory/library/cli.mjs test-adapter ./my-agent.mjs --fixture ./payloads.json
   ```
3. **Level 3 · `createAdapter()` SDK**：用约 30 行纯翻译代码编写薄适配器，再用 `cli.mjs test-adapter` 在隔离沙箱中一键验真（fail-open、超时、隔离导入探针、`auto` 注入、`shadow` 零泄漏）。

### 3. 可选：本地 CPU ONNX q8 语义召回

默认零外部模型、纯 SQLite + FTS5 即可完整运行。如需跨语种/语义近邻召回，将 `AGENT_MEMORY_ONNX_MODEL_DIR` 指向本地 q8 模型目录：

- 仅在常驻 `mcp-server.mjs`（`library_recall` / `library_archive`）与离线批处理 `node agent-memory/library/index.mjs --bootstrap` 按需启用；
- **热路径钩子（T1/T2/T3）永不加载 ONNX**，未配置或模型缺失时零报错静默回退纯 SQLite 检索；
- 向量按 `model_fp` 缓存在 `card_vectors` 表中，`library_stats` 会如实反映 `onnx` 启用状态。

---

## 目录结构

| 目录 | 说明 |
|---|---|
| `agent-memory/library/` | **记忆图书馆核心**：账本读取与锁、SQLite/FTS5 编目、自发书架、可选 CPU ONNX、注入决策树、共享 MCP、统一 `cli.mjs` 与三端伴生适配器 |
| `agent-memory/dashboard/` | 本地三维记忆星图工作台（监听回环地址 `127.0.0.1:7331`） |
| `agent-memory/` | 通用识别/旧版安装器、跨库只读查询、迁移、覆盖率体检与 `kgnav` 方法词表导出 |
| `codex-memory/` | 既有 Codex 采集插件（过渡期与伴生版并存） |
| `zcode-memory/` | 既有 ZCode 采集插件与常驻 MCP（过渡期与伴生版并存） |
| `dsh-memory/` | 既有 DSH Cordis 插件（fork 自 `dsh-hippocampus`，MIT） |
| `plugin/self-memory/` | 既有 OpenCode 全局插件 |
| `workbuddy-memory/` | 既有 WorkBuddy skill 与钩子（后续仅保留历史账本只读兼容） |
| `tools/` | OpenCode 存储/检索/分词/跨进程锁/维护 CLI（`mem.mjs`、`mem-maintenance.mjs`） |
| `ref-hippocampus/` | 上游参考实现（只读保留） |

---

## 核心原则

1. **记录不经过模型。** 由宿主生命周期钩子直接追加原始账本，避免模型遗漏。
2. **摘要只当索引。** 索书单与卡片用于定位与边界提示，不替代原始证据。
3. **真相永远回原文。** 关键结论、承诺与排障依据须通过 `library_read` / `library_trace` 回到物理行号与消息角色核验。
4. **先 `shadow` 后 `auto`。** 新客户端或新策略先灰度观察审计日志，确认无误注后再开启主动注入。

---

## 本地记忆星图

```powershell
npm.cmd --prefix agent-memory/dashboard ci --ignore-scripts
node agent-memory/dashboard/server.mjs
```

打开 `http://127.0.0.1:7331/`（可用 `--port=端口号` 更换端口）。基于本地 Three.js 与 `ngraph` 三维布局展示记录星团，支持搜索定位、原话/证据回查和本地收藏。星点着色器移植自 [Gaia Sky](https://github.com/langurmonkey/gaiasky)（遵循随附的 [MPL-2.0](agent-memory/dashboard/gaia-sky-MPL-2.0.txt)）。语义近邻说明见 [SEMANTIC.md](agent-memory/dashboard/SEMANTIC.md)。

---

## 导出方法词表给 kgnav

共用记忆侧独立维护的 `methods.json` 记录方法名与别名，兼容 `kgnav` 的 `from_memory.py --methods`（只读方法表，不读私人原文）：

```bash
node agent-memory/methods.mjs set 手眼标定 handeye calibrateHandEye
node agent-memory/methods.mjs export --out <库外目录>/methods.json
```

完整边界与无私人数据验证见 [METHODS.md](agent-memory/METHODS.md)。

---

## 既有采集适配器与维护参考

- 通用识别与旧版安装指南：[INSTALL.md](agent-memory/INSTALL.md)
- 既有召回与范围说明：[RECALL.md](agent-memory/RECALL.md)
- 各宿主旧版文档：[codex-memory](codex-memory/README.md) · [dsh-memory](dsh-memory/README.md) · [zcode-memory](zcode-memory/README.md)
- 账本完整性、快照备份与可靠性边界：[docs/memory-reliability.md](docs/memory-reliability.md)

常用旧版 CLI 与体检命令：

```bash
node tools/mem.mjs brief
node tools/mem.mjs verify
node tools/mem.mjs health
node tools/mem-maintenance.mjs --root ~/.opencode-mem --backup
node agent-memory/coverage.mjs --worst
node agent-memory/migrate.mjs
```

`tools/mem-maintenance.mjs` 默认每 12 小时执行一次校验与快照（JSONL 复制、blob 硬链接，默认保留 14 份）；`migrate.mjs` 默认只做 dry-run。

---

## 合成数据验证

核心测试全部使用独立临时沙箱与纯合成数据，不读写私人记忆库或正式宿主配置：

```bash
node --test --test-concurrency=1 \
  agent-memory/library/ledger/ledger.test.mjs \
  agent-memory/library/catalog/db-anchors.test.mjs \
  agent-memory/library/catalog/cards-sync.test.mjs \
  agent-memory/library/catalog/shelves.test.mjs \
  agent-memory/library/catalog/semantic.test.mjs \
  agent-memory/library/trees/trees.test.mjs \
  agent-memory/library/hook-core.test.mjs \
  agent-memory/library/mcp-server.test.mjs \
  agent-memory/library/cli.test.mjs \
  agent-memory/library/adapters/codex-adapter.test.mjs \
  agent-memory/library/adapters/adapters.test.mjs
```

Windows 环境也可通过仓库自带测试包装脚本在隔离目录运行上述测试。

---

## 出处

`dsh-memory` 是 [dsh-hippocampus](https://github.com/coner13/dsh-hippocampus)（MIT, © coner13）的 fork；切段、幂律衰减、身份锚与归属规则源自上游，本仓库在此基础上演进了独立数据目录、多端账本可靠性与统一记忆图书馆内核。

---

## 仓库里没有什么

- 没有对话原文、没有记忆库、没有本机个人路径
- 没有早期语料分析脚本与摘录数据（见 `.gitignore`）
- 没有云端数据库、外部常驻向量服务或强制 GPU / LLM 抽取依赖（仅可选本地 CPU ONNX q8 模型）
