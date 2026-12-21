import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { afterEach } from 'node:test'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as caseIndex from '../dsh-memory/lib/memory-case-index.mjs'
import { caseSource, caseWatermark, readCaseRef, readEvidence, runCaseSync, searchCases, syncCaseIndex } from '../dsh-memory/lib/memory-case-index.mjs'
import { buildHint, openCodeTailPolicy, verifyCase } from '../dsh-memory/lib/memory-case-hint.mjs'
import { caseRef, digest } from '../dsh-memory/lib/memory-cards.mjs'
import { eventToRecords } from '../dsh-memory/lib/capture.mjs'
import { Ledger } from '../dsh-memory/lib/store.mjs'
import { atomicWrite, createPendingStore, pendingKey } from '../dsh-memory/lib/evidence-files.mjs'
import { createJournal } from '../tools/mem-journal.mjs'
import { buildPackage } from './tools/build-package.mjs'

afterEach(() => caseIndex.closeCaseIndexCache?.())

function fullRanking(db, source) {
  const project = 'p' + digest(source.project).slice(0, 32)
  const match = cue => `project:${project} AND terms:(${cue.split(' ').map(word => 'x' + Buffer.from(word).toString('hex')).join(' OR ')})`
  const query = db.prepare(`SELECT card FROM card_fts JOIN cards ON cards.fts_id = card_fts.rowid
    WHERE card_fts MATCH ? ORDER BY bm25(card_fts), cards.rowid LIMIT ?`)
  return { match, rank: (cue, limit) => query.all(match(cue), limit).map(row => JSON.parse(row.card)) }
}

test('改写远离游标的旧前缀并追加后，索引拒绝推进', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-prefix-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'stream.jsonl')
  const row = (id, text) => JSON.stringify({ id, kind: 'decision', text, ws: root }) + '\n'
  const original = row('first', 'old rule') + row('second', 'x'.repeat(2048))
  fs.writeFileSync(file, original)
  const source = caseSource('opencode', root, root)
  assert.equal(syncCaseIndex(source).state, 'ready')
  fs.writeFileSync(file, original.replace('old rule', 'new rule') + row('third', 'append'))
  assert.equal(syncCaseIndex(source).state, 'stale')
  assert.equal(searchCases(source, { cue: 'old rule' }).state, 'stale')
  assert.equal(searchCases(source, { keys: [], watermark: caseWatermark(source) }).state, 'stale')
})

test('同一进程重复案例查询复用只读索引连接', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-cache-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  fs.writeFileSync(path.join(root, 'stream.jsonl'), JSON.stringify({ id: 'one', kind: 'decision', ws: root, text: 'cached case' }) + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  const close = t.mock.method(DatabaseSync.prototype, 'close')
  assert.equal(searchCases(source, { cue: 'cached' }).state, 'ready')
  assert.equal(searchCases(source, { cue: 'cached' }).state, 'ready')
  assert.equal(close.mock.callCount(), 0)
  caseIndex.closeCaseIndexCache()
  assert.equal(close.mock.callCount(), 1)
})

test('同一路径换成空索引后，不沿用旧连接里的案例', { concurrency: false }, t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-replaced-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  fs.writeFileSync(path.join(root, 'stream.jsonl'),
    JSON.stringify({ id: 'one', kind: 'decision', ws: root, text: 'replaceable case' }) + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(searchCases(source, { cue: 'replaceable' }).cards.length, 1)
  const file = path.join(root, 'memory-cases-codex-v3.sqlite')
  if (process.platform === 'win32') {
    // SQLite holds a Windows handle that prevents rename. Emulate the identity
    // change and check that the existing connection is actually closed.
    const stat = fs.lstatSync
    t.mock.method(fs, 'lstatSync', (name, options) => {
      const result = stat(name, options)
      if (name === file) result.birthtimeMs += 1
      return result
    })
    const close = t.mock.method(DatabaseSync.prototype, 'close')
    assert.equal(searchCases(source, { cue: 'replaceable' }).cards.length, 1)
    assert.equal(close.mock.callCount(), 1)
    return
  }
  fs.renameSync(file, file + '.retired')
  new DatabaseSync(file).close()
  assert.deepEqual(searchCases(source, { cue: 'replaceable' }), { state: 'unavailable', cards: [] })
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(searchCases(source, { cue: 'replaceable' }).cards.length, 1)
})

test('同一账本的后台同步请求共享正在运行的子进程', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-worker-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { MEMORY_CASE_RECALL, MEMORY_DISABLE_MAINTENANCE } = process.env
  t.after(() => {
    for (const [name, value] of Object.entries({ MEMORY_CASE_RECALL, MEMORY_DISABLE_MAINTENANCE })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  process.env.MEMORY_CASE_RECALL = 'manual'
  process.env.MEMORY_DISABLE_MAINTENANCE = '0'
  const start = () => {
    const worker = caseIndex.startCaseSync('workbuddy', root)
    assert.ok(worker)
    worker.ref()
    return worker
  }
  const first = start()
  const second = start()
  await Promise.all([...new Set([first, second])].map(worker => once(worker, 'close')))
  assert.ok(first === second, 'Each request started a separate child process')
  const next = start()
  assert.deepEqual(await once(next, 'close'), [0, null])
  assert.ok(next !== first, 'A completed worker was reused')
  // A lock conflict needs a later attempt, even when no new rows arrive.
  const db = new DatabaseSync(path.join(root, 'memory-cases-workbuddy-v3.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    assert.deepEqual(await once(start(), 'close'), [1, null])
  } finally { db.close() }
  assert.deepEqual(await once(start(), 'close'), [0, null])
})

test('手动案例回查拒绝改过的旧前缀和能补齐既有结果的调用', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-pending-recall-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'tools.jsonl')
  const journal = createJournal(root)
  const source = caseSource('opencode', root, root, { tailPolicy: openCodeTailPolicy })
  const result = { id: 'result', phase: 'completed', tool: 'mem_recall', sid: 'old', callID: 'unpaired', ws: root }
  const recall = callID => journal.append('tools.jsonl', { ...result, id: callID, callID, phase: 'call' })
  const search = () => searchCases(source, { cue: 'recall', pendingRecall: true })
  fs.writeFileSync(file, JSON.stringify(result) + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  fs.writeFileSync(file, JSON.stringify({ ...result, tool: 'mem_xxxxxx' }) + '\n')
  recall('fresh')
  assert.equal(search().state, 'stale')
  assert.equal(syncCaseIndex(source, { rebuild: true }).state, 'ready')
  recall('unpaired')
  assert.equal(search().state, 'stale')
})

test('全量重建跨批次顺序读取，保留旧引用和后续增量校验', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-rebuild-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'stream.jsonl')
  const source = caseSource('codex', root, root)
  const row = (id, text) => JSON.stringify({ id, kind: 'decision', text, ws: root }) + '\n'
  const first = 'original exact\r\n  🙂'
  fs.writeFileSync(file, row('first', first))
  assert.equal(syncCaseIndex(source).state, 'ready')
  const ref = caseRef(searchCases(source, { cue: 'original' }).cards[0].evidence[0])
  const large = row('large', 'x'.repeat(600_000))
  fs.appendFileSync(file, '{invalid}\n' + large.repeat(6) + row('tail', 'tailword'))

  const open = fs.openSync
  const read = fs.readSync
  let inputFD, readBytes = 0, appendDuringRead = false
  const input = fs.realpathSync.native(file)
  const openMock = t.mock.method(fs, 'openSync', (...args) => {
    const fd = open(...args)
    if (args[0] === input) inputFD = fd
    return fd
  })
  const readMock = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const size = read(fd, ...args)
    if (fd === inputFD) {
      readBytes += size
      if (appendDuringRead) {
        appendDuringRead = false
        fs.appendFileSync(file, row('concurrent', 'concurrentword'))
      }
    }
    return size
  })
  try {
    const size = fs.statSync(file).size
    const result = syncCaseIndex(source, { rebuild: true })
    assert.equal(result.state, 'ready')
    assert.equal(result.pending, false)
    assert.equal(result.progress, size)
    assert.ok(readBytes >= size && readBytes < 2 * size, `read ${readBytes} bytes for a ${size}-byte stream`)
    assert.equal(result.gaps, 1)
    appendDuringRead = true
    assert.equal(syncCaseIndex(source, { rebuild: true }).state, 'unavailable')
    // The failed rebuild rolled back to the previous cursor and cards.
    const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT offset FROM cursors WHERE stream = ?').get('stream').offset, size)
      assert.equal(db.prepare('SELECT count(*) AS count FROM cards').get().count, 3)
    } finally { db.close() }
  } finally {
    readMock.mock.restore()
    openMock.mock.restore()
  }
  assert.deepEqual(readCaseRef(source, ref), { state: 'exact', text: first })
  fs.appendFileSync(file, row('new', 'newword'))
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(searchCases(source, { cue: 'tailword' }).cards[0].summary, 'tailword')
  assert.equal(searchCases(source, { cue: 'concurrentword' }).cards[0].summary, 'concurrentword')
  assert.equal(searchCases(source, { cue: 'newword' }).cards[0].summary, 'newword')
})

