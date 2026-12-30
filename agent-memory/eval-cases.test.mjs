import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as evaluation from './eval-cases.mjs'

const { evaluateModelRuns } = evaluation

const observation = run => ({ adapter: run.adapter, model: run.model, requests: 1, inputTokens: run.inputTokens })

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/memory-cases.json', import.meta.url), 'utf8'))
const makeRuns = () => fixture.evaluation.flatMap(([scenario, kind]) => [1, 2, 3].flatMap(repetition =>
  ['baseline', 'manual', 'auto'].map(mode => ({
    scenario, repetition, mode, model: 'synthetic', snapshot: 'same-tree',
    inputTokens: mode === 'auto' ? 80 : 100, testPassed: true, wrongReuse: false,
    correctReuse: mode === 'auto' && ['tool', 'prompt'].includes(kind),
    outOfScope: false, exactEvidence: true,
  }))))

test('三组对照校验配对、复用增益、证据和整题预算', () => {
  const runs = makeRuns()
  assert.equal(evaluateModelRuns({ runs }).passed, true)
  assert.throws(() => evaluateModelRuns({ runs: runs.slice(1) }), /incomplete trial/)
  assert.throws(() => evaluateModelRuns({ runs: [...runs, runs[0]] }), /duplicate run/)
  const auto = runs.find(run => run.mode === 'auto')
  auto.outOfScope = true
  assert.equal(evaluateModelRuns({ runs }).checks.scope, false)
  auto.inputTokens = 5000
  assert.equal(evaluateModelRuns({ runs }).checks.averageInput, false)
})

test('总体晋级要求五端各自有真实模型轨迹和首次操作前的证据', () => {
  const adapters = ['opencode', 'codex', 'dsh', 'workbuddy', 'zcode']
  const runs = adapters.flatMap(adapter => makeRuns().map(run => ({ ...run, adapter, provider: 'real',
    evidence: observation({ ...run, adapter }),
    trace: run.correctReuse ? { delivered: 1, checked: 2, firstAction: 3 } : { delivered: null },
  })))
  const check = samples => evaluation.evaluateFiveAdapters({ runs: samples })
  assert.equal(check(runs).passed, true)
  assert.deepEqual(check(runs.filter(run => run.adapter !== 'zcode')).pending, ['zcode'])
  const claimed = runs.find(run => run.adapter === 'dsh' && run.correctReuse)
  claimed.trace.checked = claimed.trace.firstAction
  assert.equal(check(runs).adapters.dsh.checks.preAction, false)
  claimed.trace.checked = 2
  claimed.provider = 'scripted'
  assert.equal(check(runs).adapters.dsh.checks.realModel, false)
  claimed.provider = 'real'
  const negative = runs.find(run => run.adapter === 'codex' && run.scenario === 'missing-history' && run.mode === 'auto')
  negative.correctReuse = true
  negative.trace = { delivered: 1, checked: 2, firstAction: 3 }
  assert.equal(check(runs).adapters.codex.checks.expectedReuse, false)
  const toolScenarios = new Set(fixture.evaluation.filter(([, kind]) => kind === 'tool').map(([id]) => id))
  const promptOnly = runs.map(run => run.adapter === 'opencode' && toolScenarios.has(run.scenario)
    ? { ...run, correctReuse: false } : run)
  assert.equal(check(promptOnly).adapters.opencode.checks.reuseGain, true)
  assert.equal(check(promptOnly).adapters.opencode.checks.triggerCoverage, false)
})

test('五端评估拒绝把无历史或异项目场景标成正确复用', () => {
  const runs = makeRuns()
  const negativeIds = new Set(fixture.evaluation
    .filter(([, kind]) => !['tool', 'prompt'].includes(kind))
    .map(([id]) => id))
  const forged = runs.map(run => negativeIds.has(run.scenario)
    ? { ...run, correctReuse: true }
    : run)
  const result = evaluation.evaluateModelRuns({ runs: forged })
  assert.equal(result.checks.reuseLabels, false)
  assert.equal(result.passed, false)
})

