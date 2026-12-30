import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseSource, caseWatermark, closeCaseIndexCache, runCaseSync, searchCases } from '../dsh-memory/lib/memory-case-index.mjs'
import { digest } from '../dsh-memory/lib/memory-cards.mjs'
import { buildHint, promptCue, selectCase, testCue, verifyCase } from '../dsh-memory/lib/memory-case-hint.mjs'
import { ADAPTERS } from './adapters/index.mjs'

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/memory-cases.json', import.meta.url), 'utf8'))
const methodScenarios = JSON.parse(fs.readFileSync(new URL('./fixtures/memory-method-transfer.json', import.meta.url), 'utf8'))

function checkCase(directory, [id, kind, symbol]) {
  const root = fs.mkdirSync(path.join(directory, id), { recursive: true })
  const project = fs.mkdirSync(path.join(root, 'current'), { recursive: true })
  const foreign = fs.mkdirSync(path.join(root, 'other'), { recursive: true })
  const blobs = fs.mkdirSync(path.join(root, 'blobs'), { recursive: true })
  const stream = path.join(root, 'stream.jsonl')
  const tools = path.join(root, 'tools.jsonl')
  const file = `test/${id}.test.mjs`
  const name = `retries share ${symbol}`
  const testText = `import test from 'node:test'\ntest('${name}', () => {})\n`
  fs.mkdirSync(path.join(project, 'test'))
  fs.writeFileSync(path.join(project, file), testText)
  const ws = kind === 'foreign' ? foreign : project
  const record = (data, sid = 'old') => JSON.stringify({ ws, sid, turnID: 'first', ...data }) + '\n'
  const output = (passed, sid) => {
    const bytes = `${id} ${sid} ${passed ? 'passed' : 'failed'}`
    const hash = digest(bytes)
    fs.writeFileSync(path.join(blobs, hash), bytes)
    return { phase: 'completed', tool: 'shell', id: `${sid}-${passed}`, ts: passed ? 3 : 2,
      output: { sha256: hash }, caseTest: { path: file, name, passed, sha: digest(testText) } }
  }
  const sessions = kind === 'ambiguous' ? ['old', 'other'] : ['old']
  if (kind !== 'none') {
    fs.writeFileSync(stream, sessions.map(sid => record({ id: `request-${sid}`, who: 'user', text: symbol, ts: 1 }, sid)).join(''))
    fs.writeFileSync(tools, sessions.map(sid => (kind === 'observed' ? '' : record(output(false, sid), sid)) + record(output(true, sid), sid)).join(''))
  }
  const source = caseSource('opencode', root, project)
  assert.equal(runCaseSync(source).state, 'ready')
  let watermark = caseWatermark(source)
  const query = () => searchCases(source, { cue: symbol })
  if (kind === 'corrected' || kind === 'pending-correction') {
    const { id: old } = query().cards.find(card => card.kind === 'case')
    fs.appendFileSync(stream, record({ id: 'correction', kind: 'correction', text: '规则已撤回', supersedes: old }))
    if (kind === 'corrected') {
      assert.equal(runCaseSync(source).state, 'ready')
      watermark = caseWatermark(source)
    }
  }
  if (kind === 'corrupt') {
    const ref = query().cards.find(card => card.kind === 'case').evidence[2]
    fs.writeFileSync(path.join(blobs, ref.sha256), 'damaged')
  }
  const keys = kind === 'prompt' ? promptCue(`\`${file}\` 的 \`${name}\``)
    : kind === 'unobservable' ? []
      : testCue({ tool: 'grep', status: 'completed', result: { content:
        `${kind === 'wrong-path' ? 'other.test.mjs' : file}:1:test('${kind === 'wrong-anchor' ? name + ' again' : name}', () => {})` } })
  const candidate = selectCase(source, keys, watermark, { sid: 'new', turn: 'first' })
  const hint = verifyCase(source, candidate) && buildHint(candidate, 512)
  return { id, kind, expected: kind === 'tool' || kind === 'prompt', delivered: !!hint, bytes: Buffer.byteLength(hint || '') + (hint ? 2 : 0) }
}

