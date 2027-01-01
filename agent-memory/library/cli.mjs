#!/usr/bin/env node
// Open-access CLI for the Memory Library core (Level 2 hook pipeline + management + adapter conformance harness).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { loadConfig, resolvePaths } from './config.mjs'
import { withOwnerLock } from './ledger/lock.mjs'
import { discoverSources, loadRegistry, registerAgent } from './ledger/sources.mjs'
import { openLibraryDb, verifyPath } from './catalog/db.mjs'
import { bootstrapLibrary, syncSources } from './catalog/sync.mjs'
import { refreshShelves } from './catalog/shelves.mjs'
import { handleHookEvent } from './hook-core.mjs'
import { createMcpHandler } from './mcp-server.mjs'

const BUILTIN_ADAPTERS_DIR = path.join(import.meta.dirname, 'adapters')
const BUILTIN_ADAPTERS = Object.freeze(['codex', 'zcode', 'antigravity'])
const VALID_MODES = new Set(['off', 'shadow', 'auto'])
const VALID_KINDS = new Set(['decision', 'playbook', 'dead_end', 'open_thread'])
const VALID_SCOPES = new Set(['workspace', 'global'])
const VALID_EVENT_TYPES = new Set(['prompt', 'tool_read', 'tool_write', 'tool_fail', 'compact', 'stop'])
const SUBCOMMANDS = new Set(['register', 'agents', 'sync', 'recall', 'archive', 'hook', 'test-adapter'])
const HOOK_MAX_STDIN_BYTES = 2 * 1024 * 1024
const IMPORT_OK_MARKER = '__MEM_LIB_IMPORT_OK__'
const VALUE_FLAGS = new Set([
  '--home', '--library-home', '--repo-root', '--os-home',
  '--agent', '--ledger', '--adapter', '--mode',
  '--budget-ms', '--max-rows', '--max-bytes',
  '--query', '--cwd', '--kind', '--scope', '--shelf', '--limit',
  '--title', '--summary', '--action-hint', '--condition', '--exclusion',
  '--evidence', '--file', '--dir', '--symbol', '--cmd', '--error',
  '--supersedes', '--event-id', '--dedupe-key', '--fixture', '--timeout-ms',
])
const FREE_TEXT_FLAGS = new Set([
  '--query', '--title', '--summary', '--action-hint', '--condition', '--exclusion', '--error',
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

function notifyError(opts, error) {
  try {
    opts?.onError?.(error)
  } catch {}
}

function parsePositiveInt(raw, flagName) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) throw new Error(`${flagName} 必须是正整数: ${raw}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${flagName} 必须是正整数: ${raw}`)
  return value
}

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value === '') {
    throw new Error(`${flag} 缺少参数值`)
  }
  if (!FREE_TEXT_FLAGS.has(flag) && value.startsWith('--')) {
    throw new Error(`${flag} 缺少参数值`)
  }
  return value
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function expandTildePath(input, homeDir = os.homedir()) {
  const text = String(input ?? '').trim()
  if (!text) return ''
  if (text === '~') return path.resolve(homeDir)
  if (text.startsWith('~/') || text.startsWith('~\\')) {
    return path.resolve(homeDir, text.slice(2))
  }
  return path.resolve(text)
}

function stripLegacyEnv(env) {
  const stripped = new Set(LEGACY_ENV_KEYS.map(k => k.toUpperCase()))
  const clean = {}
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || stripped.has(k.toUpperCase())) continue
    clean[k] = v
  }
  return clean
}

function isHookInvocation(argv = []) {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') return false
    if (token === '-h' || token === '--help') continue
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      const flag = eq > 0 ? token.slice(0, eq) : token
      if (eq < 0 && VALUE_FLAGS.has(flag)) i++
      continue
    }
    if (token.startsWith('-')) continue
    return token === 'hook'
  }
  return false
}

function buildCoreOpts(flags = {}, runtimeOpts = {}) {
  const baseEnv = runtimeOpts.env ?? process.env
  const explicitRoot = flags.home ?? flags.libraryHome ?? flags.repoRoot ?? runtimeOpts.repoRoot
  const explicitIncludeLegacy = flags.includeLegacy === true || runtimeOpts.includeLegacy === true
  const env = (explicitRoot && !explicitIncludeLegacy) ? stripLegacyEnv(baseEnv) : { ...baseEnv }
  const opts = { env }

  if (explicitRoot) {
    const resolvedRoot = path.resolve(String(explicitRoot))
    opts.repoRoot = resolvedRoot
    env.AGENT_MEMORY_HOME = resolvedRoot
  }

  if (flags.osHome ?? runtimeOpts.home) {
    opts.home = path.resolve(String(flags.osHome ?? runtimeOpts.home))
  }

  if (flags.mode !== undefined && flags.mode !== null) {
    const mode = String(flags.mode).trim().toLowerCase()
    if (!VALID_MODES.has(mode)) throw new Error(`不支持的注入模式: ${flags.mode}`)
    env.AGENT_MEMORY_INJECT_MODE = mode
  }

  if (flags.noLegacy) opts.includeLegacy = false
  else if (flags.includeLegacy) opts.includeLegacy = true
  else if (typeof runtimeOpts.includeLegacy === 'boolean') opts.includeLegacy = runtimeOpts.includeLegacy
  else if (explicitRoot && !flags.osHome && !runtimeOpts.home) opts.includeLegacy = false

  if (runtimeOpts.registryJSON !== undefined) opts.registryJSON = runtimeOpts.registryJSON
  if (runtimeOpts.identityLine !== undefined) opts.identityLine = runtimeOpts.identityLine
  if (runtimeOpts.cwd !== undefined) opts.cwd = runtimeOpts.cwd
  if (runtimeOpts.onError !== undefined) opts.onError = runtimeOpts.onError
  return opts
}

