import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolvePaths } from '../config.mjs'

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const FORBIDDEN_AGENT_NAMES = new Set(['__proto__', 'constructor', 'prototype'])
const RESERVED_REPO_DIRS = new Set(['dsh', 'library'])

function trimString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isReadableFile(filePath) {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, fs.constants.R_OK)
    return true
  } catch {
    return false
  }
}

function isReadableDir(dirPath) {
  try {
    const stat = fs.statSync(dirPath)
    if (!stat.isDirectory()) return false
    fs.accessSync(dirPath, fs.constants.R_OK)
    return true
  } catch {
    return false
  }
}

function listSubdirNames(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    const dirs = []
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && isReadableDir(fullPath))) {
        dirs.push(entry.name)
      }
    }
    dirs.sort(compareCodeUnits)
    return dirs
  } catch {
    return []
  }
}

function makeStoreKey(source, workspace, kind) {
  if (kind === 'cards') return 'library:cards'
  return workspace ? `${source}:${workspace}:${kind}` : `${source}:${kind}`
}

function normalizeFilePathKey(filePath) {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function loadRegistry(registryPath) {
  const empty = { version: 1, agents: {} }
  const target = trimString(registryPath)
  if (!target) return empty

  try {
    const raw = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return empty
    }
    const rawAgents = parsed.agents
    if (!rawAgents || typeof rawAgents !== 'object' || Array.isArray(rawAgents)) {
      return empty
    }

    const agents = {}
    for (const [key, item] of Object.entries(rawAgents)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const candidateName = trimString(item.name) || trimString(key)
      if (!candidateName || !AGENT_NAME_RE.test(candidateName)) continue
      const name = candidateName.toLowerCase()
      if (FORBIDDEN_AGENT_NAMES.has(name)) continue
      const normalized = { name }
      const ledgerDir = trimString(item.ledgerDir)
      if (ledgerDir) normalized.ledgerDir = ledgerDir
      const adapterPath = trimString(item.adapterPath)
      if (adapterPath) normalized.adapterPath = adapterPath
      if (typeof item.registeredAt === 'string' && item.registeredAt.trim()) {
        normalized.registeredAt = item.registeredAt.trim()
      }
      Object.defineProperty(agents, name, {
        value: normalized,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }

    return { version: 1, agents }
  } catch {
    return empty
  }
}

export function registerAgent(registryPath, entry) {
  const target = trimString(registryPath)
  if (!target) {
    throw new Error('registryPath must be a non-empty string')
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('agent entry must be an object')
  }
  if (typeof entry.name !== 'string' || !AGENT_NAME_RE.test(entry.name)) {
    throw new Error(`Invalid agent name: ${String(entry.name)}`)
  }

  const name = entry.name.toLowerCase()
  if (FORBIDDEN_AGENT_NAMES.has(name)) {
    throw new Error(`Invalid agent name: ${String(entry.name)}`)
  }
  const current = loadRegistry(target)

  const record = { name }
  const ledgerDir = trimString(entry.ledgerDir)
  if (ledgerDir) {
    record.ledgerDir = path.resolve(ledgerDir)
  }
  const adapterPath = trimString(entry.adapterPath)
  if (adapterPath) {
    record.adapterPath = path.resolve(adapterPath)
  }
  record.registeredAt = new Date().toISOString()

  const updated = {
    version: 1,
    agents: {
      ...current.agents,
      [name]: record,
    },
  }

  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmpPath = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, target)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
    throw err
  }

  return updated
}

