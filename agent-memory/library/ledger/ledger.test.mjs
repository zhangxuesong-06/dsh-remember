import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { loadConfig, resolvePaths, workspaceInfo } from '../config.mjs'
import { discoverSources, loadRegistry, registerAgent } from './sources.mjs'
import { normalizeRecord, parseRef, readByRef, readIncremental, refOf } from './reader.mjs'
import { appendCardEvent, readCardEvents } from './cards-log.mjs'
import { pause, withOwnerLock } from './lock.mjs'

function makeTempDir(t, prefix = 'mem-lib-task1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function writeJsonl(filePath, lines, eol = '\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const text = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(eol) + eol
  fs.writeFileSync(filePath, text, 'utf8')
}

// ============================================================================
// 1. config.mjs
// ============================================================================

test('config.resolvePaths respects explicit repoRoot > env.AGENT_MEMORY_HOME > home', (t) => {
  const tmp = makeTempDir(t)
  const explicit = path.join(tmp, 'explicit-repo')
  const fromEnv = path.join(tmp, 'env-repo')
  const fakeHome = path.join(tmp, 'fake-home')

  const p1 = resolvePaths({ repoRoot: explicit, env: { AGENT_MEMORY_HOME: fromEnv }, home: fakeHome })
  assert.equal(p1.repoRoot, path.resolve(explicit))
  assert.equal(p1.libraryDir, path.join(path.resolve(explicit), 'library'))
  assert.equal(p1.dbPath, path.join(path.resolve(explicit), 'library', 'library.sqlite'))
  assert.equal(p1.cardsLogPath, path.join(path.resolve(explicit), 'library', 'cards.jsonl'))
  assert.equal(p1.registryPath, path.join(path.resolve(explicit), 'library', 'registry.json'))
  assert.equal(p1.configPath, path.join(path.resolve(explicit), 'library', 'config.json'))

  const p2 = resolvePaths({ env: { AGENT_MEMORY_HOME: fromEnv }, home: fakeHome })
  assert.equal(p2.repoRoot, path.resolve(fromEnv))

  const p3 = resolvePaths({ env: {}, home: fakeHome })
  assert.equal(p3.repoRoot, path.resolve(path.join(fakeHome, '.agent-memory')))

  // Empty/whitespace explicit repoRoot falls back cleanly
  const p4 = resolvePaths({ repoRoot: '   ', env: { AGENT_MEMORY_HOME: fromEnv }, home: fakeHome })
  assert.equal(p4.repoRoot, path.resolve(fromEnv))
})

test('config.loadConfig enforces env > config.json > defaults and safe fallbacks', (t) => {
  const tmp = makeTempDir(t)
  const repoRoot = path.join(tmp, 'repo')

  // Defaults when config.json is absent
  const def = loadConfig({ repoRoot, env: {} })
  assert.deepEqual(def, {
    mode: 'shadow',
    onnxModelDir: null,
    maxSlipsPerTurn: 2,
    maxSlipBytes: 320,
    dedupeWindowMs: 60000,
    hookBusyTimeoutMs: 0,
    writeBusyTimeoutMs: 1500,
    busyTimeoutMs: 1500,
    stopSyncBudgetMs: 120,
    stopSyncMaxRows: 200,
    syncBatchLimit: 200,
    stopSyncMaxBytes: 262144,
  })

  // config.json values
  const { configPath } = resolvePaths({ repoRoot, env: {} })
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mode: 'auto',
      onnxModelDir: '/models/q8',
      maxSlipsPerTurn: 4,
      maxSlipBytes: 280,
      dedupeWindowMs: 0,
      busyTimeoutMs: 2500,
      syncBatchLimit: 500,
    }),
    'utf8',
  )

  const fromFile = loadConfig({ repoRoot, env: {} })
  assert.equal(fromFile.mode, 'auto')
  assert.equal(fromFile.onnxModelDir, '/models/q8')
  assert.equal(fromFile.maxSlipsPerTurn, 4)
  assert.equal(fromFile.maxSlipBytes, 280)
  assert.equal(fromFile.dedupeWindowMs, 0)
  assert.equal(fromFile.busyTimeoutMs, 2500)
  assert.equal(fromFile.syncBatchLimit, 500)

  // env overrides config.json
  const fromEnv = loadConfig({
    repoRoot,
    env: {
      AGENT_MEMORY_INJECT_MODE: 'off',
      AGENT_MEMORY_ONNX_MODEL_DIR: 'E:/onnx/local',
    },
  })
  assert.equal(fromEnv.mode, 'off')
  assert.equal(fromEnv.onnxModelDir, 'E:/onnx/local')

  // Programmatic null in env disables onnxModelDir rather than stringifying to 'null'
  const nullEnvOnnx = loadConfig({
    repoRoot,
    env: { AGENT_MEMORY_ONNX_MODEL_DIR: null },
  })
  assert.equal(nullEnvOnnx.onnxModelDir, null)

  // Invalid mode in env falls back to 'shadow' (does not leak 'auto' from file)
  const invalidEnvMode = loadConfig({
    repoRoot,
    env: { AGENT_MEMORY_INJECT_MODE: 'invalid-mode' },
  })
  assert.equal(invalidEnvMode.mode, 'shadow')

  // Invalid numeric/mode values in config.json fall back safely
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mode: 'bogus',
      maxSlipsPerTurn: 0,
      maxSlipBytes: -10,
      dedupeWindowMs: -1,
      busyTimeoutMs: 1.5,
      syncBatchLimit: 'not-a-number',
    }),
    'utf8',
  )
  const fallback = loadConfig({ repoRoot, env: {} })
  assert.deepEqual(fallback, def)

  // Corrupt JSON file is safely ignored
  fs.writeFileSync(configPath, '{broken json', 'utf8')
  assert.deepEqual(loadConfig({ repoRoot, env: {} }), def)
})

test('config.workspaceInfo normalizes Windows/POSIX paths and non-path slugs consistently', () => {
  const win = workspaceInfo('E:\\记忆')
  const posix = workspaceInfo('e:/记忆/')
  assert.equal(win.workspace, 'E:\\记忆')
  assert.equal(posix.workspace, 'e:/记忆/')
  assert.equal(win.wsName, '记忆')
  assert.equal(posix.wsName, '记忆')
  assert.match(win.wsHash, /^[0-9a-f]{16}$/)
  assert.equal(win.wsHash, posix.wsHash)

  const unixAbs = workspaceInfo('/Users/Alice/My-Proj/')
  assert.equal(unixAbs.wsName, 'my-proj')
  assert.match(unixAbs.wsHash, /^[0-9a-f]{16}$/)

  const rootWin = workspaceInfo('C:\\')
  const rootWinSlash = workspaceInfo('c:/')
  assert.equal(rootWin.wsHash, rootWinSlash.wsHash)
  assert.match(rootWin.wsHash, /^[0-9a-f]{16}$/)

  const rootPosix = workspaceInfo('/')
  assert.equal(rootPosix.workspace, '/')
  assert.equal(rootPosix.wsName, '')
  assert.match(rootPosix.wsHash, /^[0-9a-f]{16}$/)

  const slugCn = workspaceInfo('记忆')
  assert.deepEqual(slugCn, { workspace: '记忆', wsHash: '', wsName: '记忆' })

  const slugAscii = workspaceInfo('DSH-Proj/')
  assert.deepEqual(slugAscii, { workspace: 'DSH-Proj/', wsHash: '', wsName: 'dsh-proj' })

  assert.deepEqual(workspaceInfo(''), { workspace: '', wsHash: '', wsName: '' })
  assert.deepEqual(workspaceInfo('   '), { workspace: '', wsHash: '', wsName: '' })
})

// ============================================================================
// 2. ledger/sources.mjs (Review Focus #5 + Isolation)
// ============================================================================

test('sources.loadRegistry and registerAgent validate names, persist atomically, and survive corruption', (t) => {
  const tmp = makeTempDir(t)
  const registryPath = path.join(tmp, 'library', 'registry.json')

  assert.deepEqual(loadRegistry(registryPath), { version: 1, agents: {} })

  const r1 = registerAgent(registryPath, {
    name: 'Ext-Bot',
    ledgerDir: path.join(tmp, 'ext-bot-ledger'),
    adapterPath: path.join(tmp, 'ext-bot-adapter.mjs'),
  })
  assert.equal(r1.version, 1)
  assert.equal(r1.agents['ext-bot'].name, 'ext-bot')
  assert.ok(r1.agents['ext-bot'].registeredAt)

  const r2 = registerAgent(registryPath, {
    name: 'second_agent.v2',
    ledgerDir: path.join(tmp, 'second-ledger'),
  })
  assert.ok(r2.agents['ext-bot'], 'preserves existing registered agent')
  assert.ok(r2.agents['second_agent.v2'])

  const loaded = loadRegistry(registryPath)
  assert.deepEqual(Object.keys(loaded.agents).sort(), ['ext-bot', 'second_agent.v2'])

  // Invalid identifiers rejected
  for (const badName of ['', '  ', '../escape', '_bad', 'has space', 'a/b']) {
    assert.throws(() => registerAgent(registryPath, { name: badName }))
  }

  // Corrupt registry JSON never throws
  fs.writeFileSync(registryPath, '{not valid json', 'utf8')
  assert.deepEqual(loadRegistry(registryPath), { version: 1, agents: {} })

  // Hand-edited registry with invalid/prototype-polluting keys skips unsafe entries safely
  fs.writeFileSync(
    registryPath,
    '{"version":1,"agents":{"__proto__":{"name":"__proto__","ledgerDir":"/evil"},"constructor":{"name":"constructor","ledgerDir":"/evil2"},"bad:colon":{"name":"bad:colon","ledgerDir":"/evil3"},"../escape":{"ledgerDir":"/evil4"},"Good-Agent":{"name":"Good-Agent","ledgerDir":"/ok"}}}',
    'utf8',
  )
  const sanitized = loadRegistry(registryPath)
  assert.deepEqual(Object.keys(sanitized.agents), ['good-agent'])
  assert.equal(sanitized.agents['good-agent'].ledgerDir, '/ok')
  assert.equal(({}).ledgerDir, undefined)
})

test('sources.discoverSources dynamically discovers agents, dsh, cards, registry, isolates from OS home, and skips broken registry paths', (t) => {
  const tmp = makeTempDir(t)
  const repoRoot = path.join(tmp, 'repo')
  const extValidDir = path.join(tmp, 'external-valid')
  const extMissingDir = path.join(tmp, 'external-missing-does-not-exist')
  const extFileInsteadOfDir = path.join(tmp, 'not-a-dir.txt')
  fs.writeFileSync(extFileInsteadOfDir, 'plain file', 'utf8')

  // Populate dynamic auto sources, dsh flattened sources, cards.jsonl, and external registered source
  writeJsonl(path.join(repoRoot, 'antigravity', 'stream.jsonl'), [{ who: 'user', text: 'hi', ts: 1 }])
  writeJsonl(path.join(repoRoot, 'custom-bot', 'stream.jsonl'), [{ who: 'user', text: 'custom', ts: 2 }])
  writeJsonl(path.join(repoRoot, 'custom-bot', 'tools.jsonl'), [{ who: 'tool', tool: 'Bash', command: 'echo 1', ts: 3 }])
  writeJsonl(path.join(repoRoot, 'dsh', 'proj-a', 'stream.jsonl'), [{ who: 'he', text: 'dsh ws', ts: 4 }])
  writeJsonl(path.join(repoRoot, 'dsh', 'proj-a', 'tools.jsonl'), [{ who: 'act', tool: 'Read', ts: 5 }])
  writeJsonl(path.join(repoRoot, 'dsh', 'stream.jsonl'), [{ who: 'he', text: 'dsh root', ts: 6 }])
  writeJsonl(path.join(repoRoot, 'library', 'cards.jsonl'), [
    { v: 1, op: 'create', cardId: 'C-11111111', ts: 7, payload: { title: 't' } },
  ])
  writeJsonl(path.join(extValidDir, 'stream.jsonl'), [{ who: 'user', text: 'external', ts: 8 }])

  const { registryPath } = resolvePaths({ repoRoot, env: {} })
  registerAgent(registryPath, { name: 'ext-valid', ledgerDir: extValidDir })
  registerAgent(registryPath, { name: 'ext-broken-missing', ledgerDir: extMissingDir })
  registerAgent(registryPath, { name: 'ext-broken-file', ledgerDir: extFileInsteadOfDir })
  // Duplicate pointing to an already auto-discovered directory
  registerAgent(registryPath, { name: 'custom-bot-dup', ledgerDir: path.join(repoRoot, 'custom-bot') })

  const found = discoverSources({ repoRoot, env: {} })

  // Deterministic sort by storeKey
  const keys = found.map((s) => s.storeKey)
  assert.deepEqual(keys, [...keys].sort())

  const byKey = new Map(found.map((s) => [s.storeKey, s]))
  assert.equal(byKey.get('antigravity:stream')?.origin, 'auto')
  assert.equal(byKey.get('custom-bot:stream')?.origin, 'auto')
  assert.equal(byKey.get('custom-bot:tools')?.origin, 'auto')
  assert.equal(byKey.get('dsh:proj-a:stream')?.origin, 'dsh')
  assert.equal(byKey.get('dsh:proj-a:stream')?.workspace, 'proj-a')
  assert.equal(byKey.get('dsh:proj-a:tools')?.origin, 'dsh')
  assert.equal(byKey.get('dsh:stream')?.origin, 'dsh')
  assert.equal(byKey.get('library:cards')?.origin, 'library')
  assert.equal(byKey.get('library:cards')?.kind, 'cards')
  assert.equal(byKey.get('ext-valid:stream')?.origin, 'registry')

  // Broken external registry entries are silently skipped
  assert.equal(byKey.has('ext-broken-missing:stream'), false)
  assert.equal(byKey.has('ext-broken-file:stream'), false)
  // Duplicate filePath deduplicated (auto wins over registry duplicate)
  assert.equal(byKey.has('custom-bot-dup:stream'), false)

  // Critical isolation: NO file outside our temp dir (never leaks real OS home!)
  const resolvedTmp = path.resolve(tmp).toLowerCase()
  for (const entry of found) {
    assert.ok(
      path.resolve(entry.filePath).toLowerCase().startsWith(resolvedTmp),
      `Leaked path outside isolated temp dir: ${entry.filePath}`,
    )
  }

  // Also check env.AGENT_MEMORY_HOME isolation (without opts.repoRoot)
  const foundViaEnv = discoverSources({ env: { AGENT_MEMORY_HOME: repoRoot } })
  assert.deepEqual(foundViaEnv.map((s) => s.storeKey), keys)
  for (const entry of foundViaEnv) {
    assert.ok(path.resolve(entry.filePath).toLowerCase().startsWith(resolvedTmp))
  }
})