function unwrapMcpResult(response, toolName) {
  if (response?.error) {
    throw new Error(response.error.message || `${toolName} failed`)
  }
  const result = response?.result
  const text = result?.content?.[0]?.text ?? ''
  if (result?.isError) {
    throw new Error(text || `${toolName} returned an error`)
  }
  if (!text) return {}
  return JSON.parse(text)
}

function readStdinSafe(runtimeOpts = {}, { maxBytes = Infinity } = {}) {
  if (typeof runtimeOpts.stdinText === 'string') {
    const buf = Buffer.from(runtimeOpts.stdinText, 'utf8')
    if (buf.length > maxBytes) return { text: '', overflow: true }
    return { text: runtimeOpts.stdinText, overflow: false }
  }
  try {
    if (!Number.isFinite(maxBytes)) {
      return { text: fs.readFileSync(0, 'utf8'), overflow: false }
    }
    const chunks = []
    let total = 0
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1))
    for (;;) {
      let bytesRead = 0
      try {
        bytesRead = fs.readSync(0, buf, 0, buf.length, null)
      } catch (error) {
        if (error?.code === 'EAGAIN') continue
        if (error?.code === 'EOF') break
        throw error
      }
      if (bytesRead <= 0) break
      total += bytesRead
      if (total > maxBytes) return { text: '', overflow: true }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)))
    }
    return { text: Buffer.concat(chunks, total).toString('utf8'), overflow: false }
  } catch {
    return { text: '', overflow: false }
  }
}

function writeAllStdout(text) {
  try {
    const buf = Buffer.from(String(text), 'utf8')
    let sent = 0
    while (sent < buf.length) {
      const written = fs.writeSync(1, buf, sent, buf.length - sent)
      if (written <= 0) break
      sent += written
    }
  } catch {}
}

