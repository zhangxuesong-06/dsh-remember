import { createHash } from 'node:crypto'
import { tok } from '../../../tools/mem-tokenize.mjs'
import { canReadCard, cardFilter, getCard, searchCards } from '../catalog/cards.mjs'
import { extractAnchorsFromText, extractAnchorsFromTool } from '../catalog/anchors.mjs'
import { renderCallSlip } from './call-slip.mjs'

const TRIGGERS = { prompt: 'T1_prompt', tool_read: 'T2_read', tool_write: 'T3_pre_action', tool_fail: 'T3_failure' }
const NOISE = /(?:^|\/)(?:node_modules|\.git|dist)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(?:lock|exe|dll|so|o|obj|png|jpe?g|webp|gif|pdf|zip|woff2?|bin|wasm|pyc)$/i
const normalize = value => String(value ?? '').trim().toLowerCase().replaceAll('\\', '/')
const empty = skippedReason => ({ selected: [], injectText: null, skippedReason })

export function computeUtility({ opened_count, injected_count }) {
  return Math.max(0.55, Math.min(1.2, (opened_count + 3) / (injected_count + 3)))
}

function signals(ctx, trigger) {
  const prompt = ctx.text?.trim() ?? ''
  const { cwd } = ctx
  if (trigger === 'T1_prompt') {
    if (!prompt || (prompt.length <= 8 && /^(?:好[的吧]?|继续|嗯+|ok|yes|谢谢)[。.！! ]*$/i.test(prompt))) return null
    const anchors = extractAnchorsFromText(prompt, { cwd })
    // The directory prefix already voted through the anchor channel. Counting
    // it again in FTS can make a sibling outrank the exact file in the prompt.
    let text = normalize(prompt)
    for (const { type, key } of anchors) {
      if (type === 'file') text = text.replaceAll(key, ' ')
    }
    return { anchors, text }
  }
  const tool = ctx.tool ?? {}
  const paths = (tool.paths ?? []).filter(file => !NOISE.test(normalize(file)))
  if (trigger === 'T2_read' && tool.paths?.length && !paths.length) return null
  const anchors = extractAnchorsFromTool({ ...tool, paths }, { cwd })
  if (!anchors.length) return null
  const text = [tool.query, tool.command, tool.errorText].filter(Boolean).join(' ')
  return { anchors, text }
}

function veto(card, ctx, input) {
  if (!card.exclusions.length) return false
  const prompt = normalize([ctx.text, input.text, ctx.tool?.name, ctx.tool?.command].join(' '))
  const files = input.anchors.filter(a => a.type === 'file').map(a => a.key)
  files.push(...(ctx.tool?.paths ?? []).map(normalize))
  const platform = normalize(ctx.platform ?? process.platform)
  const command = normalize(ctx.tool?.command).replace(/\s+/g, ' ')
  for (const rule of card.exclusions) {
    const value = normalize(rule)
    if (value.startsWith('os:')) {
      if (platform === value.slice(3).trim()) return true
    } else if (value.startsWith('cmd:')) {
      const prefix = value.slice(4).trim()
      if (command === prefix || command.startsWith(prefix + ' ') || prompt.includes(prefix)) return true
    } else if (value.startsWith('file:')) {
      const pattern = value.slice(5).trim()
      const glob = pattern.split('*').map(part => RegExp.escape(part)).join('.*')
      const test = new RegExp('(?:^|/)' + glob + '$', 'u')
      if (files.some(file => test.test(file))) return true
    } else {
      const terms = tok(value)
      if (prompt.includes(value) || (terms.length && terms.every(term => prompt.includes(term)))) return true
    }
  }
  return false
}

// Keep just the rejected IDs for the turn. Prompt text is not copied to SQLite.
export function promptExclusions(db, ctx) {
  if (!ctx.text) return []
  const input = { anchors: extractAnchorsFromText(ctx.text, { cwd: ctx.cwd }), text: ctx.text }
  const exclusions = db.prepare(`SELECT id, exclusions_json FROM cards
    WHERE status='active' AND exclusions_json!='[]'`)
  const blocked = []
  for (const row of exclusions.iterate()) {
    if (veto({ exclusions: JSON.parse(row.exclusions_json) }, ctx, input)) blocked.push(row.id)
  }
  return blocked
}

function scoreCandidate(candidate, card, trigger) {
  const { anchor, fts, hits } = candidate
  const bonus = trigger !== 'T1_prompt' && card.kind === 'dead_end' ? 0.10 : 0
  if (trigger === 'T1_prompt') {
    const r = (0.55 * anchor + 0.45 * fts + bonus) * card.confidence
    return r >= 0.55 || (anchor >= 0.85 && card.confidence >= 0.70) ? r : 0
  }
  const r = (Math.max(anchor, 0.75 * anchor + 0.25 * fts) + bonus) * card.confidence
  if (anchor < 0.55) return 0
  if (trigger === 'T2_read') {
    const exact = hits.some(a => a.type === 'file' || a.type === 'symbol')
    return (exact || fts > 0) && r >= 0.52 ? r : 0
  }
  return hits.some(a => a.type === 'cmd' || a.type === 'error') && r >= 0.45 ? r : 0
}

