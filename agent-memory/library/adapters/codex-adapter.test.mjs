import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { archiveCard, createMcpHandler, getCard, openLibraryDb, resolvePaths } from '../index.mjs'
import { createAdapter, pendingFilePath, popPendingSlip, writePendingSlip } from './sdk.mjs'
import { classifyCodexTool, codexAdapter, createCodexStdioServer } from './codex.mjs'
import { buildCodexLibraryPlugin, mergeCodexConfig } from './codex-plugin.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const CODEX_ENTRY = path.join(import.meta.dirname, 'codex.mjs')

function sandbox() {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'library-codex-'))
  const opts = { repoRoot: temp.path, home: temp.path, env: {}, includeLegacy: false }
  return {
    root: temp.path,
    ...resolvePaths(opts),
    opts,
    [Symbol.dispose]: () => temp.remove(),
  }
}

function autoOpts(box) {
  return { ...box.opts, env: { AGENT_MEMORY_INJECT_MODE: 'auto' } }
}

function isolatedEnv(box, extra = {}) {
  return {
    ...process.env,
    HOME: box.root,
    USERPROFILE: box.root,
    AGENT_MEMORY_HOME: box.repoRoot,
    CODEX_HOME: path.join(box.root, 'codex-home'),
    CODEX_MEMORY_HOME: path.join(box.root, 'codex-memory'),
    ...extra,
  }
}

function rpc(method, params = {}, id = 1) {
  return { jsonrpc: '2.0', id, method, params }
}

// ---------------------------------------------------------------------------
// 1. sdk.mjs unit tests
// ---------------------------------------------------------------------------

test('sdk: createAdapter validates arguments, maps payloads, and fails open on errors', async () => {
  assert.throws(() => createAdapter({ name: '', toStandardEvent: () => null, fromCoreResult: () => ({}) }), TypeError)
  assert.throws(() => createAdapter({ name: 'x', toStandardEvent: null, fromCoreResult: () => ({}) }), TypeError)
  assert.throws(() => createAdapter({ name: 'x', toStandardEvent: () => null, fromCoreResult: null }), TypeError)

  const seen = []
  const adapter = createAdapter({
    name: 'demo',
    toStandardEvent: raw => (raw?.ok ? { eventType: 'prompt', sid: 's1', cwd: '/repo', text: raw.text } : null),
    fromCoreResult: (res, raw, std) => (res?.injectText ? { ctx: res.injectText, from: std.adapter, orig: raw.text } : null),
    emptyOutput: () => ({ empty: true }),
    handler: async (event, opts) => {
      seen.push({ event, opts })
      return { syncedRows: 0, mode: 'auto', injectText: 'SLIP:' + event.text, matchedCards: ['C-1'] }
    },
  })

  assert.equal(adapter.name, 'demo')
  assert.deepEqual(await adapter.runPayload({ ok: true, text: 'hello' }), { ctx: 'SLIP:hello', from: 'demo', orig: 'hello' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].event.adapter, 'demo')

  // Null/invalid toStandardEvent returns emptyOutput without calling handler
  assert.deepEqual(await adapter.runPayload({ ok: false }), { empty: true })
  assert.equal(seen.length, 1)

  // opts.handleHookEvent overrides default handler and null fromCoreResult falls back to emptyOutput
  const overrideOut = await adapter.runPayload({ ok: true, text: 'x' }, {
    handleHookEvent: async () => ({ syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [] }),
  })
  assert.deepEqual(overrideOut, { empty: true })

  // Fail-open when toStandardEvent throws
  const errors = []
  const throwingMap = createAdapter({
    name: 'boom-map',
    toStandardEvent: () => { throw new Error('bad mapping') },
    fromCoreResult: () => ({ ok: true }),
    emptyOutput: () => ({ safe: true }),
  })
  assert.deepEqual(await throwingMap.runPayload({}, { onError: e => errors.push(e.message) }), { safe: true })

  // Fail-open when handler rejects
  const rejectingHandler = createAdapter({
    name: 'boom-handler',
    toStandardEvent: () => ({ eventType: 'prompt', sid: 's1', cwd: '/repo', text: 'hi' }),
    fromCoreResult: () => ({ ok: true }),
    handler: async () => { throw new Error('db crashed') },
  })
  assert.deepEqual(await rejectingHandler.runPayload({}, { onError: e => errors.push(e.message) }), {})

  // Fail-open when fromCoreResult throws
  const throwingOut = createAdapter({
    name: 'boom-out',
    toStandardEvent: () => ({ eventType: 'prompt', sid: 's1', cwd: '/repo', text: 'hi' }),
    fromCoreResult: () => { throw new Error('render crashed') },
    handler: async () => ({ injectText: 'ok' }),
  })
  assert.deepEqual(await throwingOut.runPayload({}, { onError: e => errors.push(e.message) }), {})
  assert.deepEqual(errors, ['bad mapping', 'db crashed', 'render crashed'])
})

