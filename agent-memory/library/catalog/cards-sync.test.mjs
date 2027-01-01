import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolvePaths } from '../config.mjs'
import { readCardEvents } from '../ledger/cards-log.mjs'
import { readByRef } from '../ledger/reader.mjs'
import { openLibraryDb, withTransaction } from './db.mjs'
import {
  stableCardId, archiveCard, getCard, upsertDerivedCard,
  recordCardOpened, recordCardDemoted, replayCardsLog,
} from './cards.mjs'
import { syncSources, bootstrapLibrary } from './sync.mjs'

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

const idea = {
  kind: 'decision', cwd: 'E:/alpha/ws', title: '顺序约束', summary: '先写入原始日志再更新索引',
  anchors: { file: ['src/save.js'], symbol: ['saveLog'] }, conditions: ['归档'], exclusions: ['os:linux'],
}

test('archive validates supplied evidence and otherwise binds the immutable declaration', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  assert.equal(stableCardId('abc'), 'C-ba7816bf')
  for (const input of [
    { evidence_refs: ['alpha:1'] }, { evidence_refs: ['invalid'] }, { kind: 'todo' },
    { supersedes: 'C-00000000' }, { scope: 'workspace', cwd: '' }, { summary: '' },
  ]) {
    assert.throws(() => archiveCard(db, box.cardsLogPath, { ...idea, ...input }, box.opts))
  }
  assert.equal(fs.existsSync(box.cardsLogPath), false)
  const first = archiveCard(db, box.cardsLogPath, { ...idea, eventId: 'request1' }, box.opts)
  assert.equal(first.action, 'created')
  assert.equal(first.card.scope, 'workspace')
  assert.deepEqual(first.card.evidence_refs, ['library:cards:1'])
  assert.equal(readByRef(first.logRef, box.opts).raw.cardId, first.card.id)
  const retry = archiveCard(db, box.cardsLogPath, { ...idea, eventId: 'request1' }, box.opts)
  assert.equal(retry.logRef, first.logRef)
  assert.equal(readCardEvents(box.cardsLogPath).length, 1)
  const global = archiveCard(db, box.cardsLogPath, { ...idea, anchors: { symbol: ['saveLog'] } }, box.opts)
  assert.equal(global.card.scope, 'global')
})

test('dedupe extends evidence and anchors, different conclusions flag conflicts only within the same workspace', () => {
  using box = sandbox()
  box.write('alpha/stream.jsonl', [{ who: 'user', text: '一次' }, { who: 'user', text: '二次' }])
  using db = openLibraryDb(box.dbPath)
  const create = input => archiveCard(db, box.cardsLogPath, { ...idea, ...input }, box.opts)
  const first = create({ evidence_refs: ['alpha:1'] })
  const merged = create({ evidence_refs: ['alpha:2'], anchors: { ...idea.anchors, file: ['src/save.js', 'src/open.js'] } })
  assert.equal(merged.action, 'appended')
  assert.deepEqual(merged.card.evidence_refs, ['alpha:1', 'alpha:2'])
  assert.ok(merged.card.anchors.some(a => a.key === 'src/open.js'))
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards_fts WHERE cards_fts MATCH ?').get('原始').n, 1)
  const isolated = create({ cwd: 'E:/other/ws' })
  assert.notEqual(isolated.card.id, first.card.id)
  assert.deepEqual(isolated.conflicts, [])
  const conflict = create({ summary: '必须先检查索引再生成日志' })
  assert.equal(conflict.action, 'created')
  assert.deepEqual(conflict.conflicts, [first.card.id])
  assert.equal(getCard(db, first.card.id).status, 'active')
  assert.throws(() => create({ supersedes: isolated.card.id }))
  assert.throws(() => upsertDerivedCard(db, { ...idea, evidence_refs: ['library:cards:1'] }))
  assert.throws(() => upsertDerivedCard(db, { ...idea, evidence_refs: ['alpha:999'] }))
})

