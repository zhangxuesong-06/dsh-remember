import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { canBundle } from '../agent-memory/tools/build-package.mjs'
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

test('Codex 普通首条提示无需加载案例检索模块', (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-first-prompt-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const guard = encodeURIComponent("import { registerHooks } from 'node:module'; registerHooks({resolve(id,ctx,next){if (id.includes('memory-case-')) throw Error('Unneeded case module'); return next(id,ctx)}})")
  for (const mode of ['manual', 'auto']) {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + guard, path.join(here, 'hook.mjs')], {
      env: { ...process.env, CODEX_MEMORY_HOME: root, MEMORY_CASE_RECALL: mode }, encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's', turn_id: mode, prompt: '启动原话' }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /Unneeded case module/)
    assert.deepEqual(JSON.parse(result.stdout), {})
  }
  const rows = fs.readFileSync(path.join(root, 'stream.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(row => row.text), ['启动原话', '启动原话'])
})

test('Codex 独立包共享依赖，后台索引和回读均从安装目录执行', { skip: !canBundle }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-memory-shared-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const plugin = path.join(buildMarketplace(root), 'plugins/codex-memory')
  const ledger = path.join(root, 'ledger')
  fs.mkdirSync(ledger)
  const line = JSON.stringify({ kind: 'decision', text: 'frostwheel 原文\r\n  结论', workspace: root }) + '\n'
  fs.writeFileSync(path.join(ledger, 'stream.jsonl'), line)
  const index = await import(pathToFileURL(path.join(plugin, 'dsh-memory/lib/memory-case-index.mjs')))
  const previous = { ...process.env }
  try {
    process.env.MEMORY_CASE_RECALL = 'manual'
    process.env.MEMORY_DISABLE_MAINTENANCE = '0'
    process.env.OPENCODE_NODE = process.execPath
    const worker = index.startCaseSync('codex', ledger)
    worker.ref()
    assert.equal((await once(worker, 'close'))[0], 0)
    const call = (...args) => JSON.parse(spawnSync(process.execPath, [path.join(plugin, 'agent-memory/recall.mjs'), ...args],
      { cwd: root, env: { ...process.env, CODEX_MEMORY_HOME: ledger }, encoding: 'utf8' }).stdout)
    const [card] = call('recall', 'frostwheel', '--cases').cards
    assert.equal(call('show', card.evidence[0].ref).text, JSON.parse(line).text)
    assert.equal(fs.readFileSync(path.join(ledger, 'stream.jsonl'), 'utf8'), line)
    fs.appendFileSync(path.join(ledger, 'stream.jsonl'), line.replace('frostwheel', 'amberleaf'))
    const sync = spawnSync(process.execPath, [path.join(plugin, 'dsh-memory/lib/memory-case-index.mjs'), '--sync', 'codex', ledger])
    assert.equal(sync.status, 0, sync.stderr.toString())
    assert.equal(call('recall', 'amberleaf', '--cases').cards.length, 1)
  } finally {
    for (const name of ['MEMORY_CASE_RECALL', 'MEMORY_DISABLE_MAINTENANCE', 'OPENCODE_NODE']) {
      if (name in previous) process.env[name] = previous[name]
      else delete process.env[name]
    }
  }
  const files = fs.readdirSync(plugin, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  const total = files.reduce((sum, f) => sum + fs.statSync(path.join(f.parentPath, f.name)).size, 0)
  assert.ok(total < 60000, `Codex ordinary package: ${total} B`)
})

