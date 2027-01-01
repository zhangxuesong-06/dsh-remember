import { fstatSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { CODEX_HOOK_TOOL, LIBRARY_TOOLS } from './mcp-tools.mjs'

async function openRuntime(opts) {
  const [config, catalog, cards, anchors, sync, reader, sources] = await Promise.all([
    import('./config.mjs'), import('./catalog/db.mjs'), import('./catalog/cards.mjs'),
    import('./catalog/anchors.mjs'), import('./catalog/sync.mjs'),
    import('./ledger/reader.mjs'), import('./ledger/sources.mjs'),
  ])
  const paths = config.resolvePaths(opts)
  const db = catalog.openLibraryDb(paths.dbPath, { busyTimeoutMs: config.loadConfig(opts).writeBusyTimeoutMs })
  try {
    cards.replayCardsLog(db, paths.cardsLogPath, opts)
  } catch (error) {
    db.close()
    throw error
  }

  function read(ref) {
    const row = reader.readByRef(ref, opts)
    if (!row) throw new Error('找不到原始记录 ' + ref)
    return row
  }

  function readCard(id) {
    const card = cards.getCard(db, id)
    if (!card) throw new Error('找不到卡片 ' + id)
    const expected = cards.evidenceHashes(db, id)
    const evidence = card.evidence_refs.map(ref => {
      const row = reader.readByRef(ref, opts)
      if (!row) return { ref, missing: true }
      if (expected[ref] && expected[ref] !== cards.evidenceDigest(row.raw)) return { ref, changed: true }
      return row
    })
    if (evidence.some(row => row.changed || row.missing)) return { card, evidence }
    return { card: cards.recordCardOpened(db, id, paths), evidence }
  }

  function search(args, literal) {
    const { query, cwd, source, kind, scope, shelf, limit = 8 } = args
    if (!query.trim()) throw new Error('请输入查询内容')
    const { wsHash, wsName } = config.workspaceInfo(cwd)
    const filters = []
    const parameters = []
    if (cwd) {
      filters.push("((l.ws_hash!='' AND l.ws_hash=?) OR (l.ws_hash='' AND l.ws_name!='' AND l.ws_name=?))")
      parameters.push(wsHash, wsName)
    }
    if (source) {
      filters.push('l.source=?')
      parameters.push(source)
    }
    const extra = filters.length ? ' AND ' + filters.join(' AND ') : ''
    const columns = 'l.ref,l.source,l.workspace,l.who,l.ts,l.kind,l.text'
    if (literal) {
      const matches = db.prepare(`SELECT ${columns} FROM current_chunks l
        WHERE instr(l.text,?)>0 ${extra} ORDER BY l.ts DESC, l.rowid DESC LIMIT ?`)
        .all(query, ...parameters, limit)
      return { matches }
    }
    const statuses = args.include_demoted === false ? ['active', 'draft'] : ['active', 'draft', 'demoted']
    const candidates = cards.searchCards(db, {
      anchors: anchors.extractAnchorsFromText(query, { cwd }), text: query, cwd, scope, kind, shelf, statuses,
    })
    candidates.sort((a, b) => b.anchor + b.fts - a.anchor - a.fts || a.id.localeCompare(b.id))
    const recall = candidates.slice(0, limit).map(({ id }) => cards.getCard(db, id))
    const terms = cards.ftsQuery(query)
    const chunks = terms ? db.prepare(`SELECT ${columns} FROM l0_fts JOIN current_chunks l ON l.rowid=l0_fts.rowid
      WHERE l0_fts MATCH ? ${extra} ORDER BY rank LIMIT ?`).all(terms, ...parameters, limit) : []
    return { cards: recall, chunks: chunks.map(row => ({ ...row, text: Array.from(row.text).slice(0, 240).join('') })) }
  }

  function stats() {
    const since = Date.now() - 7 * 86400000
    const log = db.prepare(`SELECT count(*) AS n, coalesce(avg(opened),0) AS rate
      FROM injection_log WHERE mode='auto' AND ts>=?`).get(since)
    const stores = sources.discoverSources(opts).map(({ storeKey, source, kind }) => ({ storeKey, source, kind }))
    return {
      sources: stores, mode: config.loadConfig(opts).mode,
      chunks: db.prepare('SELECT count(*) AS n FROM current_chunks').get().n,
      cards: db.prepare('SELECT count(*) AS n FROM cards').get().n,
      shelves: 0, onnx: false, autoInjections7d: log.n, openRate7d: log.rate,
    }
  }

  return {
    close: () => db.close(),
    call(name, args) {
      if (name === 'library_read') {
        if (Boolean(args.id) === Boolean(args.ref)) throw new Error('请提供一个卡片 id 或物理 ref')
        const key = args.id || args.ref
        return key.startsWith('C-') ? readCard(key) : read(key)
      }
      if (name === 'library_archive' || name === 'library_remember') {
        const input = name === 'library_archive' ? args : {
          ...args, kind: 'decision', title: args.title || args.text, summary: args.text,
        }
        return cards.archiveCard(db, paths.cardsLogPath, { ...input, source: opts.agent ?? 'mcp' }, opts)
      }
      sync.syncSources(db, opts)
      if (name === 'library_stats') return stats()
      return search(args, name === 'library_trace')
    },
  }
}

function validate(schema, value) {
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (schema.type === 'integer') {
    if (!Number.isInteger(value) || value < schema.minimum || value > schema.maximum) throw new Error('Invalid limit')
  } else if (!types.includes(actual) || (schema.enum && !schema.enum.includes(value))) {
    throw new Error('Invalid tool argument')
  }
  if (schema.items) for (const item of value) validate(schema.items, item)
  if (!schema.properties) return
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key)) throw new Error('Missing argument ' + key)
  }
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('Unexpected argument ' + key)
    validate(schema.properties[key], item)
  }
}

