import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { caseRef, mode } from './memory-cards.mjs'
import { caseProject, caseSource, METHOD_EVIDENCE, readCaseRef, searchMethodCards, terms } from './memory-case-index.mjs'
import { tokenize } from './tokenize.mjs'

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const HEADER = /^method:([a-z0-9][a-z0-9-]{0,63})\n/
const RECALL_BYTES = 3072
const SOURCE_REFERENCE = /^case:[a-f0-9]{32}:[st]:[a-z0-9]+:[a-z0-9]+:[\w-]{43}$/

export function resolveCaseAlias(entry, cwd, identityLine = null) {
  try {
    if (entry && (entry.fromLine ?? null) === identityLine
      && path.isAbsolute(cwd) && path.isAbsolute(entry.root) && path.isAbsolute(entry.fromProject) && path.isAbsolute(entry.project)
      && caseProject(entry.fromProject) === caseProject(cwd)) {
      return caseSource(entry.adapter, entry.root, entry.project, { singleProject: entry.adapter === 'dsh', format: entry.format })
    }
  } catch {}
}

export function caseRegistry(json = process.env.MEMORY_CASE_SOURCES) {
  try {
    const entries = JSON.parse(json || '{}')
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) return entries
  } catch {}
  return {}
}

function allowedSources({ cwd, registryJSON, identityLine } = {}) {
  const sources = new Map()
  for (const [alias, entry] of Object.entries(caseRegistry(registryJSON))) {
    if (!ID.test(alias) || entry?.methods !== true) continue
    const source = resolveCaseAlias(entry, cwd, identityLine)
    if (source?.project) sources.set(alias, source)
  }
  return sources
}

// A workflow only. Do not open a ledger or send a source, query or answer to the model.
export function methodGuide(context, tool = 'memory_method_find') {
  if (mode() !== 'auto' || !context || !allowedSources(context).size) return ''
  if (tool instanceof URL) {
    const file = path.relative(context.cwd, fileURLToPath(tool)).replaceAll('\\', '/')
    if (file.startsWith('-') || !/^[\p{L}\p{N} ._:/-]{1,160}$/u.test(file)) return ''
    tool = `node ${file.includes(' ') ? '"' + file + '"' : file} methods find --mechanism "用中文概括代码的操作对象和判断条件"`
  }
  return `测试意外失败时，修复前分三轮。\n1. 先读相关实现，等结果。\n2. 用实际观察到的代码操作调用 ${tool}。查空则独立排查。\n3. 仅有候选先回读。取得 proof 后，下一次调用必须重读实现（即使刚读过），核对适用与排除条件。`
}

// Keep the original FTS spellings for old indexes, but count each concept once.
const concepts = text => text.replace(/时间戳|\btimestamps\b/gi, ' timestamp ')
const spellings = [
  ['timestamp', 'timecode', 'timecodes'],
  ['sample', 'samples', 'sampling', '采样', '样本'],
  ['retry', 'retries', 'retrying', '重试'],
  ['timeout', 'timeouts', '超时'],
]
const canonical = new Map(spellings.flatMap(group => group.map(term => [term, group[0]])))
const concept = term => canonical.get(term) ?? term
const bigram = /^\p{Script=Han}{2}$/u
const linker = /^(?:after|before|with|for|from|to|in|by|on|of|the|and)$/

// Count independent clues in the publication, never words from its proof log.
function methodScore(id, summary, { query, cue, identifiers, single }) {
  if (identifiers.has(id)) return Number.MAX_SAFE_INTEGER
  const matches = new Set(tokenize(id).map(concept).filter(term => query.has(term)))
  let primary = 0
  let fragments = 0
  for (const line of summary.split('\n')) {
    let value = line.slice(line.indexOf('：') + 1)
    const supporting = /^(适用|排除|先核对|验证)：/.test(line)
    if (supporting) value = value.replace(/当前(?:实现|代码)|检查|核对|验证|测试|导致/g, ' ')
    // Partial bigrams in a list of Chinese clues need independent context.
    const partial = line.startsWith('线索：') && value.includes(' ') && !value.includes(cue)
      && !value.split(/\s+/).some(word => word && cue.includes(word))
    let previous
    for (const word of tokenize(concepts(value))) {
      const term = concept(word)
      if (!query.has(term) || matches.has(term) || (query.size === 1 && single && single !== word)) continue
      // "retries after a timeout" is not a reference to the Retry-After header.
      if (linker.test(word) && (!previous || !cue.includes(`${previous} ${word}`))) continue
      // A supporting phrase such as "array index" alone is too weak.
      if (supporting && previous && (cue.includes(`${previous} ${term}`) ||
        (bigram.test(term) && previous[1] === term[0]))) continue
      previous = term
      matches.add(term)
      if (!supporting) primary++
      if (partial && bigram.test(term)) fragments++
    }
  }
  if (matches.size === fragments) return 0
  if (matches.size === 1 && (!primary || (!matches.has(concept(single)) && !/\d/.test(matches.values().next().value)))) return 0
  return matches.size + primary
}

