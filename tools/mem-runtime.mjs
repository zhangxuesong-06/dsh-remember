// OpenCode 插件与 CLI 共用的存储与检索。
//
// 设计跟 dsh-memory 一致：
//   原文只追加；摘要只当索引；真相永远回原话。
//
// 存储位置是全局的（~/.opencode-mem），每条记录带 ws 标签。
// 换文件夹不该等于换一个人——ws 只用来过滤，不用来隔离。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { openJournal, scanFile, sha256 } from './mem-journal-write.mjs'
import { withMutableState } from './mem-journal-state.mjs'
import { readBlob } from './mem-artifacts.mjs'
import { facetsOf, parseScope, matchScope, expandQuery, buildMap, vocabFromAliases, suggestAlias } from './mem-facets.mjs'
import { buildAssoc, expandAssoc, assocStats } from './mem-assoc.mjs'
import { tok } from './mem-tokenize.mjs'
import { addPostings, scorePosting, compactLimit, compactQuotes, compactRecall, halfLifeBoost, powerDecay } from './mem-recall.mjs'

export { tok }

export const ROOT = process.env.OPENCODE_MEM_HOME || defaultRoot()

function defaultRoot() {
  const shared = path.join(os.homedir(), '.agent-memory', 'opencode')
  const legacy = path.join(os.homedir(), '.opencode-mem')
  // 迁移完成后自动走共享仓库；迁移前继续用旧目录。
  return fs.existsSync(shared) ? shared : legacy
}
export const STREAM = path.join(ROOT, 'stream.jsonl')
export const MARKS = path.join(ROOT, 'marks.jsonl')
export const PINS = path.join(ROOT, 'pins.json')
export const ALIASES = path.join(ROOT, 'aliases.json')
export const ASSOC = path.join(ROOT, 'assoc.json')
export const TOOLS = path.join(ROOT, 'tools.jsonl')
export const DIAG = path.join(ROOT, 'diag.log')
export const journal = withMutableState(openJournal(ROOT, extendCache))

export function ensure() {
  fs.mkdirSync(ROOT, { recursive: true })
}

export function diag(msg) {
  try {
    ensure()
    fs.appendFileSync(DIAG, `${new Date().toISOString()} ${msg}\n`, 'utf8')
  } catch {}
}

