import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import test from 'node:test'
import { openLibraryDb, ensureSchema, withTransaction } from './db.mjs'
import { normalizeAnchor, expandCardAnchors, extractAnchorsFromText, extractAnchorsFromTool } from './anchors.mjs'

function sandbox() {
  return fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'library-'))
}

test('schema is idempotent, searchable in both FTS tables and safe to reopen read-only', () => {
  using temp = sandbox()
  const file = path.join(temp.path, 'library', 'library.sqlite')
  const db = openLibraryDb(file)
  ensureSchema(db)
  for (const [name, value] of Object.entries({ journal_mode: 'wal', synchronous: 1, foreign_keys: 1, busy_timeout: 1500 })) {
    assert.equal(db.prepare('PRAGMA ' + name).get()[name === 'busy_timeout' ? 'timeout' : name], value)
  }
  for (const name of ['source_cursors', 'l0_chunks', 'shelves', 'cards', 'card_anchors', 'card_vectors', 'injection_log']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + name).get().n, 0)
  }
  for (const table of ['l0_fts', 'cards_fts']) {
    db.prepare('INSERT INTO ' + table + ' VALUES (?, ?)').run('ref', '记忆 引用 récit')
    assert.equal(db.prepare('SELECT tokens FROM ' + table + ' WHERE ' + table + ' MATCH ?').get('记忆 recit').tokens, '记忆 引用 récit')
  }
  db.close()
  using reader = openLibraryDb(file, { readOnly: true, busyTimeoutMs: 13 })
  assert.equal(reader.prepare('PRAGMA busy_timeout').get().timeout, 13)
  assert.throws(() => reader.exec('DELETE FROM cards'), /readonly/i)
})

test('nested failure rolls back the caller transaction', () => {
  using temp = sandbox()
  using db = openLibraryDb(path.join(temp.path, 'library.sqlite'))
  assert.throws(() => withTransaction(db, () => {
    db.exec("INSERT INTO shelves(id,label,updated_ts) VALUES ('x','test',0)")
    withTransaction(db, () => { throw new Error('abort') })
  }), /abort/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM shelves').get().n, 0)
})

test('rejects redirected ancestors before mkdir and existing symlinked database or WAL', () => {
  using temp = sandbox()
  const root = temp.path
  const target = path.join(root, 'target')
  fs.mkdirSync(target)
  const link = path.join(root, 'alias')
  fs.symlinkSync(target, link, 'junction')
  assert.throws(() => openLibraryDb(path.join(link, 'child', 'library.sqlite')), /redirect/i)
  assert.deepEqual(fs.readdirSync(target), [])
  const file = path.join(root, 'library.sqlite')
  for (const suffix of ['', '-wal', '-shm']) {
    fs.symlinkSync(target, file + suffix, 'junction')
    assert.throws(() => openLibraryDb(file), /redirect/i)
    fs.unlinkSync(file + suffix)
  }
})

test('hot writers fail immediately under WAL contention, ordinary writers wait for a short lock', async t => {
  using temp = sandbox()
  const file = path.join(temp.path, 'library.sqlite')
  using writer = openLibraryDb(file, { profile: 'write' })
  using hot = openLibraryDb(file, { profile: 'hot' })
  assert.equal(hot.prepare('PRAGMA busy_timeout').get().timeout, 0)
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    const db = new (require('node:sqlite').DatabaseSync)(workerData)
    db.exec('BEGIN IMMEDIATE')
    parentPort.postMessage('locked')
    parentPort.once('message', () => setTimeout(() => {
      db.exec('COMMIT')
      db.close()
    }, 50))
  `, { eval: true, workerData: file })
  t.after(() => worker.terminate())
  await once(worker, 'message')
  const start = performance.now()
  assert.throws(() => withTransaction(hot, () => {}), error => error.errcode === 5)
  assert.ok(performance.now() - start < 20)
  const released = once(worker, 'exit')
  worker.postMessage('release')
  withTransaction(writer, () => writer.exec("INSERT INTO shelves(id,label,updated_ts) VALUES ('y','ok',0)"))
  await released
  assert.equal(writer.prepare('SELECT label FROM shelves').get().label, 'ok')
})

test('anchors share case, slash, cwd and strength conventions', () => {
  const opts = { cwd: 'E:/Project' }
  assert.equal(normalizeAnchor('file', 'E:\\Project\\src\\..\\ui\\Graph.MJS', opts), 'ui/graph.mjs')
  assert.equal(normalizeAnchor('file', '/a/b/c/d.js'), 'b/c/d.js')
  assert.equal(normalizeAnchor('file', 'E:/Project2/ui/Graph.mjs', opts), '')
  assert.equal(normalizeAnchor('file', '../other/secret.json', opts), '')
  assert.equal(normalizeAnchor('cmd', 'node   --test a.test.mjs'), 'node --test')
  assert.equal(normalizeAnchor('cmd', './memory/run-memory-test.ps1 -Test'), './memory/run-memory-test.ps1')
  assert.equal(normalizeAnchor('error', '2026-12-01T10:20:00Z EPERM: operation not permitted E:/p/app.js:31:2'), 'eperm: operation not permitted')
  assert.equal(normalizeAnchor('error', 'Z_DATA_ERROR'), 'z_data_error')
  const anchors = expandCardAnchors({ file: ['ui/Graph.mjs', 'E:/Project/ui/graph.mjs'] }, opts)
  assert.deepEqual(anchors, [
    { type: 'file', key: 'ui/graph.mjs', weight: 1 },
    { type: 'basename', key: 'graph.mjs', weight: .55 },
    { type: 'dir', key: 'ui', weight: .65 },
  ])
})

test('tool and prompt extraction capture paths, protocol symbols, commands and errors', () => {
  const text = extractAnchorsFromText('检查 `src/Graph.mjs` 的 `backdrop-filter` 和 PreInvocation 与 case_test，运行 node --test')
  const tool = extractAnchorsFromTool({ paths: ['src/Graph.mjs'], command: 'node --test', query: 'PreInvocation', errorText: 'Z_DATA_ERROR' })
  for (const list of [text, tool]) {
    assert.ok(list.some(a => a.type === 'file' && a.key === 'src/graph.mjs'))
    assert.ok(list.some(a => a.type === 'symbol' && a.key === 'preinvocation'))
    assert.ok(list.some(a => a.type === 'cmd' && a.key === 'node --test'))
  }
  assert.ok(text.some(a => a.key === 'backdrop-filter'))
  assert.ok(text.some(a => a.key === 'case_test'))
  assert.ok(tool.some(a => a.type === 'error' && a.key === 'z_data_error'))
})
