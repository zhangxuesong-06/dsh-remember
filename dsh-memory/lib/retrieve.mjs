// BM25 召回、段级预激活和逐字核对，共用持久记录的行号和出处。

import { tokenize } from './tokenize.mjs'
import { episodeItems, episodeSpeech, localClock } from './memory-text.mjs'
import { addPostings, compactLimit, compactQuotes, compactRecall, inverseFrequency, lexicalScores, powerDecay } from './mem-recall.mjs'
import { INDEX_CHARS } from './ledger-records.mjs'

// 幂律衰减：t0 为时间尺度（天），alpha 控制衰减，floor 为分数下限。
// 显著度和情绪拉长时间尺度。默认值与 DSH 配置一致。
export function recencyOf(ageDays, salience = 0, emotion = 0, params = {}) {
  const stretch = 1 + 2 * (salience || 0) + 1.5 * (emotion || 0)
  return powerDecay(Math.max(0, Number(ageDays) || 0), params, stretch)
}

export function search(ledger, query, opts = {}) {
  const {
    limit = 8,
    now = Date.now(),
    includeActs = true,
    episode = null,
    filter,
    minScore = 0.01,
    recency: recParams = {},
  } = opts

  const q = String(query || '')
  const terms = [...new Set(tokenize(q))].slice(0, 48)
  if (!terms.length && episode === null) return []

  const count = ledger.docs.length || 1
  const average = ledger.totalLen / count || 1
  const scores = lexicalScores(terms, { postings: ledger.postings, lengths: ledger.docLen, count, average })

  const phraseCue = q.length >= 4 ? q.slice(0, 24) : ''
  const cands = []
  for (const [id, bm25] of scores) {
    const d = ledger.docs[id]
    if (!d) continue
    if (filter && !filter(d)) continue
    if (!includeActs && d.who === 'act') continue
    if (d.who !== 'he' && d.who !== 'me' && d.who !== 'act') continue
    const ep = ledger.episodeAt(id)
    if (episode !== null && (!ep || ep.id !== episode)) continue
    const salience = ep ? ep.salience : 0
    const emotion = ep ? ep.emotion : 0
    const rehearsals = ep?.rehearsals || 0

    const ageDays = Math.max(0, (now - (d.ts || now)) / 86400000)
    const recency = recencyOf(ageDays, salience, emotion, recParams)
    const rehearse = rehearsals ? 1 + 0.18 * Math.log(1 + rehearsals) : 1
    const whoBoost = d.who === 'act' ? 0.35 : 1

    // 原句里真的出现了这段字（四个字以上才算）
    const phrase = phraseCue && d.text.includes(phraseCue) ? 1.5 : 1

    const score = bm25 * recency * rehearse * whoBoost * (1 + 0.6 * salience) * (1 + 0.4 * emotion) * phrase
    if (score < minScore) continue
    cands.push({ id, score, bm25, recency, salience, emotion, ep: ep ? ep.id : null, who: d.who, ts: d.ts })
  }

  cands.sort((a, b) => b.score - a.score)

  // 同一段最多返回两条。
  const perEp = new Map()
  const picked = []
  for (const c of cands) {
    const k = c.ep === null ? 'x' + c.id : 'e' + c.ep
    const n = perEp.get(k) || 0
    if (n >= 2) continue
    perEp.set(k, n + 1)
    picked.push(c)
    if (picked.length >= limit) break
  }
  return picked
}

export function retrieveQuotes(ledger, query, { passages, n, filter, recency } = {}) {
  const record = (line, doc = ledger.docs[line]) => ({ line, who: doc.who, ts: doc.ts,
    text: ledger.fullText ? ledger.fullText(line) : doc.text })
  const output = { tokenize, n, refOf: row => String(row.line) }
  if (!passages) {
    const hits = search(ledger, query, { limit: compactLimit(n), includeActs: false, filter, recency })
    return compactQuotes(hits.map(({ id }) => record(id)), query, output)
  }
  const records = []
  ledger.docs.forEach((doc, line) => {
    if (!doc || doc.who === 'act' || (filter && !filter(doc))) return
    const row = record(line, doc)
    if (row.text.trim()) records.push(row)
  })
  return compactRecall(records, query, { ...output, passages: true })
}

