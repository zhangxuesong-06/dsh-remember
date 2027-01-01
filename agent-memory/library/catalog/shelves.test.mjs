import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolvePaths, workspaceInfo } from '../config.mjs'
import { createMcpHandler } from '../mcp-server.mjs'
import { evaluateInjection } from '../trees/inject-tree.mjs'
import { archiveCard, replayCardsLog } from './cards.mjs'
import { openLibraryDb } from './db.mjs'
import { listShelves, refreshShelves } from './shelves.mjs'

const cwd = 'E:/alpha/project'
const other = 'E:/beta/project'

function sandbox() {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'shelves-'))
  const opts = { repoRoot: temp.path, env: {}, includeLegacy: false }
  const { dbPath, cardsLogPath } = resolvePaths(opts)
  const db = openLibraryDb(dbPath)
  function add(title, fields = {}) {
    return archiveCard(db, cardsLogPath, {
      cwd, scope: 'workspace', kind: 'decision', title, summary: title, ...fields,
    }, opts).card.id
  }
  return { db, dbPath, cardsLogPath, add, [Symbol.dispose]() { db.close(); temp.remove() } }
}

function projection(db) {
  return {
    shelves: listShelves(db, { allWorkspaces: true }),
    cards: db.prepare('SELECT id,shelf_id FROM cards ORDER BY id').all(),
  }
}

test('shelves: shared anchors and TF-IDF form deterministic groups across order, replay and repeated refresh', () => {
  const examples = [
    ['first', { anchors: { file: ['src/audio/one.js'], symbol: ['playSound'] } }],
    ['second', { anchors: { file: ['src/audio/two.js'], symbol: ['playSound'] } }],
    ['gamma', { summary: 'socket transport retries' }],
    ['delta', { summary: 'socket transport delay' }],
    ['isolated', { anchors: { dir: ['文档😀'.repeat(15)] } }],
  ]
  using box = sandbox()
  using reversed = sandbox()
  for (const [title, fields] of examples) box.add(title, fields)
  for (const [title, fields] of examples.toReversed()) reversed.add(title, fields)
  const before = fs.readFileSync(box.cardsLogPath)
  const { db } = box
  refreshShelves(db, { force: true, now: 1 })
  const actual = projection(db)
  assert.deepEqual(actual.shelves.map(s => s.card_count), [2, 2, 1])
  const audio = actual.shelves.find(s => s.titles.includes('first'))
  assert.deepEqual(audio.titles.toSorted(), ['first', 'second'])
  assert.ok(audio.label.includes('playsound') && audio.label.includes('src/audio'))
  assert.deepEqual(actual.shelves.find(s => s.titles.includes('gamma')).titles.toSorted(), ['delta', 'gamma'])
  for (const shelf of actual.shelves) {
    assert.ok(Array.from(shelf.label).length <= 24 && shelf.label.isWellFormed())
    assert.equal(shelf.ws_hash, workspaceInfo(cwd).wsHash)
  }
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n
  const writes = changes()
  refreshShelves(db, { force: true, now: 2 })
  assert.equal(changes(), writes)
  refreshShelves(reversed.db, { force: true })
  assert.deepEqual(projection(reversed.db), actual)
  using replayed = openLibraryDb(':memory:')
  replayCardsLog(replayed, box.cardsLogPath)
  refreshShelves(replayed, { force: true })
  assert.deepEqual(projection(replayed), actual)
  assert.deepEqual(fs.readFileSync(box.cardsLogPath), before)
})

test('shelves: ten additions or revisions refresh after cooldown, manual refresh bypasses both gates', () => {
  using box = sandbox()
  const { db, add } = box
  const addOne = n => add('item' + n, { anchors: { dir: ['batch'] } })
  for (let i = 0; i < 9; i++) addOne(i)
  assert.equal(refreshShelves(db, { now: 1 }).refreshed, false)
  addOne(9)
  assert.equal(refreshShelves(db, { now: 2 }).refreshed, true)
  assert.equal(listShelves(db, { cwd })[0].card_count, 10)
  db.exec('UPDATE cards SET updated_ts=updated_ts+1')
  assert.equal(refreshShelves(db, { now: 3 }).refreshed, false)
  assert.equal(refreshShelves(db, { now: 60002 }).refreshed, true)
  addOne(10)
  assert.equal(refreshShelves(db, { now: 60003 }).refreshed, false)
  refreshShelves(db, { now: 60003, force: true })
  assert.equal(listShelves(db, { cwd })[0].card_count, 11)
})

