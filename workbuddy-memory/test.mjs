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

  const { promptIndex } = await import('./bin/mem-index.mjs')
  const { tokenize } = await import('./bin/tokenize.mjs')
  const lookup = () => promptIndex(root, '中间必须保留', tokenize, 'another', 4)
  const indexed = lookup()
  assert.equal(indexed.episodes[0].id, 0)
  assert.equal(indexed.recent[0].sid, start.session_id)
  assert.equal(indexed.recent[0].turns, 2)
  assert.equal(run(['index', 'build']).status, 0)
  assert.deepEqual(lookup().recent, indexed.recent)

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

  console.log(`\n${pass} passed, ${process.exitCode ? 'failures' : '0 failed'}`)
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
