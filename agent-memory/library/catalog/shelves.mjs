import { createHash } from 'node:crypto'
import { canReadCard, cardFilter } from './cards.mjs'
import { withTransaction } from './db.mjs'

const statuses = ['active', 'draft', 'demoted']
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const byWeight = ([a, x], [b, y]) => y - x || compare(a, b)

function counts(values) {
  const result = new Map()
  for (const key of values) result.set(key, (result.get(key) ?? 0) + 1)
  return result
}

// Fit IDF separately in each scope so an unrelated project cannot change a vote.
function buildGraph(cards) {
  const frequencies = counts(cards.flatMap(card => [...card.terms.keys()]))
  const postings = new Map()
  function index(key, id, weight) {
    if (!postings.has(key)) postings.set(key, [])
    postings.get(key).push([id, weight])
  }
  for (const { id, terms, anchors } of cards) {
    let norm = 0
    for (const [word, tf] of terms) {
      const weight = tf * (1 + Math.log((cards.length + 1) / (frequencies.get(word) + 1)))
      terms.set(word, weight)
      norm += weight * weight
    }
    for (const [word, weight] of terms) {
      const unit = weight / Math.sqrt(norm)
      terms.set(word, unit)
      index('term:' + word, id, unit)
    }
    for (const key of anchors) index(key, id, 1)
  }

  const graph = new Map(cards.map(card => [card.id, new Map()]))
  for (const { id, terms, anchors } of cards) {
    const edges = new Map()
    for (const [word, weight] of terms) {
      for (const [other, unit] of postings.get('term:' + word)) {
        if (other !== id) edges.set(other, (edges.get(other) ?? 0) + unit * weight)
      }
    }
    for (const [other, cosine] of edges) {
      if (cosine < 0.25) edges.delete(other)
      else edges.set(other, 0.6 * cosine)
    }
    for (const key of anchors) {
      for (const [other] of postings.get(key)) {
        if (other !== id) edges.set(other, (edges.get(other) ?? 0) + 1)
      }
    }
    // Common words and directory names can connect every pair. Keep the union
    // of each card's strongest neighbors so graph storage stays linear.
    for (const [other, weight] of [...edges].sort(byWeight).slice(0, 32)) {
      graph.get(id).set(other, weight)
      graph.get(other).set(id, weight)
    }
  }
  return graph
}

function cluster(cards, cap) {
  const graph = buildGraph(cards)
  const labels = new Map(cards.map(card => [card.id, card.id]))
  // In-place votes in stable ID order avoid the A/B swap of synchronous rounds.
  for (let round = 0; round < 10; round++) {
    let changed = false
    for (const [id, neighbors] of graph) {
      if (!neighbors.size) continue
      const votes = new Map()
      for (const [other, weight] of neighbors) {
        const label = labels.get(other)
        votes.set(label, (votes.get(label) ?? 0) + weight)
      }
      const [[winner]] = [...votes].sort(byWeight)
      if (labels.get(id) !== winner) {
        labels.set(id, winner)
        changed = true
      }
    }
    if (!changed) break
  }
  const groups = Map.groupBy(cards, card => labels.get(card.id))
  // Leave overflow cards unassigned rather than manufacture a relation.
  return [...groups.values()].sort((a, b) => b.length - a.length || compare(a[0].id, b[0].id)).slice(0, cap)
}

function describe(group) {
  const anchors = counts(group.flatMap(card => card.anchors))
  const ranked = [...anchors].sort(byWeight).map(([key]) => key)
  const names = ranked.filter(key => /^(dir|symbol):/.test(key)).map(key => key.slice(key.indexOf(':') + 1))
  const terms = counts(group.flatMap(card => [...card.terms.keys()]))
  const topics = new Set([...names, ...[...terms].sort(byWeight).map(([term]) => term)])
  const label = [...topics].slice(0, 2).join(' · ') || group[0].title
  const digest = createHash('sha256').update(JSON.stringify(group.map(c => c.id))).digest('hex')
  return {
    id: 'shelf-' + digest.slice(0, 16), label: Array.from(label).slice(0, 24).join(''),
    anchors: JSON.stringify(ranked.slice(0, 6)), members: group.map(c => c.id),
  }
}

function planShelves(db, cap) {
  const { where, args } = cardFilter({ statuses, allWorkspaces: true })
  const rows = db.prepare(`SELECT c.id,c.source,c.evidence_json,c.scope,c.ws_hash,c.ws_name,c.title,f.tokens
    FROM cards c JOIN cards_fts f ON f.card_id=c.id WHERE ${where} ORDER BY c.id`).all(...args)
  // A shared label must never be derived from a host-specific DSH grant.
  const cards = new Map()
  for (const row of rows) {
    if (!canReadCard(db, row)) continue
    const key = row.scope === 'global' ? 'global' : 'workspace:' + (row.ws_hash || 'short:' + row.ws_name)
    cards.set(row.id, { id: row.id, title: row.title, key, anchors: [], terms: counts(row.tokens.split(' ').filter(Boolean)) })
  }
  for (const row of db.prepare('SELECT card_id,anchor_type,anchor_key FROM card_anchors ORDER BY anchor_type,anchor_key').iterate()) {
    cards.get(row.card_id)?.anchors.push(row.anchor_type + ':' + row.anchor_key)
  }
  const partitions = Map.groupBy(cards.values(), card => card.key)
  return [...partitions.values()].flatMap(partition => cluster(partition, cap).map(describe))
}

