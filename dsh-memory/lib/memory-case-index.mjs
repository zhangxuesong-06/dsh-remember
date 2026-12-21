import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { debuglog } from 'node:util'
import { nodeRuntime, spawnBackground } from './background.mjs'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tokenize } from './tokenize.mjs'
import { readBytes as read, statID, sameVersion } from './mem-journal-files.mjs'
import { digest, key, projectCard, mode } from './memory-cards.mjs'
import { BATCH, caseSource, mapRow, restoredEnd, sourceRoot, streamFile, supportedSource } from './memory-case-source.mjs'
export { caseProject, caseSource, portableCaseFormat, readCaseRef, readEvidence, scopeOf } from './memory-case-source.mjs'

const require = createRequire(import.meta.url)
const debug = debuglog('memory-cases')
const VERSION = 3
const CARD_ROWID_SPAN = 2 ** 40
const GROUP_TERMS = 5 // At most 31 subsets with 8 candidate IDs each.
let cache
const unavailable = () => ({ state: 'unavailable', cards: [] })
const stale = () => ({ state: 'stale', cards: [] })
const indexFile = source => path.join(sourceRoot(source),
  source.origin ? `r${VERSION}-${source.origin.indexKey}.sqlite` : `memory-cases-${source.adapter}-v${VERSION}.sqlite`)

function open(file, readOnly) {
  if (fs.existsSync(file) && fs.realpathSync.native(file) !== file) throw new Error('Index path redirected')
  const db = process.versions.bun
    ? new (require('bun:sqlite').Database)(file, { readonly: readOnly })
    : new (require('node:sqlite').DatabaseSync)(file, { readOnly })
  db.exec('PRAGMA busy_timeout=0')
  return db
}

function openRead(source) {
  const file = indexFile(source)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  const id = stat?.isFile() && statID(stat)
  if (id && cache?.file === file && cache.id === id) return cache.db
  closeCaseIndexCache()
  const db = open(file, true)
  cache = { file, id, db }
  return db
}

export function closeCaseIndexCache() {
  cache?.db.close()
  cache = undefined
}

function hashPrefix(fd, offset) {
  const hash = createHash('sha256')
  for (let start = 0; start < offset;) {
    const bytes = read(fd, start, Math.min(64 * 1024, offset - start))
    if (!bytes.length) throw new Error('Stale source')
    hash.update(bytes)
    start += bytes.length
  }
  return hash
}

export { statID, sameVersion }

function compatibleCursor(stat, prior) {
  return !prior || (prior.identity === statID(stat) && (stat.size > prior.size
    || (stat.size === prior.size && sameVersion(stat, prior))))
}

export const METHOD_EVIDENCE = '\n\n--- 验证原文 ---\n'
export const terms = text => [...new Set(tokenize(String(text).slice(0, 2048)))].slice(0, 64)
const encoded = word => 'x' + Buffer.from(word).toString('hex')
const projectTerm = project => 'p' + digest(project).slice(0, 32)
export const toolGroup = (sid, call, id) => key('tool', sid, sid && call ? call : id)

function saveCard(prepare, project, card) {
  if (!card) return
  const suppressed = prepare('SELECT 1 FROM corrections WHERE project=? AND id=?').get(project, card.id)
  if (suppressed) {
    card.status = 'superseded'
    card.keys = []
  }
  let text = card.summary
  if (card.kind === 'decision' && text.startsWith('method:')) text = text.split(METHOD_EVIDENCE, 1)[0]
  const words = terms([text, ...card.anchors].join(' '))
  const { rowid, fts_id } = prepare(`INSERT INTO cards(id,project,card) VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET card=excluded.card RETURNING rowid,fts_id`)
    .get(card.id, project, JSON.stringify(card))
  if (rowid >= CARD_ROWID_SPAN) throw new Error('Case index rowid exceeds its range')
  const ftsID = words.length * CARD_ROWID_SPAN + rowid
  if (fts_id !== null) prepare('DELETE FROM card_fts WHERE rowid=?').run(fts_id)
  prepare('INSERT INTO card_fts(rowid,project,terms) VALUES (?,?,?)').run(ftsID, projectTerm(project), words.map(encoded).join(' '))
  prepare('UPDATE cards SET fts_id=? WHERE rowid=?').run(ftsID, rowid)
  prepare('DELETE FROM auto_keys WHERE project=? AND id=?').run(project, card.id)
  const auto = prepare('INSERT INTO auto_keys VALUES (?,?,?)')
  for (const value of card.keys) auto.run(project, value, card.id)
}