function percentile(values, ratio) {
  if (!values.length) return 0
  const sorted = values.toSorted((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return Number(sorted[idx].toFixed(2))
}

function withTimeout(promise, timeoutMs, label) {
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function createIsolatedSubprocessEnv(tempRoot, libraryHome, mode = 'shadow') {
  const isolatedHome = path.join(tempRoot, 'isolated-home')
  const isolatedTmp = path.join(tempRoot, 'tmp')
  fs.mkdirSync(isolatedHome, { recursive: true })
  fs.mkdirSync(isolatedTmp, { recursive: true })
  return {
    ...stripLegacyEnv(process.env),
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    CODEX_HOME: path.join(isolatedHome, '.codex'),
    TMP: isolatedTmp,
    TEMP: isolatedTmp,
    TMPDIR: isolatedTmp,
    AGENT_MEMORY_HOME: libraryHome,
    AGENT_MEMORY_INJECT_MODE: mode,
  }
}

function mergeAnchorFlag(anchors, key, value) {
  if (!Array.isArray(anchors[key])) anchors[key] = []
  anchors[key].push(value)
}

function mergeStringArray(existing, additions, fieldName) {
  if (existing === undefined || existing === null) return [...additions]
  if (!Array.isArray(existing)) {
    throw new Error(`--stdin 中的 ${fieldName} 必须是数组`)
  }
  return [...existing, ...additions]
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const flags = {
    home: null,
    libraryHome: null,
    repoRoot: null,
    osHome: null,
    noLegacy: false,
    includeLegacy: false,
    json: false,
    help: false,
    agent: null,
    ledger: null,
    adapter: null,
    mode: null,
    bounded: false,
    budgetMs: null,
    maxRows: null,
    maxBytes: null,
    query: null,
    cwd: null,
    allWorkspaces: false,
    kind: null,
    scope: null,
    shelf: null,
    limit: null,
    includeDemoted: true,
    title: null,
    summary: null,
    actionHint: null,
    conditions: [],
    exclusions: [],
    evidenceRefs: [],
    anchors: {},
    supersedes: null,
    pinned: null,
    eventId: null,
    dedupeKey: null,
    stdin: false,
    fixture: null,
    timeoutMs: 5000,
  }
  const positionals = []
  let command = null
  let stopParsing = false

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    if (!stopParsing && raw === '--') {
      stopParsing = true
      continue
    }
    if (!command && !stopParsing && !raw.startsWith('-')) {
      command = raw
      continue
    }
    if (!stopParsing && (raw === '--help' || raw === '-h')) {
      flags.help = true
      continue
    }
    if (stopParsing || !raw.startsWith('-')) {
      positionals.push(raw)
      continue
    }

    const eq = raw.indexOf('=')
    const hasEq = eq > 0
    const flag = hasEq ? raw.slice(0, eq) : raw
    const getVal = () => {
      if (hasEq) {
        const val = raw.slice(eq + 1)
        if (!val) throw new Error(`${flag} 缺少参数值`)
        return val
      }
      const val = readFlagValue(argv, i, flag)
      i++
      return val
    }

    switch (flag) {
      case '--home': flags.home = getVal(); break
      case '--library-home': flags.libraryHome = getVal(); break
      case '--repo-root': flags.repoRoot = getVal(); break
      case '--os-home': flags.osHome = getVal(); break
      case '--no-legacy': flags.noLegacy = true; break
      case '--include-legacy': flags.includeLegacy = true; break
      case '--json': flags.json = true; break
      case '--agent': flags.agent = getVal(); break
      case '--ledger': flags.ledger = getVal(); break
      case '--adapter': flags.adapter = getVal(); break
      case '--mode': flags.mode = getVal(); break
      case '--bounded': flags.bounded = true; break
      case '--budget-ms': flags.budgetMs = parsePositiveInt(getVal(), flag); break
      case '--max-rows': flags.maxRows = parsePositiveInt(getVal(), flag); break
      case '--max-bytes': flags.maxBytes = parsePositiveInt(getVal(), flag); break
      case '--query': flags.query = getVal(); break
      case '--cwd': flags.cwd = getVal(); break
      case '--all-workspaces': flags.allWorkspaces = true; break
      case '--kind': flags.kind = getVal(); break
      case '--scope': flags.scope = getVal(); break
      case '--shelf': flags.shelf = getVal(); break
      case '--limit': flags.limit = parsePositiveInt(getVal(), flag); break
      case '--no-demoted': flags.includeDemoted = false; break
      case '--title': flags.title = getVal(); break
      case '--summary': flags.summary = getVal(); break
      case '--action-hint': flags.actionHint = getVal(); break
      case '--condition': flags.conditions.push(getVal()); break
      case '--exclusion': flags.exclusions.push(getVal()); break
      case '--evidence': flags.evidenceRefs.push(getVal()); break
      case '--file': mergeAnchorFlag(flags.anchors, 'file', getVal()); break
      case '--dir': mergeAnchorFlag(flags.anchors, 'dir', getVal()); break
      case '--symbol': mergeAnchorFlag(flags.anchors, 'symbol', getVal()); break
      case '--cmd': mergeAnchorFlag(flags.anchors, 'cmd', getVal()); break
      case '--error': mergeAnchorFlag(flags.anchors, 'error', getVal()); break
      case '--supersedes': flags.supersedes = getVal(); break
      case '--pinned': flags.pinned = true; break
      case '--event-id': flags.eventId = getVal(); break
      case '--dedupe-key': flags.dedupeKey = getVal(); break
      case '--stdin': flags.stdin = true; break
      case '--fixture': flags.fixture = getVal(); break
      case '--timeout-ms': flags.timeoutMs = parsePositiveInt(getVal(), flag); break
      default:
        throw new Error(`未知参数: ${flag}`)
    }
  }

  return { command, flags, positionals }
}

export function cmdRegister(flags = {}, runtimeOpts = {}) {
  const name = typeof flags.agent === 'string' ? flags.agent.trim() : ''
  if (!name) throw new Error('register 需要 --agent <name>')
  const opts = buildCoreOpts(flags, runtimeOpts)
  const homeDir = opts.home ?? os.homedir()
  const ledgerDir = typeof flags.ledger === 'string' && flags.ledger.trim()
    ? expandTildePath(flags.ledger, homeDir)
    : undefined
  const adapterPath = typeof flags.adapter === 'string' && flags.adapter.trim()
    ? expandTildePath(flags.adapter, homeDir)
    : undefined
  if (!ledgerDir && !adapterPath) {
    throw new Error('register 至少需要提供 --ledger <dir> 或 --adapter <path> 之一')
  }

  const paths = resolvePaths(opts)
  verifyPath(paths.registryPath)
  fs.mkdirSync(paths.libraryDir, { recursive: true })

  const entry = { name }
  if (ledgerDir) entry.ledgerDir = ledgerDir
  if (adapterPath) entry.adapterPath = adapterPath

  const updated = withOwnerLock(paths.libraryDir, '.registry.lock', { timeoutMs: 2000 }, () =>
    registerAgent(paths.registryPath, entry),
  )
  const normalizedName = name.toLowerCase()
  const record = updated.agents[normalizedName]
  const warnings = []
  if (record?.ledgerDir && !fs.existsSync(record.ledgerDir)) {
    warnings.push(`ledgerDir 暂不存在: ${record.ledgerDir}`)
  }
  if (record?.adapterPath && !fs.existsSync(record.adapterPath)) {
    warnings.push(`adapterPath 暂不存在: ${record.adapterPath}`)
  }
  return { ok: true, registryPath: paths.registryPath, agent: record, warnings }
}

export function cmdAgents(flags = {}, runtimeOpts = {}) {
  const opts = buildCoreOpts(flags, runtimeOpts)
  const paths = resolvePaths(opts)
  const registry = loadRegistry(paths.registryPath)
  const sources = discoverSources(opts)
  const map = new Map()

  const ensure = (name) => {
    const key = String(name).toLowerCase()
    if (!map.has(key)) {
      map.set(key, {
        name: key,
        origins: new Set(),
        registered: false,
        registeredAt: null,
        ledgerDir: null,
        ledgerExists: null,
        adapterPath: null,
        adapterExists: null,
        builtinAdapterPath: null,
        stores: [],
      })
    }
    return map.get(key)
  }

  for (const name of BUILTIN_ADAPTERS) {
    const candidate = path.join(BUILTIN_ADAPTERS_DIR, `${name}.mjs`)
    if (!fs.existsSync(candidate)) continue
    const rec = ensure(name)
    rec.origins.add('builtin')
    rec.builtinAdapterPath = candidate
  }

  for (const [name, entry] of Object.entries(registry.agents)) {
    const rec = ensure(name)
    rec.origins.add('registry')
    rec.registered = true
    rec.registeredAt = entry.registeredAt ?? null
    if (entry.ledgerDir) {
      rec.ledgerDir = entry.ledgerDir
      rec.ledgerExists = fs.existsSync(entry.ledgerDir)
    }
    if (entry.adapterPath) {
      rec.adapterPath = entry.adapterPath
      rec.adapterExists = fs.existsSync(entry.adapterPath)
    }
  }

  for (const src of sources) {
    const rec = ensure(src.source)
    rec.origins.add(src.origin)
    rec.stores.push({
      storeKey: src.storeKey,
      kind: src.kind,
      workspace: src.workspace,
      filePath: src.filePath,
      origin: src.origin,
    })
  }

  const agents = [...map.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(rec => ({ ...rec, origins: [...rec.origins].sort() }))

  return { repoRoot: paths.repoRoot, registryPath: paths.registryPath, agents }
}

export function cmdSync(flags = {}, runtimeOpts = {}) {
  const opts = buildCoreOpts(flags, runtimeOpts)
  const useBounded = Boolean(flags.bounded || flags.budgetMs || flags.maxRows || flags.maxBytes)
  const config = loadConfig(opts)
  const paths = resolvePaths(opts)
  if (!useBounded) {
    const totals = bootstrapLibrary(opts)
    using db = openLibraryDb(paths.dbPath, { busyTimeoutMs: config.writeBusyTimeoutMs })
    refreshShelves(db, { force: true })
    const shelves = db.prepare('SELECT count(*) AS n FROM shelves').get().n
    return { mode: 'full', ...totals, shelves }
  }
  using db = openLibraryDb(paths.dbPath, { busyTimeoutMs: config.writeBusyTimeoutMs })
  // Rely on syncSources to replay library:cards under the same time/row/byte budgets.
  const stats = syncSources(db, {
    ...opts,
    config,
    ...(flags.budgetMs ? { maxDurationMs: flags.budgetMs } : {}),
    ...(flags.maxRows ? { maxTotalRows: flags.maxRows } : {}),
    ...(flags.maxBytes ? { maxTotalBytes: flags.maxBytes } : {}),
  })
  const cards = db.prepare('SELECT count(*) AS n FROM cards').get().n
  return { mode: 'bounded', ...stats, cards }
}

export async function cmdRecall(flags = {}, positionals = [], runtimeOpts = {}) {
  if (flags.query != null && positionals.length > 0) {
    throw new Error('recall 不能同时传 --query 和位置参数查询词')
  }
  const query = flags.query ?? positionals.join(' ').trim()
  if (!query) throw new Error('recall 需要查询词，例如: recall "重试覆盖" --cwd <项目路径>')
  if (flags.kind && !VALID_KINDS.has(flags.kind)) throw new Error(`无效 kind: ${flags.kind}`)
  if (flags.scope && !VALID_SCOPES.has(flags.scope)) throw new Error(`无效 scope: ${flags.scope}`)
  if (flags.limit != null && (flags.limit < 1 || flags.limit > 50)) {
    throw new Error('--limit 必须在 1..50 之间')
  }

  const args = { query }
  if (flags.cwd) args.cwd = flags.cwd
  if (flags.allWorkspaces) args.all_workspaces = true
  if (flags.kind) args.kind = flags.kind
  if (flags.scope) args.scope = flags.scope
  if (flags.shelf) args.shelf = flags.shelf
  if (flags.limit != null) args.limit = flags.limit
  if (flags.includeDemoted === false) args.include_demoted = false

  const opts = buildCoreOpts(flags, runtimeOpts)
  const handler = createMcpHandler({ ...opts, agent: 'cli' })
  try {
    const response = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'library_recall', arguments: args },
    })
    return unwrapMcpResult(response, 'library_recall')
  } finally {
    handler.close()
  }
}

