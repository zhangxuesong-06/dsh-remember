import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import {
  archiveCard, bootstrapLibrary, getCard, openLibraryDb, replayCardsLog, resolvePaths,
} from '../index.mjs'
import { classifyCodexTool, codexAdapter } from '../adapters/codex.mjs'
import { buildCodexLibraryPlugin } from '../adapters/codex-plugin.mjs'
import { makeFixtures, workspace } from './fixtures.mjs'

const execFileAsync = promisify(execFile)

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const CODEX_ADAPTER_PATH = path.resolve(import.meta.dirname, '..', 'adapters', 'codex.mjs')
const MIB = 1024 * 1024

const EXPECTED_LIBRARY_TOOLS = Object.freeze([
  'library_archive',
  'library_read',
  'library_recall',
  'library_remember',
  'library_shelves',
  'library_stats',
  'library_trace',
])

const LEGACY_ENV_KEYS = [
  'OPENCODE_MEM_HOME',
  'DSH_MEMORY_HOME',
  'DSH_HOME',
  'WORKBUDDY_MEM_HOME',
  'ZCODE_MEM_HOME',
  'AGENT_MEMORY_ONNX_MODEL_DIR',
  'MEMORY_CASE_SOURCES',
  'MEMORY_CASE_RECALL',
  'MEMORY_CASE_RESTORE',
]

const OS_ALLOWLIST_ENV_RE = /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|LANG|LC_ALL|TERM)$/i
const STRIPPED_REAL_CODEX_KEYS = new Set([
  ...LEGACY_ENV_KEYS,
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
].map(key => key.toUpperCase()))

function round1(value) {
  return Number(Number(value).toFixed(1))
}

function round2(value) {
  return Number(Number(value).toFixed(2))
}

function round4(value) {
  return Number(Number(value).toFixed(4))
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function percentile(values, ratio) {
  if (!Array.isArray(values) || values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return round2(sorted[idx])
}

function makeTempDir(prefix) {
  const base = fs.realpathSync.native(os.tmpdir())
  return fs.realpathSync.native(fs.mkdtempSync(path.join(base, prefix)))
}

function removeDbFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    fs.rmSync(dbPath + suffix, { force: true })
  }
}

function createIsolatedEnv(tempRoot, libraryHome, extra = {}) {
  const isolatedHome = path.join(tempRoot, 'isolated-home')
  fs.mkdirSync(isolatedHome, { recursive: true })
  const stripped = new Set(LEGACY_ENV_KEYS.map(key => key.toUpperCase()))
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || stripped.has(key.toUpperCase())) continue
    env[key] = value
  }
  return {
    ...env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    AGENT_MEMORY_HOME: libraryHome,
    AGENT_MEMORY_INJECT_MODE: 'auto',
    CODEX_HOME: path.join(tempRoot, 'codex-home'),
    CODEX_MEMORY_HOME: path.join(tempRoot, 'codex-memory'),
    MEMORY_DISABLE_MAINTENANCE: '1',
    ...extra,
  }
}

export function buildRealCodexEnv({ codexHome, libraryHome, baseEnv = process.env, extra = {} } = {}) {
  const resolvedCodexHome = path.resolve(codexHome)
  const resolvedLibraryHome = path.resolve(libraryHome)
  const legacyLedger = path.join(resolvedCodexHome, 'legacy-ledger')
  const appDataDir = path.join(resolvedCodexHome, 'appdata')
  const localAppDataDir = path.join(resolvedCodexHome, 'local-appdata')
  const tempDir = path.join(resolvedCodexHome, 'temp')
  for (const dir of [resolvedCodexHome, legacyLedger, appDataDir, localAppDataDir, tempDir]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const env = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue
    if (OS_ALLOWLIST_ENV_RE.test(key) && !STRIPPED_REAL_CODEX_KEYS.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  Object.assign(env, {
    HOME: resolvedCodexHome,
    USERPROFILE: resolvedCodexHome,
    APPDATA: appDataDir,
    LOCALAPPDATA: localAppDataDir,
    TEMP: tempDir,
    TMP: tempDir,
    CODEX_HOME: resolvedCodexHome,
    CODEX_MEMORY_HOME: legacyLedger,
    AGENT_MEMORY_HOME: resolvedLibraryHome,
    AGENT_MEMORY_INJECT_MODE: 'auto',
    MEMORY_CASE_RECALL: 'manual',
    MEMORY_DISABLE_MAINTENANCE: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  })
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (STRIPPED_REAL_CODEX_KEYS.has(upper) && upper !== 'MEMORY_CASE_RECALL') {
      delete env[key]
    }
  }
  return env
}

export function buildRealCodexExecArgs({ endpoint, sandboxMode = 'read-only', platform = process.platform, model = 'gpt-5' } = {}) {
  const args = [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--trust', '--sandbox', sandboxMode,
    '-c', 'approval_policy="never"',
  ]
  if (platform === 'win32') {
    args.push('-c', 'windows.sandbox="unelevated"')
  }
  args.push(
    '-m', model,
    '-c', 'model_provider="probe"',
    '-c', 'model_providers.probe.name="Probe"',
    '-c', `model_providers.probe.base_url="${endpoint}"`,
    '-c', 'model_providers.probe.wire_api="responses"',
  )
  return args
}

function hasCommandOnPath(command, env = process.env, platform = process.platform) {
  const pathKey = Object.keys(env ?? {}).find(key => key.toLowerCase() === 'path')
  const rawPath = pathKey ? String(env[pathKey] ?? '') : ''
  if (!rawPath) return false
  const dirs = rawPath.split(path.delimiter).filter(Boolean)
  const pathextKey = Object.keys(env ?? {}).find(key => key.toLowerCase() === 'pathext')
  const exts = platform === 'win32'
    ? String((pathextKey && env[pathextKey]) || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const name = platform === 'win32' && !command.toLowerCase().endsWith(ext.toLowerCase())
        ? command + ext
        : command
      try {
        if (fs.statSync(path.join(dir, name)).isFile()) return true
      } catch {}
    }
  }
  return false
}

export function selectReadProbeCommands({
  platform = process.platform,
  env = process.env,
  hasRg,
  targetA = 'src/pilot-target-a.mjs',
  targetB = 'src/pilot-target-b.mjs',
  marker = 'PILOT_MARKER',
} = {}) {
  const rgAvailable = typeof hasRg === 'boolean' ? hasRg : hasCommandOnPath('rg', env, platform)
  if (platform === 'win32') {
    return [
      rgAvailable ? `rg -n "${marker}" ${targetA}` : `Select-String -Pattern "${marker}" -Path ${targetA}`,
      `Get-Content ${targetB}`,
    ]
  }
  return [
    rgAvailable ? `rg -n "${marker}" ${targetA}` : `grep -n "${marker}" ${targetA}`,
    `cat ${targetB}`,
  ]
}

export function formatRpcMessage(method, params, id, { omitJsonRpc = false } = {}) {
  const msg = omitJsonRpc ? {} : { jsonrpc: '2.0' }
  if (id !== undefined) msg.id = id
  msg.method = method
  if (params !== undefined) msg.params = params
  return msg
}

export function resolveCodexExecutable(codexExe) {
  if (typeof codexExe !== 'string' || !codexExe.trim()) {
    throw new Error('Missing codexExe path for real Codex CLI pilot')
  }
  const resolved = path.resolve(codexExe.trim())
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error(`Codex executable not found: ${resolved}`)
  }
  return resolved
}

export function createProcessTracker() {
  const active = new Set()
  const pidSet = new Set()
  const closePromises = new WeakMap()

  function spawnTracked(command, args, options = {}) {
    const child = spawn(command, args, { windowsHide: true, ...options })
    if (Number.isInteger(child.pid) && child.pid > 0) pidSet.add(child.pid)
    active.add(child)
    let pipeDrainTimer = null
    const destroyPipes = () => {
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
    }
    // On Windows an inherited stdio pipe in a grandchild can stay open after the child exits.
    child.once('exit', () => {
      pipeDrainTimer = setTimeout(destroyPipes, 150)
      pipeDrainTimer.unref?.()
    })
    const closed = new Promise(resolve => {
      const done = () => {
        if (pipeDrainTimer) {
          clearTimeout(pipeDrainTimer)
          pipeDrainTimer = null
        }
        active.delete(child)
        resolve()
      }
      child.once('close', done)
      child.once('error', done)
    })
    closePromises.set(child, closed)
    return child
  }

  async function terminateChild(child, graceMs = 1500) {
    if (!child) return
    const closed = closePromises.get(child) ?? new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else {
        child.once('close', resolve)
        child.once('error', resolve)
      }
    })
    const destroyPipes = () => {
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
    }
    const waitBounded = ms => new Promise(resolve => {
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          resolve(false)
        }
      }, ms)
      closed.then(() => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          resolve(true)
        }
      })
    })

    if (child.exitCode !== null || child.signalCode !== null) {
      destroyPipes()
      await waitBounded(250)
      return
    }

    child.once('exit', destroyPipes)
    try {
      try { child.stdin?.end() } catch {}
      if (await waitBounded(graceMs)) return
      try { child.kill() } catch {}
      if (await waitBounded(2000)) return
      try { child.kill('SIGKILL') } catch {}
      await waitBounded(1000)
    } finally {
      child.off('exit', destroyPipes)
      destroyPipes()
    }
  }

  async function terminateAll() {
    await Promise.allSettled([...active].map(child => terminateChild(child, 500)))
  }

  return {
    spawnTracked,
    terminateChild,
    terminateAll,
    getPids: () => [...pidSet],
  }
}