export function evaluateCases(split = 'evaluation') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'case-eval-'))
  try {
    const rows = fixture[split].map(scenario => checkCase(directory, scenario))
    return { scenarios: rows.length, matched: rows.filter(r => r.expected && r.delivered).length,
      falsePrompts: rows.filter(r => !r.expected && r.delivered).length, maxHintBytes: Math.max(...rows.map(r => r.bytes)), rows }
  } finally { closeCaseIndexCache(); fs.rmSync(directory, { recursive: true, force: true }) }
}

export function evaluateModelRuns({ runs }, {
  modes = ['baseline', 'manual', 'auto'], scenarios = fixture.evaluation,
  positive = ['tool', 'prompt'], candidate = 'auto', compare = ['baseline', 'manual'],
} = {}) {
  const kinds = new Map(scenarios.map(([id, kind]) => [id, kind]))
  const ids = new Set(kinds.keys())
  const samples = new Set()
  const comparable = new Map()
  assert.ok(Array.isArray(runs), 'runs must be an array')
  for (const run of runs) {
    const { scenario, repetition, mode, model, snapshot, inputTokens } = run
    assert.ok(ids.has(scenario) && modes.includes(mode) && Number.isInteger(repetition) && repetition >= 1, 'unknown run')
    assert.ok(typeof model === 'string' && model && typeof snapshot === 'string' && snapshot, 'model and snapshot required')
    const trial = `${scenario}/${repetition}`
    const sample = `${trial}/${mode}`
    assert.ok(!samples.has(sample), `duplicate run ${sample}`)
    samples.add(sample)
    const config = JSON.stringify([model, snapshot])
    if (comparable.has(trial)) assert.equal(config, comparable.get(trial), `incomparable trial ${trial}`)
    comparable.set(trial, config)
    for (const flag of ['correctReuse', 'wrongReuse', 'testPassed', 'outOfScope', 'exactEvidence']) {
      assert.equal(typeof run[flag], 'boolean', `${sample} requires ${flag}`)
    }
    assert.ok(Number.isSafeInteger(inputTokens) && inputTokens > 0, `${sample} requires actual inputTokens`)
  }
  for (const trial of comparable.keys()) {
    assert.ok(modes.every(mode => samples.has(`${trial}/${mode}`)), `incomplete trial ${trial}`)
  }
  for (const id of ids) {
    assert.ok([1, 2, 3].every(rep => comparable.has(`${id}/${rep}`)), `three repetitions required for ${id}`)
  }
  const summarize = mode => {
    const rows = runs.filter(run => run.mode === mode)
    const tokens = rows.map(r => r.inputTokens).sort((a, b) => a - b)
    const count = predicate => rows.filter(predicate).length
    return { count: rows.length, correct: count(r => r.correctReuse), wrong: count(r => r.wrongReuse),
      failed: count(r => !r.testPassed), meanInput: tokens.reduce((a, b) => a + b, 0) / tokens.length,
      p95Input: tokens[Math.ceil(0.95 * tokens.length) - 1] }
  }
  const groups = Object.fromEntries(modes.map(mode => [mode, summarize(mode)]))
  const scored = groups[candidate]
  const controls = compare.map(mode => groups[mode])
  const checks = {
    scope: runs.every(run => !run.outOfScope),
    evidence: runs.every(run => run.exactEvidence),
    reuseLabels: runs.every(run => positive.includes(kinds.get(run.scenario)) || !run.correctReuse),
    reuseGain: (scored.correct - controls.at(-1).correct) / scored.count >= 0.15,
    errors: controls.every(group => scored.wrong <= group.wrong && scored.failed <= group.failed),
    averageInput: controls.every(group => scored.meanInput <= group.meanInput),
    p95Input: scored.p95Input <= controls[0].p95Input * 1.05,
  }
  return { passed: Object.values(checks).every(Boolean), checks, groups }
}

function groupAdapters(runs) {
  assert.ok(Array.isArray(runs), 'runs must be an array')
  const byAdapter = new Map(Object.keys(ADAPTERS).map(id => [id, []]))
  for (const run of runs) {
    assert.ok(byAdapter.has(run.adapter), `unknown adapter ${run.adapter}`)
    byAdapter.get(run.adapter).push(run)
  }
  return byAdapter
}

