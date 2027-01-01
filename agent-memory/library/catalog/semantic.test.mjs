import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createMcpHandler } from '../mcp-server.mjs'
import { resolvePaths } from '../config.mjs'
import { archiveCard } from './cards.mjs'
import { openLibraryDb } from './db.mjs'
import { createSemanticChannel, vectorizeCards } from './semantic.mjs'

const modelDir = path.join(os.tmpdir(), 'synthetic-q8')

function seed(db) {
  const insert = db.prepare(`INSERT INTO cards(id,kind,status,origin,title,summary,evidence_json,created_ts,updated_ts)
    VALUES(?,'decision',?,'agent_archived',?,'note','[]',1,1)`)
  insert.run('C-a', 'active', 'alpha')
  insert.run('C-b', 'draft', 'beta')
  insert.run('C-c', 'superseded', 'retired')
  insert.run('C-d', 'active', 'stale')
  insert.run('C-e', 'archived', 'hidden')
  insert.run('C-f', 'active', 'restricted')
  db.prepare("UPDATE cards SET evidence_json=? WHERE id='C-f'").run(JSON.stringify(['dsh:private:stream:1']))
  db.exec("INSERT INTO card_evidence VALUES('C-d','test:1','old',1)")
  return db.prepare("SELECT * FROM cards WHERE id IN ('C-a','C-b') ORDER BY id").all()
}

function fake(fingerprint = 'fixture') {
  const inputs = []
  const model = {
    fingerprint, dimension: 2, threshold: 0.75,
    async embed(texts) {
      inputs.push(...texts)
      return texts.map(text => text.includes('alpha') ? [3, 4] : [0, -2])
    },
  }
  return { model, inputs, loadModel: async () => model, modelDir }
}