test('log-first archive, supersession, demotion and recovery survive rollback and full SQLite loss', () => {
  using box = sandbox()
  const db = openLibraryDb(box.dbPath)
  const first = archiveCard(db, box.cardsLogPath, idea, box.opts)
  const request = { ...idea, summary: '改用文件锁保护追加', supersedes: first.card.id, dedupeKey: 'swap-1' }
  let next
  assert.throws(() => withTransaction(db, () => {
    next = archiveCard(db, box.cardsLogPath, request, box.opts)
    recordCardDemoted(db, next.card.id, box)
    throw new Error('power loss')
  }), /power loss/)
  assert.equal(getCard(db, next.card.id), null)
  db.close()
  fs.unlinkSync(box.dbPath)
  const fresh = openLibraryDb(box.dbPath)
  assert.equal(replayCardsLog(fresh, box.cardsLogPath), 3)
  assert.equal(replayCardsLog(fresh, box.cardsLogPath), 0)
  const old = getCard(fresh, first.card.id)
  assert.equal(old.status, 'superseded')
  assert.equal(old.superseded_by, next.card.id)
  const card = getCard(fresh, next.card.id)
  assert.equal(card.status, 'demoted')
  assert.deepEqual(card.evidence_refs, [next.logRef])
  assert.deepEqual(card.exclusions, idea.exclusions)
  const retry = archiveCard(fresh, box.cardsLogPath, request, box.opts)
  assert.equal(retry.logRef, next.logRef)
  recordCardOpened(fresh, card.id, box)
  assert.equal(getCard(fresh, card.id).opened_count, 1)
  fresh.close()
  fs.unlinkSync(box.dbPath)
  using restored = openLibraryDb(box.dbPath)
  replayCardsLog(restored, box.cardsLogPath)
  assert.equal(getCard(restored, card.id).status, 'active')
  assert.equal(getCard(restored, card.id).opened_count, 1)
  assert.deepEqual(readCardEvents(box.cardsLogPath).map(row => row.event.op), ['create', 'supersede', 'status_change', 'status_change'])
  syncSources(restored, box.opts)
  assert.equal(getCard(restored, card.id).opened_count, 1)
  assert.equal(restored.prepare('SELECT count(*) AS n FROM l0_chunks').get().n, 4)
})

test('sync shares physical row, byte and time limits across sources, resumes fairly and indexes only complete lines', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const originals = []
  for (let i = 0; i < 6; i++) {
    const records = Array.from({ length: 21 }, (_, j) => ({ text: 'fixture' + j + ' 记录', sid: 's' + i }))
    originals.push(box.write('client' + i + '/stream.jsonl', ['{broken', '', ...records]))
  }
  const original = fs.readFileSync(originals[0])
  assert.equal(syncSources(db, { ...box.opts, maxDurationMs: 0 }).rowsAdded, 0)
  const opts = { ...box.opts, maxTotalRows: 4, maxTotalBytes: 138, maxDurationMs: 120 }
  let physical = 0
  for (let i = 0; i < 100; i++) {
    const stats = syncSources(db, opts)
    assert.ok(stats.physicalLines <= 4 && stats.bytesRead <= 138)
    physical += stats.physicalLines
    if (i === 8) assert.equal(db.prepare('SELECT count(*) AS n FROM source_cursors').get().n, 6)
    if (!stats.bytesRead) break
  }
  assert.equal(physical, 138)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n, 126)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_fts WHERE l0_fts MATCH ?').get('fixture20').n, 6)
  assert.deepEqual(fs.readFileSync(originals[0]), original)
  fs.appendFileSync(originals[0], '{"text":"continued"}')
  assert.equal(syncSources(db, box.opts).rowsAdded, 0)
  fs.appendFileSync(originals[0], '\n')
  assert.equal(syncSources(db, box.opts).rowsAdded, 1)
  box.write('client0/stream.jsonl', [{ text: 'replaced' }])
  const reset = syncSources(db, box.opts)
  assert.deepEqual(reset.resetStores, ['client0:stream'])
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_fts WHERE l0_fts MATCH ?').get('continued').n, 0)
  assert.equal(db.prepare('SELECT text FROM l0_chunks WHERE ref=?').get('client0:1').text, 'replaced')
})

test('unchanged streams, cards and empty sources need no SQLite writer or sync_round update', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath, { busyTimeoutMs: 0 })
  box.write('alpha/stream.jsonl', [{ text: 'seed' }])
  fs.writeFileSync(path.join(box.repoRoot, 'alpha/tools.jsonl'), '')
  archiveCard(db, box.cardsLogPath, idea, box.opts)
  assert.equal(syncSources(db, box.opts).rowsAdded, 2)
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n
  const previous = changes()
  using writer = openLibraryDb(box.dbPath)
  withTransaction(writer, () => {
    const idle = syncSources(db, box.opts)
    assert.equal(idle.storesScanned, 0)
    assert.equal(idle.bytesRead, 0)
  })
  assert.equal(syncSources(db, box.opts).storesScanned, 0)
  assert.equal(changes(), previous)
  box.write('alpha/tools.jsonl', [{ text: 'first' }])
  assert.equal(syncSources(db, box.opts).rowsAdded, 1)
})