test('sdk: atomic pending slip write/pop handles normal, expired, corrupt, missing injectText, and mismatched sid', () => {
  using box = sandbox()
  const scratchDir = path.join(box.root, 'scratch', 'nested')
  const sid = 'session-alpha-42'
  const expectedHash = crypto.createHash('sha256').update(sid).digest('hex').slice(0, 12)
  const expectedPath = path.join(scratchDir, `.mem-lib-pending-${expectedHash}.json`)
  assert.equal(pendingFilePath(scratchDir, sid), expectedPath)

  // Fast path when missing
  assert.equal(popPendingSlip(scratchDir, sid), null)

  // Normal write + one-shot pop (and no leftover tmp files)
  writePendingSlip(scratchDir, { sid, injectText: '[记忆索书单 #C-12345678]', cards: ['C-12345678'], ttlMs: 30000, ts: 1000 })
  assert.deepEqual(fs.readdirSync(scratchDir), [path.basename(expectedPath)])
  const popped = popPendingSlip(scratchDir, sid, { now: 5000 })
  assert.deepEqual(popped, {
    sid,
    injectText: '[记忆索书单 #C-12345678]',
    cards: ['C-12345678'],
    ts: 1000,
    ttlMs: 30000,
  })
  assert.equal(fs.existsSync(expectedPath), false)
  assert.equal(popPendingSlip(scratchDir, sid, { now: 5001 }), null)

  // Expired ttlMs returns null and unlinks file
  writePendingSlip(scratchDir, { sid, injectText: 'expired', ttlMs: 1000, ts: 1000 })
  assert.equal(fs.existsSync(expectedPath), true)
  assert.equal(popPendingSlip(scratchDir, sid, { now: 2001 }), null)
  assert.equal(fs.existsSync(expectedPath), false)

  // Corrupt JSON returns null and unlinks file
  fs.writeFileSync(expectedPath, '{corrupt json', 'utf8')
  assert.equal(popPendingSlip(scratchDir, sid), null)
  assert.equal(fs.existsSync(expectedPath), false)

  // Missing injectText returns null and unlinks file
  fs.writeFileSync(expectedPath, JSON.stringify({ sid, cards: [], ts: 1000, ttlMs: 30000 }), 'utf8')
  assert.equal(popPendingSlip(scratchDir, sid, { now: 1500 }), null)
  assert.equal(fs.existsSync(expectedPath), false)

  // Mismatched sid returns null and unlinks file
  fs.writeFileSync(expectedPath, JSON.stringify({ sid: 'other-sid', injectText: 'hi', ts: 1000, ttlMs: 30000 }), 'utf8')
  assert.equal(popPendingSlip(scratchDir, sid, { now: 1500 }), null)
  assert.equal(fs.existsSync(expectedPath), false)
})

// ---------------------------------------------------------------------------
// 2. codex.mjs tool classification & zero-error T2 end-to-end tests
// ---------------------------------------------------------------------------