test('semantic: unconfigured, absent and broken models stay silent and leave the cache empty', async () => {
  using db = openLibraryDb(':memory:')
  const rows = seed(db)
  let loads = 0
  const loadModel = () => { loads++ }
  assert.deepEqual(await vectorizeCards(db, { env: {}, loadModel }), { enabled: false, indexed: 0 })
  assert.equal(loads, 0)
  for (const opts of [{ modelDir }, { modelDir, loadModel: () => { throw Error('missing runtime') } }]) {
    const channel = createSemanticChannel(opts)
    assert.deepEqual(await channel.rank(db, 'alpha', rows), new Map())
    assert.equal(await channel.index(db, rows), 0)
    assert.equal(channel.enabled, false)
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_vectors').get().n, 0)
})

test('semantic: lazy single model, cosine threshold, scoped hits and reusable offline L2 cache', async () => {
  using db = openLibraryDb(':memory:')
  const rows = seed(db)
  const { model, inputs } = fake()
  let loads = 0
  const channel = createSemanticChannel({ modelDir, loadModel: async () => { loads++; return model } })
  assert.equal(channel.enabled, false)
  assert.equal(loads, 0)
  assert.equal(await channel.index(db, rows), 2)
  assert.equal(channel.enabled, true)
  assert.equal(await channel.index(db, rows), 0)
  assert.equal(inputs.length, 2)
  const scores = await channel.rank(db, 'alpha', rows)
  assert.deepEqual([...scores.keys()], ['C-a'])
  assert.ok(Math.abs(scores.get('C-a') - 1) < 1e-6)
  assert.equal((await channel.rank(db, 'alpha', [rows[1]])).size, 0)
  assert.equal(loads, 1)
  assert.deepEqual(inputs.slice(2), ['alpha', 'alpha'])
  const cached = db.prepare('SELECT * FROM card_vectors ORDER BY card_id').all()
  assert.deepEqual(cached.map(row => [row.card_id, row.model_fp, row.dim, row.vector_blob.byteLength]), [
    ['C-a', 'fixture', 2, 8], ['C-b', 'fixture', 2, 8],
  ])
  const fresh = fake('new-fingerprint')
  const opts = { env: { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir }, loadModel: fresh.loadModel }
  assert.deepEqual(await vectorizeCards(db, opts), { enabled: true, indexed: 2 })
  assert.deepEqual(await vectorizeCards(db, opts), { enabled: true, indexed: 0 })
  assert.equal(fresh.inputs.length, 2)
  assert.equal(db.prepare("SELECT count(*) AS n FROM card_vectors WHERE model_fp='new-fingerprint'").get().n, 2)
})

test('semantic: invalid cache vectors and changed cards recompute without holding a lock across inference', async () => {
  using db = openLibraryDb(':memory:')
  const rows = seed(db)
  const fixture = fake()
  const channel = createSemanticChannel(fixture)
  await channel.index(db, rows)
  db.exec("UPDATE card_vectors SET dim=3 WHERE card_id='C-a'")
  db.prepare("UPDATE card_vectors SET vector_blob=? WHERE card_id='C-b'").run(new Float32Array([NaN, 0]))
  assert.equal(await channel.index(db, rows), 2)
  db.exec("UPDATE cards SET summary='revised', updated_ts=2 WHERE id='C-a'")
  assert.equal((await vectorizeCards(db, fixture)).indexed, 1)
  assert.match(fixture.inputs.at(-1), /revised/)
  const other = fake('race')
  other.model.embed = async texts => {
    assert.equal(db.isTransaction, false)
    db.exec("DELETE FROM cards WHERE id='C-a'")
    return texts.map(() => [1, 0])
  }
  assert.equal((await vectorizeCards(db, other)).indexed, 1)
  assert.deepEqual(db.prepare('SELECT card_id FROM card_vectors').all().map(row => row.card_id), ['C-b'])
})

test('semantic: one-card recall revalidates the fingerprint and malformed inference fails closed', async () => {
  using db = openLibraryDb(':memory:')
  const [first, second] = seed(db)
  await createSemanticChannel(fake('original')).index(db, [first, second])
  const fresh = createSemanticChannel(fake('replacement'))
  assert.ok((await fresh.rank(db, 'alpha', [first])).has(first.id))
  const versions = () => db.prepare('SELECT model_fp FROM card_vectors ORDER BY card_id').all().map(row => row.model_fp)
  assert.deepEqual(versions(), ['replacement', 'original'])
  const broken = fake('broken')
  broken.model.embed = async texts => texts.map(() => [0, 0])
  const channel = createSemanticChannel(broken)
  assert.equal(await channel.index(db, [first]), 0)
  assert.equal(channel.enabled, false)
  assert.deepEqual(versions(), ['replacement', 'original'])
})

function client(root, opts) {
  const handler = createMcpHandler({ repoRoot: root, includeLegacy: false, ...opts })
  return {
    async call(name, args = {}) {
      const { result } = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      assert.ok(!result.isError, result.content[0].text)
      return JSON.parse(result.content[0].text)
    },
    [Symbol.dispose]() { handler.close() },
  }
}

test('semantic: resident archive and recall use scoped vectors, never trace, remember or a one-shot client', async () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'semantic-'))
  const cwd = path.join(box.path, 'left', 'app')
  const other = path.join(box.path, 'right', 'app')
  const fixture = fake()
  const options = { env: { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir }, loadModel: fixture.loadModel }
  const card = { kind: 'decision', title: 'alpha', summary: 'fast retries', cwd, scope: 'workspace' }
  using single = client(box.path, options)
  await single.call('library_archive', { ...card, cwd: other, title: 'alpha forbidden' })
  await single.call('library_recall', { cwd: other, query: 'alpha' })
  using mcp = client(box.path, { ...options, resident: true })
  await mcp.call('library_remember', { text: 'beta', cwd, scope: 'workspace' })
  await mcp.call('library_trace', { cwd, query: 'beta' })
  assert.equal((await mcp.call('library_stats')).onnx, false)
  assert.deepEqual(fixture.inputs, [])
  const { card: archived } = await mcp.call('library_archive', card)
  assert.equal((await mcp.call('library_stats')).onnx, true)
  assert.equal(fixture.inputs.length, 1)
  // Orthogonal lexical hits stay eligible. A paraphrase with no shared terms can add a candidate.
  fixture.model.embed = async texts => texts.map(text => text === 'paraphrase' || text.includes('alpha') ? [3, 4] : [0, -2])
  const query = { query: 'paraphrase', cwd }
  const recall = args => mcp.call('library_recall', args).then(r => r.cards.map(c => c.id))
  assert.deepEqual(await recall(query), [archived.id])
  for (const filters of [{ kind: 'playbook' }, { scope: 'global' }, { cwd: '' }, { shelf: 'missing' }]) {
    assert.deepEqual(await recall({ ...query, ...filters }), [])
  }
  using db = openLibraryDb(resolvePaths({ repoRoot: box.path }).dbPath)
  assert.equal(db.prepare('SELECT count(*) AS n FROM card_vectors').get().n, 2)
  assert.equal((await recall({ ...query, all_workspaces: true })).length, 2)
  db.prepare('UPDATE cards SET evidence_json=? WHERE id=?').run('["dsh:restricted:1"]', archived.id)
  assert.deepEqual(await recall(query), [])
  assert.deepEqual((await single.call('library_recall', query)).cards, [])
})

