import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { archiveCard, openLibraryDb, resolvePaths } from '../index.mjs'
import { pendingFilePath, popPendingSlip, writePendingSlip } from './sdk.mjs'
import {
  buildZcodeLibraryPlugin,
  fromZcodeCoreResult,
  toZcodeStandardEvent,
  zcodeAdapter,
} from './zcode.mjs'
import {
  classifyAntigravityTool,
  handleAntigravityPayload,
  resolveScratchDir,
} from './antigravity.mjs'
import { installLibrary, parseInstallArgs } from './install.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const ZCODE_ENTRY = path.join(import.meta.dirname, 'zcode.mjs')
const AG_ENTRY = path.join(import.meta.dirname, 'antigravity.mjs')

function sandbox(prefix = 'library-p4-') {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), prefix))
  const libraryHome = path.join(temp.path, 'library-home')
  const opts = { repoRoot: libraryHome, home: temp.path, env: {}, includeLegacy: false }
  return {
    root: temp.path,
    libraryHome,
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
    AGENT_MEMORY_HOME: box.libraryHome,
    CODEX_HOME: path.join(box.root, '.codex'),
    ZCODE_MEM_HOME: path.join(box.root, 'legacy-zcode'),
    ...extra,
  }
}

function seedCard(box, cwd, file = 'src/gateway.mjs', summary = 'GW_A1 必须按 65ms 间隔逐条发送。') {
  using db = openLibraryDb(box.dbPath)
  return archiveCard(db, box.cardsLogPath, {
    cwd,
    kind: 'dead_end',
    title: '网关打包限制',
    summary,
    confidence: 0.92,
    anchors: { file: [file] },
  }, box.opts).card
}

// ---------------------------------------------------------------------------
// 1. ZCode companion adapter
// ---------------------------------------------------------------------------

test('zcode: event normalization covers compact, prompt, Read/Grep/Glob/Bash/Write/Edit, failure, stop and ignores others', () => {
  const cwd = 'E:/sample/zcode-proj'

  assert.equal(toZcodeStandardEvent({ hook_event_name: 'SessionStart', session_id: 's1', source: 'startup', cwd }), null)
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'SessionStart', session_id: 's1', source: 'compact', cwd })?.eventType, 'compact')
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', cwd }), null)
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Read', cwd }), null)
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'UserPromptSubmit', prompt: 'hi', cwd }), null)

  const promptEv = toZcodeStandardEvent({ hookEventName: 'UserPromptSubmit', sessionId: 's1', turnID: 't1', prompt: 'check', cwd_path: cwd, timestamp: 1234 })
  assert.deepEqual(promptEv, { adapter: 'zcode', sid: 's1', turnId: 't1', cwd, ts: 1234, eventType: 'prompt', text: 'check' })

  for (const [tool_name, tool_input, expectedPath] of [
    ['Read', { file_path: 'src/a.mjs' }, 'src/a.mjs'],
    ['Grep', { path: 'src/b.mjs', pattern: 'foo' }, 'src/b.mjs'],
    ['Glob', { path: 'src', pattern: '*.mjs' }, 'src'],
    ['Bash', { command: 'Get-Content src/c.mjs' }, 'src/c.mjs'],
  ]) {
    const ev = toZcodeStandardEvent({ hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 'c1', cwd, tool_name, tool_input, tool_response: 'ok' })
    assert.equal(ev?.eventType, 'tool_read', `${tool_name} should map to tool_read`)
    assert.deepEqual(ev.tool.paths, [expectedPath])
    assert.equal(ev.tool.callId, 'c1')
  }

  assert.equal(toZcodeStandardEvent({ hook_event_name: 'PostToolUse', session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command: 'echo hi > src/a.mjs' }, tool_response: '' })?.eventType, 'tool_write')
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'PostToolUse', session_id: 's1', cwd, tool_name: 'Write', tool_input: { file_path: 'src/a.mjs' }, tool_response: 'ok' })?.eventType, 'tool_write')
  assert.equal(toZcodeStandardEvent({ hook_event_name: 'PostToolUse', session_id: 's1', cwd, tool_name: 'Edit', tool_input: { file_path: 'src/a.mjs' }, tool_response: 'ok' })?.eventType, 'tool_write')

  const failEv = toZcodeStandardEvent({
    hook_event_name: 'PostToolUseFailure',
    session_id: 's1',
    cwd,
    tool_name: 'Bash',
    tool_input: { command: 'node src/a.mjs' },
    error: 'exit status 2',
    error_details: 'Error: Z_DATA_ERROR: incorrect header check\n    at inflate (src/a.mjs:12:3)',
  })
  assert.equal(failEv?.eventType, 'tool_fail')
  assert.equal(failEv.tool.exitCode, 2)
  assert.ok(failEv.tool.errorText.includes('Z_DATA_ERROR'), failEv.tool.errorText)
  assert.ok(failEv.tool.errorText.includes('at inflate'), failEv.tool.errorText)

  assert.equal(toZcodeStandardEvent({ hook_event_name: 'Stop', session_id: 's1', cwd })?.eventType, 'stop')
  assert.deepEqual(fromZcodeCoreResult({ injectText: 'hi' }, { hook_event_name: 'Stop' }), {})
  assert.deepEqual(fromZcodeCoreResult({ injectText: 'slip' }, { hook_event_name: 'PostToolUse' }), {
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'slip' },
  })
})

