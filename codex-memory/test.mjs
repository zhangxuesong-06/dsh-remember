import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildMarketplace } from './install.mjs'
import { caseSource, closeCaseIndexCache, readCaseRef, readEvidence, runCaseSync, searchCases } from '../dsh-memory/lib/memory-case-index.mjs'
import { seedVerifiedCodexCase } from '../agent-memory/fixtures/verified-codex-case.mjs'
import { openJournal, sha256 } from '../tools/mem-journal-write.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

test('账本只复用已校验的检查点，拒绝旧正文摘要错误和字节变化', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-checked-prefix-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const journal = openJournal(root)
  const name = 'stream.jsonl'
  const file = path.join(root, name)
  const legacy = Buffer.from(JSON.stringify({ text: '原话', hash: sha256('另外一句') }) + '\r\n')
  fs.writeFileSync(file, legacy)
  journal.atomicWrite(journal.checkpoint, { version: 1, files: { [name]: { bytes: legacy.length, sha256: sha256(legacy), records: 1 } } })
  assert.throws(() => journal.append(name, { text: 'first' }), /text hash mismatch/)
  const valid = Buffer.from(JSON.stringify({ text: '原话', hash: sha256('原话') }) + '\r\n')
  fs.writeFileSync(file, valid)
  journal.atomicWrite(journal.checkpoint, { version: 1, files: { [name]: { bytes: valid.length, sha256: sha256(valid), records: 1 } } })
  assert.equal(journal.append(name, { text: 'first' }).text, 'first')
  assert.equal(journal.readCheckpoint().files[name].textChecked, true)
  const bytes = fs.readFileSync(file)
  bytes[bytes.indexOf('first')] = 0x46
  fs.writeFileSync(file, bytes)
  assert.throws(() => journal.append(name, { text: 'second' }), /checkpointed bytes changed/)
})

test('Codex 手动模式首条提示无需加载案例检索模块', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-first-prompt-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const guard = encodeURIComponent("import { registerHooks } from 'node:module'; registerHooks({resolve(id,ctx,next){if (id.includes('memory-case-')) throw Error('Unneeded case module'); return next(id,ctx)}})")
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + guard, path.join(here, 'hook.mjs')], {
    env: { ...process.env, CODEX_MEMORY_HOME: root, MEMORY_CASE_RECALL: 'manual' }, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: 't', prompt: '启动原话' }),
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {})
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'stream.jsonl'), 'utf8')).text, '启动原话')
})

test('重建 Codex 安装包移除已淘汰的模块，保留同级文件', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-upgrade-'))
  context.after(() => {
    closeCaseIndexCache()
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }) } catch {}
  })
  const market = buildMarketplace(root)
  const oldJournal = path.join(market, 'plugins', 'codex-memory', 'tools', 'mem-journal.mjs')
  const sibling = path.join(market, 'plugins', 'unrelated.mjs')
  fs.writeFileSync(oldJournal, 'old runtime')
  fs.writeFileSync(sibling, 'keep')
  buildMarketplace(root)
  assert.equal(fs.existsSync(oldJournal), false)
  assert.equal(fs.readFileSync(sibling, 'utf8'), 'keep')
})

test('Codex 钩子保留原文、会话和轮次，共享检索可回查，重试幂等', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-test-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, AGENT_MEMORY_HOME: root, CODEX_MEMORY_HOME: path.join(root, 'codex') }
  const market = buildMarketplace(path.join(root, 'marketplace'))
  const plugin = path.join(market, 'plugins', 'codex-memory')
  const run = (entry, args, payload) => {
    const result = spawnSync(process.execPath, [path.resolve(plugin, entry), ...args], {
      env, encoding: 'utf8', input: payload && JSON.stringify(payload),
    })
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    return result.stdout
  }
  const common = { session_id: 'synthetic-session', turn_id: 'synthetic-turn', cwd: root }
  const prompt = { ...common, hook_event_name: 'UserPromptSubmit', prompt: '  如何核对合成标定记录？\n' }
  const clue = '光谱暗电流基准已校准'
  const stop = {
    ...common, hook_event_name: 'Stop',
    last_assistant_message: `${'演练背景。'.repeat(3600)}\n    ${clue}。\n    保留原文。  `,
  }
  for (const event of [prompt, prompt, { ...stop, last_assistant_message: null }, stop, stop]) {
    assert.deepEqual(JSON.parse(run('codex-memory/hook.mjs', [], event)), {})
  }
  const stream = path.join(root, 'codex', 'stream.jsonl')
  const raw = fs.readFileSync(stream)
  const rows = raw.toString('utf8').trimEnd().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map((row) => [row.who, row.turnID, row.text]), [
    ['user', common.turn_id, prompt.prompt], ['assistant', common.turn_id, stop.last_assistant_message],
  ])
  assert.equal(JSON.parse(run('agent-memory/recall.mjs', ['show', 'codex:2', '--json'])).text, stop.last_assistant_message)
  const compact = run('agent-memory/recall.mjs', ['recall', clue, '--rank', 'passage', '--compact'])
  const [quote] = JSON.parse(compact)
  assert.equal(quote.ref, 'codex:2')
  assert.ok(quote.text.includes(clue))
  assert.ok(Buffer.byteLength(compact) <= 3072)
  assert.deepEqual(JSON.parse(run('agent-memory/recall.mjs', [
    'show', quote.ref, '--range', `${quote.start}:${quote.end}`, '--json',
  ])), quote)
  const coverage = JSON.parse(run(path.join(here, '../agent-memory/coverage.mjs'), ['--source', 'codex', '--json']))
  assert.equal(coverage[0].answered, 1)
  const checkpoint = JSON.parse(fs.readFileSync(path.join(root, 'codex', 'integrity.json'), 'utf8'))
  assert.equal(checkpoint.files['stream.jsonl'].bytes, raw.length)
  assert.equal(checkpoint.files['stream.jsonl'].sha256, createHash('sha256').update(raw).digest('hex'))
  fs.appendFileSync(stream, '{"text":"uncheckpointed"}\n')
  const pending = fs.readFileSync(stream)
  assert.ok(JSON.parse(run('codex-memory/hook.mjs', [], { ...prompt, turn_id: 'another-turn' })).systemMessage)
  assert.deepEqual(fs.readFileSync(stream), pending)
})