function methodQuery(input) {
  const raw = String(input).slice(0, 2048).normalize('NFKC')
  const identifiers = new Set(raw.toLowerCase().split(/[^\w-]+/))
  const words = terms(concepts(raw))
  const query = new Set(words.map(concept))
  // Keep literal identifiers and versions. Also recognize headers.retryAfter
  // and retry_after when a publication used the words "Retry-After".
  const split = raw.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(?<=[a-z])[_.](?=[a-z])/gi, ' ')
  if (split !== raw) {
    for (const word of tokenize(concepts(split))) {
      if (query.size >= 64) break
      query.add(concept(word))
    }
  }
  if (query.has('asynchronous')) query.add('async')
  // Unary negation can identify an exclusion. A subtraction or a negative literal cannot.
  if (/(?<![读获提截存])取(?:了负号|相反数)|(?:\breturn\b|=>|返回了?)\s*[-−]\s*[a-z_$][\w$]*[.\[]/iu.test(raw)) query.add('取负')
  // An array position and a database index share a word in Chinese.
  const itemRead = /(?:\w|数组|列表|序列)\s*的索引读取\s*(?:[\w$]+|[\p{L}\d_]{0,16}(?:数组|列表|序列))\s*(?:中的?|的)?(?:元素|第\s*[一二三四五六七八九十\d]+\s*项)/u
  if (itemRead.test(raw) || /按(?:数组)?索引(?:取(?!\s*[\p{L}\d_]{0,16}\s*表)|配对|对齐)/u.test(raw)) query.add('下标')
  // A tick can also be a check mark or an axis label. Treat it as a time
  // key only when the query describes alignment, matching or equality.
  if ((query.has('tick') || query.has('ticks')) && /匹配|配对|对齐|={2,3}|\b(?:align|match|pair)(?:ed|ing|es)?\b/i.test(split)) {
    query.add('timestamp')
  }
  const tokens = new Set(query)
  for (const group of spellings) {
    if (query.has(group[0])) for (const term of group) tokens.add(term)
  }
  if (query.has('timestamp')) {
    for (const term of terms('时间戳 timestamps')) tokens.add(term)
  }
  return { query, tokens: [...tokens], identifiers, cue: split.toLowerCase().replaceAll('-', ' '),
    single: words.length === 1 ? words[0] : null }
}

export function recallMethods(sources, cue, { withProof = false, defaultMode = 'off' } = {}) {
  const activeMode = process.env.MEMORY_CASE_RECALL === undefined ? defaultMode : mode()
  if (activeMode === 'off') return { state: 'unavailable', methods: [] }
  if (!sources.size) return { state: 'denied', methods: [] }
  const seen = new Set()
  const clues = methodQuery(cue)
  let best = []
  let state = 'unavailable'
  for (const [alias, source] of sources) {
    const key = JSON.stringify([source.adapter, source.root, source.project, source.format, source.singleProject])
    if (seen.has(key)) continue
    seen.add(key)
    const ranked = best.slice()
    const result = searchMethodCards(source, clues.tokens, card => {
      const header = card.summary.match(HEADER)
      const evidenceStart = card.summary.indexOf(METHOD_EVIDENCE)
      if (!header || evidenceStart < 0 || card.evidence[0]?.coverage !== 'full') return
      const summary = card.summary.slice(header[0].length, evidenceStart)
      const score = methodScore(header[1], summary, clues)
      if (!score) return
      const ref = caseRef(card.evidence[0])
      if (ranked.some(hit => hit.entry.ref === ref)) return
      const entry = { id: header[1], card: card.id, source: alias, summary, ref }
      ranked.push({ score, entry })
      ranked.sort((a, b) => b.score - a.score)
      if (ranked.length > 3) ranked.pop()
    })
    if (result.state !== 'ready') {
      withProof = false
      if (result.state === 'stale' && state !== 'ready') state = 'stale'
      continue
    }
    state = 'ready'
    best = ranked
  }
  const methods = best.map(hit => hit.entry)
  while (methods.length && Buffer.byteLength(JSON.stringify({ state, methods })) >= RECALL_BYTES) methods.pop()
  if (withProof && best.length === 1 && methods.length) {
    const { id, source, ref } = methods[0]
    const { state: coverage, text, origin, next } = showMethod(sources.get(source), ref)
    const result = { state, proof: { id, source, ref, origin, text } }
    if (coverage === 'exact' && !next && Buffer.byteLength(JSON.stringify(result)) < RECALL_BYTES) return result
  }
  return { state, methods }
}

function showMethod(source, ref) {
  if (!source) return { state: 'denied' }
  const result = readCaseRef(source, ref, undefined, event => event.kind === 'decision')
  if (result.state !== 'exact') return result
  const evidenceStart = result.text.indexOf(METHOD_EVIDENCE)
  const origin = result.text.slice(evidenceStart + METHOD_EVIDENCE.length).split('\n', 1)[0]
  if (!HEADER.test(result.text) || evidenceStart < 0 || !SOURCE_REFERENCE.test(origin)) return { state: 'denied' }
  return { ...result, origin }
}

const bounded = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0
const invalid = () => ({ state: 'invalid' })

export function findPublishedMethods(input, context) {
  const { mechanism, symptom } = input ?? {}
  if (!bounded(mechanism) || (symptom !== undefined && !bounded(symptom))) return invalid()
  const cue = [mechanism.trim(), symptom?.trim()].filter(Boolean).join(' ')
  return recallMethods(allowedSources(context), cue, { withProof: true, defaultMode: context?.defaultMode })
}

export function readPublishedMethod(input, context) {
  const { source, ref } = input ?? {}
  if (!bounded(source) || !bounded(ref)) return invalid()
  return showMethod(allowedSources(context).get(source.trim()), ref.trim())
}

export function publishedMethodCommand(args, context) {
  if (!Array.isArray(args)) return invalid()
  const [command, flag, a, optional, b] = args
  if (command === 'find' && flag === '--mechanism'
    && (args.length === 3 || (args.length === 5 && optional === '--symptom'))) {
    return findPublishedMethods({ mechanism: a, symptom: b }, context)
  }
  if (command === 'show' && args.length === 3) return readPublishedMethod({ source: flag, ref: a }, context)
  return invalid()
}

export function legacyMethodQuery(cue, context, { withProof = false } = {}) {
  return recallMethods(allowedSources(context), cue, { withProof })
}