test('sources.discoverSources supports explicit legacy env and isolated fake home while honoring includeLegacy:false', (t) => {
  const tmp = makeTempDir(t)
  const repoRoot = path.join(tmp, 'repo')
  const fakeHome = path.join(tmp, 'home')
  const legacyOpencodeEnv = path.join(tmp, 'legacy-oc-env')

  writeJsonl(path.join(repoRoot, 'zcode', 'stream.jsonl'), [{ who: 'he', text: 'z', ts: 1 }])
  writeJsonl(path.join(legacyOpencodeEnv, 'stream.jsonl'), [{ who: 'user', text: 'oc env', ts: 2 }])
  writeJsonl(path.join(fakeHome, '.workbuddy', 'mem', 'stream.jsonl'), [{ who: 'user', text: 'wb home', ts: 3 }])
  writeJsonl(path.join(fakeHome, '.dsh', 'dsh-memory', 'legacy-ws', 'stream.jsonl'), [{ who: 'he', text: 'dsh home', ts: 4 }])

  // Explicit legacy env var is picked up even with explicit repoRoot
  const legacyDshHome = path.join(tmp, 'legacy-dsh-home')
  const legacyZcodeEnv = path.join(tmp, 'legacy-zcode-env')
  writeJsonl(path.join(legacyDshHome, 'dsh-memory', 'env-ws', 'stream.jsonl'), [{ who: 'he', text: 'dsh env', ts: 5 }])
  writeJsonl(path.join(legacyZcodeEnv, 'stream.jsonl'), [{ who: 'he', text: 'zcode env dup', ts: 6 }])
  const withEnv = discoverSources({
    repoRoot,
    env: {
      OPENCODE_MEM_HOME: legacyOpencodeEnv,
      DSH_HOME: legacyDshHome,
      ZCODE_MEM_HOME: legacyZcodeEnv,
    },
  })
  assert.equal(withEnv.find((s) => s.storeKey === 'opencode:stream')?.origin, 'legacy')
  assert.equal(withEnv.find((s) => s.storeKey === 'dsh:env-ws:stream')?.origin, 'legacy')
  assert.equal(withEnv.find((s) => s.storeKey === 'workbuddy:stream'), undefined)
  // Auto source in repoRoot wins over legacy on same storeKey (no duplicate storeKey)
  assert.equal(withEnv.filter((s) => s.storeKey === 'zcode:stream').length, 1)
  assert.equal(withEnv.find((s) => s.storeKey === 'zcode:stream')?.origin, 'auto')

  // Explicit isolated home scans fakeHome legacy dirs
  const withHome = discoverSources({ repoRoot, home: fakeHome, env: {} })
  assert.equal(withHome.find((s) => s.storeKey === 'workbuddy:stream')?.origin, 'legacy')
  assert.equal(withHome.find((s) => s.storeKey === 'dsh:legacy-ws:stream')?.origin, 'legacy')

  // includeLegacy: false skips ALL legacy (both env and home)
  const noLegacy = discoverSources({
    repoRoot,
    home: fakeHome,
    env: { OPENCODE_MEM_HOME: legacyOpencodeEnv },
    includeLegacy: false,
  })
  assert.deepEqual(noLegacy.map((s) => s.storeKey), ['zcode:stream'])
})

// ============================================================================
// 3. ledger/reader.mjs (Review Focus #1)
// ============================================================================

test('reader.refOf and parseRef round-trip all supported ref formats and reject invalid refs', () => {
  const cases = [
    { input: { source: 'opencode', line: 5 }, ref: 'opencode:5', parsed: { source: 'opencode', workspace: null, kind: 'stream', line: 5 } },
    { input: { source: 'custom-bot', workspace: 'ignored-for-non-dsh', kind: 'stream', line: 12 }, ref: 'custom-bot:12', parsed: { source: 'custom-bot', workspace: null, kind: 'stream', line: 12 } },
    { input: { source: 'dsh', workspace: 'ws1', kind: 'stream', line: 9 }, ref: 'dsh:ws1:9', parsed: { source: 'dsh', workspace: 'ws1', kind: 'stream', line: 9 } },
    { input: { source: 'dsh', workspace: '', kind: 'stream', line: 7 }, ref: 'dsh:7', parsed: { source: 'dsh', workspace: null, kind: 'stream', line: 7 } },
    { input: { source: 'codex', kind: 'tools', line: 3 }, ref: 'codex:tools:3', parsed: { source: 'codex', workspace: null, kind: 'tools', line: 3 } },
    { input: { source: 'dsh', workspace: 'ws1', kind: 'tools', line: 4 }, ref: 'dsh:ws1:tools:4', parsed: { source: 'dsh', workspace: 'ws1', kind: 'tools', line: 4 } },
    { input: { source: 'library', kind: 'cards', line: 2 }, ref: 'library:cards:2', parsed: { source: 'library', workspace: null, kind: 'cards', line: 2 } },
  ]

  for (const c of cases) {
    assert.equal(refOf(c.input), c.ref)
    assert.deepEqual(parseRef(c.ref), c.parsed)
  }

  for (const bad of ['', '   ', 'opencode', 'opencode:0', 'opencode:-1', 'opencode:abc', 'foo:bar:5', 'a:b:c:d:1', null, undefined]) {
    assert.equal(parseRef(bad), null, `Expected null for invalid ref: ${String(bad)}`)
  }
})

test('reader.readIncremental handles missing file, BOM, CRLF, corrupt middle line, unterminated trailing line, 4 KiB growth, maxRows, and rewrite reset', (t) => {
  const tmp = makeTempDir(t)
  const filePath = path.join(tmp, 'stream.jsonl')

  // Missing file
  const missing = readIncremental(filePath)
  assert.deepEqual(missing, {
    missing: true,
    reset: false,
    fileIdentity: '',
    byteOffset: 0,
    lineCount: 0,
    prefixSha256: '',
    rows: [],
    skipped: 0,
    bytesRead: 0,
    physicalLines: 0,
    hasMore: false,
    budgetExceeded: null,
    oversizedSkipped: 0,
  })

  // Review Focus #1: UTF-8 BOM + CRLF + corrupt line 2 + valid line 3 + unterminated partial line 4
  const initialContent =
    '\uFEFF' +
    JSON.stringify({ who: 'user', text: '第一行中文', ts: 100 }) + '\r\n' +
    '{corrupt json line 2\r\n' +
    JSON.stringify({ who: 'assistant', text: '第三行正常', ts: 200 }) + '\r\n' +
    '{"who":"user","text":"半截未换行'
  fs.writeFileSync(filePath, initialContent, 'utf8')

  const r1 = readIncremental(filePath)
  assert.equal(r1.missing, false)
  assert.equal(r1.reset, false)
  assert.equal(r1.skipped, 1)
  assert.equal(r1.lineCount, 3)
  assert.equal(r1.rows.length, 2)
  assert.equal(r1.rows[0].line, 1)
  assert.equal(r1.rows[0].raw.text, '第一行中文')
  assert.equal(r1.rows[1].line, 3)
  assert.equal(r1.rows[1].raw.text, '第三行正常')
  assert.ok(r1.byteOffset > 0 && r1.byteOffset < Buffer.byteLength(initialContent, 'utf8'))
  assert.match(r1.prefixSha256, /^[0-9a-f]{64}$/)

  // Flush the rest of line 4 + append line 5
  const flushAppend = '完成了","ts":300}\r\n' + JSON.stringify({ who: 'assistant', text: '第五行', ts: 400 }) + '\r\n'
  fs.appendFileSync(filePath, flushAppend, 'utf8')

  const r2 = readIncremental(filePath, r1)
  assert.equal(r2.reset, false)
  assert.equal(r2.skipped, 0)
  assert.equal(r2.lineCount, 5)
  assert.deepEqual(r2.rows.map((x) => x.line), [4, 5])
  assert.equal(r2.rows[0].raw.text, '半截未换行完成了')
  assert.equal(r2.rows[1].raw.text, '第五行')

  // No-op incremental read on unchanged file returns 0 rows and preserves cursor
  const r2Noop = readIncremental(filePath, r2)
  assert.equal(r2Noop.reset, false)
  assert.equal(r2Noop.rows.length, 0)
  assert.equal(r2Noop.byteOffset, r2.byteOffset)
  assert.equal(r2Noop.lineCount, r2.lineCount)
  assert.equal(r2Noop.prefixSha256, r2.prefixSha256)

  // Growth across the 4 KiB boundary (< 4096 -> > 4096) MUST NOT false-reset
  assert.ok(r2.byteOffset < 4096, 'precondition: file starts below 4 KiB')
  const bigBatch = []
  for (let i = 0; i < 40; i++) {
    bigBatch.push(JSON.stringify({ who: 'user', text: `批量扩展行-${i}-${'填充内容'.repeat(25)}`, ts: 500 + i }))
  }
  fs.appendFileSync(filePath, bigBatch.join('\n') + '\n', 'utf8')

  // Also verify maxRows caps cleanly on a newline boundary and resumes seamlessly
  const r3a = readIncremental(filePath, r2, { maxRows: 10 })
  assert.equal(r3a.reset, false)
  assert.equal(r3a.rows.length, 10)
  assert.equal(r3a.rows[0].line, 6)
  assert.equal(r3a.rows[9].line, 15)
  assert.equal(r3a.lineCount, 15)

  const r3b = readIncremental(filePath, r3a)
  assert.equal(r3b.reset, false)
  assert.equal(r3b.rows.length, 30)
  assert.equal(r3b.rows[0].line, 16)
  assert.equal(r3b.rows[29].line, 45)
  assert.equal(r3b.lineCount, 45)
  assert.ok(r3b.byteOffset > 4096, 'file now exceeds 4 KiB')

  // Subsequent append well past 4 KiB stays incremental (reset === false)
  fs.appendFileSync(filePath, JSON.stringify({ who: 'user', text: '超过4K后的追加', ts: 999 }) + '\n', 'utf8')
  const r4 = readIncremental(filePath, r3b)
  assert.equal(r4.reset, false)
  assert.deepEqual(r4.rows.map((x) => x.line), [46])
  assert.equal(r4.rows[0].raw.text, '超过4K后的追加')

  // File rewrite with LARGER size but different prefix triggers reset === true
  const rewritten = []
  for (let i = 0; i < 55; i++) {
    rewritten.push(JSON.stringify({ who: 'user', text: `重写后的新内容-${i}-${'全新数据'.repeat(25)}`, ts: 2000 + i }))
  }
  fs.writeFileSync(filePath, rewritten.join('\n') + '\n', 'utf8')
  const r5 = readIncremental(filePath, r4)
  assert.equal(r5.reset, true)
  assert.equal(r5.rows.length, 55)
  assert.equal(r5.rows[0].line, 1)
  assert.equal(r5.rows[0].raw.text.startsWith('重写后的新内容-0'), true)

  // File truncation triggers reset === true
  fs.writeFileSync(filePath, JSON.stringify({ who: 'user', text: '截断后仅一行', ts: 3000 }) + '\n', 'utf8')
  const r6 = readIncremental(filePath, r5)
  assert.equal(r6.reset, true)
  assert.equal(r6.lineCount, 1)
  assert.deepEqual(r6.rows.map((x) => x.line), [1])
  assert.equal(r6.rows[0].raw.text, '截断后仅一行')

  // Small-file (< 4 KiB) rewrite with larger size also triggers reset === true
  assert.ok(r6.byteOffset < 4096)
  fs.writeFileSync(
    filePath,
    JSON.stringify({ who: 'user', text: '小文件被完全改写且更长了-1', ts: 4000 }) + '\n' +
      JSON.stringify({ who: 'assistant', text: '小文件被完全改写且更长了-2', ts: 4001 }) + '\n',
    'utf8',
  )
  const r7 = readIncremental(filePath, r6)
  assert.equal(r7.reset, true)
  assert.equal(r7.lineCount, 2)
  assert.deepEqual(r7.rows.map((x) => x.line), [1, 2])
  assert.equal(r7.rows[0].raw.text, '小文件被完全改写且更长了-1')

  // Single JSONL line larger than the 64 KiB read chunk boundary
  const bigLineFile = path.join(tmp, 'big-line.jsonl')
  const hugePayload = '超长日志片段-'.repeat(4200) // > 70 KiB UTF-8
  assert.ok(Buffer.byteLength(hugePayload, 'utf8') > 65536)
  writeJsonl(bigLineFile, [
    { who: 'user', text: 'before-big', ts: 1 },
    { who: 'assistant', text: hugePayload, ts: 2 },
    { who: 'user', text: 'after-big', ts: 3 },
  ])
  const rBig = readIncremental(bigLineFile)
  assert.equal(rBig.rows.length, 3)
  assert.deepEqual(rBig.rows.map((x) => x.line), [1, 2, 3])
  assert.equal(rBig.rows[1].raw.text, hugePayload)
  assert.equal(rBig.rows[2].raw.text, 'after-big')
})

