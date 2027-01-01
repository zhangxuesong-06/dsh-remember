import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  cmdAgents,
  cmdArchive,
  cmdHook,
  cmdRecall,
  cmdRegister,
  cmdSync,
  parseCliArgs,
  runCli,
  testAdapter,
} from './cli.mjs'
import { resolvePaths } from './config.mjs'
import { openLibraryDb } from './catalog/db.mjs'
import { createMcpHandler } from './mcp-server.mjs'

const CLI_PATH = path.resolve(import.meta.dirname, 'cli.mjs')
const ADAPTERS_DIR = path.resolve(import.meta.dirname, 'adapters')

function makeSandbox(t, name = 'cli') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `mem-lib-${name}-`)))
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  })
  return root
}

function runCliSubprocess(argv, { input = '', env = process.env, cwd = os.tmpdir() } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...argv], {
    input,
    env,
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
}

function runCliAsync(argv, { input = '', env = process.env, cwd = os.tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...argv], { env, cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

function isolatedEnv(root, libHome, mode = 'shadow') {
  const fakeHome = path.join(root, 'fake-home')
  const fakeTmp = path.join(root, 'tmp')
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(fakeTmp, { recursive: true })
  return {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CODEX_HOME: path.join(fakeHome, '.codex'),
    TMP: fakeTmp,
    TEMP: fakeTmp,
    TMPDIR: fakeTmp,
    AGENT_MEMORY_HOME: libHome,
    AGENT_MEMORY_INJECT_MODE: mode,
    OPENCODE_MEM_HOME: '',
    DSH_MEMORY_HOME: '',
    DSH_HOME: '',
    WORKBUDDY_MEM_HOME: '',
    ZCODE_MEM_HOME: '',
    AGENT_MEMORY_ONNX_MODEL_DIR: '',
    MEMORY_CASE_SOURCES: '',
    MEMORY_CASE_RECALL: '',
    MEMORY_CASE_RESTORE: '',
  }
}

test('parseCliArgs parses shared flags, free-text -- values, and rejects unknown flags', () => {
  const parsed = parseCliArgs([
    'archive',
    '--home', 'E:/tmp/lib',
    '--kind', 'playbook',
    '--title', '--strict-title',
    '--summary=Summary text',
    '--file', 'a.mjs',
    '--file', 'b.mjs',
    '--condition', 'cond1',
    '--exclusion', 'excl1',
    '--pinned',
    '--no-legacy',
  ])
  assert.equal(parsed.command, 'archive')
  assert.equal(parsed.flags.home, 'E:/tmp/lib')
  assert.equal(parsed.flags.kind, 'playbook')
  assert.equal(parsed.flags.title, '--strict-title')
  assert.equal(parsed.flags.summary, 'Summary text')
  assert.deepEqual(parsed.flags.anchors.file, ['a.mjs', 'b.mjs'])
  assert.deepEqual(parsed.flags.conditions, ['cond1'])
  assert.deepEqual(parsed.flags.exclusions, ['excl1'])
  assert.equal(parsed.flags.pinned, true)
  assert.equal(parsed.flags.noLegacy, true)
  assert.throws(() => parseCliArgs(['agents', '--bogus-flag']), /未知参数/)
})

test('register and agents support tilde expansion, legacy env isolation, warnings, and real parallel writes', async (t) => {
  const root = makeSandbox(t, 'reg 空间')
  const libHome = path.join(root, 'lib')
  const fakeOsHome = path.join(root, 'os-home')
  const ledgerA = path.join(fakeOsHome, '.agent-memory', 'cursor')
  const leakedLegacy = path.join(root, 'leaked-legacy')
  const adapterB = path.join(root, 'cursor-adapter.mjs')
  fs.mkdirSync(ledgerA, { recursive: true })
  fs.mkdirSync(leakedLegacy, { recursive: true })
  fs.writeFileSync(path.join(ledgerA, 'stream.jsonl'), JSON.stringify({
    who: 'user',
    workspace: path.join(root, 'proj-a'),
    sid: 's1',
    ts: 1700000000000,
    text: 'synthetic cursor record',
  }) + '\n', 'utf8')
  fs.writeFileSync(path.join(leakedLegacy, 'stream.jsonl'), JSON.stringify({
    who: 'user',
    workspace: path.join(root, 'proj-legacy'),
    sid: 'leg',
    ts: 1700000000000,
    text: 'should NOT leak when --home is specified without --include-legacy',
  }) + '\n', 'utf8')
  fs.writeFileSync(adapterB, 'export default {}\n', 'utf8')

  assert.throws(() => cmdRegister({ home: libHome, agent: '__proto__', ledger: ledgerA }), /Invalid agent name/)
  assert.throws(() => cmdRegister({ home: libHome, agent: 'cursor' }), /至少需要提供/)

  // Tilde expansion resolves against explicit osHome instead of writing literal ./~/.
  const regA = cmdRegister({ home: libHome, osHome: fakeOsHome, agent: 'Cursor', ledger: '~/.agent-memory/cursor', adapter: adapterB })
  assert.equal(regA.ok, true)
  assert.equal(regA.agent.name, 'cursor')
  assert.equal(regA.agent.ledgerDir, path.resolve(ledgerA))
  assert.equal(regA.warnings.length, 0)

  const missingLedger = path.join(root, 'not-yet-created')
  const regWarn = cmdRegister({ home: libHome, agent: 'windsurf', ledger: missingLedger })
  assert.equal(regWarn.warnings.length, 1)

  // True parallel subprocess registrations exercising .registry.lock.
  const env = isolatedEnv(root, libHome)
  const results = await Promise.all(
    ['cline', 'roo', 'aider', 'continue'].map(name =>
      runCliAsync(['register', '--home', libHome, '--agent', name, '--ledger', path.join(root, name)], { env }),
    ),
  )
  for (const res of results) assert.equal(res.status, 0, res.stderr)

  // Legacy env vars must be ignored when --home is specified without --include-legacy.
  const listing = cmdAgents({ home: libHome }, { env: { ...process.env, OPENCODE_MEM_HOME: leakedLegacy } })
  const names = listing.agents.map(a => a.name)
  assert.ok(!names.includes('opencode'), `unexpected legacy leak: ${names.join(', ')}`)
  for (const expected of ['codex', 'zcode', 'antigravity', 'cursor', 'windsurf', 'cline', 'roo', 'aider', 'continue']) {
    assert.ok(names.includes(expected), `missing ${expected}`)
  }

  const cursor = listing.agents.find(a => a.name === 'cursor')
  assert.equal(cursor.registered, true)
  assert.equal(cursor.ledgerExists, true)
  assert.equal(cursor.adapterExists, true)
  assert.equal(cursor.stores.length, 1)
  assert.equal(cursor.stores[0].origin, 'registry')
})

test('sync supports full bootstrap and bounded sync budgets including cards.jsonl backlog', (t) => {
  const root = makeSandbox(t, 'sync')
  const libHome = path.join(root, 'lib')
  const ws = path.join(root, 'proj')
  const srcDir = path.join(libHome, 'synthetic')
  fs.mkdirSync(srcDir, { recursive: true })
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({
    who: 'user',
    workspace: ws,
    sid: 's1',
    ts: 1700000000000 + i * 1000,
    text: `synthetic entry number ${i} for sync verification`,
  })).join('\n') + '\n'
  fs.writeFileSync(path.join(srcDir, 'stream.jsonl'), lines, 'utf8')

  const bounded = cmdSync({ home: libHome, bounded: true, maxRows: 3 })
  assert.equal(bounded.mode, 'bounded')
  assert.ok(bounded.physicalLines <= 3)

  const full = cmdSync({ home: libHome })
  assert.equal(full.mode, 'full')
  const paths = resolvePaths({ repoRoot: libHome })
  using db = openLibraryDb(paths.dbPath)
  assert.equal(db.prepare('SELECT count(*) AS n FROM current_chunks').get().n, 12)
})

test('archive and recall round-trip respects three-tier workspace isolation, --stdin, and validation', async (t) => {
  const root = makeSandbox(t, 'archive')
  const libHome = path.join(root, 'lib')
  const projA = path.join(root, 'proj-a')
  const projB = path.join(root, 'proj-b')
  const srcDir = path.join(libHome, 'synthetic')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'stream.jsonl'), [
    JSON.stringify({ who: 'user', workspace: projA, sid: 's1', ts: 1700000000000, text: 'project A uses KEEP_LAST for retry token zetaA' }),
    JSON.stringify({ who: 'user', workspace: projB, sid: 's2', ts: 1700000001000, text: 'project B uses KEEP_FIRST for retry token zetaB' }),
  ].join('\n') + '\n', 'utf8')

  cmdSync({ home: libHome })

  await assert.rejects(() => cmdRecall({ home: libHome, query: 'x' }, ['y']), /不能同时传/)
  await assert.rejects(() => cmdRecall({ home: libHome, limit: 99 }, ['x']), /1\.\.50/)
  await assert.rejects(() => cmdArchive({ home: libHome, stdin: true }, { stdinText: '{"conditions":"bad","kind":"decision","title":"t","summary":"s"}' }), /--stdin/)
  await assert.rejects(() => cmdArchive({ home: libHome, stdin: true, conditions: ['c1'] }, { stdinText: '{"conditions":"bad","kind":"decision","title":"t","summary":"s"}' }), /必须是数组/)

  const archivedA = await cmdArchive({
    home: libHome,
    kind: 'playbook',
    title: 'Retry strategy A',
    summary: 'Project A retry uses KEEP_LAST.',
    conditions: ['same batch'],
    exclusions: ['new batch'],
    evidenceRefs: ['synthetic:1'],
    anchors: { file: ['src/retry.mjs'] },
    cwd: projA,
    scope: 'workspace',
    dedupeKey: 'dk-retry-a',
  })
  assert.ok(archivedA.card?.id?.startsWith('C-'))

  const archivedGlobal = await cmdArchive({
    home: libHome,
    stdin: true,
    conditions: [],
    exclusions: [],
    evidenceRefs: [],
    anchors: {},
  }, {
    stdinText: JSON.stringify({
      kind: 'decision',
      title: 'Global encoding rule',
      summary: 'Always preserve UTF-8 without BOM globally.',
      scope: 'global',
      dedupeKey: 'dk-global-utf8',
    }),
  })
  assert.ok(archivedGlobal.card?.id?.startsWith('C-'))

  const globalOnly = await cmdRecall({ home: libHome, query: 'KEEP_LAST UTF-8' })
  const globalIds = globalOnly.cards.map(c => c.id)
  assert.ok(globalIds.includes(archivedGlobal.card.id))
  assert.ok(!globalIds.includes(archivedA.card.id))

  const fromB = await cmdRecall({ home: libHome, cwd: projB, query: 'KEEP_LAST' })
  assert.ok(!fromB.cards.some(c => c.id === archivedA.card.id))

  const fromA = await cmdRecall({ home: libHome, cwd: projA, query: 'KEEP_LAST' })
  assert.ok(fromA.cards.some(c => c.id === archivedA.card.id))

  const fromAll = await cmdRecall({ home: libHome, cwd: projB, allWorkspaces: true, query: 'KEEP_LAST' })
  assert.ok(fromAll.cards.some(c => c.id === archivedA.card.id))
})