function dedupeKey(trigger, input, blocked) {
  const keys = input.anchors.map(a => a.type + ':' + a.key).sort()
  if (trigger === 'T1_prompt' && !keys.length) keys.push(normalize(input.text))
  return createHash('sha256').update(JSON.stringify([keys, blocked])).digest('hex').slice(0, 24)
}

function priorShelves(db, cwd, seen) {
  const { where, args } = cardFilter({ cwd })
  const hits = db.prepare(`SELECT c.id,c.shelf_id,c.source,c.evidence_json FROM cards c
    WHERE c.id IN (SELECT value FROM json_each(?)) AND c.shelf_id IS NOT NULL AND ${where}`)
    .all(JSON.stringify([...seen]), ...args)
  return new Set(hits.filter(row => canReadCard(db, row)).map(row => row.shelf_id))
}

export function evaluateInjection(db, ctx, { config = {}, record = false } = {}) {
  const trigger = ctx.trigger ?? TRIGGERS[ctx.eventType]
  if (!trigger || config.mode === 'off') return empty('disabled')
  const input = signals(ctx, trigger)
  if (!input) return empty('noise')
  const adapter = ctx.adapter ?? ''
  const sid = ctx.sid ?? ''
  const ts = ctx.ts ?? Date.now()
  const turn = ctx.turnKey ?? ctx.turnId ?? ''
  const key = dedupeKey(trigger, input, ctx.blocked)
  const recent = db.prepare(`SELECT ts FROM evaluated WHERE adapter=? AND sid=? AND trigger=? AND hit_key=?`)
    .get(adapter, sid, trigger, key)
  if (recent && ts - recent.ts < (config.dedupeWindowMs ?? 60000)) return empty('recent')
  const count = db.prepare(`SELECT count(*) AS n FROM injection_log
    WHERE adapter=? AND sid=? AND turn_key=? AND id>?`).get(adapter, sid, turn, ctx.afterId ?? 0).n
  if (count >= Math.min(2, config.maxSlipsPerTurn ?? 2)) return empty('turn_limit')
  if (record) {
    db.prepare('INSERT OR REPLACE INTO evaluated(adapter,sid,trigger,hit_key,ts) VALUES(?,?,?,?,?)')
      .run(adapter, sid, trigger, key, ts)
  }
  // A path-only T2 has no independent query to corroborate a weak match.
  const anchors = trigger === 'T2_read' && !input.text
    ? input.anchors.filter(a => a.type === 'file' || a.type === 'symbol') : input.anchors
  const candidates = searchCards(db, { anchors, text: input.text, cwd: ctx.cwd ?? '' })
  if (!candidates.length) return empty('no_match')
  // Reuse the session lookup for deduplication and skip shelf joins on a fresh session.
  const previous = db.prepare('SELECT DISTINCT card_id FROM injection_log WHERE adapter=? AND sid=? AND id>?')
    .all(adapter, sid, ctx.afterId ?? 0)
  const seen = new Set(previous.map(row => row.card_id))
  let best, sessionShelves
  for (const match of candidates) {
    if (!match.anchor || ctx.blocked?.includes(match.id)) continue
    if (!match.fts && match.anchor < 0.85) continue
    if (trigger.startsWith('T3') && !match.hits.some(a => a.type === 'cmd' || a.type === 'error')) continue
    if (trigger !== 'T3_failure' && seen.has(match.id)) continue
    const card = getCard(db, match.id)
    let relevance = scoreCandidate(match, card, trigger)
    if (!relevance || veto(card, ctx, input)) continue
    // Shelf affinity may reorder qualified cards, never admit a weak or excluded hit.
    if (card.shelf_id && sid && seen.size) {
      sessionShelves ??= priorShelves(db, ctx.cwd, seen)
      if (sessionShelves.has(card.shelf_id)) relevance += 0.08 * card.confidence
    }
    const score = relevance * computeUtility(card)
    if (best && (score < best.score || (score === best.score && best.card.id < card.id))) continue
    const hitKey = match.hits.sort((a, b) => b.weight - a.weight)[0].key
    const channel = match.fts ? 'hybrid' : 'anchor'
    best = { card, score, relevance, hitKey, channel, trigger }
  }
  if (!best) return empty('no_match')
  best.slip = renderCallSlip(best.card, { key: best.hitKey, trigger }, { maxBytes: config.maxSlipBytes })
  if (!best.slip) return empty('byte_limit')
  return { selected: [best], injectText: config.mode === 'auto' ? best.slip : null }
}
