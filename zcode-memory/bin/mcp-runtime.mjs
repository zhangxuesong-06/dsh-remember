// Deferred MCP implementation. The entrypoint loads this module only for a
// real tool call, keeping initialize and tools/list independent of the ledger.
import { HOME, loadCfg, inScope, wsNameOf, wsOf } from '../lib/config.mjs'
import { serializeRange } from '../lib/mem-recall.mjs'
import { buildTools } from './mcp-tools.mjs'

let ledger = null
let readers
function loadReaders() {
  readers ??= Promise.all([
    import('../lib/store.mjs'), import('../lib/assemble.mjs'), import('../lib/journal.mjs'), import('../lib/evidence.mjs'),
  ])
  return readers
}

const cwd = () => process.env.ZCODE_PROJECT_DIR || process.cwd()
const methodTools = process.env.MEMORY_CASE_SOURCES === undefined ? [] : (await import('../lib/memory-method-tools.mjs')).methodTools
const methods = new Map(methodTools.map(tool => ['memory_method_' + tool.name, tool]))
export const TOOLS = buildTools(methodTools)

function text(value, isError = false) {
  return { content: [{ type: 'text', text: String(value ?? '') }], ...(isError ? { isError: true } : {}) }
}

export async function callTool(name, args = {}) {
  // Keep initialization and tool discovery free of the ledger and rendering
  // modules. Check authorization after loading, immediately before use.
  const method = methods.get(name)
  const query = name === 'recall' || name === 'trace' ? String(args.query || '').trim() : ''
  const caseQuery = name === 'recall' && query && args.cases === true
  const caseReadback = name === 'memory_read' && typeof args.id === 'string' && /^(?:case:|[a-f0-9]{32}:[st]:)/.test(args.id)
  const cases = caseQuery || caseReadback ? await import('../lib/memory-case-tools.mjs') : null
  const modules = method || cases ? null : await loadReaders()
  const cfg = loadCfg()
  if (!cfg.enabled || !inScope(cfg, cwd())) return text(JSON.stringify({ state: 'denied' }))
  if (method) return text(JSON.stringify(method.execute(args, { cwd: cwd() })))
  if (cases) {
    const source = cases.caseSource('zcode', HOME, cwd())
    if (caseQuery) return text(await cases.refreshCaseResult(source, query))
    const ref = args.id.startsWith('case:') ? args.id : 'case:' + args.id
    return text(cases.caseRead(source, ref, args.range))
  }

  const [{ Ledger }, { recallBlock, ledgerQuotes, traceBlock }, { mark }, { readBlob }] = modules
  function db() {
    if (!ledger) ledger = new Ledger(HOME).open()
    else ledger.syncTail()
    return ledger
  }
  if (name === 'recall') {
    if (!query && args.episode === undefined) return text('recall 需要 query 或 episode。', true)
    if (query && !Number.isInteger(args.episode) && !args.full && (args.passage || args.compact)) {
      return text(ledgerQuotes(db(), query, { passages: args.passage, recency: cfg.recency }))
    }
    const out = recallBlock(db(), {
      query,
      episode: Number.isInteger(args.episode) ? args.episode : null,
      full: Boolean(args.full),
      maxChars: cfg.recallMaxChars,
    })
    return text(out || '没找到。换个你当时会用的词再试，或者用 trace 核对原话。')
  }
  if (name === 'trace') {
    if (!query) return text('trace 需要 query。', true)
    const out = traceBlock(db(), query, { maxExamples: Number(args.max) || 3 })
    return text(out || '库里没有这句话。')
  }
  if (name === 'remember') {
    const body = String(args.text || '').trim()
    if (!body) return text('remember 需要 text。', true)
    const project = cwd()
    const rec = mark({ key: args.key || null, text: body, weight: Number(args.weight) || 1, ws: wsOf(project), wsName: wsNameOf(project) })
    return text(rec ? `记下了（${rec.id}）。` : '没记下。')
  }
  if (name === 'memory_stats') {
    const l = db()
    const s = l.stats()
    const ws = l.workspaces()
    const lines = [
      `目录：${s.dir}`,
      `记录 ${s.docs} 条（原话 ${s.traces} · 工具 ${s.acts}）· 段 ${s.episodes} · 笔记 ${s.marks} · 词 ${s.terms}`,
      `字节 ${s.bytes}`,
      ...(ws.length ? ['工作区：', ...ws.map((w) => `  · ${w.name}（${w.records} 条）${w.ws}`)] : []),
    ]
    return text(lines.join('\n'))
  }
  if (name === 'memory_read') {
    const id = String(args.id || '').trim()
    if (/^\d+$/.test(id)) {
      const rec = db().fullRecord(Number(id))
      if (rec && args.range !== undefined) return text(serializeRange(rec, id, args.range))
      return rec ? text(rec.text || '') : text('没有这一段。', true)
    }
    if (/^[a-f0-9]{64}$/.test(id)) {
      return text(readBlob(HOME, id).toString('utf8'))
    }
    return text('id 需要完整 case: 引用、行号或 64 位 sha256。', true)
  }
  return text('未知工具：' + name, true)
}