export function discoverSources(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const env = options.env ?? process.env
  const explicitRepo = Boolean(trimString(options.repoRoot) || trimString(env?.AGENT_MEMORY_HOME))
  const explicitHome = Boolean(trimString(options.home))
  const home = trimString(options.home) || os.homedir()
  const includeLegacy = options.includeLegacy

  const { repoRoot, cardsLogPath, registryPath } = resolvePaths({
    repoRoot: options.repoRoot,
    env,
    home,
  })

  const results = []
  const seenFiles = new Set()
  const seenStoreKeys = new Set()

  function addSource({ source, kind, workspace = '', filePath, origin }) {
    if (!isReadableFile(filePath)) return
    const resolvedPath = path.resolve(filePath)
    const fileKey = normalizeFilePathKey(resolvedPath)
    const storeKey = makeStoreKey(source, workspace, kind)
    if (seenFiles.has(fileKey) || seenStoreKeys.has(storeKey)) return

    seenFiles.add(fileKey)
    seenStoreKeys.add(storeKey)
    results.push({
      storeKey,
      source,
      kind,
      workspace,
      filePath: resolvedPath,
      origin,
    })
  }

  function scanAgentDir(dirPath, { source, workspace = '', origin }) {
    if (!isReadableDir(dirPath)) return
    addSource({
      source,
      kind: 'stream',
      workspace,
      filePath: path.join(dirPath, 'stream.jsonl'),
      origin,
    })
    addSource({
      source,
      kind: 'tools',
      workspace,
      filePath: path.join(dirPath, 'tools.jsonl'),
      origin,
    })
  }

  function scanDshRoot(dshDir, origin) {
    if (!isReadableDir(dshDir)) return
    for (const wsName of listSubdirNames(dshDir)) {
      scanAgentDir(path.join(dshDir, wsName), {
        source: 'dsh',
        workspace: wsName,
        origin,
      })
    }
    scanAgentDir(dshDir, {
      source: 'dsh',
      workspace: '',
      origin,
    })
  }

  // 1. Dynamic auto-discovered <repoRoot>/<agent>/{stream,tools}.jsonl
  for (const dirName of listSubdirNames(repoRoot)) {
    if (RESERVED_REPO_DIRS.has(dirName.toLowerCase())) continue
    scanAgentDir(path.join(repoRoot, dirName), {
      source: dirName,
      workspace: '',
      origin: 'auto',
    })
  }

  // 2. Flattened <repoRoot>/dsh/<workspace>/{stream,tools}.jsonl + root dsh/{stream,tools}.jsonl
  scanDshRoot(path.join(repoRoot, 'dsh'), 'dsh')

  // 3. <repoRoot>/library/cards.jsonl
  addSource({
    source: 'library',
    kind: 'cards',
    workspace: '',
    filePath: cardsLogPath,
    origin: 'library',
  })

  // 4. External registered ledgerDirs from registry.json (skip missing/broken safely)
  const registry = loadRegistry(registryPath)
  for (const name of Object.keys(registry.agents).sort(compareCodeUnits)) {
    const agent = registry.agents[name]
    const ledgerDir = trimString(agent?.ledgerDir)
    if (!ledgerDir) continue
    scanAgentDir(ledgerDir, {
      source: agent.name || name,
      workspace: '',
      origin: 'registry',
    })
  }

  // 5. Optional legacy sources (strictly isolated from real OS home when repoRoot/AGENT_MEMORY_HOME is set)
  if (includeLegacy !== false) {
    const scanLegacyHome = includeLegacy === true || explicitHome || !explicitRepo

    const opencodeDir = trimString(env?.OPENCODE_MEM_HOME) || (scanLegacyHome ? path.join(home, '.opencode-mem') : '')
    if (opencodeDir) {
      scanAgentDir(opencodeDir, { source: 'opencode', workspace: '', origin: 'legacy' })
    }

    const dshMemEnv = trimString(env?.DSH_MEMORY_HOME)
    const dshHomeEnv = trimString(env?.DSH_HOME)
    const dshLegacyDir =
      dshMemEnv ||
      (dshHomeEnv ? path.join(dshHomeEnv, 'dsh-memory') : scanLegacyHome ? path.join(home, '.dsh', 'dsh-memory') : '')
    if (dshLegacyDir) {
      scanDshRoot(dshLegacyDir, 'legacy')
    }

    const workbuddyDir =
      trimString(env?.WORKBUDDY_MEM_HOME) || (scanLegacyHome ? path.join(home, '.workbuddy', 'mem') : '')
    if (workbuddyDir) {
      scanAgentDir(workbuddyDir, { source: 'workbuddy', workspace: '', origin: 'legacy' })
    }

    const zcodeDir = trimString(env?.ZCODE_MEM_HOME) || (scanLegacyHome ? path.join(home, '.zcode', 'memory') : '')
    if (zcodeDir) {
      scanAgentDir(zcodeDir, { source: 'zcode', workspace: '', origin: 'legacy' })
    }
  }

  results.sort((a, b) => compareCodeUnits(a.storeKey, b.storeKey))
  return results
}