test('codex: classifyCodexTool classifies dedicated readers, read-only shell commands, mutations, and failures', () => {
  const cwd = 'E:/repo'

  // Dedicated read/search tools (case-insensitive)
  const readRes = classifyCodexTool('read_file', { file_path: 'src/a.mjs' }, 'const x = 1', cwd)
  assert.equal(readRes.eventType, 'tool_read')
  assert.deepEqual(readRes.tool.paths, ['src/a.mjs'])

  const grepRes = classifyCodexTool('Grep', { SearchPath: 'agent-memory/dashboard', pattern: 'backdrop-filter' }, 'match', cwd)
  assert.equal(grepRes.eventType, 'tool_read')
  assert.deepEqual(grepRes.tool.paths, ['agent-memory/dashboard'])
  assert.equal(grepRes.tool.query, 'backdrop-filter')

  // Read-only shell commands
  const gc = classifyCodexTool('Bash', { command: 'Get-Content agent-memory/dashboard/styles.css' }, '.card {}', cwd)
  assert.equal(gc.eventType, 'tool_read')
  assert.deepEqual(gc.tool.paths, ['agent-memory/dashboard/styles.css'])

  const gcPipe = classifyCodexTool('exec_command', { cmd: 'Get-Content src/a.mjs | Select-Object -First 50' }, 'line1', cwd)
  assert.equal(gcPipe.eventType, 'tool_read')
  assert.deepEqual(gcPipe.tool.paths, ['src/a.mjs'])

  const catCmd = classifyCodexTool('Bash', { command: 'cat -n src/app.mjs' }, 'export {}', cwd)
  assert.equal(catCmd.eventType, 'tool_read')
  assert.deepEqual(catCmd.tool.paths, ['src/app.mjs'])

  const rgCmd = classifyCodexTool('Bash', { command: 'rg -n -F "backdrop-filter" agent-memory/dashboard/styles.css' }, '10:backdrop-filter', cwd)
  assert.equal(rgCmd.eventType, 'tool_read')
  assert.deepEqual(rgCmd.tool.paths, ['agent-memory/dashboard/styles.css'])
  assert.equal(rgCmd.tool.query, 'backdrop-filter')

  const rgCount = classifyCodexTool('Bash', { command: 'rg -c "backdrop-filter" agent-memory/dashboard/styles.css' }, '2', cwd)
  assert.equal(rgCount.eventType, 'tool_read')
  assert.deepEqual(rgCount.tool.paths, ['agent-memory/dashboard/styles.css'])
  assert.equal(rgCount.tool.query, 'backdrop-filter')

  const sedRead = classifyCodexTool('Bash', { command: "sed -n '1,40p' src/worker.mjs" }, 'worker', cwd)
  assert.equal(sedRead.eventType, 'tool_read')
  assert.deepEqual(sedRead.tool.paths, ['src/worker.mjs'])

  const slsCmd = classifyCodexTool('powershell', { command: 'Select-String -Path src/a.mjs -Pattern "retryLimit"' }, 'src/a.mjs:5', cwd)
  assert.equal(slsCmd.eventType, 'tool_read')
  assert.deepEqual(slsCmd.tool.paths, ['src/a.mjs'])
  assert.equal(slsCmd.tool.query, 'retryLimit')

  const gitShow = classifyCodexTool('Bash', { command: 'git show -s HEAD:src/app.mjs' }, 'code', cwd)
  assert.equal(gitShow.eventType, 'tool_read')
  assert.deepEqual(gitShow.tool.paths, ['src/app.mjs'])

  const gitDiff = classifyCodexTool('Bash', { command: 'git diff HEAD -- src/app.mjs' }, 'diff', cwd)
  assert.equal(gitDiff.eventType, 'tool_read')
  assert.deepEqual(gitDiff.tool.paths, ['src/app.mjs'])

  // Mutating / non-read shell commands must NOT classify as tool_read
  for (const command of [
    'echo hi > src/a.mjs',
    'cat src/a.mjs >> src/b.mjs',
    "sed -i 's/a/b/' src/a.mjs",
    'Get-Content src/a.mjs | Set-Content src/b.mjs',
    'Get-Content src/a.mjs | Out-File src/b.mjs',
    'node --test a.test.mjs',
    'rm src/a.mjs',
    'git commit -m "test"',
    'npm install lodash',
  ]) {
    const res = classifyCodexTool('Bash', { command }, 'ok', cwd)
    assert.equal(res.eventType, 'tool_write', `Expected tool_write for: ${command}`)
    assert.equal(res.tool.command, command)
  }

  // Failed shell commands -> tool_fail with exitCode, errorText, command, paths
  const fail1 = classifyCodexTool(
    'Bash',
    { command: 'node src/inflate.mjs' },
    'Process exited with code 1\nError: Z_DATA_ERROR: incorrect header check',
    cwd,
  )
  assert.equal(fail1.eventType, 'tool_fail')
  assert.equal(fail1.tool.exitCode, 1)
  assert.ok(fail1.tool.errorText.includes('Z_DATA_ERROR'))
  assert.deepEqual(fail1.tool.paths, ['src/inflate.mjs'])

  const fail2 = classifyCodexTool('exec_command', { command: 'node --test a.test.mjs' }, 'Exit code 1\nnot ok 1 - fail', cwd)
  assert.equal(fail2.eventType, 'tool_fail')
  assert.equal(fail2.tool.exitCode, 1)
  assert.ok(fail2.tool.errorText.includes('not ok 1 - fail'))

  const fail3 = classifyCodexTool('Bash', { command: 'node run.mjs' }, { exitCode: 1, stderr: 'ERR_ASSERTION: expected 1' }, cwd)
  assert.equal(fail3.eventType, 'tool_fail')
  assert.equal(fail3.tool.exitCode, 1)
  assert.ok(fail3.tool.errorText.includes('ERR_ASSERTION'))

  const fail4 = classifyCodexTool('Bash', { command: 'node run.mjs' }, 'Error: ' + 'x'.repeat(600), cwd)
  assert.equal(fail4.eventType, 'tool_fail')
  assert.ok(fail4.tool.errorText.length <= 400)

  // Write/Edit tools
  const editOk = classifyCodexTool('Edit', { file_path: 'src/app.mjs' }, 'updated', cwd)
  assert.equal(editOk.eventType, 'tool_write')
  assert.deepEqual(editOk.tool.paths, ['src/app.mjs'])

  const editFail = classifyCodexTool('apply_patch', { patch: '*** Update File: src/app.mjs\n@@' }, { isError: true, error: 'patch failed' }, cwd)
  assert.equal(editFail.eventType, 'tool_fail')
  assert.deepEqual(editFail.tool.paths, ['src/app.mjs'])
  assert.ok(editFail.tool.errorText.includes('patch failed'))
})