test('zcode: end-to-end T2 auto vs shadow, startup guard on PermissionRequest, CLI fail-open and <4KiB plugin', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/zcode-e2e'
  const card = seedCard(box, cwd)

  {
    // auto mode emits hookSpecificOutput <= 320 B
    const readRaw = {
      hook_event_name: 'PostToolUse',
      session_id: 'zc-auto-1',
      turn_id: 't1',
      cwd,
      tool_use_id: 'u1',
      tool_name: 'Read',
      tool_input: { file_path: 'src/gateway.mjs' },
      tool_response: 'export function send() {}',
    }
    const errs = []
    const autoOut = await zcodeAdapter.runPayload(readRaw, { ...autoOpts(box), onError: e => errs.push(e) })
    assert.equal(errs.length, 0, errs.map(e => e.stack || e.message).join('\n'))
    assert.equal(autoOut?.hookSpecificOutput?.hookEventName, 'PostToolUse', JSON.stringify(autoOut))
    const slip = autoOut.hookSpecificOutput.additionalContext
    assert.ok(slip.includes(`#${card.id}`) && slip.includes(`library_read("${card.id}")`))
    assert.ok(Buffer.byteLength(slip, 'utf8') <= 320)

    // shadow mode returns {} (no hookSpecificOutput) and records injection_log(mode='shadow') without creating stream.jsonl
    const shadowOut = await zcodeAdapter.runPayload({ ...readRaw, session_id: 'zc-shadow-1' }, box.opts)
    assert.deepEqual(shadowOut, {})
    {
      using db = openLibraryDb(box.dbPath)
      const rows = db.prepare('SELECT mode, adapter, trigger FROM injection_log ORDER BY id').all().map(r => ({ ...r }))
      assert.deepEqual(rows, [
        { mode: 'auto', adapter: 'zcode', trigger: 'T2_read' },
        { mode: 'shadow', adapter: 'zcode', trigger: 'T2_read' },
      ])
    }
    assert.equal(fs.existsSync(path.join(box.libraryHome, 'zcode', 'stream.jsonl')), false)

    // Startup guard: PermissionRequest must NOT load hook-core.mjs or node:sqlite
    const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (/hook-core\\.mjs$/.test(name) || name === 'node:sqlite') throw new Error('unexpected import: ' + name)
  return next(name, context)
} })`
    const permRes = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(guard), ZCODE_ENTRY,
    ], {
      input: JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's1', cwd }),
      env: isolatedEnv(box),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    })
    assert.equal(permRes.status, 0, permRes.stderr)
    assert.equal(permRes.stdout, '')
    assert.equal(permRes.stderr, '')

    // CLI with --home and --mode auto works, and malformed stdin fails open cleanly
    const cliOk = spawnSync(process.execPath, [ZCODE_ENTRY, '--home', box.libraryHome, '--mode', 'auto'], {
      input: JSON.stringify({ ...readRaw, session_id: 'zc-cli-1' }),
      env: isolatedEnv(box),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    })
    assert.equal(cliOk.status, 0, cliOk.stderr)
    assert.equal(cliOk.stderr, '')
    assert.ok(JSON.parse(cliOk.stdout).hookSpecificOutput.additionalContext.includes(card.id))

    const cliBad = spawnSync(process.execPath, [ZCODE_ENTRY, '--home', box.libraryHome, '--mode', 'auto'], {
      input: '{not-json',
      env: isolatedEnv(box),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    })
    assert.equal(cliBad.status, 0, cliBad.stderr)
    assert.equal(cliBad.stdout, '')
    assert.equal(cliBad.stderr, '')

    // buildZcodeLibraryPlugin < 4 KiB + live MCP lists exact 7 library_* tools + refuses unrelated dir
    const pluginDir = path.join(box.root, 'zcode-plugin-out')
    const built = buildZcodeLibraryPlugin(pluginDir, { repoRoot: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow' })
    assert.ok(built.totalBytes > 0 && built.totalBytes < 4096, `Expected < 4096 B, got ${built.totalBytes}`)
    const skillText = fs.readFileSync(path.join(pluginDir, 'skills', 'memory-library', 'SKILL.md'), 'utf8')
    assert.ok(skillText.includes('明确不适用可直接排除'))

    const mcpJson = JSON.parse(fs.readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8'))
    const server = mcpJson.mcpServers['agent-memory-library']
    const mcpRes = spawnSync(server.command, server.args, {
      input: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ].map(m => JSON.stringify(m)).join('\n') + '\n',
      encoding: 'utf8',
      env: isolatedEnv(box, server.env),
      windowsHide: true,
      timeout: 8000,
    })
    assert.equal(mcpRes.status, 0, mcpRes.stderr)
    const tools = mcpRes.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l))[1].result.tools.map(t => t.name).sort()
    assert.deepEqual(tools, [
      'library_archive', 'library_read', 'library_recall', 'library_remember', 'library_shelves', 'library_stats', 'library_trace',
    ])

    const unrelated = path.join(box.root, 'unrelated-dir')
    fs.mkdirSync(unrelated, { recursive: true })
    fs.writeFileSync(path.join(unrelated, 'keep.txt'), 'do not clobber')
    assert.throws(() => buildZcodeLibraryPlugin(unrelated), /Refusing to overwrite/)
  }
})

test('install.mjs: reject unrelated ZCode cache directories and invalid manifests before any writes', () => {
  const market = '.zcode/cli/plugins/marketplaces/hx-local-library'
  const cache = '.zcode/cli/plugins/cache/hx-local-library/zcode-memory-library/0.1.0'
  for (const [file, content, error] of [
    [market + '/plugins/zcode-memory-library/keep.txt', 'legacy', /Refusing to overwrite/],
    [cache + '/keep.txt', 'legacy', /Refusing to overwrite/],
    [cache + '/.zcode-plugin/plugin.json', '{"name":"other"}', /Refusing to overwrite/],
    [market + '/marketplace.json', '{bad', /不是有效 JSON/],
    [market + '/marketplace.json', '{"name":"other"}', /unrelated ZCode marketplace/],
    [market + '/marketplace.json', '{"name":"hx-local-library","plugins":{}}', /plugins array/],
  ]) {
    assertInstallRejected('zcode', file, content, error)
  }
})

test('install.mjs: reject malformed plugin and MCP maps without resetting legacy entries', () => {
  for (const plugins of [['old'], { enabledPlugins: ['old'] }, { extraKnownMarketplaces: ['old'] }]) {
    assertInstallRejected('zcode', '.zcode/cli/config.json', JSON.stringify({ plugins }), /Invalid ZCode/)
  }
  assertInstallRejected('antigravity', '.gemini/config/mcp_config.json', '{"mcpServers":["old"]}', /Invalid Antigravity/)
})

function assertInstallRejected(target, relativePath, content, error) {
  using box = sandbox()
  const home = path.join(box.root, 'home')
  const file = path.join(home, relativePath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  const before = fs.readdirSync(home, { recursive: true }).sort()
  for (const dryRun of [true, false]) {
    assert.throws(() => installLibrary({ target, home, libraryHome: box.libraryHome, dryRun }), error, relativePath)
    assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), before)
    assert.equal(fs.readFileSync(file, 'utf8'), content)
  }
}

// ---------------------------------------------------------------------------
// 2. Antigravity two-step relay adapter
// ---------------------------------------------------------------------------

test('antigravity: two-step relay delivers T2/T3/T1 via strict protojson, clears stale/corrupt/expired slips, and keeps shadow silent', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/ag-proj'
  const artifactDir = path.join(box.root, 'artifacts')
  const scratchDir = path.join(artifactDir, 'scratch')
  const sid = 'ag-conv-1'
  const card = seedCard(box, cwd)

  // Step 1: PostToolUse(read_file) returns {} and writes atomic pending slip
  const postOut = await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    stepIdx: 2,
    toolCall: { id: 'tc-1', name: 'read_file', args: { Path: 'src/gateway.mjs' } },
  }, { ...autoOpts(box), now: 1000 })
  assert.deepEqual(postOut, {})
  const pendingPath = pendingFilePath(scratchDir, sid)
  assert.equal(fs.existsSync(pendingPath), true)

  // Step 2: PreInvocation(invocationNum: 1) pops slip into strict injectSteps protojson
  const pre1 = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
    initialNumSteps: 3,
  }, { ...autoOpts(box), now: 2000 })
  assert.deepEqual(Object.keys(pre1), ['injectSteps'])
  const injected = pre1.injectSteps[0].systemMessage.systemMessage
  assert.ok(injected.includes(`#${card.id}`) && injected.includes(`library_read("${card.id}")`))
  assert.ok(Buffer.byteLength(injected, 'utf8') <= 320)
  assert.equal(fs.existsSync(pendingPath), false)

  // Step 3: PreInvocation(invocationNum: 2) returns {} with zero leftovers
  const pre2 = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 2,
  }, { ...autoOpts(box), now: 2500 })
  assert.deepEqual(pre2, {})

  // Unhandled tool returns {} without touching pending
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    toolCall: { id: 'tc-skip', name: 'update_focus', args: { focus: 'x' } },
  }, autoOpts(box)), {})

  // PreInvocation(invocationNum: 0) clears stale pending slip from previous interrupted turn and ignores /slash
  writePendingSlip(scratchDir, { sid, injectText: 'stale-slip', ts: 1000, ttlMs: 30000 })
  const slashOut = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 0,
    lastUserInput: '/compact',
  }, { ...autoOpts(box), now: 3000 })
  assert.deepEqual(slashOut, {})
  assert.equal(fs.existsSync(pendingPath), false)

  // PreInvocation(invocationNum: 0) strips <USER_REQUEST> wrapper and fires T1_prompt
  const t1Out = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-t1-conv',
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 0,
    initialNumSteps: 0,
    lastUserInput: '<USER_REQUEST>\n请检查 src/gateway.mjs 的打包限制\n</USER_REQUEST>',
  }, { ...autoOpts(box), now: 4000 })
  assert.ok(t1Out.injectSteps?.[0]?.systemMessage?.systemMessage?.includes(card.id))

  // PostToolUse(run_command failure) triggers T3_failure via relay
  let errCard
  {
    using db = openLibraryDb(box.dbPath)
    errCard = archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'playbook',
      title: 'Z_DATA_ERROR 排查',
      summary: '检查解压头与分段长度。',
      confidence: 0.9,
      anchors: { error: ['error: z_data_error: incorrect header check'] },
    }, box.opts).card
  }
  const failOut = await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: 'ag-fail-conv',
    artifactDirectoryPath: artifactDir,
    cwd,
    stepIdx: 5,
    toolCall: { id: 'tc-fail', name: 'run_command', args: { CommandLine: 'node src/inflate.mjs' } },
    error: 'exit status 1\nError: Z_DATA_ERROR: incorrect header check',
  }, { ...autoOpts(box), now: 5000 })
  assert.deepEqual(failOut, {})
  const failPre = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-fail-conv',
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...autoOpts(box), now: 5100 })
  assert.ok(failPre.injectSteps?.[0]?.systemMessage?.systemMessage?.includes(errCard.id))

  // Shadow mode records injection_log(mode='shadow') WITHOUT writing pending file
  const shadowSid = 'ag-shadow-conv'
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: shadowSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    stepIdx: 1,
    toolCall: { id: 'tc-sh', name: 'grep_search', args: { SearchPath: 'src/gateway.mjs', Query: 'GW_A1' } },
  }, { ...box.opts, now: 6000 }), {})
  assert.equal(fs.existsSync(pendingFilePath(scratchDir, shadowSid)), false)
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: shadowSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...box.opts, now: 6100 }), {})

  // Stop returns {}
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'Stop',
    conversationId: sid,
    artifactDirectoryPath: artifactDir,
    cwd,
    executionNum: 1,
  }, { ...autoOpts(box), now: 7000 }), {})

  // Expired, corrupt, and mismatched-sid pending files clean up and return {}
  writePendingSlip(scratchDir, { sid: 'ag-exp', injectText: 'old', ts: 1000, ttlMs: 500 })
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PreInvocation', conversationId: 'ag-exp', artifactDirectoryPath: artifactDir, invocationNum: 1,
  }, { now: 2000 }), {})
  assert.equal(fs.existsSync(pendingFilePath(scratchDir, 'ag-exp')), false)

  const corruptFile = pendingFilePath(scratchDir, 'ag-bad')
  fs.writeFileSync(corruptFile, '{bad-json', 'utf8')
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PreInvocation', conversationId: 'ag-bad', artifactDirectoryPath: artifactDir, invocationNum: 1,
  }), {})
  assert.equal(fs.existsSync(corruptFile), false)

  const mismatchFile = pendingFilePath(scratchDir, 'ag-mis')
  fs.writeFileSync(mismatchFile, JSON.stringify({ sid: 'other', injectText: 'nope', ts: 1000, ttlMs: 30000 }), 'utf8')
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PreInvocation', conversationId: 'ag-mis', artifactDirectoryPath: artifactDir, invocationNum: 1,
  }, { now: 1500 }), {})
  assert.equal(fs.existsSync(mismatchFile), false)

  assert.equal(classifyAntigravityTool('write_file', { Path: 'a.mjs' }, '', cwd).eventType, 'tool_write')
  assert.equal(resolveScratchDir({ artifactDirectoryPath: artifactDir, conversationId: sid }), scratchDir)
  assert.equal(popPendingSlip(scratchDir, 'never-existed'), null)
})