test('reader.normalizeRecord maps speaker, kind, workspace, text fallback, and preserves tool/provenance meta', () => {
  const toolRec = normalizeRecord(
    { source: 'zcode', kind: 'stream', workspace: '' },
    42,
    {
      id: 'evt-42',
      who: 'act',
      type: 'tool/result',
      ts: 1735560000000,
      sid: 'sess-1',
      turn: 't-7',
      workspace: 'E:\\记忆',
      tool: 'Bash',
      phase: 'result',
      callId: 'call-99',
      command: 'node --test',
      paths: ['agent-memory/library/config.mjs'],
      exitCode: 1,
      error: 'AssertionError: boom',
      completion: 'failed',
      ordinal: 3,
      pinned: true,
      starred: true,
      source: { type: 'hook.post_tool', callId: 'call-99' },
    },
  )

  assert.equal(toolRec.ref, 'zcode:42')
  assert.equal(toolRec.source, 'zcode')
  assert.equal(toolRec.workspace, 'E:\\记忆')
  assert.equal(toolRec.wsName, '记忆')
  assert.match(toolRec.wsHash, /^[0-9a-f]{16}$/)
  assert.equal(toolRec.sid, 'sess-1')
  assert.equal(toolRec.turnKey, 't-7')
  assert.equal(toolRec.who, 'tool')
  assert.equal(toolRec.kind, 'tool')
  assert.equal(toolRec.ts, 1735560000000)
  assert.equal(toolRec.text, 'AssertionError: boom')
  assert.equal(toolRec.meta.rawType, 'tool/result')
  assert.equal(toolRec.meta.id, 'evt-42')
  assert.equal(toolRec.meta.tool, 'Bash')
  assert.equal(toolRec.meta.phase, 'result')
  assert.equal(toolRec.meta.callId, 'call-99')
  assert.equal(toolRec.meta.command, 'node --test')
  assert.deepEqual(toolRec.meta.paths, ['agent-memory/library/config.mjs'])
  assert.equal(toolRec.meta.exitCode, 1)
  assert.equal(toolRec.meta.error, 'AssertionError: boom')
  assert.equal(toolRec.meta.completion, 'failed')
  assert.equal(toolRec.meta.ordinal, 3)
  assert.equal(toolRec.meta.pinned, true)
  assert.equal(toolRec.meta.starred, true)
  assert.deepEqual(toolRec.meta.sourceMeta, { type: 'hook.post_tool', callId: 'call-99' })

  // Speaker & kind variants
  const ocDecision = normalizeRecord(
    { source: 'opencode', kind: 'stream', workspace: '' },
    7,
    { who: 'he', kind: 'decision', ts: 10, ws: '记忆', summary: '选用 WAL 模式' },
  )
  assert.equal(ocDecision.who, 'user')
  assert.equal(ocDecision.kind, 'decision')
  assert.equal(ocDecision.wsName, '记忆')
  assert.equal(ocDecision.wsHash, '')
  assert.equal(ocDecision.text, '选用 WAL 模式')

  const assistantMsg = normalizeRecord(
    { source: 'dsh', kind: 'stream', workspace: 'proj-a' },
    9,
    { who: 'me', type: 'assistant/message', ts: 20, text: 'done' },
  )
  assert.equal(assistantMsg.ref, 'dsh:proj-a:9')
  assert.equal(assistantMsg.who, 'assistant')
  assert.equal(assistantMsg.kind, 'message')
  assert.equal(assistantMsg.wsName, 'proj-a')

  const cardRec = normalizeRecord(
    { source: 'library', kind: 'cards', workspace: '' },
    2,
    { v: 1, op: 'create', cardId: 'C-abcd1234', ts: 30, payload: { title: 'card title' } },
  )
  assert.equal(cardRec.ref, 'library:cards:2')
  assert.equal(cardRec.who, 'meta')
  assert.equal(cardRec.kind, 'card_log')

  // Empty/whitespace who falls back to role; whitespace-only workspace falls back to sourceDesc.workspace
  const fallbackRec = normalizeRecord(
    { source: 'dsh', kind: 'stream', workspace: 'proj-b' },
    11,
    { who: '   ', role: 'user', workspace: '   ', text: 'fallback check', ts: 40 },
  )
  assert.equal(fallbackRec.who, 'user')
  assert.equal(fallbackRec.workspace, 'proj-b')
  assert.equal(fallbackRec.wsName, 'proj-b')
})

test('reader.readByRef resolves stream, dsh, tools, and library:cards refs accurately', (t) => {
  const tmp = makeTempDir(t)
  const repoRoot = path.join(tmp, 'repo')

  fs.mkdirSync(path.join(repoRoot, 'opencode'), { recursive: true })
  fs.writeFileSync(
    path.join(repoRoot, 'opencode', 'stream.jsonl'),
    '\uFEFF' +
      JSON.stringify({ who: 'user', kind: 'message', ts: 1, text: 'line one' }) + '\r\n' +
      'corrupt line two\r\n' +
      JSON.stringify({ who: 'assistant', kind: 'finding', ts: 3, text: 'line three' }) + '\r\n',
    'utf8',
  )
  writeJsonl(path.join(repoRoot, 'dsh', 'ws1', 'stream.jsonl'), [
    { who: 'he', type: 'user/message', ts: 10, text: 'dsh first' },
    { who: 'me', type: 'assistant/message', ts: 11, text: 'dsh second' },
  ])
  writeJsonl(path.join(repoRoot, 'codex', 'tools.jsonl'), [
    { who: 'tool', tool: 'Bash', command: 'npm test', exitCode: 0, ts: 20 },
  ])
  writeJsonl(path.join(repoRoot, 'dsh', 'ws1', 'tools.jsonl'), [
    { who: 'act', tool: 'Edit', paths: ['a.mjs'], text: 'edited a.mjs', ts: 21 },
  ])
  const { cardsLogPath } = resolvePaths({ repoRoot, env: {} })
  appendCardEvent(cardsLogPath, { op: 'create', cardId: 'C-00000001', ts: 30, payload: { title: 'first card' } })
  appendCardEvent(cardsLogPath, { op: 'supersede', cardId: 'C-00000002', ts: 31, payload: { summary: 'replaces old' } })

  const opts = { repoRoot, env: {} }

  const rOc1 = readByRef('opencode:1', opts)
  assert.equal(rOc1?.text, 'line one')
  assert.equal(rOc1?.who, 'user')

  assert.equal(readByRef('opencode:2', opts), null, 'corrupt line returns null')

  const rOc3 = readByRef('opencode:3', opts)
  assert.equal(rOc3?.ref, 'opencode:3')
  assert.equal(rOc3?.kind, 'finding')
  assert.equal(rOc3?.text, 'line three')

  const rDsh = readByRef('dsh:ws1:2', opts)
  assert.equal(rDsh?.ref, 'dsh:ws1:2')
  assert.equal(rDsh?.workspace, 'ws1')
  assert.equal(rDsh?.text, 'dsh second')

  const rCodexTool = readByRef('codex:tools:1', opts)
  assert.equal(rCodexTool?.ref, 'codex:tools:1')
  assert.equal(rCodexTool?.kind, 'tool')
  assert.equal(rCodexTool?.text, 'npm test')
  assert.equal(rCodexTool?.raw.exitCode, 0)

  const rDshTool = readByRef('dsh:ws1:tools:1', opts)
  assert.equal(rDshTool?.ref, 'dsh:ws1:tools:1')
  assert.equal(rDshTool?.kind, 'tool')
  assert.equal(rDshTool?.text, 'edited a.mjs')

  const rCard = readByRef('library:cards:2', opts)
  assert.equal(rCard?.ref, 'library:cards:2')
  assert.equal(rCard?.kind, 'card_log')
  assert.equal(rCard?.raw.op, 'supersede')
  assert.equal(rCard?.raw.cardId, 'C-00000002')

  assert.equal(readByRef('opencode:999', opts), null)
  assert.equal(readByRef('nonexistent:1', opts), null)
  assert.equal(readByRef('bad-ref', opts), null)
})

// ============================================================================
// 4. ledger/cards-log.mjs
// ============================================================================

test('cards-log.appendCardEvent and readCardEvents are strictly append-only with accurate 1-based refs', (t) => {
  const tmp = makeTempDir(t)
  const cardsLogPath = path.join(tmp, 'library', 'cards.jsonl')

  // Missing file returns []
  assert.deepEqual(readCardEvents(cardsLogPath), [])

  // Validation errors
  assert.throws(() => appendCardEvent(cardsLogPath, { op: 'delete', cardId: 'C-1', payload: {} }))
  assert.throws(() => appendCardEvent(cardsLogPath, { op: 'create', cardId: '', payload: {} }))
  assert.throws(() => appendCardEvent(cardsLogPath, { op: 'create', cardId: 'C-1', payload: null }))
  assert.throws(() => appendCardEvent(cardsLogPath, { op: 'create', cardId: 'C-1', payload: [] }))

  const e1 = appendCardEvent(cardsLogPath, {
    op: 'create',
    cardId: 'C-aaaa1111',
    ts: 1001,
    payload: { title: 'Card 1', summary: 'First decision' },
  })
  assert.equal(e1.line, 1)
  assert.equal(e1.ref, 'library:cards:1')
  assert.equal(e1.deduplicated, false)
  assert.equal(typeof e1.record.eventId, 'string')
  assert.ok(e1.record.eventId.length > 0)
  assert.deepEqual(e1.record, {
    v: 1,
    eventId: e1.record.eventId,
    op: 'create',
    cardId: 'C-aaaa1111',
    ts: 1001,
    payload: { title: 'Card 1', summary: 'First decision' },
  })

  const e2 = appendCardEvent(cardsLogPath, {
    op: 'append_evidence',
    cardId: 'C-aaaa1111',
    ts: 1002,
    payload: { evidenceRefs: ['antigravity:10'] },
  })
  assert.equal(e2.line, 2)
  assert.equal(e2.ref, 'library:cards:2')

  const e3 = appendCardEvent(cardsLogPath, {
    op: 'supersede',
    cardId: 'C-bbbb2222',
    ts: 1003,
    payload: { supersedes: 'C-aaaa1111' },
  })
  assert.equal(e3.line, 3)
  assert.equal(e3.ref, 'library:cards:3')

  const e4 = appendCardEvent(cardsLogPath, {
    op: 'status_change',
    cardId: 'C-bbbb2222',
    ts: 1004,
    payload: { status: 'archived' },
  })
  assert.equal(e4.line, 4)
  assert.equal(e4.ref, 'library:cards:4')

  const replayed = readCardEvents(cardsLogPath)
  assert.equal(replayed.length, 4)
  assert.deepEqual(
    replayed.map((x) => ({ line: x.line, ref: x.ref, op: x.event.op, cardId: x.event.cardId })),
    [
      { line: 1, ref: 'library:cards:1', op: 'create', cardId: 'C-aaaa1111' },
      { line: 2, ref: 'library:cards:2', op: 'append_evidence', cardId: 'C-aaaa1111' },
      { line: 3, ref: 'library:cards:3', op: 'supersede', cardId: 'C-bbbb2222' },
      { line: 4, ref: 'library:cards:4', op: 'status_change', cardId: 'C-bbbb2222' },
    ],
  )

  // Default ts auto-populated when omitted
  const e5 = appendCardEvent(cardsLogPath, {
    op: 'status_change',
    cardId: 'C-bbbb2222',
    payload: { status: 'active' },
  })
  assert.equal(e5.line, 5)
  assert.equal(e5.ref, 'library:cards:5')
  assert.equal(typeof e5.record.ts, 'number')
  assert.ok(e5.record.ts > 0)

  // readCardEvents tolerates BOM, CRLF, and corrupt lines while preserving 1-based line refs
  const dirtyCardsPath = path.join(tmp, 'library', 'dirty-cards.jsonl')
  fs.writeFileSync(
    dirtyCardsPath,
    '\uFEFF' +
      JSON.stringify({ v: 1, op: 'create', cardId: 'C-1', ts: 1, payload: { title: 'one' } }) + '\r\n' +
      '{broken card event\r\n' +
      JSON.stringify({ v: 1, op: 'status_change', cardId: 'C-1', ts: 2, payload: { status: 'active' } }) + '\r\n',
    'utf8',
  )
  const dirtyEvents = readCardEvents(dirtyCardsPath)
  assert.equal(dirtyEvents.length, 2)
  assert.deepEqual(
    dirtyEvents.map((x) => ({ line: x.line, ref: x.ref, op: x.event.op })),
    [
      { line: 1, ref: 'library:cards:1', op: 'create' },
      { line: 3, ref: 'library:cards:3', op: 'status_change' },
    ],
  )

  // appendCardEvent recovers cleanly when existing cards.jsonl lacks a trailing newline
  const noEolCardsPath = path.join(tmp, 'library', 'no-eol-cards.jsonl')
  fs.writeFileSync(
    noEolCardsPath,
    JSON.stringify({ v: 1, op: 'create', cardId: 'C-first', ts: 100, payload: { title: 'unterminated' } }),
    'utf8',
  )
  const recovered = appendCardEvent(noEolCardsPath, {
    op: 'append_evidence',
    cardId: 'C-first',
    ts: 200,
    payload: { evidenceRefs: ['opencode:1'] },
  })
  assert.equal(recovered.line, 2)
  assert.equal(recovered.ref, 'library:cards:2')
  const recoveredReplay = readCardEvents(noEolCardsPath)
  assert.equal(recoveredReplay.length, 2)
  assert.deepEqual(
    recoveredReplay.map((x) => ({ line: x.line, ref: x.ref, op: x.event.op })),
    [
      { line: 1, ref: 'library:cards:1', op: 'create' },
      { line: 2, ref: 'library:cards:2', op: 'append_evidence' },
    ],
  )
})