export async function cmdArchive(flags = {}, runtimeOpts = {}) {
  let payload = {}
  if (flags.stdin) {
    const { text } = readStdinSafe(runtimeOpts)
    const rawText = text.trim()
    if (!rawText) throw new Error('--stdin 已开启，但标准输入为空')
    let parsed
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''))
    } catch (error) {
      throw new Error(`--stdin JSON 解析失败: ${error.message}`)
    }
    if (!isPlainObject(parsed)) throw new Error('--stdin 必须是 JSON 对象')
    payload = { ...parsed }
  }

  const args = { ...payload }
  if (flags.kind != null) args.kind = flags.kind
  if (flags.title != null) args.title = flags.title
  if (flags.summary != null) args.summary = flags.summary
  if (flags.actionHint != null) args.action_hint = flags.actionHint
  if (flags.conditions !== undefined && Array.isArray(flags.conditions) && flags.conditions.length) {
    args.conditions = mergeStringArray(args.conditions, flags.conditions, 'conditions')
  } else if (args.conditions !== undefined && !Array.isArray(args.conditions)) {
    throw new Error('--stdin 中的 conditions 必须是数组')
  }
  if (flags.exclusions !== undefined && Array.isArray(flags.exclusions) && flags.exclusions.length) {
    args.exclusions = mergeStringArray(args.exclusions, flags.exclusions, 'exclusions')
  } else if (args.exclusions !== undefined && !Array.isArray(args.exclusions)) {
    throw new Error('--stdin 中的 exclusions 必须是数组')
  }
  if (flags.evidenceRefs !== undefined && Array.isArray(flags.evidenceRefs) && flags.evidenceRefs.length) {
    args.evidence_refs = mergeStringArray(args.evidence_refs, flags.evidenceRefs, 'evidence_refs')
  } else if (args.evidence_refs !== undefined && !Array.isArray(args.evidence_refs)) {
    throw new Error('--stdin 中的 evidence_refs 必须是数组')
  }
  if (isPlainObject(flags.anchors) && Object.keys(flags.anchors).length) {
    if (args.anchors !== undefined && !isPlainObject(args.anchors)) {
      throw new Error('--stdin 中的 anchors 必须是对象')
    }
    const merged = isPlainObject(args.anchors) ? { ...args.anchors } : {}
    for (const [k, list] of Object.entries(flags.anchors)) {
      merged[k] = mergeStringArray(merged[k], list, `anchors.${k}`)
    }
    args.anchors = merged
  } else if (args.anchors !== undefined && !isPlainObject(args.anchors)) {
    throw new Error('--stdin 中的 anchors 必须是对象')
  }
  if (flags.cwd != null) args.cwd = flags.cwd
  if (flags.scope != null) args.scope = flags.scope
  if (flags.supersedes != null) args.supersedes = flags.supersedes
  if (flags.pinned != null) args.pinned = flags.pinned
  if (flags.eventId != null) args.eventId = flags.eventId
  if (flags.dedupeKey != null) args.dedupeKey = flags.dedupeKey

  if (!args.kind || !VALID_KINDS.has(args.kind)) throw new Error('archive 需要有效的 --kind (decision|playbook|dead_end|open_thread)')
  if (!args.title || typeof args.title !== 'string') throw new Error('archive 需要 --title')
  if (!args.summary || typeof args.summary !== 'string') throw new Error('archive 需要 --summary')

  const opts = buildCoreOpts(flags, runtimeOpts)
  const handler = createMcpHandler({ ...opts, agent: flags.agent || 'cli' })
  try {
    const response = await handler.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'library_archive', arguments: args },
    })
    return unwrapMcpResult(response, 'library_archive')
  } finally {
    handler.close()
  }
}