test('codex: end-to-end zero-error T2 recall, shadow audit, library_read feedback, and lock fail-open', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/codex-pilot'
  let card
  {
    using db = openLibraryDb(box.dbPath)
    card = archiveCard(db, box.cardsLogPath, {
      kind: 'playbook',
      title: '毛玻璃背景降级规则',
      summary: '修改 styles.css 的 backdrop-filter 时必须保留高对比度背景降级色。',
      action_hint: '核对不透明背景回退值',
      conditions: ['修改仪表盘样式'],
      exclusions: ['纯打印样式'],
      confidence: 0.85,
      cwd,
      anchors: { file: ['agent-memory/dashboard/styles.css'] },
    }, box.opts).card
  }

  // Unsupported event / missing session_id fails open to {}
  assert.deepEqual(await codexAdapter.runPayload({ hook_event_name: 'PostToolUse' }, autoOpts(box)), {})
  assert.deepEqual(await codexAdapter.runPayload({ hook_event_name: 'UnknownEvent', session_id: 's0', cwd }, autoOpts(box)), {})

  // Zero-error T2 via Bash Get-Content in auto mode
  const readEvent = {
    hook_event_name: 'PostToolUse',
    session_id: 'codex-auto-1',
    turn_id: 'turn-1',
    cwd,
    tool_use_id: 'call-1',
    tool_name: 'Bash',
    tool_input: { command: 'Get-Content agent-memory/dashboard/styles.css' },
    tool_response: '.panel { backdrop-filter: blur(8px); }',
  }
  const autoOut = await codexAdapter.runPayload(readEvent, autoOpts(box))
  assert.equal(autoOut.hookSpecificOutput?.hookEventName, 'PostToolUse')
  const slip = autoOut.hookSpecificOutput?.additionalContext ?? ''
  assert.ok(slip.includes(`[记忆索书单 #${card.id}`), slip)
  assert.ok(slip.includes(`library_read("${card.id}")`), slip)
  assert.ok(Buffer.byteLength(slip, 'utf8') <= 320)

  // Must NOT create or append any L0 stream.jsonl file
  assert.equal(fs.existsSync(path.join(box.repoRoot, 'codex', 'stream.jsonl')), false)
  assert.equal(fs.existsSync(path.join(box.repoRoot, 'stream.jsonl')), false)

  // Shadow mode returns {} while auditing injection_log(mode='shadow')
  const shadowOut = await codexAdapter.runPayload({ ...readEvent, session_id: 'codex-shadow-1' }, box.opts)
  assert.deepEqual(shadowOut, {})
  {
    using db = openLibraryDb(box.dbPath)
    const rows = db.prepare('SELECT mode, trigger, card_id, opened FROM injection_log ORDER BY id').all().map(r => ({ ...r }))
    assert.deepEqual(rows, [
      { mode: 'auto', trigger: 'T2_read', card_id: card.id, opened: 0 },
      { mode: 'shadow', trigger: 'T2_read', card_id: card.id, opened: 0 },
    ])
  }

  // Real library_read(cardId) via createMcpHandler increments opened_count and marks the T2 auto injection_log.opened = 1
  const mcp = createMcpHandler({ ...autoOpts(box), agent: 'codex' })
  try {
    const reply = await mcp.handleMessage(rpc('tools/call', { name: 'library_read', arguments: { id: card.id } }))
    assert.equal(reply.result.isError, undefined, reply.result.content[0].text)
    const payload = JSON.parse(reply.result.content[0].text)
    assert.equal(payload.card.opened_count, 1)
  } finally {
    mcp.close()
  }
  {
    using db = openLibraryDb(box.dbPath)
    assert.equal(getCard(db, card.id).opened_count, 1)
    const openedFlags = db.prepare('SELECT mode, trigger, opened FROM injection_log ORDER BY id').all().map(r => ({ ...r }))
    assert.deepEqual(openedFlags, [
      { mode: 'auto', trigger: 'T2_read', opened: 1 },
      { mode: 'shadow', trigger: 'T2_read', opened: 0 },
    ])
  }

  // UserPromptSubmit injects in auto mode; Stop never returns hookSpecificOutput
  const promptOut = await codexAdapter.runPayload({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-prompt-1',
    turn_id: 't1',
    cwd,
    prompt: '请检查 agent-memory/dashboard/styles.css 的背景降级规则',
  }, autoOpts(box))
  assert.equal(promptOut.hookSpecificOutput?.hookEventName, 'UserPromptSubmit')
  assert.ok(promptOut.hookSpecificOutput?.additionalContext.includes(`library_read("${card.id}")`))

  const stopOut = await codexAdapter.runPayload({
    hook_event_name: 'Stop',
    session_id: 'codex-prompt-1',
    turn_id: 't1',
    cwd,
    last_assistant_message: 'done',
  }, autoOpts(box))
  assert.deepEqual(stopOut, {})

  // Contended SQLite write lock fails open to {} in < 20 ms
  {
    using writer = openLibraryDb(box.dbPath)
    writer.exec('BEGIN IMMEDIATE')
    try {
      const start = performance.now()
      const lockedOut = await codexAdapter.runPayload({ ...readEvent, session_id: 'codex-locked-1' }, autoOpts(box))
      const elapsed = performance.now() - start
      assert.deepEqual(lockedOut, {})
      assert.ok(elapsed < 20, `Expected fail-open < 20 ms, got ${elapsed.toFixed(2)} ms`)
    } finally {
      writer.exec('COMMIT')
    }
  }
})