const fileStamp = s => s && `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
const rowCache = new Map()

// Extend only the exact prefix just verified under the writer lock. Keep previous snapshots intact.
function extendCache(name, old, next, tail, stat) {
  const cached = rowCache.get(name)
  if (!cached || cached.hash !== old?.sha256 || cached.rows.length + cached.pending.length !== old.records) return
  for (const line of tail.toString('utf8').trim().split('\n')) cached.pending.push(JSON.parse(line))
  cached.stamp = fileStamp(stat)
  cached.hash = next.sha256
}

function readRows(name) {
  const file = path.join(ROOT, name)
  const stamp = fileStamp(fs.statSync(file, { throwIfNoEntry: false }))
  const cached = rowCache.get(name)
  if (cached && cached.stamp === stamp) {
    if (cached.pending.length) cached.rows = cached.rows.concat(cached.pending.splice(0))
    return cached.rows
  }
  const { rows, bytes } = scanFile(file)
  rowCache.set(name, { stamp, rows, hash: sha256(bytes), pending: [] })
  return rows
}

export const readAll = () => readRows('stream.jsonl')
export const readMarks = () => readRows('marks.jsonl')
export const readTools = () => readRows('tools.jsonl')

// Restoring one session must not populate the full text and tool caches.
// Keep a partial line in the buffer so neither UTF-8 nor a quoted ID is split.
export function readSession(sid, tools = false) {
  const name = tools ? 'tools.jsonl' : 'stream.jsonl'
  const file = path.join(ROOT, name)
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.size) return []
  if (typeof sid !== 'string' || rowCache.get(name)?.stamp === fileStamp(stat)) {
    return readRows(name).filter(row => row.sid === sid)
  }
  const quoted = JSON.stringify(sid)
  const possible = block => block.includes(quoted) || block.includes('\\u') || block.includes('\\/')
  const rows = []
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    let buffer = Buffer.allocUnsafe(Math.min(size, 128 * 1024)), used = 0
    for (let offset = 0; offset < size;) {
      const n = fs.readSync(fd, buffer, used, Math.min(buffer.length - used, size - offset), offset)
      if (!n) break
      offset += n
      used += n
      const end = offset === size ? used : buffer.subarray(0, used).lastIndexOf(10) + 1
      if (end) {
        const block = buffer.subarray(0, end)
        if (possible(block)) {
          for (const line of block.toString('utf8').split('\n')) {
            if (!possible(line)) continue
            try {
              const row = JSON.parse(line.replace(/^\uFEFF/, ''))
              if (row?.sid === sid) rows.push(row)
            } catch {} // Match scanFile: malformed rows belong to verify.
          }
        }
        used = buffer.copy(buffer, 0, end, used)
      } else if (used === buffer.length) {
        const larger = Buffer.allocUnsafe(Math.min(size, used * 2))
        buffer.copy(larger)
        buffer = larger
      }
    }
  } finally { fs.closeSync(fd) }
  return rows
}

export function readPins() {
  try { return JSON.parse(fs.readFileSync(PINS, 'utf8')) } catch { return {} }
}

function streamRow(rec) {
  const text = String(rec.text || '')
  if (!text.trim()) return null
  // 去重依据来源事件，不再按开头 200 字吞掉不同的消息。
  return {
    ...rec,
    ts: rec.ts ?? Date.now(),
    who: rec.who || 'user',
    kind: rec.kind || 'message',
    ws: rec.ws || '',
    sid: rec.sid || '',
    text,
  }
}

export function append(rec, { lockTimeout } = {}) {
  const row = streamRow(rec)
  return row && journal.append('stream.jsonl', row, { dedupeKey: row.eventKey, lockTimeout })
}

export function appendReplay(records, replay) {
  return journal.appendStreamBatch(records.map(streamRow).filter(Boolean), replay)
}

export function mark(text, key = null, ws = '') {
  const row = journal.append('marks.jsonl', { key, ws, text: String(text || '') })
  append({ who: 'assistant', kind: 'note', text: row.text, ws, source: { markID: row.id }, eventKey: 'mark:' + row.id })
  return row
}

const DAY = 864e5

// 时间衰减：默认是「新鲜加分」，不是「陈旧惩罚」。
//
// 2026-11-13 用 102 条真实「提问 → 当时回答」配对评测：
//   衰减（旧默认）  hit@8 0.814  MRR 0.650
//   加分（boost .5/3d）hit@8 0.892  MRR 0.742，近三天命中不变
// 衰减会让 40 天前的记录只剩 5%，等于默认判定它不重要；老话题被永久埋掉。
// 加分只给新记录最多 1.5 倍，相关性和时间各自独立。
// 需要旧行为时传 { mode: 'decay', t0, alpha, floor }。
function recency(ts, now = Date.now(), params = {}) {
  const days = Math.max(0, (now - (ts || now)) / DAY)
  if ((params.mode || 'boost') === 'boost') {
    const boost = Math.max(0, Number(params.boost ?? 0.5))
    const halfLife = Math.max(0.01, Number(params.halfLife ?? 3))
    return halfLifeBoost(days, boost, halfLife)
  }
  return powerDecay(days, params, 1, 1)
}

function buildPostingIndex(docs, cache = { post: new Map(), dl: [], total: 0, docsLen: 0 }) {
  for (let i = cache.docsLen; i < docs.length; i++) {
    const length = addPostings(cache.post, i, tok(docs[i].text))
    cache.dl.push(length)
    cache.total += length
  }
  cache.docs = docs
  cache.docsLen = docs.length
  return cache
}

function refreshPostingIndex(docs, cache) {
  if (!cache?.post || docs.length <= cache.docsLen) return buildPostingIndex(docs)
  // Restored ledgers can retain IDs but replace record text.
  for (let i = 0; i < cache.docsLen; i++) {
    if (cache.docs[i].id !== docs[i].id || cache.docs[i].text !== docs[i].text) return buildPostingIndex(docs)
  }
  return buildPostingIndex(docs, cache)
}
let _docIndexCache

const recordRef = (row) => row.seq ? `#${row.seq}` : row.id

export function recallQuotes(query, { n, ws, scope, passages } = {}) {
  const output = { n, tokenize: tok, refOf: recordRef }
  if (!passages) {
    const hits = recall(query, { n: compactLimit(n), ws, scope })
    return compactQuotes(hits.filter(recordRef), query, output)
  }
  const filter = parseScope(scope)
  const vocab = filter ? vocabFromAliases(readAliases()) : null
  const records = readAll().filter((row) => recordRef(row) && typeof row.text === 'string' && row.text.trim()
    && (!ws || row.ws === ws) && (!filter || matchScope(facetsOf(row.text, vocab), filter)))
  return compactRecall(records, query, { ...output, passages,
    weight: (row) => ({ episode: 0.55, artifact: 0.85 }[row.kind] ?? 1) })
}