test('Codex Node stdio 从独立包和仓库入口直接处理同一会话的多个事件', t => {
  for (const fromRepo of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex node stdio-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
    const plugin = path.join(buildMarketplace(root, { fromRepo, nodeStdio: true }), 'plugins/codex-memory')
    const manifest = JSON.parse(fs.readFileSync(path.join(plugin, '.codex-plugin/plugin.json')))
    assert.equal(manifest.mcpServers, './.mcp.json')
    const { codex_memory_events: server } = JSON.parse(fs.readFileSync(path.join(plugin, manifest.mcpServers))).mcpServers
    assert.equal(server.command, process.execPath)
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'))).hooks
    assert.equal(hooks.UserPromptSubmit[0].hooks[0].type, 'mcp_tool')
    assert.equal(hooks.PreToolUse, undefined)
    const ledger = path.join(root, 'ledger')
    const common = { session_id: 'thread', turn_id: 'turn', cwd: root }
    const prompt = { ...common, hook_event_name: 'UserPromptSubmit', prompt: '  记忆 🚉\r\n  换行 ' }
    const call = (event, threadId = 'thread') => ({ method: 'tools/call',
      params: { name: 'capture', _meta: { threadId }, arguments: event } })
    const messages = [
      { method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { method: 'tools/list' },
      call({ ...prompt, prompt: '其他线程' }, 'other'), call({ ...prompt, hook_event_name: 'unknown' }),
      call(prompt), call(prompt), call({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Read',
        tool_use_id: 'call', tool_input: { file: 'synthetic' }, tool_response: '原始返回' }),
      call({ ...common, hook_event_name: 'Stop', last_assistant_message: '已完成' }),
    ]
    const input = messages.map((message, id) => JSON.stringify({ jsonrpc: '2.0', id, ...message })).join('\n')
    const grant = { adapter: 'codex', root: ledger, project: root, fromProject: root, methods: true }
    const child = spawnSync(server.command, server.args, {
      cwd: plugin, windowsHide: true, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, CODEX_MEMORY_HOME: ledger, MEMORY_DISABLE_MAINTENANCE: '0',
        MEMORY_CASE_RECALL: 'auto', MEMORY_CASE_SOURCES: JSON.stringify({ fixture: grant }) },
      input: 'invalid json\n{"method":"notifications/initialized"}\n' + input + '\n',
    })
    assert.equal(child.status, 0, child.stderr)
    const replies = child.stdout.trim().split('\n').map(JSON.parse)
    assert.deepEqual(replies.map(reply => reply.id), messages.map((message, index) => index))
    assert.equal(replies[0].result.protocolVersion, '2024-11-05')
    assert.deepEqual(replies[1].result.tools, [])
    assert.ok(replies[2].error && replies[3].error)
    const guide = JSON.parse(replies[4].result.content[0].text).hookSpecificOutput.additionalContext
    assert.match(guide, /node plugins\/codex-memory\/agent-memory\/recall\.mjs methods find /)
    for (const reply of replies.slice(5)) assert.deepEqual(JSON.parse(reply.result.content[0].text), {})
    const journal = openJournal(ledger)
    assert.deepEqual(journal.rows('stream.jsonl').map(row => row.text), [prompt.prompt, '已完成'])
    assert.deepEqual(journal.rows('tools.jsonl').map(row => row.text), ['原始返回'])
    try {
      assert.equal(searchCases(caseSource('codex', ledger, root), { cue: '记忆' }).state, 'ready')
    } finally { closeCaseIndexCache() }
    buildMarketplace(root)
    assert.ok(!fs.existsSync(path.join(plugin, '.mcp.json')))
  }
})