// ---------------------------------------------------------------------------
// 3. codex.mjs stdio mcp_tool server & real CLI process tests
// ---------------------------------------------------------------------------

test('codex: createCodexStdioServer enforces Codex mcp_tool protocol and zero-token tools/list', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/stdio-unit'
  let card
  {
    using db = openLibraryDb(box.dbPath)
    card = archiveCard(db, box.cardsLogPath, {
      kind: 'playbook',
      title: '读取 styles.css 核查提示',
      summary: '样式修改必须同步核对深色主题变量。',
      confidence: 0.9,
      cwd,
      anchors: { file: ['agent-memory/dashboard/styles.css'] },
    }, box.opts).card
  }

  const server = createCodexStdioServer(autoOpts(box))

  const init = await server.handleMessage(rpc('initialize', { protocolVersion: '2025-11-25' }, 1))
  assert.deepEqual(init, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'codex_library_events', version: '0.1.0' },
    },
  })

  // Notification produces no reply
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)

  // Zero schema tokens exposed to LLM
  const list = await server.handleMessage(rpc('tools/list', {}, 2))
  assert.deepEqual(list, { jsonrpc: '2.0', id: 2, result: { tools: [] } })

  // Ping
  assert.deepEqual(await server.handleMessage(rpc('ping', {}, 3)), { jsonrpc: '2.0', id: 3, result: {} })

  // Invalid dispatch calls -> -32602
  for (const params of [
    { name: 'capture', _meta: { threadId: 's1' }, arguments: { session_id: 's1', hook_event_name: 'Stop' } },
    { name: 'dispatch', _meta: {}, arguments: { session_id: 's1', hook_event_name: 'Stop' } },
    { name: 'dispatch', _meta: { threadId: 'thread-A' }, arguments: { session_id: 'thread-B', hook_event_name: 'Stop' } },
  ]) {
    const bad = await server.handleMessage(rpc('tools/call', params, 4))
    assert.equal(bad.error?.code, -32602)
    assert.equal(bad.error?.message, 'Invalid Codex library hook event')
  }

  // Valid PostToolUse dispatch returns hookSpecificOutput JSON wrapped in MCP text content
  const callRes = await server.handleMessage(rpc('tools/call', {
    name: 'dispatch',
    _meta: { threadId: 'stdio-s1' },
    arguments: {
      hook_event_name: 'PostToolUse',
      session_id: 'stdio-s1',
      turn_id: 't1',
      cwd,
      tool_use_id: 'call-stdio-1',
      tool_name: 'Bash',
      tool_input: { command: 'Get-Content agent-memory/dashboard/styles.css' },
      tool_response: 'body {}',
    },
  }, 5))
  assert.equal(callRes.error, undefined)
  assert.equal(callRes.result.content[0].type, 'text')
  const parsed = JSON.parse(callRes.result.content[0].text)
  assert.equal(parsed.hookSpecificOutput?.hookEventName, 'PostToolUse')
  assert.ok(parsed.hookSpecificOutput?.additionalContext.includes(`library_read("${card.id}")`))
})

