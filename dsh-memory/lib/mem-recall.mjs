// Shared read-only recall over caller-selected records. No ledger or host dependencies.
const DAY = 864e5
const K1 = 1.25
const B = 0.72
const MIN_COVERAGE = 0.2
const PASSAGE_SIZE = 640
const PASSAGE_OVERLAP = 128
export const QUOTE_SIZE = 192
const COMPACT_HITS = 5
const COMPACT_BYTES = 3072

export const quoteFields = {
  passage: { type: 'boolean', description: '按原文窗口排名，返回紧凑摘录。' },
  compact: { type: 'boolean', description: '只返回限量摘录、角色和原文位置。' },
}
export const rangeField = { type: 'string', description: '摘录的 UTF-16 start:end，原样回读。' }

export function objectToolSchema(properties = {}, required, additionalProperties) {
  const schema = { type: 'object', properties }
  if (required) schema.required = required
  if (additionalProperties !== undefined) schema.additionalProperties = additionalProperties
  return schema
}

const SPEAKERS = { he: 'user', me: 'assistant', act: 'action', meta: 'meta' }
export const speakerOf = (who) => Object.hasOwn(SPEAKERS, who) ? SPEAKERS[who] : who || ''

export function turnKey(record) {
  const turn = record.turnID ?? record.turn
  if (!record.sid || !(typeof turn === 'string' && turn !== '' || Number.isSafeInteger(turn))) return null
  return JSON.stringify([record.store, record.source, record.workspace ?? record.ws, record.sid, turn])
}

export function addPostings(postings, id, terms) {
  // Documents arrive in line order. The last pair holds this document's
  // frequency even when other words occur between repeats.
  for (const term of terms) {
    const posting = postings.get(term)
    if (!posting) postings.set(term, [id, 1])
    else if (posting[posting.length - 2] === id) posting[posting.length - 1]++
    else posting.push(id, 1)
  }
  return terms.length
}

export const inverseFrequency = (count, frequency) => Math.log(1 + (count - frequency + 0.5) / (frequency + 0.5))

export function lexicalScores(terms, { postings, lengths, count, average, k1, b }, hits) {
  const scores = new Map()
  for (const term of terms) {
    const posting = postings.get(term)
    if (posting) scorePosting(scores, posting, lengths, count, average, k1, b, 1, hits)
  }
  return scores
}

export function scorePosting(scores, posting, lengths, count, average, k1 = K1, b = B, weight = 1, hits) {
  const idf = inverseFrequency(count, posting.length / 2) * weight
  for (let index = 0; index < posting.length; index += 2) {
    const id = posting[index], frequency = posting[index + 1], length = lengths[id] || 1
    const score = idf * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + b * length / average)))
    scores.set(id, (scores.get(id) || 0) + score)
    if (hits) hits.set(id, (hits.get(id) || 0) + 1)
  }
}

export function powerDecay(days, { t0, alpha, floor } = {}, stretch = 1, maxFloor = 0.95) {
  const scale = Math.max(0.01, Number(t0 ?? 0.25)) * stretch
  const exponent = Math.max(0, Number(alpha ?? 0.8))
  const base = Math.min(maxFloor, Math.max(0, Number(floor ?? 0.03)))
  return base + (1 - base) * Math.pow(1 + days / scale, -exponent)
}

export const halfLifeBoost = (days, boost, halfLifeDays) => 1 + boost * Math.pow(0.5, days / halfLifeDays)

// 偏移与 String.slice 一致，窗口边界避开 UTF-16 代理对。
function boundary(text, offset) {
  const code = text.charCodeAt(offset)
  const previous = text.charCodeAt(offset - 1)
  return code >= 0xDC00 && code <= 0xDFFF && previous >= 0xD800 && previous <= 0xDBFF ? offset - 1 : offset
}

function* windows(text, size, overlap) {
  for (let start = 0; start < text.length;) {
    const end = boundary(text, Math.min(text.length, start + size))
    yield { start, end }
    if (end === text.length) break
    start = boundary(text, end - overlap)
  }
}

