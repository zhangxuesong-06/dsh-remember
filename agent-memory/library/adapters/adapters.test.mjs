import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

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
    error: 'Z_DATA_ERROR',
    error_details: 'incorrect header check',
  })
  assert.equal(failEv?.eventType, 'tool_fail')
  assert.equal(failEv.tool.exitCode, 1)
  assert.ok(failEv.tool.errorText.includes('Z_DATA_ERROR'))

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

  // Windows cmd.exe invocation with spaces in --home + malformed stdin fail-open
  const cmdHome = box.libraryHome
  const payload = JSON.stringify({
    hookEventName: 'PreInvocation',
    conversationId: 'ag-cmd-1',
    artifactDirectoryPath: artifactDir,
    invocationNum: 1,
  })
  const res = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `node "${AG_ENTRY}" --home "${cmdHome}" --mode shadow`], {
        input: payload,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        timeout: 8000,
      })
    : spawnSync(process.execPath, [AG_ENTRY, '--home', cmdHome, '--mode', 'shadow'], {
        input: payload,
        encoding: 'utf8',
        timeout: 8000,
      })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout, '{}\n')
  assert.equal(res.stderr, '')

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

  // Real install in shadow mode across all 3 hosts
  const installed = installLibrary({ target: 'all', home, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow' })
  assert.equal(installed.changed, true)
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

  // Idempotency on second install
  const second = installLibrary({ target: 'all', home, repo: REPO_ROOT, libraryHome: box.libraryHome, mode: 'shadow' })
  assert.equal(second.results.codex.config.changed, false)
  assert.equal(second.results.zcode.changed, false)
  assert.equal(second.results.antigravity.changed, false)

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