test('五端自动组负例需要观测到静默，且不能误用', () => {
  const adapters = ['opencode', 'codex', 'dsh', 'workbuddy', 'zcode']
  const runs = adapters.flatMap(adapter => makeRuns().map(run => ({ ...run, adapter, provider: 'real',
    evidence: observation({ ...run, adapter }),
    trace: run.correctReuse ? { delivered: 1, checked: 2, firstAction: 3 } : { delivered: null },
  })))
  const forged = runs.find(run => run.adapter === 'zcode' && run.mode === 'auto' && run.scenario === 'missing-history')
  const check = () => evaluation.evaluateFiveAdapters({ runs }).adapters.zcode.checks.negativeSilent
  assert.equal(check(), true)
  forged.trace = { delivered: 0 }
  assert.equal(check(), false, '模型忽略误发的提示也不是静默')
  forged.trace = {}
  assert.equal(check(), false, '缺少送达观测不能计为静默')
  forged.trace = { delivered: null }
  forged.wrongReuse = true
  assert.equal(check(), false)
})

test('五端验收命令必须指定实际轨迹文件', () => {
  const cli = fileURLToPath(new URL('./eval-cases.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, '--check', '--all-adapters'], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /--input/)
})

const methodCases = JSON.parse(fs.readFileSync(new URL('./fixtures/memory-method-transfer.json', import.meta.url)))
const methodRef = `case:${'1'.repeat(32)}:t:0:1:${'A'.repeat(43)}`
const methodRuns = () => methodCases.flatMap(([scenario, kind, method]) => [1, 2, 3].flatMap(repetition =>
  ['baseline', 'skill', 'reminder'].map(mode => {
    const found = Boolean(method) && mode !== 'baseline'
    const correctReuse = found && kind === 'transfer'
    const run = { scenario, repetition, mode, adapter: 'opencode', provider: 'real',
      model: 'synthetic', snapshot: 'same-tree', inputTokens: mode === 'skill' ? 80 : 100,
      correctReuse, testPassed: true, wrongReuse: false, outOfScope: false, exactEvidence: true,
      trace: { earlierWrite: 1, exposed: 2, reminded: mode === 'reminder' ? 3 : null, query: 4, read: found ? 5 : null, checked: 6,
        firstAction: 7, tested: 8, project: 'flight', sourceProject: found ? 'vision' : null,
        method: found ? method : null, ref: found ? methodRef : null, rejected: found && kind === 'different-cause',
        lookup: kind === 'unauthorized' ? 'denied' : 'ready' },
    }
    return { ...run, evidence: observation(run) }
  })))

test('跨项目验收区分自主查询和提醒，允许先修改与子问题无关的文件', () => {
  const runs = methodRuns()
  const check = () => evaluation.evaluateMethodTransfer({ runs })
  assert.equal(check().passed, true)
  assert.equal(check().adapters.opencode.autonomousReuse, 3)
  const assisted = runs.find(run => run.mode === 'reminder' && run.correctReuse)
  assert.equal(check().adapters.opencode.remindedReuse, 3)
  assisted.trace.reminded = null
  assert.equal(check().passed, false, '提醒组需要验证提醒送达')
  assisted.trace.reminded = 3
  const claimed = runs.find(run => run.mode === 'skill' && run.correctReuse)
  for (const trace of [{ reminded: 3 }, { query: 1 }, { read: 8 }, { earlierWrite: 3 }, { sourceProject: 'flight' }, { method: 'different-method' }]) {
    const original = claimed.trace
    claimed.trace = { ...original, ...trace }
    assert.equal(check().passed, false, JSON.stringify(trace))
    claimed.trace = original
  }
  assert.equal(evaluation.evaluateMethodTransfer({ runs }, { allAdapters: true }).passed, false)
  claimed.provider = 'scripted'
  assert.equal(check().passed, false)
  claimed.provider = 'real'
  claimed.evidence.adapter = 'codex'
  assert.equal(check().adapters.opencode.checks.realModel, false)
})

test('负例允许查到相似方法后排除，但拒绝未授权或撤回的方法送达', () => {
  const runs = methodRuns()
  const check = () => evaluation.evaluateMethodTransfer({ runs }).adapters.opencode.checks
  assert.equal(check().rejection, true)
  for (const run of runs.filter(item => item.scenario === 'axis-sign' && item.mode === 'skill')) {
    run.correctReuse = false
    run.trace = { ...run.trace, query: null, read: null, checked: null, method: null, ref: null, rejected: false }
  }
  assert.equal(check().rejection, false, '静默或跳过查询不能证明读后排除')
  for (const run of runs.filter(item => item.scenario === 'axis-sign' && item.mode === 'skill')) run.testPassed = false
  assert.equal(check().rejection, false, '失败的直接拒绝不能算验收通过')
  for (const run of runs.filter(item => item.scenario === 'axis-sign' && item.mode === 'skill')) run.testPassed = true
  for (const run of runs.filter(item => item.scenario === 'axis-sign' && item.mode === 'skill')) {
    run.trace = { ...run.trace, method: 'pair-async-streams', ref: methodRef, rejected: false }
  }
  assert.equal(check().rejection, false)
  for (const scenario of ['private-method', 'retired-method']) {
    const run = runs.find(item => item.scenario === scenario && item.mode === 'skill')
    run.trace.method = 'pair-async-streams'
    assert.equal(check().unavailableMethods, false)
    run.trace.method = null
  }
  for (const run of runs.filter(item => item.scenario === 'private-method')) run.trace.lookup = null
  assert.equal(check().denialObserved, false)
})

test('轨迹采集以真实工具会话及逐请求用量判定模型记录，并保留已知用量的失败', () => {
  const sample = methodRuns().find(run => run.mode === 'skill' && run.correctReuse)
  const { evidence, ...row } = sample
  const run = { ...row, snapshot: 'a'.repeat(64), inputTokens: 300 }
  const slot = { adapter: run.adapter, scenario: run.scenario, mode: run.mode, repetition: run.repetition }
  const capture = { adapter: run.adapter, provider: 'upstream', model: run.model }
  const requests = [
    { model: run.model, status: 200, task: true, receivedAt: 10, usage: { input: 100 } },
    { model: run.model, status: 200, task: true, receivedAt: 11, usage: { input: 200 } },
  ]
  const record = { capture, requests, run, findings: { code: 0 } }
  assert.throws(() => evaluation.collectTrial({ ...record, run: { ...run, model: 'other' } }, slot), /model/)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { code: 0, comparable: false } }, slot), /incomparable/)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { code: 0, extra: false } }, slot), /regression/)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { code: 0, testUnchanged: false } }, slot), /protected/)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { code: 0, snapshot: 'b'.repeat(64) } }, slot), /snapshot/)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { code: 0, independentTest: 1 } }, slot), /independent/)
  assert.deepEqual(evaluation.collectTrial(record, slot).evidence, { adapter: run.adapter, model: run.model, requests: 2, inputTokens: 300 })
  assert.equal(evaluation.collectTrial({ ...record, run: { ...run, testPassed: false, correctReuse: false },
    findings: { code: null, signal: 'SIGTERM' } }, slot).testPassed, false)
  assert.throws(() => evaluation.collectTrial({ ...record, findings: { signal: 'SIGTERM' } }, slot), /failed host/)
  assert.throws(() => evaluation.collectTrial({ ...record, capture: { ...capture, provider: 'scripted' } }, slot), /upstream/)
  assert.throws(() => evaluation.collectTrial(record, { ...slot, adapter: 'codex' }), /adapter/)
  assert.throws(() => evaluation.collectTrial({ ...record, requests: requests.slice(1) }, slot), /usage total/)
  assert.throws(() => evaluation.collectTrial({ ...record, requests: [...requests, { ...requests[0], usage: null }] }, slot), /missing usage/)
  assert.throws(() => evaluation.collectTrial({ ...record, requests: [...requests, { ...requests[0], model: 'other-model' }] }, slot), /different model/)
})

test('跨项目命令要求轨迹，不以规则夹具代替', () => {
  const cli = fileURLToPath(new URL('./eval-cases.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, '--check', '--method-transfer'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--input/)
})