function applyRow(prepare, event) {
  if (!event) return
  const { project, kind, id, sid, turn, data } = event
  if (kind === 'decision' || kind === 'constraint' || kind === 'correction') {
    if (kind === 'correction' && typeof data.supersedes === 'string') {
      prepare('INSERT OR IGNORE INTO corrections VALUES (?,?)').run(project, data.supersedes)
      const old = prepare('SELECT card FROM cards WHERE id=? AND project=?').get(data.supersedes, project)
      if (old) saveCard(prepare, project, JSON.parse(old.card))
    }
    saveCard(prepare, project, projectCard(kind, id, [event]))
    return
  }
  const put = prepare('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?)')
  const values = prepare('SELECT event FROM events WHERE project=? AND group_id=? ORDER BY ts DESC, id DESC LIMIT 65')
  const groupEvents = group => values.all(project, group).map(row => JSON.parse(row.event))
  if (kind === 'call' || kind === 'result') {
    const group = toolGroup(sid, data.call, id)
    put.run(project, group, id, event.ts, JSON.stringify(event))
    const events = groupEvents(group)
    if (events.length <= 64) {
      const results = events.filter(row => row.kind === 'result')
      const calls = events.filter(row => row.kind === 'call')
      for (const result of results) {
        const matching = result.data.origin ? calls.filter(call => call.id === result.data.origin) : calls
        saveCard(prepare, project, projectCard('tool', result.id, [...matching, result]))
      }
    }
    if (!data.test || kind !== 'result') return
    event = { ...event, kind: 'test', data: data.test }
  }
  if (!sid || turn == null) return
  const group = key('case', sid, turn)
  if (!['request', 'episode', 'test'].includes(event.kind)) return
  if (event.kind === 'request' && typeof event.data.text === 'string') {
    event.data.text = event.data.text.slice(0, 2048)
  }
  put.run(project, group, id, event.ts, JSON.stringify(event))
  const events = groupEvents(group)
  if (events.length > 64) {
    const previous = prepare('SELECT card FROM cards WHERE id=? AND project=?').get(digest(key(project, 'case', group)), project)
    if (previous) {
      const card = JSON.parse(previous.card)
      if (card.status === 'verified') {
        const { test, ...observed } = card
        saveCard(prepare, project, { ...observed, status: 'observed', keys: [], evidence: card.evidence.slice(0, 1) })
      }
    }
    return
  }
  saveCard(prepare, project, projectCard('case', group, events))
}

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cursors (stream TEXT PRIMARY KEY, identity TEXT, offset INTEGER,
      size INTEGER, mtime REAL, ctime REAL, prefix TEXT, skipping INTEGER, gaps INTEGER);
    CREATE TABLE IF NOT EXISTS events (project TEXT, group_id TEXT, id TEXT, ts INTEGER, event TEXT,
      PRIMARY KEY(project,group_id,id));
    CREATE INDEX IF NOT EXISTS events_recent ON events(project,group_id,ts DESC,id DESC);
    CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, project TEXT, card TEXT, fts_id INTEGER);
    CREATE TABLE IF NOT EXISTS corrections (project TEXT, id TEXT, PRIMARY KEY(project,id));
    CREATE TABLE IF NOT EXISTS auto_keys (project TEXT, key TEXT, id TEXT, PRIMARY KEY(project,key,id)) WITHOUT ROWID;
    CREATE VIRTUAL TABLE IF NOT EXISTS card_fts USING fts5(project, terms);
  `)
}

function syncStream(source, prepare, stream, budget, rebuild) {
  let fd
  try { fd = fs.openSync(streamFile(source, stream), 'r') } catch (error) {
    if (error.code === 'ENOENT' && !prepare('SELECT 1 FROM cursors WHERE stream=?').get(stream)) return { used: 0, pending: false }
    throw error
  }
  try {
    const stat = fs.fstatSync(fd)
    const prior = prepare('SELECT * FROM cursors WHERE stream=?').get(stream)
    const initialOffset = prior?.offset || 0
    let offset = initialOffset
    let skipping = prior?.skipping || 0
    let gaps = prior?.gaps || 0
    if (!compatibleCursor(stat, prior)) throw new Error('Stale source')
    if (stat.size === offset || budget === 0) return { used: 0, pending: stat.size > offset, gaps }
    const prefix = hashPrefix(fd, offset)
    if (prior && prefix.copy().digest('hex') !== prior.prefix) throw new Error('Stale source')
    // A rebuild holds the same file and transaction across all batches.
    let used = 0
    do {
      const bytes = read(fd, offset, Math.min(stat.size - offset, budget))
      used += bytes.length
      let start = 0
      const allowEnd = offset + bytes.length === stat.size && restoredEnd(source, stream, stat.size)
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start)
        if (newline === -1 && !allowEnd) break
        const end = newline === -1 ? bytes.length : newline
        if (!skipping) {
          const rowBytes = bytes.subarray(start, end)
          const text = rowBytes.toString('utf8')
          let row
          if (text.trim()) {
            try { row = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { gaps++ }
          }
          if (row && typeof row === 'object') applyRow(prepare, mapRow(source, row, stream, offset + start, digest(rowBytes), rowBytes.length))
        }
        skipping = 0
        start = newline === -1 ? end : end + 1
      }
      if (start === 0 && (skipping || bytes.length === BATCH)) {
        if (!skipping) gaps++
        skipping = 1
        start = bytes.length
      }
      if (rebuild && !start) throw new Error('Incomplete source during rebuild')
      offset += start
      prefix.update(bytes.subarray(0, start))
    } while (rebuild && offset < stat.size)
    const current = fs.statSync(streamFile(source, stream))
    if (statID(current) !== statID(stat) || current.size !== stat.size
      || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) {
      throw new Error('Source changed during indexing')
    }
    prepare('INSERT OR REPLACE INTO cursors VALUES (?,?,?,?,?,?,?,?,?)')
      .run(stream, statID(stat), offset, stat.size, stat.mtimeMs, stat.ctimeMs, prefix.digest('hex'), skipping, gaps)
    return { used, progress: offset - initialOffset, pending: stat.size > offset || !rebuild && !!skipping, gaps }
  } finally { fs.closeSync(fd) }
}

export function syncCaseIndex(source, { rebuild = false } = {}) {
  let db
  try {
    const localRoot = sourceRoot(source)
    source = { ...source, localRoot, projects: new Map(), ledger: digest(key(source.adapter, localRoot)) }
    const file = indexFile(source)
    if (cache?.file === file) closeCaseIndexCache()
    db = open(file, false)
    db.exec('BEGIN IMMEDIATE')
    initialize(db)
    const statements = new Map()
    const prepare = sql => {
      if (!statements.has(sql)) statements.set(sql, db.prepare(sql))
      return statements.get(sql)
    }
    if (rebuild) db.exec('DELETE FROM cursors; DELETE FROM events; DELETE FROM cards; DELETE FROM corrections; DELETE FROM auto_keys; DELETE FROM card_fts')
    let budget = BATCH
    let pending = false
    let gaps = 0
    let consumed = 0
    let progress = 0
    for (const stream of source.streams) {
      const result = syncStream(source, prepare, stream, budget, rebuild)
      consumed += result.used
      progress += result.progress || 0
      if (!rebuild) budget -= result.used
      pending ||= result.pending
      gaps += result.gaps || 0
    }
    // Merge FTS segments within an explicit rebuild, never in a hook's incremental batch.
    if (rebuild) db.exec("INSERT INTO card_fts(card_fts) VALUES('optimize')")
    db.exec('COMMIT')
    return { state: 'ready', pending, gaps, consumed, progress }
  } catch (error) {
    debug('sync failed: %s', error.message)
    return { state: error.message === 'Stale source' || error.code === 'ENOENT' ? 'stale' : 'unavailable' }
  } finally { db?.close() }
}

export function caseWatermark(source) {
  return Object.fromEntries(source.streams.map(stream => {
    try { return [stream, fs.statSync(streamFile(source, stream)).size] }
    catch (error) { return [stream, error.code === 'ENOENT' ? 0 : Infinity] }
  }))
}

function fresh(source, db, options) {
  const { watermark } = options
  const checkTail = source.tailPolicy?.(source, options)
  for (const stream of source.streams) {
    const prior = db.prepare('SELECT * FROM cursors WHERE stream=?').get(stream)
    if (watermark && ((prior?.offset || 0) < watermark[stream] || prior?.gaps)) return false
    let fd
    try {
      fd = fs.openSync(streamFile(source, stream), 'r')
      const stat = fs.fstatSync(fd)
      if (!compatibleCursor(stat, prior)) return false
      const offset = prior?.offset || 0
      const remaining = stat.size - offset
      const readTail = () => read(fd, offset, remaining)
      const allowed = checkTail?.({ db, stream, prior, stat, remaining, readTail })
      if (allowed === true) continue
      if (allowed === false || stat.size > (prior?.size || 0)) return false
      // A cursor can see the full file size after processing only one batch.
      if (remaining && (remaining >= BATCH || readTail().includes(10))) return false
    } catch (error) {
      if (prior || error.code !== 'ENOENT') return false
    } finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  return true
}

function readIndex(source, options, select) {
  if (!source.project) return unavailable()
  let db
  let transaction = false
  try {
    db = openRead(source)
    db.exec('BEGIN')
    transaction = true
    if (!fresh(source, db, options)) return stale()
    return select(db)
  } catch { return unavailable() }
  finally {
    if (transaction) {
      try { db.exec('ROLLBACK') } catch {}
    }
  }
}

// The publication header is indexed even on v3 indexes that included proof logs.
// Filter before ranking. Ordinary cards must never consume a method slot.
export function searchMethodCards(source, tokens, select) {
  return readIndex(source, {}, db => {
    const marker = `project:${projectTerm(source.project)} AND terms:${encoded('method')}`
    const sql = `SELECT cards.card FROM card_fts
      JOIN cards ON cards.rowid=card_fts.rowid % ${CARD_ROWID_SPAN}
      WHERE card_fts MATCH ? AND cards.project=?`
    const visit = (query, match) => {
      const rows = db.prepare(query)
      for (const row of rows.iterate(match, source.project)) {
        const card = JSON.parse(row.card)
        if (card.kind === 'decision' && card.status !== 'superseded' && card.summary.startsWith('method:')) select(card)
      }
    }
    // A full 64-term posting can omit a relevant exclusion at the end of a publication.
    if (tokens.length) {
      const boundary = 64 * CARD_ROWID_SPAN
      visit(`${sql} AND card_fts.rowid<${boundary}`, `${marker} AND terms:(${tokens.map(encoded).join(' OR ')})`)
      visit(`${sql} AND card_fts.rowid>=${boundary}`, marker)
    } else {
      visit(sql, marker)
    }
    return { state: 'ready' }
  })
}

function cacheEntry(map, key, value, limit) {
  if (map.size >= limit && !map.has(key)) map.delete(map.keys().next().value)
  map.set(key, value)
}

// Each row contains one project marker and distinct terms. Within a snapshot,
// one matching row per document length gives SQLite's exact contribution.
const cardLength = rowid => Math.floor(rowid / CARD_ROWID_SPAN)
function weights(db, term, samples) {
  const table = cache.scores.get(term) || []
  const missing = samples.filter(id => table[cardLength(id)] === undefined)
  if (!missing.length) return table
  // A single row needs an integer binding. For multiple lengths, unary + keeps
  // SQLite on one FTS cursor instead of recomputing document frequency per ID.
  // Samples are indexed by length, the high bits of rowid. Limit the FTS
  // cursor to their range even for terms matching most of the index.
  const filter = missing.length === 1 ? 'rowid=CAST(? AS INTEGER)' :
    `rowid BETWEEN ${missing[0]} AND ${missing.at(-1)} AND +rowid IN (${missing.map(() => '?')})`
  const query = db.prepare(`SELECT rowid, bm25(card_fts) AS score FROM card_fts WHERE card_fts MATCH ? AND ${filter}`)
  for (const row of query.all(term, ...missing)) table[cardLength(row.rowid)] = row.score
  cacheEntry(cache.scores, term, table, 128)
  return table
}

function rankLongQuery(db, project, prefix, words, count) {
  const size = db.prepare('SELECT max(rowid) AS size FROM cards').get().size
  if (!size) return []
  if (size >= 2 ** 17 || words.length > 16) {
    const query = db.prepare(`SELECT rowid % ${CARD_ROWID_SPAN} AS id FROM card_fts
      WHERE card_fts MATCH ? ORDER BY bm25(card_fts), id LIMIT ?`)
    return query.all(`${prefix}(${words.join(' OR ')})`, count).map(row => row.id)
  }
  // At most 1 MiB of term bitmaps, plus one length and one running sum per row.
  const { lengths, totals, postings } = cache.long ??= {
    lengths: new Uint8Array(size + 1), totals: new Float64Array(size + 1), postings: new Map(),
  }
  totals.fill(0)
  // With size < 2^17 the low 17 bits hold the entire ID. Pack the length
  // beside it for this transfer only. Stored rowids and v3 indexes stay intact.
  const query = db.prepare('SELECT group_concat(((rowid >> 40) << 17) | (rowid & 131071)) AS ids FROM card_fts WHERE card_fts MATCH ?')
  for (const word of words) {
    const expression = prefix + word
    let posting = postings.get(expression)
    if (!posting) {
      const ids = query.get(expression).ids
      if (!ids) continue
      const samples = []
      const bits = new Uint32Array((size >> 5) + 1)
      // Decode the positive integers directly into the posting. A JS array
      // of all hits would be temporary and can be larger than the bitmap.
      let packed = 0, hits = 0
      for (let i = 0; i <= ids.length; i++) {
        const digit = i < ids.length ? ids.charCodeAt(i) - 48 : -1
        if (digit >= 0) {
          packed = packed * 10 + digit
          continue
        }
        const id = packed & 131071
        const length = packed >>> 17
        samples[length] = length * CARD_ROWID_SPAN + id
        lengths[id] = length
        bits[id >> 5] |= 1 << (id & 31)
        packed = 0
        hits++
      }
      posting = { bits, marker: weights(db, project, samples), scores: weights(db, word, samples) }
      if (hits >= 32) cacheEntry(postings, expression, posting, 64)
    }
    const { bits, marker, scores } = posting
    for (let block = 0; block < bits.length; block++) {
      // Visit only set bits, clearing the lowest match after each addition.
      for (let mask = bits[block]; mask; mask &= mask - 1) {
        const id = block * 32 + 31 - Math.clz32(mask & -mask)
        const length = lengths[id]
        totals[id] = (totals[id] || marker[length]) + scores[length]
      }
    }
  }
  // Ascending IDs and stable sort preserve the rowid tie break.
  const best = []
  for (let id = 1; id <= size; id++) {
    const score = totals[id]
    if (!score || (best.length === count && score >= totals[best[count - 1]])) continue
    best.push(id)
    best.sort((a, b) => totals[a] - totals[b])
    if (best.length > count) best.pop()
  }
  return best
}

function rankCards(db, project, words, count) {
  const version = db.prepare('PRAGMA data_version').get().data_version
  if (cache.version !== version || !Number.isInteger(version)) {
    cache.version = version
    cache.scores = new Map()
    cache.matches = new Map()
    cache.long = undefined
  }
  const prefix = `project:${project} AND terms:`
  const shortest = db.prepare('SELECT rowid FROM card_fts WHERE card_fts MATCH ? ORDER BY rowid LIMIT 8')
  if (words.length > 16) return rankLongQuery(db, project, prefix, words, count)
  let unique = [...new Set(words)]
  if (unique.length > GROUP_TERMS) {
    // Count at most eight hits per term. Empty terms and repeated tokens
    // should not force a bitmap, even if a previous query populated one.
    let sparse = false
    unique = unique.filter(word => {
      if (cache.long?.postings.has(prefix + word)) return true
      const n = shortest.all(prefix + word).length
      if (n && n < 8) sparse = true
      return n
    })
    words = words.filter(word => unique.includes(word))
    if (unique.length > GROUP_TERMS || unique.length === GROUP_TERMS && !sparse) {
      return rankLongQuery(db, project, prefix, words, count)
    }
  }
  // Every top N row is among the N shortest matches of its full subset.
  // Partial masks can only underestimate rows outside the top N.
  const empty = []
  const values = new Map()
  for (let mask = 1; mask < (1 << unique.length); mask++) {
    if (empty.some(seen => (mask & seen) === seen)) continue
    const subset = unique.filter((_, i) => mask & (1 << i)).sort()
    const key = `${prefix}(${subset.join(' AND ')})`
    let ids = cache.matches.get(key)
    if (!ids) {
      ids = shortest.all(key).map(row => row.rowid)
      if (key.length <= 256) cacheEntry(cache.matches, key, ids, 384)
    }
    if (!ids.length) empty.push(mask)
    for (const id of ids.slice(0, count)) values.set(id, (values.get(id) || 0) | mask)
  }
  const ids = [...values.keys()]
  if (new Set(values.values()).size > 1) {
    // Score each distinct term once, then add in the original token order
    // so repetitions and floating-point ties still agree with SQLite.
    const tables = [project, ...unique].map((term, i) => {
      const samples = []
      for (const [id, mask] of values) if (!i || mask & (1 << (i - 1))) samples[cardLength(id)] ??= id
      return weights(db, term, samples)
    })
    for (const [rowid, mask] of values) {
      const length = cardLength(rowid)
      let score = tables[0][length]
      for (const word of words) {
        const i = unique.indexOf(word)
        if (mask & (1 << i)) score += tables[i + 1][length]
      }
      values.set(rowid, score)
    }
    ids.sort((a, b) => values.get(a) - values.get(b) || a % CARD_ROWID_SPAN - b % CARD_ROWID_SPAN)
  }
  return ids.slice(0, count).map(id => id % CARD_ROWID_SPAN)
}

export function searchCases(source, { cue = '', keys = [], watermark, current, limit = 8, tokens, pendingRecall = false } = {}) {
  const count = Math.trunc(Math.max(1, Math.min(8, Number(limit) || 8)))
  return readIndex(source, { watermark, current, pendingRecall }, db => {
    let ids
    if (watermark) {
      const lookup = db.prepare('SELECT id FROM auto_keys WHERE project=? AND key=? LIMIT 9')
      ids = [...new Set(keys.slice(0, 4).flatMap(value => lookup.all(source.project, value).map(row => row.id)))]
      if (ids.length > 8) return { state: 'ready', cards: [] }
    } else {
      const words = (tokens ?? terms(cue).slice(0, 16)).map(encoded)
      ids = words.length ? rankCards(db, projectTerm(source.project), words, count) : []
    }
    const get = db.prepare(`SELECT card FROM cards WHERE project=? AND ${watermark ? 'id' : 'rowid'}=?`)
    return { state: 'ready', cards: ids.map(id => JSON.parse(get.get(source.project, id).card)) }
  })
}

export function runCaseSync(source, rebuild = false, batches = 8) {
  let result
  for (let i = 0; i < batches; i++) {
    result = syncCaseIndex(source, { rebuild: rebuild && i === 0 })
    if (!result.pending || !result.progress) break
  }
  return result
}

const workers = new Map()
export function startCaseSync(adapter, root, format) {
  if (mode() === 'off' || process.env.MEMORY_DISABLE_MAINTENANCE === '1') return
  if (!supportedSource(adapter, format) || !path.isAbsolute(root)) return
  const key = `${adapter}:${root}`
  if (workers.has(key)) return workers.get(key)
  const child = spawnBackground(nodeRuntime('OPENCODE_NODE'),
    [fileURLToPath(import.meta.url), '--sync', adapter, root, ...(format ? [format] : [])],
    error => debug('worker: %s', error.message))
  workers.set(key, child)
  child.once('close', () => workers.delete(key))
  return child
}

// Code splitting can put this worker in a sibling of the public CLI entry.
if (process.argv[2] === '--sync' && process.argv[1] &&
    [import.meta.url, new URL('memory-case-index.mjs', import.meta.url).href].includes(pathToFileURL(process.argv[1]).href)) {
  const [, , , adapter, root, format] = process.argv
  if (supportedSource(adapter, format) && root && path.isAbsolute(root)) {
    const result = runCaseSync(caseSource(adapter, root, undefined, { singleProject: adapter === 'dsh', format }))
    if (result.state !== 'ready' || result.pending) process.exitCode = 1
  }
}