export function recall(query, { n = 5, ws = null, scope = null, now = Date.now(), rank = {} } = {}) {
  // 打分参数只在这一处收口。默认值等于历史行为；eval-recall 用同一组开关做 A/B。
  const rankCfg = {
    recency: rank.recency || {},
    kindWeight: { episode: 0.55, artifact: 0.85, ...(rank.kindWeight || {}) },
    whoWeight: { user: 1, assistant: 1, system: 1, ...(rank.whoWeight || {}) },
    bm25: { k1: 1.25, b: 0.72, ...(rank.bm25 || {}) },
    minCoverage: rank.minCoverage ?? 0.2,
  }
  const docs = readAll()
  if (!docs.length) return []
  let pool = ws ? docs.filter((d) => d.ws === ws) : docs
  if (!pool.length) return []

  // 别名表既用于扩展查询，也当实体词表——模型加词，代码匹配。
  const aliases = readAliases()
  const vocab = vocabFromAliases(aliases)

  // scope 只缩范围，不改排序。范围里没东西就退回全库——宁可多给，也别假装没有。
  const filter = parseScope(scope)
  let scopeNote = ''
  if (filter) {
    const narrowed = pool.filter((d) => matchScope(facetsOf(d.text, vocab), filter))
    if (narrowed.length) {
      pool = narrowed
    } else {
      scopeNote = `scope ${scope} 里没有命中，已退回全库`
    }
  }

  // 别名扩展：同义词表是模型能维护的那部分，错了也只是召回差一点。
  const { extra, hit } = expandQuery(query, aliases)

  let index
  if (ws || scope) index = buildPostingIndex(pool)
  else {
    if (_docIndexCache?.docs !== docs) _docIndexCache = refreshPostingIndex(docs, _docIndexCache)
    index = _docIndexCache
  }
  const { post, dl, total } = index
  const N = pool.length, avg = total / N || 1, K1 = rankCfg.bm25.k1, B = rankCfg.bm25.b
  const sc = new Map()
  const hitCount = new Map()
  const qterms = [...new Set(tok(query))]
  const add = (term, weight, hits) => {
    const posting = post.get(term)
    if (posting) scorePosting(sc, posting, dl, N, avg, K1, B, weight, hits)
  }
  for (const t of qterms) {
    if (t.length === 1 && /[\u4e00-\u9fff]/.test(t)) {
      for (const k of post.keys()) if (k.length === 2 && k.includes(t)) add(k, 0.35)
      const exact = post.get(t)
      if (exact) for (let i = 0; i < exact.length; i += 2) hitCount.set(exact[i], (hitCount.get(exact[i]) || 0) + 1)
    } else add(t, 1, hitCount)
  }
  for (const w of extra) for (const t of new Set(tok(w))) add(t, 0.7)

  // 联想扩展：共现推出来的关系，权重比别名低一档。
  // 别名是「有人说过它们同义」，联想只是「老一起出现」——后者更容易错。
  // 图过期了就现重建一次（小库），大库交给 assoc build 手动跑。
  let assocDoc = readAssoc()
  const stale = !assocDoc || Math.abs((assocDoc.meta && assocDoc.meta.docCount || 0) - docs.length)
    > Math.max(10, Math.round(docs.length * 0.15))
  if (stale && docs.length <= 3000) {
    try { buildAssocIndex(); assocDoc = readAssoc() } catch {}
  }
  const assocHit = assocDoc ? expandAssoc(query, assocDoc.map) : { extra: [], hit: [] }
  for (const w of assocHit.extra) for (const t of new Set(tok(w))) add(t, 0.35)

  // 覆盖率：查询里的词，这条记录命中了几成。
  // BM25 永远能返回点什么——「量子纠缠」也会因为「时间」两个字命中一条无关记录。
  // 所以"空召回"几乎不存在，触发提示要靠覆盖率，不能靠 hits.length。
  const coverage = (id) => (qterms.length ? (hitCount.get(id) || 0) / qterms.length : 0)

  // 别名与原词占同一个覆盖位置；联想词不算直接证据。
  const lowerQuery = String(query).toLowerCase()
  const aliasGroups = Object.entries(aliases).flatMap(([key, values]) => {
    const words = [key, ...(Array.isArray(values) ? values : [])].map(value => String(value).toLowerCase()).filter(Boolean)
    const terms = new Set(words.filter(word => lowerQuery.includes(word)).flatMap(tok))
    return terms.size ? [{ words, terms }] : []
  })
  const effectiveCoverage = (id) => {
    if (!aliasGroups.length || hitCount.get(id) === qterms.length) return coverage(id)
    const raw = String(pool[id].text)
    const doc = raw.toLowerCase()
    const present = new Set(tok(raw))
    for (const { words, terms } of aliasGroups) {
      if (words.some(word => doc.includes(word))) {
        for (const term of qterms) if (terms.has(term)) present.add(term)
      }
    }
    return qterms.length ? qterms.filter(t => present.has(t)).length / qterms.length : 0
  }

  const minCoverage = rankCfg.minCoverage
  // 摘要只当索引：episode 是派生观察，不应该在默认回忆里压过原话；
  // artifact 是定位产物的锚点，略低于原话但仍可用。
  const kindWeight = (d) => (rankCfg.kindWeight[d.kind] ?? 1) * (rankCfg.whoWeight[d.who] ?? 1)
  const scored = []
  for (const [id, raw] of sc) {
    const coverage = effectiveCoverage(id)
    if (!(coverage >= minCoverage)) continue
    const doc = pool[id]
    scored.push({ doc, score: raw * recency(doc.ts, now, rankCfg.recency) * kindWeight(doc), coverage })
  }
  scored.sort((a, b) => b.score - a.score)

  // 同一条消息可能被 context 和 text.ended 各写一次；旧数据还可能有整段重复。
  // 这里只做派生视图去重，不改原始账本。
  const dedupeKey = (r) => {
    const text = String(r.text || '').replace(/\s+/g, ' ').trim()
    if (r.messageID) return `m:${r.sid || ''}|${r.messageID}|${text.length}|${text.slice(0, 120)}`
    if (text.length >= 80) return `t:${r.who || ''}|${r.sid || ''}|${text.slice(0, 120)}`
    return null
  }
  const seen = new Set(), selected = []
  for (const { doc, score, coverage } of scored) {
    if (selected.length === n) break
    const key = dedupeKey(doc)
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    selected.push({ ...doc, score, coverage: +coverage.toFixed(2) })
  }
  const out = selected.slice(0, n)
  if (scopeNote) out.note = scopeNote
  if (hit.length) out.aliasHit = hit
  if (assocHit.hit.length) out.assocHit = assocHit.hit
  if (!out.length) out.hint = suggestAlias(query, docs)
  return out
}