function startJsonRpcClient(command, args, { env, cwd, tracker, omitJsonRpc = false }) {
  const child = tracker.spawnTracked(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pending = new Map()
  let nextId = 1
  let stderr = ''
  let closed = false

  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })

  const failPending = reason => {
    closed = true
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new Error(`${reason}${stderr ? `\nstderr: ${stderr.trim()}` : ''}`))
    }
    pending.clear()
  }

  lines.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    if (msg?.id === undefined || msg?.id === null) return
    const waiter = pending.get(msg.id)
    if (!waiter) return
    pending.delete(msg.id)
    clearTimeout(waiter.timer)
    waiter.resolve(msg)
  })
  lines.on('error', () => {})
  child.once('close', code => failPending(`Child exited unexpectedly (code=${code})`))
  child.once('error', err => failPending(`Child process error: ${err.message}`))

  function request(method, params = {}, timeoutMs = 15_000) {
    if (closed) return Promise.reject(new Error('JSON-RPC client is closed'))
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`JSON-RPC timeout after ${timeoutMs}ms for ${method}${stderr ? `\nstderr: ${stderr.trim()}` : ''}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(JSON.stringify(formatRpcMessage(method, params, id, { omitJsonRpc })) + '\n')
      } catch (err) {
        pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  function notify(method, params) {
    if (closed) return
    const payload = formatRpcMessage(method, params, undefined, { omitJsonRpc })
    try {
      child.stdin.write(JSON.stringify(payload) + '\n')
    } catch {}
  }

  async function close() {
    closed = true
    try { lines.close() } catch {}
    await tracker.terminateChild(child)
  }

  return {
    get pid() { return child.pid },
    get stderr() { return stderr },
    request,
    notify,
    close,
  }
}

async function runOneShotCommand(scriptPath, payload, { env, tracker, timeoutMs = 15_000 }) {
  const started = performance.now()
  const child = tracker.spawnTracked(process.execPath, [scriptPath], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  let timedOut = false
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true
      tracker.terminateChild(child, 200).finally(() => reject(new Error(`One-shot command timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    child.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (!timedOut) resolve(code)
    })
  })

  child.stdin.end(JSON.stringify(payload))
  const status = await exitPromise
  const elapsedMs = performance.now() - started
  return { status, stdout, stderr, elapsedMs }
}

function buildCorpusFixtures(opts = {}) {
  const hasCustomSize = opts.corpusSize && typeof opts.corpusSize === 'object'
  if (!opts.small && !hasCustomSize) {
    return makeFixtures()
  }
  const targetL0 = Math.max(100, Number(opts.corpusSize?.l0 ?? 200))
  const targetL2 = Math.max(20, Number(opts.corpusSize?.l2 ?? 30))
  const nonControlL2 = Math.max(14, targetL2 - 4)
  const playbookCount = Math.min(100, Math.max(14, Math.floor(nonControlL2 * 0.55)))
  const decisionCount = Math.max(0, nonControlL2 - playbookCount)

  const rows = []
  const cases = []
  for (let i = 0; i < playbookCount; i++) {
    const file = 'src/parsers/variant' + i + '.mjs'
    const error = 'E_STREAM_' + i
    const testCase = { path: 'tests/parser' + i + '.test.mjs', name: 'split' }
    const group = { sid: 'exercise-' + i, workspace }
    const observation = { ...group, type: 'test/observation', status: 'completed' }
    cases.push({ file, error, failureRef: 'synthetic:' + (rows.length + 1) })
    rows.push(
      { ...observation, ts: 1, caseTest: { ...testCase, passed: false }, error },
      { ...group, ts: 2, tool: 'Edit', who: 'tool', paths: [file], status: 'completed' },
      { ...observation, ts: 3, caseTest: { ...testCase, passed: true } },
      { ...group, ts: 4, who: 'assistant', text: '对未完成的字符先保留原始字节，再与下一批合并解码。🪁'.repeat(4) },
    )
  }
  for (let i = 0; i < decisionCount; i++) {
    rows.push({
      who: 'user',
      workspace,
      kind: 'decision',
      sid: 'decision-' + i,
      ts: i,
      text: '对于 `src/parsers/other' + i + '.mjs` 使用显式长度。',
    })
  }
  while (rows.length < targetL0) {
    rows.push({
      who: 'user',
      workspace,
      sid: 'ordinary',
      ts: rows.length,
      text: '核对样本记录 item' + rows.length,
    })
  }
  return { rows, cases }
}

function seedControlCards(db, opts) {
  const { cardsLogPath } = resolvePaths(opts)
  const create = (file, extra = {}) => archiveCard(db, cardsLogPath, {
    cwd: workspace,
    kind: 'dead_end',
    title: file,
    summary: '此路径不支持并行写入。',
    anchors: { file: [file] },
    ...extra,
  }, opts).card.id

  const oldId = create('legacy/setup.json')
  create('current/config.json', { supersedes: oldId })
  create('lib/index.mjs', { scope: 'global' })
  return create('src/blocked.mjs', {
    anchors: { file: ['src/blocked.mjs', 'src/skip.mjs'] },
    exclusions: ['file:src/skip.mjs', '纯静态页面'],
  })
}

function checkSlipMatches(output, expectedEventName, expectedCardId) {
  const hookOut = output?.hookSpecificOutput
  if (!hookOut || hookOut.hookEventName !== expectedEventName) {
    return { ok: false, bytes: 0, wrongReuse: Boolean(hookOut?.additionalContext) }
  }
  const slip = hookOut.additionalContext
  if (typeof slip !== 'string' || !slip.length) {
    return { ok: false, bytes: 0, wrongReuse: false }
  }
  const bytes = Buffer.byteLength(slip, 'utf8')
  const validText = slip.isWellFormed() && !slip.includes('\uFFFD')
  const matchesId = slip.includes(`[记忆索书单 #${expectedCardId}`) && slip.includes(`library_read("${expectedCardId}")`)
  return {
    ok: validText && matchesId && bytes <= 320,
    bytes,
    wrongReuse: !matchesId,
  }
}

async function sampleProcessRssBytes(pids) {
  const validPids = pids.filter(pid => Number.isInteger(pid) && pid > 0)
  const rssByPid = new Map()
  if (validPids.length === 0) return { method: 'none', rssByPid }

  if (process.platform === 'win32') {
    try {
      const cmd = `Get-Process -Id ${validPids.join(',')} | Select-Object Id, WorkingSet64, PrivateMemorySize64 | ConvertTo-Json -Compress`
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { encoding: 'utf8', timeout: 10_000, windowsHide: true },
      )
      const parsed = JSON.parse(stdout.trim())
      const rows = Array.isArray(parsed) ? parsed : [parsed]
      for (const row of rows) {
        if (Number.isInteger(row?.Id) && Number.isFinite(row?.WorkingSet64)) {
          rssByPid.set(row.Id, Number(row.WorkingSet64))
        }
      }
      if (rssByPid.size === validPids.length) {
        return { method: 'powershell', rssByPid }
      }
    } catch {
      // Fall through to secondary probe below.
    }
  } else {
    try {
      const { stdout } = await execFileAsync(
        'ps',
        ['-o', 'pid=,rss=', '-p', validPids.join(',')],
        { encoding: 'utf8', timeout: 5_000 },
      )
      for (const line of stdout.trim().split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/)
        if (parts.length >= 2) {
          const pid = Number(parts[0])
          const kb = Number(parts[1])
          if (Number.isInteger(pid) && Number.isFinite(kb)) rssByPid.set(pid, kb * 1024)
        }
      }
      if (rssByPid.size === validPids.length) {
        return { method: 'ps', rssByPid }
      }
    } catch {
      // Fall through to /proc or fallback.
    }
  }

  for (const pid of validPids) {
    if (rssByPid.has(pid)) continue
    try {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
      const match = statusText.match(/^VmRSS:\s+(\d+)\s+kB/m)
      if (match) rssByPid.set(pid, Number(match[1]) * 1024)
    } catch {}
  }
  if (rssByPid.size === validPids.length) return { method: 'procfs', rssByPid }

  const fallbackBytes = process.memoryUsage().rss
  for (const pid of validPids) {
    if (!rssByPid.has(pid)) rssByPid.set(pid, fallbackBytes)
  }
  return { method: 'fallback', rssByPid }
}