export async function cmdHook(flags = {}, runtimeOpts = {}) {
  let opts = runtimeOpts
  let fallbackMode = 'shadow'
  try {
    opts = buildCoreOpts(flags, runtimeOpts)
    fallbackMode = loadConfig(opts).mode
  } catch (error) {
    notifyError(runtimeOpts, error)
    return { syncedRows: 0, mode: fallbackMode, injectText: null, matchedCards: [] }
  }

  const fallback = { syncedRows: 0, mode: fallbackMode, injectText: null, matchedCards: [] }
  const { text, overflow } = readStdinSafe(runtimeOpts, { maxBytes: HOOK_MAX_STDIN_BYTES })
  if (overflow) {
    notifyError(opts, new Error(`hook stdin exceeded ${HOOK_MAX_STDIN_BYTES} bytes`))
    return fallback
  }
  const rawText = text.trim()
  if (!rawText) return fallback

  let payload
  try {
    payload = JSON.parse(rawText.replace(/^\uFEFF/, ''))
  } catch (error) {
    notifyError(opts, error)
    return fallback
  }
  if (!isPlainObject(payload)) return fallback

  const adapter = String(flags.agent || payload.adapter || '').trim()
  const eventType = String(payload.eventType || '').trim()
  const sid = String(payload.sid || '').trim()
  if (!adapter || !sid || !VALID_EVENT_TYPES.has(eventType)) return fallback

  const event = { ...payload, adapter, eventType, sid }
  try {
    const result = await handleHookEvent(event, opts)
    if (!isPlainObject(result)) return fallback
    return {
      syncedRows: Number.isFinite(result.syncedRows) ? result.syncedRows : 0,
      mode: typeof result.mode === 'string' ? result.mode : fallbackMode,
      injectText: typeof result.injectText === 'string' ? result.injectText : null,
      matchedCards: Array.isArray(result.matchedCards) ? result.matchedCards : [],
    }
  } catch (error) {
    notifyError(opts, error)
    return fallback
  }
}

function loadFixtureFile(fixturePath) {
  const resolved = path.resolve(fixturePath)
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''))
  if (Array.isArray(raw)) return { payloads: raw, expectInject: false }
  if (isPlainObject(raw) && Array.isArray(raw.payloads)) {
    return { payloads: raw.payloads, expectInject: Boolean(raw.expectInject) }
  }
  throw new Error(`--fixture 必须是 JSON 数组或 { payloads: [...] } 对象: ${resolved}`)
}

function discoverInProcessRunner(mod) {
  if (mod?.default && typeof mod.default.runPayload === 'function') {
    return { kind: 'adapter', name: mod.default.name || 'default', run: (raw, opts) => mod.default.runPayload(raw, opts) }
  }
  for (const [key, val] of Object.entries(mod ?? {})) {
    if (key.endsWith('Adapter') && val && typeof val.runPayload === 'function') {
      return { kind: 'adapter', name: val.name || key, run: (raw, opts) => val.runPayload(raw, opts) }
    }
  }
  for (const [key, val] of Object.entries(mod ?? {})) {
    if (typeof val === 'function' && /^handle.*Payload$/.test(key)) {
      return { kind: 'payloadHandler', name: key, run: (raw, opts) => val(raw, opts) }
    }
  }
  return null
}