test('Codex 首查仅送达同项目唯一的已验证案例，重试保持安静', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-auto-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  const ledger = path.join(root, 'codex')
  const { file, name, evidence, source } = seedVerifiedCodexCase(ledger, project)
  const sync = () => assert.equal(runCaseSync(source).state, 'ready')
  const env = { ...process.env, AGENT_MEMORY_HOME: root, CODEX_MEMORY_HOME: ledger,
    MEMORY_CASE_RECALL: 'auto', MEMORY_DISABLE_MAINTENANCE: '1' }
  const market = buildMarketplace(path.join(root, 'marketplace'))
  const plugin = path.join(market, 'plugins', 'codex-memory')
  const run = (payload, mode = 'auto') => {
    const result = spawnSync(process.execPath, [path.join(plugin, 'codex-memory', 'hook.mjs')], {
      env: { ...env, MEMORY_CASE_RECALL: mode }, encoding: 'utf8', input: JSON.stringify(payload),
    })
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    return JSON.parse(result.stdout)
  }
  const common = { hook_event_name: 'UserPromptSubmit', session_id: 'new-session', turn_id: 'new-turn', cwd: project }
  const prompt = { ...common, prompt: `核对 \`${file}\` 的 \`${name}\`` }
  assert.deepEqual(run({ ...common, prompt: '继续检查会话验证' }), {})
  assert.deepEqual(run(prompt), {}, '索引落后时不得送达')
  sync()
  const output = run({ ...prompt, turn_id: 'eligible' })
  const hint = output.hookSpecificOutput?.additionalContext
  assert.equal(output.hookSpecificOutput?.hookEventName, 'UserPromptSubmit')
  assert.ok(hint.includes(name))
  assert.deepEqual(readCaseRef(source, hint.match(/case:\S+/)[0]), { state: 'exact', text: evidence })
  assert.ok(Buffer.byteLength(hint) <= 512)
  sync()
  assert.deepEqual(run({ ...prompt, turn_id: 'eligible' }), {})
  assert.deepEqual(run({ ...prompt, turn_id: 'eligible', prompt: prompt.prompt + '。' }), {}, '同轮重新提交也不应再提示')
  sync()
  assert.deepEqual(run({ ...prompt, turn_id: 'foreign', cwd: root }), {})
  sync()
  assert.deepEqual(run({ ...prompt, turn_id: 'manual' }, 'manual'), {})
  sync()
  fs.writeFileSync(path.join(project, file), 'different current regression\n')
  assert.deepEqual(run({ ...prompt, turn_id: 'changed-test' }), {})
})

test('Codex PostToolUse 记录调用与结果，重试幂等且不污染对话流', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-tool-'))
  context.after(() => {
    closeCaseIndexCache()
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }) } catch {}
  })
  const env = { ...process.env, AGENT_MEMORY_HOME: root, CODEX_MEMORY_HOME: path.join(root, 'codex'),
    MEMORY_CASE_RECALL: 'manual', MEMORY_DISABLE_MAINTENANCE: '1' }
  const market = buildMarketplace(path.join(root, 'marketplace'))
  const plugin = path.join(market, 'plugins', 'codex-memory')
  const event = {
    hook_event_name: 'PostToolUse', session_id: 'tool-session', turn_id: 'tool-turn', cwd: root,
    tool_name: 'Bash', tool_use_id: 'tool-17',
    tool_input: { command: 'node --test export.test.mjs', workdir: root },
    tool_response: { output: 'TAP version 13\n1..0\n', exitCode: 0 },
  }
  const run = payload => {
    const result = spawnSync(process.execPath, [path.join(plugin, 'codex-memory', 'hook.mjs')], {
      env, encoding: 'utf8', input: JSON.stringify(payload),
    })
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(run(event), {})
  assert.deepEqual(run(event), {})
  const tools = fs.readFileSync(path.join(root, 'codex', 'tools.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(tools.length, 1)
  assert.equal(tools[0].source.hook, 'PostToolUse')
  assert.equal(tools[0].callID, 'tool-17')
  assert.equal(tools[0].tool, 'Bash')
  assert.deepEqual(tools[0].input, event.tool_input)
  assert.deepEqual(JSON.parse(tools[0].text), event.tool_response)
  assert.equal(Object.hasOwn(tools[0], 'caseTest'), false)
  const stream = path.join(root, 'codex', 'stream.jsonl')
  assert.equal(fs.existsSync(stream) ? fs.readFileSync(stream, 'utf8') : '', '')
  const source = caseSource('codex', env.CODEX_MEMORY_HOME, root)
  assert.equal(runCaseSync(source).state, 'ready')
  const { cards } = searchCases(source, { cue: 'Bash' })
  assert.equal(cards.length, 1)
  assert.equal(cards[0].status, 'observed')
  assert.deepEqual(readEvidence(source, cards[0].evidence[0]), { state: 'exact', text: JSON.stringify(event.tool_response) })
  assert.deepEqual(run({ ...event, tool_use_id: 'tool-large', tool_response: 'x'.repeat(200_000) }), {})
  const large = fs.readFileSync(path.join(root, 'codex', 'tools.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).at(-1)
  assert.equal(large.coverage, 'sample')
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 1_024)
})