function questionTurn(record) {
  return record.kind === 'message' && record.who === 'user' && /[?？]\s*$/u.test(record.text)
    ? turnKey(record) : null
}

export function createTextSearch(pool, { tokenize, passages, weight = () => 1, key }) {
  const windowsByIndex = passages ? pool.flatMap((record, parent) =>
    [...windows(record.text, PASSAGE_SIZE, PASSAGE_OVERLAP)]
      .filter(({ start, end }) => record.text.slice(start, end).trim())
      .map(({ start, end }) => ({ parent, start, end }))) : null
  const N = windowsByIndex?.length ?? pool.length
  const post = new Map()
  const dl = new Array(N)
  let total = 0
  for (let i = 0; i < N; i++) {
    const window = windowsByIndex?.[i]
    const text = window ? pool[window.parent].text.slice(window.start, window.end) : pool[i].text
    dl[i] = addPostings(post, i, tokenize(text))
    total += dl[i]
  }
  const avg = total / N || 1

  return function search(query, { n = 8, now = Date.now(), rank = {}, exclude } = {}) {
    const qterms = [...new Set(tokenize(query))]
    const {
      minCoverage = MIN_COVERAGE, recencyBoost = 0.5, halfLifeDays = 3,
      coveragePower = 0, b = B, k1 = K1,
    } = rank
    const hitCount = new Map()
    const scores = lexicalScores(qterms, { postings: post, lengths: dl, count: N, average: avg, k1, b }, hitCount)

    function rankHit(index, bm25, coverage) {
      const window = windowsByIndex?.[index]
      const parent = window?.parent ?? index
      const rec = pool[parent]
      const age = Math.max(0, (now - (rec.ts || now)) / DAY)
      const score = bm25 * halfLifeBoost(age, recencyBoost, halfLifeDays) * weight(rec) * coverage ** coveragePower
      return { parent, window, score, coverage }
    }
    const scored = []
    for (const [index, bm25] of scores) {
      const coverage = hitCount.get(index) / qterms.length
      const parent = windowsByIndex?.[index].parent ?? index
      if (coverage < minCoverage || exclude?.(pool[parent])) continue
      scored.push(rankHit(index, bm25, coverage))
    }
    scored.sort((left, right) => right.score - left.score)

    // Only a lone question can bring back its unique, weaker matching reply.
    // Reuse the same postings and retain the question's position.
    const prompt = scored.length === 1 && pool[scored[0].parent]
    const turn = prompt && n > 1 && rank.minCoverage === undefined && questionTurn(prompt)
    if (turn) {
      let reply
      for (const [index, bm25] of scores) {
        const parent = windowsByIndex?.[index].parent ?? index
        const rec = pool[parent]
        if (rec.sid !== prompt.sid || rec.who !== 'assistant' || rec.kind !== 'message'
          || turnKey(rec) !== turn || exclude?.(rec)) continue
        if (reply && reply.parent !== parent) {
          reply = null
          break
        }
        const hit = rankHit(index, bm25, hitCount.get(index) / qterms.length)
        if (!reply || hit.score > reply.score) reply = hit
      }
      if (reply) scored.push(reply)
    }

    const seen = new Set()
    const seenParents = new Set()
    const out = []
    for (const { parent, window, score, coverage } of scored) {
      if (window) {
        if (seenParents.has(parent)) continue
        seenParents.add(parent)
      }
      const rec = pool[parent]
      const dedupe = key ? key(rec, passages) : parent
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      const hit = { ...rec, score, coverage: +coverage.toFixed(2) }
      if (window) hit.passage = { start: window.start, end: window.end }
      out.push(hit)
      if (out.length >= n) break
    }
    return out
  }
}

function quoteRange(record, ref, start, end) {
  return { ref, who: speakerOf(record.who), start, end, text: record.text.slice(start, end) }
}

