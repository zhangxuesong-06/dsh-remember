import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { tok } from '../../../tools/mem-tokenize.mjs'
import { workspaceInfo } from '../config.mjs'
import { appendCardEvent } from '../ledger/cards-log.mjs'
import { parseRef, readByRef, readIncremental } from '../ledger/reader.mjs'
import { expandCardAnchors } from './anchors.mjs'
import { verifyPath, withTransaction } from './db.mjs'

const ACTIONS = { create: 'created', append_evidence: 'appended', supersede: 'superseded' }
const KINDS = ['playbook', 'dead_end', 'decision', 'open_thread']
const unique = items => [...new Set(items)]

export function evidenceDigest(raw) {
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex')
}

export function evidenceHashes(db, id) {
  const rows = db.prepare('SELECT ref,digest FROM card_evidence WHERE card_id=?').all(id)
  return Object.fromEntries(rows.map(row => [row.ref, row.digest]))
}

function bindEvidence(db, id, hashes = {}) {
  const bind = db.prepare(`INSERT OR IGNORE INTO card_evidence(card_id,ref,digest,stale)
    VALUES(?,?,?,coalesce((SELECT digest!=? FROM current_chunks WHERE ref=?),0))`)
  for (const [ref, digest] of Object.entries(hashes)) bind.run(id, ref, digest, digest, ref)
}

function snapshot(db, card) {
  return { ...card, hashes: evidenceHashes(db, card.id) }
}

// A ref identifies a physical line, not its contents. On a rebuild the cards
// log may arrive before or after the source. Never attach a feedback snapshot
// to different bytes that now happen to occupy the same line.
function sameEvidence(db, base, opts) {
  const lookup = db.prepare('SELECT digest FROM current_chunks WHERE ref=?')
  return base.evidence_refs.every(ref => {
    const expected = base.hashes?.[ref]
    if (!expected) return false
    const indexed = lookup.get(ref)
    if (indexed) return indexed.digest === expected
    const actual = readByRef(ref, opts)
    return actual && evidenceDigest(actual.raw) === expected
  })
}

export function stableCardId(seed) {
  return 'C-' + createHash('sha256').update(String(seed)).digest('hex').slice(0, 8)
}

export function ftsQuery(text) {
  // Quoted terms keep punctuation, operators and user input out of FTS syntax.
  return unique(tok(text)).filter(term => term.length <= 128).slice(0, 32)
    .map(term => '"' + term + '"').join(' OR ')
}

function list(value = []) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new TypeError('Expected an array of non-empty strings')
  }
  return unique(value.map(item => item.trim()))
}

function field(text, limit) {
  if (typeof text !== 'string') throw new TypeError('Expected card text')
  return Array.from(text.trim().slice(0, limit * 2)).slice(0, limit).join('')
}

function normalizeCard(input, origin) {
  const title = field(input.title, 60)
  const summary = field(input.summary, 160)
  if (!title || !summary || !KINDS.includes(input.kind)) throw new Error('Invalid card kind, title or summary')
  const cwd = input.cwd || input.workspace || ''
  const anchors = expandCardAnchors(input.anchors, { cwd })
  const ws = workspaceInfo(cwd)
  const ws_hash = ws.wsHash || input.ws_hash || input.wsHash || ''
  const ws_name = ws.wsName || input.ws_name || input.wsName || ''
  const scoped = anchors.some(a => a.type === 'file' || a.type === 'dir') && (ws_hash || ws_name)
  const scope = input.scope ?? (scoped ? 'workspace' : 'global')
  if (!['workspace', 'global'].includes(scope) || (scope === 'workspace' && !ws_hash && !ws_name)) {
    throw new Error('Invalid scope or missing workspace')
  }
  const confidence = input.confidence ?? 0.8
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('Invalid confidence')
  return {
    kind: input.kind, title, summary, action_hint: field(input.action_hint ?? '', 100),
    conditions: list(input.conditions), exclusions: list(input.exclusions),
    anchors, evidence_refs: list(input.evidence_refs), pinned: input.pinned ? 1 : 0,
    origin, scope, ws_hash, ws_name, confidence, source: String(input.source ?? ''),
  }
}