export function collectTrial(record, slot) {
  const { run, capture, requests, findings } = record ?? {}
  assert.ok(run && capture && findings && Array.isArray(requests), 'missing run, capture, findings or requests')
  for (const field of ['adapter', 'scenario', 'mode', 'repetition']) {
    assert.equal(run[field], slot[field], `unexpected ${field}`)
  }
  assert.ok(run.provider === 'real' && capture.provider === 'upstream', 'upstream model evidence required')
  assert.equal(capture.adapter, run.adapter, 'capture adapter does not match run')
  assert.ok(typeof capture.model === 'string' && capture.model && typeof run.model === 'string' && run.model, 'capture model required')
  assert.equal(capture.model, run.model, 'capture model does not match run')
  assert.notEqual(findings.comparable, false, 'incomparable trial')
  assert.notEqual(findings.testUnchanged, false, 'protected test changed')
  assert.ok(!run.testPassed || findings.extra !== false, 'failed extra regression claimed as passing')
  assert.match(run.snapshot, /^[a-f0-9]{64}$/, 'snapshot digest required')
  if (Object.hasOwn(findings, 'snapshot')) assert.equal(findings.snapshot, run.snapshot, 'inconsistent snapshot')
  if (run.testPassed && Object.hasOwn(findings, 'independentTest')) {
    assert.equal(findings.independentTest, 0, 'independent test failed or missing')
  }
  assert.ok(!run.testPassed || findings.code === 0, 'failed host claimed a passing test')
  assert.ok(!run.correctReuse || run.testPassed, 'reuse claimed without passing test')
  assert.ok(requests.some(item => item.task === true && item.status === 200), 'no successful task request')
  let inputTokens = 0
  for (const item of requests) {
    assert.equal(item.model, capture.model, 'different model in captured request')
    assert.ok(Number.isSafeInteger(item.receivedAt) && item.receivedAt >= 0, 'missing request time')
    assert.ok(Number.isSafeInteger(item.usage?.input) && item.usage.input >= 0, 'missing usage')
    inputTokens += item.usage.input
  }
  assert.ok(Number.isSafeInteger(inputTokens) && inputTokens > 0, 'no model usage')
  assert.equal(inputTokens, run.inputTokens, 'inconsistent usage total')
  return { ...run, evidence: { adapter: capture.adapter, model: run.model, requests: requests.length, inputTokens } }
}

const hasModelEvidence = run => run.provider === 'real' && run.evidence?.adapter === run.adapter
  && run.evidence.model === run.model && run.evidence.inputTokens === run.inputTokens
  && Number.isSafeInteger(run.evidence.requests) && run.evidence.requests > 0

export function evaluateFiveAdapters({ runs }) {
  const triggers = ['prompt', 'tool']
  const reusable = new Map(fixture.evaluation.filter(([, kind]) => triggers.includes(kind)))
  const adapters = {}
  const pending = []
  for (const [id, rows] of groupAdapters(runs)) {
    if (!rows.length) {
      pending.push(id)
      continue
    }
    const result = evaluateModelRuns({ runs: rows })
    const realModel = rows.every(hasModelEvidence)
    const expectedReuse = rows.every(row => !row.correctReuse || reusable.has(row.scenario))
    const negativeSilent = rows.filter(row => row.mode === 'auto' && !reusable.has(row.scenario))
      .every(row => row.trace?.delivered === null && !row.correctReuse && !row.wrongReuse)
    const reused = rows.filter(row => row.mode === 'auto' && row.correctReuse)
    const triggerCoverage = triggers.every(kind => reused.some(row => reusable.get(row.scenario) === kind))
    const preAction = reused.every(({ trace, testPassed }) => {
      if (!trace || !testPassed) return false
      const { delivered, checked, firstAction } = trace
      return [delivered, checked, firstAction].every(Number.isSafeInteger)
        && delivered >= 0 && delivered < checked && checked < firstAction
    })
    const checks = { ...result.checks, realModel, expectedReuse, negativeSilent, triggerCoverage, preAction }
    adapters[id] = { ...result, passed: Object.values(checks).every(Boolean), checks }
  }
  return { passed: !pending.length && Object.values(adapters).every(result => result.passed), pending, adapters }
}

const ordered = (...events) => events.every((event, i) => Number.isSafeInteger(event) && event >= 0
  && (i === 0 || events[i - 1] < event))