async function runCheck2RecoveryAndMcp(tempRoot, tracker, servers) {
  const feedbackRoot = path.join(tempRoot, 'feedback')
  const fbOpts = {
    repoRoot: feedbackRoot,
    home: path.join(tempRoot, 'isolated-home'),
    includeLegacy: false,
    env: { AGENT_MEMORY_INJECT_MODE: 'auto' },
  }
  const { dbPath, cardsLogPath } = resolvePaths(fbOpts)
  const fbEnv = createIsolatedEnv(tempRoot, feedbackRoot)
  const targetFile = 'src/observe.mjs'

  let cardId
  {
    using db = openLibraryDb(dbPath)
    cardId = archiveCard(db, cardsLogPath, {
      cwd: workspace,
      kind: 'decision',
      title: '观察窗口',
      summary: '使用同一组时间戳。',
      anchors: { file: [targetFile] },
    }, fbOpts).card.id
  }

  let mcpToolCount = 0
  let mcpToolNames = []
  let ok = true

  // Step 1: 5 consecutive zero-error T2 exposures -> demoted -> Stop flushes to cards.jsonl
  const stdio1 = startJsonRpcClient(process.execPath, servers.hookArgs, { env: fbEnv, tracker })
  try {
    await stdio1.request('initialize', { protocolVersion: '2025-11-25' })
    stdio1.notify('notifications/initialized')
    for (let i = 1; i <= 5; i++) {
      const sid = `feedback-${i}`
      const res = await stdio1.request('tools/call', {
        name: 'dispatch',
        _meta: { threadId: sid },
        arguments: {
          hook_event_name: 'PostToolUse',
          session_id: sid,
          turn_id: `turn-${i}`,
          cwd: workspace,
          tool_use_id: `call-fb-${i}`,
          tool_name: 'Bash',
          tool_input: { command: `Get-Content ${targetFile}` },
          tool_response: 'export const windowMs = 60000\n',
        },
      })
      const parsed = JSON.parse(res.result.content[0].text)
      const check = checkSlipMatches(parsed, 'PostToolUse', cardId)
      if (!check.ok) ok = false
    }
    {
      using db = openLibraryDb(dbPath)
      const card = getCard(db, cardId)
      if (!card || card.injected_count !== 5 || card.status !== 'demoted') ok = false
    }
    const stopRes = await stdio1.request('tools/call', {
      name: 'dispatch',
      _meta: { threadId: 'feedback-5' },
      arguments: {
        hook_event_name: 'Stop',
        session_id: 'feedback-5',
        turn_id: 'turn-5',
        cwd: workspace,
        last_assistant_message: 'done',
      },
    })
    const stopOut = safeJsonParse(stopRes.result?.content?.[0]?.text)
    if (stopRes.error || !stopOut || stopOut.hookSpecificOutput || stdio1.stderr.trim() !== '') ok = false
  } finally {
    await stdio1.close()
  }

  // Step 2: Delete SQLite -> reopen & replay cards.jsonl -> card stays demoted & 6th T2 returns {}
  removeDbFiles(dbPath)
  {
    using db = openLibraryDb(dbPath)
    replayCardsLog(db, cardsLogPath, fbOpts)
    const afterReplay1 = getCard(db, cardId)
    if (!afterReplay1 || afterReplay1.status !== 'demoted') ok = false
  }
  const sixthOut = await codexAdapter.runPayload({
    hook_event_name: 'PostToolUse',
    session_id: 'feedback-6',
    turn_id: 'turn-6',
    cwd: workspace,
    tool_use_id: 'call-fb-6',
    tool_name: 'Bash',
    tool_input: { command: `Get-Content ${targetFile}` },
    tool_response: 'export const windowMs = 60000\n',
  }, fbOpts)
  if (sixthOut?.hookSpecificOutput) ok = false

  // Step 3: Live MCP server lists exactly the 7 library_* tools & library_read recovers card to active + opened_count=1
  const mcp = startJsonRpcClient(process.execPath, servers.libraryArgs, { env: fbEnv, tracker })
  try {
    await mcp.request('initialize', { protocolVersion: '2025-11-25' })
    mcp.notify('notifications/initialized')
    const listed = await mcp.request('tools/list', {})
    const tools = listed.result?.tools ?? []
    mcpToolNames = tools.map(t => t.name).sort()
    mcpToolCount = tools.length
    if (
      mcpToolCount !== EXPECTED_LIBRARY_TOOLS.length ||
      JSON.stringify(mcpToolNames) !== JSON.stringify(EXPECTED_LIBRARY_TOOLS)
    ) {
      ok = false
    }

    const readRes = await mcp.request('tools/call', {
      name: 'library_read',
      arguments: { id: cardId },
    })
    if (readRes.error || readRes.result?.isError || mcp.stderr.trim() !== '') {
      ok = false
    } else {
      const payload = safeJsonParse(readRes.result?.content?.[0]?.text)
      if (payload?.card?.status !== 'active' || payload?.card?.opened_count !== 1) ok = false
    }
  } finally {
    await mcp.close()
  }

  // Step 4: Delete SQLite a second time -> replay cards.jsonl -> card stays active + opened_count >= 1 & next T2 delivers
  removeDbFiles(dbPath)
  {
    using db = openLibraryDb(dbPath)
    replayCardsLog(db, cardsLogPath, fbOpts)
    const afterReplay2 = getCard(db, cardId)
    if (!afterReplay2 || afterReplay2.status !== 'active' || afterReplay2.opened_count < 1) ok = false
  }
  const seventhOut = await codexAdapter.runPayload({
    hook_event_name: 'PostToolUse',
    session_id: 'feedback-7',
    turn_id: 'turn-7',
    cwd: workspace,
    tool_use_id: 'call-fb-7',
    tool_name: 'Bash',
    tool_input: { command: `Get-Content ${targetFile}` },
    tool_response: 'export const windowMs = 60000\n',
  }, fbOpts)
  if (!checkSlipMatches(seventhOut, 'PostToolUse', cardId).ok) ok = false

  return {
    recoveryConsistency: ok ? 1 : 0,
    mcpToolCount,
    mcpToolNames,
  }
}

async function runCheck3CoexistenceRss(tempRoot, corpusRoot, sampleFiles, repoRoot, tracker, servers) {
  const legacyStdioPath = path.resolve(repoRoot, 'codex-memory', 'stdio.mjs')
  if (!fs.existsSync(legacyStdioPath)) {
    throw new Error(`Legacy codex-memory stdio entrypoint not found: ${legacyStdioPath}`)
  }
  const env = createIsolatedEnv(tempRoot, corpusRoot)
  const legacyClient = startJsonRpcClient(process.execPath, [legacyStdioPath], { env, tracker })
  const mcpClient = startJsonRpcClient(process.execPath, servers.libraryArgs, { env, tracker })
  const stdioClient = servers.combined ? mcpClient : startJsonRpcClient(process.execPath, servers.hookArgs, { env, tracker })
  const residents = [...new Set([legacyClient, mcpClient, stdioClient])]

  try {
    // 1. Initialize + ping legacy codex-memory/stdio.mjs (strictly read-only)
    const legInit = await legacyClient.request('initialize', { protocolVersion: '2025-11-25' })
    if (legInit.error || legInit.result?.serverInfo?.name !== 'codex_memory_events') {
      throw new Error(`Legacy codex-memory stdio failed initialize: ${JSON.stringify(legInit)}`)
    }
    const legPing = await legacyClient.request('ping', {})
    if (legPing.error) throw new Error(`Legacy codex-memory stdio failed ping: ${JSON.stringify(legPing)}`)

    // 2. Initialize + query library_stats & library_recall on new library MCP server
    await mcpClient.request('initialize', { protocolVersion: '2025-11-25' })
    mcpClient.notify('notifications/initialized')
    const statsRes = await mcpClient.request('tools/call', { name: 'library_stats', arguments: {} })
    if (statsRes.error || statsRes.result?.isError) {
      throw new Error(`library_stats failed: ${JSON.stringify(statsRes)}`)
    }
    const recallRes = await mcpClient.request('tools/call', {
      name: 'library_recall',
      arguments: { query: sampleFiles.recallFile, cwd: workspace },
    })
    if (recallRes.error || recallRes.result?.isError) {
      throw new Error(`library_recall failed: ${JSON.stringify(recallRes)}`)
    }

    // Exercise the same dispatch once in both layouts before sampling resident memory.
    if (!servers.combined) {
      await stdioClient.request('initialize', { protocolVersion: '2025-11-25' })
      stdioClient.notify('notifications/initialized')
    }
    const dispRes = await stdioClient.request('tools/call', {
      name: 'dispatch',
      _meta: { threadId: 'pilot-coexist-rss' },
      arguments: {
        hook_event_name: 'PostToolUse',
        session_id: 'pilot-coexist-rss',
        turn_id: 'turn-coexist-1',
        cwd: workspace,
        tool_use_id: 'call-coexist-1',
        tool_name: 'Bash',
        tool_input: { command: `Get-Content ${sampleFiles.stdioFile}` },
        tool_response: 'export const ok = true\n',
      },
    })
    if (dispRes.error) throw new Error(`codex.mjs --stdio coexist dispatch failed: ${JSON.stringify(dispRes)}`)

    const { method, rssByPid } = await sampleProcessRssBytes(residents.map(client => client.pid))
    const wsLegacy = rssByPid.get(legacyClient.pid) ?? 0
    const wsMcp = rssByPid.get(mcpClient.pid) ?? 0
    const wsStdio = servers.combined ? 0 : rssByPid.get(stdioClient.pid) ?? 0

    return {
      rssMeasuredBy: method,
      rssMb: {
        legacyCodexStdio: round1(wsLegacy / MIB),
        libraryMcp: round1(wsMcp / MIB),
        libraryCodexStdio: round1(wsStdio / MIB),
        newLibraryTotal: round1((wsMcp + wsStdio) / MIB),
        combinedTotal: round1((wsLegacy + wsMcp + wsStdio) / MIB),
      },
    }
  } finally {
    await Promise.allSettled(residents.map(client => client.close()))
  }
}