// —— 原始工具调用：只收集，不建索引 ——
// 和 stream.jsonl 分开：这边是冷的，不进检索，只留给以后聚合和按字查。
export function appendTool(rec) {
  return journal.append('tools.jsonl', rec, { dedupeKey: rec.eventKey })
}

export const evidence = (hash) => readBlob(ROOT, hash)
export function getRecord(ref) {
  const value = String(ref || '').replace(/^#/, '')
  return readAll().find((r) => String(r.seq) === value || r.id === value)
    || readTools().find((r) => r.id === value)
    || journal.rows('episodes.jsonl').find((r) => r.id === value)
    || null
}

// 记忆地图：从 facet 现算，只读。
export function map(opts = {}) {
  const vocab = vocabFromAliases(readAliases())
  return buildMap(readAll(), { ...opts, vocab })
}

// 联想图：从共现现算，存一份缓存。过期了就忽略，不阻塞查询。
export function readAssoc() {
  try {
    const j = JSON.parse(fs.readFileSync(ASSOC, 'utf8'))
    return j && j.map ? j : null
  } catch { return null }
}

export function buildAssocIndex(opts = {}) {
  const docs = readAll()
  const vocab = vocabFromAliases(readAliases())
  const map = buildAssoc(docs, { ...opts, vocab })
  const meta = {
    builtAt: Date.now(),
    docCount: docs.length,
    lastSeq: docs.length ? docs[docs.length - 1].seq : 0,
    ...assocStats(map),
  }
  ensure()
  fs.writeFileSync(ASSOC, JSON.stringify({ meta, map }), 'utf8')
  return meta
}

// 别名表：模型可以加，错了只是局部影响。
export function readAliases() {
  try { return JSON.parse(fs.readFileSync(ALIASES, 'utf8')) } catch { return {} }
}

export function addAlias(term, synonyms) {
  const t = String(term || '').trim()
  if (!t) return null
  const list = (Array.isArray(synonyms) ? synonyms : String(synonyms || '').split(/[,，\s]+/))
    .map((x) => String(x).trim()).filter(Boolean)
  let result
  journal.updateJson('aliases.json', (a) => {
    const key = Object.keys(a).find((k) => k.toLowerCase() === t.toLowerCase()) || t
    a[key] = [...new Set([...(a[key] || []), ...list])]
    result = { key, synonyms: a[key] }
    return a
  })
  return result
}

// 按字查：一字不差，返回归属。
export function trace(query, { limit = 20 } = {}) {
  const q = String(query || '').trim()
  if (!q) return []
  return readAll()
    .filter((d) => d.text.includes(q))
    .slice(-limit)
    .map((d) => ({ ...d, attribution: d.who === 'user' ? '用户消息（请核对引用）' : d.who === 'assistant' ? '助手消息（请核对引用）' : '系统派生/工具观察（不是发言原话）' }))
}

export const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10)
