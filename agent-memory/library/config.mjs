import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const VALID_MODES = new Set(['off', 'shadow', 'auto'])

const DEFAULT_CONFIG = Object.freeze({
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

function trimString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInt(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function hasEnvValue(env, key) {
  return (
    env !== null &&
    typeof env === 'object' &&
    Object.prototype.hasOwnProperty.call(env, key) &&
    env[key] !== undefined &&
    env[key] !== null &&
    String(env[key]).trim() !== ''
  )
}

function parseStrictInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : NaN
  if (typeof raw !== 'string') return NaN
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) return NaN
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : NaN
}

function resolveIntSetting(env, envKey, fileCandidates, validator, fallback) {
  if (hasEnvValue(env, envKey)) {
    return validator(parseStrictInt(env[envKey]), fallback)
  }
  for (const candidate of fileCandidates) {
    if (candidate !== undefined) {
      return validator(candidate, fallback)
    }
  }
  return fallback
}

function normalizeMode(value) {
  if (typeof value !== 'string') return DEFAULT_CONFIG.mode
  const normalized = value.trim().toLowerCase()
  return VALID_MODES.has(normalized) ? normalized : DEFAULT_CONFIG.mode
}

function readJsonObjectSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed
    }
  } catch {
    // Missing or corrupt config.json is safely ignored.
  }
  return {}
}

export function resolvePaths(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const env = options.env ?? process.env
  const home = trimString(options.home) || os.homedir()
  const explicitRoot = trimString(options.repoRoot)
  const envRoot = trimString(env?.AGENT_MEMORY_HOME)

  const repoRoot = path.resolve(explicitRoot || envRoot || path.join(home, '.agent-memory'))
  const libraryDir = path.join(repoRoot, 'library')

  return {
    repoRoot,
    libraryDir,
    dbPath: path.join(libraryDir, 'library.sqlite'),
    cardsLogPath: path.join(libraryDir, 'cards.jsonl'),
    registryPath: path.join(libraryDir, 'registry.json'),
    configPath: path.join(libraryDir, 'config.json'),
  }
}

export function loadConfig(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const env = options.env ?? process.env
  const { configPath } = resolvePaths(options)
  const fileCfg = readJsonObjectSafe(configPath)

  const hasEnvMode =
    env !== null &&
    typeof env === 'object' &&
    Object.prototype.hasOwnProperty.call(env, 'AGENT_MEMORY_INJECT_MODE') &&
    env.AGENT_MEMORY_INJECT_MODE !== undefined &&
    String(env.AGENT_MEMORY_INJECT_MODE).trim() !== ''

  const mode = hasEnvMode
    ? normalizeMode(String(env.AGENT_MEMORY_INJECT_MODE))
    : normalizeMode(fileCfg.mode)

  const hasEnvOnnx =
    env !== null &&
    typeof env === 'object' &&
    Object.prototype.hasOwnProperty.call(env, 'AGENT_MEMORY_ONNX_MODEL_DIR') &&
    env.AGENT_MEMORY_ONNX_MODEL_DIR !== undefined

  let onnxModelDir = DEFAULT_CONFIG.onnxModelDir
  if (hasEnvOnnx) {
    const rawEnvDir = env.AGENT_MEMORY_ONNX_MODEL_DIR
    const envDir = typeof rawEnvDir === 'string' ? rawEnvDir.trim() : ''
    onnxModelDir = envDir || null
  } else if (typeof fileCfg.onnxModelDir === 'string' && fileCfg.onnxModelDir.trim()) {
    onnxModelDir = fileCfg.onnxModelDir.trim()
  }

  const hookBusyTimeoutMs = resolveIntSetting(
    env,
    'AGENT_MEMORY_HOOK_BUSY_TIMEOUT_MS',
    [fileCfg.hookBusyTimeoutMs],
    nonNegativeInt,
    DEFAULT_CONFIG.hookBusyTimeoutMs,
  )
  const writeBusyTimeoutMs = resolveIntSetting(
    env,
    'AGENT_MEMORY_WRITE_BUSY_TIMEOUT_MS',
    [fileCfg.writeBusyTimeoutMs, fileCfg.busyTimeoutMs],
    positiveInt,
    DEFAULT_CONFIG.writeBusyTimeoutMs,
  )
  const stopSyncBudgetMs = resolveIntSetting(
    env,
    'AGENT_MEMORY_STOP_SYNC_BUDGET_MS',
    [fileCfg.stopSyncBudgetMs],
    positiveInt,
    DEFAULT_CONFIG.stopSyncBudgetMs,
  )
  const stopSyncMaxRows = resolveIntSetting(
    env,
    'AGENT_MEMORY_STOP_SYNC_MAX_ROWS',
    [fileCfg.stopSyncMaxRows, fileCfg.syncBatchLimit],
    positiveInt,
    DEFAULT_CONFIG.stopSyncMaxRows,
  )
  const stopSyncMaxBytes = resolveIntSetting(
    env,
    'AGENT_MEMORY_STOP_SYNC_MAX_BYTES',
    [fileCfg.stopSyncMaxBytes],
    positiveInt,
    DEFAULT_CONFIG.stopSyncMaxBytes,
  )

  return {
    mode,
    onnxModelDir,
    maxSlipsPerTurn: positiveInt(fileCfg.maxSlipsPerTurn, DEFAULT_CONFIG.maxSlipsPerTurn),
    maxSlipBytes: positiveInt(fileCfg.maxSlipBytes, DEFAULT_CONFIG.maxSlipBytes),
    dedupeWindowMs: nonNegativeInt(fileCfg.dedupeWindowMs, DEFAULT_CONFIG.dedupeWindowMs),
    hookBusyTimeoutMs,
    writeBusyTimeoutMs,
    busyTimeoutMs: writeBusyTimeoutMs,
    stopSyncBudgetMs,
    stopSyncMaxRows,
    syncBatchLimit: stopSyncMaxRows,
    stopSyncMaxBytes,
  }
}

export function workspaceInfo(cwd = '') {
  const workspace = String(cwd ?? '').trim()
  if (!workspace) {
    return { workspace: '', wsHash: '', wsName: '' }
  }

  const isAbs = path.isAbsolute(workspace) || /^[a-zA-Z]:[\\/]/.test(workspace) || workspace.startsWith('/')

  let normalizedLowerPosix = workspace.replace(/\\/g, '/').toLowerCase()
  if (/^[a-z]:\/+$/.test(normalizedLowerPosix)) {
    normalizedLowerPosix = `${normalizedLowerPosix.slice(0, 2)}/`
  } else if (/^\/+$/.test(normalizedLowerPosix)) {
    normalizedLowerPosix = '/'
  } else {
    normalizedLowerPosix = normalizedLowerPosix.replace(/\/+$/, '')
  }

  if (isAbs) {
    const wsHash = crypto.createHash('sha256').update(normalizedLowerPosix, 'utf8').digest('hex').slice(0, 16)
    const wsName = normalizedLowerPosix === '/' ? '' : path.posix.basename(normalizedLowerPosix)
    return { workspace, wsHash, wsName }
  }

  const wsName = normalizedLowerPosix.split('/').filter(Boolean).pop() || ''
  return { workspace, wsHash: '', wsName }
}