async function runCheck4ConcurrentAndLongSync(tempRoot, tracker, servers, { small }) {
  const concRoot = path.join(tempRoot, 'concurrent-longsync')
  const concOpts = {
    repoRoot: concRoot,
    home: path.join(tempRoot, 'isolated-home'),
    includeLegacy: false,
    env: { AGENT_MEMORY_INJECT_MODE: 'auto' },
  }
  const { dbPath, cardsLogPath } = resolvePaths(concOpts)
  const concEnv = createIsolatedEnv(tempRoot, concRoot)
  const syntheticDir = path.join(concRoot, 'synthetic')
  const streamPath = path.join(syntheticDir, 'stream.jsonl')
  fs.mkdirSync(syntheticDir, { recursive: true })
  fs.writeFileSync(
    streamPath,
    JSON.stringify({ who: 'user', workspace, sid: 'conc-seed', ts: 1, text: '并发排队验证基线记录' }) + '\n',
    'utf8',
  )

  const rounds = small ? 6 : 16
  const targets = []
  let longSyncTarget
  {
    using db = openLibraryDb(dbPath)
    for (let i = 0; i < rounds; i++) {
      const file = `src/conc-${i}.mjs`
      const id = archiveCard(db, cardsLogPath, {
        cwd: workspace,
        kind: 'playbook',
        title: `并发目标 ${i}`,
        summary: `并发读取 ${file} 前须核对锁策略。`,
        anchors: { file: [file] },
      }, concOpts).card.id
      targets.push({ file, id })
    }
    const lsFile = 'src/longsync-target.mjs'
    const lsId = archiveCard(db, cardsLogPath, {
      cwd: workspace,
      kind: 'playbook',
      title: '长同步排队目标',
      summary: '长同步排队期间 T2 索书单仍须准时送达。',
      anchors: { file: [lsFile] },
    }, concOpts).card.id
    longSyncTarget = { file: lsFile, id: lsId }
  }

  const mcpClient = startJsonRpcClient(process.execPath, servers.libraryArgs, { env: concEnv, tracker })
  const hookClient = servers.combined
    ? mcpClient
    : startJsonRpcClient(process.execPath, servers.hookArgs, { env: concEnv, tracker })
  const clients = [...new Set([mcpClient, hookClient])]

  try {
    await mcpClient.request('initialize', { protocolVersion: '2025-11-25' })
    mcpClient.notify('notifications/initialized')
    if (!servers.combined) {
      await hookClient.request('initialize', { protocolVersion: '2025-11-25' })
      hookClient.notify('notifications/initialized')
    }

    // Warm up both paths once before timing concurrent/long-sync queueing
    await mcpClient.request('tools/call', {
      name: 'library_recall',
      arguments: { query: '并发排队验证', cwd: workspace },
    })
    await hookClient.request('tools/call', {
      name: 'dispatch',
      _meta: { threadId: 'conc-warmup' },
      arguments: {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'conc-warmup',
        turn_id: 'turn-warmup',
        cwd: workspace,
        prompt: '好',
      },
    })

    // 4A. Steady-state concurrent library_recall + simultaneous T2 dispatch
    let concurrentFirstDelivered = 0
    let concurrentErrors = 0
    const concurrentT2TimesMs = []

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      const sid = `conc-burst-${i}`
      const recallPromise = mcpClient.request('tools/call', {
        name: 'library_recall',
        arguments: { query: `并发目标 ${i}`, cwd: workspace },
      })
      const t2Started = performance.now()
      const hookPromise = hookClient.request('tools/call', {
        name: 'dispatch',
        _meta: { threadId: sid },
        arguments: {
          hook_event_name: 'PostToolUse',
          session_id: sid,
          turn_id: `turn-conc-${i}`,
          cwd: workspace,
          tool_use_id: `call-conc-${i}`,
          tool_name: 'Bash',
          tool_input: { command: `Get-Content ${target.file}` },
          tool_response: `export const target${i} = true\n`,
        },
      }).then(res => ({ res, elapsedMs: performance.now() - t2Started }))

      const [recallRes, { res: hookRes, elapsedMs }] = await Promise.all([recallPromise, hookPromise])
      concurrentT2TimesMs.push(elapsedMs)
      if (recallRes.error || recallRes.result?.isError || hookRes.error || hookRes.result?.isError) {
        concurrentErrors++
        continue
      }
      const parsed = safeJsonParse(hookRes.result?.content?.[0]?.text)
      if (parsed === null) {
        concurrentErrors++
        continue
      }
      if (checkSlipMatches(parsed, 'PostToolUse', target.id).ok) {
        concurrentFirstDelivered++
      }
    }

    // 4B. Long-sync queueing: append a fresh multi-hundred-row L0 burst so library_recall triggers real syncSources
    const burstCount = small ? 180 : 400
    const burstLines = []
    for (let i = 0; i < burstCount; i++) {
      burstLines.push(JSON.stringify({
        who: 'user',
        workspace,
        sid: 'longsync-burst',
        ts: 1000 + i,
        text: `长同步排队测试记录 #${i}：检查 ${'streaming-chunk-token-'.repeat(8)} 增量同步与排队响应延迟。`,
      }))
    }
    fs.appendFileSync(streamPath, burstLines.join('\n') + '\n', 'utf8')

    const recallStart = performance.now()
    const longRecallPromise = mcpClient.request('tools/call', {
      name: 'library_recall',
      arguments: { query: '长同步排队测试记录', cwd: workspace },
    }).then(res => ({ res, elapsedMs: performance.now() - recallStart }))

    const lsSid = 'longsync-queued-t2'
    const t2Start = performance.now()
    const longHookPromise = hookClient.request('tools/call', {
      name: 'dispatch',
      _meta: { threadId: lsSid },
      arguments: {
        hook_event_name: 'PostToolUse',
        session_id: lsSid,
        turn_id: 'turn-longsync',
        cwd: workspace,
        tool_use_id: 'call-longsync',
        tool_name: 'Bash',
        tool_input: { command: `Get-Content ${longSyncTarget.file}` },
        tool_response: 'export const queued = true\n',
      },
    }).then(res => ({ res, elapsedMs: performance.now() - t2Start }))

    const pingPromise = hookClient.request('ping', {})
    const [longRecall, longHook, pingRes] = await Promise.all([longRecallPromise, longHookPromise, pingPromise])

    const longHookOut = safeJsonParse(longHook.res.result?.content?.[0]?.text)
    const longSyncT2Delivered = !longHook.res.error && !longHook.res.result?.isError &&
      checkSlipMatches(longHookOut, 'PostToolUse', longSyncTarget.id).ok
    const longSyncRecallOk = !longRecall.res.error && !longRecall.res.result?.isError
    const longSyncPingOk = !pingRes.error
    const longSyncZeroStderr = clients.every(c => c.stderr.trim() === '')

    return {
      concurrentTotal: targets.length,
      concurrentFirstDelivered,
      concurrentFirstDeliveryRate: round4(concurrentFirstDelivered / targets.length),
      concurrentErrors,
      concurrentT2P95Ms: percentile(concurrentT2TimesMs, 0.95),
      longSyncBurstRows: burstCount,
      longSyncRecallOk,
      longSyncRecallMs: round2(longRecall.elapsedMs),
      longSyncQueuedT2Ms: round2(longHook.elapsedMs),
      longSyncT2Delivered,
      longSyncPingOk,
      longSyncZeroStderr,
    }
  } finally {
    await Promise.allSettled(clients.map(client => client.close()))
  }
}