function defaultProbes(runnerName, workspaceDir, artifactDir) {
  const sampleFile = path.join(workspaceDir, 'src', 'demo.mjs')
  const lower = String(runnerName ?? '').toLowerCase()
  const agPrompt = {
    hookEventName: 'PreInvocation',
    invocationNum: 0,
    conversationId: 'probe-ag-1',
    workspacePaths: [workspaceDir],
    artifactDirectoryPath: artifactDir,
    lastUserInput: '请检查 src/demo.mjs',
  }
  const agPostTool = {
    hookEventName: 'PostToolUse',
    conversationId: 'probe-ag-2',
    workspacePaths: [workspaceDir],
    artifactDirectoryPath: artifactDir,
    stepIdx: 1,
    toolCall: { name: 'read_file', args: { Path: sampleFile } },
  }
  const agFollowup = {
    hookEventName: 'PreInvocation',
    invocationNum: 1,
    conversationId: 'probe-ag-2',
    workspacePaths: [workspaceDir],
    artifactDirectoryPath: artifactDir,
  }
  const hookPostTool = {
    hook_event_name: 'PostToolUse',
    session_id: 'probe-hook-1',
    cwd: workspaceDir,
    tool_name: 'Read',
    tool_input: { file_path: sampleFile },
    tool_response: 'export const ok = true',
  }
  const stdRead = {
    eventType: 'tool_read',
    sid: 'probe-std-1',
    cwd: workspaceDir,
    tool: { name: 'Read', paths: [sampleFile] },
  }
  if (lower.includes('antigravity')) return [agPrompt, agPostTool, agFollowup]
  if (lower === 'codex' || lower === 'zcode') return [hookPostTool]
  return [stdRead, hookPostTool, agPrompt, agPostTool, agFollowup]
}

function validateJsonOutput(stdout, allowEmpty) {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) return allowEmpty ? { ok: true, value: null } : { ok: false, reason: 'stdout 为空' }
  try {
    const parsed = JSON.parse(trimmed)
    if (!isPlainObject(parsed)) return { ok: false, reason: 'stdout JSON 不是对象' }
    return { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, reason: `stdout 不是合法 JSON: ${error.message}` }
  }
}

