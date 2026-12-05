import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as evaluation from './eval-cases.mjs'

const { evaluateModelRuns } = evaluation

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
