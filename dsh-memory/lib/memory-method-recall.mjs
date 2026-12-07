import path from 'node:path'
import { caseRef, mode } from './memory-cards.mjs'
import { caseProject, caseSource, readCaseRef, searchCases } from './memory-case-index.mjs'

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const HEADER = /^method:([a-z0-9][a-z0-9-]{0,63})\n/
const EVIDENCE = '\n\n--- 验证原文 ---\n'
const RECALL_BYTES = 3072
const CANDIDATE_LIMIT = 8
const SOURCE_REFERENCE = /^case:[a-f0-9]{32}:[st]:[a-z0-9]+:[a-z0-9]+:[\w-]{43}$/

export function resolveCaseAlias(entry, cwd, identityLine = null) {
  try {
    if (entry && (entry.fromLine ?? null) === identityLine
      && path.isAbsolute(cwd) && path.isAbsolute(entry.root) && path.isAbsolute(entry.fromProject) && path.isAbsolute(entry.project)
      && caseProject(entry.fromProject) === caseProject(cwd)) {
      const project = entry.adapter === 'dsh' ? entry.root : entry.project
      return caseSource(entry.adapter, entry.root, project, { singleProject: entry.adapter === 'dsh', format: entry.format })
    }
  } catch {}
}

export function caseRegistry(json = process.env.MEMORY_CASE_SOURCES) {
  try { return JSON.parse(json || '{}') ?? {} } catch { return {} }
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

export function recallMethods(sources, cue, { withProof = false } = {}) {
  if (mode() === 'off') return { state: 'unavailable', methods: [] }
  if (!sources.size) return { state: 'denied', methods: [] }
  const methods = [], seen = new Set()
  let state = 'unavailable'
  let proofRef
  for (const [alias, source] of sources) {
    const result = searchCases(source, { cue, limit: CANDIDATE_LIMIT })
    if (result.state !== 'ready' || result.cards.length === CANDIDATE_LIMIT) withProof = false
    if (result.state === 'stale' && state !== 'ready') state = 'stale'
    if (result.state !== 'ready') continue
    state = 'ready'
    for (const card of result.cards) {
      const header = card.summary.match(HEADER)
      const evidenceStart = card.summary.indexOf(EVIDENCE)
      if (card.kind !== 'decision' || card.status === 'superseded' || !header || evidenceStart < 0) continue
      const ref = caseRef(card.evidence[0])
      if (seen.has(ref)) continue
      if (proofRef && proofRef !== ref) withProof = false
      proofRef ??= ref
      const summary = card.summary.slice(header[0].length, evidenceStart)
      const entry = { id: header[1], card: card.id, source: alias, summary, ref }
      if (Buffer.byteLength(JSON.stringify({ state, methods: [...methods, entry] })) >= RECALL_BYTES) continue
      seen.add(ref)
      methods.push(entry)
      if (methods.length === 3) return { state, methods }
    }
  }
  if (withProof && methods.length === 1) {
    const { id, source, ref } = methods[0]
    const { state: coverage, text, origin, next } = showMethod(sources.get(source), ref)
    const result = { state, proof: { id, source, ref, origin, text } }
    if (coverage === 'exact' && !next && Buffer.byteLength(JSON.stringify(result)) < RECALL_BYTES) return result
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

const bounded = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0
const invalid = () => ({ state: 'invalid' })

export function findPublishedMethods(input, context) {
  const { mechanism, symptom } = input ?? {}
  if (!bounded(mechanism) || (symptom !== undefined && !bounded(symptom))) return invalid()
  const cue = [mechanism.trim(), symptom?.trim()].filter(Boolean).join(' ')
  return recallMethods(allowedSources(context), cue, { withProof: true })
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

const field = { type: 'string', maxLength: 256 }
export const methodTools = [
  { name: 'find', description: '开发遇到异常时查已授权的验证方法。提供当前代码中的操作，可附简短现象。',
    properties: { mechanism: field, symptom: field }, required: ['mechanism'], execute: findPublishedMethods },
  { name: 'read', description: '逐字回读已授权方法的证据及出处。',
    properties: { source: field, ref: field }, required: ['source', 'ref'], execute: readPublishedMethod },
]
