import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolvePaths } from './config.mjs'
import { createMcpHandler } from './mcp-server.mjs'
import { LIBRARY_TOOLS } from './mcp-tools.mjs'
import { openLibraryDb } from './catalog/db.mjs'
import { recordCardDemoted } from './catalog/cards.mjs'

function sandbox() {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'library-'))
  const opts = { repoRoot: temp.path, env: {}, includeLegacy: false }
  function write(name, rows, append = false) {
    const file = path.join(temp.path, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const data = rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n'
    fs.writeFileSync(file, data, { flag: append ? 'a' : 'w' })
    return file
  }
  return { ...resolvePaths(opts), opts, write, [Symbol.dispose]: () => temp.remove() }
}

function rpc(method, params = {}, id = 42) {
  return { jsonrpc: '2.0', id, method, params }
}

async function call(handler, name, args = {}) {
  const reply = await handler.handleMessage(rpc('tools/call', { name, arguments: args }))
  assert.equal(reply.result.isError, undefined, reply.result.content[0].text)
  return JSON.parse(reply.result.content[0].text)
}

test('handshake is lazy, notification-safe and only lists library tools', async () => {
  using box = sandbox()
  const handler = createMcpHandler(box.opts)
  try {
    const init = await handler.handleMessage(rpc('initialize', { protocolVersion: '2025-11-25' }, 0))
    assert.equal(init.id, 0)
    assert.equal(init.result.serverInfo.name, 'agent-memory-library')
    assert.equal(init.result.protocolVersion, '2025-11-25')
    assert.equal(await handler.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
    assert.deepEqual((await handler.handleMessage(rpc('ping'))).result, {})
    const tools = (await handler.handleMessage(rpc('tools/list'))).result.tools
    assert.deepEqual(tools, LIBRARY_TOOLS)
    assert.equal(tools.find(t => t.name === 'library_read').description,
      '收到 [记忆索书单 #C-...] 且可能适用时，作答前必先用 id 调本工具核对 L0 原文与参数/边界；也支持用 ref 精确读原文。')
    assert.doesNotMatch(tools.find(t => t.name === 'library_recall').description, /采用或排除前须/)
    assert.deepEqual(tools.map(t => t.name).sort(), ['archive', 'read', 'recall', 'remember', 'shelves', 'stats', 'trace'].map(s => 'library_' + s))
    assert.ok(tools.every(t => t.inputSchema.type === 'object'))
    assert.equal((await handler.handleMessage(rpc('server/discover'))).error.code, -32601)
    assert.equal((await handler.handleMessage(rpc('tools/call', { name: 'memory_method_read' }))).error.code, -32602)
    assert.deepEqual((await call(handler, 'library_shelves')).shelves, [])
    assert.equal(fs.existsSync(box.libraryDir), false)
  } finally {
    handler.close()
  }
})

test('stdio CLI answers separate JSON lines with no database import or legacy tools during discovery', () => {
  using box = sandbox()
  const input = [rpc('initialize'), rpc('tools/list'), rpc('ping')].map(item => JSON.stringify(item)).join('\n')
  const child = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mcp-server.mjs'), '--agent', 'zcode'], {
    input: input + '\n', encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_HOME: box.repoRoot }, timeout: 5000,
  })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stderr, '')
  const replies = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(replies.length, 3)
  assert.equal(replies[0].result.serverInfo.name, 'agent-memory-library')
  assert.equal(replies[1].result.tools.length, 7)
  assert.deepEqual(replies[2].result, {})
  assert.equal(fs.existsSync(box.libraryDir), false)
})

