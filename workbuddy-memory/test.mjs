// WorkBuddy hook 回归测试：每次 hook 都是独立进程，全部用临时库。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createIntegrity, putBlob } from './bin/mem-evidence.mjs'
import assert from 'node:assert/strict'

const here = path.dirname(fileURLToPath(import.meta.url))
const mem = process.env.WORKBUDDY_TEST_BIN || path.join(here, 'bin', 'mem.mjs')
const base = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Temp/opencode') : os.tmpdir()
fs.mkdirSync(base, { recursive: true })
const root = fs.mkdtempSync(path.join(base, 'wb-memory-'))
const env = { ...process.env, WORKBUDDY_MEM_HOME: root, WORKBUDDY_DISABLE_MAINTENANCE: '1' }
let pass = 0
const check = (name, cond, extra = '') => {
  if (cond) pass += 1
  else { console.error('FAIL ' + name + (extra ? '  ' + extra : '')); process.exitCode = 1 }
}
const run = (cmd, payload, options) => spawnSync(process.execPath, [mem, ...cmd], {
  input: payload === undefined ? '' : JSON.stringify(payload),
  env, encoding: 'utf8', windowsHide: true, ...options,
})
const hook = (event, payload) => run(['hook'], { hook_event_name: event, cwd: root, session_id: 's1', ...payload })
const rows = () => fs.readFileSync(path.join(root, 'stream.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

try {
  const config = path.join(root, 'config.json')
  for (const setting of [{ enabled: false }, { captureTools: false }]) {
    fs.writeFileSync(config, JSON.stringify(setting))
    hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'ignored', tool_input: { command: 'echo ignored' } })
    hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'ignored', tool_response: 'ignored' })
    assert.ok(!fs.existsSync(path.join(root, 'pending.json')) && !fs.existsSync(path.join(root, 'blobs')))
    if (setting.enabled === false) {
      assert.equal(hook('UserPromptSubmit', { session_id: 'disabled', prompt: '禁用验证' }).stdout, '')
      assert.equal(hook('SessionStart', { source: 'compact' }).stdout, '')
    }
  }
  fs.unlinkSync(config)
  // 1. 长回答完整保存；同一消息 ID 不重复
  const long = '    ' + '开头'.repeat(4000) + '中间必须保留' + '结尾'.repeat(4000) + '\r\n'
  hook('Stop', { message_id: 'a1', last_assistant_message: long })
  hook('Stop', { message_id: 'a1', last_assistant_message: long })
  const saved = rows().filter((r) => r.type === 'assistant/message')
  check('长回答只记一条', saved.length === 1, 'count=' + saved.length)
  check('长回答保留缩进、中部和末尾换行', saved[0]?.text === long)
  check('回答带来源 ID', saved[0] && saved[0].eventKey === 'assistant:s1:a1')

  // 2. 用户消息与线索
  const prompt = '\t继续做缓存功能 \r\n'
  hook('UserPromptSubmit', { prompt, message_id: 'u1' })
  hook('UserPromptSubmit', { prompt: '👍', message_id: 'u2' })
  hook('UserPromptSubmit', { prompt: ' \r\n', message_id: 'empty' })
  const messages = rows().filter(r => r.type === 'user/message')
  check('原话独立于检索分词并保留缩进', messages.length === 2 && messages[0].text === prompt && messages[1].text === '👍')

  // 3. 工具前后版本
  const file = path.join(root, 'cache.js')
  fs.writeFileSync(file, 'version one')
  hook('PreToolUse', { tool_name: 'Write', tool_use_id: 'c1', tool_input: { path: file } })
  fs.writeFileSync(file, 'version two')
  hook('PostToolUse', { tool_name: 'Write', tool_use_id: 'c1', tool_input: { path: file }, tool_response: 'saved' })
  const artifact = rows().find((r) => r.type === 'artifact')
  check('成功写入生成产物', !!artifact)
  const readBlob = (hash) => fs.readFileSync(path.join(root, 'blobs', hash)).toString('utf8')
  check('保存前后版本', artifact && readBlob(artifact.versions.before.sha256) === 'version one'
    && readBlob(artifact.versions.after.sha256) === 'version two')
  check('工具完整结果可回读', rows().some((r) => r.evidence && readBlob(r.evidence.sha256) === 'saved'))

  // 4. 失败不生成产物
  const bad = path.join(root, 'bad.js')
  hook('PreToolUse', { tool_name: 'Write', tool_use_id: 'c2', tool_input: { path: bad } })
  hook('PostToolUse', { tool_name: 'Write', tool_use_id: 'c2', tool_input: { path: bad }, is_error: true, tool_response: 'permission denied' })
  check('失败结果标 error', rows().some((r) => r.type === 'tool/result' && r.status === 'error'))
  check('失败不生成产物', rows().filter((r) => r.type === 'artifact' && r.path === bad).length === 0)

  // 5. 校验与篡改
  const v1 = run(['verify'])
  check('账本 OK', v1.status === 0 && /ledger=OK/.test(v1.stdout), v1.stdout)
  const stream = path.join(root, 'stream.jsonl')
  const original = fs.readFileSync(stream, 'utf8')
  fs.writeFileSync(stream, original.replace('继续做缓存功能', '继续做缓存XX'))
  const v2 = run(['verify'])
  check('篡改被检出', v2.status === 1 && /BAD/.test(v2.stdout), v2.stdout)
  fs.writeFileSync(stream, original)

  const checkpointRoot = fs.mkdtempSync(path.join(root, 'checkpoint-'))
  const { tailHasEvent } = await import('./bin/ledger-records.mjs')
  const events = path.join(checkpointRoot, 'events.jsonl')
  fs.writeFileSync(events, '{"eventKey":"\\u0061\\/b","text":"unrelated"}\n{"text":"a/b"}\n')
  assert.equal(tailHasEvent(events, 'a/b'), true)
  assert.equal(tailHasEvent(events, 'unrelated'), false)
  fs.appendFileSync(events, '{"text":"padding"}\n'.repeat(1999))
  assert.equal(tailHasEvent(events, 'a/b'), false)
  const split = '{"eventKey":"跨块/🙂","text":"'
  fs.writeFileSync(events, split + 'x'.repeat(256 * 1024 - 18) + '"}\n')
  assert.equal(tailHasEvent(events, '跨块/🙂'), true)
  assert.equal(tailHasEvent(events, '跨块/🙂', 256 * 1024), false)
  const checkpointFile = path.join(checkpointRoot, 'stream.jsonl')
  const checkpoint = createIntegrity(checkpointRoot)
  const verifiedPrefix = '{"text":"verified prefix"}\n'
  const appendedLine = '{"text":"new line"}\n'
  fs.writeFileSync(checkpointFile, verifiedPrefix)
  checkpoint.record('stream.jsonl')
  fs.appendFileSync(checkpointFile, appendedLine)
  const parse = JSON.parse
  try {
    JSON.parse = (value, ...args) => {
      assert.notEqual(value, verifiedPrefix.trimEnd(), 'the checkpointed row should not be parsed again')
      return parse(value, ...args)
    }
    checkpoint.record('stream.jsonl', appendedLine)
  } finally { JSON.parse = parse }
  check('追加后字节检查点仍可逐条复核', checkpoint.verify().ok)
  const invalidHash = '{"text":"new line","hash":"invalid"}\n'
  fs.appendFileSync(checkpointFile, invalidHash)
  assert.throws(() => checkpoint.record('stream.jsonl', invalidHash), /text hash mismatch/)
  assert.throws(() => checkpoint.record('stream.jsonl'), /text hash mismatch/)
  fs.writeFileSync(checkpointFile, verifiedPrefix.replace('verified', 'modified') + appendedLine + appendedLine)
  assert.throws(() => checkpoint.record('stream.jsonl', appendedLine), /checkpointed bytes changed/)
  check('正常追加不接纳改写过的旧前缀', checkpoint.verify().status === 'BAD')

  // 6. 重放补齐产物
  const replayFile = path.join(root, 'replay.js')
  const replayBefore = putBlob(root, 'replay before').sha256
  const replayAfter = putBlob(root, 'replay after').sha256
  fs.appendFileSync(stream, JSON.stringify({
    ts: Date.now(), who: 'act', type: 'tool/result', text: '写完了', tool: 'Write', eventKey: 'tool:s1:r1:result',
    status: 'completed', files: [{ path: replayFile, before: { state: 'saved', sha256: replayBefore }, after: { state: 'saved', sha256: replayAfter } }],
  }) + '\n')
  run(['replay'])
  run(['replay'])
  check('重放只补一条产物', rows().filter((r) => r.type === 'artifact' && r.path === replayFile).length === 1)

  // 7. show 能读完整原文
  const shown = run(['show', '0'])
  check('show 能回读原文', shown.status === 0 && shown.stdout.includes('中间必须保留'))

  // 8. 维护 CLI 能校验同一个库
  const maint = spawnSync(process.execPath, [path.join(path.dirname(mem), 'mem-maintenance.mjs'), '--verify'], {
    env, encoding: 'utf8', windowsHide: true,
  })
  check('维护 verify 能跑', maint.status === 0 && /"status": "OK"/.test(maint.stdout), maint.stdout.slice(0, 120))

  // 9. 派生索引能构建且可重复构建
  const idx = run(['index', 'build'])
  check('索引构建能跑', idx.status === 0 && /"ok":true/.test(idx.stdout), idx.stdout.slice(0, 120))
  const idx2 = run(['index', 'build'])
  check('索引可重复构建', idx2.status === 0 && /"ok":true/.test(idx2.stdout), idx2.stdout.slice(0, 120))

  // 新会话的概况和检索共用首提示，空开场和后续提示不重复注入。
  const start = { source: 'startup', session_id: 'opening-test' }
  check('空开场不注入', !hook('SessionStart', start).stdout.trim())
  const first = hook('UserPromptSubmit', { ...start, prompt: '首次会话测试' })
  check('索引有近期概况', first.stdout.includes('记忆·醒来') && !first.stdout.includes('首次会话测试'), first.stdout)
  const next = hook('UserPromptSubmit', { ...start, prompt: '同场继续测试' })
  check('后续提示不重复概况', !next.stdout.includes('记忆·醒来'), next.stdout)
  const compact = hook('SessionStart', { ...start, source: 'compact' })
  check('压缩后仍提示查原话', compact.stdout.includes('更早的上下文已压缩'), compact.stdout)

  const { appendIndex, openPromptIndex, promptIndex } = await import('./bin/mem-index.mjs')
  const { tokenize } = await import('./bin/tokenize.mjs')
  const lookup = () => promptIndex(root, '中间必须保留', tokenize, 'another', 4)
  const indexed = lookup()
  assert.equal(indexed.episodes[0].id, 0)
  assert.equal(indexed.recent[0].sid, start.session_id)
  assert.equal(indexed.recent[0].turns, 2)
  assert.equal(run(['index', 'build']).status, 0)
  assert.deepEqual(lookup().recent, indexed.recent)

  // Observe the actual hook process, including its early return on redelivery.
  const observer = path.join(root, 'observe-index.cjs')
  fs.writeFileSync(observer, `
    const sqlite = require('node:sqlite')
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(file, options) {
        super(file, options)
        this.track = require('node:path').basename(file) === 'index.db'
        if (this.track) console.error('index-open')
      }
      close() {
        super.close()
        if (this.track) console.error('index-close')
      }
    }
  `)
  for (const generation_id of ['initial', 'initial', 'second']) {
    const result = run(['hook'], {
      hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'redelivery', generation_id, prompt: '同一句提示',
    }, { env: { ...env, NODE_OPTIONS: `--require ${JSON.stringify(observer)}` } })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stderr.match(/index-(open|close)/g), ['index-open', 'index-close'])
  }
  assert.deepEqual(rows().filter(row => row.sid === 'redelivery').map(row => row.turnID), ['initial', 'second'])
  assert.equal(lookup().recent[0].turns, 2)

  // A background index writer must not stall or lose the first message.
  const { DatabaseSync } = await import('node:sqlite')
  const writer = new DatabaseSync(path.join(root, 'index.db'))
  try {
    const connection = openPromptIndex(root)
    try {
      assert.ok(promptIndex(root, '醒来', tokenize, 'concurrent', 4, connection))
      const row = { who: 'he', text: '另一个写入者' }
      const line = JSON.stringify(row) + '\n'
      fs.appendFileSync(stream, line.repeat(2))
      assert.equal(appendIndex(root, row, tokenize, line, connection), false)
      assert.equal(lookup(), null)
      writer.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK')
    } finally { connection.close() }
    assert.equal(run(['index', 'build']).status, 0)
    writer.exec('BEGIN IMMEDIATE')
    const blocked = run(['hook'], { hook_event_name: 'UserPromptSubmit', cwd: root,
      session_id: 'busy', message_id: 'busy-1', prompt: '索引锁定期间的原文' }, { timeout: 2000 })
    assert.equal(blocked.status, 0, blocked.error?.message || blocked.stderr)
    assert.ok(blocked.stdout.includes('记忆·醒来'))
  } finally { writer.close() }
  assert.equal(lookup(), null)
  assert.equal(rows().at(-1).text, '索引锁定期间的原文')
  assert.equal(run(['index', 'build']).status, 0)
  assert.equal(lookup().recent[0].sid, 'busy')

  // 当前轮的工具调用先入库，显式回查仍须找到上一场的原话。
  const caseCli = (...args) => {
    const result = run(args, undefined, {
      cwd: root, env: { ...env, MEMORY_CASE_RECALL: 'manual', MEMORY_DISABLE_MAINTENANCE: '0' },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const savedPrompt = '隔离夹具 quartz_previous'
  hook('UserPromptSubmit', { prompt: savedPrompt, session_id: 'prior', message_id: 'prior-message' })
  assert.equal(caseCli('case-index-sync').state, 'ready')
  hook('UserPromptSubmit', { prompt: '再核对一次这个功能', message_id: 'current' })
  hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'lookup',
    tool_input: { command: 'node mem.mjs recall quartz_previous --cases' } })
  const found = caseCli('recall', 'quartz_previous', '--cases')
  assert.equal(found.state, 'ready', JSON.stringify(found))
  const card = found.cards.find(card => card.summary === savedPrompt)
  assert.ok(card)
  assert.deepEqual(caseCli('show', card.evidence[0].ref), { state: 'exact', text: savedPrompt })

  // CLI 2.181 reports only byte counts at PostToolUse. The transcript gets
  // the full result later, and generation_id joins this turn's native events.
  const session = 'session-123'
  const projects = path.join(root, 'projects', 'example')
  fs.mkdirSync(projects, { recursive: true })
  const transcript = path.join(projects, session + '.jsonl')
  const turn = 'generation-1'
  const native = (event, payload) => {
    const result = run(['hook'], { hook_event_name: event, cwd: root, session_id: session, generation_id: turn,
      transcript_path: transcript, ...payload }, { env: { ...env, WORKBUDDY_CONFIG_DIR: root, MEMORY_CASE_RECALL: 'auto' } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const testFile = path.join(root, 'sample.test.mjs')
  fs.writeFileSync(testFile, 'original version')
  native('UserPromptSubmit', { prompt: 'fixture-consistency' })
  const command = 'node --test --test-reporter=tap sample.test.mjs'
  const results = []
  for (const id of ['fail', 'pass', 'modified', 'short', 'foreign', 'other-turn', 'other-command', 'stale', 'conflict', 'duplicate']) {
    const call = { tool_name: 'Bash', tool_use_id: id, tool_input: { command } }
    native('PreToolUse', call)
    if (id === 'modified') fs.writeFileSync(testFile, 'edited')
    const exit = Number(id === 'fail')
    const stdout = `TAP version 13\n${exit ? 'not ' : ''}ok 1 - sample stable\n${exit ? '  code: ERR_ASSERTION\n' : ''}1..1\n# tests 1\n# pass ${1-exit}\n# fail ${exit}\n# skipped 0\n# todo 0\n`
    const text = `Stdout: ${stdout}\nStderr: (empty)\nExit Code: ${exit}\nSignal: (none)`
    const response = { exitCode: exit, signal: null, interrupted: false, sandboxDenied: false, stderrBytesTruncated: 0,
      stdoutBytesTruncated: 0, stderr_bytes: 0, stdout_bytes: Buffer.byteLength(stdout) + Number(id === 'short'),
      tool_error_code: exit ? '8002' : '0', ...(exit && { is_error: true, error: text.slice(0, 80) }) }
    native('PostToolUse', { ...call, generation_id: id === 'other-turn' ? 'generation-2' : turn, tool_response: response })
    fs.writeFileSync(testFile, 'original version')
    const providerData = { conversationRequestId: id === 'stale' ? 'old' : turn }
    const common = { sessionId: id === 'foreign' ? 'another' : session, cwd: root, name: 'Bash', callId: id, providerData }
    fs.appendFileSync(transcript, JSON.stringify({ ...common, type: 'function_call', id,
      arguments: JSON.stringify({ command: id === 'other-command' ? 'node other.mjs' : command }) }) + '\n')
    const rawResponse = id === 'conflict' ? { ...response, interrupted: true } : response
    const result = { ...common, type: 'function_call_result', parentId: id, status: 'completed', output: { type: 'text', text },
      providerData: { ...providerData, toolResult: { rawResponse, content: text } } }
    fs.appendFileSync(transcript, (JSON.stringify(result) + '\n').repeat(id === 'duplicate' ? 2 : 1))
    results.push(text)
  }
  for (let i = 0; i < 2; i++) native('Stop', { last_assistant_message: 'done' })
  const captured = rows().filter(row => row.sid === session)
  assert.equal(captured[0].turnID, turn)
  assert.equal(captured.at(-1).turnID, turn)
  assert.equal(captured.filter(row => row.type === 'tool/result').length, results.length)
  assert.equal(captured.filter(row => row.type === 'assistant/message').length, 1)
  assert.equal(captured.find(row => row.type === 'tool/result').status, 'error')
  const proofs = captured.filter(row => row.type === 'test/observation')
  assert.deepEqual(proofs.map(r => readBlob(r.evidence.sha256)), results.slice(0, 2))
  assert.deepEqual(proofs.map(r => r.caseTest.passed), [false, true])
  assert.equal(caseCli('case-index-rebuild').state, 'ready')
  const verified = caseCli('recall', 'fixture-consistency', '--cases').cards.find(c => c.status === 'verified')
  assert.ok(verified)
  assert.deepEqual(caseCli('show', verified.evidence[2].ref), { state: 'exact', text: results[1] })
  const followUp = { session_id: 'other-session', generation_id: 'another', prompt: '核对 `sample.test.mjs` 的 `sample stable`' }
  assert.match(native('UserPromptSubmit', followUp), /<memory-case>/)
  assert.doesNotMatch(native('UserPromptSubmit', followUp), /<memory-case>/)

  console.log(`\n${pass} passed, ${process.exitCode ? 'failures' : '0 failed'}`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