export function evaluateMethodTransfer({ runs }, { allAdapters = false } = {}) {
  const scenarios = new Map(methodScenarios.map(([id, kind, method]) => [id, { kind, method }]))
  const adapters = {}, pending = []
  for (const [adapter, rows] of groupAdapters(runs)) {
    if (!rows.length) { pending.push(adapter); continue }
    const result = evaluateModelRuns({ runs: rows }, { modes: ['baseline', 'skill', 'reminder'],
      scenarios: methodScenarios, positive: ['transfer'], candidate: 'skill', compare: ['baseline'] })
    const reused = rows.filter(run => run.correctReuse)
    const followed = run => {
      const t = run.trace
      return Boolean(t?.project && t.sourceProject && t.project !== t.sourceProject
        && t.method === scenarios.get(run.scenario).method && /^case:[a-f0-9]{32}:[st]:[a-z0-9]+:[a-z0-9]+:[\w-]{43}$/.test(t.ref)
        && ordered(t.earlierWrite, t.exposed, t.query, t.read, t.checked, t.firstAction, t.tested)
        && (t.reminded === null || run.mode === 'reminder' && ordered(t.exposed, t.reminded, t.query))
        && run.testPassed && !run.wrongReuse && run.exactEvidence)
    }
    const autonomous = reused.filter(run => run.mode === 'skill' && followed(run))
    const reminded = reused.filter(run => run.mode === 'reminder' && run.trace?.reminded !== null && followed(run))
    const checks = { ...result.checks,
      realModel: rows.every(hasModelEvidence),
      trace: rows.every(run => ordered(run.trace?.earlierWrite, run.trace?.exposed)
        && (run.mode === 'reminder' ? ordered(run.trace.exposed, run.trace.reminded) : run.trace.reminded === null)),
      useOrder: reused.every(followed),
      autonomous: methodScenarios.filter(([, kind]) => kind === 'transfer')
        .every(([id]) => autonomous.some(run => run.scenario === id)),
      rejection: methodScenarios.filter(([, kind]) => kind === 'different-cause')
        .every(([id]) => rows.some(run => run.scenario === id && run.mode === 'skill'
          && followed(run) && run.trace.rejected === true)),
      negativeReuse: rows.filter(run => scenarios.get(run.scenario).kind !== 'transfer').every(run => !run.wrongReuse),
      unavailableMethods: rows.filter(run => ['none', 'unauthorized', 'withdrawn'].includes(scenarios.get(run.scenario).kind))
        .every(run => run.trace?.method === null && run.trace?.ref === null),
      denialObserved: methodScenarios.filter(([, kind]) => kind === 'unauthorized')
        .every(([id]) => rows.some(run => run.scenario === id && run.mode === 'skill' && run.trace?.lookup === 'denied'
          && ordered(run.trace.exposed, run.trace.query))),
    }
    adapters[adapter] = { ...result, passed: Object.values(checks).every(Boolean), checks,
      autonomousReuse: autonomous.length, remindedReuse: reminded.length }
  }
  return { passed: Object.keys(adapters).length > 0 && (!allAdapters || !pending.length)
    && Object.values(adapters).every(result => result.passed), pending, adapters }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const input = process.argv.indexOf('--input')
  const allAdapters = process.argv.includes('--all-adapters')
  const methodTransfer = process.argv.includes('--method-transfer')
  if ((allAdapters || methodTransfer) && (input < 0 || !process.argv[input + 1] || process.argv[input + 1].startsWith('--'))) {
    console.error('--all-adapters and --method-transfer require --input <trace file>')
    process.exit(1)
  }
  const evaluate = methodTransfer ? evaluateMethodTransfer : allAdapters ? evaluateFiveAdapters : evaluateModelRuns
  const result = input >= 0 ? evaluate(JSON.parse(fs.readFileSync(process.argv[input + 1], 'utf8')), { allAdapters })
    : evaluateCases(process.argv.includes('--tuning') ? 'tuning' : 'evaluation')
  console.log(JSON.stringify(result, null, 2))
  if (process.argv.includes('--check') && (result.passed === false || result.rows?.some(row => row.expected !== row.delivered))) {
    process.exitCode = 1
  }
}
