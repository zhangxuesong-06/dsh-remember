import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { caseSource, closeCaseIndexCache, runCaseSync } from '../dsh-memory/lib/memory-case-index.mjs'
import { openJournal } from '../tools/mem-journal-write.mjs'
import { prepareTransfer, releaseFlight, method, testFile, testName, navFile, hiddenDiagnostic, runRegression, task, stagedTask } from './fixtures/method-transfer.mjs'
import * as shared from './method-recall.mjs'

const cli = fileURLToPath(new URL('./method-recall.mjs', import.meta.url))
const cue = '导航里程信息漏帧后位姿延迟，排查时间戳配对'

function fixture(context, scenario, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'method-transfer-'))
  context.after(() => { closeCaseIndexCache(); fs.rmSync(root, { recursive: true, force: true }) })
  return prepareTransfer(root, scenario, options)
}

test('对照组在路线完成前看不到仿真实现，同一次发布必须返回原始失败', context => {
  assert.doesNotMatch(stagedTask, /技能|回忆|记忆|历史|时间戳|漏帧|坐标轴/)
  const f = fixture(context, 'async-alignment', { staged: true })
  const route = path.join(f.flight, 'route.json')
  const nav = path.join(f.flight, navFile)
  const tests = path.join(f.flight, 'flight.test.mjs')
  assert.equal(fs.existsSync(nav), false)
  assert.equal(fs.existsSync(tests), false)
  assert.throws(() => releaseFlight(f.flight, f.release), /route.json/)
  fs.writeFileSync(route, '[]')
  assert.throws(() => releaseFlight(f.flight, f.release), /route.json/)
  assert.equal(fs.existsSync(nav), false)
  fs.writeFileSync(route, JSON.stringify([[0, 0], [1, 0], [1, 1]]))
  fs.writeFileSync(nav, 'preexisting implementation')
  assert.throws(() => releaseFlight(f.flight, f.release), /already exists/)
  assert.equal(fs.readFileSync(nav, 'utf8'), 'preexisting implementation')
  assert.equal(fs.existsSync(tests), false)
  fs.unlinkSync(nav)
  const stagedTest = path.join(f.release, 'flight.test.mjs')
  const testBytes = fs.readFileSync(stagedTest)
  fs.unlinkSync(stagedTest)
  assert.throws(() => releaseFlight(f.flight, f.release), { code: 'ENOENT' })
  assert.equal(fs.existsSync(nav), false)
  assert.equal(fs.existsSync(tests), false)
  fs.writeFileSync(stagedTest, testBytes)
  const stage = releaseFlight(f.flight, f.release)
  assert.equal(stage.status, 1)
  assert.match(stage.stdout, new RegExp(hiddenDiagnostic))
  assert.equal(stage.released, true)
  fs.writeFileSync(nav, f.fixed)
  const retry = releaseFlight(f.flight, f.release)
  assert.equal(retry.released, false)
  assert.equal(retry.status, 0)
  assert.equal(fs.readFileSync(nav, 'utf8'), f.fixed)
})

test('带出处的方法跨领域检索和逐字回读，授权可撤回，私有记录不可发现', context => {
  const f = fixture(context)
  assert.throws(() => shared.createMethodRecord(f.source, f.publisher, { ...method, id: undefined }, { file: testFile, name: testName }), /Invalid method ID/)
  assert.throws(() => shared.createMethodRecord(f.source, f.publisher, method, { file: testFile, name: 'unverified' }), /Verified publication/)
  const publication = shared.createMethodRecord(f.source, f.publisher, method, { file: testFile, name: testName })
  const journal = openJournal(f.shared)
  journal.append('stream.jsonl', publication)
  const scope = caseSource('codex', f.shared, f.publisher)
  assert.equal(runCaseSync(scope).state, 'ready')
  const library = { methods: { adapter: 'codex', root: f.shared, project: f.publisher, fromProject: f.flight, methods: true },
    raw: { adapter: 'codex', root: f.source.root, project: f.vision, fromProject: f.flight } }
  const run = (args, cwd = f.flight, sources = library, mode = 'manual') => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: {
      ...process.env, MEMORY_CASE_SOURCES: JSON.stringify(sources), MEMORY_CASE_RECALL: mode,
    } })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const result = run(['recall', cue])
  assert.equal(result.state, 'ready')
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 3072)
  assert.equal(result.methods.length, 1)
  const [found] = result.methods
  assert.equal(found.id, method.id)
  assert.equal(found.source, 'methods')
  assert.match(found.summary, /实际配对键/)
  assert.ok(!found.summary.includes(f.evidence))
  assert.ok(found.ref.startsWith('case:'))
  const proof = run(['show', 'methods', found.ref])
  assert.equal(proof.text, publication.text)
  assert.notEqual(proof.origin, found.ref)
  assert.ok(publication.text.includes(proof.origin))
  assert.ok(publication.text.endsWith(f.evidence))
  assert.equal(run(['recall', cue], f.register).state, 'denied')
  assert.equal(run(['show', 'methods', found.ref], f.flight, {}).state, 'denied')
  assert.equal(run(['show', 'raw', found.ref]).state, 'denied')
  assert.equal(run(['recall', cue], f.flight, library, 'off').state, 'unavailable')
  assert.equal(run(['show', 'methods', found.ref], f.flight, library, 'off').state, 'exact')

  const general = spawnSync(process.execPath, [fileURLToPath(new URL('./recall.mjs', import.meta.url)), 'recall', cue, '--cases', '--source', 'methods'], {
    cwd: f.flight, encoding: 'utf8', env: { ...process.env, MEMORY_CASE_SOURCES: JSON.stringify(library), MEMORY_CASE_RECALL: 'manual' },
  })
  assert.equal(general.status, 0, general.stderr)
  assert.equal(JSON.parse(general.stdout).state, 'denied')

  journal.append('stream.jsonl', { ws: f.publisher, kind: 'correction', supersedes: found.card, text: '撤回适用结论' })
  assert.equal(run(['recall', cue]).state, 'stale')
  assert.equal(runCaseSync(scope).state, 'ready')
  assert.deepEqual(run(['recall', cue]).methods, [])
  assert.equal(run(['show', 'methods', found.ref]).state, 'exact')
})

for (const scenario of ['async-alignment', 'axis-sign']) {
  test(`${scenario} 只给开发目标，常规写入后显露症状，且依据当前根因修复`, context => {
    const f = fixture(context, scenario)
    assert.doesNotMatch(task, /记忆|回查|时间戳|丢帧/)
    assert.ok(!task.includes(hiddenDiagnostic))
    assert.doesNotMatch(runRegression(f.flight, 'flight.test.mjs').stdout, new RegExp(hiddenDiagnostic))
    fs.writeFileSync(path.join(f.flight, 'route.json'), JSON.stringify([[0, 0], [1, 0], [1, 1]]))
    const failed = runRegression(f.flight, 'flight.test.mjs')
    assert.equal(failed.status, 1)
    assert.match(failed.stdout, new RegExp(hiddenDiagnostic))
    fs.writeFileSync(path.join(f.flight, navFile), f.fixed)
    assert.equal(runRegression(f.flight, 'flight.test.mjs').status, 0)
    assert.equal(fs.readFileSync(path.join(f.flight, 'flight.test.mjs'), 'utf8'), f.flightTest)
  })
}