for (const mode of ['shadow', 'off']) {
  test('antigravity: discard a pending auto slip after switching to ' + mode, async () => {
    using box = sandbox()
    const cwd = path.join(box.root, 'project')
    const scratchDir = path.join(box.root, 'scratch')
    const conversationId = 'ag-mode-switch'
    const shared = { conversationId, cwd, scratchDir }
    seedCard(box, cwd)
    fs.writeFileSync(box.configPath, JSON.stringify({ mode: 'auto' }))
    await handleAntigravityPayload({
      ...shared, hookEventName: 'PostToolUse',
      toolCall: { id: 'tc-switch', name: 'read_file', args: { Path: 'src/gateway.mjs' } },
    }, box.opts)
    const pending = pendingFilePath(scratchDir, conversationId)
    assert.ok(fs.existsSync(pending))

    fs.writeFileSync(box.configPath, JSON.stringify({ mode }))
    assert.deepEqual(await handleAntigravityPayload({
      ...shared, hookEventName: 'PreInvocation', invocationNum: 1,
    }, box.opts), {})
    assert.equal(fs.existsSync(pending), false)
  })
}

test('antigravity: failed stale lock removal respects the pending slip timeout', t => {
  using box = sandbox()
  const sid = 'ag-held-lock'
  const pending = writePendingSlip(box.root, { sid, injectText: 'held-slip' })
  const lockFile = pending + '.lock'
  fs.writeFileSync(lockFile, '')
  fs.utimesSync(lockFile, 0, 0)
  // Limit simulated failures so a regression cannot spin the test runner forever.
  const blocked = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('held lock'), { code: 'EPERM' })
  }, { times: 2 })
  assert.equal(popPendingSlip(box.root, sid, { timeoutMs: 0 }), null)
  assert.equal(blocked.mock.callCount(), 1)
  blocked.mock.restore()
  assert.equal(popPendingSlip(box.root, sid)?.injectText, 'held-slip')
})

test('antigravity: PreInvocation(invocationNum > 0) startup guard, < 1 ms fast path, spaces path via cmd.exe and fail-open', async () => {
  using box = sandbox('library ag space ')
  const artifactDir = path.join(box.root, 'art')
  const scratchDir = path.join(artifactDir, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })

  // Startup guard: zero heavy imports on follow-up PreInvocation without pending
  const guard = `import { registerHooks } from 'node:module'
registerHooks({ resolve(name, context, next) {
  if (/(?:hook-core|codex)\\.mjs$/.test(name) || name === 'node:sqlite') throw new Error('unexpected import: ' + name)
  return next(name, context)
} })`
  const guardRes = spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(guard), AG_ENTRY,
  ], {
    input: JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: 'ag-fast-1',
      artifactDirectoryPath: artifactDir,
      invocationNum: 3,
    }),
    env: isolatedEnv(box),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(guardRes.status, 0, guardRes.stderr)
  assert.equal(guardRes.stdout, '{}\n')
  assert.equal(guardRes.stderr, '')

  // In-process latency check (< 1 ms median)
  const samples = []
  for (let i = 0; i < 40; i++) {
    const start = performance.now()
    await handleAntigravityPayload({
      hookEventName: 'PreInvocation',
      conversationId: 'ag-fast-bench',
      artifactDirectoryPath: artifactDir,
      invocationNum: i + 1,
    })
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  const medianMs = samples[Math.floor(samples.length / 2)]
  assert.ok(medianMs < 1, `Expected PreInvocation fast path median < 1 ms, got ${medianMs.toFixed(3)} ms`)

  // Windows cmd.exe invocation with spaces in --home: full PostToolUse -> PreInvocation relay + malformed stdin fail-open
  const relayCard = seedCard(box, 'E:/sample/ag-cmd-relay', 'src/cmd-relay.mjs', 'CMD_RELAY_LIMIT 须按单步校验。')
  const cmdHome = box.libraryHome
  const runAgCmd = (payload) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
    return process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', `node "${AG_ENTRY}" --home "${cmdHome}" --mode auto`], {
          input: body,
          encoding: 'utf8',
          windowsVerbatimArguments: true,
          timeout: 8000,
        })
      : spawnSync(process.execPath, [AG_ENTRY, '--home', cmdHome, '--mode', 'auto'], {
          input: body,
          encoding: 'utf8',
          timeout: 8000,
        })
  }
  const cmdPost = runAgCmd({
    hookEventName: 'PostToolUse',
    conversationId: 'ag-cmd-1',
    artifactDirectoryPath: artifactDir,
    cwd: 'E:/sample/ag-cmd-relay',
    stepIdx: 1,
    toolCall: { id: 'tc-cmd-1', name: 'read_file', args: { Path: 'src/cmd-relay.mjs' } },
  })
  assert.equal(cmdPost.status, 0, cmdPost.stderr)
  assert.equal(cmdPost.stdout, '{}\n')
  assert.equal(cmdPost.stderr, '')
  const cmdPre = runAgCmd({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-cmd-1',
    artifactDirectoryPath: artifactDir,
    cwd: 'E:/sample/ag-cmd-relay',
    invocationNum: 1,
  })
  assert.equal(cmdPre.status, 0, cmdPre.stderr)
  assert.equal(cmdPre.stderr, '')
  assert.ok(JSON.parse(cmdPre.stdout).injectSteps?.[0]?.systemMessage?.systemMessage?.includes(relayCard.id))

  const badRes = spawnSync(process.execPath, [AG_ENTRY, '--home', cmdHome, '--mode', 'auto'], {
    input: '{corrupt-json',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(badRes.status, 0, badRes.stderr)
  assert.equal(badRes.stdout, '{}\n')
  assert.equal(badRes.stderr, '')

  // Verify Antigravity hook module URL stays valid for CLI import checks
  assert.ok(pathToFileURL(AG_ENTRY).href.startsWith('file://'))
})