export function refreshShelves(db, { force = false, now = Date.now(), maxClusters = 32 } = {}) {
  const cap = Math.min(64, Math.max(1, Math.trunc(maxClusters) || 1))
  const version = () => db.prepare('PRAGMA data_version').get().data_version
  const initial = version()
  const stored = db.prepare("SELECT value FROM meta WHERE key='shelves_state' AND json_valid(value)").get()
  const state = stored ? JSON.parse(stored.value) : null
  if (!force && state && now >= state.ts && now - state.ts < 30000) return { refreshed: false }

  // Compare distinct card revisions, including deletions and stale evidence.
  // Reading the lightweight revision list avoids tokenization on unchanged calls.
  const rows = db.prepare(`SELECT c.id,c.updated_ts,c.status,c.shelf_id,length(c.evidence_json) AS size FROM cards c
    WHERE c.status NOT IN ('archived','superseded')
    AND NOT EXISTS (SELECT 1 FROM card_evidence e WHERE e.card_id=c.id AND e.stale=1)`).all()
  const revision = (card, shelf) => [card.updated_ts, card.status, card.size, shelf].join(':')
  const revisions = Object.fromEntries(rows.map(c => [c.id, revision(c, c.shelf_id)]))
  const old = state?.revisions ?? {}
  let changes = rows.filter(c => revisions[c.id] !== old[c.id]).length
  for (const id of Object.keys(old)) if (!Object.hasOwn(revisions, id)) changes++
  if (!force && changes < 10) return { refreshed: false }
  if (!changes && state?.cap === cap) {
    const intact = db.prepare(`SELECT count(*) AS n FROM shelves WHERE length(label)>0 AND json_valid(top_anchors)`).get()
    if (intact.n === state.count) return { refreshed: false }
  }

  // No write transaction spans the graph computation. Another process may
  // publish first or change the source cards; let the next call retry then.
  const plan = planShelves(db, cap)
  const assigned = new Map()
  for (const shelf of plan) {
    for (const member of shelf.members) assigned.set(member, shelf.id)
  }
  for (const card of rows) revisions[card.id] = revision(card, assigned.get(card.id))
  const next = JSON.stringify({ ts: now, cap, revisions, count: plan.length })
  return withTransaction(db, () => {
    if (version() !== initial) return { refreshed: false }
    const put = db.prepare(`INSERT INTO shelves(id,label,top_anchors,card_count,updated_ts) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET label=excluded.label,top_anchors=excluded.top_anchors,
      card_count=excluded.card_count,updated_ts=excluded.updated_ts
      WHERE label!=excluded.label OR top_anchors!=excluded.top_anchors OR card_count!=excluded.card_count`)
    const assign = db.prepare('UPDATE cards SET shelf_id=? WHERE id IN (SELECT value FROM json_each(?)) AND shelf_id IS NOT ?')
    for (const { id, label, anchors, members } of plan) {
      put.run(id, label, anchors, members.length, now)
      assign.run(id, JSON.stringify(members), id)
    }
    db.prepare('DELETE FROM shelves WHERE id NOT IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(plan.map(s => s.id)))
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('shelves_state',?)").run(next)
    return { refreshed: true, count: plan.length }
  })
}

export function listShelves(db, { cwd, allWorkspaces, scope, limit = Infinity } = {}) {
  const { where, args } = cardFilter({ cwd, allWorkspaces, scope, statuses })
  const rows = db.prepare(`SELECT c.id,c.source,c.evidence_json,c.title,c.scope,c.ws_hash,c.ws_name,
    s.id AS shelf,s.label,s.top_anchors,s.card_count FROM shelves s JOIN cards c ON c.shelf_id=s.id
    WHERE ${where} ORDER BY s.card_count DESC,s.id,c.id`).all(...args)
  const result = []
  for (const [id, group] of Map.groupBy(rows, row => row.shelf)) {
    const first = group[0]
    // A stale or newly restricted member also taints the previously saved label.
    if (group.length !== first.card_count || group.some(row => !canReadCard(db, row))) continue
    const global = first.scope === 'global'
    result.push({
      id, label: first.label, top_anchors: JSON.parse(first.top_anchors), card_count: first.card_count,
      titles: group.slice(0, 3).map(row => row.title), scope: first.scope,
      ws_hash: global ? '' : first.ws_hash, ws_name: global ? '' : first.ws_name,
    })
    if (result.length >= limit) break
  }
  return result
}
