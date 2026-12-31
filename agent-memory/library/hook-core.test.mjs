import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  archiveCard, bootstrapLibrary, createMcpHandler, getCard, handleHookEvent,
  openLibraryDb, replayCardsLog, resolvePaths, syncSources,
} from './index.mjs'
import { readCardEvents } from './ledger/cards-log.mjs'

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

const cwd = 'E:/sample/library'
const input = {
  kind: 'playbook', title: '保留未解析的字节', summary: '下一次读取时应当先拼接尾段再解析。',
  confidence: .72, cwd, anchors: { file: ['src/decode.js'], error: ['E_PARTIAL'] },
}
function event(sid, eventType = 'tool_read', fields = {}) {
  return { adapter: 'codex', eventType, sid, cwd, ts: Date.now(), tool: { paths: ['src/decode.js'] }, ...fields }
}
function auto(box) {
  return { ...box.opts, env: { AGENT_MEMORY_INJECT_MODE: 'auto' } }
}

async function readViaMcp(box, id) {
  const mcp = createMcpHandler(auto(box))
  try {
    const reply = await mcp.handleMessage({ id: 1, jsonrpc: '2.0', method: 'tools/call',
      params: { name: 'library_read', arguments: { id } } })
    assert.ok(!reply.result.isError, reply.result.content[0].text)
    return JSON.parse(reply.result.content[0].text)
  } finally {
    mcp.close()
  }
}

test('shadow only audits, off only syncs, read events never append to host ledgers', async () => {
  using box = sandbox()
  const file = box.write('codex/stream.jsonl', [{ text: '已确定新的流式读取策略', kind: 'decision', workspace: cwd }])
  const source = fs.readFileSync(file)
  using db = openLibraryDb(box.dbPath)
  const { card } = archiveCard(db, box.cardsLogPath, input, box.opts)
  const shadow = await handleHookEvent(event('shadow'), box.opts)
  assert.deepEqual(shadow, { syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [card.id] })
  const off = { ...box.opts, env: { AGENT_MEMORY_INJECT_MODE: 'off' } }
  assert.deepEqual((await handleHookEvent(event('off'), off)).matchedCards, [])
  assert.equal(getCard(db, card.id).injected_count, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM injection_log').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n, 0)
  assert.equal((await handleHookEvent(event('off', 'stop'), off)).syncedRows, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 2)
  assert.deepEqual(fs.readFileSync(file), source)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['stream.jsonl'])
})

test('five true exposures demote immediately, defer disk changes to Stop, survive deletion and heal after read', async () => {
  using box = sandbox()
  const db = openLibraryDb(box.dbPath)
  const { card } = archiveCard(db, box.cardsLogPath, input, box.opts)
  const initialLog = fs.readFileSync(box.cardsLogPath)
  for (let i = 1; i <= 5; i++) {
    const result = await handleHookEvent(event('s' + i), auto(box))
    assert.deepEqual(result.matchedCards, [card.id])
    assert.ok(result.injectText.includes('library_read("' + card.id + '")'))
    assert.equal(getCard(db, card.id).injected_count, i)
    assert.equal(getCard(db, card.id).status, i === 5 ? 'demoted' : 'active')
  }
  assert.deepEqual(fs.readFileSync(box.cardsLogPath), initialLog)
  await handleHookEvent(event('s5', 'stop'), auto(box))
  await handleHookEvent(event('s5', 'stop'), auto(box))
  assert.deepEqual(readCardEvents(box.cardsLogPath).map(a => a.event.op), ['create', 'status_change'])
  db.close()
  fs.unlinkSync(box.dbPath)
  const rebuilt = openLibraryDb(box.dbPath)
  replayCardsLog(rebuilt, box.cardsLogPath)
  assert.equal(getCard(rebuilt, card.id).status, 'demoted')
  assert.equal(getCard(rebuilt, card.id).injected_count, 5)
  assert.equal((await handleHookEvent(event('s6'), auto(box))).injectText, null)
  const read = await readViaMcp(box, card.id)
  assert.equal(read.card.status, 'active')
  assert.equal(read.card.opened_count, 1)
  assert.equal(read.card.injected_count, 0)
  assert.equal(read.evidence[0].raw.cardId, card.id)
  rebuilt.close()
  fs.unlinkSync(box.dbPath)
  bootstrapLibrary(box.opts)
  assert.ok((await handleHookEvent(event('s7'), auto(box))).injectText)
})

test('derived card status is durable even if its log replays before its source', async () => {
  using box = sandbox()
  box.write('zcode/stream.jsonl', [{ who: 'user', kind: 'decision', text: '固定 `src/decode.js` 中的读取顺序', workspace: cwd }])
  await handleHookEvent(event('initial', 'stop'), auto(box))
  let id
  for (let i = 0; i < 5; i++) {
    const result = await handleHookEvent(event('d' + i), auto(box))
    assert.ok(result.injectText)
    id = result.matchedCards[0]
  }
  await handleHookEvent(event('d4', 'stop'), auto(box))
  fs.unlinkSync(box.dbPath)
  assert.equal(bootstrapLibrary(box.opts).cards, 1)
  using db = openLibraryDb(box.dbPath)
  assert.equal(getCard(db, id).status, 'demoted')
  const read = await readViaMcp(box, id)
  assert.equal(read.evidence[0].ref, 'zcode:1')
  assert.equal(read.card.status, 'active')
})