test('exact literal trace, evidence readback, L2 scope filters and L1 fallback share the same source', async () => {
  using box = sandbox()
  const cwd = 'E:/one/adapter'
  const text = '导出规则 export_id-v2 + "OR" : 原始字面，校验。'
  const file = box.write('custom/stream.jsonl', [{ who: 'user', workspace: cwd, ts: 345, text, tags: ['raw'] }])
  const original = fs.readFileSync(file)
  const handler = createMcpHandler({ ...box.opts, agent: 'codex' })
  try {
    const first = await call(handler, 'library_trace', { query: 'export_id-v2 + "OR"', cwd })
    assert.equal(first.matches[0].ref, 'custom:1')
    assert.equal(first.matches[0].who, 'user')
    assert.equal(first.matches[0].ts, 345)
    assert.equal((await call(handler, 'library_trace', { query: 'EXPORT_ID-v2', cwd })).matches.length, 0)
    const archived = await call(handler, 'library_archive', {
      title: '复核', summary: '导出规则要求原文。', kind: 'playbook', cwd, evidence_refs: ['custom:1'],
      anchors: { file: ['src/export.mjs'] },
    })
    const recalled = await call(handler, 'library_recall', { query: '导出规则', cwd, kind: 'playbook' })
    assert.equal(recalled.cards[0].id, archived.card.id)
    assert.equal(recalled.chunks[0].ref, 'custom:1')
    for (const filters of [{ cwd: 'D:/two/adapter' }, { scope: 'global' }, { kind: 'decision' }]) {
      assert.deepEqual((await call(handler, 'library_recall', { query: 'src/export.mjs', cwd, ...filters })).cards, [])
    }
    const read = await call(handler, 'library_read', { id: archived.card.id })
    assert.deepEqual(read.evidence[0].raw.tags, ['raw'])
    assert.equal(read.card.opened_count, 1)
    assert.equal((await call(handler, 'library_read', { ref: 'custom:1' })).raw.text, text)
    const stats = await call(handler, 'library_stats')
    assert.ok(stats.sources.some(item => item.storeKey === 'custom:stream'))
    assert.equal(stats.mode, 'shadow')
    assert.equal(stats.cards, 1)
    assert.equal(stats.onnx, false)
    assert.deepEqual(fs.readFileSync(file), original)
  } finally {
    handler.close()
  }
})

test('first recall from a new MCP client can read an up-to-date catalog while a writer is busy', async () => {
  using box = sandbox()
  box.opts.env.AGENT_MEMORY_WRITE_BUSY_TIMEOUT_MS = '1'
  const query = 'ReadyToRead'
  const seed = createMcpHandler(box.opts)
  try {
    await call(seed, 'library_remember', { text: query })
  } finally {
    seed.close()
  }
  const prime = createMcpHandler(box.opts)
  try {
    await call(prime, 'library_stats')
  } finally {
    prime.close()
  }
  using writer = openLibraryDb(box.dbPath)
  const reader = createMcpHandler(box.opts)
  writer.exec('BEGIN IMMEDIATE')
  try {
    assert.equal((await call(reader, 'library_recall', { query })).cards[0].summary, query)
    assert.equal((await call(reader, 'library_trace', { query })).matches[0].text, query)
  } finally {
    writer.exec('ROLLBACK')
    reader.close()
  }
})

test('an excerpt links to a readable card even when only the original contains the term', async () => {
  using box = sandbox()
  const cwd = 'E:/live/example'
  const query = 'proofOnlyTerm'
  box.write('client/stream.jsonl', [{ workspace: cwd, text: query }])
  const handler = createMcpHandler(box.opts)
  try {
    const ref = 'client:1'
    const params = { query, cwd }
    const excerpt = await call(handler, 'library_recall', params)
    assert.equal(excerpt.chunks[0].ref, ref)
    assert.equal(excerpt.hint, '仅为索引摘要。可能适用或拟采纳前须先调 library_read(ref) 核对 L0 原文和适用条件；明确不适用可直接排除。')
    const archive = project => call(handler, 'library_archive', {
      cwd: project, scope: 'workspace', title: 'procedure', kind: 'playbook',
      summary: 'Confirm the version before applying.', evidence_refs: [ref],
    })
    const foreign = await archive('C:/old/example')
    const local = await archive(cwd)
    const recall = await call(handler, 'library_recall', params)
    assert.deepEqual(recall.cards.map(c => c.id), [local.card.id])
    assert.equal(recall.hint, `仅为索引摘要。可能适用或拟采纳前须先调 library_read("${local.card.id}") 核对 L0 原文和适用条件；明确不适用可直接排除。`)
    assert.ok(!JSON.stringify(recall).includes(foreign.card.id))
    assert.deepEqual((await call(handler, 'library_recall', { ...params, kind: 'decision' })).cards, [])
    for (const args of [{ id: local.card.id }, { ref }]) {
      const result = await call(handler, 'library_read', args)
      assert.match(result.hint, /排除.*采用编号.*NONE/)
    }
  } finally {
    handler.close()
  }
})

