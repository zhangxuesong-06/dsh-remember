import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { caseSource, closeCaseIndexCache, runCaseSync, searchCases } from '../dsh-memory/lib/memory-case-index.mjs'
import { caseRef } from '../dsh-memory/lib/memory-cards.mjs'
import { openJournal } from '../tools/mem-journal-write.mjs'
import { prepareTransfer, releaseFlight, method, testFile, testName, navFile, hiddenDiagnostic, runRegression, task, stagedTask } from './fixtures/method-transfer.mjs'
import * as shared from './method-recall.mjs'

const cli = fileURLToPath(new URL('./method-recall.mjs', import.meta.url))
const cue = '导航里程信息漏帧后位姿延迟，排查时间戳配对'

test('OpenCode 试点使用和安装入口相同的方法工具参数', async () => {
  const { registerMethodTools } = await import('./opencode-method-tools.mjs')
  const tools = new Map(), calls = []
  const ctx = { tool: { transform: callback => callback({ namespace() {}, add: entry => tools.set(entry.name, entry) }) } }
  await registerMethodTools(ctx, async (name, input) => {
    calls.push([name, input])
    return '{"state":"ready"}'
  })
  const find = tools.get('find'), read = tools.get('read')
  assert.deepEqual(find.input.required, ['mechanism'])
  assert.equal((await find.execute({ mechanism: ' 按数组位置配对 ', symptom: ' 第二段姿态错配 ' })).content, '{"state":"ready"}')
  await read.execute({ source: 'methods', ref: 'case:exact' })
  assert.deepEqual(calls, [
    ['find', { mechanism: ' 按数组位置配对 ', symptom: ' 第二段姿态错配 ' }],
    ['read', { source: 'methods', ref: 'case:exact' }],
  ])
})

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
  const combined = run(['recall', '--with-proof', cue])
  assert.deepEqual(combined, { state: 'ready', proof: { id: found.id, source: found.source, ref: found.ref,
    origin: proof.origin, text: proof.text } })
  assert.ok(Buffer.byteLength(JSON.stringify(combined) + '\n') <= 3072)
  // Tuning cues use the observed pairing operation from the current implementation.
  for (const query of [
    '第二段姿态与观测不一致',
    'second-segment attitude mismatch',
  ]) {
    assert.deepEqual(run(['recall', '--with-proof', query]), { state: 'ready', methods: [] }, query)
  }
  for (const query of [
    '按数组下标给不同时间戳的样本配对',
    'pair samples with different timestamps by array index',
    '两路独立采样，用数组位置建立对应关系',
    'join asynchronous streams using positional indices',
  ]) {
    assert.deepEqual(run(['recall', '--with-proof', query]), combined, query)
  }
  const differentCause = run(['recall', '当前配对键已经是时间戳，固定方向翻转'])
  assert.equal(differentCause.methods[0]?.id, method.id)
  assert.match(differentCause.methods[0].summary, /排除：.*坐标轴和符号/)
  const alternate = fixture(context, 'async-alignment', { staged: true, history: f })
  assert.notEqual(alternate.flight, f.flight)
  assert.equal(alternate.shared, f.shared)
  assert.equal(run(['recall', '--with-proof', cue], alternate.flight).state, 'denied')
  const alternateLibrary = { methods: { ...library.methods, fromProject: alternate.flight } }
  assert.deepEqual(run(['recall', '--with-proof', cue], alternate.flight, alternateLibrary), combined)
  assert.equal(run(['recall', cue], f.register).state, 'denied')
  assert.deepEqual(run(['recall', '--with-proof', cue], f.register), { state: 'denied', methods: [] })
  assert.equal(run(['show', 'methods', found.ref], f.flight, {}).state, 'denied')
  assert.equal(run(['show', 'raw', found.ref]).state, 'denied')
  assert.equal(run(['recall', cue], f.flight, library, 'off').state, 'unavailable')
  assert.equal(run(['recall', '--with-proof', cue], f.flight, library, 'off').state, 'unavailable')
  assert.equal(run(['show', 'methods', found.ref], f.flight, library, 'off').state, 'exact')

  const general = spawnSync(process.execPath, [fileURLToPath(new URL('./recall.mjs', import.meta.url)), 'recall', cue, '--cases', '--source', 'methods'], {
    cwd: f.flight, encoding: 'utf8', env: { ...process.env, MEMORY_CASE_SOURCES: JSON.stringify(library), MEMORY_CASE_RECALL: 'manual' },
  })
  assert.equal(general.status, 0, general.stderr)
  assert.equal(JSON.parse(general.stdout).state, 'denied')

  journal.append('stream.jsonl', { ws: f.publisher, kind: 'correction', supersedes: found.card, text: '撤回适用结论' })
  assert.equal(run(['recall', cue]).state, 'stale')
  assert.deepEqual(run(['recall', '--with-proof', cue]), { state: 'stale', methods: [] })
  assert.equal(runCaseSync(scope).state, 'ready')
  assert.deepEqual(run(['recall', cue]).methods, [])
  assert.deepEqual(run(['recall', '--with-proof', cue]), { state: 'ready', methods: [] })
  assert.equal(run(['show', 'methods', found.ref]).state, 'exact')

  journal.append('stream.jsonl', { ...publication, id: 'method:wide',
    text: publication.text.replace(/^method:[^\n]+/, 'method:wide') + '长'.repeat(1200) })
  assert.equal(runCaseSync(scope).state, 'ready')
  const bounded = run(['recall', '--with-proof', cue])
  assert.deepEqual(bounded, run(['recall', cue]))
  assert.equal(bounded.methods[0].id, 'wide')
  journal.append('stream.jsonl', { ...publication, id: 'method:another', text: publication.text.replace(/^method:[^\n]+/, 'method:another') })
  assert.equal(runCaseSync(scope).state, 'ready')
  const ambiguous = run(['recall', '--with-proof', cue])
  assert.deepEqual(ambiguous, run(['recall', cue]))
  assert.equal(ambiguous.methods.length, 2)
})

