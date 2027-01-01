#!/usr/bin/env node
// Unified companion installer for Codex, ZCode, and Antigravity.
// Self-contained: zero imports from legacy *-memory/ directories.
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withOwnerLock } from '../ledger/lock.mjs'
import { assertCodexPluginDirectory, buildCodexLibraryPlugin, mergeCodexConfig, planCodexLibraryPlugin } from './codex-plugin.mjs'
import { assertZcodePluginDirectory, buildZcodeLibraryPlugin, renderZcodeLibraryPluginFiles } from './zcode.mjs'

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const VALID_TARGETS = new Set(['codex', 'zcode', 'antigravity', 'all'])
const VALID_MODES = new Set(['shadow', 'auto', 'off'])
const VALID_TRANSPORTS = new Set(['combined', 'stdio', 'command'])
const NTFS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY'])
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

const AG_HOOK_NAME = 'antigravity-memory-library'
const AG_TOOL_MATCHER = [
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'view_file_outline', 'view_code_item',
  'run_command', 'bash', 'exec_command',
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
].join('|')

const ZCODE_MARKET_ID = 'hx-local-library'
const ZCODE_PLUGIN_NAME = 'zcode-memory-library'
const ZCODE_PLUGIN_VERSION = '0.1.0'
const ZCODE_PLUGIN_ID = `${ZCODE_PLUGIN_NAME}@${ZCODE_MARKET_ID}`

function formatTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function readJsonStrict(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`配置文件不是有效 JSON，已中止（未覆盖）：${filePath} — ${error.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`配置文件不是 JSON 对象，已中止（未覆盖）：${filePath}`)
  }
  return parsed
}

function normalizeMode(mode) {
  if (mode === undefined || mode === null) return null
  const value = String(mode)
  if (!VALID_MODES.has(value)) throw new Error(`Unsupported mode: ${value}`)
  return value
}

function snapshotDir(rootDir) {
  const snap = new Map()
  if (!fs.existsSync(rootDir)) return snap
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(rootDir, full).replaceAll('\\', '/')
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) snap.set(rel, fs.readFileSync(full, 'utf8'))
    }
  }
  walk(rootDir)
  return snap
}

function snapshotsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const [key, val] of a) {
    if (!b.has(key) || b.get(key) !== val) return false
  }
  return true
}

function renameWithRetry(src, dest, maxRetries = 5) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dest)
      return
    } catch (error) {
      if (attempt >= maxRetries || !NTFS_RETRY_CODES.has(error?.code)) throw error
      Atomics.wait(SLEEP_ARR, 0, 0, 15)
    }
  }
}

function backupAndWriteText(filePath, content, { dryRun = false, originalPath = filePath } = {}) {
  const previous = fs.existsSync(originalPath) ? fs.readFileSync(originalPath, 'utf8') : null
  const changed = previous !== content
  let current = previous
  if (originalPath !== filePath) current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null
  if (dryRun || (!changed && current === content)) {
    return { path: filePath, changed, dryRun, backup: null }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  let backup = null
  if (changed && previous !== null) {
    const base = `${filePath}.bak-${formatTimestamp()}`
    backup = fs.existsSync(base) ? `${base}-${crypto.randomBytes(3).toString('hex')}` : base
    fs.copyFileSync(originalPath, backup, fs.constants.COPYFILE_EXCL)
  }
  // The host CLI may already have written the complete config during registration.
  if (current === content) {
    return { path: filePath, changed, dryRun, backup }
  }
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    renameWithRetry(tmp, filePath)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
  return { path: filePath, changed, dryRun, backup }
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

function replaceDirAtomic(dest, buildFn) {
  const parent = path.dirname(dest)
  fs.mkdirSync(parent, { recursive: true })
  const staging = `${dest}.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const backup = `${dest}.old-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    buildFn(staging)
    const hadOld = fs.existsSync(dest)
    if (hadOld) renameWithRetry(dest, backup)
    try {
      renameWithRetry(staging, dest)
    } catch (error) {
      if (hadOld) {
        try { renameWithRetry(backup, dest) } catch {}
      }
      throw error
    }
    if (hadOld) {
      try { fs.rmSync(backup, { recursive: true, force: true }) } catch {}
    }
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
    throw error
  }
}

function resolveExecutableWin32(exe) {
  if (process.platform !== 'win32') return exe
  if (exe.includes('\\') || exe.includes('/')) {
    return fs.existsSync(exe) ? path.resolve(exe) : null
  }
  // Resolve directly so PATH entries with non-ASCII characters survive Windows code pages.
  const dirs = [process.cwd(), ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)]
  const extensions = path.extname(exe) ? [''] : ['.exe', '.com', '.cmd', '.bat']
  for (const ext of extensions) {
    for (const dir of dirs) {
      const candidate = path.resolve(dir.replace(/^"|"$/g, ''), exe + ext)
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate
    }
  }
  return null
}

function registerCodexPlugin({ exe, marketplaceRoot, pluginId, home }) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
  }
  const resolvedExe = resolveExecutableWin32(exe)
  if (!resolvedExe) {
    const err = new Error(`spawn ${exe} ENOENT`)
    err.code = 'ENOENT'
    return { ok: false, error: err, args: ['plugin', 'marketplace', 'add', marketplaceRoot] }
  }
  const isCmdShim = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolvedExe)
  // Expand variable references once, keeping literal %NAME%, ! and & in paths intact.
  const shimCommand = args => [resolvedExe, ...args].map((arg, index) => {
    const key = 'CODEX_INSTALL_ARG_' + index
    env[key] = arg
    return '"%' + key + '%"'
  }).join(' ')
  const commands = [
    ['plugin', 'marketplace', 'add', marketplaceRoot],
    ['plugin', 'add', pluginId],
  ]
  for (const args of commands) {
    const result = isCmdShim
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', '"' + shimCommand(args) + '"'], {
          env,
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 15000,
        })
      : spawnSync(resolvedExe, args, {
          env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
        })
    if (result.error) return { ok: false, error: result.error, args }
    if (result.status !== 0) {
      return {
        ok: false,
        status: result.status,
        stderr: String(result.stderr ?? '').trim(),
        stdout: String(result.stdout ?? '').trim(),
        args,
      }
    }
  }
  return { ok: true, resolvedExe }
}

// Both plugin commands can mutate the host configuration. Save only the files and
// versioned plugin directories owned by this install before handing control to the CLI.
function withCodexRollback(configPath, targets, install) {
  const work = fs.mkdtempSync(path.join(path.dirname(configPath), '.library-install-'))
  const entries = [configPath, ...targets].map((target, i) => ({
    target, saved: path.join(work, String(i)), existed: fs.existsSync(target),
  }))
  let keep = false
  try {
    for (const { target, saved, existed } of entries) {
      if (existed) fs.cpSync(target, saved, { recursive: true, preserveTimestamps: true })
    }
    try {
      return install(entries[0].saved)
    } catch (error) {
      const failures = []
      for (const { target, saved, existed } of entries.reverse()) {
        try {
          if (target === configPath && fs.existsSync(target)) {
            if (existed && fs.readFileSync(saved).equals(fs.readFileSync(target))) continue
            // The CLI or another host may have edited the TOML since our snapshot.
            const recoveryPath = target + '.failed-' + crypto.randomUUID()
            renameWithRetry(target, recoveryPath)
            error.recoveryPath = recoveryPath
            error.message += '\nRegistration-time config saved at ' + recoveryPath
          } else if (fs.existsSync(target)) {
            renameWithRetry(target, saved + '.failed')
          }
          if (existed) renameWithRetry(saved, target)
        } catch (failure) {
          failures.push(failure)
        }
      }
      if (failures.length) {
        keep = true
        throw new AggregateError([error, ...failures], 'Codex rollback incomplete, saved files in ' + work)
      }
      throw error
    }
  } finally {
    if (!keep) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  }
}

export function installCodex(opts = {}) {
  const home = path.resolve(opts.home ?? os.homedir())
  const run = () => installCodexAtHome(home, opts)
  if (opts.dryRun) return run()
  return withOwnerLock(path.join(home, '.codex'), '.library-install.lock', { timeoutMs: 2000 }, run)
}

function installCodexAtHome(home, opts) {
  const repoRoot = path.resolve(opts.repo ?? opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const mode = normalizeMode(opts.mode)
  const transport = opts.transport ?? 'combined'
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)
  const packageOnly = Boolean(opts.packageOnly)
  const codexExe = typeof opts.codexExe === 'string' && opts.codexExe.trim() ? opts.codexExe.trim() : null
  if (!VALID_TRANSPORTS.has(transport)) throw new Error(`Unsupported transport: ${transport}`)

  const marketplaceRoot = path.join(home, '.codex', 'local-marketplace-library')
  const configPath = path.join(home, '.codex', 'config.toml')
  const configStat = fs.lstatSync(configPath, { throwIfNoEntry: false })
  if (configStat && !configStat.isFile()) throw new Error('Expected a regular Codex config: ' + configPath)
  const pluginName = 'codex-memory-library'
  const marketplaceName = 'local-agent-memory-library'
  const pluginId = `${pluginName}@${marketplaceName}`
  const buildOptions = { repoRoot, transport, libraryHome, pluginName, marketplaceName, mode }
  const plan = planCodexLibraryPlugin(marketplaceRoot, buildOptions)
  const { pluginDir, marketplacePath, pluginFiles, totalBytes } = plan
  const plugin = { marketplaceRoot, pluginDir, transport, dryRun, totalBytes, files: [...pluginFiles.keys()] }
  const packageChanged = !snapshotsEqual(snapshotDir(pluginDir), pluginFiles) ||
    !fs.existsSync(marketplacePath) || fs.readFileSync(marketplacePath, 'utf8') !== plan.marketplaceJson
  const nextCommands = [
    `codex plugin marketplace add "${marketplaceRoot}"`,
    `codex plugin add ${pluginId}`,
  ]
  const targets = packageChanged ? [marketplacePath, pluginDir] : []
  const { version } = JSON.parse(pluginFiles.get('.codex-plugin/plugin.json'))
  const cacheDir = path.join(home, '.codex', 'plugins', 'cache', marketplaceName, pluginName, version)
  let cached = null
  if (!packageOnly) {
    assertCodexPluginDirectory(cacheDir, pluginName)
    if (fs.existsSync(cacheDir)) cached = snapshotDir(cacheDir)
    targets.push(cacheDir)
  }

  function apply(originalPath) {
    if (!dryRun && packageChanged) buildCodexLibraryPlugin(marketplaceRoot, buildOptions)
    let registration = { status: packageOnly ? 'package_only' : 'dry_run', nextCommands }
    if (!dryRun && !packageOnly) {
      const exe = codexExe || 'codex'
      const reg = registerCodexPlugin({ exe, marketplaceRoot, pluginId, home })
      if (reg.ok) {
        registration = { status: 'registered', codexExe: reg.resolvedExe }
      } else if (!codexExe && reg.error?.code === 'ENOENT') {
        registration = { status: 'skipped_no_cli', nextCommands }
      } else {
        const detail = reg.error?.message || reg.stderr || reg.stdout || `exit code ${reg.status}`
        throw new Error(`Codex CLI 插件注册失败 (${exe} ${reg.args.join(' ')}): ${detail}`)
      }
    }

    const current = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
    const next = mergeCodexConfig(current, { enabled: true, pluginName, marketplaceName })
    const config = backupAndWriteText(configPath, next, { dryRun, originalPath })
    // A package-only upgrade can leave the CLI's active version behind the marketplace.
    const cacheChanged = !packageOnly && (cached ? !snapshotsEqual(cached, pluginFiles) : dryRun || fs.existsSync(cacheDir))
    const pluginChanged = packageChanged || cacheChanged
    return {
      target: 'codex', transport, mode, dryRun, changed: pluginChanged || config.changed,
      pluginChanged, plugin, config, registration,
    }
  }

  return dryRun ? apply(configPath) : withCodexRollback(configPath, targets, apply)
}

export function installZcode(opts = {}) {
  const home = path.resolve(opts.home ?? os.homedir())
  const repoRoot = path.resolve(opts.repo ?? opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const mode = normalizeMode(opts.mode)
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)

  const marketRoot = path.join(home, '.zcode', 'local-marketplace-library')
  const marketPluginDir = path.join(marketRoot, 'plugins', ZCODE_PLUGIN_NAME)
  const marketManifestPath = path.join(marketRoot, 'marketplace.json')
  const zcodeCli = path.join(home, '.zcode', 'cli')
  const pluginRoot = path.join(zcodeCli, 'plugins')
  const configPath = path.join(zcodeCli, 'config.json')
  const knownPath = path.join(pluginRoot, 'known_marketplaces.json')
  const installedPath = path.join(pluginRoot, 'installed_plugins.json')
  const cacheMarketDir = path.join(pluginRoot, 'marketplaces', ZCODE_MARKET_ID)
  const cacheMarketPluginDir = path.join(cacheMarketDir, 'plugins', ZCODE_PLUGIN_NAME)
  const cacheMarketManifest = path.join(cacheMarketDir, 'marketplace.json')
  const cachePluginDir = path.join(pluginRoot, 'cache', ZCODE_MARKET_ID, ZCODE_PLUGIN_NAME, ZCODE_PLUGIN_VERSION)

  // Validate both the source and the replicated cache before replacing any directory.
  for (const dir of [marketPluginDir, cacheMarketPluginDir, cachePluginDir]) {
    assertZcodePluginDirectory(dir, ZCODE_PLUGIN_NAME)
  }
  const prevMarket = readJsonStrict(marketManifestPath, { plugins: [] })
  const prevCacheMarket = readJsonStrict(cacheMarketManifest, null)
  const prevKnown = readJsonStrict(knownPath, { version: 1, marketplaces: [] })
  const prevInstalled = readJsonStrict(installedPath, { version: 1, plugins: [] })
  const prevConfig = readJsonStrict(configPath, {})

  for (const [file, market] of [[marketManifestPath, prevMarket], [cacheMarketManifest, prevCacheMarket]]) {
    if (!market) continue
    if ((file === cacheMarketManifest || Object.hasOwn(market, 'name')) && market.name !== ZCODE_MARKET_ID) {
      throw new Error(`Refusing to overwrite unrelated ZCode marketplace manifest: ${file}`)
    }
    if (Object.hasOwn(market, 'plugins') && !Array.isArray(market.plugins)) {
      throw new Error(`Invalid ZCode marketplace plugins array: ${file}`)
    }
  }
  if (Object.hasOwn(prevKnown, 'marketplaces') && !Array.isArray(prevKnown.marketplaces)) {
    throw new Error(`Invalid ZCode known_marketplaces array: ${knownPath}`)
  }
  if (Object.hasOwn(prevInstalled, 'plugins') && !Array.isArray(prevInstalled.plugins)) {
    throw new Error(`Invalid ZCode installed_plugins array: ${installedPath}`)
  }

  function configMap(parent, key) {
    if (!Object.hasOwn(parent, key)) return {}
    const value = parent[key]
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Invalid ZCode ${key} object: ${configPath}`)
    }
    return value
  }
  const prevPluginsCfg = configMap(prevConfig, 'plugins')
  const prevExtra = configMap(prevPluginsCfg, 'extraKnownMarketplaces')
  const prevEnabled = configMap(prevPluginsCfg, 'enabledPlugins')

  const rendered = renderZcodeLibraryPluginFiles({
    repoRoot,
    pluginName: ZCODE_PLUGIN_NAME,
    libraryHome,
    ...(mode !== null ? { mode } : {}),
  })
  const beforeMarketPluginSnap = snapshotDir(marketPluginDir)
  const beforeCacheSnap = snapshotDir(cachePluginDir)
  const beforeMarketCacheSnap = snapshotDir(cacheMarketPluginDir)
  const marketPluginDiff = !snapshotsEqual(beforeMarketPluginSnap, rendered.files)
  const cacheDiff = !snapshotsEqual(beforeCacheSnap, rendered.files)
  const marketCacheDiff = !snapshotsEqual(beforeMarketCacheSnap, rendered.files)
  const pluginChanged = marketPluginDiff || cacheDiff || marketCacheDiff

  let plugin = {
    marketRoot,
    pluginDir: marketPluginDir,
    cachePluginDir,
    pluginId: ZCODE_PLUGIN_ID,
    dryRun,
    totalBytes: rendered.totalBytes,
    files: [...rendered.files.keys()],
  }
  if (!dryRun) {
    if (marketPluginDiff) {
      const built = buildZcodeLibraryPlugin(marketPluginDir, {
        repoRoot,
        pluginName: ZCODE_PLUGIN_NAME,
        libraryHome,
        ...(mode !== null ? { mode } : {}),
      })
      plugin = { ...plugin, totalBytes: built.totalBytes, files: built.files }
    }
    if (marketCacheDiff) {
      replaceDirAtomic(cacheMarketPluginDir, staging => copyTree(marketPluginDir, staging))
    }
    if (cacheDiff) {
      replaceDirAtomic(cachePluginDir, staging => copyTree(marketPluginDir, staging))
    }
  }

  const pluginListing = {
    name: ZCODE_PLUGIN_NAME,
    source: `./plugins/${ZCODE_PLUGIN_NAME}`,
    version: ZCODE_PLUGIN_VERSION,
    description: '伴生记忆图书馆插件：T2 零报错召回与无冲突 library_* MCP。',
    category: 'productivity',
    listing: { displayName: 'Memory Library', displayNameI18n: { 'zh-CN': '记忆图书馆（伴生）' } },
  }
  const existingPlugins = Array.isArray(prevMarket.plugins) ? prevMarket.plugins : []
  const listingMap = new Map(existingPlugins.filter(p => p && typeof p.name === 'string').map(p => [p.name, p]))
  listingMap.set(ZCODE_PLUGIN_NAME, pluginListing)
  const nextMarket = {
    ...prevMarket,
    name: ZCODE_MARKET_ID,
    description: prevMarket.description || '本地 ZCode 记忆图书馆伴生插件。',
    plugins: [...listingMap.values()],
  }
  const marketText = JSON.stringify(nextMarket, null, 2) + '\n'

  const nowIso = new Date().toISOString()
  const knownList = Array.isArray(prevKnown.marketplaces) ? [...prevKnown.marketplaces] : []
  const existingKnownIdx = knownList.findIndex(m => m && m.id === ZCODE_MARKET_ID)
  const knownEntry = {
    id: ZCODE_MARKET_ID,
    name: ZCODE_MARKET_ID,
    description: nextMarket.description,
    source: { source: 'directory', path: marketRoot },
    addedAt: existingKnownIdx >= 0 ? (knownList[existingKnownIdx].addedAt || nowIso) : nowIso,
    pluginCount: nextMarket.plugins.length,
  }
  if (existingKnownIdx >= 0) knownList[existingKnownIdx] = { ...knownList[existingKnownIdx], ...knownEntry }
  else knownList.push(knownEntry)
  const nextKnownText = JSON.stringify({ ...prevKnown, version: prevKnown.version ?? 1, marketplaces: knownList }, null, 2) + '\n'

  const installedList = Array.isArray(prevInstalled.plugins) ? [...prevInstalled.plugins] : []
  const existingInstIdx = installedList.findIndex(p => p && p.id === ZCODE_PLUGIN_ID)
  const prevInst = existingInstIdx >= 0 ? installedList[existingInstIdx] : null
  const mustBumpTx = !prevInst || pluginChanged || prevInst.installPath !== cachePluginDir || !prevInst.cacheTransactionId
  const installedEntry = {
    id: ZCODE_PLUGIN_ID,
    name: ZCODE_PLUGIN_NAME,
    marketplace: ZCODE_MARKET_ID,
    version: ZCODE_PLUGIN_VERSION,
    installPath: cachePluginDir,
    installedAt: prevInst?.installedAt || nowIso,
    updatedAt: mustBumpTx ? nowIso : (prevInst.updatedAt || nowIso),
    scope: 'user',
    source: `./plugins/${ZCODE_PLUGIN_NAME}`,
    cacheTransactionId: mustBumpTx ? crypto.randomUUID() : prevInst.cacheTransactionId,
  }
  if (existingInstIdx >= 0) installedList[existingInstIdx] = { ...installedList[existingInstIdx], ...installedEntry }
  else installedList.push(installedEntry)
  const nextInstalledText = JSON.stringify({ ...prevInstalled, version: prevInstalled.version ?? 1, plugins: installedList }, null, 2) + '\n'

  const nextConfig = {
    ...prevConfig,
    plugins: {
      ...prevPluginsCfg,
      enabled: prevPluginsCfg.enabled !== false,
      extraKnownMarketplaces: {
        ...prevExtra,
        [ZCODE_MARKET_ID]: { source: { source: 'directory', path: marketRoot } },
      },
      enabledPlugins: {
        ...prevEnabled,
        [ZCODE_PLUGIN_ID]: true,
      },
    },
  }
  const nextConfigText = JSON.stringify(nextConfig, null, 2) + '\n'

  const marketRes = backupAndWriteText(marketManifestPath, marketText, { dryRun })
  const cacheMarketRes = backupAndWriteText(cacheMarketManifest, marketText, { dryRun })
  const knownRes = backupAndWriteText(knownPath, nextKnownText, { dryRun })
  const installedRes = backupAndWriteText(installedPath, nextInstalledText, { dryRun })
  const configRes = backupAndWriteText(configPath, nextConfigText, { dryRun })

  return {
    target: 'zcode',
    mode,
    dryRun,
    pluginChanged,
    changed: pluginChanged || [marketRes, cacheMarketRes, knownRes, installedRes, configRes].some(r => r.changed),
    plugin,
    files: {
      marketplace: marketRes,
      cacheMarketplace: cacheMarketRes,
      knownMarketplaces: knownRes,
      installedPlugins: installedRes,
      config: configRes,
    },
  }
}