test('recall and trace require exact workspace identity unless explicitly searching all workspaces', async () => {
  using box = sandbox()
  const cwd = 'E:/main/project'
  const old = 'C:/old/project'
  const query = 'BoundaryTerm'
  box.write('client/stream.jsonl', [cwd, old, 'project', ''].map((workspace, i) => ({
    workspace, who: 'user', ts: i + 1, text: query + ' evidence ' + i,
  })))
  const handler = createMcpHandler(box.opts)
  try {
    for (const [index, workspace] of [cwd, old, 'project', ''].entries()) {
      await call(handler, 'library_archive', {
        kind: 'playbook', title: 'case ' + index, summary: query + ' summary ' + index,
        cwd: workspace, scope: workspace ? 'workspace' : 'global', anchors: { file: ['src/example.mjs'] },
      })
    }
    for (const [args, expected, originals] of [
      [{ cwd }, [0, 3], [1]],
      [{ cwd: old }, [1, 3], [2]],
      [{ cwd: 'F:/new/project' }, [3], []],
      [{}, [3], [4]],
      [{ cwd: 'project', all_workspaces: false }, [3], []],
      [{ cwd, all_workspaces: true }, [0, 1, 2, 3], [1, 2, 3, 4]],
      [{ all_workspaces: true }, [0, 1, 2, 3], [1, 2, 3, 4]],
    ]) {
      const params = { query, ...args, limit: 20 }
      const recall = await call(handler, 'library_recall', params)
      assert.deepEqual(recall.cards.map(card => Number(card.title.at(-1))).sort(), expected)
      assert.match(recall.hint, /索引摘要.*可能适用或拟采纳.*library_read.*明确不适用可直接排除/)
      if (expected.length > 1) assert.ok(recall.hint.includes('library_read(id)'))
      const trace = await call(handler, 'library_trace', params)
      for (const rows of [recall.chunks, trace.matches]) {
        assert.deepEqual(rows.filter(r => r.source === 'client').map(r => r.ref).sort(), originals.map(i => 'client:' + i))
        for (const row of rows.filter(r => r.source === 'library')) {
          const index = Number(row.text.at(-1))
          assert.ok(expected.includes(index), 'unexpected card log in raw results: ' + row.text)
          if (index !== 3) assert.equal(row.ws_name, 'project')
        }
        if (args.all_workspaces) {
          assert.ok(rows.some(row => row.workspace === old && row.ws_hash))
          assert.ok(rows.some(row => row.workspace === 'project' && !row.ws_hash))
        }
      }
    }
    for (const name of ['library_trace', 'library_recall']) {
      const miss = await call(handler, name, { query: 'nonesuch555', cwd })
      assert.equal(miss.empty, true)
      assert.match(miss.hint, /源码/)
      assert.match(miss.hint, /重试|换词/)
      const bad = await handler.handleMessage(rpc('tools/call', { name, arguments: { query, all_workspaces: 'true' } }))
      assert.equal(bad.result.isError, true)
    }
  } finally {
    handler.close()
  }
})