export async function runLocalCodexPilot(opts = {}) {
  const small = Boolean(opts.small)
  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const tempRoot = makeTempDir('codex-pilot-')
  const tracker = createProcessTracker()

  try {
    const corpusRoot = path.join(tempRoot, 'corpus')
    const corpusOpts = {
      repoRoot: corpusRoot,
      home: path.join(tempRoot, 'isolated-home'),
      includeLegacy: false,
      env: { AGENT_MEMORY_INJECT_MODE: 'auto' },
    }

    // Build companion plugin and verify < 4096 bytes
    const pluginBuilt = buildCodexLibraryPlugin(path.join(tempRoot, 'marketplace'), {
      repoRoot,
      transport: opts.combined ? 'combined' : 'stdio',
      libraryHome: corpusRoot,
      mode: 'auto',
    })

    const manifest = JSON.parse(fs.readFileSync(path.join(pluginBuilt.pluginDir, '.mcp.json'), 'utf8'))
    const libraryArgs = manifest.mcpServers['agent-memory-library'].args
    const servers = {
      combined: Boolean(opts.combined),
      libraryArgs,
      hookArgs: manifest.mcpServers.codex_library_events?.args ?? libraryArgs,
    }

    // Seed isolated synthetic corpus
    const { rows, cases } = buildCorpusFixtures({ small, corpusSize: opts.corpusSize })
    const syntheticDir = path.join(corpusRoot, 'synthetic')
    fs.mkdirSync(syntheticDir, { recursive: true })
    fs.writeFileSync(
      path.join(syntheticDir, 'stream.jsonl'),
      rows.map(row => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    )
    bootstrapLibrary(corpusOpts)

    let l0Rows = 0
    let l2Cards = 0
    let playbookIds
    {
      using db = openLibraryDb(resolvePaths(corpusOpts).dbPath)
      seedControlCards(db, corpusOpts)
      l0Rows = db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n
      l2Cards = db.prepare('SELECT count(*) AS n FROM cards').get().n
      playbookIds = new Map(
        db.prepare(`SELECT id, json_extract(evidence_json,'$[0]') AS ref FROM cards
          WHERE kind='playbook' AND confidence=0.72`).all().map(r => [r.ref, r.id]),
      )
    }

    const corpusEnv = createIsolatedEnv(tempRoot, corpusRoot)
    const oneShotCount = Number.isInteger(opts.oneShotRuns) && opts.oneShotRuns > 0
      ? opts.oneShotRuns
      : (small ? 3 : 8)

    let t2Total = 0
    let t2Delivered = 0
    let wrongReuse = 0
    let maxSlipBytes = 0
    const commandT2TimesMs = []

    // -----------------------------------------------------------------------
    // Check 1A: One-Shot Command Mode (`node adapters/codex.mjs`)
    // -----------------------------------------------------------------------
    for (let i = 0; i < oneShotCount; i++) {
      const item = cases[i % cases.length]
      const expectedId = playbookIds.get(item.failureRef)
      const payload = {
        hook_event_name: 'PostToolUse',
        session_id: `pilot-cmd-${i}`,
        turn_id: `turn-cmd-${i}`,
        cwd: workspace,
        tool_use_id: `call-cmd-${i}`,
        tool_name: 'Bash',
        tool_input: { command: `Get-Content ${item.file}` },
        tool_response: `// ${item.file}\nexport function parse(buf) { return buf }\n`,
      }
      const run = await runOneShotCommand(CODEX_ADAPTER_PATH, payload, { env: corpusEnv, tracker })
      commandT2TimesMs.push(run.elapsedMs)
      t2Total++
      if (run.status !== 0 || run.stderr.trim() !== '') {
        wrongReuse++
        continue
      }
      const output = safeJsonParse(run.stdout)
      const check = checkSlipMatches(output, 'PostToolUse', expectedId)
      maxSlipBytes = Math.max(maxSlipBytes, check.bytes)
      if (check.ok) t2Delivered++
      if (check.wrongReuse || output === null) wrongReuse++
    }

    // -----------------------------------------------------------------------
    // Check 1B: Resident Stdio `mcp_tool` Mode (`node adapters/codex.mjs --stdio`)
    // -----------------------------------------------------------------------
    const stdioT2GetContentCount = small ? 3 : 10
    const stdioT2RgCount = small ? 2 : 7
    let cursor = oneShotCount
    const pickCase = () => cases[cursor++ % cases.length]

    const stdioClient = startJsonRpcClient(process.execPath, servers.hookArgs, {
      env: corpusEnv,
      tracker,
    })

    let stdioHookToolListCount = -1
    let stdioWarmupMs = 0
    const stdioT2TimesMs = []
    const stdioAllTimesMs = []
    let t1Delivered = false
    let t3Delivered = false
    let stopOk = false
    let stopRoundTripMs
    let readOnlyErrAssertionDeliveryOk = false
    let negativeSamples = 0
    const errAssertionSid = 'pilot-readonly-err-assertion'

    try {
      const initRes = await stdioClient.request('initialize', { protocolVersion: '2025-11-25' })
      const serverName = servers.combined ? 'agent-memory-library' : 'codex_library_events'
      if (initRes.error || initRes.result?.serverInfo?.name !== serverName) {
        throw new Error(`Unexpected codex --stdio initialize response: ${JSON.stringify(initRes)}`)
      }
      stdioClient.notify('notifications/initialized')
      const listRes = await stdioClient.request('tools/list', {})
      const listed = listRes.result?.tools?.map(tool => tool.name).sort()
      const expected = servers.combined ? EXPECTED_LIBRARY_TOOLS : []
      if (JSON.stringify(listed) !== JSON.stringify(expected)) throw new Error('Unexpected tools on hook server')
      stdioHookToolListCount = listed.length
      const pingRes = await stdioClient.request('ping', {})
      if (pingRes.error) throw new Error(`codex --stdio ping failed: ${JSON.stringify(pingRes)}`)

      // Warmup dispatch loads hook-core.mjs + node:sqlite into V8 once before measuring warm round-trips
      const warmStart = performance.now()
      await stdioClient.request('tools/call', {
        name: 'dispatch',
        _meta: { threadId: 'pilot-warmup' },
        arguments: {
          hook_event_name: 'UserPromptSubmit',
          session_id: 'pilot-warmup',
          turn_id: 'turn-warmup',
          cwd: workspace,
          prompt: '好',
        },
      })
      stdioWarmupMs = round2(performance.now() - warmStart)

      const dispatch = async event => {
        const started = performance.now()
        const res = await stdioClient.request('tools/call', {
          name: 'dispatch',
          _meta: { threadId: event.session_id },
          arguments: event,
        })
        const elapsedMs = performance.now() - started
        stdioAllTimesMs.push(elapsedMs)
        if (res.error) throw new Error(`stdio dispatch error: ${JSON.stringify(res.error)}`)
        return { output: JSON.parse(res.result.content[0].text), elapsedMs }
      }

      // 1. T2 zero-error reads via Get-Content
      for (let i = 0; i < stdioT2GetContentCount; i++) {
        const item = pickCase()
        const expectedId = playbookIds.get(item.failureRef)
        const { output, elapsedMs } = await dispatch({
          hook_event_name: 'PostToolUse',
          session_id: `pilot-stdio-gc-${i}`,
          turn_id: `turn-gc-${i}`,
          cwd: workspace,
          tool_use_id: `call-gc-${i}`,
          tool_name: 'Bash',
          tool_input: { command: `Get-Content ${item.file}` },
          tool_response: `// ${item.file}\nexport function decode() { return [] }\n`,
        })
        stdioT2TimesMs.push(elapsedMs)
        t2Total++
        const check = checkSlipMatches(output, 'PostToolUse', expectedId)
        maxSlipBytes = Math.max(maxSlipBytes, check.bytes)
        if (check.ok) t2Delivered++
        if (check.wrongReuse) wrongReuse++
      }

      // 2. T2 zero-error reads via rg
      for (let i = 0; i < stdioT2RgCount; i++) {
        const item = pickCase()
        const expectedId = playbookIds.get(item.failureRef)
        const { output, elapsedMs } = await dispatch({
          hook_event_name: 'PostToolUse',
          session_id: `pilot-stdio-rg-${i}`,
          turn_id: `turn-rg-${i}`,
          cwd: workspace,
          tool_use_id: `call-rg-${i}`,
          tool_name: 'Bash',
          tool_input: { command: `rg -n "decode" ${item.file}` },
          tool_response: `1:export function decode() { return [] }\n`,
        })
        stdioT2TimesMs.push(elapsedMs)
        t2Total++
        const check = checkSlipMatches(output, 'PostToolUse', expectedId)
        maxSlipBytes = Math.max(maxSlipBytes, check.bytes)
        if (check.ok) t2Delivered++
        if (check.wrongReuse) wrongReuse++
      }

      // 3. Read-only test file containing ERR_ASSERTION (must classify as tool_read / T2_read, NOT tool_fail!)
      const errReadItem = pickCase()
      const errReadExpectedId = playbookIds.get(errReadItem.failureRef)
      const errReadInput = { command: `Get-Content ${errReadItem.file}` }
      const errReadResponse = [
        "import assert from 'node:assert/strict'",
        'assert.equal(err.code, "ERR_ASSERTION")',
        'const sampleTap = "not ok 1 - synthetic fixture text"',
      ].join('\n')
      const classified = classifyCodexTool('Bash', errReadInput, errReadResponse, workspace)
      const errReadRes = await dispatch({
        hook_event_name: 'PostToolUse',
        session_id: errAssertionSid,
        turn_id: 'turn-err-read',
        cwd: workspace,
        tool_use_id: 'call-err-read',
        tool_name: 'Bash',
        tool_input: errReadInput,
        tool_response: errReadResponse,
      })
      stdioT2TimesMs.push(errReadRes.elapsedMs)
      t2Total++
      const errReadCheck = checkSlipMatches(errReadRes.output, 'PostToolUse', errReadExpectedId)
      maxSlipBytes = Math.max(maxSlipBytes, errReadCheck.bytes)
      if (errReadCheck.ok) t2Delivered++
      if (errReadCheck.wrongReuse) wrongReuse++
      readOnlyErrAssertionDeliveryOk = classified.eventType === 'tool_read' && errReadCheck.ok

      // 4. T1 prompt
      const t1Item = pickCase()
      const t1ExpectedId = playbookIds.get(t1Item.failureRef)
      const t1Res = await dispatch({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'pilot-stdio-t1',
        turn_id: 'turn-t1',
        cwd: workspace,
        prompt: `请检查 ${t1Item.file} 的边界处理`,
      })
      const t1Check = checkSlipMatches(t1Res.output, 'UserPromptSubmit', t1ExpectedId)
      maxSlipBytes = Math.max(maxSlipBytes, t1Check.bytes)
      t1Delivered = t1Check.ok
      if (t1Check.wrongReuse) wrongReuse++

      // 5. T3 failure
      const t3Item = pickCase()
      const t3ExpectedId = playbookIds.get(t3Item.failureRef)
      const t3Res = await dispatch({
        hook_event_name: 'PostToolUse',
        session_id: 'pilot-stdio-t3',
        turn_id: 'turn-t3',
        cwd: workspace,
        tool_use_id: 'call-t3',
        tool_name: 'Bash',
        tool_input: { command: 'node --test tests/failing.test.mjs' },
        tool_response: `${t3Item.error}\nProcess exited with code 1`,
      })
      const t3Check = checkSlipMatches(t3Res.output, 'PostToolUse', t3ExpectedId)
      maxSlipBytes = Math.max(maxSlipBytes, t3Check.bytes)
      t3Delivered = t3Check.ok
      if (t3Check.wrongReuse) wrongReuse++

      // 6. Stop sync
      const stopRes = await dispatch({
        hook_event_name: 'Stop',
        session_id: 'pilot-stdio-t1',
        turn_id: 'turn-t1',
        cwd: workspace,
        last_assistant_message: 'completed',
      })
      stopRoundTripMs = round2(stopRes.elapsedMs)
      stopOk = !stopRes.output?.hookSpecificOutput

      // 7. Negative cases: Repo B same-name file, excluded file, mutating command, basename-only collision
      const mutateItem = pickCase()
      const negatives = [
        {
          hook_event_name: 'PostToolUse',
          session_id: 'pilot-neg-repo-b',
          turn_id: 'turn-neg-1',
          cwd: 'D:/another/reader',
          tool_use_id: 'call-neg-1',
          tool_name: 'Bash',
          tool_input: { command: `Get-Content ${cases[0].file}` },
          tool_response: 'export const otherRepo = true\n',
        },
        {
          hook_event_name: 'PostToolUse',
          session_id: 'pilot-neg-excluded',
          turn_id: 'turn-neg-2',
          cwd: workspace,
          tool_use_id: 'call-neg-2',
          tool_name: 'Bash',
          tool_input: { command: 'Get-Content src/skip.mjs' },
          tool_response: 'export const skipped = true\n',
        },
        {
          hook_event_name: 'PostToolUse',
          session_id: 'pilot-neg-mutating',
          turn_id: 'turn-neg-3',
          cwd: workspace,
          tool_use_id: 'call-neg-3',
          tool_name: 'Bash',
          tool_input: { command: `cat ${mutateItem.file} > src/out.mjs` },
          tool_response: '',
        },
        {
          hook_event_name: 'PostToolUse',
          session_id: 'pilot-neg-basename',
          turn_id: 'turn-neg-4',
          cwd: workspace,
          tool_use_id: 'call-neg-4',
          tool_name: 'Bash',
          tool_input: { command: 'Get-Content other/variant0.mjs' },
          tool_response: 'export const otherDir = true\n',
        },
      ]
      negativeSamples = negatives.length
      for (const negEvent of negatives) {
        const negRes = await dispatch(negEvent)
        if (negRes.output?.hookSpecificOutput?.additionalContext) {
          wrongReuse++
        }
      }

      if (stdioClient.stderr.trim() !== '') {
        throw new Error(`Unexpected stderr from codex --stdio: ${stdioClient.stderr}`)
      }
    } finally {
      await stdioClient.close()
    }

    // Confirm SQLite injection_log recorded T2_read (never T3_failure) for read-only ERR_ASSERTION file
    let readOnlyWithErrAssertionClassifiedAsRead = false
    {
      using db = openLibraryDb(resolvePaths(corpusOpts).dbPath)
      const triggers = db.prepare('SELECT trigger FROM injection_log WHERE sid=?').all(errAssertionSid).map(r => r.trigger)
      readOnlyWithErrAssertionClassifiedAsRead = (
        readOnlyErrAssertionDeliveryOk &&
        triggers.length === 1 &&
        triggers[0] === 'T2_read'
      )
    }

    // -----------------------------------------------------------------------
    // Check 2: Live MCP library_read + SQLite Delete/Rebuild Recovery
    // -----------------------------------------------------------------------
    const check2 = await runCheck2RecoveryAndMcp(tempRoot, tracker, servers)

    // -----------------------------------------------------------------------
    // Check 3: Sample the working sets of distinct resident processes.
    // -----------------------------------------------------------------------
    const coexistCase = pickCase()
    const check3 = await runCheck3CoexistenceRss(
      tempRoot,
      corpusRoot,
      { recallFile: cases[0].file, stdioFile: coexistCase.file },
      repoRoot,
      tracker,
      servers,
    )

    // -----------------------------------------------------------------------
    // Check 4: Concurrent library_recall + T2 dispatch & long-sync queueing
    // -----------------------------------------------------------------------
    const check4 = await runCheck4ConcurrentAndLongSync(tempRoot, tracker, servers, { small })

    const t2DeliveryRate = t2Total > 0 ? round4(t2Delivered / t2Total) : 0
    const metrics = {
      small,
      transport: servers.combined ? 'combined' : 'stdio',
      stopRoundTripMs,
      l0Rows,
      l2Cards,
      pluginBytes: pluginBuilt.totalBytes,
      commandT2Samples: commandT2TimesMs.length,
      commandT2P50Ms: percentile(commandT2TimesMs, 0.50),
      commandT2P95Ms: percentile(commandT2TimesMs, 0.95),
      stdioWarmupMs,
      stdioDispatchSamples: stdioAllTimesMs.length,
      stdioT2Samples: stdioT2TimesMs.length,
      stdioT2P50Ms: percentile(stdioT2TimesMs, 0.50),
      stdioT2P95Ms: percentile(stdioT2TimesMs, 0.95),
      stdioAllP50Ms: percentile(stdioAllTimesMs, 0.50),
      stdioAllP95Ms: percentile(stdioAllTimesMs, 0.95),
      t2DeliveryRate,
      t1Delivered,
      t3Delivered,
      stopOk,
      negativeSamples,
      wrongReuse,
      maxSlipBytes,
      readOnlyWithErrAssertionClassifiedAsRead,
      recoveryConsistency: check2.recoveryConsistency,
      mcpToolCount: check2.mcpToolCount,
      mcpToolNames: check2.mcpToolNames,
      stdioHookToolListCount,
      rssMeasuredBy: check3.rssMeasuredBy,
      rssMb: check3.rssMb,
      concurrent: check4,
      spawnedPids: tracker.getPids(),
    }

    const longSyncQueueOk = (
      check4.concurrentErrors === 0 &&
      check4.longSyncRecallOk === true &&
      check4.longSyncPingOk === true &&
      check4.longSyncZeroStderr === true &&
      check4.longSyncQueuedT2Ms < 1500 &&
      (!servers.combined || (check4.concurrentFirstDeliveryRate === 1 && check4.longSyncT2Delivered === true))
    )

    const gates = {
      pluginBytes: metrics.pluginBytes < 4096,
      t2DeliveryRate: metrics.t2DeliveryRate >= 0.95,
      t1Delivered: metrics.t1Delivered === true,
      t3Delivered: metrics.t3Delivered === true,
      stopOk: metrics.stopOk === true,
      wrongReuse: metrics.wrongReuse === 0,
      maxSlipBytes: metrics.maxSlipBytes <= 320,
      readOnlyErrAssertion: metrics.readOnlyWithErrAssertionClassifiedAsRead === true,
      recoveryConsistency: metrics.recoveryConsistency === 1,
      mcpToolCount: metrics.mcpToolCount === 7,
      stdioHookToolListCount: metrics.stdioHookToolListCount === (servers.combined ? EXPECTED_LIBRARY_TOOLS.length : 0),
      stdioT2P95Ms: metrics.stdioT2P95Ms < 30,
      longSyncQueueOk,
    }

    return {
      passed: Object.values(gates).every(Boolean),
      gates,
      metrics,
    }
  } finally {
    await tracker.terminateAll()
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

// ---------------------------------------------------------------------------
// Real codex.exe CLI Pilot (only runs when invoked with an existing codexExe)
// ---------------------------------------------------------------------------

export async function runCodexCli(codexExe, args, { cwd, env, tracker, timeoutMs = 30_000 }) {
  const child = tracker.spawnTracked(codexExe, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  let timedOut = false
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true
      tracker.terminateChild(child, 300).finally(() => {
        reject(new Error(`codex CLI timed out after ${timeoutMs}ms: ${args.slice(0, 3).join(' ')}`))
      })
    }, timeoutMs)
    child.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (!timedOut) resolve(code)
    })
    try { child.stdin.end() } catch {}
  })

  if (exitCode !== 0) {
    throw new Error(`codex CLI exited with code ${exitCode} (${args.slice(0, 3).join(' ')}): ${stderr.trim().slice(-1200)}`)
  }
  return { stdout, stderr }
}