test('a same-size replacement with an identical prefix and an in-place prefix rewrite both invalidate the cursor', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const prefix = { text: 'a'.repeat(4100) }
  const file = box.write('alpha/stream.jsonl', [prefix, { text: 'old' }])
  assert.equal(syncSources(db, box.opts).rowsAdded, 2)
  const next = box.write('alpha/replacement.jsonl', [prefix, { text: 'new' }])
  fs.renameSync(next, file)
  assert.deepEqual(syncSources(db, box.opts).resetStores, ['alpha:stream'])
  assert.equal(db.prepare("SELECT text FROM current_chunks WHERE ref='alpha:2'").get().text, 'new')
  box.write('alpha/stream.jsonl', [{ text: 'b'.repeat(4100) }, { text: 'new' }])
  assert.deepEqual(syncSources(db, box.opts).resetStores, ['alpha:stream'])
  assert.equal(db.prepare("SELECT text FROM current_chunks WHERE ref='alpha:1'").get().text, 'b'.repeat(4100))
})

test('EOF still drains a pending rebuild across limited sync calls', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('alpha/stream.jsonl', [{ text: 'first' }, { text: 'second' }, { text: 'last' }])
  assert.equal(syncSources(db, box.opts).rowsAdded, 3)
  box.write('alpha/stream.jsonl', [{ text: 'short' }])
  const opts = { ...box.opts, maxTotalRows: 1 }
  assert.equal(syncSources(db, opts).rowsAdded, 1)
  assert.equal(syncSources(db, opts).retiredRows, 1)
  assert.equal(syncSources(db, opts).retiredRows, 1)
  syncSources(db, opts)
  assert.equal(db.prepare('SELECT count(*) AS n FROM rebuilds').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n, 1)
  assert.equal(syncSources(db, opts).storesScanned, 0)
})

test('a first line larger than the whole Stop budget progresses without violating it or splitting UTF-8', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const text = '边界🪁'.repeat(71)
  box.write('edge/stream.jsonl', [{ text }, { text: 'done' }])
  for (let i = 0; i < 20; i++) {
    const stats = syncSources(db, { ...box.opts, maxTotalBytes: 65 })
    assert.ok(stats.bytesRead <= 65)
    if (!stats.bytesRead) break
  }
  assert.equal(db.prepare('SELECT text FROM l0_chunks WHERE ref=?').get('edge:1').text, text)
  assert.equal(db.prepare('SELECT text FROM l0_chunks WHERE ref=?').get('edge:2').text, 'done')
})

