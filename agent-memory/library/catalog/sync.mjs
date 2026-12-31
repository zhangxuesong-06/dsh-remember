import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { tok } from '../../../tools/mem-tokenize.mjs'
import { loadConfig, resolvePaths } from '../config.mjs'
import { discoverSources } from '../ledger/sources.mjs'
import { normalizeRecord, readIncremental } from '../ledger/reader.mjs'
import { openLibraryDb, withTransaction } from './db.mjs'
import { applyCardEvent, evidenceDigest } from './cards.mjs'
import { runIngestTree } from '../trees/ingest-tree.mjs'

const MAX_LINE = 2 * 1024 * 1024

function cursorFor(db, source) {
  return db.prepare(`SELECT file_identity AS fileIdentity, byte_offset AS byteOffset,
    line_count AS lineCount, prefix_sha256 AS prefixSha256, file_path AS filePath
    FROM source_cursors WHERE store_key=?`).get(source.storeKey)
}

function saveCursor(db, source, batch) {
  db.prepare(`INSERT OR REPLACE INTO source_cursors
    (store_key,file_path,file_identity,byte_offset,line_count,prefix_sha256,updated_ts)
    VALUES(?,?,?,?,?,?,?)`).run(source.storeKey, source.filePath, batch.fileIdentity,
    batch.byteOffset, batch.lineCount, batch.prefixSha256, Date.now())
}

function resetStore(db, key) {
  // Refs denote physical lines. After replacement none of the old derived
  // conclusions from those lines may remain eligible for injection.
  const stale = db.prepare(`SELECT DISTINCT c.rowid, c.id FROM cards c, json_each(c.evidence_json) e
    JOIN l0_chunks l ON l.ref=e.value WHERE l.store_key=? AND c.origin!='agent_archived'`).all(key)
  for (const card of stale) {
    db.prepare('DELETE FROM cards_fts WHERE rowid=?').run(card.rowid)
    db.prepare('DELETE FROM cards WHERE id=?').run(card.id)
  }
  db.prepare('UPDATE card_evidence SET stale=1 WHERE ref IN (SELECT ref FROM l0_chunks WHERE store_key=?)').run(key)
  db.prepare('DELETE FROM l0_fts WHERE rowid IN (SELECT rowid FROM l0_chunks WHERE store_key=?)').run(key)
  db.prepare('DELETE FROM l0_chunks WHERE store_key=?').run(key)
  db.prepare('DELETE FROM source_fragments WHERE store_key=?').run(key)
}

// P0 deliberately lets the first complete line exceed maxBytes. Stop has a
// stricter cross-source budget, so retain long first lines as *bytes* across
// calls. Even a multibyte character may straddle two budgets.
function readBounded(db, source, cursor, limits) {
  const { filePath, storeKey } = source
  const { maxBytes, deadlineMs } = limits
  const fragment = db.prepare('SELECT * FROM source_fragments WHERE store_key=?').get(storeKey)
  const stat = fs.statSync(filePath)
  if (!fragment && stat.size <= maxBytes) return readIncremental(filePath, cursor, limits)
  const base = readIncremental(filePath, cursor, { deadlineMs: 0 })
  const partial = base.reset ? null : fragment
  if (base.missing || !base.hasMore) return base
  if (!partial && stat.size - base.byteOffset <= maxBytes) return readIncremental(filePath, cursor, limits)
  const fd = fs.openSync(filePath, 'r')
  try {
    const bytes = Buffer.allocUnsafe(Math.min(maxBytes, stat.size - base.byteOffset, 65536))
    const n = fs.readSync(fd, bytes, 0, bytes.length, base.byteOffset)
    const newline = bytes.subarray(0, n).indexOf(10)
    if (!partial && newline >= 0) return readIncremental(filePath, cursor, limits)
    if (!n || Date.now() >= deadlineMs) return base
    const consumed = newline < 0 ? n : newline + 1
    const size = (partial?.size ?? 0) + consumed
    const data = size > MAX_LINE ? Buffer.alloc(0) : Buffer.concat([partial?.bytes ?? Buffer.alloc(0), bytes.subarray(0, consumed)])
    base.bytesRead = consumed
    base.byteOffset += consumed
    base.hasMore = base.byteOffset < stat.size
    const prefix = Buffer.alloc(Math.min(4096, base.byteOffset))
    fs.readSync(fd, prefix, 0, prefix.length, 0)
    base.prefixSha256 = createHash('sha256').update(prefix).digest('hex')
    if (newline < 0) {
      base.fragment = { size, data }
      return base
    }
    base.lineCount++
    base.physicalLines = 1
    base.oversizedSkipped = size > MAX_LINE ? 1 : 0
    if (data.length) {
      try {
        const raw = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) base.rows.push({ line: base.lineCount, raw })
      } catch {
        // A malformed physical line counts against the budget just as in P0.
      }
    }
    base.skipped = base.rows.length ? 0 : 1
    return base
  } finally {
    fs.closeSync(fd)
  }
}