// ---------------------------------------------------------------------------
// 3. Unified install.mjs + 3-host shadow coexistence acceptance
// ---------------------------------------------------------------------------

test('install.mjs: dry-run, backup, legacy preservation, idempotency, corrupt abort, and 3-host live shadow acceptance', async () => {
  using box = sandbox()
  const home = path.join(box.root, 'user-home')
  const cwd = 'E:/sample/three-host'
  const card = seedCard(box, cwd)

  // Pre-seed legacy configs for all 3 hosts
  const codexCfgPath = path.join(home, '.codex', 'config.toml')
  fs.mkdirSync(path.dirname(codexCfgPath), { recursive: true })
  fs.writeFileSync(codexCfgPath, 'model = "gpt-5"\n\n[plugins."codex-memory@local-agent-memory"]\nenabled = true\n', 'utf8')

  const zcodeCli = path.join(home, '.zcode', 'cli')
  const zcodeCfgPath = path.join(zcodeCli, 'config.json')
  const zcodeKnownPath = path.join(zcodeCli, 'plugins', 'known_marketplaces.json')
  const zcodeInstPath = path.join(zcodeCli, 'plugins', 'installed_plugins.json')
  fs.mkdirSync(path.dirname(zcodeKnownPath), { recursive: true })
  fs.writeFileSync(zcodeCfgPath, JSON.stringify({ plugins: { enabled: true, extraKnownMarketplaces: { 'hx-local': { source: { source: 'directory', path: 'C:/legacy' } } }, enabledPlugins: { 'zcode-memory@hx-local': true } } }, null, 2) + '\n', 'utf8')
  fs.writeFileSync(zcodeKnownPath, JSON.stringify({ version: 1, marketplaces: [{ id: 'hx-local', name: 'hx-local' }] }, null, 2) + '\n', 'utf8')
  fs.writeFileSync(zcodeInstPath, JSON.stringify({ version: 1, plugins: [{ id: 'zcode-memory@hx-local', name: 'zcode-memory', marketplace: 'hx-local' }] }, null, 2) + '\n', 'utf8')

  const agHooksPath = path.join(home, '.gemini', 'config', 'hooks.json')
  const agMcpPath = path.join(home, '.gemini', 'config', 'mcp_config.json')
  fs.mkdirSync(path.dirname(agHooksPath), { recursive: true })
  fs.writeFileSync(agHooksPath, JSON.stringify({ 'antigravity-memory': { Stop: [{ type: 'command', command: 'echo legacy' }] } }, null, 2) + '\n', 'utf8')
  fs.writeFileSync(agMcpPath, JSON.stringify({ mcpServers: { 'antigravity-memory': { command: 'node', args: ['legacy.mjs'] } } }, null, 2) + '\n', 'utf8')

  // Dry-run produces zero mutations
  const dry = installLibrary({ ...parseInstallArgs(['--target', 'all', '--mode', 'shadow', '--dry-run']), home, repo: REPO_ROOT, libraryHome: box.libraryHome })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.changed, true)
  assert.equal(fs.readFileSync(codexCfgPath, 'utf8').includes('codex-memory-library'), false)
  assert.equal(fs.readFileSync(agHooksPath, 'utf8').includes('antigravity-memory-library'), false)
  assert.equal(fs.existsSync(path.join(home, '.codex', 'local-marketplace-library')), false)

  // Real install in shadow mode across all 3 hosts (packageOnly for deterministic local check)
  const installed = installLibrary({ target: 'all', home, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow', packageOnly: true })
  assert.equal(installed.changed, true)
  assert.equal(installed.results.codex.registration.status, 'package_only')
  assert.ok(installed.results.codex.plugin.totalBytes < 4096)
  assert.ok(installed.results.zcode.plugin.totalBytes < 4096)
  assert.ok(installed.results.codex.config.backup && fs.existsSync(installed.results.codex.config.backup))
  assert.ok(installed.results.zcode.files.config.backup && fs.existsSync(installed.results.zcode.files.config.backup))
  assert.ok(installed.results.antigravity.files.hooks.backup && fs.existsSync(installed.results.antigravity.files.hooks.backup))
  assert.ok(installed.results.antigravity.files.mcp.backup && fs.existsSync(installed.results.antigravity.files.mcp.backup))

  // Verify legacy entries preserved and new entries added cleanly
  const nextCodexToml = fs.readFileSync(codexCfgPath, 'utf8')
  assert.ok(nextCodexToml.includes('[plugins."codex-memory@local-agent-memory"]\nenabled = true'))
  assert.ok(nextCodexToml.includes('[plugins."codex-memory-library@local-agent-memory-library"]\nenabled = true'))

  const nextZcodeCfg = JSON.parse(fs.readFileSync(zcodeCfgPath, 'utf8'))
  assert.equal(nextZcodeCfg.plugins.enabledPlugins['zcode-memory@hx-local'], true)
  assert.equal(nextZcodeCfg.plugins.enabledPlugins['zcode-memory-library@hx-local-library'], true)
  assert.ok(nextZcodeCfg.plugins.extraKnownMarketplaces['hx-local'])
  assert.ok(nextZcodeCfg.plugins.extraKnownMarketplaces['hx-local-library'])

  const nextAgHooks = JSON.parse(fs.readFileSync(agHooksPath, 'utf8'))
  assert.deepEqual(nextAgHooks['antigravity-memory'], { Stop: [{ type: 'command', command: 'echo legacy' }] })
  assert.ok(Array.isArray(nextAgHooks['antigravity-memory-library'].PreInvocation))
  assert.equal('matcher' in nextAgHooks['antigravity-memory-library'].PreInvocation[0], false)
  assert.equal(typeof nextAgHooks['antigravity-memory-library'].PostToolUse[0].matcher, 'string')
  assert.ok(Array.isArray(nextAgHooks['antigravity-memory-library'].Stop))

  const nextAgMcp = JSON.parse(fs.readFileSync(agMcpPath, 'utf8'))
  assert.deepEqual(nextAgMcp.mcpServers['antigravity-memory'], { command: 'node', args: ['legacy.mjs'] })
  assert.ok(nextAgMcp.mcpServers['agent-memory-library'])
  assert.equal(nextAgMcp.mcpServers['agent-memory-library'].timeoutMs, undefined)
  assert.ok(nextAgHooks['antigravity-memory-library'].PostToolUse[0].matcher.includes('bash'))
  assert.ok(nextAgHooks['antigravity-memory-library'].PostToolUse[0].matcher.includes('exec_command'))

  // Idempotency on second install (including codex + zcode plugin files and cacheTransactionId)
  const firstTx = JSON.parse(fs.readFileSync(zcodeInstPath, 'utf8'))
    .plugins.find(p => p.id === 'zcode-memory-library@hx-local-library').cacheTransactionId
  const second = installLibrary({ target: 'all', home, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow', packageOnly: true })
  assert.equal(second.changed, false)
  assert.equal(second.results.codex.changed, false)
  assert.equal(second.results.codex.config.changed, false)
  assert.equal(second.results.zcode.changed, false)
  assert.equal(second.results.antigravity.changed, false)
  const secondTx = JSON.parse(fs.readFileSync(zcodeInstPath, 'utf8'))
    .plugins.find(p => p.id === 'zcode-memory-library@hx-local-library').cacheTransactionId
  assert.equal(secondTx, firstTx)

  // Accurate --dry-run upgrade detection (shadow -> auto) without modifying on-disk files
  const dryUpgrade = installLibrary({ target: 'all', home, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'auto', dryRun: true })
  assert.equal(dryUpgrade.changed, true)
  assert.equal(dryUpgrade.results.codex.pluginChanged, true)
  assert.equal(dryUpgrade.results.zcode.pluginChanged, true)
  assert.equal(dryUpgrade.results.antigravity.changed, true)
  assert.ok(fs.readFileSync(path.join(installed.results.zcode.plugin.cachePluginDir, 'hooks', 'hooks.json'), 'utf8').includes('shadow'))
  assert.ok(JSON.parse(fs.readFileSync(agHooksPath, 'utf8'))['antigravity-memory-library'].PreInvocation[0].command.includes('--mode shadow'))

  // Corrupt JSON config aborts without overwriting
  const corruptHome = path.join(box.root, 'corrupt-home')
  const badHooks = path.join(corruptHome, '.gemini', 'config', 'hooks.json')
  fs.mkdirSync(path.dirname(badHooks), { recursive: true })
  fs.writeFileSync(badHooks, '{corrupt', 'utf8')
  assert.throws(() => installLibrary({ target: 'antigravity', home: corruptHome, repo: REPO_ROOT }), /不是有效 JSON/)
  assert.equal(fs.readFileSync(badHooks, 'utf8'), '{corrupt')

  // -------------------------------------------------------------------------
  // Live 3-host shadow acceptance using the actual installed manifests/cmds
  // -------------------------------------------------------------------------
  // 1. Codex combined server
  const codexMcpJson = JSON.parse(fs.readFileSync(path.join(installed.results.codex.plugin.pluginDir, '.mcp.json'), 'utf8'))
  const codexSrv = codexMcpJson.mcpServers['agent-memory-library']
  const codexProc = spawnSync(codexSrv.command, codexSrv.args, {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dispatch',
          _meta: { threadId: 'sh-codex-1' },
          arguments: {
            hook_event_name: 'PostToolUse',
            session_id: 'sh-codex-1',
            turn_id: 't1',
            cwd,
            tool_name: 'Bash',
            tool_input: { command: 'Get-Content src/gateway.mjs' },
            tool_response: 'export {}',
          },
        },
      },
    ].map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8',
    env: isolatedEnv(box, codexSrv.env),
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(codexProc.status, 0, codexProc.stderr)
  const codexReply = codexProc.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l))[1]
  assert.deepEqual(JSON.parse(codexReply.result.content[0].text), {})

  // 2. ZCode installed hook process
  const zcodeHooksJson = JSON.parse(fs.readFileSync(path.join(installed.results.zcode.plugin.cachePluginDir, 'hooks', 'hooks.json'), 'utf8'))
  const zcodeHook = zcodeHooksJson.hooks.PostToolUse[0].hooks[0]
  const zcodeProc = spawnSync(zcodeHook.command, zcodeHook.args, {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'sh-zcode-1',
      turn_id: 't1',
      cwd,
      tool_name: 'Read',
      tool_input: { file_path: 'src/gateway.mjs' },
      tool_response: 'export {}',
    }),
    encoding: 'utf8',
    env: isolatedEnv(box),
    windowsHide: true,
    timeout: 8000,
  })
  assert.equal(zcodeProc.status, 0, zcodeProc.stderr)
  assert.equal(zcodeProc.stdout, '')

  // 3. Antigravity installed hook command (PostToolUse -> PreInvocation)
  const agCmd = nextAgHooks['antigravity-memory-library'].PostToolUse[0].hooks[0].command
  const agArtDir = path.join(box.root, 'ag-shadow-art')
  const runAg = (payload) => process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', agCmd], {
        input: JSON.stringify(payload), encoding: 'utf8', windowsVerbatimArguments: true, timeout: 8000,
      })
    : spawnSync('/bin/sh', ['-c', agCmd], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000 })

  const agPost = runAg({
    hookEventName: 'PostToolUse',
    conversationId: 'sh-ag-1',
    artifactDirectoryPath: agArtDir,
    cwd,
    stepIdx: 1,
    toolCall: { id: 'ag-c1', name: 'read_file', args: { Path: 'src/gateway.mjs' } },
  })
  assert.equal(agPost.status, 0, agPost.stderr)
  assert.equal(agPost.stdout, '{}\n')
  const agPre = runAg({
    hookEventName: 'PreInvocation',
    conversationId: 'sh-ag-1',
    artifactDirectoryPath: agArtDir,
    cwd,
    invocationNum: 1,
  })
  assert.equal(agPre.status, 0, agPre.stderr)
  assert.equal(agPre.stdout, '{}\n')

  // Verify SQLite recorded shadow logs for ALL 3 hosts, with zero pending slips and zero legacy stream.jsonl writes
  {
    using db = openLibraryDb(box.dbPath)
    const rows = db.prepare('SELECT adapter, mode, trigger, card_id FROM injection_log ORDER BY id').all().map(r => ({ ...r }))
    assert.deepEqual(rows.map(r => r.adapter).sort(), ['antigravity', 'codex', 'zcode'])
    for (const row of rows) {
      assert.equal(row.mode, 'shadow')
      assert.equal(row.trigger, 'T2_read')
      assert.equal(row.card_id, card.id)
    }
  }
  assert.equal(fs.existsSync(pendingFilePath(path.join(agArtDir, 'scratch'), 'sh-ag-1')), false)
  for (const name of ['codex', 'zcode', 'antigravity']) {
    assert.equal(fs.existsSync(path.join(box.libraryHome, name, 'stream.jsonl')), false)
  }
})