test('two per turn, one per session except new failures and compact, and 60-second anchor dedupe', async () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const first = archiveCard(db, box.cardsLogPath, input, box.opts).card
  for (const file of ['src/a.js', 'src/b.js']) {
    archiveCard(db, box.cardsLogPath, { ...input, title: file, anchors: { file: [file] } }, box.opts)
  }
  const send = (type, fields) => handleHookEvent(event('one', type, fields), auto(box))
  const tool = { errorText: 'E_PARTIAL' }
  assert.deepEqual((await send('tool_read')).matchedCards, [first.id])
  assert.equal((await send('tool_read')).injectText, null)
  assert.ok((await send('tool_read', { tool: { paths: ['src/a.js'] } })).injectText)
  assert.equal((await send('tool_read', { tool: { paths: ['src/b.js'] } })).injectText, null)
  await send('prompt', { text: '继续' })
  assert.ok((await send('tool_read', { tool: { paths: ['src/b.js'] } })).injectText)
  assert.equal((await send('tool_read', { ts: Date.now() + 61000 })).injectText, null)
  assert.ok((await send('tool_fail', { tool })).injectText)
  assert.equal((await send('tool_fail', { tool, turnId: 'next' })).injectText, null)
  await send('compact')
  assert.ok((await send('tool_read')).injectText)
  assert.equal(db.prepare('SELECT count(*) AS n FROM injection_log').get().n, 5)
})

test('Codex hook is opt-in and routes the standard event through a live handler', async () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const card = archiveCard(db, box.cardsLogPath, { ...input, pinned: true }, box.opts).card
  const handler = createMcpHandler({ ...auto(box), codexHooks: true })
  try {
    for (let i = 0; i < 6; i++) {
      const reply = await handler.handleMessage({ id: i, method: 'tools/call', jsonrpc: '2.0',
        params: { name: 'library_hook', arguments: { event: event('pinned-' + i) } } })
      assert.ok(!reply.result.isError, reply.result.content[0].text)
      assert.ok(JSON.parse(reply.result.content[0].text).injectText)
    }
    assert.equal(getCard(db, card.id).status, 'active')
    assert.equal(getCard(db, card.id).injected_count, 6)
  } finally {
    handler.close()
  }
})

test('hot handler fails open immediately on sustained contention and returns after the writer commits', async t => {
  using box = sandbox()
  using writer = openLibraryDb(box.dbPath)
  archiveCard(writer, box.cardsLogPath, input, box.opts)
  writer.exec('BEGIN IMMEDIATE')
  const times = []
  for (let i = 0; i < 40; i++) {
    const start = performance.now()
    const result = await handleHookEvent(event('busy'), auto(box))
    times.push(performance.now() - start)
    assert.equal(result.injectText, null)
    assert.deepEqual(result.matchedCards, [])
  }
  writer.exec('COMMIT')
  const p95 = times.sort((a, b) => a - b)[37]
  t.diagnostic('write contention p95: ' + p95.toFixed(3) + ' ms')
  assert.ok(p95 < 2)
  assert.ok((await handleHookEvent(event('busy'), auto(box))).injectText)
})

test('offline benchmark verifies actual corpus size, pure path hits, wrong reuse, UTF-8, feedback and hook latency', async () => {
  const { runBenchmark } = await import('./eval/benchmark.mjs')
  const { passed, metrics } = await runBenchmark()
  assert.equal(metrics.l0Rows, 10000)
  assert.equal(metrics.l2Cards, 1000)
  assert.equal(metrics.t2HitRate, 1)
  assert.equal(metrics.t3HitRate, 1)
  assert.equal(metrics.wrongReuse, 0)
  assert.equal(metrics.autoDemotedOk, true)
  assert.ok(metrics.maxSlipBytes > 0 && metrics.maxSlipBytes <= 320)
  assert.ok(passed, JSON.stringify(metrics))
})

test('review: current prompt exclusions veto T2/T3 until the next turn and stay local to the session', async () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const { card } = archiveCard(db, box.cardsLogPath, { ...input, exclusions: ['static page'] }, box.opts)
  const prompt = event('page', 'prompt', { text: 'static page src/decode.js', tool: undefined, turnId: 'a' })
  const fail = event('page', 'tool_fail', { tool: { errorText: 'E_PARTIAL' } })
  assert.equal((await handleHookEvent(prompt, auto(box))).injectText, null)
  assert.equal((await handleHookEvent(event('page'), auto(box))).injectText, null)
  assert.equal((await handleHookEvent(fail, auto(box))).injectText, null)
  assert.deepEqual((await handleHookEvent(event('other'), auto(box))).matchedCards, [card.id])
  await handleHookEvent(event('page', 'prompt', { text: '处理动态内容', turnId: 'b' }), auto(box))
  assert.deepEqual((await handleHookEvent(event('page'), auto(box))).matchedCards, [card.id])
  assert.equal(db.prepare('SELECT count(*) AS n FROM injection_log').get().n, 2)
})

