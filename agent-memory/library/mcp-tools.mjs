// Kept free of runtime imports: listing tools must never open the catalog.
const string = { type: 'string' }
const strings = { type: 'array', items: string }
const kind = { type: 'string', enum: ['decision', 'playbook', 'dead_end', 'open_thread'] }
const scope = { type: 'string', enum: ['workspace', 'global'] }
const limit = { type: 'integer', minimum: 1, maximum: 50 }
const keys = { eventId: string, dedupeKey: string }
const searchScope = {
  cwd: { type: 'string', description: '当前项目绝对路径，省略时仅查全局记录。' },
  all_workspaces: { type: 'boolean', default: false, description: '仅在用户明确要求跨项目查询时开启。' },
}
const anchors = {
  type: 'object', additionalProperties: false,
  properties: { file: strings, dir: strings, symbol: strings, cmd: strings, error: strings },
}

function tool(name, description, properties, required = []) {
  return {
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  }
}

export const LIBRARY_TOOLS = [
  tool('library_recall', '传 cwd 查当前项目卡片与索引摘要，可能适用时须用 library_read 核验，明确不适用可直接排除，查空即停。', {
    query: string, ...searchScope, kind, scope, shelf: string, include_demoted: { type: 'boolean' }, limit,
  }, ['query']),
  tool('library_read', '收到 [记忆索书单 #C-...] 且可能适用时，作答前必先用 id 调本工具核对 L0 原文与参数/边界；也支持用 ref 精确读原文。', { id: string, ref: string }),
  tool('library_trace', '按区分大小写的连续字面串查已编目原文。', {
    query: string, source: string, ...searchScope, limit,
  }, ['query']),
  tool('library_archive', '归档有适用边界的结论。证据传物理 ref，省略时以本次声明为依据。', {
    kind, title: string, summary: string, action_hint: string, conditions: strings, exclusions: strings,
    anchors, cwd: string, scope, evidence_refs: strings, supersedes: { type: ['string', 'null'] },
    pinned: { type: 'boolean' }, ...keys,
  }, ['kind', 'title', 'summary']),
  tool('library_remember', '快捷记录一条决策。', { text: string, title: string, cwd: string, scope, anchors, ...keys }, ['text']),
  tool('library_stats', '查看来源、卡片与书架数、ONNX 启用状态、注入模式和近七天打开率。', {}),
  tool('library_shelves', '按 cwd 浏览当前项目和全局书架的主题、常见锚点、卡片数与代表标题。可将书架 id 传给 library_recall 的 shelf。', {
    ...searchScope, scope, limit,
  }),
]

export const CODEX_HOOK_TOOL = tool('library_hook', 'Codex 内部标准事件分发。', {
  event: { type: 'object' },
}, ['event'])