test('codex: CLI child process works in both command mode and --stdio mode and fails open on malformed stdin', () => {
  using box = sandbox()
  const cwd = 'E:/sample/codex-cli'
  let card
  {
    using db = openLibraryDb(box.dbPath)
    card = archiveCard(db, box.cardsLogPath, {
      kind: 'playbook',
      title: 'CLI 模式验证卡片',
      summary: '修改 styles.css 前先确认变量定义。',
      confidence: 0.9,
      cwd,
      anchors: { file: ['agent-memory/dashboard/styles.css'] },
    }, box.opts).card
  }

  const env = isolatedEnv(box, { AGENT_MEMORY_INJECT_MODE: 'auto' })

  // Command mode: valid PostToolUse
  const cmdOk = spawnSync(process.execPath, [CODEX_ENTRY], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'cli-cmd-1',
      turn_id: 't1',
      cwd,
      tool_use_id: 'c1',
      tool_name: 'Bash',
      tool_input: { command: 'cat agent-memory/dashboard/styles.css' },
      tool_response: 'body {}',
    }),
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(cmdOk.status, 0, cmdOk.stderr)
  assert.equal(cmdOk.stderr, '')
  const cmdParsed = JSON.parse(cmdOk.stdout)
  assert.equal(cmdParsed.hookSpecificOutput?.hookEventName, 'PostToolUse')
  assert.ok(cmdParsed.hookSpecificOutput?.additionalContext.includes(card.id))

  // Command mode: malformed stdin fails open to {} + exit 0
  const cmdBad = spawnSync(process.execPath, [CODEX_ENTRY], {
    input: '{not valid json',
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(cmdBad.status, 0, cmdBad.stderr)
  assert.equal(cmdBad.stderr, '')
  assert.deepEqual(JSON.parse(cmdBad.stdout), {})

  // Stdio mode: initialize + tools/list + ping + valid dispatch + malformed line
  const stdioInput = [
    JSON.stringify(rpc('initialize', { protocolVersion: '2025-11-25' }, 1)),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify(rpc('tools/list', {}, 2)),
    JSON.stringify(rpc('ping', {}, 3)),
    JSON.stringify(rpc('tools/call', {
      name: 'dispatch',
      _meta: { threadId: 'cli-stdio-1' },
      arguments: {
        hook_event_name: 'PostToolUse',
        session_id: 'cli-stdio-1',
        turn_id: 't1',
        cwd,
        tool_use_id: 'c2',
        tool_name: 'Bash',
        tool_input: { command: 'Get-Content agent-memory/dashboard/styles.css' },
        tool_response: 'body {}',
      },
    }, 4)),
    '{malformed-line',
  ].join('\n') + '\n'

  const stdioChild = spawnSync(process.execPath, [CODEX_ENTRY, '--stdio'], {
    input: stdioInput,
    encoding: 'utf8',
    env,
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(stdioChild.status, 0, stdioChild.stderr)
  assert.equal(stdioChild.stderr, '')
  const replies = stdioChild.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(replies.length, 5)
  assert.equal(replies[0].result.serverInfo.name, 'codex_library_events')
  assert.deepEqual(replies[1].result, { tools: [] })
  assert.deepEqual(replies[2].result, {})
  const hookOut = JSON.parse(replies[3].result.content[0].text)
  assert.ok(hookOut.hookSpecificOutput?.additionalContext.includes(card.id))
  assert.equal(replies[4].error?.code, -32700)
})

// ---------------------------------------------------------------------------
// 4. codex-plugin.mjs packaging, sidecar coexistence & live spawn tests
// ---------------------------------------------------------------------------

test('codex-plugin: builds < 4 KiB stdio companion plugin and live MCP + stdio servers spawn cleanly', () => {
  using box = sandbox()
  const marketplaceRoot = path.join(box.root, 'marketplace')
  const built = buildCodexLibraryPlugin(marketplaceRoot, {
    repoRoot: REPO_ROOT,
    transport: 'stdio',
    libraryHome: box.repoRoot,
    mode: 'shadow',
  })

  assert.equal(built.marketplaceRoot, path.resolve(marketplaceRoot))
  assert.equal(built.pluginDir, path.join(path.resolve(marketplaceRoot), 'plugins', 'codex-memory-library'))
  assert.ok(built.totalBytes > 0 && built.totalBytes < 4096, `Plugin size ${built.totalBytes} bytes must be < 4096`)
  assert.ok(Array.isArray(built.files) && built.files.length >= 4)

  const pluginJson = JSON.parse(fs.readFileSync(path.join(built.pluginDir, '.codex-plugin', 'plugin.json'), 'utf8'))
  assert.equal(pluginJson.name, 'codex-memory-library')
  assert.equal(pluginJson.hooks, './hooks/hooks.json')
  assert.equal(pluginJson.mcpServers, './.mcp.json')
  assert.equal(pluginJson.skills, './skills/')

  const mcpJson = JSON.parse(fs.readFileSync(path.join(built.pluginDir, '.mcp.json'), 'utf8'))
  const libServer = mcpJson.mcpServers['agent-memory-library']
  const evtServer = mcpJson.mcpServers['codex_library_events']
  assert.ok(libServer && evtServer)
  assert.ok(libServer.args.includes('--agent') && libServer.args.includes('codex'))
  assert.ok(evtServer.args.includes('--stdio'))
  assert.ok(libServer.env_vars.includes('AGENT_MEMORY_HOME'))
  assert.ok(evtServer.env_vars.includes('AGENT_MEMORY_INJECT_MODE'))

  const hooksJson = JSON.parse(fs.readFileSync(path.join(built.pluginDir, 'hooks', 'hooks.json'), 'utf8'))
  for (const eventName of ['UserPromptSubmit', 'PostToolUse', 'Stop']) {
    const hook = hooksJson.hooks[eventName]?.[0]?.hooks?.[0]
    assert.equal(hook?.type, 'mcp_tool')
    assert.equal(hook?.server, 'codex_library_events')
    assert.equal(hook?.tool, 'dispatch')
    assert.equal(hook?.input?.hook_event_name, '${hook_event_name}')
    assert.equal(hook?.input?.session_id, '${session_id}')
  }
  assert.equal(hooksJson.hooks.UserPromptSubmit[0].hooks[0].input.prompt, '${prompt}')
  assert.equal(hooksJson.hooks.PostToolUse[0].hooks[0].input.tool_name, '${tool_name}')
  assert.equal(hooksJson.hooks.PostToolUse[0].hooks[0].input.tool_response, '${tool_response}')
  assert.equal(hooksJson.hooks.Stop[0].hooks[0].input.last_assistant_message, '${last_assistant_message}')

  const skillText = fs.readFileSync(path.join(built.pluginDir, 'skills', 'memory-library', 'SKILL.md'), 'utf8')
  assert.ok(skillText.includes('[记忆索书单 #C-'))
  assert.ok(skillText.includes('library_read'))
  assert.ok(skillText.includes('library_recall'))
  assert.ok(skillText.includes('library_trace'))
  assert.ok(skillText.includes('library_archive'))

  const marketplace = JSON.parse(fs.readFileSync(path.join(built.marketplaceRoot, '.agents', 'plugins', 'marketplace.json'), 'utf8'))
  assert.equal(marketplace.name, 'local-agent-memory-library')
  assert.equal(marketplace.plugins[0].name, 'codex-memory-library')

  // Live spawn: agent-memory-library lists ONLY the 7 clean library_* tools
  const libProc = spawnSync(libServer.command, libServer.args, {
    input: [rpc('initialize', { protocolVersion: '2025-11-25' }, 1), rpc('tools/list', {}, 2)]
      .map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    env: isolatedEnv(box, libServer.env),
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(libProc.status, 0, libProc.stderr)
  assert.equal(libProc.stderr, '')
  const libReplies = libProc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  const toolNames = libReplies[1].result.tools.map(t => t.name).sort()
  assert.deepEqual(toolNames, [
    'library_archive',
    'library_read',
    'library_recall',
    'library_remember',
    'library_shelves',
    'library_stats',
    'library_trace',
  ])

  // Live spawn: codex_library_events lists zero tools and responds to ping
  const evtProc = spawnSync(evtServer.command, evtServer.args, {
    input: [rpc('initialize', { protocolVersion: '2025-11-25' }, 1), rpc('tools/list', {}, 2), rpc('ping', {}, 3)]
      .map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    env: isolatedEnv(box, evtServer.env),
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(evtProc.status, 0, evtProc.stderr)
  assert.equal(evtProc.stderr, '')
  const evtReplies = evtProc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(evtReplies[0].result.serverInfo.name, 'codex_library_events')
  assert.deepEqual(evtReplies[1].result, { tools: [] })
  assert.deepEqual(evtReplies[2].result, {})

  // Also test command transport variant
  const cmdMarketplace = path.join(box.root, 'marketplace-cmd')
  const cmdBuilt = buildCodexLibraryPlugin(cmdMarketplace, { repoRoot: REPO_ROOT, transport: 'command' })
  assert.ok(cmdBuilt.totalBytes < 4096)
  const cmdMcp = JSON.parse(fs.readFileSync(path.join(cmdBuilt.pluginDir, '.mcp.json'), 'utf8'))
  assert.ok(cmdMcp.mcpServers['agent-memory-library'])
  assert.equal(cmdMcp.mcpServers['codex_library_events'], undefined)
  const cmdHooks = JSON.parse(fs.readFileSync(path.join(cmdBuilt.pluginDir, 'hooks', 'hooks.json'), 'utf8'))
  assert.equal(cmdHooks.hooks.PostToolUse[0].hooks[0].type, 'command')
  assert.ok(cmdHooks.hooks.PostToolUse[0].hooks[0].command.includes('codex.mjs'))
  assert.ok(cmdHooks.hooks.PostToolUse[0].hooks[0].commandWindows.includes('codex.mjs'))
})

test('codex-plugin: mergeCodexConfig preserves legacy codex-memory and is idempotent', () => {
  const existing = [
    'model = "gpt-5"',
    '',
    '[plugins."codex-memory@local-agent-memory"]',
    'enabled = true',
    '',
  ].join('\n')

  const merged1 = mergeCodexConfig(existing)
  assert.ok(merged1.includes('[plugins."codex-memory@local-agent-memory"]\nenabled = true'))
  assert.ok(merged1.includes('[plugins."codex-memory-library@local-agent-memory-library"]\nenabled = true'))

  // Idempotent on second merge
  const merged2 = mergeCodexConfig(merged1)
  assert.equal(merged2, merged1)

  // Disabling companion plugin leaves legacy codex-memory untouched
  const disabled = mergeCodexConfig(merged2, { enabled: false })
  assert.ok(disabled.includes('[plugins."codex-memory@local-agent-memory"]\nenabled = true'))
  assert.ok(disabled.includes('[plugins."codex-memory-library@local-agent-memory-library"]\nenabled = false'))
  assert.equal((disabled.match(/codex-memory-library@local-agent-memory-library/g) ?? []).length, 1)

  // Works on empty config
  const fresh = mergeCodexConfig('')
  assert.equal(fresh, '[plugins."codex-memory-library@local-agent-memory-library"]\nenabled = true\n')
})