test('shelves: different full paths, legacy short names, global cards and restricted evidence stay isolated', () => {
  using box = sandbox()
  const { db, add } = box
  const anchors = { symbol: ['groupLabel'] }
  add('alpha', { anchors })
  add('beta', { cwd: other, anchors })
  add('short', { cwd: 'project', anchors })
  add('global', { scope: 'global', anchors })
  const restricted = add('hidden', { anchors })
  db.prepare('UPDATE cards SET evidence_json=? WHERE id=?').run('["dsh:private:stream:1"]', restricted)
  const retired = add('retired', { anchors })
  add('replacement', { anchors, supersedes: retired })
  refreshShelves(db, { force: true })
  const titles = opts => listShelves(db, opts).flatMap(s => s.titles).sort()
  assert.deepEqual(titles({}), ['global'])
  assert.deepEqual(titles({ cwd }), ['alpha', 'global', 'replacement'])
  assert.deepEqual(titles({ cwd: other }), ['beta', 'global'])
  assert.deepEqual(titles({ cwd: 'project' }), ['global'])
  assert.deepEqual(titles({ cwd, scope: 'workspace', limit: 1 }), ['alpha', 'replacement'])
  assert.deepEqual(titles({ allWorkspaces: true }), ['alpha', 'beta', 'global', 'replacement', 'short'])
  assert.equal(listShelves(db, { allWorkspaces: true }).length, 4)
  db.exec("UPDATE card_evidence SET stale=1 WHERE card_id IN (SELECT id FROM cards WHERE title='alpha')")
  assert.ok(!titles({ cwd }).includes('alpha'))
  refreshShelves(db, { force: true })
  assert.deepEqual(titles({ cwd }), ['global', 'replacement'])
  assert.equal(db.prepare("SELECT count(*) AS n FROM cards WHERE title IN ('hidden','retired','alpha') AND shelf_id IS NOT NULL").get().n, 0)
})

test('shelves: cluster cap stays within 1..64 per project and never merges unrelated leftovers', () => {
  using box = sandbox()
  for (let i = 0; i < 65; i++) box.add('unique' + i)
  box.add('other', { cwd: other })
  refreshShelves(box.db, { force: true, maxClusters: 0 })
  assert.equal(listShelves(box.db, { cwd })[0].card_count, 1)
  assert.equal(listShelves(box.db, { allWorkspaces: true }).length, 2)
  refreshShelves(box.db, { force: true, maxClusters: 1000 })
  assert.equal(listShelves(box.db, { cwd, limit: 1000 }).length, 64)
})

test('shelves: manual refresh repairs lost assignments, shelves and invalid projection metadata', () => {
  using box = sandbox()
  box.add('check', { summary: 'one two three four common' })
  box.add('verify', { summary: 'alpha beta gamma delta common' })
  const { db } = box
  refreshShelves(db, { force: true })
  const before = projection(db)
  assert.equal(before.shelves.length, 2, 'a weak shared word must not create a graph edge')
  for (const damage of [
    'UPDATE cards SET shelf_id=NULL', 'DELETE FROM shelves',
    "UPDATE meta SET value='{broken' WHERE key='shelves_state'",
  ]) {
    db.exec(damage)
    refreshShelves(db, { force: true })
    assert.deepEqual(projection(db), before)
  }
})

test('shelves: skip a stale plan when another connection changes the catalog before publication', t => {
  using box = sandbox()
  box.add('concurrent')
  using writer = openLibraryDb(box.dbPath, { busyTimeoutMs: 0 })
  const exec = box.db.exec.bind(box.db)
  t.mock.method(box.db, 'exec', sql => {
    if (sql === 'BEGIN IMMEDIATE') writer.exec("UPDATE cards SET status='archived'")
    return exec(sql)
  })
  assert.equal(refreshShelves(box.db, { force: true }).refreshed, false)
  assert.equal(writer.prepare('SELECT count(*) AS n FROM shelves').get().n, 0)
})

test('shelves: first browse indexes a synthetic source before the library directory exists', async () => {
  using box = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'shelves-cold-'))
  const dir = path.join(box.path, 'synthetic')
  fs.mkdirSync(dir)
  const row = { kind: 'decision', text: 'fresh transport rule', workspace: cwd, who: 'user' }
  fs.writeFileSync(path.join(dir, 'stream.jsonl'), JSON.stringify(row) + '\n')
  const handler = createMcpHandler({ repoRoot: box.path, includeLegacy: false, env: {} })
  try {
    const reply = await handler.handleMessage({ id: 1, method: 'tools/call', params: { name: 'library_shelves', arguments: { cwd } } })
    const { shelves } = JSON.parse(reply.result.content[0].text)
    assert.deepEqual(shelves.map(s => s.titles), [[row.text]])
  } finally { handler.close() }
})

