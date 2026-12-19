// WorkBuddy 派生检索索引：SQLite FTS5 只做索引，stream.jsonl 仍是唯一真相。
// 索引缺失/损坏时调用方回退到原来的全量读取，不阻塞记录。
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { segmentEpisodes, episodeAnnotation, episodeTraces } from './episode-segments.mjs'

const require = createRequire(import.meta.url)
let DatabaseSync
function databaseClass() {
  if (DatabaseSync === undefined) {
    try { ({ DatabaseSync } = require('node:sqlite')) } catch { DatabaseSync = null }
  }
  return DatabaseSync
}

const INDEX = (root) => path.join(root, 'index.db')
export function indexExists(root) {
  return fs.existsSync(INDEX(root)) && !!databaseClass()
}

export function indexFresh(root, maxAge) {
  return indexTransaction(root, null, 'read', db => matchesStream(db, root)
    && Date.now() - Number(db.prepare("SELECT value FROM meta WHERE key='builtAt'").get()?.value) < maxAge) ?? false
}

function matchesStream(db, root) {
  const row = db.prepare("SELECT value FROM meta WHERE key='bytes' AND EXISTS (SELECT 1 FROM meta WHERE key='segments' AND value='2')").get()
  return Number(row?.value || -1) === fs.statSync(path.join(root, 'stream.jsonl')).size
}

function open(root, purpose) {
  const Database = databaseClass()
  if (!Database) return null
  let db
  try {
    db = new Database(INDEX(root), { readOnly: purpose === 'read' })
    // A busy derived index can be rebuilt after Stop. Never wait for a
    // background writer or run schema migrations in a synchronous hook.
    if (purpose !== 'build') {
      db.exec('PRAGMA busy_timeout=0')
      return db
    }
    db.exec('PRAGMA busy_timeout=3000')
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS docs (
        id INTEGER PRIMARY KEY, ts INTEGER, who TEXT, ws TEXT, sid TEXT,
        type TEXT, tool TEXT, episode_id INTEGER, text TEXT
      );
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY, from_line INTEGER, to_line INTEGER,
        start_ts INTEGER, end_ts INTEGER, turns INTEGER, chars INTEGER,
        sid TEXT, ws TEXT, title TEXT, salience REAL, emotion REAL, domain TEXT
      );
    `)
    return db
  } catch { db?.close(); return null }
}

function tokensOf(text, tokenize) {
  return [...new Set(tokenize(text))].slice(0, 200).join(' ')
}

function documentWriter(db, tokenize) {
  const insertDoc = db.prepare('INSERT INTO docs (id,ts,who,ws,sid,type,tool,episode_id,text) VALUES (?,?,?,?,?,?,?,?,?)')
  const insertFts = db.prepare('INSERT INTO docs_fts (rowid,tokens) VALUES (?,?)')
  return (id, row, episodeId) => {
    insertDoc.run(id, row.ts || 0, row.who || '', row.ws || '', row.sid || '',
      row.type || '', row.tool || '', episodeId, String(row.text || ''))
    insertFts.run(id, tokensOf(row.text, tokenize))
  }
}

function writeMeta(db, entries) {
  const write = db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
  for (const [key, value] of Object.entries(entries)) write.run(key, String(value))
}

function episodeWriter(db) {
  const insert = db.prepare(`INSERT OR REPLACE INTO episodes
    (id,from_line,to_line,start_ts,end_ts,turns,chars,sid,ws,title,salience,emotion,domain)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  return e => insert.run(e.id, e.from, e.to, e.startTs, e.endTs, e.turns || 0, e.chars || 0,
    e.sid || '', e.ws || '', e.title || '', e.salience || 0, e.emotion || 0, e.domain || '')
}

export function buildIndex(root, store, tokenize) {
  if (!databaseClass()) return { ok: false, reason: 'node:sqlite unavailable' }
  const db = open(root, 'build')
  if (!db) return { ok: false, reason: 'index open failed' }
  try {
    db.exec('BEGIN')
    db.exec('DELETE FROM docs; DELETE FROM episodes; DELETE FROM meta')
    db.exec(`DROP TABLE IF EXISTS docs_fts; CREATE VIRTUAL TABLE docs_fts USING fts5(tokens, content='')`)
    const insertDoc = documentWriter(db, tokenize)
    const insertEp = episodeWriter(db)
    for (let i = 0; i < store.docs.length; i++) {
      const d = store.docs[i]
      if (!d) continue
      insertDoc(i, d, store.episodeAt?.(i)?.id ?? null)
    }
    for (const e of store.episodes || []) insertEp(e)
    const bytes = store.bytes
    writeMeta(db, { lines: store.docs.length, bytes, builtAt: Date.now(), segments: 2 })
    db.exec('COMMIT')
    return { ok: true, docs: store.docs.length, episodes: (store.episodes || []).length, bytes }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    return { ok: false, reason: error.message }
  } finally { db.close() }
}