test('semantic: cosine breaks an equal lexical score before the recall limit is applied', async () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'semantic-rank-'))
  using lexical = client(box.path, { env: {} })
  for (const title of ['alpha', 'beta']) {
    await lexical.call('library_archive', { kind: 'decision', title, summary: 'transport ' + title })
  }
  const query = { query: 'transport' }
  const { cards } = await lexical.call('library_recall', query)
  assert.equal(cards.length, 2)
  const target = cards[1]
  const fixture = fake()
  fixture.model.embed = async texts => texts.map(text => text === query.query || text.includes(target.title) ? [1, 0] : [0, 1])
  using resident = client(box.path, { resident: true, env: { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir }, loadModel: fixture.loadModel })
  const ranked = await resident.call('library_recall', { ...query, limit: 1 })
  assert.equal(ranked.cards[0].id, target.id)
})

test('semantic: missing paths and inference failures preserve lexical results and archive durability', async () => {
  for (const options of [{ env: {} }, { env: { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir } },
    { env: { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir }, loadModel: () => { throw Error('unavailable') } }]) {
    using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'no-model-'))
    using mcp = client(box.path, { resident: true, ...options })
    const { card } = await mcp.call('library_archive', { kind: 'decision', title: 'fallback', summary: 'fallback' })
    assert.equal((await mcp.call('library_recall', { query: 'fallback' })).cards[0].id, card.id)
    assert.equal((await mcp.call('library_stats')).onnx, false)
  }
})

test('semantic: hooks and hidden Codex dispatch never import semantic code even with a configured model', () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'guard-'))
  const entry = new URL('../index.mjs', import.meta.url).href
  const code = [
    "import { registerHooks } from 'node:module'",
    "const imports = []",
    "registerHooks({resolve(name, ctx, next) {",
    "  if (/semantic[./]|onnxruntime|transformers/.test(name)) imports.push(name)",
    "  return next(name, ctx)",
    "}})",
    'const core = await import(' + JSON.stringify(entry) + ')',
    "const opts = {includeLegacy:false, resident:true, codexDispatch:true}",
    "const {dbPath,cardsLogPath} = core.resolvePaths(opts)",
    "const cwd = process.env.AGENT_MEMORY_HOME",
    "const db = core.openLibraryDb(dbPath)",
    "core.archiveCard(db, cardsLogPath, {kind:'decision',title:'t',summary:'s',cwd, anchors:{file:['a.js']}}, opts)",
    "db.close()",
    "const hit = await core.handleHookEvent({adapter:'zcode',sid:'z',eventType:'tool_read',cwd,tool:{paths:['a.js']}},opts)",
    "if (!hit.matchedCards.length) throw Error('missing hook hit')",
    "const client = core.createMcpHandler(opts)",
    "const args = {hook_event_name:'PostToolUse', session_id:'c', turn_id:'t', cwd, tool_name:'Bash', tool_input:{command:'Get-Content a.js'},tool_response:'ok'}",
    "const reply = await client.handleMessage({id:1,method:'tools/call',params:{name:'dispatch',_meta:{threadId:'c'},arguments:args}})",
    "client.close()",
    "if (!JSON.stringify(reply).includes('library_read')) throw Error('missing dispatch hit')",
    "if (imports.length) throw Error(JSON.stringify(imports))",
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    env: { ...process.env, AGENT_MEMORY_HOME: box.path, AGENT_MEMORY_INJECT_MODE: 'auto', AGENT_MEMORY_ONNX_MODEL_DIR: modelDir },
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
})