// Long, repetitive tool output can produce hundreds of thousands of identical
// bigrams. Retain every distinct term for lookup without materializing one
// giant token array. Keep Latin words whole, and overlap CJK by one character.
function searchTokens(text) {
  if (text.length <= 32768) return tok(text).join(' ')
  const terms = new Set()
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 8192, text.length)
    while (end < text.length && /[a-z0-9._-]/i.test(text[end])) end++
    const overlap = end < text.length && /[\u4e00-\u9fff]{2}/.test(text.slice(end - 1, end + 1))
    for (const term of tok(text.slice(start, end))) terms.add(term)
    start = end - Number(overlap)
  }
  return [...terms].join(' ')
}

function indexBatch(db, source, batch, stats, opts) {
  const insert = db.prepare(`INSERT INTO l0_chunks
    (ref,store_key,source,workspace,ws_hash,ws_name,sid,turn_key,who,kind,ts,text,meta_json,digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const index = db.prepare('INSERT INTO l0_fts(rowid,ref,tokens) VALUES(?,?,?)')
  const verify = db.prepare('UPDATE card_evidence SET stale=(digest!=?) WHERE ref=?')
  const rows = []
  for (const { line, raw } of batch.rows) {
    const row = normalizeRecord(source, line, raw)
    if (source.kind === 'cards') {
      if (applyCardEvent(db, raw, row.ref, opts)) stats.cardsReplayed++
      row.text = raw.payload?.card?.summary ?? raw.payload?.summary ?? ''
      row.meta = { op: raw.op, cardId: raw.cardId, eventId: raw.eventId }
    } else {
      if (raw.pin === true) row.meta.pinned = true
      if (raw.truncated || raw.interrupted) row.meta.incomplete = true
      rows.push(row)
    }
    const digest = evidenceDigest(raw)
    verify.run(digest, row.ref)
    const result = insert.run(row.ref, source.storeKey, row.source, row.workspace, row.wsHash,
      row.wsName, row.sid, row.turnKey, row.who, row.kind, row.ts, row.text, JSON.stringify(row.meta), digest)
    row.chunkId = result.lastInsertRowid
    index.run(result.lastInsertRowid, row.ref, searchTokens(row.text))
  }
  if (rows.length && opts.runIngest !== false) {
    const ingest = typeof opts.runIngest === 'function' ? opts.runIngest : runIngestTree
    ingest(db, rows, { mode: opts.mode ?? 'incremental' })
  }
}

function syncOne(db, source, limits, stats, opts) {
  const cursor = cursorFor(db, source)
  const batch = readBounded(db, source, cursor, limits)
  if (batch.missing) return false
  if (batch.reset) {
    resetStore(db, source.storeKey)
    stats.resetStores.push(source.storeKey)
  }
  if (batch.bytesRead || batch.reset) {
    if (batch.fragment) {
      db.prepare('INSERT OR REPLACE INTO source_fragments(store_key,size,bytes) VALUES(?,?,?)')
        .run(source.storeKey, batch.fragment.size, batch.fragment.data)
    } else {
      db.prepare('DELETE FROM source_fragments WHERE store_key=?').run(source.storeKey)
    }
    if (batch.rows.length) indexBatch(db, source, batch, stats, opts)
    saveCursor(db, source, batch)
  }
  stats.rowsAdded += batch.rows.length
  stats.physicalLines += batch.physicalLines
  stats.bytesRead += batch.bytesRead
  stats.skipped += batch.skipped
  stats.oversizedSkipped += batch.oversizedSkipped
  return batch.hasMore && batch.bytesRead > 0
}

export function syncSources(db, opts = {}) {
  const start = Date.now()
  const config = opts.config ?? loadConfig(opts)
  const deadline = Math.min(opts.deadlineMs ?? Infinity, start + (opts.maxDurationMs ?? config.stopSyncBudgetMs))
  const maxRows = opts.maxTotalRows ?? config.stopSyncMaxRows
  const maxBytes = opts.maxTotalBytes ?? config.stopSyncMaxBytes
  const stats = { rowsAdded: 0, storesScanned: 0, resetStores: [], cardsReplayed: 0,
    bytesRead: 0, physicalLines: 0, skipped: 0, oversizedSkipped: 0, roundRobinCursor: 0 }
  if (Date.now() >= deadline || maxRows <= 0 || maxBytes <= 0) return stats
  const sources = discoverSources(opts)
  if (!sources.length || Date.now() >= deadline) return stats
  return withTransaction(db, () => {
    const saved = db.prepare("SELECT value FROM meta WHERE key='sync_round'").get()
    let next = (opts.roundRobinCursor ?? Number(saved?.value ?? 0)) % sources.length
    const active = new Set(sources)
    const scanned = new Set()
    // Bound the indexing and ingest quantum as well as the reader. Estimate
    // the next batch from the slowest observed row and reserve time to commit.
    const timed = Number.isFinite(deadline)
    let quantum = timed ? 1 : 2000
    let slowest = 0
    const reserve = Math.min(16, Math.floor((deadline - start) / 6))
    while (active.size && Date.now() + reserve < deadline && stats.physicalLines < maxRows && stats.bytesRead < maxBytes) {
      const source = sources[next]
      next = (next + 1) % sources.length
      if (!active.has(source)) continue
      scanned.add(source)
      const limits = {
        maxPhysicalLines: Math.min(quantum, maxRows - stats.physicalLines),
        maxBytes: maxBytes - stats.bytesRead, deadlineMs: deadline,
      }
      const before = performance.now()
      const prior = stats.physicalLines
      if (!syncOne(db, source, limits, stats, opts)) active.delete(source)
      if (!timed || stats.physicalLines === prior) continue
      const cost = (performance.now() - before) / (stats.physicalLines - prior)
      slowest = Math.max(slowest, cost)
      const remaining = deadline - Date.now() - reserve
      if (remaining <= slowest) break
      quantum = Math.max(1, Math.min(8, Math.floor(remaining / (slowest * 2))))
    }
    stats.storesScanned = scanned.size
    stats.roundRobinCursor = next
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('sync_round',?)").run(String(next))
    return stats
  })
}

export function bootstrapLibrary(opts = {}) {
  const config = loadConfig(opts)
  using db = openLibraryDb(resolvePaths(opts).dbPath, { busyTimeoutMs: config.writeBusyTimeoutMs })
  const totals = { rowsAdded: 0, cardsReplayed: 0, physicalLines: 0, bytesRead: 0, skipped: 0, oversizedSkipped: 0 }
  for (;;) {
    const batch = syncSources(db, { ...opts, config, mode: 'cold_start', maxDurationMs: Infinity,
      maxTotalRows: 2000, maxTotalBytes: 8 * 1024 * 1024 })
    for (const key of Object.keys(totals)) totals[key] += batch[key]
    if (!batch.bytesRead) break
  }
  totals.cards = db.prepare('SELECT count(*) AS n FROM cards').get().n
  return totals
}

if (import.meta.main && process.argv.includes('--bootstrap')) {
  console.log(JSON.stringify(bootstrapLibrary()))
}