// ============================================================================
// 5. Task 1-Fix P0 Hardening Tests
// ============================================================================

test('cards-log multi-process concurrency (6 processes x 60 cards = 360 writes) produces 0 misreferences', async (t) => {
  const tmp = makeTempDir(t, 'mem-lib-conc-')
  const repoRoot = path.join(tmp, 'repo')
  const { cardsLogPath } = resolvePaths({ repoRoot, env: {} })
  const cardsLogModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, './cards-log.mjs')).href

  const workerCode = `
    import { appendCardEvent } from ${JSON.stringify(cardsLogModuleUrl)}
    const cardsLogPath = process.argv[1]
    const procIdx = Number(process.argv[2])
    const count = Number(process.argv[3])
    const results = []
    for (let i = 0; i < count; i++) {
      const cardId = \`C-p\${procIdx}-\${i}\`
      const out = appendCardEvent(cardsLogPath, {
        op: 'create',
        cardId,
        ts: 1700000000000 + procIdx * 1000 + i,
        payload: { proc: procIdx, seq: i },
      }, { lockTimeoutMs: 15000 })
      results.push({
        line: out.line,
        ref: out.ref,
        cardId,
        eventId: out.record.eventId,
        deduplicated: out.deduplicated,
      })
    }
    process.stdout.write(JSON.stringify(results))
  `

  const procCount = 6
  const cardsPerProc = 60
  const totalExpected = procCount * cardsPerProc

  const runWorker = (procIdx) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerCode, cardsLogPath, String(procIdx), String(cardsPerProc)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`Worker ${procIdx} exited with code ${code}: ${stderr}`))
          return
        }
        try {
          resolve(JSON.parse(stdout))
        } catch (err) {
          reject(new Error(`Worker ${procIdx} produced invalid JSON: ${err.message}; stdout=${stdout}; stderr=${stderr}`))
        }
      })
    })

  const batches = await Promise.all(Array.from({ length: procCount }, (_, procIdx) => runWorker(procIdx)))
  const allResults = batches.flat()
  assert.equal(allResults.length, totalExpected)

  const onDisk = readCardEvents(cardsLogPath)
  assert.equal(onDisk.length, totalExpected, `expected ${totalExpected} lines on disk, got ${onDisk.length}`)

  const returnedLines = allResults.map((r) => r.line)
  const uniqueLines = new Set(returnedLines)
  const expectedLineSet = Array.from({ length: totalExpected }, (_, idx) => idx + 1)
  assert.equal(uniqueLines.size, totalExpected, `expected ${totalExpected} unique lines, got ${uniqueLines.size}`)
  assert.deepEqual([...uniqueLines].sort((a, b) => a - b), expectedLineSet)

  const diskByLine = new Map(onDisk.map((row) => [row.line, row]))
  let misreferences = 0
  for (const r of allResults) {
    assert.equal(r.deduplicated, false)
    assert.equal(typeof r.eventId, 'string')
    assert.ok(r.eventId.length > 0)
    const actual = diskByLine.get(r.line)
    if (
      !actual ||
      actual.ref !== r.ref ||
      actual.event.cardId !== r.cardId ||
      actual.event.eventId !== r.eventId
    ) {
      misreferences += 1
    }
  }
  assert.equal(misreferences, 0, `Detected ${misreferences}/${totalExpected} concurrent misreferences`)

  // Spot-check readByRef across the full range (first, every 30th, and last)
  for (let i = 0; i < allResults.length; i += 30) {
    const r = allResults[i]
    const resolved = readByRef(r.ref, { repoRoot, env: {} })
    assert.equal(resolved?.raw.cardId, r.cardId)
    assert.equal(resolved?.raw.eventId, r.eventId)
  }
  const last = allResults[allResults.length - 1]
  const resolvedLast = readByRef(last.ref, { repoRoot, env: {} })
  assert.equal(resolvedLast?.raw.cardId, last.cardId)
  assert.equal(resolvedLast?.raw.eventId, last.eventId)

  // No stale lock artifacts left behind
  const libDir = path.dirname(cardsLogPath)
  assert.equal(fs.existsSync(path.join(libDir, '.cards-log.lock')), false)
  assert.equal(fs.existsSync(path.join(libDir, '.cards-log.lock.waiting')), false)
  assert.equal(fs.existsSync(path.join(libDir, '.cards-log.lock.reclaim')), false)
})

test('cards-log retry idempotency (eventId & dedupeKey) and feedback_snapshot op', (t) => {
  const tmp = makeTempDir(t)
  const cardsLogPath = path.join(tmp, 'library', 'cards.jsonl')

  const first = appendCardEvent(cardsLogPath, {
    eventId: 'evt-idempotent-1',
    op: 'create',
    cardId: 'C-idem-1',
    ts: 2001,
    payload: { title: 'Idempotent Card' },
  })
  assert.equal(first.line, 1)
  assert.equal(first.ref, 'library:cards:1')
  assert.equal(first.deduplicated, false)
  assert.equal(first.record.eventId, 'evt-idempotent-1')

  // Retry with identical eventId must NOT append a second line
  const retryByEventId = appendCardEvent(cardsLogPath, {
    eventId: 'evt-idempotent-1',
    op: 'create',
    cardId: 'C-idem-1',
    ts: 2002,
    payload: { title: 'Idempotent Card Retry' },
  })
  assert.equal(retryByEventId.line, 1)
  assert.equal(retryByEventId.ref, 'library:cards:1')
  assert.equal(retryByEventId.deduplicated, true)
  assert.equal(retryByEventId.record.eventId, 'evt-idempotent-1')
  assert.equal(retryByEventId.record.payload.title, 'Idempotent Card')
  assert.equal(readCardEvents(cardsLogPath).length, 1)

  // Append with dedupeKey
  const byDedupeFirst = appendCardEvent(cardsLogPath, {
    dedupeKey: 'dk:C-idem-1:evidence:1',
    op: 'append_evidence',
    cardId: 'C-idem-1',
    ts: 2003,
    payload: { evidenceRefs: ['codex:1'] },
  })
  assert.equal(byDedupeFirst.line, 2)
  assert.equal(byDedupeFirst.ref, 'library:cards:2')
  assert.equal(byDedupeFirst.deduplicated, false)
  assert.equal(byDedupeFirst.record.dedupeKey, 'dk:C-idem-1:evidence:1')
  assert.equal(typeof byDedupeFirst.record.eventId, 'string')
  assert.ok(byDedupeFirst.record.eventId.length > 0)

  // Retry with identical dedupeKey (even with a different eventId) deduplicates
  const byDedupeRetry = appendCardEvent(cardsLogPath, {
    eventId: 'evt-different-id',
    dedupeKey: 'dk:C-idem-1:evidence:1',
    op: 'append_evidence',
    cardId: 'C-idem-1',
    ts: 2004,
    payload: { evidenceRefs: ['codex:1'] },
  })
  assert.equal(byDedupeRetry.line, 2)
  assert.equal(byDedupeRetry.ref, 'library:cards:2')
  assert.equal(byDedupeRetry.deduplicated, true)
  assert.equal(byDedupeRetry.record.eventId, byDedupeFirst.record.eventId)
  assert.equal(readCardEvents(cardsLogPath).length, 2)

  // feedback_snapshot op is valid and round-trips cleanly
  const fb = appendCardEvent(cardsLogPath, {
    op: 'feedback_snapshot',
    cardId: 'C-idem-1',
    ts: 2005,
    payload: { helpful: 4, harmful: 0, neutral: 1 },
  })
  assert.equal(fb.line, 3)
  assert.equal(fb.ref, 'library:cards:3')
  assert.equal(fb.deduplicated, false)
  assert.equal(fb.record.op, 'feedback_snapshot')

  const replayed = readCardEvents(cardsLogPath)
  assert.equal(replayed.length, 3)
  assert.equal(replayed[2].line, 3)
  assert.equal(replayed[2].ref, 'library:cards:3')
  assert.equal(replayed[2].event.op, 'feedback_snapshot')
  assert.deepEqual(replayed[2].event.payload, { helpful: 4, harmful: 0, neutral: 1 })

  // Invalid non-empty string checks for optional eventId / dedupeKey
  assert.throws(() =>
    appendCardEvent(cardsLogPath, { eventId: '   ', op: 'create', cardId: 'C-bad', payload: {} }),
  )
  assert.throws(() =>
    appendCardEvent(cardsLogPath, { dedupeKey: '', op: 'create', cardId: 'C-bad', payload: {} }),
  )
})

test('reader.readIncremental resets when file is replaced by a new file sharing the exact same first 4 KiB prefix', (t) => {
  const tmp = makeTempDir(t)
  const streamPath = path.join(tmp, 'stream.jsonl')
  const replacementPath = path.join(tmp, 'stream.replacement.jsonl')

  const sharedPrefixRows = []
  for (let i = 0; i < 45; i++) {
    sharedPrefixRows.push({
      who: 'user',
      text: `shared-prefix-row-${String(i).padStart(2, '0')}-${'a'.repeat(90)}`,
      ts: 1000 + i,
    })
  }
  const sharedPrefixText = sharedPrefixRows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  assert.ok(Buffer.byteLength(sharedPrefixText, 'utf8') > 5120, 'precondition: shared prefix exceeds 5 KiB')

  const oldTail =
    JSON.stringify({ who: 'assistant', text: 'old-tail-1', ts: 2001 }) + '\n' +
    JSON.stringify({ who: 'assistant', text: 'old-tail-2', ts: 2002 }) + '\n'
  fs.writeFileSync(streamPath, sharedPrefixText + oldTail, 'utf8')

  const cursor = readIncremental(streamPath)
  assert.equal(cursor.missing, false)
  assert.equal(cursor.reset, false)
  assert.ok(cursor.byteOffset > 4096)
  assert.ok(cursor.fileIdentity.length > 0)
  assert.equal(cursor.rows.length, 47)

  const newTail =
    JSON.stringify({ who: 'assistant', text: 'new-tail-1', ts: 3001 }) + '\n' +
    JSON.stringify({ who: 'assistant', text: 'new-tail-2', ts: 3002 }) + '\n' +
    JSON.stringify({ who: 'assistant', text: 'new-tail-3', ts: 3003 }) + '\n'
  fs.writeFileSync(replacementPath, sharedPrefixText + newTail, 'utf8')

  // Replace original file atomically via rename (changes inode / fileIdentity while keeping identical >4 KiB prefix)
  fs.renameSync(replacementPath, streamPath)

  const statAfter = fs.statSync(streamPath)
  const newIdentity = `${statAfter.dev}:${statAfter.ino}:${Math.trunc(statAfter.birthtimeMs || 0)}`
  assert.notEqual(newIdentity, cursor.fileIdentity, 'precondition: replaced file must have a new fileIdentity')

  const afterReplace = readIncremental(streamPath, cursor)
  assert.equal(afterReplace.missing, false)
  assert.equal(afterReplace.reset, true, 'must detect replacement via fileIdentity even when first 4 KiB prefix matches')
  assert.equal(afterReplace.fileIdentity, newIdentity)
  assert.equal(afterReplace.rows.length, 48)
  assert.equal(afterReplace.rows[0].line, 1)
  assert.equal(afterReplace.rows[45].raw.text, 'new-tail-1')
  assert.equal(afterReplace.rows[46].raw.text, 'new-tail-2')
  assert.equal(afterReplace.rows[47].raw.text, 'new-tail-3')
})