export function installAntigravity(opts = {}) {
  const home = path.resolve(opts.home ?? os.homedir())
  const repoRoot = path.resolve(opts.repo ?? opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const mode = normalizeMode(opts.mode)
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)

  const configDir = path.join(home, '.gemini', 'config')
  const hooksPath = path.join(configDir, 'hooks.json')
  const mcpPath = path.join(configDir, 'mcp_config.json')
  const agAdapterPath = path.resolve(repoRoot, 'agent-memory', 'library', 'adapters', 'antigravity.mjs')
  const mcpServerPath = path.resolve(repoRoot, 'agent-memory', 'library', 'mcp-server.mjs')

  const origHooks = readJsonStrict(hooksPath, {})
  const origMcp = readJsonStrict(mcpPath, { mcpServers: {} })

  const cmdParts = [`node "${agAdapterPath}"`]
  if (libraryHome) cmdParts.push(`--home "${libraryHome}"`)
  if (mode !== null) cmdParts.push(`--mode ${mode}`)
  const command = cmdParts.join(' ')

  const nextHooks = {
    ...origHooks,
    [AG_HOOK_NAME]: {
      PreInvocation: [{ type: 'command', command, timeout: 10 }],
      PostToolUse: [{ matcher: AG_TOOL_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] }],
      Stop: [{ type: 'command', command, timeout: 15 }],
    },
  }

  const { mcpServers: prevServers = {} } = origMcp
  if (!prevServers || typeof prevServers !== 'object' || Array.isArray(prevServers)) {
    throw new Error(`Invalid Antigravity mcpServers object: ${mcpPath}`)
  }
  const mcpEnv = (libraryHome || mode !== null)
    ? {
        ...(libraryHome ? { AGENT_MEMORY_HOME: libraryHome } : {}),
        ...(mode !== null ? { AGENT_MEMORY_INJECT_MODE: mode } : {}),
      }
    : null
  const nextMcp = {
    ...origMcp,
    mcpServers: {
      ...prevServers,
      'agent-memory-library': {
        command: process.execPath,
        args: [mcpServerPath, '--agent', 'antigravity'],
        ...(mcpEnv ? { env: mcpEnv } : {}),
      },
    },
  }

  const hooksRes = backupAndWriteText(hooksPath, JSON.stringify(nextHooks, null, 2) + '\n', { dryRun })
  const mcpRes = backupAndWriteText(mcpPath, JSON.stringify(nextMcp, null, 2) + '\n', { dryRun })

  return {
    target: 'antigravity',
    mode,
    dryRun,
    changed: hooksRes.changed || mcpRes.changed,
    hookName: AG_HOOK_NAME,
    command,
    files: { hooks: hooksRes, mcp: mcpRes },
  }
}