export function quoteFor(record, query, ref, tokenize) {
  const { text, passage } = record
  if (text.length <= QUOTE_SIZE) return quoteRange(record, ref, 0, text.length)

  // 短线索有逐字命中时优先围绕原话取上下文。
  const exact = query ? text.indexOf(query) : -1
  if (exact !== -1) {
    const margin = Math.max(0, Math.floor((QUOTE_SIZE - query.length) / 2))
    const start = boundary(text, Math.min(text.length - QUOTE_SIZE, Math.max(0, exact - margin)))
    const end = boundary(text, start + QUOTE_SIZE)
    // 调整代理对边界后仍让可放入的逐字命中保持完整。
    if (query.length <= QUOTE_SIZE && exact + query.length > end) {
      return quoteRange(record, ref, exact, boundary(text, Math.min(text.length, exact + QUOTE_SIZE)))
    }
    return quoteRange(record, ref, start, end)
  }

  const offset = passage?.start ?? 0
  const range = text.slice(offset, passage?.end)
  const terms = new Set(tokenize(query))
  let best = { start: 0, end: boundary(range, Math.min(range.length, QUOTE_SIZE)) }
  let bestScore = 0
  for (const window of windows(range, QUOTE_SIZE, 64)) {
    const matches = new Set(tokenize(range.slice(window.start, window.end)).filter((term) => terms.has(term)))
    if (matches.size > bestScore) {
      best = window
      bestScore = matches.size
    }
  }
  return quoteRange(record, ref, offset + best.start, offset + best.end)
}

export function compactQuotes(records, query, { n = 3, refOf, tokenize }) {
  const rows = []
  let bytes = 3 // [] and newline
  for (const record of records.slice(0, compactLimit(n))) {
    const row = JSON.stringify(quoteFor(record, query, refOf(record), tokenize))
    bytes += Buffer.byteLength(row) + Number(rows.length > 0)
    if (bytes > COMPACT_BYTES) break
    rows.push(row)
  }
  return `[${rows.join(',')}]`
}

function parseRange(value, text) {
  const match = /^(\d+):(\d+)$/.exec(value)
  if (!match) return null
  const start = Number(match[1]), end = Number(match[2])
  if (start >= end || end > text.length || boundary(text, start) !== start || boundary(text, end) !== end) return null
  return { start, end }
}

export function serializeRange(record, ref, range) {
  const row = { ...record, text: String(record.text ?? '') }
  const parsed = parseRange(range, row.text)
  if (!parsed) throw new RangeError('range 需要有效的原文位置 start:end。')
  return JSON.stringify(quoteRange(row, ref, parsed.start, parsed.end))
}

export function pageText(record, { offset = 0, limit = 12000 } = {}, continuation) {
  const start = Math.max(0, Number(offset) || 0)
  const size = Math.max(1, Math.min(24000, Number(limit) || 12000))
  const end = start + size
  const text = String(record.text || '')
  return JSON.stringify({ ...record, text: undefined }, null, 2) + '\n' + text.slice(start, end)
    + (end < text.length ? `\n（原文共 ${text.length} 字符；继续 ${continuation}${end}）` : '')
}

export function compactLimit(n) {
  return Math.max(1, Math.min(COMPACT_HITS, Math.trunc(Number(n)) || 3))
}

export function compactRecall(records, query, { tokenize, passages, n, refOf, weight }) {
  const search = createTextSearch(records, { tokenize, passages, weight })
  return compactQuotes(search(query, { n: compactLimit(n) }), query, { n, refOf, tokenize })
}

export function parseSince(value) {
  if (!value) return null
  const match = /^(\d+)([dhm])$/.exec(value)
  if (match) return Date.now() - Number(match[1]) * ({ d: DAY, h: 36e5, m: 6e4 }[match[2]])
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}

export function recallFlags(args) {
  const words = []
  let compact = false
  let passages = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--compact') compact = true
    else if (args[i] === '--rank') {
      if (args[++i] !== 'passage') throw new Error('--rank 需要 passage。')
      passages = true
    } else words.push(args[i])
  }
  return { words, compact, passages }
}