test('reader.normalizeRecord preserves full six-harness real-format fields', () => {
  // 1. Codex tools.jsonl (no `who`, uses `turnID`, `callID`, `input`)
  const codexTool = normalizeRecord(
    { source: 'codex', kind: 'tools', workspace: '' },
    12,
    {
      type: 'tool/result',
      phase: 'completed',
      ts: 1735600001000,
      sid: 'codex-s1',
      turnID: 'turn-codex-1',
      ws: 'E:\\记忆',
      callID: 'call_codex_99',
      tool: 'Bash',
      input: {
        command: 'node --test agent-memory/library/ledger/ledger.test.mjs',
        file_path: 'agent-memory/library/config.mjs',
      },
      text: 'ok',
      source: { type: 'codex.hook', hook: 'PostToolUse' },
    },
  )
  assert.equal(codexTool.ref, 'codex:tools:12')
  assert.equal(codexTool.who, 'tool')
  assert.equal(codexTool.kind, 'tool')
  assert.equal(codexTool.turnKey, 'turn-codex-1')
  assert.equal(codexTool.wsName, '记忆')
  assert.equal(codexTool.meta.callId, 'call_codex_99')
  assert.deepEqual(codexTool.meta.input, {
    command: 'node --test agent-memory/library/ledger/ledger.test.mjs',
    file_path: 'agent-memory/library/config.mjs',
  })
  assert.equal(codexTool.meta.command, 'node --test agent-memory/library/ledger/ledger.test.mjs')
  assert.deepEqual(codexTool.meta.paths, ['agent-memory/library/config.mjs'])

  // 2. ZCode stream.jsonl (`status`, `evidence`, `callId`, `eventKey`)
  const zcodeTool = normalizeRecord(
    { source: 'zcode', kind: 'stream', workspace: '' },
    23,
    {
      id: 'zc-23',
      who: 'act',
      type: 'tool/result',
      ts: 1735600002000,
      sid: 'zc-s1',
      turn: 'turn-zc-2',
      workspace: 'E:\\记忆',
      ws: 'hash-zc',
      wsName: '记忆',
      tool: 'Bash',
      callId: 'call-zc-1',
      status: 'completed',
      eventKey: 'tool:zc-s1:call-zc-1:result',
      evidence: { sha256: 'deadbeef', bytes: 128 },
      text: 'ok',
    },
  )
  assert.equal(zcodeTool.who, 'tool')
  assert.equal(zcodeTool.kind, 'tool')
  assert.equal(zcodeTool.turnKey, 'turn-zc-2')
  assert.equal(zcodeTool.wsName, '记忆')
  assert.equal(zcodeTool.meta.callId, 'call-zc-1')
  assert.equal(zcodeTool.meta.status, 'completed')
  assert.equal(zcodeTool.meta.eventKey, 'tool:zc-s1:call-zc-1:result')
  assert.deepEqual(zcodeTool.meta.evidence, { sha256: 'deadbeef', bytes: 128 })

  // 3. Antigravity stream.jsonl (`status`, `files`, `evidence`, `callId`, `eventKey`)
  const agTool = normalizeRecord(
    { source: 'antigravity', kind: 'stream', workspace: '' },
    34,
    {
      who: 'act',
      type: 'tool/result',
      ts: 1735600003000,
      sid: 'ag-s1',
      turn: 'step:4',
      workspace: 'E:\\记忆',
      ws: 'hash-ag',
      wsName: '记忆',
      tool: 'edit_file',
      callId: 'call-ag-7',
      status: 'completed',
      eventKey: 'tool:ag-s1:call-ag-7:result',
      files: [
        { path: 'e:\\记忆\\agent-memory\\library\\config.mjs', after: { sha256: '222' } },
      ],
      evidence: { sha256: 'cafebabe', bytes: 64 },
      text: 'snapshot verified',
    },
  )
  assert.equal(agTool.who, 'tool')
  assert.equal(agTool.kind, 'tool')
  assert.equal(agTool.turnKey, 'step:4')
  assert.equal(agTool.wsName, '记忆')
  assert.equal(agTool.meta.callId, 'call-ag-7')
  assert.equal(agTool.meta.status, 'completed')
  assert.deepEqual(agTool.meta.files, [
    { path: 'e:\\记忆\\agent-memory\\library\\config.mjs', after: { sha256: '222' } },
  ])
  assert.deepEqual(agTool.meta.paths, ['e:\\记忆\\agent-memory\\library\\config.mjs'])
  assert.deepEqual(agTool.meta.evidence, { sha256: 'cafebabe', bytes: 64 })
  assert.equal(agTool.meta.eventKey, 'tool:ag-s1:call-ag-7:result')

  // 4. OpenCode tools.jsonl & stream.jsonl (`turnID`, `callID`, `messageID`, `testPath`, `testCommand`, `sourceIDs`, `coverage`, `completion`)
  const ocTool = normalizeRecord(
    { source: 'opencode', kind: 'tools', workspace: '' },
    45,
    {
      ts: 1735600004000,
      sid: 'oc-s1',
      turnID: 'turn-oc-3',
      callID: 'call-oc-88',
      messageID: 'msg-oc-9',
      ws: '记忆',
      tool: 'bash',
      status: 'passed',
      testPath: 'tools/tests/memory.test.mjs',
      testCommand: 'node --test tools/tests/memory.test.mjs',
      sourceIDs: ['src-1', 'src-2'],
      coverage: 'full',
      completion: 'completed',
      text: 'passed',
    },
  )
  assert.equal(ocTool.who, 'tool')
  assert.equal(ocTool.kind, 'tool')
  assert.equal(ocTool.turnKey, 'turn-oc-3')
  assert.equal(ocTool.wsName, '记忆')
  assert.equal(ocTool.meta.callId, 'call-oc-88')
  assert.equal(ocTool.meta.messageID, 'msg-oc-9')
  assert.equal(ocTool.meta.status, 'passed')
  assert.equal(ocTool.meta.testPath, 'tools/tests/memory.test.mjs')
  assert.equal(ocTool.meta.testCommand, 'node --test tools/tests/memory.test.mjs')
  assert.equal(ocTool.meta.command, 'node --test tools/tests/memory.test.mjs')
  assert.deepEqual(ocTool.meta.sourceIDs, ['src-1', 'src-2'])
  assert.equal(ocTool.meta.coverage, 'full')
  assert.equal(ocTool.meta.completion, 'completed')

  // OpenCode stream.jsonl tool/call without explicit who also maps to 'tool'
  const ocStreamTool = normalizeRecord(
    { source: 'opencode', kind: 'stream', workspace: '' },
    46,
    {
      kind: 'tool',
      type: 'tool/call',
      ts: 1735600004500,
      sid: 'oc-s1',
      turnId: 'turn-oc-4',
      ws: '记忆',
      tool: 'read',
      input: { Path: 'README.md' },
    },
  )
  assert.equal(ocStreamTool.who, 'tool')
  assert.equal(ocStreamTool.kind, 'tool')
  assert.equal(ocStreamTool.turnKey, 'turn-oc-4')
  assert.deepEqual(ocStreamTool.meta.paths, ['README.md'])

  // 5. DSH stream.jsonl (`status`, `exitCode`, `files`)
  const dshTool = normalizeRecord(
    { source: 'dsh', kind: 'stream', workspace: 'proj-alpha' },
    56,
    {
      who: 'act',
      type: 'tool/result',
      ts: 1735600005000,
      sid: 'dsh-s1',
      turnID: 'turn-dsh-5',
      status: 'failed',
      exitCode: 1,
      files: [{ path: 'src/main.mjs' }],
      error: 'TypeError: boom',
    },
  )
  assert.equal(dshTool.ref, 'dsh:proj-alpha:56')
  assert.equal(dshTool.who, 'tool')
  assert.equal(dshTool.kind, 'tool')
  assert.equal(dshTool.turnKey, 'turn-dsh-5')
  assert.equal(dshTool.wsName, 'proj-alpha')
  assert.equal(dshTool.meta.status, 'failed')
  assert.equal(dshTool.meta.exitCode, 1)
  assert.deepEqual(dshTool.meta.files, [{ path: 'src/main.mjs' }])
  assert.deepEqual(dshTool.meta.paths, ['src/main.mjs'])

  // 6. WorkBuddy stream.jsonl (short `ws` slug + `status` + `evidence` + `input.TargetFile`)
  const wbTool = normalizeRecord(
    { source: 'workbuddy', kind: 'stream', workspace: '' },
    67,
    {
      id: 'wb-67',
      who: 'act',
      type: 'tool/result',
      ts: 1735600006000,
      sid: 'wb-s1',
      turn: 'turn-wb-6',
      ws: '记忆',
      tool: 'Write',
      status: 'completed',
      eventKey: 'wb:evt:67',
      evidence: { sha256: '01234567', bytes: 42 },
      input: { TargetFile: 'notes/plan.md' },
      coverage: 'sample',
      text: 'wrote plan',
    },
  )
  assert.equal(wbTool.who, 'tool')
  assert.equal(wbTool.kind, 'tool')
  assert.equal(wbTool.turnKey, 'turn-wb-6')
  assert.equal(wbTool.wsName, '记忆')
  assert.equal(wbTool.wsHash, '')
  assert.equal(wbTool.meta.status, 'completed')
  assert.deepEqual(wbTool.meta.evidence, { sha256: '01234567', bytes: 42 })
  assert.deepEqual(wbTool.meta.input, { TargetFile: 'notes/plan.md' })
  assert.deepEqual(wbTool.meta.paths, ['notes/plan.md'])
  assert.equal(wbTool.meta.coverage, 'sample')
})

test('config.loadConfig supports dual busyTimeout and global stop-sync budget settings with env > config.json > defaults', (t) => {
  const tmp = makeTempDir(t)
  const repoRoot = path.join(tmp, 'repo')
  const { configPath } = resolvePaths({ repoRoot, env: {} })

  // Defaults
  const def = loadConfig({ repoRoot, env: {} })
  assert.equal(def.hookBusyTimeoutMs, 0)
  assert.equal(def.writeBusyTimeoutMs, 1500)
  assert.equal(def.busyTimeoutMs, 1500)
  assert.equal(def.stopSyncBudgetMs, 120)
  assert.equal(def.stopSyncMaxRows, 200)
  assert.equal(def.syncBatchLimit, 200)
  assert.equal(def.stopSyncMaxBytes, 262144)

  // Legacy config.json keys (`busyTimeoutMs`, `syncBatchLimit`) map into new fields and aliases
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      busyTimeoutMs: 2200,
      syncBatchLimit: 350,
    }),
    'utf8',
  )
  const fromLegacyFile = loadConfig({ repoRoot, env: {} })
  assert.equal(fromLegacyFile.writeBusyTimeoutMs, 2200)
  assert.equal(fromLegacyFile.busyTimeoutMs, 2200)
  assert.equal(fromLegacyFile.stopSyncMaxRows, 350)
  assert.equal(fromLegacyFile.syncBatchLimit, 350)

  // Explicit new config.json keys override legacy aliases
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      hookBusyTimeoutMs: 40,
      writeBusyTimeoutMs: 3000,
      busyTimeoutMs: 9999,
      stopSyncBudgetMs: 250,
      stopSyncMaxRows: 400,
      syncBatchLimit: 888,
      stopSyncMaxBytes: 524288,
    }),
    'utf8',
  )
  const fromFile = loadConfig({ repoRoot, env: {} })
  assert.equal(fromFile.hookBusyTimeoutMs, 40)
  assert.equal(fromFile.writeBusyTimeoutMs, 3000)
  assert.equal(fromFile.busyTimeoutMs, 3000)
  assert.equal(fromFile.stopSyncBudgetMs, 250)
  assert.equal(fromFile.stopSyncMaxRows, 400)
  assert.equal(fromFile.syncBatchLimit, 400)
  assert.equal(fromFile.stopSyncMaxBytes, 524288)

  // Environment variables override config.json (including 0 for hookBusyTimeoutMs)
  const fromEnv = loadConfig({
    repoRoot,
    env: {
      AGENT_MEMORY_HOOK_BUSY_TIMEOUT_MS: '0',
      AGENT_MEMORY_WRITE_BUSY_TIMEOUT_MS: '4500',
      AGENT_MEMORY_STOP_SYNC_BUDGET_MS: '300',
      AGENT_MEMORY_STOP_SYNC_MAX_ROWS: '500',
      AGENT_MEMORY_STOP_SYNC_MAX_BYTES: '131072',
    },
  })
  assert.equal(fromEnv.hookBusyTimeoutMs, 0)
  assert.equal(fromEnv.writeBusyTimeoutMs, 4500)
  assert.equal(fromEnv.busyTimeoutMs, 4500)
  assert.equal(fromEnv.stopSyncBudgetMs, 300)
  assert.equal(fromEnv.stopSyncMaxRows, 500)
  assert.equal(fromEnv.syncBatchLimit, 500)
  assert.equal(fromEnv.stopSyncMaxBytes, 131072)

  // Invalid env values fall back safely to defaults (never leak file values)
  const fromBadEnv = loadConfig({
    repoRoot,
    env: {
      AGENT_MEMORY_HOOK_BUSY_TIMEOUT_MS: '-5',
      AGENT_MEMORY_WRITE_BUSY_TIMEOUT_MS: '0',
      AGENT_MEMORY_STOP_SYNC_BUDGET_MS: 'not-int',
      AGENT_MEMORY_STOP_SYNC_MAX_ROWS: '1.5',
      AGENT_MEMORY_STOP_SYNC_MAX_BYTES: '-1',
    },
  })
  assert.equal(fromBadEnv.hookBusyTimeoutMs, 0)
  assert.equal(fromBadEnv.writeBusyTimeoutMs, 1500)
  assert.equal(fromBadEnv.busyTimeoutMs, 1500)
  assert.equal(fromBadEnv.stopSyncBudgetMs, 120)
  assert.equal(fromBadEnv.stopSyncMaxRows, 200)
  assert.equal(fromBadEnv.syncBatchLimit, 200)
  assert.equal(fromBadEnv.stopSyncMaxBytes, 262144)
})

test('lock.withOwnerLock reclaims dead-PID and stale-corrupt locks and throws ELOCKED when held by live owner', async (t) => {
  assert.equal(typeof pause, 'function')
  assert.equal(typeof withOwnerLock, 'function')

  const tmp = makeTempDir(t)

  // Obtain a guaranteed dead PID
  let deadPid = 999999
  try {
    process.kill(deadPid, 0)
    // If 999999 somehow exists, spawn a short-lived process and use its exited PID
    deadPid = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
      child.on('error', reject)
      child.on('close', () => resolve(child.pid))
    })
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      deadPid = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
        child.on('error', reject)
        child.on('close', () => resolve(child.pid))
      })
    }
  }

  // 1. Dead-PID lock is reclaimed immediately without waiting staleMs
  const deadLockDir = path.join(tmp, '.dead-owner.lock')
  fs.mkdirSync(deadLockDir, { recursive: true })
  fs.writeFileSync(path.join(deadLockDir, 'owner.json'), JSON.stringify({ pid: deadPid, ts: Date.now() }), 'utf8')

  const t0 = Date.now()
  const reclaimedResult = withOwnerLock(tmp, '.dead-owner.lock', { timeoutMs: 2000, staleMs: 30000 }, () => 'reclaimed-dead')
  assert.equal(reclaimedResult, 'reclaimed-dead')
  assert.ok(Date.now() - t0 < 2000, 'dead-PID lock should be reclaimed promptly')
  assert.equal(fs.existsSync(deadLockDir), false)

  // 2. Corrupt owner.json older than staleMs is reclaimed cleanly
  const staleLockDir = path.join(tmp, '.stale-corrupt.lock')
  fs.mkdirSync(staleLockDir, { recursive: true })
  fs.writeFileSync(path.join(staleLockDir, 'owner.json'), '{corrupt', 'utf8')
  const pastDate = new Date(Date.now() - 5000)
  fs.utimesSync(staleLockDir, pastDate, pastDate)

  const staleResult = withOwnerLock(tmp, '.stale-corrupt.lock', { timeoutMs: 2000, staleMs: 50 }, () => 'reclaimed-stale')
  assert.equal(staleResult, 'reclaimed-stale')
  assert.equal(fs.existsSync(staleLockDir), false)

  // 3. Live owner causes ELOCKED timeout without running callback
  const busyLockDir = path.join(tmp, '.live-owner.lock')
  fs.mkdirSync(busyLockDir, { recursive: true })
  fs.writeFileSync(path.join(busyLockDir, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8')
  let ran = false
  try {
    assert.throws(
      () => withOwnerLock(tmp, '.live-owner.lock', { timeoutMs: 40, intervalMs: 5, busyMessage: 'live lock busy' }, () => {
        ran = true
      }),
      (err) => err instanceof Error && err.code === 'ELOCKED' && err.message === 'live lock busy',
    )
    assert.equal(ran, false)
  } finally {
    fs.rmSync(busyLockDir, { recursive: true, force: true })
  }
})