test('轮次超过保留上限后撤销旧案例的自动资格', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-overflow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stream = path.join(root, 'stream.jsonl'), tools = path.join(root, 'tools.jsonl')
  const row = fields => JSON.stringify({ ws: root, sid: 'old', turnID: 'turn', ...fields }) + '\n'
  fs.writeFileSync(path.join(root, 't.test.mjs'), 'stable version')
  fs.mkdirSync(path.join(root, 'blobs'))
  const output = ['assertion failed', 'regression passed'].map(text => {
    const sha256 = digest(text)
    fs.writeFileSync(path.join(root, 'blobs', sha256), text)
    return { sha256 }
  })
  const observation = (id, ts, passed) => row({ id, ts, phase: 'completed', output: output[Number(passed)], caseTest: {
    path: 't.test.mjs', name: 'regression', passed, sha: digest('stable version'),
  } })
  fs.writeFileSync(stream, row({ id: 'request', who: 'user', text: 'regression', ts: 1 }))
  fs.writeFileSync(tools, observation('fail', 2, false) + observation('pass', 3, true))
  const source = caseSource('opencode', root, root)
  const search = () => searchCases(source, { watermark: caseWatermark(source), keys: ['["test","t.test.mjs","regression"]'] }).cards
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(search().length, 1)
  assert.ok(verifyCase(source, search()[0]))
  fs.appendFileSync(tools, Array.from({ length: 61 }, (_, i) => observation('pass-' + i, i + 4, true)).join(''))
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(search().length, 1)
  fs.appendFileSync(tools, observation('late-fail', 65, false))
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.deepEqual(search(), [])
  assert.equal(searchCases(source, { cue: 'regression' }).cards.find(card => card.kind === 'case').status, 'observed')
})

test('增量跳过半行，限定项目，并逐字回读源记录', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const project = fs.mkdtempSync(path.join(base, 'project-'))
  const foreign = fs.mkdtempSync(path.join(base, 'foreign-'))
  const file = path.join(base, 'stream.jsonl')
  const body = '导出 export_id\r\n    🙂原文'
  const row = (id, ws) => JSON.stringify({ id, kind: 'decision', text: body, ws }) + '\n'
  fs.writeFileSync(file, row('foreign', foreign) + row('local', project).slice(0, -2))
  const source = caseSource('opencode', base, project)
  const query = { cue: 'export_id' }
  assert.equal(syncCaseIndex(source).pending, true)
  assert.deepEqual(searchCases(source, query).cards, [])
  fs.appendFileSync(file, '}\n')
  assert.equal(syncCaseIndex(source).pending, false)
  const [card] = searchCases(source, query).cards
  assert.equal(card.summary, body)
  assert.equal(readEvidence(source, card.evidence[0]).text, body)
  const ref = caseRef(card.evidence[0])
  assert.equal(readCaseRef(caseSource('opencode', base, foreign), ref).state, 'denied')
  fs.appendFileSync(file, JSON.stringify({ id: 'correction', kind: 'correction', text: '撤回', ws: project, supersedes: card.id }) + '\n')
  assert.equal(syncCaseIndex(source, { rebuild: true }).state, 'ready')
  assert.equal(searchCases(source, query).cards[0].status, 'superseded')
  assert.equal(readCaseRef(source, ref, `${body.indexOf('🙂')}:${body.length}`).text, '🙂原文')
  const index = fs.readdirSync(base).find(name => name.endsWith('.sqlite'))
  caseIndex.closeCaseIndexCache()
  fs.unlinkSync(path.join(base, index))
  assert.deepEqual(readCaseRef(source, ref), { state: 'exact', text: body })
  assert.equal(syncCaseIndex(source).state, 'ready')
  const raw = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, raw.replace('🙂原文', '🙂异文').replace('🙂原文', '🙂异文'))
  assert.equal(readEvidence(source, card.evidence[0]).state, 'corrupt')
  assert.equal(searchCases(source, query).state, 'stale')
})

test('增量同步尚未处理完已落盘的纠正时，查询拒绝旧状态', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-pending-correction-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'stream.jsonl')
  const source = caseSource('codex', root, root)
  const row = fields => JSON.stringify({ ws: root, ...fields }) + '\n'
  fs.writeFileSync(file, row({ id: 'old', kind: 'decision', text: 'legacy_export' }))
  assert.equal(syncCaseIndex(source).state, 'ready')
  const query = { cue: 'legacy_export' }
  const [original] = searchCases(source, query).cards
  const filler = row({ id: 'padding', text: 'x'.repeat(600_000) })
  fs.appendFileSync(file, filler.repeat(2) + row({ id: 'fix', kind: 'correction', text: '撤回', supersedes: original.id }))
  assert.equal(syncCaseIndex(source).pending, true)
  assert.equal(searchCases(source, query).state, 'stale')
  assert.equal(syncCaseIndex(source).pending, false)
  assert.equal(searchCases(source, query).cards[0].status, 'superseded')
  assert.equal(readCaseRef(source, caseRef(original.evidence[0])).text, 'legacy_export')
})