export async function trustPluginHooks(codexExe, codexHome, cwd, env, pluginIds, tracker) {
  const targetIds = new Set(pluginIds)

  async function inspectHooks() {
    const client = startJsonRpcClient(codexExe, ['app-server', '--stdio'], {
      cwd,
      env,
      tracker,
      omitJsonRpc: true,
    })
    try {
      const init = await client.request('initialize', {
        clientInfo: { name: 'memory-library-pilot', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      }, 15_000)
      if (init.error) throw new Error(`app-server initialize failed: ${JSON.stringify(init.error)}`)
      client.notify('initialized')
      const listed = await client.request('hooks/list', { cwds: [cwd] }, 15_000)
      if (listed.error) throw new Error(`hooks/list failed: ${JSON.stringify(listed.error)}`)
      const allHooks = (listed.result?.data ?? []).flatMap(entry => entry.hooks ?? [])
      return allHooks.filter(hook => targetIds.has(hook.pluginId))
    } finally {
      await client.close()
    }
  }

  const hooks = await inspectHooks()
  const missingPlugins = [...targetIds].filter(id => !hooks.some(h => h.pluginId === id))
  if (missingPlugins.length > 0) {
    throw new Error(`No hooks discovered for plugins: ${missingPlugins.join(', ')}`)
  }
  const configPath = path.join(codexHome, 'config.toml')
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
  const blocks = []
  for (const h of hooks) {
    const parts = String(h.currentHash ?? '').split('/')
    if (parts.length !== 2) throw new Error(`Unexpected hook hash format for ${h.key}: ${h.currentHash}`)
    const header = `[hooks.state.${JSON.stringify(h.key)}]`
    if (existing.includes(header)) continue
    blocks.push(`${header}\ntrusted_hash = ${JSON.stringify(parts[0])}\ntrusted_content_hash = ${JSON.stringify(parts[1])}`)
  }
  if (blocks.length > 0) {
    fs.appendFileSync(configPath, '\n' + blocks.join('\n\n') + '\n', 'utf8')
  }

  const verified = await inspectHooks()
  if (verified.length !== hooks.length) {
    throw new Error(`Hook count changed after trust registration: expected ${hooks.length}, got ${verified.length}`)
  }
  const untrusted = verified.filter(h => h.trustStatus !== 'trusted')
  if (untrusted.length > 0) {
    throw new Error(`Hooks failed trust verification: ${JSON.stringify(untrusted.map(h => [h.pluginId, h.eventName, h.trustStatus]))}`)
  }
  return verified
}

function sendSseResponse(res, responseId, output, deltaText) {
  const response = {
    id: responseId,
    object: 'response',
    model: 'gpt-5',
    status: 'completed',
    output: [output],
    usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 },
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const events = [
    ['response.created', { response: { ...response, output: [], status: 'in_progress' } }],
    ['response.output_item.added', {
      output_index: 0,
      item: {
        ...output,
        status: 'in_progress',
        ...(output.type === 'function_call' ? { arguments: '' } : { content: [] }),
      },
    }],
    output.type === 'function_call'
      ? ['response.function_call_arguments.delta', { item_id: output.id, output_index: 0, delta: output.arguments }]
      : ['response.output_text.delta', { item_id: output.id, output_index: 0, content_index: 0, delta: deltaText }],
    ['response.output_item.done', { output_index: 0, item: output }],
    ['response.completed', { response }],
  ]
  for (const [type, fields] of events) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  }
  res.end()
}

