import { existsSync, fstatSync, realpathSync, writeSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { CODEX_HOOK_TOOL, LIBRARY_TOOLS } from './mcp-tools.mjs'

// Authorization is scoped to the host process and its identity line. A tool's
// cwd or all_workspaces only narrows or widens the search within these grants.
async function authorizedDshStores(opts, sources) {
  const stores = new Set()
  const registry = opts.registryJSON ?? (opts.env ?? process.env).MEMORY_CASE_SOURCES
  if (!registry) return stores
  const { caseRegistry, resolveCaseAlias } = await import('../../dsh-memory/lib/memory-method-recall.mjs')
  const cwd = opts.cwd ?? process.cwd()
  const roots = new Set()
  for (const entry of Object.values(caseRegistry(registry))) {
    if (entry?.adapter !== 'dsh' || (entry.methods !== undefined && entry.methods !== false)) continue
    const grant = resolveCaseAlias(entry, cwd, opts.identityLine ?? null)
    if (!grant?.project) continue
    try {
      // Two registrations under the same Git root may belong to different identities.
      if (realpathSync.native(entry.fromProject) === realpathSync.native(cwd)) {
        roots.add(realpathSync.native(grant.root))
      }
    } catch { /* A missing registration grants no access. */ }
  }
  if (!roots.size) return stores
  for (const { source, filePath, storeKey, kind } of sources.discoverSources(opts)) {
    if (source !== 'dsh') continue
    try {
      const file = realpathSync.native(filePath)
      if (roots.has(path.dirname(file)) && path.basename(file) === kind + '.jsonl') stores.add(storeKey)
    } catch { /* The ledger can disappear between discovery and lookup. */ }
  }
  return stores
}

const noMatches = { empty: true, hint: '所选范围无匹配记录。停止检索，勿换词或跨库重试，直接依据当前源码独立判断。' }
const readHint = '停止检索，对照源码核实适用条件。只有实际沿用旧方案才填写其编号。条件不同、另选方案或仅据旧记录排除时，采用编号必须填 NONE，即使旧记录也支持该判断。'

function indexHint(cards) {
  let target = cards.length ? 'id' : 'ref'
  if (cards.length === 1) target = JSON.stringify(cards[0].id)
  return `仅为索引摘要。可能适用或拟采纳前须先调 library_read(${target}) 核对 L0 原文和适用条件；明确不适用可直接排除。`
}

async function openRuntime(opts) {
  const [config, catalog, cards, anchors, sync, reader, sources, shelves] = await Promise.all([
    import('./config.mjs'), import('./catalog/db.mjs'), import('./catalog/cards.mjs'),
    import('./catalog/anchors.mjs'), import('./catalog/sync.mjs'),
    import('./ledger/reader.mjs'), import('./ledger/sources.mjs'), import('./catalog/shelves.mjs'),
  ])
  const paths = config.resolvePaths(opts)
  const db = catalog.openLibraryDb(paths.dbPath, { busyTimeoutMs: config.loadConfig(opts).writeBusyTimeoutMs })
  try {
    cards.replayCardsLog(db, paths.cardsLogPath, opts)
  } catch (error) {
    db.close()
    throw error
  }

  function readEvidence(ref, dshStores) {
    const row = reader.readByRef(ref, opts)
    // A supersede or status event may carry another identity's recovery snapshot.
    if (row?.source === 'library') {
      const payload = row.raw.payload
      for (const snapshot of [payload?.base, payload?.card ?? payload]) {
        if (snapshot?.evidence_refs && !cards.canReadCard(db, snapshot, dshStores)) {
          throw new Error('归档来源未授权')
        }
      }
    }
    return row
  }

  function read(ref, dshStores) {
    if (!cards.canReadRef(db, ref, dshStores)) throw new Error('原始记录不可用或来源未授权')
    const row = readEvidence(ref, dshStores)
    if (!row) throw new Error('找不到原始记录 ' + ref)
    return { ...row, hint: readHint }
  }

  function readCard(id, dshStores) {
    const card = cards.getCard(db, id)
    if (!card || !cards.canReadCard(db, card, dshStores)) throw new Error('卡片不可用或来源未授权')
    const expected = cards.evidenceHashes(db, id)
    const evidence = card.evidence_refs.map(ref => {
      const row = readEvidence(ref, dshStores)
      if (!row) return { ref, missing: true }
      if (expected[ref] && expected[ref] !== cards.evidenceDigest(row.raw)) return { ref, changed: true }
      return row
    })
    if (evidence.some(row => row.changed || row.missing)) return { card, evidence }
    return { card: cards.recordCardOpened(db, id, paths), evidence, hint: readHint }
  }

  // One-shot CLI commands reuse this handler. Only the resident server opts in.
  const modelDir = opts.resident ? (opts.env ?? process.env).AGENT_MEMORY_ONNX_MODEL_DIR?.trim() : null
  let semantic
  const modelAvailable = () => modelDir && (opts.loadModel || existsSync(modelDir))
  async function getSemantic() {
    if (!modelAvailable()) {
      semantic = null
      return null
    }
    const { createSemanticChannel, semanticRows } = await import('./catalog/semantic.mjs')
    semantic ??= createSemanticChannel({ modelDir, loadModel: opts.loadModel })
    return { channel: semantic, semanticRows }
  }

  async function search(args, literal, dshStores) {
    const { query, cwd, source, kind, scope, shelf, limit = 8, all_workspaces: allWorkspaces } = args
    if (!query.trim()) throw new Error('请输入查询内容')
    const statuses = args.include_demoted === false ? ['active', 'draft'] : ['active', 'draft', 'demoted']
    const selection = { cwd, scope, kind, shelf, statuses, allWorkspaces }
    let scores
    if (!literal && modelDir) {
      const model = await getSemantic()
      if (model) {
        const visible = model.semanticRows(db, { ...selection, dshStores })
        scores = await model.channel.rank(db, query, visible)
        // Inference can outlive a DSH grant. Recheck before materializing any results.
        dshStores = await authorizedDshStores(opts, sources)
      }
    }
    const { wsHash } = config.workspaceInfo(cwd)
    // The L0 projection of cards.jsonl only stores the card ID in meta_json.
    // Resolve its owner for old and new databases alike, before applying limits.
    const filters = ["(l.store_key!='library:cards' OR owner.id IS NOT NULL)",
      "(l.source!='dsh' OR l.store_key IN (SELECT value FROM json_each(?)))"]
    const parameters = [JSON.stringify([...dshStores])]
    if (allWorkspaces !== true) {
      if (wsHash) {
        filters.push('coalesce(owner.ws_hash,l.ws_hash)=?')
        parameters.push(wsHash)
      } else if (cwd) {
        filters.push('0')
      } else {
        filters.push("coalesce(owner.ws_hash,l.ws_hash)='' AND coalesce(owner.ws_name,l.ws_name)=''")
      }
    }
    if (source) {
      filters.push('l.source=?')
      parameters.push(source)
    }
    if (shelf) {
      const { where, args } = cards.cardFilter(selection)
      const members = db.prepare(`SELECT c.id,c.source,c.evidence_json FROM cards c WHERE ${where}`).all(...args)
        .filter(row => cards.canReadCard(db, row, dshStores))
      filters.push('(owner.id IN (SELECT value FROM json_each(?)) OR l.ref IN (SELECT value FROM json_each(?)))')
      parameters.push(JSON.stringify(members.map(row => row.id)),
        JSON.stringify(members.flatMap(row => JSON.parse(row.evidence_json))))
    }
    const terms = literal ? query : cards.ftsQuery(query)
    const rows = []
    if (terms) {
      const from = literal ? 'current_chunks l' : 'l0_fts JOIN current_chunks l ON l.rowid=l0_fts.rowid'
      const predicate = literal ? 'instr(l.text,?)>0' : 'l0_fts MATCH ?'
      // Prefer the original evidence over an indexed copy of the card summary.
      const order = literal ? 'l.ts DESC, l.rowid DESC' : "l.store_key='library:cards', rank"
      const matches = db.prepare(`SELECT l.ref,l.source,l.workspace,l.who,l.ts,l.kind,l.text,
        coalesce(owner.ws_hash,l.ws_hash) AS ws_hash, coalesce(owner.ws_name,l.ws_name) AS ws_name
        FROM ${from} LEFT JOIN cards owner ON l.store_key='library:cards' AND owner.id=json_extract(l.meta_json,'$.cardId')
        WHERE ${predicate} AND ${filters.join(' AND ')} ORDER BY ${order}`)
      for (const row of matches.iterate(terms, ...parameters)) {
        if (row.source === 'library' && !cards.canReadRef(db, row.ref, dshStores)) continue
        if (!literal) row.text = Array.from(row.text).slice(0, 240).join('')
        rows.push(row)
        if (rows.length === limit) break
      }
    }
    if (literal) return rows.length ? { matches: rows } : { matches: [], ...noMatches }
    const candidates = cards.searchCards(db, {
      ...selection, anchors: anchors.extractAnchorsFromText(query, { cwd }), text: query,
      dshStores, evidenceRefs: rows.map(row => row.ref), semantic: scores,
    })
    // A paraphrase can add a candidate but cannot outweigh an exact anchor on its own.
    const score = row => row.anchor + row.fts + 0.35 * (row.semantic ?? 0)
    candidates.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id))
    const recall = candidates.slice(0, limit).map(({ id }) => cards.getCard(db, id))
    const guidance = recall.length || rows.length ? { hint: indexHint(recall) } : noMatches
    return { cards: recall, chunks: rows, ...guidance }
  }

  // A busy projection can wait for the next refresh without failing a durable archive.
  function refreshIfDue() {
    try {
      return shelves.refreshShelves(db).refreshed
    } catch (error) {
      opts.onError?.(error)
      return false
    }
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
      shelves: db.prepare('SELECT count(*) AS n FROM shelves').get().n,
      onnx: Boolean(semantic?.enabled && modelAvailable()), autoInjections7d: log.n, openRate7d: log.rate,
    }
  }

  return {
    close: () => db.close(),
    async call(name, args) {
      const dshStores = await authorizedDshStores(opts, sources)
      if (name === 'library_read') {
        if (Boolean(args.id) === Boolean(args.ref)) throw new Error('请提供一个卡片 id 或物理 ref')
        const key = args.id || args.ref
        return key.startsWith('C-') ? readCard(key, dshStores) : read(key, dshStores)
      }
      if (name === 'library_archive' || name === 'library_remember') {
        const input = name === 'library_archive' ? args : {
          ...args, kind: 'decision', title: args.title || args.text, summary: args.text,
        }
        if (input.evidence_refs?.some(ref => !cards.canReadRef(db, ref, dshStores))) {
          throw new Error('原始记录不可用或来源未授权')
        }
        const saved = cards.archiveCard(db, paths.cardsLogPath, { ...input, source: opts.agent ?? 'mcp' }, { ...opts, dshStores })
        if (refreshIfDue()) saved.card = cards.getCard(db, saved.card.id)
        if (name === 'library_archive' && modelDir) {
          const model = await getSemantic()
          if (model) await model.channel.index(db, [saved.card])
          const grants = await authorizedDshStores(opts, sources)
          if (!cards.canReadCard(db, saved.card, grants)) throw new Error('归档来源未授权')
        }
        return saved
      }
      sync.syncSources(db, opts)
      if (name === 'library_shelves') {
        shelves.refreshShelves(db, { force: true })
        return { shelves: shelves.listShelves(db, { ...args, allWorkspaces: args.all_workspaces, limit: args.limit ?? 20 }) }
      }
      if (name === 'library_stats' || name === 'library_recall') refreshIfDue()
      if (name === 'library_stats') return stats()
      return search(args, name === 'library_trace', dshStores)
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
    if (!runtime && name === 'library_shelves') {
      const { resolvePaths } = await import('./config.mjs')
      if (!existsSync(resolvePaths(opts).libraryDir)) {
        const { discoverSources } = await import('./ledger/sources.mjs')
        if (!discoverSources(opts).length) return { shelves: [] }
      }
    }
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
    resident: true,
    agent: flag > 0 ? process.argv[flag + 1] : undefined,
    codexHooks: process.argv.includes('--codex-hooks'),
    codexDispatch: process.argv.includes('--codex-dispatch'),
  })
  async function respond(msg) {
    const reply = await handler.handleMessage(msg)
    if (!reply) return
    const buf = Buffer.from(JSON.stringify(reply) + '\n')
    let sent = 0
    while (sent < buf.length) sent += writeSync(1, buf, sent, buf.length - sent)
  }
  const separateHooks = process.env.AGENT_MEMORY_ONNX_MODEL_DIR?.trim() &&
    (process.argv.includes('--codex-dispatch') || process.argv.includes('--codex-hooks'))
  let pending = Promise.resolve()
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
      const tool = msg?.params?.name
      if (separateHooks && msg?.method === 'tools/call' && tool !== 'dispatch' && tool !== CODEX_HOOK_TOOL.name) {
        // Keep ordinary calls ordered without holding a hook behind asynchronous inference.
        pending = pending.then(() => respond(msg))
      } else {
        await respond(msg)
      }
      if (first && isWindowsProbe(msg)) process.exit(0)
      first = false
    }
  } finally {
    await pending.finally(() => handler.close())
  }
}

if (import.meta.main) await serve()