test('DSH grants bind caller directory, line and physical ledger, with immediate revocation on every read path', async () => {
  using box = sandbox()
  const cwd = path.join(box.repoRoot, 'one', 'project')
  const sibling = path.join(box.repoRoot, 'two', 'project')
  for (const dir of [cwd, sibling, path.join(box.repoRoot, '.git')]) fs.mkdirSync(dir, { recursive: true })
  const query = 'LineBoundEvidence'
  const root = path.join(box.repoRoot, 'dsh', 'line-a')
  box.write('dsh/line-a/stream.jsonl', [{ text: query, workspace: cwd }])
  box.write('dsh/line-a/tools.jsonl', [{ text: query, workspace: cwd }])
  box.write('dsh/line-b/stream.jsonl', [{ text: query + ' forbidden', workspace: cwd, ts: 500 }])
  const handler = createMcpHandler({ ...box.opts, cwd, identityLine: 'dev' })
  const grant = { adapter: 'dsh', root, project: cwd, fromProject: cwd, fromLine: 'dev' }
  const setGrant = entry => { box.opts.env.MEMORY_CASE_SOURCES = JSON.stringify({ source: entry }) }
  const ref = 'dsh:line-a:1'
  const toolsRef = 'dsh:line-a:tools:1'
  const params = { query, all_workspaces: true, cwd }
  const denied = async args => {
    const result = await handler.handleMessage(rpc('tools/call', { name: 'library_read', arguments: args }))
    assert.equal(result.result.isError, true)
    assert.ok(!JSON.stringify(result).includes(query))
  }
  try {
    for (const entry of [undefined, { ...grant, fromLine: 'other' }, { ...grant, fromProject: sibling },
      { ...grant, methods: true }, { ...grant, root: path.dirname(root) }]) {
      setGrant(entry)
      await denied({ ref })
      assert.deepEqual((await call(handler, 'library_trace', params)).matches, [])
      assert.deepEqual((await call(handler, 'library_recall', params)).chunks, [])
    }
    setGrant(grant)
    const archive = await call(handler, 'library_archive', {
      title: query, summary: query + ' summary', kind: 'decision', evidence_refs: [ref, toolsRef],
    })
    const id = archive.card.id
    assert.equal((await call(handler, 'library_read', { id })).evidence.length, 2)
    assert.equal((await call(handler, 'library_read', { ref: toolsRef })).text, query)
    assert.equal((await call(handler, 'library_recall', params)).cards[0].id, id)
    const trace = await call(handler, 'library_trace', { ...params, source: 'dsh' })
    assert.deepEqual(trace.matches.map(row => row.ref).sort(), [ref, toolsRef])
    await denied({ ref: 'dsh:line-b:1' })
    setGrant(undefined)
    await denied({ id })
    await denied({ ref })
    await denied({ ref: toolsRef })
    await denied({ ref: archive.logRef })
    assert.equal((await call(handler, 'library_recall', params)).empty, true)
    assert.equal((await call(handler, 'library_trace', params)).empty, true)
    using db = openLibraryDb(box.dbPath)
    assert.equal(db.prepare('SELECT opened_count FROM cards WHERE id=?').get(id).opened_count, 1)
  } finally {
    handler.close()
  }
})

test('revoking a DSH ledger also protects retry results, superseded snapshots and root-level refs', async () => {
  using box = sandbox()
  const cwd = box.repoRoot
  const root = path.join(cwd, 'dsh')
  const secret = 'identityBoundDecision'
  box.write('dsh/stream.jsonl', [{ text: secret, kind: 'decision', workspace: cwd }])
  const grant = { adapter: 'dsh', root, project: cwd, fromProject: cwd, methods: false }
  box.opts.env.MEMORY_CASE_SOURCES = JSON.stringify({ source: grant })
  const handler = createMcpHandler({ ...box.opts, cwd })
  const input = { kind: 'decision', title: 'new', summary: 'new decision' }
  try {
    const { cards } = await call(handler, 'library_recall', { cwd, query: secret })
    assert.equal(cards.length, 1)
    const replacement = await call(handler, 'library_archive', {
      ...input, cwd, scope: 'workspace', supersedes: cards[0].id,
    })
    const original = await call(handler, 'library_read', { ref: replacement.logRef })
    assert.equal(original.raw.payload.base.summary, secret)
    await call(handler, 'library_archive', {
      ...input, title: secret, eventId: 'once', evidence_refs: ['dsh:1'],
    })
    delete box.opts.env.MEMORY_CASE_SOURCES
    for (const [name, args] of [
      ['library_read', { ref: 'dsh:1' }],
      ['library_read', { ref: replacement.logRef }],
      ['library_read', { id: replacement.card.id }],
      ['library_archive', { ...input, eventId: 'once' }],
      ['library_archive', input],
    ]) {
      const reply = await handler.handleMessage(rpc('tools/call', { name, arguments: args }))
      assert.equal(reply.result.isError, true, name + ' unexpectedly allowed')
      assert.ok(!JSON.stringify(reply).includes(secret))
    }
  } finally {
    handler.close()
  }
})