test('DSH 真实事件转换支持显式轮次，缺轮次的独立用户原话仍能查阅', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-dsh-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ledger = new Ledger(root, {}).open()
  const record = (seq, type, data) => {
    for (const row of eventToRecords({ seq, type, data }, { sid: 'synthetic' })) ledger.append({ ...row, sid: 'synthetic' })
  }
  const content = text => [{ type: 'text', text }]
  record(1, 'user/message', { source: { kind: 'user' }, content: content('无轮次 standalone_export') })
  record(2, 'user/message', { source: { kind: 'user' }, content: content('明确轮次 paired_export'), turn: 2 })
  record(3, 'assistant/message', { message: { content: content('只是助手陈述') }, turn: 2 })
  const source = caseSource('dsh', root, undefined, { singleProject: true })
  assert.equal(syncCaseIndex(source).state, 'ready')
  for (const [cue, count] of [['standalone_export', 1], ['paired_export', 2]]) {
    const [card] = searchCases(source, { cue }).cards
    assert.equal(card.status, 'observed')
    assert.equal(card.evidence.length, count)
    assert.equal(readCaseRef(source, caseRef(card.evidence[0])).text.includes(cue), true)
  }
  const foreignRoot = fs.mkdirSync(path.join(root, 'other-line'))
  const foreign = caseSource('dsh', foreignRoot, undefined, { singleProject: true })
  assert.equal(readCaseRef(foreign, caseRef(searchCases(source, { cue: 'paired_export' }).cards[0].evidence[0])).state, 'denied')
})

test('手动检索先按项目限定候选，BM25 排名和同分顺序可重复', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-rank-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const local = path.join(root, 'local')
  const foreign = path.join(root, 'foreign')
  fs.mkdirSync(local)
  fs.mkdirSync(foreign)
  const row = (id, ws, text) => JSON.stringify({ id, ws, text, kind: 'decision' })
  const lines = [
    ...Array.from({ length: 24 }, (_, i) => row(`foreign-${i}`, foreign, 'shared')),
    row('long', local, 'shared extra words in longer card'),
    row('both', local, 'shared rare_anchor'),
    row('first', local, 'shared'),
    row('second', local, 'shared'),
  ]
  fs.writeFileSync(path.join(root, 'stream.jsonl'), lines.join('\n') + '\n')
  const source = caseSource('opencode', root, local)
  assert.equal(syncCaseIndex(source).state, 'ready')
  const search = cue => searchCases(source, { cue }).cards
  assert.deepEqual(search('shared').map(card => card.evidence[0].id), ['first', 'second', 'both', 'long'])
  assert.equal(search('shared rare_anchor')[0].evidence[0].id, 'both')
  assert.equal(syncCaseIndex(source, { rebuild: true }).state, 'ready')
  assert.deepEqual(search('shared').map(card => card.evidence[0].id), ['first', 'second', 'both', 'long'])
})

test('按词数读取高频词，混合命中仍与完整 BM25 的结果一致', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-hot-rank-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  const append = (id, text, ws = root) => fs.appendFileSync(path.join(root, 'stream.jsonl'),
    JSON.stringify({ id, text, kind: 'decision', ws }) + '\n')
  append('updated', 'shared oldword')
  for (let i = 0; i < 120; i++) append(`card-${i}`, `shared dense ${'length '.repeat(i % 3)}${i}`)
  for (let i = 0; i < 10; i++) append(`short-${i}`, 'shared dense')
  append('long', 'shared unique with longer text')
  append('rare-full', 'shared dense unique with longer text')
  append('rare-alone', 'unique')
  for (let i = 0; i < 8; i++) append(`sparse-${i}`, 'dense sparse rare')
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'case-other-rank-'))
  t.after(() => fs.rmSync(other, { recursive: true, force: true }))
  for (let i = 0; i < 12; i++) append(`foreign-${i}`, 'shared dense sparse rare', other)
  fs.writeFileSync(path.join(root, 'memory-cases-codex-v2.sqlite'), 'old index stays available to old code')
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.equal(readCaseRef(source, caseRef(searchCases(source, { cue: 'oldword' }).cards[0].evidence[0])).text, 'shared oldword')
  const oldRef = caseRef(searchCases(source, { cue: 'oldword' }).cards[0].evidence[0])
  append('updated', 'shared replacement newer detail')
  assert.equal(syncCaseIndex(source).state, 'ready')
  assert.deepEqual(searchCases(source, { cue: 'oldword' }).cards, [])
  assert.equal(readCaseRef(source, oldRef).text, 'shared oldword')
  assert.equal(fs.readFileSync(path.join(root, 'memory-cases-codex-v2.sqlite'), 'utf8'), 'old index stays available to old code')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  try {
    const { match, rank } = fullRanking(db, source)
    const query = db.prepare('SELECT rowid, terms FROM card_fts WHERE card_fts MATCH ? ORDER BY rowid LIMIT 8')
    assert.ok(query.all(match('shared')).every(row => row.terms.split(' ').length === 2))
    for (const cue of ['shared', 'shared dense', 'shared unique', 'replacement', 'unmatched', 'shared unknown',
      'shared sparse', 'shared dense sparse rare', 'dense sparse', 'shared dense replacement', 'shared dense unique',
      'unique shared dense', 'shared sparse unique', 'shared unknown sparse', 'dense sparse rare', 'aax bbx ccx',
      'shared dense unindexed one_unknown', 'shared unindexed one_unknown two_unknown', 'shared foreign_only']) {
      for (const limit of [1, 3, 8]) {
        assert.deepEqual(searchCases(source, { cue, limit }).cards, rank(cue, limit), `${cue} (${limit})`)
      }
    }
  } finally { db.close() }
})

test('长证据默认限量，下一范围不切断 emoji', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-page-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  const body = 'export_id'.padEnd(11999, ' ') + '🙂'.padEnd(11999, ' ') + '🙂结尾'
  fs.writeFileSync(path.join(root, 'stream.jsonl'), JSON.stringify({ id: 'long', kind: 'decision', text: body, ws: root }) + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  const ref = caseRef(searchCases(source, { cue: 'export_id' }).cards[0].evidence[0])
  const page = readCaseRef(source, ref)
  assert.equal(page.text, body.slice(0, 11999))
  assert.equal(readCaseRef(source, ref, page.next).text, body.slice(11999, 23998))
  assert.equal(page.total, body.length)
})

test('项目内只有一个有效词时，长查询走同一条按长度读取的路径', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-missing-terms-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const foreign = path.join(root, 'foreign')
  fs.mkdirSync(foreign)
  const source = caseSource('codex', root, root)
  const rows = [
    { id: 'first', ws: root, text: 'shared' },
    { id: 'long', ws: root, text: 'shared with more words' },
    { id: 'other', ws: foreign, text: 'shared foreign_only' },
  ]
  fs.writeFileSync(path.join(root, 'stream.jsonl'),
    rows.map(row => JSON.stringify({ ...row, kind: 'decision' })).join('\n') + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  const expected = searchCases(source, { cue: 'shared' })
  const prepare = DatabaseSync.prototype.prepare
  const SQL = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    return prepare.call(this, sql)
  })
  assert.deepEqual(searchCases(source, { cue: 'shared foreign_only one_unknown two_unknown' }), expected)
  const sparse = ['shared', 'foreign_only', ...Array.from({ length: 14 }, (_, i) => 'missing' + i)]
  for (const size of [6, 8, 16]) {
    const tokens = sparse.slice(0, size)
    assert.deepEqual(searchCases(source, { tokens }), expected)
    assert.deepEqual(searchCases(source, { cue: tokens.join(' ') }), expected)
    assert.deepEqual(searchCases(source, { tokens: tokens.slice(1) }).cards, [])
  }
  assert.ok(SQL.mock.calls.every(call => !call.arguments[0].includes('bm25(')))
  assert.ok(SQL.mock.calls.every(call => !call.arguments[0].includes('group_concat(')))
})