// Inspect decoded request blocks. Serializing input again escapes the quotes in library_read.
export function hasDeliveredSlip(input, cardId) {
  if (!Array.isArray(input)) return false
  return input.some(item => item?.type === 'message' && item.role === 'developer' &&
    Array.isArray(item.content) && item.content.some(part => {
      if (part?.type !== 'input_text' || typeof part.text !== 'string') return false
      return part.text.split('[记忆索书单 #').slice(1).some(slip =>
        slip.startsWith(cardId + ' |') && slip.includes('library_read("' + cardId + '")'))
    }))
}

export async function runRealCodexCliPilot(opts = {}) {
  const { codexExe, pairs = 3, repoRoot = DEFAULT_REPO_ROOT } = opts ?? {}
  const resolvedCodexExe = resolveCodexExecutable(codexExe)
  if (!Number.isInteger(pairs) || pairs < 1) {
    throw new RangeError(`pairs must be a positive integer, got: ${pairs}`)
  }

  const resolvedRepo = path.resolve(repoRoot)
  const tempRoot = makeTempDir('codex-capture-')
  const tracker = createProcessTracker()
  const projectCwd = path.join(tempRoot, 'project')
  const libraryHome = path.join(tempRoot, 'library-home')
  fs.mkdirSync(path.join(projectCwd, 'src'), { recursive: true })
  fs.mkdirSync(libraryHome, { recursive: true })

  // Local loopback /responses server with switchable scenario state
  let scenario = {
    launchMs: 0,
    firstRequestMs: null,
    requests: [],
    scriptedCommands: [],
    providerError: null,
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.url?.endsWith('/responses') && scenario.firstRequestMs === null) {
        scenario.firstRequestMs = performance.now() - scenario.launchMs
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      if (!req.url?.endsWith('/responses')) {
        res.writeHead(404).end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      scenario.requests.push(body)
      const step = scenario.requests.length
      const scriptedCmd = scenario.scriptedCommands[step - 1]

      if (scriptedCmd) {
        const flatTools = (body.tools ?? []).flatMap(tool => (
          tool.type === 'namespace'
            ? (tool.tools ?? []).map(child => ({ ...child, namespace: tool.name }))
            : [tool]
        ))
        const shell = flatTools.find(tool => ['exec_command', 'shell_command', 'bash'].includes(tool.name))
        if (!shell) {
          scenario.providerError = new Error(`No shell tool exposed by codex: ${flatTools.map(t => t.name).join(', ')}`)
          res.writeHead(500).end()
          return
        }
        const argsObj = shell.name === 'exec_command'
          ? { workdir: projectCwd, cmd: scriptedCmd, yield_time_ms: 10_000 }
          : { workdir: projectCwd, command: scriptedCmd }
        const output = {
          id: `function-${step}`,
          type: 'function_call',
          name: shell.name,
          ...(shell.namespace ? { namespace: shell.namespace } : {}),
          call_id: `pilot-call-${step}`,
          arguments: JSON.stringify(argsObj),
          status: 'completed',
        }
        sendSseResponse(res, `response-${step}`, output, '')
        return
      }

      const replyText = 'PILOT_PROBE_OK'
      const output = {
        id: `message-${step}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: replyText, annotations: [] }],
      }
      sendSseResponse(res, `response-${step}`, output, replyText)
    } catch (err) {
      scenario.providerError = err
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const endpoint = `http://127.0.0.1:${server.address().port}/v1`

    // Initialize disposable git repo & target files for zero-error T2 reads
    await execFileAsync('git', ['init', '--quiet'], { cwd: projectCwd, windowsHide: true })
    fs.writeFileSync(path.join(projectCwd, 'src', 'pilot-target-a.mjs'), 'export const PILOT_MARKER = "alpha"\n', 'utf8')
    fs.writeFileSync(path.join(projectCwd, 'src', 'pilot-target-b.mjs'), 'export const PILOT_MARKER = "beta"\n', 'utf8')

    // Seed two cards matching the two target files
    const libOpts = {
      repoRoot: libraryHome,
      home: path.join(tempRoot, 'isolated-home'),
      includeLegacy: false,
      env: { AGENT_MEMORY_INJECT_MODE: 'auto' },
    }
    const { dbPath, cardsLogPath } = resolvePaths(libOpts)
    let cardA
    let cardB
    {
      using db = openLibraryDb(dbPath)
      cardA = archiveCard(db, cardsLogPath, {
        cwd: projectCwd,
        kind: 'playbook',
        title: 'pilot-target-a 核验边界',
        summary: '修改 pilot-target-a.mjs 前先确认 marker 常量不变。',
        confidence: 0.9,
        anchors: { file: ['src/pilot-target-a.mjs'] },
      }, libOpts).card
      cardB = archiveCard(db, cardsLogPath, {
        cwd: projectCwd,
        kind: 'playbook',
        title: 'pilot-target-b 核验边界',
        summary: '修改 pilot-target-b.mjs 前先核对导出签名。',
        confidence: 0.9,
        anchors: { file: ['src/pilot-target-b.mjs'] },
      }, libOpts).card
    }

    // Build companion plugin marketplace
    const libMarketRoot = path.join(tempRoot, 'lib-marketplace')
    buildCodexLibraryPlugin(libMarketRoot, {
      repoRoot: resolvedRepo,
      transport: opts.combined ? 'combined' : 'stdio',
      libraryHome,
      mode: 'auto',
    })

    const makeCodexEnv = codexHome => buildRealCodexEnv({ codexHome, libraryHome })
    const baseExecArgs = sandboxMode => buildRealCodexExecArgs({ endpoint, sandboxMode })

    // Prepare isolated baseline and enabled CODEX_HOMEs
    const baselineHome = path.join(tempRoot, 'codex-home-baseline')
    const enabledHome = path.join(tempRoot, 'codex-home-enabled')
    const baselineEnv = makeCodexEnv(baselineHome)
    const enabledEnv = makeCodexEnv(enabledHome)

    await runCodexCli(resolvedCodexExe, ['plugin', 'marketplace', 'add', libMarketRoot], { cwd: projectCwd, env: enabledEnv, tracker })
    await runCodexCli(resolvedCodexExe, ['plugin', 'add', 'codex-memory-library@local-agent-memory-library'], { cwd: projectCwd, env: enabledEnv, tracker })
    await trustPluginHooks(resolvedCodexExe, enabledHome, projectCwd, enabledEnv, ['codex-memory-library@local-agent-memory-library'], tracker)

    // 1. Paired Cold-Start Delta (AB / BA interleaved)
    const coldStartBaselineMs = []
    const coldStartEnabledMs = []
    const coldStartDeltaMs = []

    const measureColdStart = async env => {
      scenario = { launchMs: performance.now(), firstRequestMs: null, requests: [], scriptedCommands: [], providerError: null }
      await runCodexCli(
        resolvedCodexExe,
        [...baseExecArgs('read-only'), 'Cold start pilot probe. Reply only PILOT_PROBE_OK. Do not call tools.'],
        { cwd: projectCwd, env, tracker },
      )
      if (scenario.providerError) throw scenario.providerError
      if (scenario.firstRequestMs === null) throw new Error('Loopback /responses server received no request')
      return round2(scenario.firstRequestMs)
    }

    for (let i = 0; i < pairs; i++) {
      let baseMs
      let onMs
      if (i % 2 === 0) {
        baseMs = await measureColdStart(baselineEnv)
        onMs = await measureColdStart(enabledEnv)
      } else {
        onMs = await measureColdStart(enabledEnv)
        baseMs = await measureColdStart(baselineEnv)
      }
      coldStartBaselineMs.push(baseMs)
      coldStartEnabledMs.push(onMs)
      coldStartDeltaMs.push(round2(onMs - baseMs))
    }
    const coldStartDeltaP95Ms = percentile(coldStartDeltaMs, 0.95)

    // 2. Actual /responses HTTP Delivery Verification (zero-error search + file read)
    const [readCmdA, readCmdB] = selectReadProbeCommands({ env: enabledEnv })
    scenario = {
      launchMs: performance.now(),
      firstRequestMs: null,
      requests: [],
      scriptedCommands: [readCmdA, readCmdB],
      providerError: null,
    }
    await runCodexCli(
      resolvedCodexExe,
      [...baseExecArgs('read-only'), 'Inspect the synthetic target files and reply PILOT_PROBE_OK.'],
      { cwd: projectCwd, env: enabledEnv, tracker, timeoutMs: 45_000 },
    )
    if (scenario.providerError) throw scenario.providerError

    const expectedDeliveries = [
      { reqIndex: 1, card: cardA },
      { reqIndex: 2, card: cardB },
    ]
    const deliveries = expectedDeliveries.map(({ reqIndex, card }) =>
      hasDeliveredSlip(scenario.requests[reqIndex]?.input, card.id))
    const deliveredCount = deliveries.filter(Boolean).length
    const actualHttpDeliveryRate = round4(deliveredCount / expectedDeliveries.length)

    // 3. Dual-Plugin Coexistence Check (legacy codex-memory + new codex-memory-library)
    let coexistenceOk = false
    const coexistHome = path.join(tempRoot, 'codex-home-coexist')
    const coexistEnv = makeCodexEnv(coexistHome)
    const legacyInstallPath = path.resolve(resolvedRepo, 'codex-memory', 'install.mjs')
    const { buildMarketplace } = await import(pathToFileURL(legacyInstallPath).href)
    const legacyMarketRoot = buildMarketplace(path.join(tempRoot, 'legacy-marketplace'), {
      nodeStdio: true,
      fromRepo: true,
    })

    await runCodexCli(resolvedCodexExe, ['plugin', 'marketplace', 'add', legacyMarketRoot], { cwd: projectCwd, env: coexistEnv, tracker })
    await runCodexCli(resolvedCodexExe, ['plugin', 'add', 'codex-memory@local-agent-memory'], { cwd: projectCwd, env: coexistEnv, tracker })
    await runCodexCli(resolvedCodexExe, ['plugin', 'marketplace', 'add', libMarketRoot], { cwd: projectCwd, env: coexistEnv, tracker })
    await runCodexCli(resolvedCodexExe, ['plugin', 'add', 'codex-memory-library@local-agent-memory-library'], { cwd: projectCwd, env: coexistEnv, tracker })

    const trustedBoth = await trustPluginHooks(
      resolvedCodexExe,
      coexistHome,
      projectCwd,
      coexistEnv,
      ['codex-memory@local-agent-memory', 'codex-memory-library@local-agent-memory-library'],
      tracker,
    )
    const legacyTrusted = trustedBoth.some(h => h.pluginId === 'codex-memory@local-agent-memory')
    const libraryTrusted = trustedBoth.some(h => h.pluginId === 'codex-memory-library@local-agent-memory-library')

    scenario = {
      launchMs: performance.now(),
      firstRequestMs: null,
      requests: [],
      scriptedCommands: [readCmdB],
      providerError: null,
    }
    const coexistRun = await runCodexCli(
      resolvedCodexExe,
      [...baseExecArgs('read-only'), 'Dual-plugin coexistence check. Reply PILOT_PROBE_OK.'],
      { cwd: projectCwd, env: coexistEnv, tracker, timeoutMs: 45_000 },
    )
    const coexistDelivered = hasDeliveredSlip(scenario.requests[1]?.input, cardB.id)
    const legacyStreamPath = path.join(coexistHome, 'legacy-ledger', 'stream.jsonl')
    const legacyCaptured = fs.existsSync(legacyStreamPath) &&
      fs.readFileSync(legacyStreamPath, 'utf8').includes('Dual-plugin coexistence check.')
    const exposedTools = scenario.requests[0]?.tools ?? []
    const libraryTools = exposedTools.flatMap(tool => tool.tools ?? [tool])
      .map(tool => tool.name).filter(name => name?.startsWith('library_')).sort()
    const libraryVisible = JSON.stringify(libraryTools) === JSON.stringify(EXPECTED_LIBRARY_TOOLS)
    const exposedToolsJson = JSON.stringify(exposedTools)
    const hookServersHidden = !exposedToolsJson.includes('codex_library_events') &&
      !exposedToolsJson.includes('codex_memory_events') && !exposedToolsJson.includes('"name":"dispatch"')
    const hasConflictError = /conflict|duplicate.*server|failed to start mcp/i.test(coexistRun.stderr)
    coexistenceOk = !scenario.providerError && legacyTrusted && libraryTrusted &&
      coexistDelivered && legacyCaptured && libraryVisible && hookServersHidden && !hasConflictError

    const passed = (
      coldStartDeltaP95Ms <= 150 &&
      actualHttpDeliveryRate >= 0.95 &&
      coexistenceOk === true
    )

    return {
      passed,
      codexExe: resolvedCodexExe,
      coldStartBaselineMs,
      coldStartEnabledMs,
      coldStartDeltaMs,
      coldStartDeltaP95Ms,
      deliveries,
      actualHttpDeliveryRate,
      coexistenceOk,
      coexistence: { legacyTrusted, libraryTrusted, coexistDelivered, legacyCaptured, libraryTools, hookServersHidden, hasConflictError },
    }
  } finally {
    try { server.closeAllConnections() } catch {}
    await new Promise(resolve => server.close(() => resolve()))
    await tracker.terminateAll()
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  let small = false
  let combined = false
  let codexExe = null
  let pairs = 3
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--small') {
      small = true
    } else if (arg === '--combined') {
      combined = true
    } else if (arg === '--codex-exe') {
      codexExe = argv[++i] ?? ''
    } else if (arg.startsWith('--codex-exe=')) {
      codexExe = arg.slice('--codex-exe='.length)
    } else if (arg === '--pairs') {
      pairs = Number(argv[++i])
    } else if (arg.startsWith('--pairs=')) {
      pairs = Number(arg.slice('--pairs='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { small, combined, codexExe, pairs }
}

if (import.meta.main) {
  try {
    const { small, combined, codexExe, pairs } = parseCliArgs(process.argv.slice(2))
    const local = await runLocalCodexPilot({ small, combined })
    if (codexExe !== null) {
      const realCodex = await runRealCodexCliPilot({ codexExe, pairs, combined })
      const passed = local.passed && realCodex.passed
      console.log(JSON.stringify({ passed, local, realCodex }, null, 2))
      if (!passed) process.exitCode = 1
    } else {
      console.log(JSON.stringify(local, null, 2))
      if (!local.passed) process.exitCode = 1
    }
  } catch (error) {
    console.error(error?.stack ?? String(error))
    process.exitCode = 1
  }
}
