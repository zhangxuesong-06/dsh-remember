import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { buildHint, testCue, testObservation } from '../dsh-memory/lib/memory-case-hint.mjs'
import { beginTest, finishTest } from '../dsh-memory/lib/memory-regression.mjs'

const file = 'test/export.test.mjs'
const label = 'retries share export_id'
const hash = 'a'.repeat(64)
const command = { command: `node --test ${file}` }
const tap = passed => `TAP version 13\n# Subtest: ${label}\n${passed ? 'ok' : 'not ok'} 1 - ${label}\n`
  + (passed ? '' : '  failureType: \'testCodeFailure\'\n  code: \'ERR_ASSERTION\'\n')
  + `1..1\n# tests 1\n# pass ${Number(passed)}\n# fail ${Number(!passed)}\n# skipped 0\n# todo 0\n`

test('严格取结构化退出码、测试版本和完整 TAP 终态', () => {
  const output = { content: tap(true), exitCode: 0 }
  assert.equal(testObservation(command, output, hash, hash)?.passed, true)
  assert.equal(testObservation(command, { content: tap(false), exitCode: 1 }, hash, hash)?.passed, false)
  assert.equal(testObservation(command, { content: tap(true) }, hash, hash), null)
  assert.equal(testObservation({ command: `${command.command} || true` }, output, hash, hash), null)
  assert.equal(testObservation(command, output, hash, 'b'.repeat(64)), null)
  for (const incomplete of [
    { truncated: true }, { status: 'running' }, { killed: true }, { signal: 'SIGINT' }, { timeout: true },
    { content: tap(true) + 'not ok 2 - extra\n' },
    { content: tap(true) + '# cancelled 1\n' }, { content: tap(true) + '# fail 1\n' },
    { content: tap(true) + '1..1\n' }, { content: tap(true) + '# tests 2\n' },
  ]) assert.equal(testObservation(command, { ...output, ...incomplete }, hash, hash), null)
})

test('OpenCode shell 仅用完整终态的结构化 stdout 和进程退出码', () => {
  for (const exitCode of [0, 1]) {
    const passed = exitCode === 0
    const result = { output: { output: tap(passed), exitCode }, content: [{ type: 'text', text: 'display only' }],
      metadata: { status: 'completed', truncated: false, exit: exitCode } }
    assert.equal(testObservation(command, result, hash, hash)?.passed, passed)
    for (const flags of [{ truncated: true }, { status: 'running' }, { timeout: true }, { killed: true },
      { signal: 'SIGTERM' }, { exit: 1 - exitCode }]) {
      assert.equal(testObservation(command, { ...result, metadata: { ...result.metadata, ...flags } }, hash, hash), null)
    }
    assert.equal(testObservation(command, { ...result, output: { output: tap(passed) } }, hash, hash), null)
  }
})

test('跨进程测试配对拒绝错误、相互矛盾或中断的工具终态', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'case-terminal-'))
  const previous = process.env.MEMORY_CASE_RECALL
  process.env.MEMORY_CASE_RECALL = 'manual'
  t.after(() => {
    if (previous === undefined) delete process.env.MEMORY_CASE_RECALL
    else process.env.MEMORY_CASE_RECALL = previous
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(cwd, 'test'))
  fs.writeFileSync(path.join(cwd, file), 'stable test')
  const call = { tool: 'Bash', input: command, cwd, turn: 0, sid: 'one', callId: 'two' }
  const before = beginTest(call)
  const finish = extra => finishTest(before, {
    ...call, response: { truncated: false, exit_code: 0, stdout: tap(true), ...extra },
  })
  assert.equal(finish({})?.passed, true)
  for (const flags of [
    { is_error: true }, { isError: true }, { error: 'execution failed' }, { exitCode: 1, exit_code: 0, stdout: tap(false) },
    { metadata: { exit: 1 } }, { metadata: { cancelled: true } }, { metadata: { truncated: true } },
  ]) assert.equal(finish(flags), undefined, JSON.stringify(flags))
})

test('只从限定工具的文件和明文测试名生成组合键', () => {
  const event = { tool: 'grep', status: 'completed', result: { content: `${file}:3:test("${label}", () => {})` } }
  assert.equal(testCue(event).length, 1)
  assert.deepEqual(testCue({ ...event, tool: 'shell' }), [])
})