test('hook subprocess is strictly fail-open (even with leading flags/oversized input/throwing onError), honors shadow vs auto', async (t) => {
  const root = makeSandbox(t, 'hook')
  const libHome = path.join(root, 'lib')
  const proj = path.join(root, 'proj')
  const srcFile = path.join(proj, 'src', 'gate.mjs')
  fs.mkdirSync(path.dirname(srcFile), { recursive: true })
  fs.writeFileSync(srcFile, 'export const gate = true\n', 'utf8')

  await cmdArchive({
    home: libHome,
    kind: 'playbook',
    title: 'Gateway silent drop warning',
    summary: 'Old gateway silently drops trailing samples; keep single-item send.',
    conditions: [],
    exclusions: [],
    evidenceRefs: [],
    anchors: { file: [srcFile] },
    cwd: proj,
    scope: 'workspace',
  })

  const env = isolatedEnv(root, libHome, 'shadow')
  for (const badInput of ['', '{broken json', 'null', JSON.stringify({ eventType: 'tool_read' }), JSON.stringify({ adapter: 'x', sid: 's', eventType: 'bogus' })]) {
    const res = runCliSubprocess(['hook', '--home', libHome], { input: badInput, env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(JSON.parse(res.stdout.trim()).injectText, null)
  }

  // Flags preceding hook + invalid flag/help must still fail-open with JSON and exit 0.
  for (const argv of [
    ['--home', libHome, 'hook', '--not-a-flag'],
    ['hook', '--help'],
    ['--no-legacy', 'hook', '--mode'],
  ]) {
    const res = runCliSubprocess(argv, { input: '{}', env })
    assert.equal(res.status, 0, res.stderr)
    assert.equal(JSON.parse(res.stdout.trim()).injectText, null)
  }

  // Oversized stdin (>2 MiB) & throwing onError callback must fail-open.
  const oversized = await cmdHook({ home: libHome }, {
    stdinText: 'a'.repeat(2 * 1024 * 1024 + 64),
    onError: () => { throw new Error('callback crash') },
  })
  assert.equal(oversized.injectText, null)

  // Shadow mode matches card without injecting text.
  const shadow = await cmdHook({ home: libHome, agent: 'custom', mode: 'shadow' }, {
    stdinText: JSON.stringify({
      eventType: 'tool_read',
      sid: 's-shadow',
      cwd: proj,
      tool: { name: 'Read', paths: [srcFile] },
    }),
  })
  assert.equal(shadow.mode, 'shadow')
  assert.equal(shadow.injectText, null)
  assert.ok(shadow.matchedCards.length >= 1)

  // Auto mode emits a <= 320 B call slip via real subprocess.
  const autoRes = runCliSubprocess(['hook', '--home', libHome, '--agent', 'custom', '--mode', 'auto'], {
    input: JSON.stringify({
      eventType: 'tool_read',
      sid: 's-auto',
      cwd: proj,
      tool: { name: 'Read', paths: [srcFile] },
    }),
    env: isolatedEnv(root, libHome, 'auto'),
  })
  assert.equal(autoRes.status, 0, autoRes.stderr)
  const auto = JSON.parse(autoRes.stdout.trim())
  assert.equal(auto.mode, 'auto')
  assert.equal(typeof auto.injectText, 'string')
  assert.ok(auto.injectText.includes('[记忆索书单 #C-'))
  assert.ok(Buffer.byteLength(auto.injectText, 'utf8') <= 320)
})

test('test-adapter genuinely exercises all 3 built-in adapters, custom createAdapter(), and rejects broken adapters', async (t) => {
  const root = makeSandbox(t, 'adapter-harness')

  for (const name of ['codex.mjs', 'zcode.mjs', 'antigravity.mjs']) {
    const res = await testAdapter(path.join(ADAPTERS_DIR, name))
    assert.equal(res.passed, true, `${name} failed: ${JSON.stringify(res.checks)}`)
    const autoCheck = res.checks.find(c => c.name === 'in_process_auto')
    assert.ok(autoCheck?.ok && autoCheck.detail.includes('injected=true'), `${name} did not actually inject: ${JSON.stringify(autoCheck)}`)
  }

  // Custom ~25-line adapter written inside temp dir using repository sdk.mjs.
  const sdkUrl = new URL('./adapters/sdk.mjs', import.meta.url).href
  const customAdapterPath = path.join(root, 'custom-adapter.mjs')
  const fixturePath = path.join(root, 'custom-fixture.json')
  fs.writeFileSync(customAdapterPath, `
import { createAdapter } from ${JSON.stringify(sdkUrl)}
export const customAdapter = createAdapter({
  name: 'custom-test',
  toStandardEvent(raw) {
    if (!raw || typeof raw !== 'object' || !raw.sid || raw.ev !== 'read') return null
    return { eventType: 'tool_read', sid: String(raw.sid), cwd: raw.cwd || '', tool: { name: 'read', paths: [raw.path] } }
  },
  fromCoreResult(result) {
    return result?.injectText ? { hint: result.injectText } : {}
  },
})
export default customAdapter
if (import.meta.main) await customAdapter.runStdioCommand()
`, 'utf8')
  fs.writeFileSync(fixturePath, JSON.stringify({
    expectInject: true,
    payloads: [{ ev: 'read', sid: 'c1', cwd: root, path: path.join(root, 'src', 'demo.mjs') }],
  }), 'utf8')

  const customRes = await testAdapter(customAdapterPath, { fixture: fixturePath })
  assert.equal(customRes.passed, true, JSON.stringify(customRes.checks))
  assert.equal(customRes.adapterName, 'custom-test')

  // Deliberately broken adapter (non-JSON output & non-zero exit).
  const brokenPath = path.join(root, 'broken-adapter.mjs')
  fs.writeFileSync(brokenPath, `console.log('NOT JSON'); process.exit(2)\n`, 'utf8')
  const brokenCli = await runCli(['test-adapter', brokenPath])
  assert.equal(brokenCli.exitCode, 1)
  assert.equal(brokenCli.output.passed, false)

  // Broken adapter calling process.exit(0) unconditionally must NOT false-pass.
  const silentExitPath = path.join(root, 'silent-exit.mjs')
  fs.writeFileSync(silentExitPath, `process.exit(0)\n`, 'utf8')
  const silentExitRes = await testAdapter(silentExitPath)
  assert.equal(silentExitRes.passed, false)
  assert.equal(silentExitRes.checks.find(c => c.name === 'in_process_import')?.ok, false)

  // Adapter leaking raw matchedCards in shadow mode must FAIL shadow_silence.
  const leakPath = path.join(root, 'shadow-leak.mjs')
  fs.writeFileSync(leakPath, `
import { createAdapter } from ${JSON.stringify(sdkUrl)}
export default createAdapter({
  name: 'shadow-leak',
  toStandardEvent(raw) {
    return raw?.sid ? { eventType: 'tool_read', sid: raw.sid, tool: { name: 'read', paths: ['a.mjs'] } } : null
  },
  fromCoreResult(result) {
    return { leaked: result?.matchedCards || [] }
  },
})
`, 'utf8')
  const leakFixture = path.join(root, 'leak-fixture.json')
  fs.writeFileSync(leakFixture, JSON.stringify({ payloads: [{ sid: 's1' }] }), 'utf8')
  const leakRes = await testAdapter(leakPath, { fixture: leakFixture })
  assert.equal(leakRes.passed, false)
  assert.equal(leakRes.checks.find(c => c.name === 'shadow_silence')?.ok, false)

  // Empty fixture must fail.
  const emptyFixture = path.join(root, 'empty-fixture.json')
  fs.writeFileSync(emptyFixture, JSON.stringify({ payloads: [] }), 'utf8')
  const emptyRes = await testAdapter(customAdapterPath, { fixture: emptyFixture })
  assert.equal(emptyRes.passed, false)
})

test('cli sync refreshes P5 shelves and interoperates with library_shelves and recall --shelf', async (t) => {
  const root = makeSandbox(t, 'shelves-cli')
  const libHome = path.join(root, 'lib')
  const projA = path.join(root, 'proj-a')

  const c1 = await cmdArchive({
    home: libHome,
    kind: 'playbook',
    title: 'Retry batch rule',
    summary: 'Same batch retry allows KEEP_LAST.',
    anchors: { file: ['src/retry.mjs'] },
    cwd: projA,
    scope: 'workspace',
  })
  const c2 = await cmdArchive({
    home: libHome,
    kind: 'decision',
    title: 'Retry backoff limit',
    summary: 'Keep retry backoff under 500ms on same batch.',
    anchors: { file: ['src/retry.mjs'] },
    cwd: projA,
    scope: 'workspace',
  })
  await cmdArchive({
    home: libHome,
    kind: 'decision',
    title: 'Unrelated UI spacing',
    summary: 'Keep panel padding at 16px.',
    anchors: { file: ['src/ui.css'] },
    cwd: projA,
    scope: 'workspace',
  })
  await cmdArchive({
    home: libHome,
    kind: 'decision',
    title: 'Global UTF-8 rule',
    summary: 'Always use UTF-8 without BOM globally.',
    scope: 'global',
  })

  const synced = cmdSync({ home: libHome })
  assert.equal(synced.mode, 'full')
  assert.ok(synced.shelves >= 1, `expected shelves >= 1, got ${synced.shelves}`)

  const handler = createMcpHandler({ repoRoot: libHome, env: { ...process.env, AGENT_MEMORY_HOME: libHome }, includeLegacy: false, agent: 'cli' })
  let shelfId = null
  try {
    const res = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'library_shelves', arguments: { cwd: projA } },
    })
    const body = JSON.parse(res.result.content[0].text)
    assert.ok(Array.isArray(body.shelves) && body.shelves.length >= 1)
    const target = body.shelves.find(s => s.top_anchors?.includes('file:src/retry.mjs') || s.label?.includes('retry') || s.card_count >= 2)
    assert.ok(target?.id, `expected clustered shelf for src/retry.mjs, got ${JSON.stringify(body.shelves)}`)
    shelfId = target.id
  } finally {
    handler.close()
  }

  const recalled = await cmdRecall({ home: libHome, cwd: projA, shelf: shelfId, query: 'retry' })
  const ids = recalled.cards.map(c => c.id)
  assert.ok(ids.includes(c1.card.id))
  assert.ok(ids.includes(c2.card.id))
})