// 首次预激活只统计本次线索，超过词频上限就停止统计该词。
function cuePostings(docs, terms, maxDf) {
  const wanted = new Set(terms)
  const postings = new Map()
  // 仅预筛分词器产出的中文和点分单词。右词界排除 check → checked，
  // 左侧允许 v2.4.1 命中 2.4.1。完整词界与词频仍由 tokenize 核对。
  const long = terms.some(term => term.length > 256)
  let pattern, size
  function possible(text) {
    if (long || wanted.size > 32) return true
    if (size !== wanted.size) {
      size = wanted.size
      pattern = new RegExp([...wanted].map(t => /\w$/.test(t) ? t.replaceAll('.', '\\.') + '\\b' : t).join('|'))
    }
    return pattern.test(text)
  }
  for (let id = 0; id < docs.length && wanted.size; id++) {
    const tokens = tokenize(docs[id]?.text?.slice(0, INDEX_CHARS), possible)
    if (!tokens.length) continue
    const hits = tokens.filter(term => wanted.has(term))
    addPostings(postings, id, hits)
    if (maxDf) {
      for (const term of hits) if (postings.get(term).length / 2 > maxDf) wanted.delete(term)
    }
  }
  return postings
}

// 预激活只返回旧段线索，单词命中须满足词频上限。
export function priming(ledger, cue, opts = {}) {
  const minIdf = Number(opts.minIdf ?? 0)
  const maxDf = Number(opts.maxDf ?? 0)   // 只认「不那么常见的词」当证据：今天/这个 这种不算
  const terms = [...new Set(tokenize(cue))]
  if (!terms.length || (terms.length === 1 && !maxDf)) return []
  const index = ledger.primingPostings ? ledger.primingPostings() : ledger.postings
  const postings = index ?? cuePostings(ledger.docs, terms, maxDf)

  const N = ledger.docs.length || 1
  const acc = new Map()
  for (const t of terms) {
    const arr = postings.get(t)
    if (!arr) continue
    const df = arr.length / 2
    if (maxDf && df > maxDf) continue   // 「今天/这个」这种遍地都是的词，不当证据
    const idf = inverseFrequency(N, df)
    for (let i = 0; i < arr.length; i += 2) {
      const d = ledger.docs[arr[i]]
      if (!d || d.who === 'act') continue
      const ep = ledger.episodeAt(arr[i])
      if (!ep) continue
      let e = acc.get(ep.id)
      if (!e) { e = { ep, score: 0, terms: new Set(), maxIdf: 0 }; acc.set(ep.id, e) }
      e.score += idf * Math.min(arr[i + 1], 3)
      if (minIdf && idf > e.maxIdf) e.maxIdf = idf
      e.terms.add(t)
    }
  }

  const need = terms.length >= 3 ? 2 : 1
  for (const [id, e] of acc) {
    if (e.terms.size < need || (minIdf && e.maxIdf < minIdf)) acc.delete(id)
  }
  if (!acc.size) return []
  const recent = [...ledger.episodes].sort((a, b) => b.endTs - a.endTs).slice(0, 2)
  return rankPriming(acc.values(), recent, opts)
}

// 倒排与 FTS 各自算段分，共用会话排除、时效和排序规则。
export function rankPriming(groups, recent, opts) {
  const { max = 3, now = Date.now(), excludeSid, excludeIds, freshMin = 20 } = opts
  const minScore = Number(opts.minScore ?? 0)
  const recency = opts.recency || {}
  const freshCut = now - freshMin * 60 * 1000
  const recentIds = new Set(recent.map(e => e.id))

  const out = []
  for (const { ep, score: base } of groups) {
    if (ep.endTs >= freshCut || recentIds.has(ep.id)) continue
    if ((excludeIds && excludeIds.has(ep.id)) || (excludeSid && ep.sid === excludeSid)) continue
    const ageDays = (now - ep.endTs) / 86400000
    const score = base * recencyOf(ageDays, ep.salience, ep.emotion, recency) * (1 + (ep.salience || 0))
    if (score < minScore) continue
    out.push({ ep, score })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, max)
}