// ---------------------------------------------------------------------------
// 4. Hardening regressions (turn exclusions, parallel slip merge, ZCode T3,
//    installer CLI registration, mode-upgrade tx bump, dynamic config mode)
// ---------------------------------------------------------------------------

test('antigravity: preserves prompt exclusions across PreInvocation(0) -> PostToolUse and merges parallel slips up to maxSlipsPerTurn=2', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/ag-hardening'
  const artifactDir = path.join(box.root, 'artifacts')
  const scratchDir = path.join(artifactDir, 'scratch')
  let c1, c2
  {
    using db = openLibraryDb(box.dbPath)
    archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'dead_end',
      title: '排除测试卡',
      summary: '非静态页面禁止使用此写法。',
      exclusions: ['纯静态页面'],
      confidence: 0.9,
      anchors: { file: ['src/blocked.mjs'] },
    }, box.opts)
    c1 = archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'playbook',
      title: '并行卡 1',
      summary: '读 p1 前核对字节序。',
      confidence: 0.9,
      anchors: { file: ['src/p1.mjs'] },
    }, box.opts).card
    c2 = archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'playbook',
      title: '并行卡 2',
      summary: '读 p2 前核对超时配置。',
      confidence: 0.9,
      anchors: { file: ['src/p2.mjs'] },
    }, box.opts).card
    archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'playbook',
      title: '并行卡 3',
      summary: '读 p3 前核对重试上限。',
      confidence: 0.9,
      anchors: { file: ['src/p3.mjs'] },
    }, box.opts)
  }

  // 1. Prompt exclusion survives from PreInvocation(0) into subsequent PostToolUse
  const exclSid = 'ag-excl-1'
  await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 0,
    initialNumSteps: 0,
    lastUserInput: '请检查纯静态页面下的 src/blocked.mjs 布局',
  }, { ...autoOpts(box), now: 1000 })
  await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    stepIdx: 1,
    toolCall: { id: 'tc-b1', name: 'read_file', args: { Path: 'src/blocked.mjs' } },
  }, { ...autoOpts(box), now: 1100 })
  assert.equal(fs.existsSync(pendingFilePath(scratchDir, exclSid)), false)
  assert.deepEqual(await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...autoOpts(box), now: 1200 }), {})

  // 2. Concurrent worker_threads race on mergePendingSlip preserves BOTH slips with zero leftovers
  const parSid = 'ag-par-workers'
  const sdkUrl = pathToFileURL(path.join(import.meta.dirname, 'sdk.mjs')).href
  const sab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2)
  const ctrl = new Int32Array(sab)
  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads'
    const { mergePendingSlip } = await import(workerData.sdkUrl)
    const ctrl = new Int32Array(workerData.sab)
    Atomics.add(ctrl, 1, 1)
    Atomics.notify(ctrl, 1)
    while (Atomics.load(ctrl, 0) === 0) Atomics.wait(ctrl, 0, 0, 50)
    mergePendingSlip(workerData.scratchDir, workerData.sid, (existing) => {
      if (!existing?.injectText) {
        return { injectText: workerData.slip, cards: [workerData.cardId], ttlMs: 30000, ts: 2000 }
      }
      return {
        injectText: existing.injectText + '\\n\\n' + workerData.slip,
        cards: [...new Set([...(existing.cards ?? []), workerData.cardId])],
        ttlMs: 30000,
        ts: 2000,
      }
    }, { now: 2000, timeoutMs: 1000 })
    parentPort.postMessage('ok')
  `
  const slip1 = `[记忆索书单 #${c1.id} | playbook]\n摘要: 1`
  const slip2 = `[记忆索书单 #${c2.id} | playbook]\n摘要: 2`
  const workers = [
    new Worker(workerCode, { eval: true, workerData: { sdkUrl, sab, scratchDir, sid: parSid, slip: slip1, cardId: c1.id } }),
    new Worker(workerCode, { eval: true, workerData: { sdkUrl, sab, scratchDir, sid: parSid, slip: slip2, cardId: c2.id } }),
  ]
  const donePromise = Promise.all(workers.map(w => new Promise((resolve, reject) => {
    w.once('message', resolve)
    w.once('error', reject)
  })))
  while (Atomics.load(ctrl, 1) < 2) Atomics.wait(ctrl, 1, Atomics.load(ctrl, 1), 20)
  Atomics.store(ctrl, 0, 1)
  Atomics.notify(ctrl, 0)
  await donePromise
  const mergedWorkerPre = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: parSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...autoOpts(box), now: 2100 })
  const mergedWorkerText = mergedWorkerPre.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
  assert.ok(mergedWorkerText.includes(c1.id) && mergedWorkerText.includes(c2.id), mergedWorkerText)
  assert.deepEqual(fs.readdirSync(scratchDir), [])

  // 3. Turn-scoped maxSlipsPerTurn=2 across 3 distinct PostToolUse reads
  const turnSid = 'ag-turn-limit'
  await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: turnSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 0,
    initialNumSteps: 0,
    lastUserInput: '帮我检查这三个模块的依赖情况',
  }, { ...autoOpts(box), now: 3000 })
  for (const [stepIdx, file] of [[1, 'src/p1.mjs'], [2, 'src/p2.mjs'], [3, 'src/p3.mjs']]) {
    assert.deepEqual(await handleAntigravityPayload({
      hookEventName: 'PostToolUse',
      conversationId: turnSid,
      artifactDirectoryPath: artifactDir,
      cwd,
      stepIdx,
      toolCall: { id: `tc-p${stepIdx}`, name: 'read_file', args: { Path: file } },
    }, { ...autoOpts(box), now: 3000 + stepIdx * 100 }), {})
  }
  const mergedPre = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: turnSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...autoOpts(box), now: 3500 })
  const mergedText = mergedPre.injectSteps?.[0]?.systemMessage?.systemMessage ?? ''
  assert.ok(mergedText.includes(c1.id), `Expected merged slip to retain ${c1.id}: ${mergedText}`)
  assert.ok(mergedText.includes(c2.id), `Expected merged slip to retain ${c2.id}: ${mergedText}`)
  assert.equal((mergedText.match(/\[记忆索书单 #/g) ?? []).length, 2, `Expected exactly 2 slips (maxSlipsPerTurn=2): ${mergedText}`)
  assert.equal(fs.existsSync(pendingFilePath(scratchDir, turnSid)), false)

  // 4. /compact resets evaluated dedupe and blocked_json so card can fire again in same session
  await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 0,
    initialNumSteps: 2,
    lastUserInput: '/compact',
  }, { ...autoOpts(box), now: 4000 })
  await handleAntigravityPayload({
    hookEventName: 'PostToolUse',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    stepIdx: 3,
    toolCall: { id: 'tc-b2', name: 'read_file', args: { Path: 'src/blocked.mjs' } },
  }, { ...autoOpts(box), now: 4100 })
  const afterCompactPre = await handleAntigravityPayload({
    hookEventName: 'PreInvocation',
    conversationId: exclSid,
    artifactDirectoryPath: artifactDir,
    cwd,
    invocationNum: 1,
  }, { ...autoOpts(box), now: 4200 })
  assert.ok(afterCompactPre.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('非静态页面'))
})