export function createMcpHandler(opts = {}) {
  const codexDispatch = opts.codexDispatch === true
  const tools = opts.codexHooks && !codexDispatch ? [...LIBRARY_TOOLS, CODEX_HOOK_TOOL] : LIBRARY_TOOLS
  let runtime, loading, codexServer
  async function invoke(name, args) {
    if (name === 'library_shelves') return { shelves: [], message: '书架将在 P5 接通。' }
    if (name === CODEX_HOOK_TOOL.name) {
      const { handleHookEvent } = await import('./hook-core.mjs')
      return handleHookEvent({ ...args.event, adapter: 'codex' }, opts)
    }
    if (!runtime) {
      loading ??= openRuntime(opts)
      try { runtime = await loading } finally { loading = null }
    }
    return runtime.call(name, args)
  }
  async function handleMessage(message) {
    const { id, method, params = {} } = message ?? {}
    const reply = result => ({ jsonrpc: '2.0', id, result })
    const fail = (code, detail) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: detail } })
    if (typeof method !== 'string') return fail(-32600, 'Invalid request')
    if (id === undefined || method.startsWith('notifications/')) return null
    switch (method) {
      case 'initialize': return reply({
        protocolVersion: params?.protocolVersion || '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'agent-memory-library', version: '0.1.0' },
      })
      case 'ping': return reply({})
      case 'tools/list': return reply({ tools })
      case 'resources/list': return reply({ resources: [] })
      case 'prompts/list': return reply({ prompts: [] })
      case 'tools/call': {
        // Forward the raw request so the hidden hook validates threadId against session_id.
        if (codexDispatch && params?.name === 'dispatch') {
          if (!codexServer) {
            const { createCodexStdioServer } = await import('./adapters/codex.mjs')
            codexServer = createCodexStdioServer(opts)
          }
          return codexServer.handleMessage(message)
        }
        const tool = tools.find(t => t.name === params?.name)
        if (!tool) return fail(-32602, 'Unknown tool')
        const args = params.arguments ?? {}
        try {
          validate(tool.inputSchema, args)
          const data = await invoke(tool.name, args)
          return reply({ content: [{ type: 'text', text: JSON.stringify(data) }] })
        } catch (error) {
          return reply({ isError: true, content: [{ type: 'text', text: error.message }] })
        }
      }
      default: return fail(-32601, 'Method not found: ' + method)
    }
  }
  return { handleMessage, close() { runtime?.close(); runtime = null } }
}

function isWindowsProbe(msg) {
  const meta = msg?.params?._meta
  if (process.platform !== 'win32' || !process.env.ZCODE_PLUGIN_ROOT || process.stderr.isTTY ||
      msg?.method !== 'server/discover' || msg.id !== 'server-discover-probe-1' ||
      meta?.['io.modelcontextprotocol/clientInfo']?.name !== 'zcode' ||
      meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') return false
  try { return fstatSync(2).isCharacterDevice() } catch { return false }
}

async function serve() {
  const flag = process.argv.indexOf('--agent')
  const handler = createMcpHandler({
    agent: flag > 0 ? process.argv[flag + 1] : undefined,
    codexHooks: process.argv.includes('--codex-hooks'),
    codexDispatch: process.argv.includes('--codex-dispatch'),
  })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let first = true
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch {
        writeSync(1, '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n')
        continue
      }
      const reply = await handler.handleMessage(msg)
      if (reply) {
        const buf = Buffer.from(JSON.stringify(reply) + '\n')
        let sent = 0
        while (sent < buf.length) sent += writeSync(1, buf, sent, buf.length - sent)
      }
      if (first && isWindowsProbe(msg)) process.exit(0)
      first = false
    }
  } finally {
    handler.close()
  }
}

if (import.meta.main) await serve()