test('Codex 本地 stdio 只转交本会话钩子，默认重建不带转接进程', { skip: !process.env.CODEX_TEST_PYTHON }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex stdio-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const python = process.env.CODEX_TEST_PYTHON
  const plugin = path.join(buildMarketplace(root, { hookPython: python, testEvidence: true }), 'plugins/codex-memory')
  const read = file => JSON.parse(fs.readFileSync(path.join(plugin, file)))
  const hooks = read('hooks/hooks.json').hooks
  const handler = hooks.UserPromptSubmit[0].hooks[0]
  assert.equal(handler.type, 'mcp_tool')
  assert.equal(hooks.PreToolUse[0].matcher, '^Bash$')
  assert.equal(hooks.PostToolUse[0].hooks[0].input.tool_response, '${tool_response}')
  assert.equal(hooks.Stop[0].hooks[0].input.transcript_path, '${transcript_path}')
  const config = read(read('.codex-plugin/plugin.json').mcpServers).mcpServers[handler.server]
  assert.equal(config.command, python)
  assert.equal(config.cwd, '.')
  const common = { session_id: 'thread', turn_id: 'turn', cwd: root }
  const event = { ...common, hook_event_name: 'UserPromptSubmit', prompt: ' 记录 🚉\r\n 二行  ' }
  const request = (args, threadId = 'thread') => ({ method: 'tools/call',
    params: { name: handler.tool, _meta: { threadId }, arguments: args } })
  const inputs = [{ method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { method: 'tools/list' },
    request(event, 'other'), request({ ...event, hook_event_name: 'unexpected' }), request(event), request(event),
    request({ ...common, hook_event_name: 'Stop', last_assistant_message: '完成' })]
  const ledger = path.join(root, 'temporary')
  const child = spawnSync(config.command, config.args, {
    cwd: plugin, windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, CODEX_MEMORY_HOME: ledger, MEMORY_DISABLE_MAINTENANCE: '0', MEMORY_CASE_RECALL: 'manual' },
    input: inputs.map((msg, id) => JSON.stringify({ id, ...msg })).join('\n') + '\n',
  })
  assert.equal(child.status, 0, child.stderr)
  const replies = child.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(replies[1].result.tools, [])
  assert.ok(replies[2].error && replies[3].error)
  for (const item of replies.slice(4)) assert.deepEqual(JSON.parse(item.result.content[0].text), {})
  const rows = fs.readFileSync(path.join(ledger, 'stream.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(r => r.text), [event.prompt, '完成'])
  try {
    assert.equal(searchCases(caseSource('codex', ledger, root), { cue: '记录' }).state, 'ready')
  } finally { closeCaseIndexCache() }
  assert.throws(() => buildMarketplace(root, { hookPython: 'relative/python.exe' }), /absolute/i)
  assert.throws(() => buildMarketplace(root, { hookPython: process.execPath }), /Python 3/i)
  assert.deepEqual(read('.mcp.json').mcpServers[handler.server], config)
  assert.ok(fs.existsSync(path.join(plugin, '.mcp.json')))
  buildMarketplace(root)
  assert.ok(!fs.existsSync(path.join(plugin, '.mcp.json')))
  assert.ok(!fs.existsSync(path.join(plugin, 'codex-memory/stdio.py')))
  assert.equal(read('hooks/hooks.json').hooks.UserPromptSubmit[0].hooks[0].type, 'command')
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
  fs.mkdirSync(path.dirname(oldJournal), { recursive: true })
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

test('Codex 测试取证仅在同轮同目录的前后版本、原输出和宿主终态一致时成立', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-terminal-')))
  t.after(() => { closeCaseIndexCache(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }) })
  const market = buildMarketplace(path.join(root, 'marketplace'), { testEvidence: true })
  const plugin = path.join(market, 'plugins/codex-memory')
  const manifest = () => JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'))).hooks
  assert.equal(manifest().PreToolUse[0].matcher, '^Bash$')
  const ledger = path.join(root, 'ledger')
  const env = { ...process.env, CODEX_HOME: root, CODEX_MEMORY_HOME: ledger, MEMORY_CASE_RECALL: 'auto', MEMORY_DISABLE_MAINTENANCE: '1' }
  const sid = '01a2735f-88ce-7d81-ae2d-d1491a26ecc1'
  const transcript = path.join(root, 'sessions/2026/12/14', 'rollout-2026-12-14T13-00-00-' + sid + '.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  const common = { session_id: sid, turn_id: 'turn', cwd: root, transcript_path: transcript }
  const run = (hook_event_name, more) => {
    const args = [path.join(plugin, 'codex-memory/hook.mjs')]
    if (manifest()[hook_event_name][0].hooks[0].command.includes('--test-evidence')) args.push('--test-evidence')
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', input: JSON.stringify({ ...common, hook_event_name, ...more }) })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    return JSON.parse(result.stdout)
  }
  const file = path.join(root, 'test.mjs')
  const command = 'node --test --test-isolation=none --test-reporter=tap test.mjs'
  const code = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from './impl.mjs'\ntest('matches result', () => assert.equal(value, 1))\n"
  fs.writeFileSync(file, code)
  const prompt = '核对 `test.mjs` 的 `matches result`'
  run('UserPromptSubmit', { prompt })
  const trace = []
  const proof = [prompt]
  for (const id of ['before', 'after', 'wrong-dir', 'wrong-turn', 'changed', 'truncated', 'wrong-exit', 'ambiguous']) {
    const tool = { tool_name: 'Bash', tool_input: { command }, tool_use_id: id }
    fs.writeFileSync(path.join(root, 'impl.mjs'), 'export const value = ' + (id === 'before' ? 0 : 1))
    run('PreToolUse', tool)
    const result = spawnSync(process.execPath, command.split(' ').slice(1), { cwd: root, encoding: 'utf8', env: { ...env, NODE_TEST_CONTEXT: '' } })
    assert.equal(result.status, id === 'before' ? 1 : 0, result.stderr)
    if (proof.length < 3) proof.push(result.stdout)
    if (id === 'changed') fs.appendFileSync(file, '// edited')
    run('PostToolUse', { ...tool, tool_response: result.stdout })
    fs.writeFileSync(file, code)
    const meta = { call_id: id, internal_chat_message_metadata_passthrough: { turn_id: id === 'wrong-turn' ? 'other' : 'turn' } }
    const workdir = path.toNamespacedPath(id === 'wrong-dir' ? ledger : root)
    trace.push({ ...meta, type: 'function_call', name: 'exec_command', status: 'completed', arguments: JSON.stringify({ cmd: command, workdir }) })
    const output = 'Chunk ID: abc123\nWall time: 0.12 seconds\nProcess exited with code ' + (id === 'wrong-exit' ? 1 : result.status)
      + '\nOriginal token count: 23\nOutput:\n' + (id === 'truncated' ? result.stdout.trimEnd() : result.stdout)
    trace.push({ ...meta, type: 'function_call_output', output })
    if (id === 'ambiguous') trace.push(trace.at(-1))
  }
  fs.writeFileSync(transcript, trace.map(payload => JSON.stringify({ type: 'response_item', payload })).join('\n') + '\n')
  run('PostToolUse', { tool_name: 'Bash', tool_use_id: 'oversize',
    tool_input: { command, extra: 'x'.repeat(128 * 1024) }, tool_response: proof[1] })
  assert.equal(openJournal(ledger).rows('tools.jsonl').at(-1).coverage, 'sample')
  const stop = more => run('Stop', { last_assistant_message: 'done', ...more })
  const observations = () => openJournal(ledger).rows('tools.jsonl').filter(row => row.type === 'test/observation')
  const elsewhere = path.join(root, path.basename(transcript))
  fs.copyFileSync(transcript, elsewhere)
  stop({ transcript_path: elsewhere })
  assert.equal(observations().length, 0)
  stop()
  stop()
  assert.deepEqual(observations().map(row => row.callID), ['before', 'after'])
  const source = caseSource('codex', ledger, root)
  assert.equal(runCaseSync(source).state, 'ready')
  const verified = searchCases(source, { cue: 'matches' }).cards.filter(card => card.status === 'verified')
  assert.equal(verified.length, 1)
  assert.deepEqual(verified[0].evidence.map(ref => readEvidence(source, ref).text), proof)
  assert.match(JSON.stringify(run('UserPromptSubmit', { session_id: 'next', turn_id: 'next', prompt })), /<memory-case>/)
  buildMarketplace(market)
  assert.equal(manifest().PreToolUse, undefined)
  assert.ok(!fs.existsSync(path.join(plugin, 'codex-memory/regression.mjs')))
})