export function installLibrary(opts = {}) {
  const target = opts.target ?? 'all'
  if (!VALID_TARGETS.has(target)) throw new Error(`Unsupported target: ${target}`)
  const mode = normalizeMode(opts.mode)
  const transport = opts.transport ?? 'combined'
  if (!VALID_TRANSPORTS.has(transport)) throw new Error(`Unsupported transport: ${transport}`)

  const targets = target === 'all' ? ['codex', 'zcode', 'antigravity'] : [target]
  const results = {}
  for (const name of targets) {
    if (name === 'codex') results.codex = installCodex({ ...opts, mode, transport })
    else if (name === 'zcode') results.zcode = installZcode({ ...opts, mode })
    else if (name === 'antigravity') results.antigravity = installAntigravity({ ...opts, mode })
  }
  return {
    target,
    mode,
    dryRun: Boolean(opts.dryRun),
    changed: Object.values(results).some(r => r.changed),
    results,
  }
}

export function parseInstallArgs(argv = process.argv.slice(2)) {
  const out = {
    target: 'all',
    home: os.homedir(),
    repo: DEFAULT_REPO_ROOT,
    libraryHome: null,
    mode: null,
    transport: 'combined',
    dryRun: false,
    packageOnly: false,
    codexExe: null,
    help: false,
  }
  const flagMap = {
    '--target': 'target',
    '--home': 'home',
    '--repo': 'repo',
    '--library-home': 'libraryHome',
    '--mode': 'mode',
    '--transport': 'transport',
    '--codex-exe': 'codexExe',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--package-only') out.packageOnly = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (Object.hasOwn(flagMap, arg)) {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 缺少参数值`)
      out[flagMap[arg]] = value
    } else if (arg.includes('=') && Object.hasOwn(flagMap, arg.slice(0, arg.indexOf('=')))) {
      const eq = arg.indexOf('=')
      const key = arg.slice(0, eq)
      const value = arg.slice(eq + 1)
      if (!value) throw new Error(`${key} 缺少参数值`)
      out[flagMap[key]] = value
    } else {
      throw new Error(`未知安装参数: ${arg}`)
    }
  }
  return out
}

function printHelp() {
  console.log([
    '记忆图书馆统一伴生安装器（不覆写既有旧插件/旧钩子/旧 MCP）',
    '',
    '  node agent-memory/library/adapters/install.mjs [选项]',
    '  --target <codex|zcode|antigravity|all>   安装目标（默认 all）',
    '  --home <路径>                             宿主用户主目录（默认当前 HOME）',
    '  --repo <路径>                             仓库根目录（默认本仓库）',
    '  --library-home <路径>                     可选 AGENT_MEMORY_HOME 覆盖',
    '  --mode <shadow|auto|off>                  显式注入模式（省略则跟随 library/config.json，默认 shadow）',
    '  --transport <combined|stdio|command>      Codex 传输模式（默认 combined）',
    '  --package-only                            Codex 仅打包与写配置，不调用 codex plugin 注册',
    '  --codex-exe <路径>                        显式指定 codex 可执行文件路径',
    '  --dry-run                                 仅预览变更，不落盘',
  ].join('\n'))
}

if (import.meta.main) {
  const args = parseInstallArgs(process.argv.slice(2))
  if (args.help) {
    printHelp()
  } else {
    const result = installLibrary(args)
    console.log(JSON.stringify(result, null, 2))
  }
}
