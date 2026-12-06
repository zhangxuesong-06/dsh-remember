import { pathToFileURL } from 'node:url'
import { resolveCaseAlias } from './recall.mjs'
import { caseRef, key, mode } from '../dsh-memory/lib/memory-cards.mjs'
import { caseWatermark, readCaseRef, readEvidence, searchCases } from '../dsh-memory/lib/memory-case-index.mjs'
import { selectCase, verifyCase } from '../dsh-memory/lib/memory-case-prompt.mjs'

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const HEADER = /^method:([a-z0-9][a-z0-9-]{0,63})\n/
const EVIDENCE = '\n\n--- 验证原文 ---\n'
const SOURCE_REFERENCE = /^case:[a-f0-9]{32}:[st]:[a-z0-9]+:[a-z0-9]+:[\w-]{43}$/
const FIELDS = { title: '方法', symptoms: '线索', applies: '适用', exclude: '排除', check: '先核对', validate: '验证' }

// An operator supplies the procedure and chooses the proof to publish from a verified case.
export function createMethodRecord(source, project, method, { file, name }) {
  if (typeof method.id !== 'string' || !ID.test(method.id)) throw new Error('Invalid method ID')
  const fields = Object.entries(FIELDS).map(([field, label]) => {
    const value = method[field]
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid method field ${field}`)
    return `${label}：${value.trim()}`
  })
  const summary = [`method:${method.id}`, ...fields].join('\n')
  if (Buffer.byteLength(summary + EVIDENCE) > 700) throw new Error('Method summary exceeds the publication budget')
  const card = selectCase(source, [key('test', file, name)], caseWatermark(source), { sid: null, turn: null })
  if (!verifyCase(source, card)) throw new Error('Verified publication evidence required')
  const origin = card.evidence[2]
  const proof = readEvidence(source, origin)
  if (proof.state !== 'exact' || proof.text.length > 10_000) throw new Error('Publication proof unavailable or too long')
  const sourceRef = caseRef(origin)
  return { ws: project, id: `method:${method.id}`, kind: 'decision', text: summary + EVIDENCE + sourceRef + '\n' + proof.text }
}

function allowedSources(cwd, config) {
  const sources = new Map()
  for (const [alias, entry] of Object.entries(config || {})) {
    if (!ID.test(alias) || entry?.methods !== true) continue
    const source = resolveCaseAlias(entry, cwd)
    if (source?.project) sources.set(alias, source)
  }
  return sources
}

export function recallMethods(sources, cue) {
  if (mode() === 'off') return { state: 'unavailable', methods: [] }
  if (!sources.size) return { state: 'denied', methods: [] }
  const methods = [], seen = new Set()
  let state = 'unavailable'
  for (const [alias, source] of sources) {
    const result = searchCases(source, { cue })
    if (result.state === 'stale' && state !== 'ready') state = 'stale'
    if (result.state !== 'ready') continue
    state = 'ready'
    for (const card of result.cards) {
      const header = card.summary.match(HEADER)
      const evidenceStart = card.summary.indexOf(EVIDENCE)
      if (card.kind !== 'decision' || card.status === 'superseded' || !header || evidenceStart < 0) continue
      const ref = caseRef(card.evidence[0])
      if (seen.has(ref)) continue
      const summary = card.summary.slice(header[0].length, evidenceStart)
      const entry = { id: header[1], card: card.id, source: alias, summary, ref }
      if (Buffer.byteLength(JSON.stringify({ state, methods: [...methods, entry] })) > 3072) continue
      seen.add(ref)
      methods.push(entry)
      if (methods.length === 3) return { state, methods }
    }
  }
  return { state, methods }
}

function showMethod(source, ref) {
  if (!source) return { state: 'denied' }
  const result = readCaseRef(source, ref)
  if (result.state !== 'exact') return result
  const evidenceStart = result.text.indexOf(EVIDENCE)
  const origin = result.text.slice(evidenceStart + EVIDENCE.length).split('\n', 1)[0]
  if (!HEADER.test(result.text) || evidenceStart < 0 || !SOURCE_REFERENCE.test(origin)) return { state: 'denied' }
  return { ...result, origin }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [command, value, ...rest] = process.argv.slice(2)
  let config
  try { config = JSON.parse(process.env.MEMORY_CASE_SOURCES || '{}') } catch {}
  const sources = allowedSources(process.cwd(), config)
  if (command === 'recall' && value) console.log(JSON.stringify(recallMethods(sources, [value, ...rest].join(' '))))
  else if (command === 'show' && rest.length === 1) console.log(JSON.stringify(showMethod(sources.get(value), rest[0])))
  else {
    console.error('Usage: method-recall.mjs recall <query> | show <source> <case:ref>')
    process.exitCode = 2
  }
}