test('bounded large sync drains through streaming cold start, including physical refs and metadata', () => {
  using box = sandbox()
  box.write('dsh/app/tools.jsonl', Array.from({ length: 4120 }, (_, i) => ({
    ts: i, command: 'npm test', callId: 'x' + i, exitCode: 0, who: 'tool',
  })))
  using db = openLibraryDb(box.dbPath)
  const start = performance.now()
  const stats = syncSources(db, { ...box.opts, maxTotalRows: 10000, maxDurationMs: 10 })
  assert.ok(performance.now() - start < 120)
  assert.ok(stats.rowsAdded < 4120)
  const cold = bootstrapLibrary({ ...box.opts, runIngest: false })
  assert.equal(stats.rowsAdded + cold.rowsAdded, 4120)
  assert.equal(bootstrapLibrary({ ...box.opts, runIngest: false }).rowsAdded, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_fts').get().n, 4120)
  const row = db.prepare('SELECT * FROM l0_chunks WHERE ref=?').get('dsh:app:tools:4120')
  assert.equal(row.ws_name, 'app')
  assert.equal(JSON.parse(row.meta_json).callId, 'x4119')
})

test('six independent archivers share one catalog and return 360 immutable, idempotent refs', async () => {
  using box = sandbox()
  const program = `
    import { openLibraryDb } from '${new URL('./db.mjs', import.meta.url)}'
    import { archiveCard } from '${new URL('./cards.mjs', import.meta.url)}'
    import { resolvePaths } from '${new URL('../config.mjs', import.meta.url)}'
    const opts = { repoRoot: process.argv[1], env: {}, includeLegacy: false }
    const { dbPath, cardsLogPath } = resolvePaths(opts)
    using db = openLibraryDb(dbPath)
    for (let i = 0; i < 60; i++) {
      const tag = 'writer' + process.argv[2] + 'item' + i
      const item = { kind: 'decision', title: tag, summary: tag, eventId: tag, anchors: { symbol: [tag] } }
      const { card, logRef } = archiveCard(db, cardsLogPath, item, opts)
      if (archiveCard(db, cardsLogPath, item, opts).logRef !== logRef) throw Error('wrong retry')
      console.log(JSON.stringify([tag, card.id, logRef]))
    }
  `
  const writers = Array.from({ length: 6 }, (_, i) => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', program, box.repoRoot, String(i)]))
  const results = await Promise.allSettled(writers)
  const refs = new Set()
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
    for (const line of result.value.stdout.trim().split(/\r?\n/)) {
      const [tag, id, ref] = JSON.parse(line)
      const { raw } = readByRef(ref, box.opts)
      assert.equal(raw.cardId, id)
      assert.equal(raw.eventId, tag)
      refs.add(ref)
    }
  }
  assert.equal(refs.size, 360)
  assert.equal(readCardEvents(box.cardsLogPath).length, 360)
  using db = openLibraryDb(box.dbPath)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 360)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('partial P0 log entries cannot prevent later valid archives or deny independent evidence', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('library/cards.jsonl', [
    { op: 'create', eventId: 'bad', cardId: 'C-00000000', payload: { title: 'incomplete' } },
    { op: 'create', eventId: 'complete', cardId: 'C-11223344', ts: 1, payload: idea },
    { op: 'append_evidence', eventId: 'extra', cardId: 'C-11223344', ts: 2, payload: { evidence_refs: ['alpha:2'] } },
  ])
  assert.equal(replayCardsLog(db, box.cardsLogPath), 2)
  assert.deepEqual(getCard(db, 'C-11223344').evidence_refs, ['library:cards:2', 'alpha:2'])
  assert.equal(syncSources(db, box.opts).rowsAdded, 3)
  assert.equal(getCard(db, 'C-00000000'), null)
})

test('near-identical but negated instructions cannot merge into an opposing archive', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const summary = '执行自动同步之前需要先核对当前工作区路径和已有归档卡的作用范围，确认后允许批量更新本地目录'
  const first = archiveCard(db, box.cardsLogPath, { ...idea, summary }, box.opts)
  const second = archiveCard(db, box.cardsLogPath, { ...idea, summary: summary.replace('允许', '不允许') }, box.opts)
  assert.deepEqual(second.conflicts, [first.card.id])
})

test('review: non-string tool metadata cannot wedge the rest of a store', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('edge/stream.jsonl', [
    { sid: 'a', who: 'tool', command: ['node', '--test'], exitCode: 1 },
    { sid: 'b', who: 'tool', testPath: 1, exitCode: 0 },
    { sid: 'd', who: 'user', kind: 'decision', text: '保留其余有效记录' },
  ])
  assert.equal(syncSources(db, box.opts).rowsAdded, 3)
  assert.equal(syncSources(db, box.opts).rowsAdded, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 1)
  assert.deepEqual(JSON.parse(db.prepare("SELECT meta_json FROM l0_chunks WHERE ref='edge:1'").get().meta_json).command, ['node', '--test'])
})

test('review: a long word never exhausts Stop on backtracking and the next batch loses no rows', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('long/stream.jsonl', Array.from({ length: 8 }, (_, ts) => ({ kind: 'decision', text: 'a'.repeat(7500), ts })))
  const start = performance.now()
  let count = syncSources(db, { ...box.opts, maxDurationMs: 120 }).rowsAdded
  const elapsed = performance.now() - start
  assert.ok(elapsed < 120, 'elapsed ' + elapsed + ' ms')
  count += bootstrapLibrary(box.opts).rowsAdded
  assert.equal(count, 8)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 8)
})