export async function testAdapter(adapterPathInput, opts = {}) {
  if (typeof adapterPathInput !== 'string' || !adapterPathInput.trim()) {
    throw new Error('test-adapter 需要适配器文件路径')
  }
  const adapterPath = path.resolve(adapterPathInput)
  const timeoutMs = opts.timeoutMs ?? 5000
  const fixture = opts.fixture ? loadFixtureFile(opts.fixture) : null

  const checks = []
  const record = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail })

  const stat = fs.statSync(adapterPath, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) {
    record('file_exists', false, `找不到适配器文件: ${adapterPath}`)
    return { passed: false, adapterPath, adapterName: null, runnerKind: null, checks, metrics: {} }
  }
  record('file_exists', true, adapterPath)

  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mem-lib-test-adapter-')))
  const libraryHome = path.join(tempRoot, 'library-home')
  const workspaceDir = path.join(tempRoot, 'workspace')
  const artifactDir = path.join(tempRoot, 'artifact')
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(artifactDir, 'scratch'), { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'src', 'demo.mjs'), 'export const demo = 1\n', 'utf8')

  const metrics = {
    subprocessSamples: 0,
    subprocessP50Ms: 0,
    subprocessMaxMs: 0,
    inProcessSamples: 0,
    inProcessP95Ms: 0,
  }
  let adapterName = null
  let runnerKind = null

  try {
    const isoEnv = createIsolatedSubprocessEnv(tempRoot, libraryHome, 'shadow')
    const autoEnv = createIsolatedSubprocessEnv(tempRoot, libraryHome, 'auto')
    const isJs = /\.(?:mjs|cjs|js)$/i.test(adapterPath)

    if (!isJs) {
      record('subprocess_fail_open', false, '非 JS 适配器暂不支持自动子进程探测')
      return { passed: false, adapterPath, adapterName, runnerKind, checks, metrics }
    }

    // Check 2: subprocess fail-open on empty/malformed/primitive/unknown payloads.
    const subInputs = [
      ['empty', ''],
      ['broken_json', '{broken json'],
      ['null_literal', 'null'],
      ['unknown_event', JSON.stringify({ hook_event_name: '__unknown_probe__', session_id: 'probe-1' })],
    ]
    const times = []
    const subErrors = []
    for (const [label, input] of subInputs) {
      const started = performance.now()
      const res = spawnSync(process.execPath, [adapterPath], {
        input,
        env: isoEnv,
        cwd: tempRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
      })
      const elapsed = performance.now() - started
      times.push(elapsed)
      if (res.error) {
        subErrors.push(`${label}: ${res.error.message}`)
        continue
      }
      if (res.status !== 0) {
        subErrors.push(`${label}: exit=${res.status}`)
        continue
      }
      const checked = validateJsonOutput(res.stdout, true)
      if (!checked.ok) {
        subErrors.push(`${label}: ${checked.reason}`)
      }
    }
    metrics.subprocessSamples = times.length
    metrics.subprocessP50Ms = percentile(times, 0.5)
    metrics.subprocessMaxMs = Number(Math.max(0, ...times).toFixed(2))
    const subOk = subErrors.length === 0
    record(
      'subprocess_fail_open',
      subOk,
      subOk ? `4/4 退出码 0（p50=${metrics.subprocessP50Ms}ms, max=${metrics.subprocessMaxMs}ms）` : subErrors.join('; '),
    )
    record(
      'subprocess_timeout',
      metrics.subprocessMaxMs <= timeoutMs,
      `max=${metrics.subprocessMaxMs}ms / limit=${timeoutMs}ms`,
    )

    // Probe module import in an isolated child first so top-level process.exit(0)
    // or real env reads cannot kill or contaminate the harness process.
    let runner = null
    if (!subOk) {
      record('in_process_contract', false, '子进程 fail-open 未通过，跳过进程内导入以免宿主退出')
    } else {
      const fileUrl = pathToFileURL(adapterPath).href
      const importProbe = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `await import(process.argv[1]); console.log(${JSON.stringify(IMPORT_OK_MARKER)})`, fileUrl],
        { env: isoEnv, cwd: tempRoot, encoding: 'utf8', windowsHide: true, timeout: timeoutMs },
      )
      const importProbeOk = !importProbe.error
        && importProbe.status === 0
        && String(importProbe.stdout ?? '').includes(IMPORT_OK_MARKER)
      if (!importProbeOk) {
        const detail = importProbe.error?.message
          || (importProbe.status !== 0 ? `exit=${importProbe.status}` : '模块顶层可能调用了 process.exit(0)')
        record('in_process_import', false, `隔离导入探针失败: ${detail}`)
      } else {
        let mod = null
        try {
          mod = await withTimeout(import(fileUrl), timeoutMs, 'adapter import')
        } catch (error) {
          record('in_process_import', false, `导入失败: ${error.message}`)
        }
        if (mod) {
          runner = discoverInProcessRunner(mod)
        }
      }
    }

    if (runner) {
      adapterName = runner.name
      runnerKind = runner.kind
      const probes = fixture ? fixture.payloads : defaultProbes(runner.name, workspaceDir, artifactDir)
      if (probes.length === 0) {
        record('fixture_valid', false, '--fixture payloads 不能为空')
      } else {
        const cardId = 'C-test0001'
        const slipToken = `#${cardId}`
        const mockSlip = `[记忆索书单 ${slipToken}] 仅限测试\n摘要(非全文): 保留 demo 导出。`

        // 3a: malformed inputs never throw and return JSON-serializable values.
        const badInputs = [null, undefined, {}, 'str', { bad: 1 }]
        const badErrors = []
        for (const bad of badInputs) {
          try {
            const out = await withTimeout(runner.run(bad, {
              repoRoot: libraryHome,
              env: isoEnv,
              handleHookEvent: async () => ({ syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [] }),
            }), timeoutMs, 'malformed probe')
            JSON.stringify(out)
          } catch (error) {
            badErrors.push(error.message)
          }
        }
        record('in_process_malformed', badErrors.length === 0, badErrors.length ? badErrors.join('; ') : '5/5 安全返回')

        // 3b: throwing core must fail-open and actually be reached by at least one probe.
        const throwErrors = []
        let throwCalls = 0
        for (const probe of probes) {
          try {
            const out = await withTimeout(runner.run(probe, {
              repoRoot: libraryHome,
              env: autoEnv,
              config: { mode: 'auto' },
              handleHookEvent: async () => {
                throwCalls++
                throw new Error('simulated core crash')
              },
            }), timeoutMs, 'fail-open probe')
            JSON.stringify(out)
          } catch (error) {
            throwErrors.push(error.message)
          }
        }
        const failOpenOk = throwErrors.length === 0 && throwCalls > 0
        record(
          'in_process_fail_open',
          failOpenOk,
          throwErrors.length
            ? throwErrors.join('; ')
            : throwCalls === 0
              ? '没有任何探针触发 handleHookEvent（检查 fixture 或适配器事件映射）'
              : `${throwCalls} 次核心异常均 fail-open`,
        )

        // 3c: auto mode injection contract.
        let injectedHit = false
        let autoCalls = 0
        const autoErrors = []
        for (const probe of probes) {
          try {
            const out = await withTimeout(runner.run(probe, {
              repoRoot: libraryHome,
              env: autoEnv,
              config: { mode: 'auto' },
              handleHookEvent: async () => {
                autoCalls++
                return {
                  syncedRows: 0,
                  mode: 'auto',
                  injectText: mockSlip,
                  matchedCards: [cardId],
                }
              },
            }), timeoutMs, 'auto probe')
            if (JSON.stringify(out).includes(slipToken)) injectedHit = true
          } catch (error) {
            autoErrors.push(error.message)
          }
        }
        const requireInject = fixture ? fixture.expectInject : BUILTIN_ADAPTERS.includes(String(runner.name).toLowerCase()) || runner.kind === 'payloadHandler'
        const autoOk = autoErrors.length === 0 && autoCalls > 0 && (!requireInject || injectedHit)
        record(
          'in_process_auto',
          autoOk,
          autoErrors.length
            ? autoErrors.join('; ')
            : autoCalls === 0
              ? '未触发 handleHookEvent'
              : requireInject && !injectedHit
                ? `要求注入但未在输出中检测到 ${slipToken}`
                : `calls=${autoCalls}, injected=${injectedHit}`,
        )

        // 3d: shadow mode must never leak slip token or raw card id (including queued relay slips).
        const shadowLeaks = []
        let shadowCalls = 0
        for (const probe of probes) {
          try {
            const out = await withTimeout(runner.run(probe, {
              repoRoot: libraryHome,
              env: isoEnv,
              config: { mode: 'shadow' },
              handleHookEvent: async () => {
                shadowCalls++
                return {
                  syncedRows: 0,
                  mode: 'shadow',
                  injectText: null,
                  matchedCards: [cardId],
                }
              },
            }), timeoutMs, 'shadow probe')
            const text = JSON.stringify(out)
            if (text.includes(slipToken) || text.includes(cardId)) {
              shadowLeaks.push(`shadow output leaked ${cardId}`)
            }
          } catch (error) {
            shadowLeaks.push(error.message)
          }
        }
        record(
          'shadow_silence',
          shadowLeaks.length === 0 && shadowCalls > 0,
          shadowLeaks.length ? shadowLeaks.join('; ') : shadowCalls === 0 ? '未触发 handleHookEvent' : 'shadow 模式零泄漏',
        )

        // 3e: in-process latency (mock core).
        const latTimes = []
        const firstProbe = probes[0]
        const mockFn = async () => ({ syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [] })
        for (let i = 0; i < 20; i++) {
          const started = performance.now()
          await withTimeout(runner.run(firstProbe, {
            repoRoot: libraryHome,
            env: isoEnv,
            config: { mode: 'shadow' },
            handleHookEvent: mockFn,
          }), timeoutMs, 'latency probe')
          latTimes.push(performance.now() - started)
        }
        metrics.inProcessSamples = latTimes.length
        metrics.inProcessP95Ms = percentile(latTimes, 0.95)
        record('in_process_latency', metrics.inProcessP95Ms <= 15, `p95=${metrics.inProcessP95Ms}ms / limit=15ms`)
      }
    } else if (isJs && subOk && !checks.some(c => c.name === 'in_process_import' && !c.ok)) {
      record('in_process_contract', true, '未导出 runPayload/handle*Payload，仅完成子进程契约校验')
    }
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
  }

  const passed = checks.every(c => c.ok)
  return { passed, adapterPath, adapterName, runnerKind, checks, metrics }
}