test('shelves: a replayed catalog with ten cards refreshes automatically on a resident stats call', async () => {
  using box = sandbox()
  for (let i = 0; i < 10; i++) box.add('event' + i, { anchors: { dir: ['batch'] } })
  assert.deepEqual(listShelves(box.db, { cwd }), [])
  const handler = createMcpHandler({ repoRoot: path.dirname(path.dirname(box.dbPath)), includeLegacy: false, env: {}, resident: true })
  try {
    const reply = await handler.handleMessage({ id: 1, method: 'tools/call', params: { name: 'library_stats' } })
    assert.equal(JSON.parse(reply.result.content[0].text).shelves, 1)
    assert.equal(listShelves(box.db, { cwd })[0].card_count, 10)
  } finally { handler.close() }
})

test('shelves: MCP archive refresh, scoped browse, stats and filtered recall use the same shelf IDs', async () => {
  using box = sandbox()
  const handler = createMcpHandler({ repoRoot: path.dirname(path.dirname(box.dbPath)), includeLegacy: false, env: {} })
  async function call(name, args = {}) {
    const { result } = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  try {
    for (let i = 0; i < 10; i++) {
      await call('library_archive', { cwd, scope: 'workspace', title: 'driver' + i, summary: 'transport ' + i,
        kind: 'decision', anchors: { symbol: ['connectDevice'] } })
    }
    assert.equal((await call('library_stats')).shelves, 1)
    await call('library_remember', { cwd: other, scope: 'workspace', text: 'external transport', anchors: { symbol: ['connectDevice'] } })
    assert.deepEqual((await call('library_shelves')).shelves, [])
    const { shelves } = await call('library_shelves', { cwd })
    assert.equal(shelves.length, 1)
    assert.equal(shelves[0].card_count, 10)
    assert.doesNotMatch(JSON.stringify(shelves), /external/)
    assert.equal((await call('library_shelves', { all_workspaces: true })).shelves.length, 2)
    assert.equal((await call('library_stats')).shelves, 2)
    const query = { query: 'transport', shelf: shelves[0].id, limit: 20 }
    const results = await call('library_recall', { ...query, cwd })
    assert.equal(results.cards.length, 10)
    assert.ok(results.cards.every(row => row.shelf_id === shelves[0].id))
    const foreign = await call('library_recall', { ...query, cwd: other })
    assert.deepEqual(foreign.cards, [])
    assert.deepEqual(foreign.chunks, [])
  } finally { handler.close() }
})

test('shelves: same-session bonus never overrides admission, exclusions, compact or workspace boundaries', () => {
  using box = sandbox()
  const { db, add } = box
  const member = (title, extra = {}) => add(title, {
    anchors: { file: ['src/' + title + '.js'], symbol: ['sharedSymbol'] }, ...extra,
  })
  const previous = member('previous')
  const target = member('target')
  member('marginal', { confidence: 0.50 })
  member('excluded', { exclusions: ['file:src/excluded.js'] })
  member('elsewhere', { cwd: other })
  refreshShelves(db, { force: true })
  const run = (file, extra = {}) => evaluateInjection(db, { adapter: 'codex', sid: 'a', cwd, eventType: 'tool_read',
    tool: { paths: ['src/' + file + '.js'] }, ...extra }).selected[0]
  const initial = run('target')
  assert.equal(initial.card.id, target)
  assert.ok(initial.card.shelf_id)
  db.prepare("INSERT INTO injection_log(ts,mode,adapter,sid,trigger,card_id,hit_channel,score) VALUES(1,'auto','codex','a','T2_read',?,'anchor',1)").run(previous)
  assert.ok(Math.abs(run('target').score - initial.score - 0.08 * initial.card.confidence) < 1e-8)
  for (const extra of [{ sid: 'b' }, { adapter: 'zcode' }, { afterId: 1 }]) assert.equal(run('target', extra).score, initial.score)
  for (const file of ['marginal', 'excluded', 'elsewhere', 'sibling']) assert.equal(run(file), undefined)
  db.prepare('UPDATE card_evidence SET stale=1 WHERE card_id=?').run(previous)
  assert.equal(run('target').score, initial.score)
})