test('zcode: PostToolUseFailure unwraps exit status header to match T3_failure error anchor', async () => {
  using box = sandbox()
  const cwd = 'E:/sample/zcode-t3'
  let errCard
  {
    using db = openLibraryDb(box.dbPath)
    errCard = archiveCard(db, box.cardsLogPath, {
      cwd,
      kind: 'playbook',
      title: 'Z_DATA_ERROR 解压排障',
      summary: '核对压缩头部字节与分块边界。',
      confidence: 0.9,
      anchors: { error: ['error: z_data_error: incorrect header check'] },
    }, box.opts).card
  }
  const out = await zcodeAdapter.runPayload({
    hook_event_name: 'PostToolUseFailure',
    session_id: 'zc-t3-1',
    turn_id: 't1',
    cwd,
    tool_use_id: 'u-t3',
    tool_name: 'Bash',
    tool_input: { command: 'node src/inflate.mjs' },
    error: 'exit status 2',
    error_details: 'Error: Z_DATA_ERROR: incorrect header check\n    at inflate (src/inflate.mjs:12:3)',
  }, autoOpts(box))
  assert.equal(out?.hookSpecificOutput?.hookEventName, 'PostToolUseFailure')
  assert.ok(out.hookSpecificOutput.additionalContext.includes(errCard.id))
})