test('lock.withOwnerLock timeoutMs:0 fails fast with ELOCKED on live lock, contended .reclaim, and transient EPERM/EBUSY', async (t) => {
  const tmp = makeTempDir(t)

  // Obtain a guaranteed dead PID
  let deadPid = 999999
  try {
    process.kill(deadPid, 0)
    deadPid = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
      child.on('error', reject)
      child.on('close', () => resolve(child.pid))
    })
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      deadPid = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
        child.on('error', reject)
        child.on('close', () => resolve(child.pid))
      })
    }
  }

  // 1. timeoutMs: 0 against actively held live lock fails fast (< 25ms) with ELOCKED
  const liveLockDir = path.join(tmp, '.fast-live.lock')
  fs.mkdirSync(liveLockDir, { recursive: true })
  fs.writeFileSync(path.join(liveLockDir, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8')
  try {
    let ran = false
    const t0 = Date.now()
    assert.throws(
      () =>
        withOwnerLock(tmp, '.fast-live.lock', { timeoutMs: 0, busyMessage: 'hook live busy' }, () => {
          ran = true
        }),
      (err) => err instanceof Error && err.code === 'ELOCKED' && err.message === 'hook live busy',
    )
    const elapsed = Date.now() - t0
    assert.equal(ran, false)
    assert.ok(elapsed < 25, `expected timeoutMs:0 live lock to fail in <25ms, took ${elapsed}ms`)
  } finally {
    fs.rmSync(liveLockDir, { recursive: true, force: true })
  }

  // 2. timeoutMs: 0 against dead lock whose .reclaim is actively held fails fast (< 25ms, no 50ms floor stall)
  const deadLockDir = path.join(tmp, '.fast-dead.lock')
  const reclaimLockDir = path.join(tmp, '.fast-dead.lock.reclaim')
  fs.mkdirSync(deadLockDir, { recursive: true })
  fs.writeFileSync(path.join(deadLockDir, 'owner.json'), JSON.stringify({ pid: deadPid, ts: Date.now() }), 'utf8')
  fs.mkdirSync(reclaimLockDir, { recursive: true })
  fs.writeFileSync(path.join(reclaimLockDir, 'owner.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8')
  try {
    let ran = false
    const t0 = Date.now()
    assert.throws(
      () =>
        withOwnerLock(tmp, '.fast-dead.lock', { timeoutMs: 0, busyMessage: 'hook reclaim busy' }, () => {
          ran = true
        }),
      (err) => err instanceof Error && err.code === 'ELOCKED' && err.message === 'hook reclaim busy',
    )
    const elapsed = Date.now() - t0
    assert.equal(ran, false)
    assert.ok(elapsed < 25, `expected timeoutMs:0 contended .reclaim to fail in <25ms, took ${elapsed}ms`)
  } finally {
    fs.rmSync(reclaimLockDir, { recursive: true, force: true })
    fs.rmSync(deadLockDir, { recursive: true, force: true })
  }

  // 3. timeoutMs: 0 converts transient EPERM and EBUSY on mkdirSync into ELOCKED (not raw EPERM/EBUSY)
  for (const transientCode of ['EPERM', 'EBUSY']) {
    const targetDir = path.join(tmp, `.transient-${transientCode.toLowerCase()}.lock`)
    const origMkdirSync = fs.mkdirSync
    fs.mkdirSync = (p, o) => {
      if (p === targetDir) {
        throw Object.assign(new Error(`simulated ${transientCode}`), { code: transientCode })
      }
      return origMkdirSync.call(fs, p, o)
    }
    try {
      assert.throws(
        () => withOwnerLock(tmp, path.basename(targetDir), { timeoutMs: 0, busyMessage: 'transient busy' }, () => 'never'),
        (err) => err instanceof Error && err.code === 'ELOCKED' && err.message === 'transient busy',
      )
    } finally {
      fs.mkdirSync = origMkdirSync
    }
  }

  // 4. performReclaim retries transient ENOTEMPTY/EBUSY on rmdirSync without escaping or stranding the lock
  const retryLockDir = path.join(tmp, '.reclaim-retry.lock')
  fs.mkdirSync(retryLockDir, { recursive: true })
  fs.writeFileSync(path.join(retryLockDir, 'owner.json'), JSON.stringify({ pid: deadPid, ts: Date.now() }), 'utf8')
  const origRmdirSync = fs.rmdirSync
  let transientFailures = 0
  fs.rmdirSync = (p, o) => {
    if (p === retryLockDir && transientFailures < 2) {
      transientFailures += 1
      const code = transientFailures === 1 ? 'ENOTEMPTY' : 'EBUSY'
      throw Object.assign(new Error(`simulated ${code}`), { code })
    }
    return origRmdirSync.call(fs, p, o)
  }
  try {
    const res = withOwnerLock(tmp, '.reclaim-retry.lock', { timeoutMs: 2000, staleMs: 30000 }, () => 'reclaimed-after-retry')
    assert.equal(res, 'reclaimed-after-retry')
    assert.equal(transientFailures, 2)
    assert.equal(fs.existsSync(retryLockDir), false)
  } finally {
    fs.rmdirSync = origRmdirSync
    fs.rmSync(retryLockDir, { recursive: true, force: true })
  }
})

test('lock.withOwnerLock multi-waiter concurrent dead-PID reclaim cleans up safely without errors or stranded locks', async (t) => {
  const tmp = makeTempDir(t, 'mem-lib-reclaim-')
  const lockModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, './lock.mjs')).href
  const logFile = path.join(tmp, 'reclaim-log.txt')

  let deadPid = 999999
  try {
    process.kill(deadPid, 0)
    deadPid = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
      child.on('error', reject)
      child.on('close', () => resolve(child.pid))
    })
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      deadPid = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
        child.on('error', reject)
        child.on('close', () => resolve(child.pid))
      })
    }
  }

  const workerCode = `
    import fs from 'node:fs'
    import { withOwnerLock } from ${JSON.stringify(lockModuleUrl)}
    const rootDir = process.argv[1]
    const lockName = process.argv[2]
    const logPath = process.argv[3]
    const label = process.argv[4]
    withOwnerLock(rootDir, lockName, { timeoutMs: 5000, staleMs: 30000 }, () => {
      fs.appendFileSync(logPath, label + '\\n', 'utf8')
    })
  `

  const runWaiter = (lockName, label) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerCode, tmp, lockName, logFile, label],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stderr = ''
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`Waiter ${label} failed with exit ${code}: ${stderr}`))
          return
        }
        resolve()
      })
    })

  const rounds = 3
  const waitersPerRound = 8
  const lockName = '.multi-dead.lock'
  const lockDir = path.join(tmp, lockName)

  const t0 = Date.now()
  for (let round = 0; round < rounds; round++) {
    fs.mkdirSync(lockDir, { recursive: true })
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, ts: Date.now() }), 'utf8')

    await Promise.all(
      Array.from({ length: waitersPerRound }, (_, idx) => runWaiter(lockName, `r${round}-w${idx}`)),
    )

    assert.equal(fs.existsSync(lockDir), false, `round ${round}: lock dir must not be stranded`)
    assert.equal(fs.existsSync(`${lockDir}.reclaim`), false, `round ${round}: reclaim lock dir must not remain`)
    assert.equal(fs.existsSync(`${lockDir}.waiting`), false, `round ${round}: waiting hint dir must not remain`)
  }
  const totalElapsed = Date.now() - t0
  assert.ok(totalElapsed < 15000, `expected all rounds to finish far below 30s staleMs, took ${totalElapsed}ms`)

  const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/)
  assert.equal(lines.length, rounds * waitersPerRound)
  assert.equal(new Set(lines).size, rounds * waitersPerRound)
})

// ============================================================================
// 6. Task 1-P0-Closure Tests
// ============================================================================

test('cards-log heals unterminated trailing valid JSON line on retry without duplication and isolates corrupt tails', (t) => {
  const tmp = makeTempDir(t, 'mem-lib-closure-tail-')

  // 1. Single valid JSON card event written without trailing \n (crash right before \n)
  const validSinglePath = path.join(tmp, 'single-valid', 'cards.jsonl')
  fs.mkdirSync(path.dirname(validSinglePath), { recursive: true })
  const initialRecord = {
    v: 1,
    eventId: 'evt-unterm-1',
    dedupeKey: 'dk:unterm:1',
    op: 'create',
    cardId: 'C-unterm-1',
    ts: 5001,
    payload: { title: 'Crash before newline' },
  }
  fs.writeFileSync(validSinglePath, JSON.stringify(initialRecord), 'utf8')

  const retry = appendCardEvent(validSinglePath, {
    eventId: 'evt-unterm-1',
    dedupeKey: 'dk:unterm:1',
    op: 'create',
    cardId: 'C-unterm-1',
    ts: 5002,
    payload: { title: 'Retry after crash' },
  })
  assert.equal(retry.line, 1)
  assert.equal(retry.ref, 'library:cards:1')
  assert.equal(retry.deduplicated, true)
  assert.equal(retry.record.eventId, 'evt-unterm-1')
  assert.equal(retry.record.payload.title, 'Crash before newline')

  const rawSingle = fs.readFileSync(validSinglePath, 'utf8')
  assert.equal(rawSingle.endsWith('\n'), true, 'healed file must end with trailing newline')
  assert.equal(rawSingle.split('\n').filter(Boolean).length, 1, 'must leave exactly 1 line in cards.jsonl')
  const replayedSingle = readCardEvents(validSinglePath)
  assert.equal(replayedSingle.length, 1)
  assert.equal(replayedSingle[0].line, 1)

  // 2. UTF-8 BOM + valid JSON card event without trailing \n heals and deduplicates cleanly
  const bomSinglePath = path.join(tmp, 'bom-valid', 'cards.jsonl')
  fs.mkdirSync(path.dirname(bomSinglePath), { recursive: true })
  fs.writeFileSync(bomSinglePath, '\uFEFF' + JSON.stringify(initialRecord), 'utf8')
  const bomRetry = appendCardEvent(bomSinglePath, {
    dedupeKey: 'dk:unterm:1',
    op: 'create',
    cardId: 'C-unterm-1',
    ts: 5003,
    payload: { title: 'BOM retry' },
  })
  assert.equal(bomRetry.line, 1)
  assert.equal(bomRetry.deduplicated, true)
  assert.equal(readCardEvents(bomSinglePath).length, 1)

  // 3. Multi-line file with line 1 terminated and line 2 valid JSON without \n
  const multiValidPath = path.join(tmp, 'multi-valid', 'cards.jsonl')
  fs.mkdirSync(path.dirname(multiValidPath), { recursive: true })
  const line1Rec = {
    v: 1,
    eventId: 'evt-m1',
    op: 'create',
    cardId: 'C-m1',
    ts: 5100,
    payload: { title: 'Line 1' },
  }
  const line2Rec = {
    v: 1,
    eventId: 'evt-m2',
    dedupeKey: 'dk:m2',
    op: 'append_evidence',
    cardId: 'C-m1',
    ts: 5101,
    payload: { evidenceRefs: ['zcode:10'] },
  }
  fs.writeFileSync(multiValidPath, JSON.stringify(line1Rec) + '\n' + JSON.stringify(line2Rec), 'utf8')
  const multiRetry = appendCardEvent(multiValidPath, {
    eventId: 'evt-m2-retry',
    dedupeKey: 'dk:m2',
    op: 'append_evidence',
    cardId: 'C-m1',
    ts: 5102,
    payload: { evidenceRefs: ['zcode:10'] },
  })
  assert.equal(multiRetry.line, 2)
  assert.equal(multiRetry.ref, 'library:cards:2')
  assert.equal(multiRetry.deduplicated, true)
  assert.equal(multiRetry.record.eventId, 'evt-m2')
  assert.equal(readCardEvents(multiValidPath).length, 2)

  // 4. Truncated/corrupt unterminated line 1 followed by appendCardEvent -> cleanly on line 2
  const corruptOnlyPath = path.join(tmp, 'corrupt-only', 'cards.jsonl')
  fs.mkdirSync(path.dirname(corruptOnlyPath), { recursive: true })
  fs.writeFileSync(corruptOnlyPath, '{"v":1,"eventId":"evt-trunc","op":"cre', 'utf8')

  const afterCorrupt = appendCardEvent(corruptOnlyPath, {
    eventId: 'evt-after-corrupt',
    dedupeKey: 'dk:after-corrupt',
    op: 'create',
    cardId: 'C-recovered',
    ts: 5200,
    payload: { title: 'Recovered cleanly on line 2' },
  })
  assert.equal(afterCorrupt.line, 2)
  assert.equal(afterCorrupt.ref, 'library:cards:2')
  assert.equal(afterCorrupt.deduplicated, false)

  const rawCorrupt = fs.readFileSync(corruptOnlyPath, 'utf8')
  const rawCorruptLines = rawCorrupt.split('\n')
  assert.equal(rawCorruptLines[0], '{"v":1,"eventId":"evt-trunc","op":"cre', 'existing corrupt bytes must not be altered')
  assert.equal(JSON.parse(rawCorruptLines[1]).cardId, 'C-recovered')
  assert.equal(rawCorruptLines[2], '', 'file ends with trailing newline')

  const replayedCorrupt = readCardEvents(corruptOnlyPath)
  assert.equal(replayedCorrupt.length, 1)
  assert.equal(replayedCorrupt[0].line, 2)
  assert.equal(replayedCorrupt[0].ref, 'library:cards:2')

  // Retrying the newly appended event after corrupt line 1 still deduplicates to line 2
  const retryAfterCorrupt = appendCardEvent(corruptOnlyPath, {
    dedupeKey: 'dk:after-corrupt',
    op: 'create',
    cardId: 'C-recovered',
    ts: 5201,
    payload: { title: 'Retry line 2' },
  })
  assert.equal(retryAfterCorrupt.line, 2)
  assert.equal(retryAfterCorrupt.deduplicated, true)

  // 5. Valid line 1 + corrupt unterminated line 2 -> retry of line 1 deduplicates; new event lands on line 3
  const mixedCorruptPath = path.join(tmp, 'mixed-corrupt', 'cards.jsonl')
  fs.mkdirSync(path.dirname(mixedCorruptPath), { recursive: true })
  fs.writeFileSync(mixedCorruptPath, JSON.stringify(line1Rec) + '\n{"v":1,"op":"broken', 'utf8')

  const dedupeBeforeTail = appendCardEvent(mixedCorruptPath, {
    eventId: 'evt-m1',
    op: 'create',
    cardId: 'C-m1',
    ts: 5300,
    payload: { title: 'Line 1 retry' },
  })
  assert.equal(dedupeBeforeTail.line, 1)
  assert.equal(dedupeBeforeTail.deduplicated, true)

  const line3Append = appendCardEvent(mixedCorruptPath, {
    op: 'status_change',
    cardId: 'C-m1',
    ts: 5301,
    payload: { status: 'active' },
  })
  assert.equal(line3Append.line, 3)
  assert.equal(line3Append.ref, 'library:cards:3')
  assert.equal(line3Append.deduplicated, false)
  const mixedReplay = readCardEvents(mixedCorruptPath)
  assert.deepEqual(
    mixedReplay.map((x) => ({ line: x.line, op: x.event.op })),
    [
      { line: 1, op: 'create' },
      { line: 3, op: 'status_change' },
    ],
  )

  // 6. Same-size in-place rewrite invalidates warm in-process key index even across un-deduped appends
  const rewritePath = path.join(tmp, 'same-size-rewrite', 'cards.jsonl')
  const orig = appendCardEvent(rewritePath, {
    eventId: 'evt-orig-001',
    dedupeKey: 'dk:orig:001',
    op: 'create',
    cardId: 'C-orig-001',
    ts: 6001,
    payload: { title: 'AAAA' },
  })
  assert.equal(orig.line, 1)
  const origRaw = fs.readFileSync(rewritePath, 'utf8')
  const replacedRaw = origRaw.replace('evt-orig-001', 'evt-diff-001').replace('dk:orig:001', 'dk:diff:001')
  assert.equal(Buffer.byteLength(replacedRaw, 'utf8'), Buffer.byteLength(origRaw, 'utf8'))
  fs.writeFileSync(rewritePath, replacedRaw, 'utf8')

  const afterRewritePlain = appendCardEvent(rewritePath, {
    op: 'status_change',
    cardId: 'C-orig-001',
    ts: 6002,
    payload: { status: 'active' },
  })
  assert.equal(afterRewritePlain.line, 2)

  const afterRewriteOldKey = appendCardEvent(rewritePath, {
    dedupeKey: 'dk:orig:001',
    op: 'create',
    cardId: 'C-new-001',
    ts: 6003,
    payload: { title: 'Fresh after rewrite' },
  })
  assert.equal(afterRewriteOldKey.line, 3)
  assert.equal(afterRewriteOldKey.deduplicated, false)
})