test('已有长查询缓存时，少量有效词和重复词不会触发全量扫描，保留重复计权', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-warm-sparse-')))
  const other = fs.mkdirSync(path.join(root, 'other'), { recursive: true })
  const source = caseSource('codex', root, root)
  const dense = 'amber violet green orange silver yellow'.split(' ')
  const records = []
  function add(text, ws = root) {
    records.push(JSON.stringify({ id: String(records.length), text, kind: 'decision', ws }))
  }
  for (let i = 0; i < 48; i++) add(dense.join(' '))
  for (const word of ['red', 'blue', 'navy', 'teal']) {
    for (let i = 0; i < 12; i++) add(word + ' extra'.repeat(i % 2))
  }
  add('rare red navy')
  add('foreign', other)
  fs.writeFileSync(path.join(root, 'stream.jsonl'), records.join('\n') + '\n')
  assert.equal(runCaseSync(source, true).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  t.after(() => {
    db.close()
    caseIndex.closeCaseIndexCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { rank } = fullRanking(db, source)
  const prepare = DatabaseSync.prototype.prepare
  let scans = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('group_concat(') || sql.includes('ORDER BY bm25(')) scans++
    return prepare.call(this, sql)
  })
  assert.deepEqual(searchCases(source, { tokens: dense }).cards, rank(dense.join(' '), 8))
  assert.ok(scans > 0)
  const warm = scans
  const repeated = ['red', 'blue', 'red', 'red', 'red', 'red']
  assert.notDeepEqual(rank(repeated.join(' '), 1), rank('red blue', 1))
  for (const tokens of [
    repeated, ['amber', 'foreign', 'missing', 'absent', 'elsewhere', 'zero'],
    ['red', 'blue', 'navy', 'teal', 'rare', 'absent'],
    ['red', 'blue', 'navy', 'teal', 'blue', 'foreign', 'navy', 'blue'],
    Array(16).fill('absent'),
  ]) {
    for (const limit of [1, 3, 8]) {
      assert.deepEqual(searchCases(source, { tokens, limit }).cards, rank(tokens.join(' '), limit))
    }
  }
  assert.equal(scans, warm)
})

test('短查询各词按文档长度合并评分，多种长度和交错重复词仍符合完整排序', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-short-score-')))
  const source = caseSource('codex', root, root)
  const words = ['amber', 'violet', 'blue', 'green']
  const rows = Array.from({ length: 95 }, (_, i) => {
    const terms = words.filter((_, bit) => (i + 1) & (1 << bit))
    const text = terms.concat(Array.from({ length: Math.floor(i / 16) }, (_, j) => 'extra' + j)).join(' ')
    return JSON.stringify({ id: String(i), text, kind: 'decision', ws: root })
  })
  fs.writeFileSync(path.join(root, 'stream.jsonl'), rows.join('\n') + '\n')
  assert.equal(runCaseSync(source, true).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  t.after(() => {
    db.close()
    caseIndex.closeCaseIndexCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { rank } = fullRanking(db, source)
  const prepare = DatabaseSync.prototype.prepare
  let scores = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('bm25(')) scores++
    return prepare.call(this, sql)
  })
  for (const tokens of [words, [...words, 'blue', 'amber', 'blue'], words.toReversed()]) {
    assert.deepEqual(searchCases(source, { tokens }).cards, rank(tokens.join(' '), 8))
  }
  assert.ok(scores > 0 && scores <= words.length + 1, `评分次数 ${scores}`)
})

