import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadConfig, resolvePaths, workspaceInfo } from '../config.mjs'
import { discoverSources, loadRegistry, registerAgent } from './sources.mjs'
import { normalizeRecord, parseRef, readByRef, readIncremental, refOf } from './reader.mjs'
import { appendCardEvent, readCardEvents } from './cards-log.mjs'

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
    busyTimeoutMs: 1500,
    syncBatchLimit: 200,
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
  assert.deepEqual(e1.record, {
    v: 1,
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