test('oversize Chinese line stays within each default Stop budget with exact tail search and complete text', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const text = '汉语'.repeat(320000) + '尾部校验'
  box.write('edge/stream.jsonl', [{ kind: 'decision', text, sid: 'a' }, { text: 'next' }])
  let indexed = 0
  let max = 0
  for (let i = 0; i < 12 && indexed < 2; i++) {
    const before = performance.now()
    const stats = syncSources(db, box.opts)
    max = Math.max(max, performance.now() - before)
    assert.ok(stats.bytesRead <= 262144)
    indexed += stats.rowsAdded
  }
  assert.equal(indexed, 2)
  assert.equal(db.prepare("SELECT text FROM l0_chunks WHERE ref='edge:1'").get().text, text)
  assert.equal(db.prepare("SELECT ref FROM l0_fts WHERE l0_fts MATCH '尾部 校验'").get().ref, 'edge:1')
  assert.ok(max < 120, 'slowest Stop ' + max + ' ms')
})

test('finite deadline includes ingest work even when a read batch fits in memory', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('heavy/stream.jsonl', Array.from({ length: 60 }, (_, ts) => ({ text: 'sample', ts })))
  const start = performance.now()
  const batch = syncSources(db, { ...box.opts, maxDurationMs: 42, runIngest(db, rows) {
    // Deterministic work per row represents nontrivial card projection.
    for (const _row of rows) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3)
  } })
  const elapsed = performance.now() - start
  assert.ok(elapsed < 65, 'ingestion duration: ' + elapsed)
  assert.ok(batch.rowsAdded > 0 && batch.rowsAdded < 32)
  assert.equal(bootstrapLibrary(box.opts).rowsAdded + batch.rowsAdded, 60)
})

test('bounded derived anchors cannot expand a short Stop into thousands of posting writes', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const text = Array.from({ length: 870 }, (_, i) => 'typeSignal' + i).join(' ')
  box.write('edge/stream.jsonl', Array.from({ length: 45 }, (_, i) => ({ kind: 'decision', text, sid: 's' + i })))
  const start = performance.now()
  syncSources(db, box.opts)
  const duration = performance.now() - start
  const count = db.prepare('SELECT count(*) AS n FROM card_anchors GROUP BY card_id LIMIT 1').get().n
  assert.ok(count <= 48, 'unexpected anchors per card: ' + count)
  assert.ok(duration < 120, 'elapsed ' + duration + ' ms')
  bootstrapLibrary(box.opts)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 45)
  assert.equal(db.prepare("SELECT count(*) AS n FROM l0_fts WHERE l0_fts MATCH 'typeSignal869'").get().n, 45)
})

test('one line replaced during rebuild gets a different card ID and old reference stays unavailable', () => {
  using box = sandbox()
  const file = 'agent/stream.jsonl'
  box.write(file, [{ kind: 'decision', text: 'use src/old.js' }])
  bootstrapLibrary(box.opts)
  let oldId
  {
    using db = openLibraryDb(box.dbPath)
    oldId = db.prepare('SELECT id FROM cards').get().id
  }
  fs.unlinkSync(box.dbPath)
  box.write(file, [{ kind: 'decision', text: 'use src/new.js' }])
  bootstrapLibrary(box.opts)
  using db = openLibraryDb(box.dbPath)
  assert.equal(getCard(db, oldId), null)
})

test('live replacement with an identical prefix retires the old index within the Stop budget', t => {
  using box = sandbox()
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    kind: i < 1000 ? 'decision' : 'message', text: '样本 src/file' + i + '.mjs oldTail', ts: i,
  }))
  const file = box.write('agent/stream.jsonl', rows)
  bootstrapLibrary(box.opts)
  const next = box.write('agent/next.jsonl', [...rows.slice(0, 110), { text: 'validTail' }])
  fs.renameSync(next, file)
  using db = openLibraryDb(box.dbPath)
  const start = performance.now()
  const reset = syncSources(db, { ...box.opts, maxTotalRows: 2 })
  const elapsed = performance.now() - start
  t.diagnostic('live replacement: ' + elapsed.toFixed(2) + ' ms')
  assert.ok(elapsed < 120, 'elapsed ' + elapsed + ' ms')
  assert.deepEqual(reset.resetStores, ['agent:stream'])
  assert.equal(reset.rowsAdded, 2)
  assert.equal(bootstrapLibrary(box.opts).rowsAdded, 109)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n, 111)
  assert.equal(db.prepare('SELECT count(*) AS n FROM l0_fts').get().n, 111)
  assert.equal(db.prepare("SELECT count(*) AS n FROM l0_fts WHERE l0_fts MATCH 'validTail'").get().n, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM cards').get().n, 110)
})