test('semantic: a failed first load can recover after a local model is installed', async () => {
  using db = openLibraryDb(':memory:')
  const rows = seed(db)
  const fixture = fake()
  let attempts = 0
  const channel = createSemanticChannel({ modelDir, loadModel() {
    if (++attempts === 1) throw Error('directory incomplete')
    return fixture.model
  } })
  assert.equal(await channel.index(db, rows), 0)
  assert.equal(channel.enabled, false)
  assert.equal(await channel.index(db, rows), 2)
  assert.equal(channel.enabled, true)
})

test('semantic: a cold resident model cannot hold a combined hook behind recall', () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'semantic-queue-'))
  const opts = { repoRoot: box.path, includeLegacy: false, env: {} }
  const { dbPath, cardsLogPath } = resolvePaths(opts)
  const cwd = box.path
  let id
  {
    using db = openLibraryDb(dbPath)
    id = archiveCard(db, cardsLogPath, { title: 'alpha', summary: 'transport', kind: 'decision', cwd,
      anchors: { file: ['a.js'] } }, opts).card.id
  }
  const mockModel = [
    'export async function loadLocalModel() {',
    '  await new Promise(done => setTimeout(done, 250))',
    "  return { fingerprint: 'delayed', dimension: 2, embed: async items => items.map(() => [1, 0]) }",
    '}',
  ].join('\n')
  const preload = [
    "import { registerHooks } from 'node:module'",
    'registerHooks({ load(url, ctx, next) {',
    "  if (url.endsWith('/dashboard/semantic/model.mjs')) return { format: 'module', shortCircuit: true, source: " + JSON.stringify(mockModel) + ' }',
    '  return next(url, ctx)',
    '}})',
  ].join('\n')
  const names = ['library_recall', 'dispatch', 'library_stats']
  const args = [{ query: 'paraphrase', cwd }, {
    hook_event_name: 'PostToolUse', session_id: 's', turn_id: 't', cwd, tool_name: 'Bash',
    tool_input: { command: 'Get-Content a.js' }, tool_response: 'ok',
  }, {}]
  const input = names.map((name, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call',
    params: { name, arguments: args[i], _meta: { threadId: 's' } } })).join('\n') + '\n'
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    path.resolve(import.meta.dirname, '..', 'mcp-server.mjs'), '--agent', 'codex', '--codex-dispatch'], {
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, AGENT_MEMORY_HOME: cwd, AGENT_MEMORY_INJECT_MODE: 'auto',
      AGENT_MEMORY_ONNX_MODEL_DIR: cwd, MEMORY_CASE_SOURCES: '' },
    input, encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(replies.map(r => r.id), [1, 0, 2])
  const [hook, recall, stats] = replies.map(r => JSON.parse(r.result.content[0].text))
  assert.ok(hook.hookSpecificOutput.additionalContext.includes(id))
  assert.equal(recall.cards[0].id, id)
  assert.equal(stats.onnx, true)
})

test('semantic: a DSH grant revoked during inference also protects archive retries', async () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'semantic-dsh-'))
  const cwd = box.path
  const root = path.join(cwd, 'dsh')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'stream.jsonl'), JSON.stringify({ text: 'synthetic', workspace: cwd }) + '\n')
  const grant = { adapter: 'dsh', root, project: cwd, fromProject: cwd, methods: false }
  const env = { AGENT_MEMORY_ONNX_MODEL_DIR: modelDir, MEMORY_CASE_SOURCES: JSON.stringify({ source: grant }) }
  const args = { title: 'restricted', summary: 'scoped data', kind: 'decision', eventId: 'original', evidence_refs: ['dsh:1'] }
  using writer = client(cwd, { env, cwd })
  await writer.call('library_archive', args)
  const fixture = fake()
  fixture.model.embed = async texts => {
    delete env.MEMORY_CASE_SOURCES
    return texts.map(() => [1, 0])
  }
  using reader = client(cwd, { env, cwd, resident: true, loadModel: fixture.loadModel })
  await assert.rejects(reader.call('library_archive', { ...args, title: 'retry' }), /未授权/)
  assert.deepEqual((await reader.call('library_recall', { query: 'scoped' })).cards, [])
})