test('reader.normalizeRecord preserves ZCode/Codex/OpenCode test-verification and tool-evidence fields', () => {
  // 1. ZCode failing node --test (status: 'completed', caseTest.passed: false)
  const zcodeFail = normalizeRecord(
    { source: 'zcode', kind: 'stream', workspace: '' },
    101,
    {
      who: 'act',
      type: 'tool/result',
      ts: 1735700001000,
      sid: 'zc-test-s1',
      turn: 't-1',
      workspace: 'E:\\记忆',
      tool: 'Bash',
      status: 'completed',
      command: 'node --test a.test.mjs',
      caseTest: { path: 'a.test.mjs', name: 't1', passed: false, sha: 'sha-fail-1' },
      output: 'not ok 1 - t1\nAssertionError: expected 1 to equal 2',
      testHash: 'th-abc123',
      stdout: 'TAP version 13\nnot ok 1 - t1',
      stderr: 'AssertionError: boom',
    },
  )
  assert.equal(zcodeFail.who, 'tool')
  assert.equal(zcodeFail.kind, 'tool')
  assert.equal(zcodeFail.meta.status, 'completed')
  assert.deepEqual(zcodeFail.meta.caseTest, { path: 'a.test.mjs', name: 't1', passed: false, sha: 'sha-fail-1' })
  assert.equal(zcodeFail.meta.caseTest.passed, false)
  assert.equal(zcodeFail.meta.output, 'not ok 1 - t1\nAssertionError: expected 1 to equal 2')
  assert.equal(zcodeFail.meta.testHash, 'th-abc123')
  assert.equal(zcodeFail.meta.stdout, 'TAP version 13\nnot ok 1 - t1')
  assert.equal(zcodeFail.meta.stderr, 'AssertionError: boom')
  assert.deepEqual(zcodeFail.meta.paths, ['a.test.mjs'])

  // 2. ZCode passing node --test (status: 'completed', caseTest.passed: true)
  const zcodePass = normalizeRecord(
    { source: 'zcode', kind: 'stream', workspace: '' },
    102,
    {
      who: 'act',
      type: 'tool/result',
      ts: 1735700002000,
      sid: 'zc-test-s1',
      turn: 't-2',
      workspace: 'E:\\记忆',
      tool: 'Bash',
      status: 'completed',
      command: 'node --test a.test.mjs',
      caseTest: { path: 'a.test.mjs', name: 't1', passed: true, sha: 'sha-pass-1' },
      output: 'ok 1 - t1',
    },
  )
  assert.equal(zcodePass.meta.status, 'completed')
  assert.equal(zcodePass.meta.caseTest.passed, true)
  assert.equal(zcodePass.meta.output, 'ok 1 - t1')
  assert.deepEqual(zcodePass.meta.paths, ['a.test.mjs'])

  // 3. Codex test/observation (no who/role, source.exitCode: 1, caseTest, output)
  const codexObs = normalizeRecord(
    { source: 'codex', kind: 'stream', workspace: '' },
    103,
    {
      type: 'test/observation',
      ts: 1735700003000,
      sid: 'codex-s2',
      turnID: 'turn-obs-1',
      ws: 'E:\\记忆',
      caseTest: { path: 'agent-memory/library/ledger/ledger.test.mjs', name: 'budget', passed: false, sha: 'sha-obs' },
      output: 'FAIL budget (exit 1)',
      source: { type: 'codex.test_observer', exitCode: 1 },
    },
  )
  assert.equal(codexObs.who, 'tool')
  assert.equal(codexObs.kind, 'tool')
  assert.equal(codexObs.meta.exitCode, 1)
  assert.deepEqual(codexObs.meta.caseTest, {
    path: 'agent-memory/library/ledger/ledger.test.mjs',
    name: 'budget',
    passed: false,
    sha: 'sha-obs',
  })
  assert.equal(codexObs.meta.output, 'FAIL budget (exit 1)')
  assert.deepEqual(codexObs.meta.paths, ['agent-memory/library/ledger/ledger.test.mjs'])

  // 4. OpenCode tools.jsonl (callEventID, paired, output, fileOp, durationMs, caseTest, source.exitCode: 0)
  const ocToolEvidence = normalizeRecord(
    { source: 'opencode', kind: 'tools', workspace: '' },
    104,
    {
      ts: 1735700004000,
      sid: 'oc-s2',
      turnID: 'turn-oc-9',
      ws: '记忆',
      tool: 'bash',
      callEventID: 'cevt-77',
      paired: true,
      output: 'pass 23 / fail 0',
      fileOp: 'verify',
      durationMs: 412,
      files: [{ path: 'tools/tests/memory.test.mjs' }],
      caseTest: { path: 'tools/tests/memory.test.mjs', name: 'all', passed: true, sha: 'sha-oc-1' },
      source: { type: 'opencode.hook', exitCode: 0 },
    },
  )
  assert.equal(ocToolEvidence.who, 'tool')
  assert.equal(ocToolEvidence.kind, 'tool')
  assert.equal(ocToolEvidence.meta.callEventID, 'cevt-77')
  assert.equal(ocToolEvidence.meta.paired, true)
  assert.equal(ocToolEvidence.meta.output, 'pass 23 / fail 0')
  assert.equal(ocToolEvidence.meta.fileOp, 'verify')
  assert.equal(ocToolEvidence.meta.durationMs, 412)
  assert.equal(ocToolEvidence.meta.exitCode, 0)
  assert.deepEqual(ocToolEvidence.meta.caseTest, {
    path: 'tools/tests/memory.test.mjs',
    name: 'all',
    passed: true,
    sha: 'sha-oc-1',
  })
  assert.deepEqual(ocToolEvidence.meta.paths, ['tools/tests/memory.test.mjs'], 'caseTest.path must deduplicate with files')

  // 5. callEventId / call_event_id fallback aliases
  const aliasRec = normalizeRecord(
    { source: 'dsh', kind: 'tools', workspace: 'ws1' },
    105,
    { ts: 10, call_event_id: 'cevt-snake-1', output: 'ok', caseTest: { path: 'x.test.mjs', name: 'x', passed: true } },
  )
  assert.equal(aliasRec.meta.callEventID, 'cevt-snake-1')
  assert.deepEqual(aliasRec.meta.paths, ['x.test.mjs'])
})