export function getCard(db, id) {
  const row = db.prepare('SELECT * FROM cards WHERE id=?').get(id)
  if (!row) return null
  const { evidence_json, exclusions_json, conditions_json, pending_event, ...card } = row
  const anchors = db.prepare(`SELECT anchor_type AS type, anchor_key AS key, weight
    FROM card_anchors WHERE card_id=? ORDER BY rowid`).all(id)
  return {
    ...card, anchors, evidence_refs: JSON.parse(evidence_json),
    exclusions: JSON.parse(exclusions_json), conditions: JSON.parse(conditions_json),
  }
}

function insertCard(db, card, ts) {
  const result = db.prepare(`INSERT INTO cards (
    id, kind, status, origin, scope, title, summary, action_hint, conditions_json,
    exclusions_json, evidence_json, ws_hash, ws_name, source, pinned, confidence,
    created_ts, updated_ts, injected_count, opened_count, last_used_ts
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    card.id, card.kind, card.status ?? 'active', card.origin, card.scope, card.title, card.summary,
    card.action_hint, JSON.stringify(card.conditions), JSON.stringify(card.exclusions),
    JSON.stringify(card.evidence_refs), card.ws_hash, card.ws_name, card.source, card.pinned,
    card.confidence, card.created_ts ?? ts, ts, card.injected_count ?? 0, card.opened_count ?? 0,
    card.last_used_ts ?? 0,
  )
  const tokens = tok([card.title, card.summary, card.action_hint, ...card.conditions].join(' '))
  db.prepare('INSERT INTO cards_fts(rowid,card_id,tokens) VALUES(?,?,?)')
    .run(result.lastInsertRowid, card.id, tokens.join(' '))
  addAnchors(db, card.id, card.anchors)
  bindEvidence(db, card.id, card.hashes)
}

function addAnchors(db, id, anchors) {
  const add = db.prepare(`INSERT OR IGNORE INTO card_anchors(anchor_type,anchor_key,card_id,weight)
    VALUES(?,?,?,?)`)
  for (const { type, key, weight } of anchors) add.run(type, key, id, weight)
}

function extendCard(db, old, extra, ts) {
  const evidence = unique([...old.evidence_refs, ...extra.evidence_refs])
  db.prepare('UPDATE cards SET evidence_json=?, updated_ts=?, pinned=max(pinned,?) WHERE id=?')
    .run(JSON.stringify(evidence), ts, extra.pinned, old.id)
  addAnchors(db, old.id, extra.anchors)
  bindEvidence(db, old.id, extra.hashes)
}

export function upsertDerivedCard(db, input) {
  const card = normalizeCard(input, input.origin === 'cold_start' ? 'cold_start' : 'rule_extracted')
  const refs = card.evidence_refs
  const find = db.prepare('SELECT digest FROM current_chunks WHERE ref=?')
  card.hashes = {}
  if (!refs.length) throw new Error('Missing ledger evidence')
  for (const ref of refs) {
    const parsed = parseRef(ref)
    const row = find.get(ref)
    if (!parsed || parsed.kind === 'cards' || !row) throw new Error('Invalid derived evidence ' + ref)
    card.hashes[ref] = row.digest
  }
  const id = input.id ?? stableCardId(JSON.stringify([card.kind, card.hashes]))
  const ts = input.ts ?? Date.now()
  return withTransaction(db, () => {
    const old = getCard(db, id)
    if (!old) {
      insertCard(db, { ...card, id, status: input.status ?? 'active' }, ts)
    } else if (old.origin !== 'agent_archived' && old.status !== 'superseded') {
      const repeated = refs.some(ref => !old.evidence_refs.includes(ref))
      if (repeated) extendCard(db, old, card, ts)
      if (old.status === 'draft' && repeated && input.status === 'active') {
        db.prepare("UPDATE cards SET status='active' WHERE id=?").run(id)
      }
    }
    return getCard(db, id)
  })
}

function sameScope(a, b) {
  if (a.scope !== b.scope) return false
  if (a.scope === 'global') return true
  return a.ws_hash || b.ws_hash ? a.ws_hash === b.ws_hash : a.ws_name === b.ws_name
}

function coreKeys(card) {
  const hasFile = card.anchors.some(a => a.type === 'file')
  return card.anchors.filter(a => a.type !== 'basename' && !(hasFile && a.type === 'dir'))
}

function similar(a, b) {
  if (a === b) return true
  // Small edits to polarity, versions or thresholds can reverse a conclusion.
  const qualifiers = text => (text.match(/不|别|无|禁止|取消|避免|\b(?:no|never|not|avoid|disable)\b|[<>=!]+|\d+/gi) ?? []).join('|')
  if (qualifiers(a) !== qualifiers(b)) return false
  const left = new Set(tok(a)), right = new Set(tok(b))
  const shared = [...left].filter(term => right.has(term)).length
  return shared > 0 && shared / (left.size + right.size - shared) >= 0.9
}

function decide(db, card, supersedes) {
  if (supersedes) {
    const old = getCard(db, supersedes)
    if (!old || !sameScope(old, card) || old.status === 'superseded') throw new Error('Invalid supersedes target')
    return { op: 'supersede', old, conflicts: [] }
  }
  const keys = coreKeys(card)
  const candidates = new Set()
  const byKey = db.prepare('SELECT card_id FROM card_anchors WHERE anchor_type=? AND anchor_key=?')
  for (const { type, key } of keys) {
    for (const row of byKey.all(type, key)) candidates.add(row.card_id)
  }
  const query = ftsQuery(card.summary)
  if (query) {
    for (const row of db.prepare('SELECT card_id FROM cards_fts WHERE cards_fts MATCH ? ORDER BY rank LIMIT 12').all(query)) {
      candidates.add(row.card_id)
    }
  }
  const conflicts = []
  const stale = db.prepare('SELECT 1 FROM card_evidence WHERE card_id=? AND stale=1')
  for (const id of candidates) {
    if (stale.get(id)) continue
    const old = getCard(db, id)
    if (!old || old.status !== 'active' || !sameScope(old, card)) continue
    const existing = coreKeys(old)
    const shared = keys.filter(a => existing.some(b => a.type === b.type && a.key === b.key)).length
    if (keys.length || existing.length) {
      if (shared < Math.max(keys.length, existing.length) / 2) continue
    } else if (!similar(card.summary, old.summary)) continue
    const matches = old.kind === card.kind && similar(card.summary, old.summary) &&
      old.action_hint === card.action_hint && JSON.stringify(old.exclusions) === JSON.stringify(card.exclusions) &&
      JSON.stringify(old.conditions) === JSON.stringify(card.conditions)
    if (matches) return { op: 'append_evidence', old, conflicts: [] }
    conflicts.push(id)
  }
  return { op: 'create', conflicts }
}

function previousEvent(db, event) {
  if (!event.eventId && !event.dedupeKey) return null
  return db.prepare('SELECT * FROM card_events WHERE event_id=? OR dedupe_key=?')
    .get(event.eventId ?? null, event.dedupeKey ?? null)
}

// Only apply a log entry once. Stop indexing the L0 declaration later must not
// overwrite feedback gathered since the original, synchronous archive call.
export function applyCardEvent(db, event, ref, opts = {}) {
  const { op, cardId, payload } = event
  const ts = Number.isFinite(event.ts) ? event.ts : 0
  if (!payload || typeof cardId !== 'string' || typeof event.eventId !== 'string' || previousEvent(db, event)) return false
  const base = payload.base
  const validBase = !base || (Array.isArray(base.evidence_refs) && sameEvidence(db, base, opts))
  if (!validBase && op !== 'supersede') return false
  if (validBase && base?.id && !getCard(db, base.id)) insertCard(db, base, ts)
  if (Object.hasOwn(ACTIONS, op)) {
    const input = payload.card ?? payload
    const existing = getCard(db, cardId)
    if (op === 'append_evidence' ? !existing : existing) return false
    let card
    try {
      // P0 also allowed sparse append_evidence and incomplete declarations.
      const fields = existing ? { ...existing, evidence_refs: [], ...input } : input
      card = { ...normalizeCard(fields, 'agent_archived'), id: cardId, hashes: { ...input.hashes } }
    } catch {
      return false
    }
    if (!card.evidence_refs.length) {
      card.evidence_refs.push(ref)
      card.hashes[ref] = evidenceDigest(event)
    }
    if (op === 'append_evidence') {
      extendCard(db, existing, card, ts)
    } else {
      insertCard(db, card, ts)
      if (op === 'supersede' && validBase) {
        db.prepare(`UPDATE cards SET status='superseded', superseded_by=?, updated_ts=?, pending_event=NULL
          WHERE id=?`).run(cardId, ts, payload.supersedes)
      }
    }
  } else if (op === 'status_change' || op === 'feedback_snapshot') {
    if (payload.status && !['active', 'draft', 'demoted', 'archived', 'superseded'].includes(payload.status)) return false
    db.prepare(`UPDATE cards SET status=coalesce(?, status), injected_count=coalesce(?, injected_count),
      opened_count=coalesce(?, opened_count), last_used_ts=coalesce(?, last_used_ts), updated_ts=?,
      pending_event=NULL WHERE id=? AND status!='superseded'`).run(
      payload.status ?? null, payload.injected_count ?? null, payload.opened_count ?? null,
      payload.last_used_ts ?? null, ts, cardId,
    )
  } else return false
  db.prepare('INSERT INTO card_events(event_id,dedupe_key,ref,card_id,op) VALUES(?,?,?,?,?)')
    .run(event.eventId, event.dedupeKey ?? null, ref, cardId, op)
  return true
}

export function replayCardsLog(db, cardsLogPath, opts = {}) {
  const lookup = { repoRoot: path.dirname(path.dirname(cardsLogPath)), ...opts }
  verifyPath(cardsLogPath)
  const state = db.prepare("SELECT value FROM meta WHERE key='cards_cursor'")
  const readCursor = () => JSON.parse(state.get()?.value ?? 'null')
  // A new MCP reader should not contend with a writer just to open the catalog.
  // Archives already own the transaction and must check the latest cursor there.
  if (!db.isTransaction && !readIncremental(cardsLogPath, readCursor(), { deadlineMs: 0 }).hasMore) return 0
  let count = 0
  let more
  do {
    more = withTransaction(db, () => {
      const batch = readIncremental(cardsLogPath, readCursor(), { maxPhysicalLines: 2000, maxBytes: 8 * 1024 * 1024 })
      if (batch.missing || !batch.physicalLines) return false
      for (const { line, raw } of batch.rows) {
        if (applyCardEvent(db, raw, 'library:cards:' + line, lookup)) count++
      }
      const { fileIdentity, byteOffset, lineCount, prefixSha256 } = batch
      db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('cards_cursor',?)")
        .run(JSON.stringify({ fileIdentity, byteOffset, lineCount, prefixSha256 }))
      return batch.hasMore
    })
  } while (more)
  return count
}

function appendAndApply(db, log, event, opts) {
  verifyPath(log)
  if (Buffer.byteLength(JSON.stringify(event)) > 2 * 1024 * 1024 - 256) {
    throw new Error('Card event exceeds the ledger replay limit')
  }
  const { record, ref } = appendCardEvent(log, event, opts)
  if (!applyCardEvent(db, record, ref, { repoRoot: path.dirname(path.dirname(log)), ...opts }) && !previousEvent(db, record)) throw new Error('Invalid card event')
  return { action: ACTIONS[record.op], card: getCard(db, record.cardId), logRef: ref }
}

export function archiveCard(db, cardsLogPath, input, opts = {}) {
  const card = normalizeCard(input, 'agent_archived')
  const lookup = { repoRoot: path.dirname(path.dirname(cardsLogPath)), ...opts }
  card.hashes = {}
  for (const ref of card.evidence_refs) {
    const row = readByRef(ref, lookup)
    if (!row) throw new Error('Unknown evidence ref: ' + ref)
    card.hashes[ref] = evidenceDigest(row.raw)
  }
  return withTransaction(db, () => {
    // Serialize the conflict decision as well as the append. A process that
    // died after appending may have left a newer decision only in the log.
    replayCardsLog(db, cardsLogPath, opts)
    const prior = previousEvent(db, input)
    if (prior) {
      const existing = getCard(db, prior.card_id)
      if (opts.dshStores && (!existing || !canReadCard(db, existing, opts.dshStores))) {
        throw new Error('归档来源未授权')
      }
      return { action: ACTIONS[prior.op], card: existing, conflicts: [], logRef: prior.ref }
    }
    const { op, old, conflicts } = decide(db, card, input.supersedes)
    if (old && opts.dshStores && !canReadCard(db, old, opts.dshStores)) throw new Error('归档来源未授权')
    const seed = JSON.stringify([card.scope, card.ws_hash || card.ws_name, card.kind, card.title,
      card.summary, card.anchors, input.supersedes])
    let cardId = op === 'append_evidence' ? old.id : stableCardId(seed)
    if (op !== 'append_evidence') {
      for (let i = 1; getCard(db, cardId); i++) cardId = stableCardId(seed + ':' + i)
    }
    const payload = { card, supersedes: input.supersedes ?? null }
    // A derived card can be referenced before its original source is replayed.
    if (old && old.origin !== 'agent_archived') payload.base = snapshot(db, old)
    const event = { op, cardId, eventId: input.eventId, dedupeKey: input.dedupeKey, payload }
    return { ...appendAndApply(db, cardsLogPath, event, opts), conflicts }
  })
}

function logPath(db, opts) {
  if (opts.cardsLogPath) return opts.cardsLogPath
  const location = db.location()
  if (!location) throw new Error('A cardsLogPath is required for durable feedback')
  return path.join(path.dirname(location), 'cards.jsonl')
}

function writeStatus(db, card, opts, eventId) {
  const { status, injected_count, opened_count, last_used_ts } = card
  const payload = { status, injected_count, opened_count, last_used_ts }
  if (card.origin !== 'agent_archived') payload.base = snapshot(db, card)
  const event = { op: 'status_change', cardId: card.id, ts: card.updated_ts, payload, eventId }
  appendAndApply(db, logPath(db, opts), event, opts)
}

export function flushPendingFeedback(db, opts = {}) {
  return withTransaction(db, () => {
    // A replacement may span multiple Stops. Do not append an unverifiable
    // snapshot or prevent the next batch from restoring or retiring that card.
    const pending = db.prepare(`SELECT id, pending_event FROM cards c
      WHERE pending_event IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM card_evidence e WHERE e.card_id=c.id AND e.stale=1
      ) LIMIT ?`).all(opts.limit ?? 200)
    let flushed = 0
    for (const { id, pending_event } of pending) {
      if (Date.now() >= opts.deadlineMs) break
      writeStatus(db, getCard(db, id), opts, pending_event)
      flushed++
    }
    return flushed
  })
}

export function recordCardDemoted(db, id, opts = {}) {
  return withTransaction(db, () => {
    const eventId = randomUUID()
    const result = db.prepare(`UPDATE cards SET status='demoted', updated_ts=?, pending_event=?
      WHERE id=? AND status='active' AND pinned=0`).run(opts.ts ?? Date.now(), eventId, id)
    const card = getCard(db, id)
    if (result.changes && !opts.defer) writeStatus(db, card, opts, eventId)
    return card
  })
}

export function recordCardOpened(db, id, opts = {}) {
  return withTransaction(db, () => {
    const before = getCard(db, id)
    if (!before) return null
    const pending = db.prepare('SELECT pending_event FROM cards WHERE id=?').get(id).pending_event
    if (pending) writeStatus(db, before, opts, pending)
    const promote = before.status === 'demoted' || before.status === 'draft'
    const ts = opts.ts ?? Date.now()
    db.prepare(`UPDATE cards SET status=?, opened_count=opened_count+1, injected_count=?,
      last_used_ts=?, updated_ts=? WHERE id=?`).run(
      promote ? 'active' : before.status, promote ? 0 : before.injected_count, ts, ts, id,
    )
    db.prepare(`UPDATE injection_log SET opened=1 WHERE id=(
      SELECT id FROM injection_log WHERE card_id=? AND mode='auto' ORDER BY id DESC LIMIT 1
    )`).run(id)
    const card = getCard(db, id)
    if (promote) writeStatus(db, card, opts)
    return card
  })
}

// The host grants access to physical DSH ledgers, independently of search scope.
// A card can cite multiple ledgers or another card's declaration.
export function canReadRef(db, ref, dshStores, visiting = new Set()) {
  const parsed = parseRef(ref)
  if (!parsed) return false
  if (parsed.source === 'dsh') {
    const store = ['dsh', parsed.workspace, parsed.kind].filter(Boolean).join(':')
    return dshStores?.has(store) === true
  }
  if (parsed.kind !== 'cards') return true
  const owner = db.prepare(`SELECT c.id, c.source, c.evidence_json FROM card_events e
    JOIN cards c ON c.id=e.card_id WHERE e.ref=?`).get(ref.trim())
  if (!owner) return false
  if (visiting.has(owner.id)) return true // A declaration normally cites its own physical line.
  return canReadCard(db, owner, dshStores, visiting)
}

export function canReadCard(db, card, dshStores, visiting = new Set()) {
  const refs = card.evidence_refs ?? JSON.parse(card.evidence_json)
  if (card.source === 'dsh' && !refs.some(ref => ref.trim().startsWith('dsh:'))) return false
  visiting.add(card.id)
  const allowed = refs.every(ref => canReadRef(db, ref, dshStores, visiting))
  visiting.delete(card.id)
  return allowed
}

// Shared by lexical, shelf and vector lookups. Callers must also check the
// physical evidence grants with canReadCard before ranking or applying a limit.
export function cardFilter({ cwd, kind, scope, shelf, statuses = ['active'], allWorkspaces = false } = {}) {
  const { wsHash, wsName } = workspaceInfo(cwd)
  const filters = ['c.status IN (SELECT value FROM json_each(?))',
    'NOT EXISTS (SELECT 1 FROM card_evidence e WHERE e.card_id=c.id AND e.stale=1)']
  const args = [JSON.stringify(statuses)]
  if (allWorkspaces !== true) {
    filters.push("(c.scope='global' OR (c.ws_hash!='' AND c.ws_hash=?))")
    args.push(wsHash)
  }
  for (const [column, value] of [['kind', kind], ['scope', scope], ['shelf_id', shelf]]) {
    if (value) {
      filters.push('c.' + column + '=?')
      args.push(value)
    }
  }
  return { where: filters.join(' AND '), args, hasWorkspace: Boolean(wsHash || wsName) }
}

export function searchCards(db, options) {
  const { anchors, text, dshStores, evidenceRefs = [], semantic } = options
  const { where, args, hasWorkspace } = cardFilter(options)
  const matches = new Map()
  function candidate(row) {
    if (!matches.has(row.id)) matches.set(row.id, { id: row.id, hits: [], fts: 0, anchor: 0 })
    return matches.get(row.id)
  }
  const lookup = db.prepare(`SELECT c.id, c.source, c.evidence_json, a.weight FROM card_anchors a JOIN cards c ON c.id=a.card_id
    WHERE a.anchor_type=? AND a.anchor_key=? AND (a.anchor_type!='basename' OR c.scope='workspace')
      AND ${where}`)
  for (const anchor of anchors.slice(0, 48)) {
    if (anchor.type === 'basename' && !hasWorkspace) continue
    for (const row of lookup.all(anchor.type, anchor.key, ...args)) {
      if (!canReadCard(db, row, dshStores)) continue
      const hit = candidate(row)
      hit.hits.push(anchor)
      hit.anchor = Math.max(hit.anchor, Math.min(row.weight, anchor.weight))
    }
  }
  const query = ftsQuery(text)
  if (query) {
    const rows = db.prepare(`SELECT c.id, c.source, c.evidence_json, rank, f.tokens
      FROM cards_fts f JOIN cards c ON c.id=f.card_id
      WHERE cards_fts MATCH ? AND ${where} ORDER BY rank`).iterate(query, ...args)
    // A single common word can be the best result of a sparse query. Scale
    // relative BM25 by query coverage so that it cannot receive a perfect 1.
    const terms = unique(tok(text)).filter(term => term.length <= 128).slice(0, 32)
    let bestRank, count = 0
    for (const row of rows) {
      if (!canReadCard(db, row, dshStores)) continue
      bestRank ??= row.rank
      const words = new Set(row.tokens.split(' '))
      const coverage = terms.filter(t => words.has(t)).length / terms.length
      candidate(row).fts = row.rank / bestRank * coverage
      if (++count === 64) break
    }
  }
  // A term may occur only in the underlying evidence. Offer the same scoped
  // readback as a title match, after cards with direct anchor or text hits.
  if (evidenceRefs.length) {
    const linked = db.prepare(`SELECT DISTINCT c.id, c.source, c.evidence_json
      FROM card_evidence e JOIN cards c ON c.id=e.card_id
      WHERE e.ref IN (SELECT value FROM json_each(?)) AND ${where}`)
    for (const row of linked.iterate(JSON.stringify(evidenceRefs), ...args)) {
      if (canReadCard(db, row, dshStores)) candidate(row)
    }
  }
  if (semantic?.size) {
    const ranked = db.prepare(`SELECT c.id, c.source, c.evidence_json FROM cards c
      WHERE c.id IN (SELECT value FROM json_each(?)) AND ${where}`)
    for (const row of ranked.iterate(JSON.stringify([...semantic.keys()]), ...args)) {
      if (canReadCard(db, row, dshStores)) candidate(row).semantic = semantic.get(row.id)
    }
  }
  return [...matches.values()]
}