test('长查询直接读取命中编号，保留高位长度、位图边界和原生排序回退', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-fts-ids-')))
  const stream = path.join(root, 'stream.jsonl')
  const source = caseSource('codex', root, root)
  const tokens = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']
  const row = (id, n) => JSON.stringify({ id: String(id), ws: root, kind: 'decision',
    text: tokens.concat(Array.from({ length: n }, (_, j) => 'id' + j)).join(' ') }) + '\n'
  fs.writeFileSync(stream, Array.from({ length: 64 }, (_, i) => row(i, 58)).join(''))
  assert.equal(runCaseSync(source, true).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'))
  t.after(() => {
    db.close()
    caseIndex.closeCaseIndexCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { rank } = fullRanking(db, source)
  const parse = JSON.parse
  let arrays = 0
  t.mock.method(JSON, 'parse', function (text, ...args) {
    if (typeof text === 'string' && /^\[\d+,\d+,\d+,/.test(text)) arrays++
    return parse(text, ...args)
  })
  // A gap in the card IDs reaches both thresholds with a small fixture.
  db.exec(`UPDATE card_fts SET rowid = rowid + 131006 WHERE rowid = (SELECT fts_id FROM cards WHERE rowid = 64);
    UPDATE cards SET rowid = 131070, fts_id = fts_id + 131006 WHERE rowid = 64`)
  for (const [id, size] of [['last', 131071], ['wide', 131072]]) {
    fs.appendFileSync(stream, row(id, 0))
    assert.equal(runCaseSync(source).state, 'ready')
    assert.equal(db.prepare('SELECT max(rowid) AS n FROM cards').get().n, size)
    const result = searchCases(source, { tokens })
    assert.deepEqual(result.cards, rank(tokens.join(' '), 8))
    assert.equal(result.cards[0].summary, tokens.join(' '))
  }
  assert.equal(arrays, 0)
})

test('混合查询换词只需为新词评分，换序复用已有分数，外部同步后重排', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-score-')))
  let db
  t.after(() => {
    db?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const source = caseSource('codex', root, root)
  const stream = path.join(root, 'stream.jsonl')
  const append = (id, text) => fs.appendFileSync(stream, JSON.stringify({ id, text, kind: 'decision', ws: root }) + '\n')
  for (let i = 0; i < 12; i++) append(String(i), 'shared')
  append('first', 'shared amber')
  append('second', 'shared violet')
  assert.equal(syncCaseIndex(source).state, 'ready')
  db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  const { rank } = fullRanking(db, source)
  const prepare = DatabaseSync.prototype.prepare
  let scores = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    scores += sql.match(/bm25\(card_fts\)/g)?.length ?? 0
    return prepare.call(this, sql)
  })
  const check = (cue, limit) => {
    const cards = searchCases(source, { cue, limit }).cards
    assert.deepEqual(cards, rank(cue, limit))
    cards[0].summary = 'changed by caller'
  }
  check('shared amber', 3)
  const initial = scores
  assert.ok(initial > 0)
  check('shared violet', 8)
  check('shared amber', 8)
  check('amber shared', 8)
  assert.equal(scores, initial + 1)
  append('second', 'shared updated')
  append('replacement', 'shared violet updated')
  assert.equal(searchCases(source, { cue: 'shared violet' }).state, 'stale')
  const sync = spawnSync(process.execPath, [fileURLToPath(new URL('../dsh-memory/lib/memory-case-index.mjs', import.meta.url)),
    '--sync', 'codex', root], { encoding: 'utf8' })
  assert.equal(sync.status, 0, sync.stderr)
  check('shared violet', 8)
  assert.equal(scores, initial * 2 + 1)
})

test('只在显式重建时合并全文索引，后续增量仍可查到新证据', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-segments-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  const stream = path.join(root, 'stream.jsonl')
  const line = (id, text) => JSON.stringify({ id: String(id), ws: root, kind: 'decision', text }) + '\n'
  fs.writeFileSync(stream, Array.from({ length: 400 }, (_, i) => line(i, 'shared amber ' +
    Array.from({ length: 48 }, (_, j) => 'log' + j + 'id' + i).join(' '))).join(''))
  assert.equal(runCaseSync(source, true).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  try {
    const segments = db.prepare('SELECT COUNT(DISTINCT segid) AS n FROM card_fts_idx')
    assert.equal(segments.get().n, 1)
    fs.appendFileSync(stream, line('new', 'shared violet'))
    assert.equal(runCaseSync(source).state, 'ready')
    assert.ok(segments.get().n > 1)
    const cue = 'shared amber violet'
    assert.deepEqual(searchCases(source, { cue }).cards, fullRanking(db, source).rank(cue, 8))
  } finally { db.close() }
})

test('四词完整共现不足时，候选分组仍保留完整 BM25 排序', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-four-terms-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  const rows = [
    ['triple', 'alpha beta gamma filler'],
    ['alpha-delta', 'alpha delta'],
    ['beta-delta', 'beta delta'],
    ['gamma-delta', 'gamma delta'],
  ]
  for (const pair of ['alpha beta', 'alpha gamma', 'beta gamma']) {
    for (let i = 0; i < 8; i++) rows.push([`${pair}-${i}`, pair])
  }
  for (let i = 0; i < 60; i++) rows.push([`delta-${i}`, 'delta'])
  fs.writeFileSync(path.join(root, 'stream.jsonl'),
    rows.map(([id, text]) => JSON.stringify({ id, kind: 'decision', ws: root, text })).join('\n') + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  try {
    const { rank } = fullRanking(db, source)
    for (const limit of [1, 3, 8]) {
      const cue = 'alpha beta gamma delta'
      const expected = rank(cue, limit)
      assert.equal(expected[0].summary, 'alpha beta gamma filler')
      assert.deepEqual(searchCases(source, { cue, limit }), { state: 'ready', cards: expected })
    }
  } finally { db.close() }
})

test('长查询按词批量评分，重排、重复词和跨进程同步后都符合完整 BM25', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-long-rank-')))
  const other = path.join(root, 'other')
  fs.mkdirSync(other)
  const stream = path.join(root, 'stream.jsonl')
  const words = 'alpha beta gamma delta epsilon zeta eta theta'.split(' ')
  const line = (id, text, ws = root) => JSON.stringify({ id: String(id), text, ws, kind: 'decision' }) + '\n'
  const rows = Array.from({ length: 320 }, (_, index) => line(index,
    words.filter((word, bit) => index & (1 << bit)).join(' ') || 'unrelated', index % 4 ? root : other))
  fs.writeFileSync(stream, rows.join(''))
  const source = caseSource('codex', root, root)
  assert.equal(runCaseSync(source, true).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  t.after(() => {
    db.close()
    caseIndex.closeCaseIndexCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { rank } = fullRanking(db, source)
  const prepare = DatabaseSync.prototype.prepare
  const scoring = []
  t.mock.method(DatabaseSync.prototype, 'prepare', function (text) {
    if (text.includes('bm25(')) scoring.push(text)
    return prepare.call(this, text)
  })
  assert.deepEqual(searchCases(source, { tokens: words }).cards, rank(words.join(' '), 8))
  // 每个词最多各一次查询词权重和项目权重，不能每种文档长度都重算词频。
  assert.ok(scoring.length > 0 && scoring.length <= words.length * 2, `评分次数 ${scoring.length}`)
  const first = scoring.length
  for (const tokens of [words, words.toReversed(), [...words, ...words], [...words, 'missing']]) {
    for (const limit of [1, 3, 8]) {
      assert.deepEqual(searchCases(source, { tokens, limit }).cards, rank(tokens.join(' '), limit))
    }
  }
  assert.equal(scoring.length, first)
  const cue = words.join(' ')
  fs.appendFileSync(stream, line(255, 'unrelated') + line('new', cue))
  assert.equal(searchCases(source, { cue }).state, 'stale')
  const sync = spawnSync(process.execPath, [fileURLToPath(new URL('../dsh-memory/lib/memory-case-index.mjs', import.meta.url)),
    '--sync', 'codex', root], { encoding: 'utf8' })
  assert.equal(sync.status, 0, sync.stderr)
  for (const current of [caseSource('codex', root, other), source]) {
    assert.deepEqual(searchCases(current, { cue }).cards, fullRanking(db, current).rank(cue, 8))
  }
  const wide = [...words, ...words, 'alpha']
  assert.deepEqual(searchCases(source, { tokens: wide }).cards, rank(wide.join(' '), 8))
})

test('少数较长的四词和五词全匹配不会触发高频候选全量评分', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-distant-cutoff-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = caseSource('codex', root, root)
  const rows = Array.from({ length: 200 }, () => 'alpha beta gamma')
  rows.push(...Array(3).fill('alpha beta gamma delta extra'))
  fs.writeFileSync(path.join(root, 'stream.jsonl'), rows.map((text, id) =>
    JSON.stringify({ id: String(id), kind: 'decision', ws: root, text })).join('\n') + '\n')
  assert.equal(syncCaseIndex(source).state, 'ready')
  const db = new DatabaseSync(path.join(root, 'memory-cases-codex-v3.sqlite'), { readOnly: true })
  try {
    const { rank } = fullRanking(db, source)
    const cues = ['alpha beta gamma delta', 'alpha beta gamma delta extra', 'extra gamma alpha beta delta']
    const prepare = DatabaseSync.prototype.prepare
    const SQL = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      return prepare.call(this, sql)
    })
    for (const cue of cues) for (const limit of [1, 3, 8]) {
      assert.deepEqual(searchCases(source, { cue, limit }).cards, rank(cue, limit))
    }
    assert.ok(SQL.mock.calls.every(call => !call.arguments[0].includes('AND rowid<=?')))
  } finally { db.close() }
})

test('五端入口查询同一格式，跨端授权撤销立即生效', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-adapter-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const project = fs.mkdirSync(path.join(base, 'project'), { recursive: true })
  const consumer = fs.mkdirSync(path.join(base, 'consumer', 'project'), { recursive: true })
  const foreign = fs.mkdirSync(path.join(base, 'foreign', 'project'), { recursive: true })
  const sourcePath = relative => fileURLToPath(new URL('../' + relative, import.meta.url))
  const env = { ...process.env, MEMORY_CASE_RECALL: 'manual', MEMORY_CASE_SOURCES: '{}' }
  const read = (file, args, override = {}, cwd = project) => {
    const result = spawnSync(process.execPath, [sourcePath(file), ...args], { cwd, env: { ...env, ...override }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const query = '独立记录 export_id'
  for (const [adapter, file, variable] of [
    ['opencode', 'tools/mem.mjs', 'OPENCODE_MEM_HOME'],
    ['codex', 'agent-memory/recall.mjs', 'CODEX_MEMORY_HOME'],
    ['workbuddy', 'workbuddy-memory/bin/mem.mjs', 'WORKBUDDY_MEM_HOME'],
    ['zcode', 'zcode-memory/bin/cli.mjs', 'ZCODE_MEM_HOME'],
    ['dsh', 'dsh-memory/cli.mjs', 'DSH_MEMORY_HOME'],
  ]) {
    const root = fs.mkdirSync(path.join(base, adapter), { recursive: true })
    env[variable] = root
    const dsh = adapter === 'dsh'
    let ledger = root
    if (adapter === 'zcode') {
      // ZCode excludes the Windows temp directory by default. Admit only this test workspace.
      fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ workspaces: [project], exclude: [] }))
    }
    if (dsh) {
      const probe = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { workspaceDir } from ${JSON.stringify(new URL('../dsh-memory/lib/config.mjs', import.meta.url).href)}; console.log(workspaceDir(process.cwd()));`],
      { cwd: project, env, encoding: 'utf8' })
      assert.equal(probe.status, 0, probe.stderr)
      ledger = fs.mkdirSync(probe.stdout.trim(), { recursive: true })
    }
    const hooks = {
      workbuddy: ['workbuddy-memory/bin/mem.mjs', 'hook'],
      zcode: ['zcode-memory/bin/hook.mjs'],
      codex: ['codex-memory/hook.mjs'],
    }
    if (hooks[adapter]) {
      const [entry, ...args] = hooks[adapter]
      const events = [
        { hook_event_name: 'UserPromptSubmit', prompt: query },
        { hook_event_name: 'Stop', last_assistant_message: '观察记录' },
      ]
      for (const event of events) {
        const result = spawnSync(process.execPath, [sourcePath(entry), ...args], { cwd: project,
          env: { ...env, MEMORY_DISABLE_MAINTENANCE: '1', WORKBUDDY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' },
          input: JSON.stringify({ ...event, cwd: project, session_id: 'fixture', turn_id: '1' }), encoding: 'utf8' })
        assert.equal(result.status, 0, result.stderr)
      }
    } else {
      fs.writeFileSync(path.join(ledger, 'stream.jsonl'), JSON.stringify({ id: 'same', kind: 'decision', text: query, ws: project }) + '\n')
    }
    const toolOutput = '旧工具输出 😀\r\n  保留缩进'
    const hash = digest(toolOutput)
    const blob = path.join(ledger, 'blobs', hash)
    if (adapter === 'opencode') {
      fs.mkdirSync(path.dirname(blob))
      fs.writeFileSync(blob, toolOutput)
      fs.writeFileSync(path.join(ledger, 'tools.jsonl'), JSON.stringify({ id: 'tool-evidence', ws: project,
        phase: 'completed', tool: 'archived_probe', output: { sha256: hash } }) + '\n')
    }
    assert.equal(syncCaseIndex(caseSource(adapter, ledger, project, { singleProject: dsh })).state, 'ready', adapter)
    const command = dsh ? ['recall', project] : ['recall']
    const { state, cards } = read(file, [...command, 'export_id', '--cases'])
    assert.equal(state, 'ready', adapter)
    assert.equal(cards.length, 1, adapter)
    assert.equal(cards[0].summary, query, adapter)
    const args = dsh ? ['show', project] : ['show']
    assert.equal(read(file, [...args, cards[0].evidence[0].ref]).text, query, adapter)
    const disabled = { MEMORY_CASE_RECALL: 'off' }
    assert.equal(read(file, [...command, 'export_id', '--cases'], disabled).state, 'unavailable', adapter)
    assert.deepEqual(read(file, [...args, cards[0].evidence[0].ref], disabled), { state: 'exact', text: query }, adapter)
    const entry = { adapter, root: ledger, project, fromProject: consumer }
    const allow = { MEMORY_CASE_SOURCES: JSON.stringify({ old: entry, mirror: entry }) }
    const shared = (args, override = allow, cwd = consumer) => read('agent-memory/recall.mjs', args, override, cwd)
    const ref = cards[0].evidence[0].ref
    const lookup = alias => ['recall', 'export_id', '--cases', '--source', alias]
    const exact = ['show', ref, '--source', 'old']
    assert.deepEqual(shared(lookup('old')).cards, cards, adapter)
    assert.deepEqual(shared(lookup('mirror')).cards, cards, 'Two aliases to one ledger preserve evidence identity')
    assert.deepEqual(shared(exact), { state: 'exact', text: query })
    assert.deepEqual(shared(exact, allow, foreign), { state: 'denied' })
    assert.deepEqual(shared(exact, {}), { state: 'denied' })
    assert.deepEqual(shared(exact, { ...allow, ...disabled }), { state: 'exact', text: query })
    assert.deepEqual(shared(exact, disabled), { state: 'denied' })
    if (adapter === 'opencode') {
      const { evidence } = shared(['recall', 'archived_probe', '--cases', '--source', 'old']).cards[0]
      const showTool = ['show', evidence[0].ref, '--source', 'old']
      const offline = { ...allow, ...disabled }
      assert.deepEqual(shared(showTool, offline), { state: 'exact', text: toolOutput })
      assert.deepEqual(shared([...showTool, '--range', '1:4'], offline), { state: 'exact', text: toolOutput.slice(1, 4) })
      fs.writeFileSync(blob, 'corrupt evidence')
      assert.equal(shared(showTool, offline).state, 'corrupt')
      fs.unlinkSync(blob)
      assert.equal(shared(showTool, offline).state, 'missing')
    }
  }
})

test('五端共享索引接受带可靠退出证据的 verified 案例', { concurrency: false }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-case-verified-adapters-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  t.after(() => caseIndex.closeCaseIndexCache?.())
  const file = 'export.test.mjs', name = 'verified adapter case'
  const testText = `import test from 'node:test'\ntest('${name}', () => {})\n`
  const output = `TAP version 13\nok 1 - ${name}\n1..1\n# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n`
  const failure = `TAP version 13\nnot ok 1 - ${name}\n  code: 'ERR_ASSERTION'\n1..1\n# tests 1\n# pass 0\n# fail 1\n# skipped 0\n# todo 0\n`
  const sha = digest(output), failedSha = digest(failure), inputSha = digest('test input')
  for (const adapter of ['opencode', 'codex', 'dsh', 'workbuddy', 'zcode']) {
    const root = path.join(base, adapter), project = adapter === 'dsh' ? root : path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, file), testText)
    fs.mkdirSync(path.join(root, 'blobs'), { recursive: true })
    fs.writeFileSync(path.join(root, 'blobs', sha), output)
    fs.writeFileSync(path.join(root, 'blobs', failedSha), failure)
    fs.writeFileSync(path.join(root, 'blobs', inputSha), 'test input')
    fs.writeFileSync(path.join(root, 'stream.jsonl'), [
      { id: 'request', ts: 1, who: adapter === 'dsh' ? 'he' : 'user', type: 'user/message', sid: 'old', turnID: 'turn', ws: project, text: 'verify adapter case' },
      { id: 'call', ts: 2, type: 'tool/call', phase: 'call', sid: 'old', turnID: 'turn', ws: project, tool: 'shell', callID: 'call', input: { sha256: inputSha } },
      { id: 'failed', ts: 3, type: 'tool/result', phase: 'completed', sid: 'old', turnID: 'turn', ws: project, tool: 'shell', callID: 'call', output: { sha256: failedSha },
        caseTest: { path: file, name, passed: false, sha: digest(testText) } },
      { id: 'result', ts: 4, type: 'tool/result', phase: 'completed', sid: 'old', turnID: 'turn', ws: project, tool: 'shell', callID: 'retry', output: { sha256: sha },
        caseTest: { path: file, name, passed: true, sha: digest(testText) } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const source = caseSource(adapter, root, adapter === 'dsh' ? root : project, { singleProject: adapter === 'dsh' })
    assert.equal(runCaseSync(source).state, 'ready', adapter)
    const cards = searchCases(source, { cue: name }).cards
    const card = cards.find(item => item.status === 'verified')
    assert.ok(card, adapter)
    assert.equal(verifyCase(source, card), true, adapter)
    assert.equal(readEvidence(source, card.evidence[1]).text, failure)
    assert.equal(readEvidence(source, card.evidence[2]).text, output)
    const [request, , pass] = card.evidence
    assert.equal(verifyCase(source, { ...card, evidence: [request, pass, pass] }), false)
    assert.equal(verifyCase(source, { ...card, evidence: [request, request, pass] }), false)
    if (adapter === 'dsh') {
      const noWorkspace = caseSource('dsh', root, undefined, { singleProject: true })
      assert.equal(verifyCase(noWorkspace, card), false)
    }
  }
})

test('多个独立钩子交错登记、消费和过期清理只影响对应调用', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-pending-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'pending.json')
  const module = new URL('../dsh-memory/lib/evidence-files.mjs', import.meta.url).href
  const store = createPendingStore(root, file, atomicWrite, assert.fail)
  const key = pendingKey('A', '1')
  assert.ok(store.put(key, { name: 'first' }))
  const first = store.get(key)
  const writer = `
    import { atomicWrite, createPendingStore, pendingKey } from ${JSON.stringify(module)}
    const [root, file, sid] = process.argv.slice(1)
    const store = createPendingStore(root, file, atomicWrite, error => { throw error })
    for (let i = 1; i <= 5; i++) store.put(pendingKey(sid, i), { name: sid })
  `
  await Promise.all(['B', 'C', 'D'].map(async sid => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', writer, root, file, sid], { windowsHide: true })
    const [status] = await once(child, 'close')
    assert.equal(status, 0)
  }))
  assert.deepEqual(store.take(key, first), first)
  assert.equal(store.take(key), null)
  assert.equal(Object.keys(store.read()).length, 15)
  assert.equal(store.get(pendingKey('D', '1')).name, 'D')
  atomicWrite(file, { [key]: { ...first, ts: 1 } })
  assert.equal(store.get(key), null)
  assert.equal(store.take(key), null)
})