test('remember binds its declaration, read restores demoted cards and credits only the latest auto exposure', async () => {
  using box = sandbox()
  const handler = createMcpHandler(box.opts)
  try {
    const result = await call(handler, 'library_remember', { text: '只在确认后更新测试索引' })
    assert.equal(result.card.kind, 'decision')
    const id = result.card.id
    using db = openLibraryDb(box.dbPath)
    const log = db.prepare(`INSERT INTO injection_log(ts,mode,adapter,sid,trigger,card_id,hit_channel,score)
      VALUES(?,?,'codex','s','T1_prompt',?,'anchor',1)`)
    for (const mode of ['auto', 'auto', 'shadow']) log.run(Date.now(), mode, id)
    recordCardDemoted(db, id, box)
    const query = { query: '测试索引' }
    assert.equal((await call(handler, 'library_recall', query)).cards[0].status, 'demoted')
    assert.deepEqual((await call(handler, 'library_recall', { ...query, include_demoted: false })).cards, [])
    const read = await call(handler, 'library_read', { id })
    assert.equal(read.evidence[0].raw.cardId, id)
    assert.equal(read.card.status, 'active')
    assert.deepEqual(db.prepare('SELECT opened FROM injection_log ORDER BY id').all().map(r => r.opened), [0, 1, 0])
    assert.equal((await call(handler, 'library_stats')).openRate7d, 0.5)
    const fail = await handler.handleMessage(rpc('tools/call', { name: 'library_read', arguments: { id: 'missing' } }))
    assert.equal(fail.result.isError, true)
  } finally {
    handler.close()
  }
})

test('Windows ZCode discovery exits only for the first matching NUL probe', { skip: process.platform !== 'win32' }, async () => {
  using box = sandbox()
  const probe = rpc('server/discover', { _meta: {
    'io.modelcontextprotocol/clientInfo': { name: 'zcode' },
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  } }, 'server-discover-probe-1')
  const proc = spawn(process.execPath, [path.join(import.meta.dirname, 'mcp-server.mjs')], {
    env: { ...process.env, AGENT_MEMORY_HOME: box.repoRoot, ZCODE_PLUGIN_ROOT: box.repoRoot },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 5000,
  })
  const output = []
  proc.stdout.on('data', chunk => output.push(chunk))
  proc.stdin.write(JSON.stringify(probe) + '\n')
  const [code] = await once(proc, 'close')
  assert.equal(code, 0)
  assert.equal(JSON.parse(Buffer.concat(output)).error.code, -32601)
  const input = [rpc('ping'), probe, rpc('ping')].map(r => JSON.stringify(r)).join('\n')
  const normal = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mcp-server.mjs')], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 5000,
    env: { ...process.env, AGENT_MEMORY_HOME: box.repoRoot, ZCODE_PLUGIN_ROOT: box.repoRoot },
  })
  assert.equal(normal.status, 0)
  assert.equal(normal.stdout.trim().split(/\r?\n/).length, 3)
})

test('explicit archive readback flags a replaced reference instead of attaching unrelated text', async () => {
  using box = sandbox()
  const handler = createMcpHandler(box.opts)
  try {
    box.write('client/stream.jsonl', [{ text: 'old' }])
    const archive = await call(handler, 'library_archive', {
      title: '旧卡片', summary: '保留旧卡片证据', evidence_refs: ['client:1'], kind: 'decision',
    })
    box.write('client/stream.jsonl', [{ text: 'replacement' }])
    const read = await call(handler, 'library_read', { id: archive.card.id })
    assert.deepEqual(read.evidence, [{ ref: 'client:1', changed: true }])
    assert.equal((await call(handler, 'library_read', { ref: 'client:1' })).text, 'replacement')
  } finally {
    handler.close()
  }
})

test('live replacement hides unverified rows from trace and recall while a short rebuild is in flight', async () => {
  using box = sandbox()
  const file = 'agent/stream.jsonl'
  box.write(file, Array.from({ length: 64 }, (_, i) => ({ text: 'discardedSignal' + i, kind: 'decision' })))
  const handler = createMcpHandler(box.opts)
  try {
    assert.equal((await call(handler, 'library_stats')).chunks, 64)
    fs.writeFileSync(box.configPath, JSON.stringify({ stopSyncMaxRows: 1 }))
    box.write(file, Array.from({ length: 5 }, (_, i) => ({ text: 'newSignal' + i, kind: 'decision' })))
    const query = { query: 'discardedSignal63' }
    assert.deepEqual((await call(handler, 'library_trace', query)).matches, [])
    const missing = await call(handler, 'library_recall', query)
    assert.deepEqual(missing.cards, [])
    assert.deepEqual(missing.chunks, [])
    assert.equal(missing.empty, true)
    assert.equal((await call(handler, 'library_trace', { query: 'newSignal0' })).matches.length, 1)
  } finally {
    handler.close()
  }
})