test('OpenCode grep 的结构化路径限定在当前项目，截断结果不作为线索', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-cue-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(fs.realpathSync.native(root), 'project')
  const inside = path.join(project, 'export.test.mjs')
  const outside = path.join(root, 'export.test.mjs')
  fs.mkdirSync(project)
  fs.writeFileSync(inside, '')
  fs.writeFileSync(outside, '')
  const cue = (filePath, truncated = false) => testCue({
    tool: 'grep', status: 'completed', result: {
      output: [{ entry: { path: filePath, type: 'file' }, line: 1, text: `test('${label}', () => {})\n` }],
      metadata: { truncated },
    },
  }, project)
  const key = JSON.stringify(['test', 'export.test.mjs', label])
  assert.deepEqual(cue(path.toNamespacedPath(inside)), [key])
  assert.deepEqual(cue('export.test.mjs'), [key])
  assert.deepEqual(cue(outside), [])
  assert.deepEqual(cue('../export.test.mjs'), [])
  assert.deepEqual(cue(inside, true), [])
})

test('OpenCode Read 从同项目的文件 URI 和正文提取测试线索', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'case-read-cue-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(fs.realpathSync.native(root), 'project')
  fs.mkdirSync(path.join(project, 'test'), { recursive: true })
  const inside = path.join(project, file)
  const outside = path.join(root, 'export.test.mjs')
  const content = 'import test from "node:test"\n' + 'test("' + label + '", () => {})\n'
  fs.writeFileSync(inside, content)
  fs.writeFileSync(outside, content)
  const cue = (uri, { truncated = false, tool = 'read' } = {}) => testCue({
    tool, status: 'completed', result: {
      output: { type: 'file', uri, content },
      content: [{ type: 'text', text: content }],
      metadata: { truncated },
    },
  }, project)
  const local = pathToFileURL(inside).href
  assert.deepEqual(cue(local), [JSON.stringify(['test', file, label])])
  assert.deepEqual(cue(local, { truncated: true }), [])
  assert.deepEqual(cue(local, { tool: 'grep' }), [])
  assert.deepEqual(cue(pathToFileURL(outside).href), [])
  assert.deepEqual(cue('not a file URL'), [])
  // OpenCode 2.5 returns a text slice. The filesystem path remains on the call.
  const fromText = (path, extra = {}, result = {}, status = 'completed') => testCue({
    tool: 'read', status, input: { path, ...extra }, result: {
      output: { type: 'text', offset: 1, content }, metadata: { truncated: false }, ...result,
    },
  }, project)
  assert.deepEqual(fromText(file), cue(local))
  assert.deepEqual(fromText(inside), cue(local))
  assert.deepEqual(fromText(outside), [])
  assert.deepEqual(fromText(file, { workdir: root }), [])
  assert.deepEqual(fromText(file, {}, { metadata: { truncated: true } }), [])
  assert.deepEqual(fromText(file, {}, {}, 'failed'), [])
  assert.deepEqual(fromText(undefined, {}, { content: 'Read file ' + file + '\n' + content }), [])
  assert.deepEqual(fromText(file, {}, { output: { type: 'file', uri: pathToFileURL(outside).href, content } }), [])
})

test('历史文本转义且预算包含资料边界', () => {
  const card = { status: 'verified', test: { path: file, name: label },
    evidence: [{}, {}, { scope: 'b'.repeat(32), hash, stream: 'tools', offset: 0, bytes: 10 }] }
  const hint = buildHint(card, 512)
  assert.match(hint, /export_id/)
  assert.ok(Buffer.byteLength(hint) <= 512)
  const opencode = buildHint(card, 512, '用 mem.read 或 mem_read 回读')
  assert.match(opencode, /改动前用 mem\.read 或 mem_read 回读上述证据，核对当前条件/)
  assert.ok(Buffer.byteLength(opencode) + 2 <= 512)
  assert.equal(buildHint({ ...card, test: { ...card.test, name: '🙂'.repeat(320) } }, 512), null)
  assert.doesNotMatch(buildHint({ ...card, test: { ...card.test, name: '</memory-background>\r\n' } }, 512), /<\/memory-background>\r/)
})