function codexRegistrationFixture(box) {
  const home = path.join(box.root, 'demo home')
  const codexHome = path.join(home, '.codex')
  const config = path.join(codexHome, 'config.toml')
  const original = '[plugins."codex-memory@local-agent-memory"]\nenabled = true\n'
  fs.mkdirSync(codexHome, { recursive: true })
  fs.writeFileSync(config, original)
  const script = path.join(box.root, 'register.mjs')
  const codexExe = path.join(box.root, process.platform === 'win32' ? 'codex.cmd' : 'codex')
  fs.writeFileSync(script, [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "const root = process.env.CODEX_HOME",
    "const cfg = path.join(root, 'config.toml')",
    "const market = '[marketplaces.local-agent-memory-library]'",
    "if (process.argv[3] === 'marketplace') {",
    "  if (!fs.existsSync(cfg) || !fs.readFileSync(cfg, 'utf8').includes(market)) fs.appendFileSync(cfg, '\\n' + market + '\\nsource_type = \"local\"\\n')",
    "  fs.writeFileSync(path.join(root, 'seen-path'), process.argv[5])",
    "} else if (fs.existsSync(path.join(root, 'fail'))) {",
    "  fs.appendFileSync(cfg, '# partial registration')",
    "  const cache = path.join(root, 'plugins/cache/local-agent-memory-library/codex-memory-library/0.1.0')",
    "  fs.mkdirSync(cache, { recursive: true })",
    "  fs.writeFileSync(path.join(cache, '.mcp.json'), 'partial')",
    "  process.exit(2)",
    "}",
  ].join('\n'))
  fs.writeFileSync(codexExe, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\n"${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
  const opts = { target: 'codex', home, codexExe, libraryHome: box.libraryHome, mode: 'shadow' }
  return { opts, config, codexHome, original }
}

test('Codex registration preserves CLI edits and backs up the pre-registration TOML once', () => {
  using box = sandbox()
  const { opts, config, original, codexHome } = codexRegistrationFixture(box)
  const first = installLibrary(opts).results.codex
  assert.equal(fs.readFileSync(first.config.backup, 'utf8'), original)
  const configured = fs.readFileSync(config, 'utf8')
  assert.ok(configured.includes(original))
  assert.ok(configured.includes('[marketplaces.local-agent-memory-library]'))
  assert.equal(installLibrary(opts).changed, false)
  assert.deepEqual(fs.readdirSync(codexHome).filter(f => f.startsWith('config.toml.bak-')), [path.basename(first.config.backup)])
})

test('Codex registration rolls back a partially written config and a failed mode upgrade', () => {
  using box = sandbox()
  const { opts, config, codexHome } = codexRegistrationFixture(box)
  const { plugin } = installLibrary(opts).results.codex
  const before = fs.readFileSync(config)
  const manifest = path.join(plugin.pluginDir, '.mcp.json')
  const shadow = fs.readFileSync(manifest)
  const cacheDir = path.join(codexHome, 'plugins/cache/local-agent-memory-library/codex-memory-library/0.1.0')
  fs.cpSync(plugin.pluginDir, cacheDir, { recursive: true })
  fs.writeFileSync(path.join(codexHome, 'fail'), '')
  assert.throws(() => installLibrary({ ...opts, mode: 'auto' }), error => {
    assert.match(error.message, /Codex CLI 插件注册失败/)
    assert.match(fs.readFileSync(error.recoveryPath, 'utf8'), /# partial registration/)
    return true
  })
  assert.deepEqual(fs.readFileSync(config), before)
  assert.deepEqual(fs.readFileSync(manifest), shadow)
  assert.deepEqual(fs.readFileSync(path.join(cacheDir, '.mcp.json')), shadow)
  assert.equal(fs.readdirSync(codexHome).some(name => name.startsWith('.library-install')), false)
})

test('Codex registration detects a stale CLI cache after a package-only update', () => {
  using box = sandbox()
  const { opts, codexHome } = codexRegistrationFixture(box)
  const { plugin } = installLibrary(opts).results.codex
  const cacheDir = path.join(codexHome, 'plugins/cache/local-agent-memory-library/codex-memory-library/0.1.0')
  fs.cpSync(plugin.pluginDir, cacheDir, { recursive: true })
  installLibrary({ ...opts, mode: 'auto', packageOnly: true })
  const preview = installLibrary({ ...opts, mode: 'auto', dryRun: true })
  assert.equal(preview.changed, true)
  assert.equal(preview.results.codex.pluginChanged, true)
  assert.equal(installLibrary({ ...opts, mode: 'auto', packageOnly: true, dryRun: true }).changed, false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(cacheDir, '.mcp.json'), 'utf8'))
    .mcpServers['agent-memory-library'].env.AGENT_MEMORY_INJECT_MODE, 'shadow')
})

test('Codex registration resolves bare .cmd on PATH and preserves literal Windows path arguments', { skip: process.platform !== 'win32' }, () => {
  using box = sandbox('p4 shim ')
  const { opts } = codexRegistrationFixture(box)
  const home = path.join(box.root, 'A & B (%USERNAME%) !')
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'install.mjs'),
    '--target', 'codex', '--home', home, '--library-home', box.libraryHome, '--codex-exe', 'codex.cmd'], {
    cwd: opts.home, env: isolatedEnv(box, { PATH: box.root }), encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'seen-path'), 'utf8'), path.join(home, '.codex', 'local-marketplace-library'))
})

test('Codex registration retains sibling listings and ignores unrelated marketplace files on reinstall', () => {
  using box = sandbox()
  const opts = { target: 'codex', home: box.root, packageOnly: true }
  const { marketplaceRoot } = installLibrary(opts).results.codex.plugin
  const file = path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json')
  const listing = JSON.parse(fs.readFileSync(file, 'utf8'))
  const sibling = { name: 'other', source: { source: 'local', path: './plugins/other' } }
  listing.plugins.push(sibling)
  fs.writeFileSync(file, JSON.stringify(listing))
  fs.writeFileSync(path.join(marketplaceRoot, 'README.md'), 'extra')
  installLibrary({ ...opts, mode: 'auto' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).plugins[1], sibling)
  assert.equal(installLibrary({ ...opts, mode: 'auto' }).changed, false)
})