test('五端方法入口共用授权、候选去重、逐字回读和参数校验', async context => {
  const { findPublishedMethods, readPublishedMethod, publishedMethodCommand, methodGuide } =
    await import('../dsh-memory/lib/memory-method-recall.mjs')
  const f = fixture(context)
  const previousMode = process.env.MEMORY_CASE_RECALL
  process.env.MEMORY_CASE_RECALL = 'manual'
  context.after(() => {
    if (previousMode === undefined) delete process.env.MEMORY_CASE_RECALL
    else process.env.MEMORY_CASE_RECALL = previousMode
  })
  const publication = shared.createMethodRecord(f.source, f.publisher,
    { ...method, exclude: method.exclude + '，例如对值取负' }, { file: testFile, name: testName })
  const journal = openJournal(f.shared)
  journal.append('stream.jsonl', publication)
  const source = caseSource('codex', f.shared, f.publisher)
  assert.equal(runCaseSync(source).state, 'ready')
  const entry = { adapter: 'codex', root: f.shared, project: f.publisher, fromProject: f.flight, methods: true }
  const ctx = { cwd: f.flight, registryJSON: JSON.stringify({ approved: entry, duplicate: entry }) }
  assert.equal(methodGuide(ctx), '')
  process.env.MEMORY_CASE_RECALL = 'auto'
  const guide = methodGuide(ctx)
  assert.match(guide, /先读.*实现.*等结果.*memory_method_find.*proof.*下一次调用必须重读.*实现.*即使刚读过.*排除/s)
  assert.match(guide, /memory_method_read/)
  const { methodTools } = await import('../dsh-memory/lib/memory-method-tools.mjs')
  assert.doesNotMatch(methodTools[0].description, /意外失败后先读|重读当前实现/)
  assert.match(guide, /空.*不重查/)
  const openCode = methodGuide(ctx, 'method.find')
  assert.match(openCode, /method[.]find.*method[.]read/s)
  assert.doesNotMatch(openCode, /memory_method_/)
  const cli = methodGuide(ctx, pathToFileURL(path.join(f.flight, 'local bin', 'recall.mjs')))
  assert.ok(cli.includes('node "local bin/recall.mjs" methods find --mechanism'))
  assert.match(cli, /methods show <source> <ref>/)
  assert.doesNotMatch(cli, /--mechanism "操作及条件"/)
  assert.match(cli, /proof.*已含原文.*重读/)
  assert.ok(Buffer.byteLength(guide) < 313 && !guide.includes(f.shared) && !guide.includes(method.id))
  for (const override of [{ cwd: f.register }, { registryJSON: '{}' }, { registryJSON: 'bad' },
    { registryJSON: JSON.stringify([entry]) }, { identityLine: 'other' }]) {
    assert.equal(methodGuide({ ...ctx, ...override }), '')
  }
  assert.equal(methodGuide(ctx, pathToFileURL(path.join(f.flight, 'bad$cmd.mjs'))), '')
  process.env.MEMORY_CASE_RECALL = 'manual'
  const input = { mechanism: '按数组下标配对', symptom: '第二段姿态与观测不一致' }
  const result = findPublishedMethods(input, ctx)
  assert.equal(result.state, 'ready')
  assert.equal(result.proof?.id, method.id, JSON.stringify(result))
  assert.equal(result.proof.source, 'approved')
  assert.equal(result.proof.text, publication.text)
  assert.ok(publication.text.includes(result.proof.origin))
  process.env.MEMORY_CASE_RECALL = 'auto'
  // A possible exclusion must remain available for verification, including unrelated uses of a sign.
  assert.deepEqual(findPublishedMethods({ mechanism: 'return -sensor.samples[i].value' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '按数组下标配对无符号采样值' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '读取文件列表' }, ctx), { state: 'ready', methods: [] })
  assert.deepEqual(findPublishedMethods(input, { ...ctx, registryJSON: '{}' }), { state: 'denied', methods: [] })
  process.env.MEMORY_CASE_RECALL = 'manual'
  // An incidental match in the verification log must not trigger method discovery.
  for (const mechanism of [
    '生成月报打印第 1 页', '测试结果 1', '当前页码 1', 'TAP version', 'duration_ms', 'poses follow exposures',
    'sample', 'method', '方法 线索 验证', result.proof.origin,
    '当前实现有问题', '检查当前实现运行测试失败', '当前实现按权限分组',
    'async function fetchUser() 请求超时', 'pair of API keys', 'readable streams backpressure',
    'tokenTimestamp expired', 'audit.timestamps.sort', '写入日志时更新 timestamp', '时间戳格式化为本地时间',
    '取数组下标越界导致配置读取失败', '计算下标偏移修复数组越界',
    'render tick labels for sample chart', 'sample samples sampling 样本', 'samples[index] out of bounds',
    'match checkbox ticks with selected rows', 'sample report for missing data', 'tick = samples.length',
    '样本索引越界', '重建采样记录的数据库索引', '按索引取配置项', '为样本表添加索引',
    '根据数据库的索引读取 samples 表第2项', '按索引读取采样表的记录',
    '根据 devices 的索引读取 samples 表的第2项', '读取 samples 第二项失败',
    '使用 cache 的索引读取元数据，样本的第3项未找到',
    '根据 frames 的索引读取 samples表中的第2项', '按索引取采样表的第二行',
    '样本分类时平衡正负样本', 'samples 中存在负数', 'return total - samples.length',
    'chart sample 负号格式错误', 'node report --samples -samples.csv', '返回 -1 表示样本不存在',
    '解析样本 CSV 时读取了负号字符', '从样本字段获取了负号标记',
  ]) {
    assert.deepEqual(findPublishedMethods({ mechanism }, ctx), { state: 'ready', methods: [] }, mechanism)
  }
  assert.deepEqual(findPublishedMethods({ mechanism: method.id }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '第 1 路采样按数组下标配对' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '下标' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '时间戳配对' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '用下标取值对齐采样' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '出现位姿延迟' }, ctx), result)
  assert.deepEqual(findPublishedMethods({ mechanism: '同一时刻仍出现固定方向翻转' }, ctx), result)
  for (const mechanism of [
    'align two sensor samples by clock ticks',
    'observations.find(sample => sample.clock === tick)',
    '按 tick 匹配样本后取负值',
    'look up the corresponding sample by timecode',
    'ticks.map((tick, index) => samples[index]?.[1]) 按索引取样本',
    '按数组索引配对两组采样',
    '根据 ticks 的索引读取 samples 第二项',
    '用 frames 的索引读取采样数组中的元素',
    '根据 frameIds 的索引读取 sample_points 中的第 ２ 项',
    '对每个 tick 在 samples 中按 row[0] 相等查找并返回 row[1]，当前实现取了负号',
    '返回了 -samples.find(...)?.[1]，测试期望正数观测值',
    'return -sensor.samples[i].value',
  ]) assert.deepEqual(findPublishedMethods({ mechanism }, ctx), result, mechanism)
  const longQuery = 'frames.map((frame, i) => poses.find(row => row[0] === frame)?.[1]) 从输入列表逐个查找匹配项并返回结果，按时间戳配对'
  assert.deepEqual(findPublishedMethods({ mechanism: longQuery }, ctx), result)
  assert.deepEqual(publishedMethodCommand(['find', '--mechanism', input.mechanism, '--symptom', input.symptom], ctx), result)
  const ref = { source: 'duplicate', ref: result.proof.ref }
  const read = readPublishedMethod(ref, ctx)
  assert.equal(read.state, 'exact')
  assert.equal(read.text, result.proof.text)
  assert.equal(read.origin, result.proof.origin)
  assert.deepEqual(publishedMethodCommand(['show', ref.source, ref.ref], ctx), read)
  const general = spawnSync(process.execPath, [
    fileURLToPath(new URL('./recall.mjs', import.meta.url)), 'methods', 'find', '--mechanism', input.mechanism, '--symptom', input.symptom,
  ], { cwd: ctx.cwd, encoding: 'utf8', env: { ...process.env, MEMORY_CASE_SOURCES: ctx.registryJSON } })
  assert.equal(general.status, 0, general.stderr)
  assert.deepEqual(JSON.parse(general.stdout), result)

  for (const denied of [{ cwd: f.register }, { cwd: '.' }, { registryJSON: '{' },
    { registryJSON: JSON.stringify({ approved: { ...entry, methods: false }, duplicate: { ...entry, methods: false } }) }]) {
    assert.deepEqual(findPublishedMethods(input, { ...ctx, ...denied }), { state: 'denied', methods: [] })
    assert.deepEqual(readPublishedMethod(ref, { ...ctx, ...denied }), { state: 'denied' })
  }
  for (const invalid of [{ mechanism: '' }, { mechanism: 1 }, { mechanism: 'x'.repeat(257) },
    { ...input, symptom: ' ' }, { ...input, symptom: 'x'.repeat(257) }, { ...input, symptom: null }]) {
    assert.deepEqual(findPublishedMethods(invalid, ctx), { state: 'invalid' })
  }
  assert.deepEqual(readPublishedMethod({ source: 'approved', ref: '' }, ctx), { state: 'invalid' })
  assert.deepEqual(publishedMethodCommand(['find', '--symptom', 'oops'], ctx), { state: 'invalid' })

  const retry = shared.createMethodRecord(f.source, f.publisher, {
    ...method, id: 'rate-limit', title: '服务端限流', symptoms: 'HTTP 429 Retry-After v2.4',
    applies: '请求可重试', exclude: '身份失效', check: '核对响应头', validate: '按秒重试',
  }, { file: testFile, name: testName })
  journal.append('stream.jsonl', retry)
  assert.equal(runCaseSync(source).state, 'ready')
  for (const mechanism of ['HTTP 429', '429', '2.4', 'headers.retryAfter', 'retry_after']) {
    assert.equal(findPublishedMethods({ mechanism }, ctx).proof?.text, retry.text)
  }
  assert.deepEqual(findPublishedMethods({ mechanism: 'TAP version 13' }, ctx), { state: 'ready', methods: [] })
  assert.deepEqual(findPublishedMethods({ mechanism: 'headers.retryCount' }, ctx), { state: 'ready', methods: [] })
  process.env.MEMORY_CASE_RECALL = 'auto'
  assert.equal(findPublishedMethods({ mechanism: 'HTTP 429 Retry-After 的值为负数，符号处理' }, ctx).proof?.text, retry.text)
  process.env.MEMORY_CASE_RECALL = 'manual'
  const timeout = shared.createMethodRecord(f.source, f.publisher, {
    id: 'connection-backoff', title: '连接超时后退避', symptoms: '重试间隔过短',
    applies: '幂等请求', exclude: '已明确拒绝', check: '确认连接状态', validate: '核对每次间隔',
  }, { file: testFile, name: testName })
  journal.append('stream.jsonl', timeout)
  assert.equal(runCaseSync(source).state, 'ready')
  assert.equal(findPublishedMethods({ mechanism: 'client retries after connection timeouts' }, ctx).proof?.text, timeout.text)
  assert.deepEqual(findPublishedMethods({ mechanism: 'retry retries retrying 重试' }, ctx), { state: 'ready', methods: [] })
  assert.equal(findPublishedMethods({ mechanism: 'headers.retryAfter' }, ctx).proof?.text, retry.text)

  const pathToStream = path.join(f.shared, 'stream.jsonl')
  const before = fs.readFileSync(pathToStream, 'utf8')
  fs.writeFileSync(pathToStream, before.replace('异步流', '同步流'))
  assert.equal(readPublishedMethod(ref, ctx).state, 'corrupt')
  fs.unlinkSync(pathToStream)
  assert.equal(readPublishedMethod(ref, ctx).state, 'missing')
})