test('同一 Git 根下的同名测试只在原工具工作目录通过证据核对', t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'case-test-cwd-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const project = path.join(base, 'project')
  const child = path.join(project, 'child')
  const sibling = path.join(project, 'sibling')
  for (const dir of [project, path.join(project, '.git'), child, sibling]) fs.mkdirSync(dir)
  const file = 'same.test.mjs'
  const contents = "test('same test', () => {})"
  const scope = { ws: child, sid: 'session', turn: 'first' }
  fs.writeFileSync(path.join(child, file), contents)
  fs.writeFileSync(path.join(base, 'stream.jsonl'), JSON.stringify({ ...scope, who: 'user', text: 'check' }) + '\n')
  const events = [false, true].map((passed, i) => ({ ...scope, id: `output-${i}`, ts: i + 1,
    type: 'tool/result', phase: 'completed', text: passed ? 'ok' : 'failed',
    caseTest: { path: file, name: 'same test', sha: digest(contents), passed } }))
  fs.writeFileSync(path.join(base, 'tools.jsonl'), events.map(row => JSON.stringify(row)).join('\n') + '\n')
  const source = caseSource('codex', base, child)
  assert.equal(syncCaseIndex(source).state, 'ready')
  const card = searchCases(source, { cue: 'check' }).cards.find(item => item.status === 'verified')
  assert.ok(card)
  assert.equal(verifyCase(source, card), true)
  for (const cwd of [project, sibling]) {
    fs.writeFileSync(path.join(cwd, file), contents)
    const other = caseSource('codex', base, cwd)
    assert.equal(verifyCase(other, card), false)
    assert.equal(readEvidence(other, card.evidence[2]).text, 'ok')
  }
  fs.writeFileSync(path.join(child, file), 'changed')
  assert.equal(verifyCase(source, card), false)
})