function printHelp() {
  console.log([
    '记忆图书馆统一开放接入 CLI（Level 2 通用管道 + 注册/管理/适配器验真）',
    '',
    '  node agent-memory/library/cli.mjs <子命令> [选项]',
    '',
    '子命令：',
    '  register --agent <name> [--ledger <dir>] [--adapter <path>]   登记外部 Agent 账本/适配器',
    '  agents                                                        列出内置/自动发现/已登记 Agent',
    '  sync [--bounded] [--budget-ms N] [--max-rows N] [--max-bytes N] 增量或全量同步 L0 与 cards.jsonl',
    '  recall <query> [--cwd <dir>] [--all-workspaces] [--kind K] [--scope S] [--limit N]',
    '  archive --kind K --title T --summary S [--cwd <dir>] [--file F] [--evidence REF] [--stdin]',
    '  hook [--agent <name>] [--mode off|shadow|auto]                标准 stdin→stdout 通用钩子管道',
    '  test-adapter <adapterPath> [--fixture <json>] [--timeout-ms N] 合成沙箱验证适配器契约',
    '',
    '通用隔离选项：',
    '  --home / --library-home / --repo-root <dir>   指定图书馆根目录（默认隔离真实 OS 家目录与 legacy 环境变量）',
    '  --os-home <dir>                               显式指定 OS 家目录（测试 legacy 源用）',
    '  --no-legacy / --include-legacy                关闭或开启 legacy 账本自动发现',
    '  --json                                        兼容选项（所有命令默认输出 JSON）',
  ].join('\n'))
}

export async function runCli(argv = process.argv.slice(2), runtimeOpts = {}) {
  const hookMode = isHookInvocation(argv)
  let parsed
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    if (hookMode) {
      notifyError(runtimeOpts, error)
      return { exitCode: 0, output: { syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [] }, alwaysJson: true }
    }
    throw error
  }

  const { command, flags, positionals } = parsed
  if (flags.help || !command) {
    if (command === 'hook') {
      return { exitCode: 0, output: { syncedRows: 0, mode: 'shadow', injectText: null, matchedCards: [] }, alwaysJson: true }
    }
    return { exitCode: 0, help: true }
  }
  if (!SUBCOMMANDS.has(command)) {
    throw new Error(`未知子命令: ${command}（支持: ${[...SUBCOMMANDS].join(', ')}）`)
  }

  switch (command) {
    case 'register':
      return { exitCode: 0, output: cmdRegister(flags, runtimeOpts), flags }
    case 'agents':
      return { exitCode: 0, output: cmdAgents(flags, runtimeOpts), flags }
    case 'sync':
      return { exitCode: 0, output: cmdSync(flags, runtimeOpts), flags }
    case 'recall':
      return { exitCode: 0, output: await cmdRecall(flags, positionals, runtimeOpts), flags }
    case 'archive':
      return { exitCode: 0, output: await cmdArchive(flags, runtimeOpts), flags }
    case 'hook':
      return { exitCode: 0, output: await cmdHook(flags, runtimeOpts), flags, alwaysJson: true }
    case 'test-adapter': {
      const target = positionals[0] ?? flags.adapter
      const result = await testAdapter(target, { fixture: flags.fixture, timeoutMs: flags.timeoutMs })
      return { exitCode: result.passed ? 0 : 1, output: result, flags }
    }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const hookMode = isHookInvocation(argv)
  try {
    const res = await runCli(argv)
    if (res.help) {
      printHelp()
      process.exit(0)
    }
    if (res.alwaysJson) {
      writeAllStdout(JSON.stringify(res.output) + '\n')
      process.exit(0)
    }
    console.log(JSON.stringify(res.output, null, 2))
    process.exit(res.exitCode)
  } catch (error) {
    if (hookMode) {
      writeAllStdout('{"syncedRows":0,"mode":"shadow","injectText":null,"matchedCards":[]}\n')
      process.exit(0)
    }
    console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }))
    process.exit(1)
  }
}