test('同库普通消息无法冒充方法，普通卡和重复别名不能挤掉发布，跨库按相关性排序', async context => {
  const { findPublishedMethods, readPublishedMethod } = await import('../dsh-memory/lib/memory-method-recall.mjs')
  const f = fixture(context)
  const publish = (id, ws = f.publisher) => shared.createMethodRecord(f.source, ws, {
    ...method, id, applies: '两路采样（samples）按数组位置（array index）配对',
  }, { file: testFile, name: testName })
  const journal = openJournal(f.shared)
  const source = caseSource('codex', f.shared, f.publisher)
  const grant = root => ({ adapter: 'codex', root, project: f.publisher, fromProject: f.flight, methods: true })
  const ctx = { cwd: f.flight, registryJSON: JSON.stringify({ a: grant(f.shared), b: grant(f.shared) }), defaultMode: 'manual' }
  const find = mechanism => findPublishedMethods({ mechanism }, ctx)
  const record = publish(method.id)
  journal.append('stream.jsonl', { ...record, id: 'not-published', kind: 'constraint' })
  assert.equal(runCaseSync(source).state, 'ready')
  const fake = searchCases(source, { cue: '下标' }).cards[0]
  const ref = caseRef(fake.evidence[0])
  assert.deepEqual(readPublishedMethod({ source: 'a', ref }, ctx), { state: 'denied' })
  for (let i = 0; i < 12; i++) journal.append('stream.jsonl', { kind: 'decision', ws: f.publisher, text: '下标' })
  journal.append('stream.jsonl', record)
  assert.equal(runCaseSync(source).state, 'ready')
  assert.equal(find('下标').proof?.text, record.text)
  assert.deepEqual(find('array index out of bounds while parsing config'), { state: 'ready', methods: [] })
  assert.deepEqual(find('config.arrayIndex out of bounds'), { state: 'ready', methods: [] })
  const other = fs.mkdtempSync(path.join(path.dirname(f.shared), 'other-'))
  const first = openJournal(other)
  for (let i = 0; i < 4; i++) first.append('stream.jsonl', publish('alternative-' + i))
  assert.equal(runCaseSync(caseSource('codex', other, f.publisher)).state, 'ready')
  ctx.registryJSON = JSON.stringify({ first: grant(other), exact: grant(f.shared) })
  const multiple = find(method.id + ' 数组下标配对')
  assert.equal(multiple.methods[0].source, 'exact')
  assert.ok(multiple.methods.length > 1 && multiple.methods.length <= 3)
  assert.ok(Buffer.byteLength(JSON.stringify(multiple)) < 3072)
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

test('合成第六端用同一基座索引、授权查询和恢复，无需登记宿主名称', async context => {
  const { findPublishedMethods, readPublishedMethod } = await import('../dsh-memory/lib/memory-method-recall.mjs')
  const { startCaseSync } = await import('../dsh-memory/lib/memory-case-index.mjs')
  const { once } = await import('node:events')
  const f = fixture(context)
  const adapter = 'fixture-harness'
  const format = 'journal-v1'
  const previous = Object.fromEntries(['MEMORY_CASE_RECALL', 'MEMORY_DISABLE_MAINTENANCE', 'MEMORY_CASE_RESTORE'].map(name => [name, process.env[name]]))
  Object.assign(process.env, { MEMORY_CASE_RECALL: 'manual', MEMORY_DISABLE_MAINTENANCE: '0' })
  delete process.env.MEMORY_CASE_RESTORE
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  assert.throws(() => caseSource(adapter, f.shared, f.publisher), /Unsupported case source/)
  assert.throws(() => caseSource('codex', f.shared, f.publisher, { format }), /Unsupported case source/)
  const source = caseSource(adapter, f.shared, f.publisher, { format })
  assert.deepEqual(source.streams, ['stream', 'tools'])
  const journal = openJournal(f.shared)
  const publication = shared.createMethodRecord(f.source, f.publisher, method, { file: testFile, name: testName })
  const originalToolOutput = '独立工具回执 fixture_call\r\n  保留原字节 🙂'
  journal.append('stream.jsonl', publication)
  journal.append('tools.jsonl', { id: 'fixture-call', ws: f.publisher, type: 'tool/result', phase: 'completed',
    tool: 'fixture_call', text: originalToolOutput }, { dedupeKey: 'fixture-call' })
  journal.append('tools.jsonl', { id: 'fixture-call', ws: f.publisher, type: 'tool/result', phase: 'completed',
    tool: 'fixture_call', text: '不得覆盖' }, { dedupeKey: 'fixture-call' })
  assert.equal(journal.rows('tools.jsonl').length, 1)
  assert.deepEqual(await once(startCaseSync(adapter, f.shared, format), 'close'), [0, null])
  const entry = { adapter, format, root: f.shared, project: f.publisher, fromProject: f.flight, methods: true }
  const registry = entry => JSON.stringify({ methods: entry, tools: { ...entry, methods: false } })
  const ctx = { cwd: f.flight, registryJSON: registry(entry) }
  const found = findPublishedMethods({ mechanism: '数组下标配对' }, ctx)
  assert.equal(found.proof?.text, publication.text)
  const ref = { source: 'methods', ref: found.proof.ref }
  assert.deepEqual(readPublishedMethod(ref, ctx), { state: 'exact', text: publication.text, origin: found.proof.origin })
  assert.deepEqual(readPublishedMethod(ref, { ...ctx, registryJSON: '{}' }), { state: 'denied' })
  assert.deepEqual(readPublishedMethod(ref, { ...ctx, registryJSON: registry({ ...entry, format: 'invalid' }) }), { state: 'denied' })
  assert.deepEqual(readPublishedMethod(ref, { ...ctx, cwd: f.register }), { state: 'denied' })

  const cliHere = path.dirname(cli)
  const run = (file, args, registryJSON = ctx.registryJSON) => {
    const run = spawnSync(process.execPath, [path.resolve(cliHere, file), ...args], { cwd: ctx.cwd, encoding: 'utf8',
      env: { ...process.env, MEMORY_CASE_SOURCES: registryJSON } })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout)
  }
  const { cards } = run('recall.mjs', ['recall', 'fixture_call', '--cases', '--source', 'tools'])
  const tool = ['show', cards[0].evidence[0].ref, '--source', 'tools']
  assert.deepEqual(run('recall.mjs', tool), { state: 'exact', text: originalToolOutput })
  for (const methods of ['true', null, 1]) {
    assert.deepEqual(run('recall.mjs', tool, JSON.stringify({ tools: { ...entry, methods } })), { state: 'denied' })
  }
  assert.deepEqual(run('recall.mjs', ['show', tool[1], '--source', '0'],
    JSON.stringify([{ ...entry, methods: false }])), { state: 'denied' })
  assert.deepEqual(run('recall.mjs', tool.slice(0, -1),
    JSON.stringify({ undefined: { ...entry, methods: false } })), { state: 'denied' })
  const { snapshot: { name } } = run('../tools/mem-maintenance.mjs', ['--root', f.shared, '--backup', '--adapter', adapter, '--format', format])
  const snapshot = path.join(f.shared, 'snapshots', name)
  const detached = path.join(path.dirname(f.shared), 'detached-fixture')
  closeCaseIndexCache()
  fs.renameSync(f.shared, detached)
  const output = run('restore-memory.mjs', ['--adapter', adapter, '--format', format,
    '--snapshot', path.join(detached, 'snapshots', path.basename(snapshot)), '--output', f.register])
  process.env.MEMORY_CASE_RESTORE = '1'
  const restored = { ...entry, root: output.ledger }
  assert.equal(runCaseSync(caseSource(adapter, restored.root, f.publisher, { format })).state, 'ready')
  assert.deepEqual(run('recall.mjs', tool, registry(restored)), { state: 'exact', text: originalToolOutput })
  assert.deepEqual(readPublishedMethod(ref, { ...ctx, registryJSON: registry(restored) }),
    { state: 'exact', text: publication.text, origin: found.proof.origin })
})

test('五端方法工具的安装入口返回同一证据，DSH 另验同目录身份线', async context => {
  const { buildMarketplace } = await import('../codex-memory/install.mjs')
  const { buildPackage, canBundle } = await import('./tools/build-package.mjs')
  const f = fixture(context)
  const base = path.dirname(f.shared)
  const publication = shared.createMethodRecord(f.source, f.publisher, method, { file: testFile, name: testName })
  openJournal(f.shared).append('stream.jsonl', publication)
  assert.equal(runCaseSync(caseSource('codex', f.shared, f.publisher)).state, 'ready')
  const allowed = { adapter: 'codex', root: f.shared, project: f.publisher, fromProject: f.flight, methods: true }
  const registry = JSON.stringify({ methods: allowed })
  const env = { ...process.env, MEMORY_CASE_RECALL: 'manual', MEMORY_CASE_SOURCES: registry,
    MEMORY_DISABLE_MAINTENANCE: '1', OPENCODE_MEM_HOME: path.join(base, 'oc'), ZCODE_MEM_HOME: path.join(base, 'zc'),
    DSH_HOME: path.join(base, 'dsh-home'), HOME: base, USERPROFILE: base }
  const run = (args, input, overrides) => {
    const run = spawnSync(process.execPath, args, { cwd: f.flight, env: { ...env, ...overrides }, input, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr + run.stdout)
    return run.stdout.trim()
  }
  const opencode = canBundle ? path.join(base, 'oc-package') : fileURLToPath(new URL('../plugin/self-memory', import.meta.url))
  if (canBundle) buildPackage('opencode', opencode)
  const mechanism = '按数组下标配对'
  const find = ['find', '--mechanism', mechanism]
  const marketplace = buildMarketplace(path.join(base, 'market'), { testEvidence: true, hookPython: process.env.CODEX_TEST_PYTHON })
  const codex = path.join(marketplace, 'plugins', 'codex-memory', 'agent-memory', 'recall.mjs')
  const cliOnly = root => {
    const module = pathToFileURL(path.join(root, 'memory-method-recall.mjs')).href
    assert.equal(run(['--input-type=module', '-e',
      `import * as methods from ${JSON.stringify(module)}; console.log(typeof methods.methodTools)`]), 'undefined')
    assert.equal(fs.existsSync(path.join(root, 'memory-method-tools.mjs')), false)
  }
  cliOnly(path.join(marketplace, 'plugins', 'codex-memory', 'dsh-memory', 'lib'))
  const codexProof = JSON.parse(run([codex, 'methods', ...find])).proof
  assert.equal(codexProof.text, publication.text)
  const show = ['show', codexProof.source, codexProof.ref]
  const readback = JSON.parse(run([codex, 'methods', ...show]))

  run([fileURLToPath(new URL('../workbuddy-memory/install.mjs', import.meta.url))])
  const buddy = path.join(base, '.workbuddy', 'skills', 'self-memory', 'bin', 'mem.mjs')
  cliOnly(path.dirname(buddy))
  assert.deepEqual(JSON.parse(run([buddy, 'methods', ...find])).proof, codexProof)
  assert.deepEqual(JSON.parse(run([buddy, 'methods', ...show])), readback)

  const zcode = path.join(base, 'zcode-package')
  buildPackage('zcode', zcode)
  fs.mkdirSync(env.ZCODE_MEM_HOME)
  fs.writeFileSync(path.join(env.ZCODE_MEM_HOME, 'config.json'), JSON.stringify({ exclude: [], workspaces: [f.flight] }))
  const auto = { MEMORY_CASE_RECALL: 'auto', CODEX_MEMORY_HOME: path.join(base, 'cx'), WORKBUDDY_MEM_HOME: path.join(base, 'wb') }
  for (const args of [[path.resolve(path.dirname(codex), '../codex-memory/hook.mjs')], [buddy, 'hook'],
    [path.join(zcode, 'bin/hook.mjs')], [fileURLToPath(new URL('../zcode-memory/bin/hook.mjs', import.meta.url))]]) {
    const id = 'authorized-' + (args[0].includes('zcode-memory') ? 'source' : 'package')
    const submit = (id, overrides, turn = id) => {
      const payload = { hook_event_name: 'UserPromptSubmit', session_id: id, turn_id: turn, prompt: '开发一个新功能', cwd: f.flight }
      const reply = run(args, JSON.stringify(payload), { ...auto, ...overrides })
      return JSON.parse(reply || '{}').hookSpecificOutput?.additionalContext || ''
    }
    const guide = submit(id)
    assert.match(guide, /先读.*实现[\s\S]*用实际观察到的代码操作/)
    assert.ok(!guide.includes(method.id) && !guide.includes(f.shared))
    assert.match(guide, /methods find --mechanism|memory_method_find/)
    for (const text of [submit(id), submit(id, {}, 'next'),
      submit('manual', { MEMORY_CASE_RECALL: 'manual' }), submit('revoked', { MEMORY_CASE_SOURCES: '{}' })]) {
      assert.doesNotMatch(text, /用实际观察到的代码操作/)
    }
  }
  const failure = { hook_event_name: 'PostToolUseFailure', session_id: 'failure', turn_id: 'first',
    tool_name: 'Bash', tool_use_id: 'failed', error: 'exit code 1', cwd: f.flight }
  const post = (args, payload, overrides = {}) => run(args, JSON.stringify(payload), { ...auto, ...overrides })
  const wb = [buddy, 'hook']
  const succeeded = { ...failure, hook_event_name: 'PostToolUse', tool_use_id: 'succeeded', error: null,
    tool_input: { command: 'echo failed to' }, tool_response: { exitCode: 0, stdout: 'not ok' } }
  assert.equal(post(wb, succeeded), '')
  assert.match(post(wb, failure), /methods find --mechanism/)
  assert.equal(post(wb, failure), '', '重复失败回执不应重复提示')
  assert.equal(post(wb, { ...failure, tool_use_id: 'revoked' }, { MEMORY_CASE_SOURCES: '{}' }), '')
  assert.equal(post(wb, { ...failure, tool_use_id: 'manual' }, { MEMORY_CASE_RECALL: 'manual' }), '')
  assert.equal(post(wb, { ...failure, tool_use_id: 'missing', cwd: undefined }), '')
  assert.match(post(wb, { ...succeeded, tool_use_id: 'nonzero', tool_response: { exitCode: 2 } }), /methods find/)
  assert.match(post(wb, { ...succeeded, tool_use_id: 'snake', tool_response: { exit_code: 3 } }), /methods find/)
  const records = fs.readFileSync(path.join(auto.WORKBUDDY_MEM_HOME, 'stream.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse)
  const status = id => records.find(row => row.type === 'tool/result' && row.callId === id)?.status
  assert.equal(status('succeeded'), 'completed')
  assert.equal(status('nonzero'), 'error')
  assert.equal(status('snake'), 'error')
  const zhook = [path.join(zcode, 'bin/hook.mjs')]
  assert.equal(post(zhook, failure, { MEMORY_CASE_SOURCES: '{}' }), '')
  for (const command of ['cd "src" && git log --oneline -20 && git ls-files', 'ls -la', 'Get-ChildItem -Force']) {
    assert.equal(post(zhook, { ...failure, tool_input: { command }, tool_use_id: command }), '')
  }
  assert.match(post(zhook, { ...failure, tool_input: { command: 'git status && npm test' }, tool_use_id: 'allowed' }), /memory_method_find/)
  assert.equal(post(zhook, { ...failure, tool_use_id: 'again' }), '')
  const rpc = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const zResults = run([path.join(zcode, 'bin', 'mcp.mjs')],
    [rpc(1, 'memory_method_find', { mechanism }), rpc(2, 'memory_method_read', { source: codexProof.source, ref: codexProof.ref })].join('\n') + '\n')
    .split('\n').map(value => JSON.parse(JSON.parse(value).result.content[0].text))
  assert.deepEqual(zResults, [{ state: 'ready', proof: codexProof }, readback])

  const proof = JSON.stringify(codexProof)
  const text = JSON.stringify(readback)
  run(['--input-type=module', '-'], `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@opencode/plugin') return { url: 'data:text/javascript,export const Plugin={define:x=>x}', shortCircuit: true }
      return next(specifier, context)
    } })
    const { default: plugin } = await import(${JSON.stringify(pathToFileURL(path.join(opencode, 'index.js')).href)})
    const tools = new Map()
    const hooks = {}
    const hook = async (name, fn) => { hooks[name] = fn; return { dispose() {} } }
    const cleanup = await plugin.setup({ location: { directory: process.cwd() }, session: { hook, context: () => [] },
      tool: { hook, transform: fn => fn({ namespace() {}, add: tool => tools.set(tool.options.namespace + '.' + tool.name, tool) }) } })
    assert.equal(typeof cleanup, 'function')
    const event = { sessionID: 'one', messageID: 'm', prompt: { text: '开发功能' }, messages: [{ role: 'user', content: '开发功能' }] }
    await hooks.prompt(event)
    await hooks.context(event)
    await hooks.context(event)
    assert.equal(JSON.stringify(event).match(/用实际观察到的代码操作/g)?.length, 1)
    const find = tools.get('method.find')
    const read = tools.get('method.read')
    assert.deepEqual(JSON.parse((await find.execute({ mechanism: ${JSON.stringify(mechanism)} })).content).proof, ${proof})
    assert.deepEqual(JSON.parse((await read.execute({ source: ${JSON.stringify(codexProof.source)}, ref: ${JSON.stringify(codexProof.ref)} })).content), ${text})
    process.env.MEMORY_CASE_SOURCES = '{}'
    const next = { ...event, messages: [{ role: 'user', content: '新问题' }] }
    await hooks.context(next)
    assert.doesNotMatch(JSON.stringify(next), /用实际观察到的代码操作/)
    assert.equal(JSON.parse((await find.execute({ mechanism: ${JSON.stringify(mechanism)} })).content).state, 'denied')
    await cleanup()
  `, auto)

  const dsh = path.join(base, 'dsh-package')
  buildPackage('dsh', dsh)
  // ccfde0f installed bytes, with CRLF throughout. Measure the whole package including workers.
  if (canBundle) for (const [root, baseline] of [
    [opencode, 87469], [path.dirname(path.dirname(codex)), 37520], [path.dirname(path.dirname(buddy)), 103511],
    [dsh, 232963], [zcode, 187554],
  ]) {
    const files = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    const size = files.reduce((sum, f) => sum + Buffer.byteLength(
      fs.readFileSync(path.join(f.parentPath, f.name), 'utf8').replace(/\r?\n/g, '\r\n')), 0)
    assert.ok(size <= baseline + 32768, `${root} grew by ${size - baseline} bytes`)
  }
  const config = path.join(env.DSH_HOME, 'dsh-memory')
  fs.mkdirSync(config, { recursive: true })
  fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({
    enabled: true, backfillOnMount: false, lines: [{ cwd: f.flight, name: 'first', root: 'first' }, { cwd: f.flight, name: 'other', root: 'other' }],
  }))
  run(['--input-type=module', '-'], `
    import assert from 'node:assert/strict'
    import { apply } from ${JSON.stringify(pathToFileURL(path.join(dsh, 'index.js')).href)}
    const fake = id => {
      const tools = new Map()
      const contexts = new Map()
      const agent = { id, session: { id, header: { cwd: process.cwd() }, deriveMessages: () => [] },
        ctx: { on() {}, tools: { register(tool) { tools.set(tool.name, tool) } }, systemPrompt: {
          context(x) { contexts.set(x.name ?? 'memory-method', x) }, section(x) { tools.set(x.name, x) },
        } } }
      return { agent, tools, contexts }
    }
    const a = fake('first'), b = fake('other')
    apply({ on() {}, effect() {}, agents: { list: () => [a.agent, b.agent] }, interval() {}, get() {} })
    const methodGuideText = host => typeof host.contexts.get('memory-method').text === 'function'
      ? host.contexts.get('memory-method').text() : host.contexts.get('memory-method').text
    assert.match(methodGuideText(a), /memory_method_find/)
    assert.equal(methodGuideText(b), '')
    const lookup = async tools => JSON.parse((await tools.get('memory_method_find').execute({ mechanism: ${JSON.stringify(mechanism)} })).text)
    assert.deepEqual((await lookup(a.tools)).proof, ${proof})
    assert.deepEqual(JSON.parse((await a.tools.get('memory_method_read').execute({
      source: ${JSON.stringify(codexProof.source)}, ref: ${JSON.stringify(codexProof.ref)},
    })).text), ${text})
    assert.equal((await lookup(b.tools)).state, 'denied')
    process.env.MEMORY_CASE_SOURCES = '{}'
    assert.equal(methodGuideText(a), '')
    assert.equal((await lookup(a.tools)).state, 'denied')
  `, { ...auto, MEMORY_CASE_SOURCES: JSON.stringify({ methods: { ...allowed, fromLine: 'first' } }), DSH_DISABLE_MAINTENANCE: '1' })
})

test('DSH 安装包从本地配置查询发布方法，按登记目录和身份线授权，撤权立即生效', async context => {
  const { buildPackage } = await import('./tools/build-package.mjs')
  const f = fixture(context)
  const base = path.dirname(f.shared)
  const pkg = path.join(base, 'dsh-config-package')
  buildPackage('dsh', pkg)
  const publication = shared.createMethodRecord(f.source, f.publisher, method, { file: testFile, name: testName })
  openJournal(f.shared).append('stream.jsonl', publication)
  assert.equal(runCaseSync(caseSource('codex', f.shared, f.publisher)).state, 'ready')
  // 两个同名登记目录处在同一个 Git 根下，DSH 仍视为不同工作区。
  const gitRoot = path.join(base, 'monorepo')
  const allowed = path.join(gitRoot, 'first', 'project')
  const sibling = path.join(gitRoot, 'second', 'project')
  const memory = path.join(base, 'dsh-config-ledger')
  for (const folder of [path.join(gitRoot, '.git'), allowed, sibling, memory]) fs.mkdirSync(folder, { recursive: true })
  const config = {
    enabled: true, anchor: false, arrival: false, backfillOnMount: false, workspaces: [],
    lines: [{ cwd: allowed, name: 'dev', root: 'first' }, { cwd: allowed, name: 'other', root: 'other' },
      { cwd: sibling, name: 'dev', root: 'sibling' }],
  }
  const methodSources = { library: { adapter: 'codex', root: f.shared, project: f.publisher,
    fromProject: allowed, fromLine: 'dev', methods: true } }
  const env = { ...process.env, DSH_HOME: path.join(base, 'dsh'), DSH_MEMORY_HOME: memory, DSH_DISABLE_MAINTENANCE: '1' }
  delete env.MEMORY_CASE_SOURCES
  delete env.MEMORY_CASE_RECALL
  const run = spawnSync(process.execPath, ['--input-type=module', '-'], { env, cwd: allowed, encoding: 'utf8', input: `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import { apply } from ${JSON.stringify(pathToFileURL(path.join(pkg, 'index.js')).href)}
    const config = ${JSON.stringify(config)}
    const sources = ${JSON.stringify(methodSources)}
    const configPath = ${JSON.stringify(path.join(memory, 'config.json'))}
    const write = patch => fs.writeFileSync(configPath, '\\uFEFF' + JSON.stringify({ ...config, ...patch }))
    const toolsFor = (id, cwd) => {
      const tools = new Map()
      const agent = { id, session: { id, header: { cwd }, deriveMessages: () => [] },
        ctx: { tools: { register(tool) { tools.set(tool.name, tool) } }, systemPrompt: { context() {}, section() {} } } }
      return { agent, tools }
    }
    const a = toolsFor('first', process.cwd()), other = toolsFor('other', process.cwd())
    const sibling = toolsFor('sibling', ${JSON.stringify(sibling)}), unknown = toolsFor('unknown', process.cwd())
    write({ methodSources: sources })
    const stop = []
    apply({ on() {}, effect(fn) { stop.push(fn()) }, agents: { list: () => [a.agent, other.agent, sibling.agent, unknown.agent] } })
    try {
      const call = async (session, name, input) => {
        assert.ok(session.tools.has(name), 'DSH did not register ' + name)
        return JSON.parse((await session.tools.get(name).execute(input)).text)
      }
      const find = session => call(session, 'memory_method_find', { mechanism: '按数组下标配对' })
      const found = await find(a)
      assert.equal(found.proof?.text, ${JSON.stringify(publication.text)})
      const ref = { source: found.proof.source, ref: found.proof.ref }
      const read = session => call(session, 'memory_method_read', ref)
      const exact = { state: 'exact', origin: found.proof.origin, text: ${JSON.stringify(publication.text)} }
      assert.deepEqual(await read(a), exact)
      const local = await call(a, 'recall', { query: '按数组下标配对', cases: true })
      assert.equal(JSON.stringify(local).includes(found.proof.ref), false)
      for (const excluded of [other, sibling]) {
        assert.equal((await find(excluded)).state, 'denied')
        assert.deepEqual(await read(excluded), { state: 'denied' })
      }
      assert.equal(unknown.tools.size, 0)
      process.env.MEMORY_CASE_RECALL = 'off'
      assert.equal((await find(a)).state, 'unavailable')
      process.env.MEMORY_CASE_RECALL = 'manual'
      process.env.MEMORY_CASE_SOURCES = JSON.stringify(sources)
      write({ methodSources: {} })
      assert.equal((await find(a)).state, 'denied')
      assert.deepEqual(await read(a), { state: 'denied' })
      write({ methodSources: [] })
      assert.deepEqual(await read(a), { state: 'denied' })
      write({ methodSources: sources, enabled: false })
      assert.deepEqual(await read(a), { state: 'denied' })
      write({ methodSources: sources })
      assert.deepEqual(await read(a), exact)
      fs.writeFileSync(configPath, '{')
      assert.deepEqual(await read(a), { state: 'denied' })
      fs.unlinkSync(configPath)
      assert.deepEqual(await read(a), { state: 'denied' })
    } finally { for (const dispose of stop) dispose() }
  ` })
  assert.equal(run.status, 0, run.stderr + run.stdout)
})