// Only speech can extend an episode. Reuse the full builder's boundaries and
// annotations on the last episode (at most 14 utterances) plus the new row.
function appendSpeech(db, id) {
  const last = db.prepare('SELECT id,from_line,to_line FROM episodes ORDER BY id DESC LIMIT 1').get()
  const docs = db.prepare(`SELECT id,ts,who,ws,sid,text FROM docs
    WHERE id>=? AND who IN ('he','me') ORDER BY id`).all(last?.from_line ?? id)
  const segment = segmentEpisodes(docs, { includeWorkspace: true }).at(-1)
  const from = docs[segment.from].id
  const extend = last && from === last.from_line
  const episodeId = extend ? last.id : (last?.id ?? -1) + 1
  const annotation = episodeAnnotation(episodeTraces(docs, segment), segment, true)
  episodeWriter(db)({ ...segment, ...annotation, id: episodeId, from, to: id })
  db.prepare('UPDATE docs SET episode_id=? WHERE id BETWEEN ? AND ?')
    .run(episodeId, extend ? last.to_line + 1 : id, id)
}

export function openPromptIndex(root) {
  return indexExists(root) ? open(root, 'append') : null
}

// Share the connection, never the transaction. End the read snapshot before
// writing the ledger and release the write lock even when the index is stale.
function indexTransaction(root, connection, purpose, query) {
  const write = purpose === 'append'
  const fallback = write ? false : null
  if (!indexExists(root)) return fallback
  const db = connection ?? open(root, purpose)
  if (!db) return fallback
  let active = false
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    active = true
    const result = query(db)
    db.exec(result ? 'COMMIT' : 'ROLLBACK')
    return result
  } catch {
    if (active) try { db.exec('ROLLBACK') } catch {}
    return fallback
  } finally {
    if (!connection) db.close()
  }
}

export function appendIndex(root, row, tokenize, line = JSON.stringify(row) + '\n', connection) {
  if (fs.existsSync(path.join(root, '.index-building'))) return false
  return indexTransaction(root, connection, 'append', db => {
    const get = db.prepare('SELECT value FROM meta WHERE key=?')
    if (get.get('segments')?.value !== '2') return false
    const lines = Number(get.get('lines')?.value || 0)
    const beforeBytes = Number(get.get('bytes')?.value || 0)
    const size = fs.statSync(path.join(root, 'stream.jsonl')).size
    const lineBytes = Buffer.byteLength(line)
    // 索引和流必须只差这一行；多行/少行说明索引已过期，交给重建，不在这里猜。
    if (size - beforeBytes !== lineBytes) return false
    documentWriter(db, tokenize)(lines, row, null)
    if (row.who === 'he' || row.who === 'me') appendSpeech(db, lines)
    writeMeta(db, { lines: lines + 1, bytes: size })
    return true
  })
}

function ftsQuery(cue, tokenize) {
  const terms = [...new Set(tokenize(cue))].slice(0, 32)
  if (!terms.length) return null
  return terms.map((t) => `"${String(t).replace(/"/g, '""')}"`).join(' OR ')
}

function episode(row) {
  return {
    id: row.id, from: row.from_line, to: row.to_line, startTs: row.start_ts, endTs: row.end_ts,
    turns: row.turns, chars: row.chars, sid: row.sid, ws: row.ws, title: row.title,
    salience: row.salience, emotion: row.emotion, domain: row.domain,
  }
}

export function promptIndex(root, cue, tokenize, sid, arrivalLimit, connection) {
  return indexTransaction(root, connection, 'read', db => {
    if (!matchesStream(db, root)) return null
    const opening = sid && !db.prepare("SELECT 1 FROM docs WHERE sid=? AND who='he' LIMIT 1").get(sid)
    const recent = db.prepare('SELECT * FROM episodes ORDER BY end_ts DESC, id LIMIT ?')
      .all(opening ? Math.max(2, arrivalLimit) : 2).map(episode)
    const match = ftsQuery(cue, tokenize)
    const rows = match ? db.prepare(`SELECT d.episode_id,bm25(docs_fts) AS rank
      FROM docs_fts JOIN docs d ON d.id=docs_fts.rowid
      WHERE docs_fts MATCH ? AND d.episode_id IS NOT NULL ORDER BY rank LIMIT 80`).all(match) : []
    const ids = [...new Set(rows.map(row => row.episode_id))]
    const episodes = ids.length
      ? db.prepare(`SELECT * FROM episodes WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map(episode)
      : []
    let arrival = null
    if (opening) {
      const span = db.prepare('SELECT COUNT(*) AS n, SUM(turns) AS says, MIN(start_ts) AS first, MAX(end_ts) AS last FROM episodes').get()
      arrival = { episodes: recent, says: span.says || 0, episodeCount: span.n, firstTs: span.first, lastTs: span.last }
    }
    return { rows, episodes, recent: recent.slice(0, 2), arrival }
  })
}
