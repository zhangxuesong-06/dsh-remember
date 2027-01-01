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
  tool('library_recall', '传 cwd 查当前项目卡片与索引摘要，采用或排除前须用 library_read 核验，查空即停。', {
    query: string, ...searchScope, kind, scope, shelf: string, include_demoted: { type: 'boolean' }, limit,
  }, ['query']),
  tool('library_read', '用 id 核验索书单卡片与原文，或用 ref 读原文。核实即停搜，排除时采用编号填 NONE。', { id: string, ref: string }),
  tool('library_trace', '按区分大小写的连续字面串查已编目原文。', {
    query: string, source: string, ...searchScope, limit,
  }, ['query']),
  tool('library_archive', '归档有适用边界的结论。证据传物理 ref，省略时以本次声明为依据。', {
    kind, title: string, summary: string, action_hint: string, conditions: strings, exclusions: strings,
    anchors, cwd: string, scope, evidence_refs: strings, supersedes: { type: ['string', 'null'] },
    pinned: { type: 'boolean' }, ...keys,
  }, ['kind', 'title', 'summary']),
  tool('library_remember', '快捷记录一条决策。', { text: string, title: string, cwd: string, scope, anchors, ...keys }, ['text']),
  tool('library_stats', '查看来源、索引覆盖、注入模式和近七天打开率。', {}),
  tool('library_shelves', '书架预留入口，当前返回空目录。', {}),
]

export const CODEX_HOOK_TOOL = tool('library_hook', 'Codex 内部标准事件分发。', {
  event: { type: 'object' },
}, ['event'])