test('DSH、WorkBuddy、ZCode 从调用前后事件生成可回读的真实测试结果，重建后仍可查证', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-test-capture-'))
  const project = path.join(base, 'project')
  fs.mkdirSync(project)
  const isolated = { MEMORY_CASE_RECALL: 'auto', MEMORY_DISABLE_MAINTENANCE: '1', DSH_HOME: path.join(base, 'home'),
    DSH_MEMORY_HOME: path.join(base, 'memory'), DSH_DISABLE_MAINTENANCE: '1' }
  const previous = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]))
  Object.assign(process.env, isolated)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    caseIndex.closeCaseIndexCache()
    fs.rmSync(base, { recursive: true, force: true })
  })
  const pkg = path.join(base, 'candidate')
  buildPackage('dsh', pkg)
  const load = name => import(pathToFileURL(path.join(pkg, name)))
  const { workspaceDir } = await load('lib/config.mjs')
  const dshDir = workspaceDir(project)
  fs.mkdirSync(isolated.DSH_MEMORY_HOME)
  fs.writeFileSync(path.join(isolated.DSH_MEMORY_HOME, 'config.json'), JSON.stringify({
    workspaces: [project], enabled: true, perTurnPriming: false, anchor: false, arrival: false, backfillOnMount: false,
  }))
  const file = 'codec.test.mjs'
  const command = `node --test --test-reporter=tap ${file}`
  const tests = `import test from 'node:test'
import assert from 'node:assert/strict'
import value from './codec.mjs'
test('codec preserves zero', () => assert.equal(value, 0))\n`
  fs.writeFileSync(path.join(project, file), tests)
  const prompt = 'review codec handling'
  for (const adapter of ['dsh', 'workbuddy', 'zcode']) {
    const root = adapter === 'dsh' ? dshDir : path.join(base, adapter)
    fs.mkdirSync(root)
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ enabled: true, exclude: [] }))
    const env = { ...process.env, WORKBUDDY_MEM_HOME: root, ZCODE_MEM_HOME: root,
      MEMORY_DISABLE_MAINTENANCE: '1', WORKBUDDY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' }
    delete env.NODE_TEST_CONTEXT
    const sid = 'capture', turn = 'one'
    const ledger = adapter === 'dsh' && new Ledger(root).open()
    const ctx = { sid, root, cwd: project, pending: new Map() }
    const args = adapter === 'zcode' ? ['../zcode-memory/bin/hook.mjs'] : ['../workbuddy-memory/bin/mem.mjs', 'hook']
    args[0] = fileURLToPath(new URL(args[0], import.meta.url))
    const hook = payload => {
      const input = JSON.stringify({ ...payload, cwd: project })
      const result = spawnSync(process.execPath, args, { env, input, cwd: project, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    let seq = 0
    function emit(event, callId, response) {
      if (ledger) {
        const type = { UserPromptSubmit: 'user/message', PreToolUse: 'tool/call', PostToolUse: 'tool/result' }[event]
        const data = { name: 'Bash', callId, arguments: { command }, source: { kind: 'user' },
          turn, content: [{ type: 'text', text: prompt }] }
        if (response) data.message = { toolCallId: callId, exitCode: response.exitCode, truncated: response.truncated,
          content: [{ type: 'text', text: response.stdout }] }
        for (const row of eventToRecords({ type, seq: ++seq, time: seq, data }, ctx)) ledger.append({ ...row, sid })
        return
      }
      hook({ hook_event_name: event, session_id: sid, turn_id: turn,
        prompt, tool_name: 'Bash', tool_use_id: callId, tool_input: { command }, tool_response: response })
    }
    emit('UserPromptSubmit')
    const outputs = []
    for (const value of [1, 0]) {
      fs.writeFileSync(path.join(project, 'codec.mjs'), `export default ${value}\n`)
      const call = `run-${value}`
      emit('PreToolUse', call)
      const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: project, env, encoding: 'utf8' })
      assert.equal(run.status, value, run.stderr)
      const response = { exitCode: value, stdout: run.stdout, truncated: false }
      outputs.push(ledger ? run.stdout : JSON.stringify(response))
      emit('PostToolUse', call, response)
    }
    emit('PreToolUse', 'truncated')
    emit('PostToolUse', 'truncated', { exitCode: 0, stdout: outputs[1], truncated: true })
    ledger?.close?.()
    const rows = fs.readFileSync(path.join(root, 'stream.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(rows.filter(row => row.type === 'tool/result').map(row => row.caseTest?.passed),
      [false, true, undefined], adapter)
    const source = caseSource(adapter, root, project, { singleProject: !!ledger })
    for (const rebuild of [false, true]) {
      assert.equal(runCaseSync(source, rebuild).state, 'ready')
      const card = searchCases(source, { cue: 'codec' }).cards.find(item => item.status === 'verified')
      assert.ok(verifyCase(source, card), adapter)
      assert.deepEqual(card.evidence.slice(1).map(ref => readEvidence(source, ref).text), outputs)
      fs.writeFileSync(path.join(project, file), tests + '\n')
      assert.equal(verifyCase(source, card), false)
      fs.writeFileSync(path.join(project, file), tests)
    }
    const followUp = '核对 `codec.test.mjs` 的 `codec preserves zero`'
    const newSession = 'fresh'
    let hint
    if (ledger) {
      const { apply } = await load('index.js')
      const listeners = new Map(), contexts = new Map(), agentEvents = new Map(), cleanup = []
      const session = { id: newSession, header: { cwd: project }, deriveMessages: () => [] }
      const agent = { session, ctx: { on(name, fn) { agentEvents.set(name, fn) }, tools: { register() {} }, systemPrompt: {
        section() {}, context(provider) { contexts.set(provider.name, provider.text) },
      } } }
      apply({ on: (name, fn) => listeners.set(name, fn), effect: fn => cleanup.push(fn()), agents: { list: () => [agent] } })
      try {
        const emit = event => listeners.get('session/event')(session, event)
        const message = { type: 'user/message', seq: 1,
          data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: followUp }] } }
        emit(message)
        emit(message)
        hint = contexts.get('memory-case')()
        assert.equal(contexts.get('memory-case')(), '')
        const index = await load('lib/memory-case-index.mjs')
        assert.equal(index.runCaseSync(source).state, 'ready')
        // Desktop claims the queued input and builds the same request twice
        // before user/message is persisted without an explicit turn.
        const claimed = { id: 'desktop', source: { kind: 'user', rpcId: 'rpc' }, content: message.data.content }
        emit({ type: 'turn/start', data: { turn: 3 }, seq: 2 })
        agentEvents.get('agent/inbox/inserted')({ message: claimed })
        assert.equal(contexts.get('memory-case')(), '')
        agentEvents.get('agent/inbox/claimed')({ message: claimed, turn: 3 })
        agentEvents.get('agent/inbox/claimed')({ message: claimed, turn: 3 })
        assert.equal(contexts.get('memory-case')(), hint)
        fs.writeFileSync(path.join(project, file), tests + '\n')
        assert.equal(contexts.get('memory-case')(), '')
        fs.writeFileSync(path.join(project, file), tests)
        assert.equal(contexts.get('memory-case')(), hint)
        emit({ type: 'user/message', seq: 3, data: claimed })
        assert.equal(contexts.get('memory-case')(), '')
        emit({ type: 'turn/end', seq: 4, data: { turn: 3 } })
        emit({ type: 'turn/start', seq: 5, data: { turn: 4 } })
        agentEvents.get('agent/inbox/claimed')({ message: claimed, turn: 3 })
        assert.equal(contexts.get('memory-case')(), '')
        emit({ type: 'user/message', seq: 6, data: { ...claimed, id: 'stale-turn' } })
        emit({ type: 'turn/start', seq: 7, data: { turn: 5 } })
        agentEvents.get('agent/inbox/claimed')({ message: claimed, turn: 5 })
        emit({ type: 'user/message', seq: 8, data: { ...claimed, source: { kind: 'user', rpcId: 'other' } } })
        const nativeRows = fs.readFileSync(path.join(root, 'stream.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
        assert.deepEqual(nativeRows.slice(-3).map(r => [r.messageID, r.turn]),
          [['desktop', 3], ['stale-turn', null], ['desktop', null]])
      } finally {
        for (const dispose of cleanup) dispose()
        const index = await load('lib/memory-case-index.mjs')
        index.closeCaseIndexCache()
      }
    } else {
      const submit = () => hook({ hook_event_name: 'UserPromptSubmit', session_id: newSession, turn_id: 'next',
        prompt: followUp, message_id: 'fresh-prompt' })
      hint = JSON.parse(submit()).hookSpecificOutput.additionalContext
      assert.doesNotMatch(submit(), /<memory-case>/)
    }
    assert.match(hint, /<memory-case>/, adapter)
    assert.equal(readCaseRef(source, hint.match(/case:\S+/)[0]).text, outputs[1])
  }
})