test('reader.readIncremental enforces maxPhysicalLines, maxBytes (with single-line forward progress), maxLineBytes, and deadlineMs', (t) => {
  const tmp = makeTempDir(t, 'mem-lib-closure-budget-')

  // 1. 401 corrupt lines + 1 valid line with maxPhysicalLines: 200
  const corruptPath = path.join(tmp, 'corrupt-401.jsonl')
  const corruptLines = Array.from({ length: 401 }, (_, i) => `{corrupt-line-${i}`)
  corruptLines.push(JSON.stringify({ who: 'user', text: 'finally-valid-402', ts: 402 }))
  fs.writeFileSync(corruptPath, corruptLines.join('\n') + '\n', 'utf8')

  const p1 = readIncremental(corruptPath, null, { maxPhysicalLines: 200 })
  assert.equal(p1.physicalLines, 200)
  assert.equal(p1.skipped, 200)
  assert.equal(p1.rows.length, 0)
  assert.equal(p1.lineCount, 200)
  assert.equal(p1.budgetExceeded, 'physical_lines')
  assert.equal(p1.hasMore, true)
  assert.equal(p1.oversizedSkipped, 0)
  assert.ok(p1.bytesRead > 0)

  const p2 = readIncremental(corruptPath, p1, { maxPhysicalLines: 200 })
  assert.equal(p2.physicalLines, 200)
  assert.equal(p2.skipped, 200)
  assert.equal(p2.rows.length, 0)
  assert.equal(p2.lineCount, 400)
  assert.equal(p2.budgetExceeded, 'physical_lines')
  assert.equal(p2.hasMore, true)

  const p3 = readIncremental(corruptPath, p2, { maxPhysicalLines: 200 })
  assert.equal(p3.physicalLines, 2)
  assert.equal(p3.skipped, 1)
  assert.equal(p3.rows.length, 1)
  assert.equal(p3.rows[0].line, 402)
  assert.equal(p3.rows[0].raw.text, 'finally-valid-402')
  assert.equal(p3.budgetExceeded, null)
  assert.equal(p3.hasMore, false)

  // 2. 300 KiB single valid line + normal line with maxBytes: 262144 (forward-progress guarantee)
  const bigValidPath = path.join(tmp, 'big-300k.jsonl')
  const payload300k = 'A'.repeat(300 * 1024)
  writeJsonl(bigValidPath, [
    { who: 'assistant', text: payload300k, ts: 1 },
    { who: 'user', text: 'line-2-normal', ts: 2 },
  ])

  const b1 = readIncremental(bigValidPath, null, { maxBytes: 262144 })
  assert.equal(b1.rows.length, 1)
  assert.equal(b1.rows[0].line, 1)
  assert.equal(b1.rows[0].raw.text.length, 300 * 1024)
  assert.equal(b1.physicalLines, 1)
  assert.ok(b1.bytesRead > 262144)
  assert.equal(b1.budgetExceeded, 'bytes')
  assert.equal(b1.hasMore, true)
  assert.equal(b1.oversizedSkipped, 0)

  const b2 = readIncremental(bigValidPath, b1, { maxBytes: 262144 })
  assert.equal(b2.rows.length, 1)
  assert.equal(b2.rows[0].line, 2)
  assert.equal(b2.rows[0].raw.text, 'line-2-normal')
  assert.equal(b2.budgetExceeded, null)
  assert.equal(b2.hasMore, false)

  // 3. Multi-line byte budget: 50 x ~2 KiB valid lines with maxBytes: 10240
  const multiBytesPath = path.join(tmp, 'multi-2k.jsonl')
  const pad2k = 'x'.repeat(2000)
  const fiftyRecords = Array.from({ length: 50 }, (_, i) => ({ who: 'user', seq: i + 1, text: `${i + 1}:${pad2k}`, ts: i + 1 }))
  writeJsonl(multiBytesPath, fiftyRecords)

  const firstBatch = readIncremental(multiBytesPath, null, { maxBytes: 10240 })
  assert.equal(firstBatch.budgetExceeded, 'bytes')
  assert.equal(firstBatch.hasMore, true)
  assert.ok(firstBatch.bytesRead <= 10240, `expected bytesRead <= 10240, got ${firstBatch.bytesRead}`)
  assert.ok(firstBatch.rows.length >= 4 && firstBatch.rows.length <= 5, `expected 4-5 rows, got ${firstBatch.rows.length}`)

  const collected = [...firstBatch.rows]
  let cursor = firstBatch
  let iterations = 1
  while (cursor.hasMore) {
    cursor = readIncremental(multiBytesPath, cursor, { maxBytes: 10240 })
    iterations += 1
    assert.ok(iterations <= 25, 'must terminate cleanly without stalling')
    assert.ok(cursor.bytesRead <= 10240, `batch ${iterations} exceeded maxBytes: ${cursor.bytesRead}`)
    collected.push(...cursor.rows)
  }
  assert.equal(cursor.budgetExceeded, null)
  assert.equal(collected.length, 50)
  assert.deepEqual(
    collected.map((r) => r.line),
    Array.from({ length: 50 }, (_, i) => i + 1),
  )
  assert.deepEqual(
    collected.map((r) => r.raw.seq),
    Array.from({ length: 50 }, (_, i) => i + 1),
  )

  // 4. Oversized line exceeding maxLineBytes (10 KiB line and >130 KiB multi-chunk line with maxLineBytes: 4096)
  const hugeSkipPath = path.join(tmp, 'oversized-skip.jsonl')
  const tenKibLine = JSON.stringify({ who: 'user', text: 'Z'.repeat(10 * 1024), ts: 1 })
  const normalAfter = JSON.stringify({ who: 'assistant', text: 'survived-line-2', ts: 2 })
  fs.writeFileSync(hugeSkipPath, `${tenKibLine}\n${normalAfter}\n`, 'utf8')

  const o1 = readIncremental(hugeSkipPath, null, { maxLineBytes: 4096 })
  assert.equal(o1.oversizedSkipped, 1)
  assert.equal(o1.skipped, 1)
  assert.equal(o1.physicalLines, 2)
  assert.equal(o1.rows.length, 1)
  assert.equal(o1.rows[0].line, 2)
  assert.equal(o1.rows[0].raw.text, 'survived-line-2')
  assert.equal(o1.hasMore, false)
  assert.equal(o1.budgetExceeded, null)

  // Multi-chunk (> 64 KiB) oversized corrupt line skipped without buffering full line
  const multiChunkHugePath = path.join(tmp, 'oversized-multichunk.jsonl')
  fs.writeFileSync(
    multiChunkHugePath,
    `{"broken":"${'Q'.repeat(140 * 1024)}\n${JSON.stringify({ who: 'user', text: 'after-140k', ts: 9 })}\n`,
    'utf8',
  )
  const o2 = readIncremental(multiChunkHugePath, null, { maxLineBytes: 4096 })
  assert.equal(o2.oversizedSkipped, 1)
  assert.equal(o2.skipped, 1)
  assert.equal(o2.rows.length, 1)
  assert.equal(o2.rows[0].line, 2)
  assert.equal(o2.rows[0].raw.text, 'after-140k')
  assert.equal(o2.hasMore, false)

  // 5. deadlineMs budget: already-elapsed deadline stops cleanly with budgetExceeded === 'deadline' and hasMore === true
  const deadlinePath = path.join(tmp, 'deadline.jsonl')
  writeJsonl(
    deadlinePath,
    Array.from({ length: 10 }, (_, i) => ({ who: 'user', text: `row-${i + 1}`, ts: i + 1 })),
  )
  const d1 = readIncremental(deadlinePath, null, { deadlineMs: Date.now() - 10 })
  assert.equal(d1.budgetExceeded, 'deadline')
  assert.equal(d1.hasMore, true)
  assert.ok(d1.rows.length <= 1, 'elapsed deadline must make at most 1-line progress or stop immediately')

  const d2 = readIncremental(deadlinePath, d1)
  assert.equal(d2.hasMore, false)
  assert.equal(d2.budgetExceeded, null)
  assert.equal(d1.rows.length + d2.rows.length, 10)
})

test('cards-log achieves O(1) append scaling at 10,000 lines and recovers seamlessly if sidecar cursor is deleted', (t) => {
  const tmp = makeTempDir(t, 'mem-lib-closure-scale-')
  const repoRoot = path.join(tmp, 'repo')
  const { cardsLogPath } = resolvePaths({ repoRoot, env: {} })
  fs.mkdirSync(path.dirname(cardsLogPath), { recursive: true })

  // Seed 10,000 synthetic card events (~2.1 MB)
  const seedCount = 10000
  const seedLines = new Array(seedCount)
  for (let i = 1; i <= seedCount; i++) {
    seedLines[i - 1] = JSON.stringify({
      v: 1,
      eventId: `evt-seed-${i}`,
      dedupeKey: `dk:seed:${i}`,
      op: 'create',
      cardId: `C-seed-${i}`,
      ts: 1700000000000 + i,
      payload: {
        title: `Synthetic benchmark card number ${i}`,
        summary: `Payload padding for realistic ~215 byte record size #${i} abcdefghijklmnopqrstuvwxyz`,
      },
    })
  }
  fs.writeFileSync(cardsLogPath, seedLines.join('\n') + '\n', 'utf8')
  assert.ok(fs.statSync(cardsLogPath).size > 1_800_000, 'precondition: seeded cards.jsonl should be ~2 MB')

  // Warm sidecar cursor and in-process key index
  const warm1 = appendCardEvent(cardsLogPath, {
    op: 'create',
    cardId: 'C-warm-1',
    ts: 1700000020001,
    payload: { title: 'warm cursor' },
  })
  assert.equal(warm1.line, seedCount + 1)

  const warm2 = appendCardEvent(cardsLogPath, {
    dedupeKey: 'dk:warm:2',
    op: 'create',
    cardId: 'C-warm-2',
    ts: 1700000020002,
    payload: { title: 'warm index' },
  })
  assert.equal(warm2.line, seedCount + 2)

  const median = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  }

  // Measure 20 consecutive appends WITHOUT dedupeKey
  const noDedupeTimes = []
  let expectedLine = seedCount + 2
  for (let i = 1; i <= 20; i++) {
    expectedLine += 1
    const t0 = performance.now()
    const res = appendCardEvent(cardsLogPath, {
      op: 'append_evidence',
      cardId: `C-bench-plain-${i}`,
      ts: 1700000030000 + i,
      payload: { seq: i },
    })
    noDedupeTimes.push(performance.now() - t0)
    assert.equal(res.line, expectedLine)
    assert.equal(res.deduplicated, false)
  }
  const plainMedianMs = median(noDedupeTimes)
  assert.ok(plainMedianMs < 5, `expected un-deduped 10k-line append median < 5 ms, got ${plainMedianMs.toFixed(3)} ms`)

  // Measure 20 consecutive appends WITH unique dedupeKey
  const dedupeTimes = []
  for (let i = 1; i <= 20; i++) {
    expectedLine += 1
    const t0 = performance.now()
    const res = appendCardEvent(cardsLogPath, {
      dedupeKey: `dk:bench:unique:${i}`,
      op: 'append_evidence',
      cardId: `C-bench-dk-${i}`,
      ts: 1700000040000 + i,
      payload: { seq: i },
    })
    dedupeTimes.push(performance.now() - t0)
    assert.equal(res.line, expectedLine)
    assert.equal(res.deduplicated, false)
  }
  const dedupeMedianMs = median(dedupeTimes)
  assert.ok(dedupeMedianMs < 5, `expected warm deduped 10k-line append median < 5 ms, got ${dedupeMedianMs.toFixed(3)} ms`)

  // Warm dedupe hit on an existing seed key
  const hit = appendCardEvent(cardsLogPath, {
    dedupeKey: 'dk:seed:5000',
    op: 'create',
    cardId: 'C-seed-5000',
    ts: 1700000050000,
    payload: { title: 'duplicate' },
  })
  assert.equal(hit.line, 5000)
  assert.equal(hit.deduplicated, true)

  // Verify sidecar cursor file exists, delete it, and confirm seamless recovery of exact line numbers
  const cursorPath = path.join(path.dirname(cardsLogPath), `.${path.basename(cardsLogPath)}.cursor.json`)
  assert.equal(fs.existsSync(cursorPath), true, 'sidecar cursor file must exist after appends')
  fs.rmSync(cursorPath, { force: true })
  assert.equal(fs.existsSync(cursorPath), false)

  expectedLine += 1
  const recoveredPlain = appendCardEvent(cardsLogPath, {
    op: 'status_change',
    cardId: 'C-after-cursor-delete',
    ts: 1700000060001,
    payload: { status: 'active' },
  })
  assert.equal(recoveredPlain.line, expectedLine)
  assert.equal(recoveredPlain.ref, `library:cards:${expectedLine}`)
  assert.equal(fs.existsSync(cursorPath), true, 'sidecar cursor file must be rebuilt on recovery')

  expectedLine += 1
  const recoveredDedupe = appendCardEvent(cardsLogPath, {
    dedupeKey: 'dk:after-cursor-delete',
    op: 'feedback_snapshot',
    cardId: 'C-after-cursor-delete',
    ts: 1700000060002,
    payload: { helpful: 2 },
  })
  assert.equal(recoveredDedupe.line, expectedLine)
  assert.equal(recoveredDedupe.ref, `library:cards:${expectedLine}`)

  const resolved = readByRef(recoveredDedupe.ref, { repoRoot, env: {} })
  assert.equal(resolved?.raw.cardId, 'C-after-cursor-delete')
  assert.equal(resolved?.raw.dedupeKey, 'dk:after-cursor-delete')
})

test('cards-log isolates cached records from payload/result mutations and matches JSON normalization across warm and cold reads', (t) => {
  const tmp = makeTempDir(t, 'mem-lib-closure-immut-')
  const cardsLogPath = path.join(tmp, 'library', 'cards.jsonl')

  const originalPayload = {
    title: 'Original',
    tags: ['a'],
    dropped: undefined,
    when: new Date('2026-01-02T03:04:05.000Z'),
    custom: { toJSON: () => ({ normalized: true }) },
  }

  const first = appendCardEvent(cardsLogPath, {
    eventId: 'evt-immut-1',
    dedupeKey: 'dk:immut:1',
    op: 'create',
    cardId: 'C-immut-1',
    ts: 7001,
    payload: originalPayload,
  })
  assert.equal(first.line, 1)
  assert.equal(first.deduplicated, false)

  // Normalized JSON representation matches disk immediately on fresh append
  const onDisk = readCardEvents(cardsLogPath)
  assert.equal(onDisk.length, 1)
  assert.deepEqual(first.record, onDisk[0].event)
  assert.equal('dropped' in first.record.payload, false)
  assert.equal(first.record.payload.when, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(first.record.payload.custom, { normalized: true })

  // Mutate both the caller's original payload AND the returned record.payload
  originalPayload.title = 'MUTATED_INPUT'
  originalPayload.tags.push('evil-input')
  first.record.payload.title = 'MUTATED_RESULT'
  first.record.payload.tags.push('evil-result')

  // Warm dedupe hit by eventId must return pristine committed JSON
  const retryById = appendCardEvent(cardsLogPath, {
    eventId: 'evt-immut-1',
    op: 'create',
    cardId: 'C-immut-1',
    ts: 7002,
    payload: { title: 'Retry by id' },
  })
  assert.equal(retryById.line, 1)
  assert.equal(retryById.deduplicated, true)
  assert.deepEqual(retryById.record, onDisk[0].event)
  assert.equal(retryById.record.payload.title, 'Original')
  assert.deepEqual(retryById.record.payload.tags, ['a'])

  // Mutating the warm dedupe hit's returned object must not pollute subsequent warm hits
  retryById.record.payload.title = 'MUTATED_WARM_HIT'
  retryById.record.payload.tags.push('evil-warm')

  const retryByDk = appendCardEvent(cardsLogPath, {
    dedupeKey: 'dk:immut:1',
    op: 'create',
    cardId: 'C-immut-1',
    ts: 7003,
    payload: { title: 'Retry by dedupeKey' },
  })
  assert.equal(retryByDk.line, 1)
  assert.equal(retryByDk.deduplicated, true)
  assert.deepEqual(retryByDk.record, onDisk[0].event)
  assert.equal(retryByDk.record.payload.title, 'Original')
  assert.deepEqual(retryByDk.record.payload.tags, ['a'])

  // Cold-scanned disk entries populated via scanKeysInRange are also mutation-isolated across warm hits
  const seededPath = path.join(tmp, 'seeded', 'cards.jsonl')
  writeJsonl(seededPath, [
    {
      v: 1,
      eventId: 'evt-cold-1',
      dedupeKey: 'dk:cold:1',
      op: 'create',
      cardId: 'C-cold-1',
      ts: 8001,
      payload: { title: 'Seeded', nested: { count: 1 } },
    },
  ])
  const coldHit1 = appendCardEvent(seededPath, {
    dedupeKey: 'dk:cold:1',
    op: 'create',
    cardId: 'C-cold-1',
    ts: 8002,
    payload: { title: 'Ignored' },
  })
  assert.equal(coldHit1.deduplicated, true)
  coldHit1.record.payload.nested.count = 999

  const coldHit2 = appendCardEvent(seededPath, {
    eventId: 'evt-cold-1',
    op: 'create',
    cardId: 'C-cold-1',
    ts: 8003,
    payload: { title: 'Ignored again' },
  })
  assert.equal(coldHit2.deduplicated, true)
  assert.equal(coldHit2.record.payload.nested.count, 1)
  assert.deepEqual(coldHit2.record, readCardEvents(seededPath)[0].event)
})