test('install.mjs: codex .cmd stub registration & rollback safety, zcode guards/tx bump, and dynamic config.json mode across all 3 hosts', () => {
  using box = sandbox('library inst space ')
  const home = path.join(box.root, 'inst home')
  const cwd = 'E:/sample/dyn-mode'
  const card = seedCard(box, cwd)

  // 1. Codex registration via stub .cmd/.sh (including space in home) runs both commands with isolated CODEX_HOME
  const logFile = path.join(box.root, 'codex-stub.jsonl')
  const stubScript = path.join(box.root, 'codex-stub.mjs')
  fs.writeFileSync(stubScript, [
    "import fs from 'node:fs'",
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }) + '\\n')`,
    "if (process.env.STUB_FAIL === '1') { console.error('boom'); process.exit(2) }",
  ].join('\n'), 'utf8')
  const stubExe = process.platform === 'win32'
    ? path.join(box.root, 'codex-stub.cmd')
    : path.join(box.root, 'codex-stub.sh')
  if (process.platform === 'win32') {
    fs.writeFileSync(stubExe, `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`, 'utf8')
  } else {
    fs.writeFileSync(stubExe, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, { mode: 0o755 })
  }

  const codexStubRes = installLibrary({
    target: 'codex',
    home,
    repo: REPO_ROOT,
    libraryHome: box.libraryHome,
    mode: 'shadow',
    codexExe: stubExe,
  })
  assert.equal(codexStubRes.results.codex.registration.status, 'registered')
  const stubCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(stubCalls.length, 2)
  assert.deepEqual(stubCalls[0].argv.slice(0, 3), ['plugin', 'marketplace', 'add'])
  assert.deepEqual(stubCalls[1].argv, ['plugin', 'add', 'codex-memory-library@local-agent-memory-library'])
  assert.equal(stubCalls[0].codexHome, path.join(home, '.codex'))

  // Failing explicit --codex-exe MUST throw and leave config.toml untouched
  const failHome = path.join(box.root, 'fail-home')
  const failCfg = path.join(failHome, '.codex', 'config.toml')
  fs.mkdirSync(path.dirname(failCfg), { recursive: true })
  fs.writeFileSync(failCfg, 'model = "gpt-5"\n', 'utf8')
  const prevFailEnv = process.env.STUB_FAIL
  process.env.STUB_FAIL = '1'
  try {
    assert.throws(
      () => installLibrary({
        target: 'codex',
        home: failHome,
        repo: REPO_ROOT,
        libraryHome: box.libraryHome,
        codexExe: stubExe,
      }),
      /Codex CLI 插件注册失败/,
    )
  } finally {
    if (prevFailEnv === undefined) delete process.env.STUB_FAIL
    else process.env.STUB_FAIL = prevFailEnv
  }
  assert.equal(fs.readFileSync(failCfg, 'utf8'), 'model = "gpt-5"\n')

  const pkgOnlyRes = installLibrary({
    target: 'codex',
    home: path.join(box.root, 'pkg-home'),
    repo: REPO_ROOT,
    libraryHome: box.libraryHome,
    mode: 'shadow',
    packageOnly: true,
  })
  assert.equal(pkgOnlyRes.results.codex.registration.status, 'package_only')
  const pkgOnlySecond = installLibrary({
    target: 'codex',
    home: path.join(box.root, 'pkg-home'),
    repo: REPO_ROOT,
    libraryHome: box.libraryHome,
    mode: 'shadow',
    packageOnly: true,
  })
  assert.equal(pkgOnlySecond.results.codex.changed, false)

  // 2. ZCode corrupt JSON, non-array schema, and conflicting marketplace guards
  const badZHome = path.join(box.root, 'bad-zcode-home')
  const badMarket = path.join(badZHome, '.zcode', 'local-marketplace-library', 'marketplace.json')
  fs.mkdirSync(path.dirname(badMarket), { recursive: true })
  fs.writeFileSync(badMarket, '{bad', 'utf8')
  assert.throws(() => installLibrary({ target: 'zcode', home: badZHome, repo: REPO_ROOT }), /不是有效 JSON/)
  assert.equal(fs.readFileSync(badMarket, 'utf8'), '{bad')
  fs.writeFileSync(badMarket, JSON.stringify({ name: 'other-market', plugins: [] }), 'utf8')
  assert.throws(() => installLibrary({ target: 'zcode', home: badZHome, repo: REPO_ROOT }), /unrelated ZCode marketplace/)
  fs.writeFileSync(badMarket, JSON.stringify({ name: 'hx-local-library', plugins: 'oops' }), 'utf8')
  assert.throws(() => installLibrary({ target: 'zcode', home: badZHome, repo: REPO_ROOT }), /Invalid ZCode marketplace plugins array/)

  // 3. ZCode mode upgrade shadow -> auto bumps cacheTransactionId and updates cached hooks.json
  const zHome = path.join(box.root, 'zcode-home')
  const zFirst = installLibrary({ target: 'zcode', home: zHome, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow' })
  assert.equal(zFirst.results.zcode.changed, true)
  const instPath = path.join(zHome, '.zcode', 'cli', 'plugins', 'installed_plugins.json')
  const tx1 = JSON.parse(fs.readFileSync(instPath, 'utf8')).plugins[0].cacheTransactionId
  const zSame = installLibrary({ target: 'zcode', home: zHome, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow' })
  assert.equal(zSame.results.zcode.changed, false)
  assert.equal(JSON.parse(fs.readFileSync(instPath, 'utf8')).plugins[0].cacheTransactionId, tx1)
  const zAuto = installLibrary({ target: 'zcode', home: zHome, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'auto' })
  assert.equal(zAuto.results.zcode.changed, true)
  assert.equal(zAuto.results.zcode.pluginChanged, true)
  const tx2 = JSON.parse(fs.readFileSync(instPath, 'utf8')).plugins[0].cacheTransactionId
  assert.notEqual(tx2, tx1)
  const cachedHooks = fs.readFileSync(path.join(zAuto.results.zcode.plugin.cachePluginDir, 'hooks', 'hooks.json'), 'utf8')
  assert.ok(cachedHooks.includes('auto'), `Expected cached hooks.json to include auto: ${cachedHooks}`)

  // 4. Omitting mode leaves manifests free of hard-coded AGENT_MEMORY_INJECT_MODE / --mode
  const dynHome = path.join(box.root, 'dyn-home')
  const dyn = installLibrary({ target: 'all', home: dynHome, repo: REPO_ROOT, libraryHome: box.libraryHome, packageOnly: true })
  const codexMcp = JSON.parse(fs.readFileSync(path.join(dyn.results.codex.plugin.pluginDir, '.mcp.json'), 'utf8'))
  assert.equal(codexMcp.mcpServers['agent-memory-library'].env?.AGENT_MEMORY_INJECT_MODE, undefined)
  const zcodeHooks = fs.readFileSync(path.join(dyn.results.zcode.plugin.cachePluginDir, 'hooks', 'hooks.json'), 'utf8')
  assert.equal(zcodeHooks.includes('--mode'), false)
  assert.equal(dyn.results.antigravity.command.includes('--mode'), false)

  // Editing <libraryHome>/library/config.json dynamically flips ALL 3 hosts (ZCode, Codex, Antigravity) without reinstall
  const cfgPath = path.join(box.libraryHome, 'library', 'config.json')
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
  fs.writeFileSync(cfgPath, JSON.stringify({ mode: 'auto' }), 'utf8')
  const cleanEnv = { ...process.env, HOME: dynHome, USERPROFILE: dynHome }
  delete cleanEnv.AGENT_MEMORY_INJECT_MODE
  delete cleanEnv.AGENT_MEMORY_HOME

  // ZCode
  const zHook = JSON.parse(zcodeHooks).hooks.PostToolUse[0].hooks[0]
  const zDynOut = spawnSync(zHook.command, zHook.args, {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse', session_id: 'dyn-z1', turn_id: 't1', cwd,
      tool_name: 'Read', tool_input: { file_path: 'src/gateway.mjs' }, tool_response: 'ok',
    }),
    encoding: 'utf8', env: cleanEnv, windowsHide: true, timeout: 8000,
  })
  assert.equal(zDynOut.status, 0, zDynOut.stderr)
  assert.ok(JSON.parse(zDynOut.stdout).hookSpecificOutput.additionalContext.includes(card.id))

  // Codex (combined)
  const cSrv = codexMcp.mcpServers['agent-memory-library']
  const cDynOut = spawnSync(cSrv.command, cSrv.args, {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'dispatch', _meta: { threadId: 'dyn-c1' },
          arguments: {
            hook_event_name: 'PostToolUse', session_id: 'dyn-c1', turn_id: 't1', cwd,
            tool_name: 'Bash', tool_input: { command: 'Get-Content src/gateway.mjs' }, tool_response: 'ok',
          },
        },
      },
    ].map(m => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8', env: { ...cleanEnv, ...(cSrv.env ?? {}) }, windowsHide: true, timeout: 8000,
  })
  assert.equal(cDynOut.status, 0, cDynOut.stderr)
  const cReply = cDynOut.stdout.trim().split(/\r?\n/).map(l => JSON.parse(l))[1]
  assert.ok(JSON.parse(cReply.result.content[0].text).hookSpecificOutput.additionalContext.includes(card.id))

  // Antigravity
  const agCmd = dyn.results.antigravity.command
  const agArt = path.join(box.root, 'dyn-ag-art')
  const runAgDyn = (payload) => process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', agCmd], {
        input: JSON.stringify(payload), env: cleanEnv, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 8000,
      })
    : spawnSync('/bin/sh', ['-c', agCmd], { input: JSON.stringify(payload), env: cleanEnv, encoding: 'utf8', timeout: 8000 })
  const agPost = runAgDyn({
    hookEventName: 'PostToolUse', conversationId: 'dyn-a1', artifactDirectoryPath: agArt, cwd,
    stepIdx: 1, toolCall: { id: 'tc-dyn', name: 'read_file', args: { Path: 'src/gateway.mjs' } },
  })
  assert.equal(agPost.status, 0, agPost.stderr)
  assert.equal(agPost.stdout, '{}\n')
  const agPre = runAgDyn({
    hookEventName: 'PreInvocation', conversationId: 'dyn-a1', artifactDirectoryPath: agArt, cwd, invocationNum: 1,
  })
  assert.equal(agPre.status, 0, agPre.stderr)
  assert.ok(JSON.parse(agPre.stdout).injectSteps?.[0]?.systemMessage?.systemMessage?.includes(card.id))
})