// 保留原话时间顺序，线索只决定展示窗口。
export function episodeText(ledger, id, { maxChars = 2200, focus, from = 'head', full } = {}) {
  const episode = ledger.episodes[id]
  if (!episode) return null
  const rendered = []
  const terms = focus ? new Set(tokenize(focus)) : null
  let best = 0
  let bestScore = 0
  let actCount = 0
  let says = 0
  for (const { id: lineId, doc, count, actions } of episodeItems(ledger.docs, episode)) {
    if (count) {
      rendered.push({ line: `　（我动手：${actions}）`, say: false })
      actCount += count
      continue
    }
    const who = doc.who === 'he' ? '你说的' : '我说的'
    const text = ledger.fullText(lineId)
    const at = doc.ts ? localClock(Number(doc.ts) || 0, true) : ''
    if (terms) {
      let score = 0
      for (const term of tokenize(text)) if (terms.has(term)) score++
      if (score > bestScore) { bestScore = score; best = rendered.length }
    }
    rendered.push({ line: `${at ? `〔${at}〕` : ''}${who}：${episodeSpeech(text, full)}`, say: true })
    says++
  }

  const start = Math.max(0, best - 3)
  const end = start ? Math.min(rendered.length, best + 4) : rendered.length
  const tail = !start && from === 'tail'
  const out = []
  let used = 0
  let shown = 0
  for (let i = start; i < end; i++) {
    const { line, say } = rendered[tail ? end - i - 1 : i]
    used += line.length
    if (used > maxChars) {
      out.push(tail ? '……（前面还有，先说这些）' : '……（后面还有，先说到这）')
      break
    }
    out.push(line)
    if (say) shown++
  }
  if (tail) out.reverse()
  if (start) {
    const before = rendered.slice(0, start).filter(item => item.say).length
    const after = rendered.slice(end).filter(item => item.say).length
    if (before) out.unshift(`（前面还有 ${before} 句，没展开）`)
    if (after && !out.at(-1).startsWith('……')) out.push(`（后面还有 ${after} 句，没展开）`)
  }
  return { ep: episode, text: out.join('\n\n'), shown, total: says, acts: actCount }
}

// 逐字核对忽略空格和零宽字符，去引号命中单独标记。
const ZERO = /[\s\u200b-\u200d\ufeff]+/g
const QUOTE_ANY = /[「」『』“”"'‘’]/g
const QUOTE_EDGE = /^[「『“"'（(【\[]+|[」』”"'）)】\]]+$/g

export function normTrace(s, dropQuotes = false) {
  let t = String(s || '').replace(ZERO, '')
  if (dropQuotes) t = t.replace(QUOTE_ANY, '')
  return t
}

// 长贴文（一整段、好几行）不该整段去撞：拆成句子，从最长的往下试。
function probes(raw) {
  const whole = String(raw || '').trim()
  const parts = whole.split(/[\n\r]+/).map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const c of [whole, ...parts]
    .map((s) => s.replace(QUOTE_EDGE, '').trim())
    .filter((s) => s.length >= 3)
    .sort((a, b) => b.length - a.length)) {
    if (!out.some((x) => normTrace(x) === normTrace(c))) out.push(c)
  }
  return out.slice(0, 5)
}

export function traceHits(ledger, raw, filter = () => true, corpusFilter = filter) {
  const needles = probes(raw)
  const scan = (dropQuotes) => {
    const search = needles.map(used => ({ used, needle: normTrace(used, dropQuotes) })).filter(({ needle }) => needle.length >= 3)
    if (!search.length) return { hits: [] }
    let best = search.length - 1
    let hits = []
    for (let i = 0; i < ledger.docs.length; i++) {
      const d = ledger.docs[i]
      if (!d || !d.text || !filter(d)) continue
      const full = ledger.fullText ? ledger.fullText(i) : d.text
      const normalized = normTrace(full, dropQuotes)
      let match = 0
      while (match <= best && !normalized.includes(search[match].needle)) match++
      if (match > best) continue
      if (match < best) { hits = []; best = match }
      hits.push({ id: i, d, text: full })
    }
    return { hits, used: search[best].used }
  }

  // 用户引用助手的长消息时，依据三个片段标记转发。工具调用不算发言。
  let corpus = null
  const meCorpus = () => {
    if (corpus === null) {
      corpus = ledger.docs
        .filter((d) => d && d.who === 'me' && (!corpusFilter || corpusFilter(d)))
        .map((d) => normTrace(d.text))
        .join('\u0000')
    }
    return corpus
  }
  const looksForwarded = (h) => {
    if (h.d.who !== 'he') return false
    const t = normTrace(h.text)
    if (t.length < 120) return false
    const [a, b, c] = [0.3, 0.5, 0.7].map((p) => t.slice(Math.floor(t.length * p) - 20, Math.floor(t.length * p) + 20))
    if (!a || !b || !c || a.length < 30 || b.length < 30 || c.length < 30) return false
    const src = meCorpus()
    if (!src) return false
    return src.includes(a) && src.includes(b) && src.includes(c)
  }

  for (const [mode, dropQuotes] of [['exact', false], ['loose', true]]) {
    const { hits, used } = scan(dropQuotes)
    if (!hits.length) continue
    for (const hit of hits) {
      hit.speech = hit.d.who === 'he' || hit.d.who === 'me'
      hit.forwarded = hit.speech && looksForwarded(hit)
    }
    return { mode, used, hits }
  }
  return { mode: null, used: null, hits: [] }
}