test('review: replay never attaches a derived snapshot to replaced evidence, in either source order', async () => {
  for (const name of ['codex', 'zcode']) {
    using box = sandbox()
    const file = name + '/stream.jsonl'
    box.write(file, [{ kind: 'decision', workspace: cwd, text: 'Old src/decode.js' }])
    bootstrapLibrary(box.opts)
    let id
    for (let i = 0; i < 5; i++) {
      const result = await handleHookEvent(event('old-' + i), auto(box))
      id = result.matchedCards[0]
    }
    await handleHookEvent(event('old-4', 'stop'), auto(box))
    assert.equal((await readViaMcp(box, id)).card.status, 'active')
    fs.unlinkSync(box.dbPath)
    box.write(file, [{ kind: 'decision', workspace: cwd, text: 'New src/new.js' }])
    {
      using fresh = openLibraryDb(box.dbPath)
      replayCardsLog(fresh, box.cardsLogPath)
      assert.equal(getCard(fresh, id), null)
    }
    assert.equal(bootstrapLibrary(box.opts).cards, 1)
    using db = openLibraryDb(box.dbPath)
    const current = db.prepare('SELECT summary, opened_count, status FROM cards').get()
    assert.equal(current.summary, 'New src/new.js')
    assert.equal(current.opened_count, 0)
    assert.equal(current.status, 'active')
    assert.equal((await handleHookEvent(event('old'), auto(box))).injectText, null)
    assert.ok((await handleHookEvent(event('new', 'tool_read', { tool: { paths: ['src/new.js'] } }), auto(box))).injectText)
  }
})

test('live replacement preserves supersession and demotion for identical evidence even with one-row syncs', async () => {
  using box = sandbox()
  const file = 'agent/stream.jsonl'
  const retained = ['old', 'demoted', 'active'].map(name => ({ kind: 'decision', workspace: cwd, text: '检查 src/' + name + '.js' }))
  box.write(file, [...retained, { kind: 'decision', workspace: cwd, text: '检查 src/changed.js' }])
  bootstrapLibrary(box.opts)
  using db = openLibraryDb(box.dbPath)
  const [old, demoted, active] = db.prepare('SELECT id FROM cards ORDER BY rowid').all()
  const replacement = archiveCard(db, box.cardsLogPath, { ...input, kind: 'decision', supersedes: old.id }, box.opts).card
  const read = file => handleHookEvent(event('read-' + file, 'tool_read', { tool: { paths: ['src/' + file + '.js'] } }), auto(box))
  for (let i = 0; i < 5; i++) {
    await handleHookEvent(event('feedback-' + i, 'tool_read', { tool: { paths: ['src/demoted.js'] } }), auto(box))
  }
  await handleHookEvent(event('feedback-4', 'stop'), auto(box))
  box.write(file, [...retained, { kind: 'decision', workspace: cwd, text: '改用 src/current.js' }])
  const limited = { ...box.opts, maxTotalRows: 1 }
  assert.deepEqual(syncSources(db, limited).resetStores, ['agent:stream'])
  assert.equal((await read('changed')).injectText, null)
  assert.equal((await read('old')).injectText, null)
  while (syncSources(db, limited).bytesRead) {}
  assert.equal(getCard(db, old.id).superseded_by, replacement.id)
  assert.equal(getCard(db, demoted.id).status, 'demoted')
  assert.equal(getCard(db, demoted.id).injected_count, 5)
  assert.equal((await read('demoted')).injectText, null)
  assert.deepEqual((await read('active')).matchedCards, [active.id])
  assert.ok((await read('current')).injectText)
})

test('a pending demotion cannot block Stop while its old evidence awaits revalidation', async () => {
  using box = sandbox()
  const file = 'agent/stream.jsonl'
  const rows = [{ text: 'header' }, { kind: 'decision', workspace: cwd, text: '检查 src/decode.js' }]
  box.write(file, rows)
  bootstrapLibrary(box.opts)
  using db = openLibraryDb(box.dbPath)
  for (let i = 0; i < 5; i++) assert.ok((await handleHookEvent(event('turn-' + i), auto(box))).injectText)
  box.write(file, [rows[0], { kind: 'decision', workspace: cwd, text: '改用 src/fresh.js' }])
  syncSources(db, { ...box.opts, maxTotalRows: 1 })
  const result = await handleHookEvent(event('turn-4', 'stop'), { ...auto(box), onError(err) { throw err } })
  assert.ok(result.syncedRows > 0)
  assert.equal((await handleHookEvent(event('old'), auto(box))).injectText, null)
  assert.ok((await handleHookEvent(event('new', 'tool_read', { tool: { paths: ['src/fresh.js'] } }), auto(box))).injectText)
  assert.equal(readCardEvents(box.cardsLogPath).length, 0)
})
