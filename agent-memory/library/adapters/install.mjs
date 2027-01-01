#!/usr/bin/env node
// Unified companion installer for Codex, ZCode, and Antigravity.
// Self-contained: zero imports from legacy *-memory/ directories.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCodexLibraryPlugin, mergeCodexConfig } from './codex-plugin.mjs'
import { buildZcodeLibraryPlugin } from './zcode.mjs'

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const VALID_TARGETS = new Set(['codex', 'zcode', 'antigravity', 'all'])
const VALID_MODES = new Set(['shadow', 'auto', 'off'])
const VALID_TRANSPORTS = new Set(['combined', 'stdio', 'command'])

const AG_HOOK_NAME = 'antigravity-memory-library'
const AG_TOOL_MATCHER = [
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'view_file_outline', 'view_code_item',
  'run_command', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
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

function backupAndWriteText(filePath, content, { dryRun = false } = {}) {
  const exists = fs.existsSync(filePath)
  const previous = exists ? fs.readFileSync(filePath, 'utf8') : null
  const changed = previous !== content
  if (dryRun || !changed) {
    return { path: filePath, changed, dryRun, backup: null }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  let backup = null
  if (exists) {
    const base = `${filePath}.bak-${formatTimestamp()}`
    backup = fs.existsSync(base) ? `${base}-${crypto.randomBytes(3).toString('hex')}` : base
    fs.copyFileSync(filePath, backup)
  }
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
  return { path: filePath, changed: true, dryRun: false, backup }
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
    if (hadOld) fs.renameSync(dest, backup)
    try {
      fs.renameSync(staging, dest)
    } catch (error) {
      if (hadOld) {
        try { fs.renameSync(backup, dest) } catch {}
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

export function installCodex(opts = {}) {
  const home = path.resolve(opts.home ?? os.homedir())
  const repoRoot = path.resolve(opts.repo ?? opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const mode = opts.mode ?? 'shadow'
  const transport = opts.transport ?? 'combined'
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)
  if (!VALID_MODES.has(mode)) throw new Error(`Unsupported mode: ${mode}`)
  if (!VALID_TRANSPORTS.has(transport)) throw new Error(`Unsupported transport: ${transport}`)

  const marketplaceRoot = path.join(home, '.codex', 'local-marketplace-library')
  const configPath = path.join(home, '.codex', 'config.toml')
  const pluginDir = path.join(marketplaceRoot, 'plugins', 'codex-memory-library')

  const existingToml = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : ''
  const nextToml = mergeCodexConfig(existingToml, { enabled: true })

  let plugin = { marketplaceRoot, pluginDir, transport, dryRun }
  if (!dryRun) {
    const built = buildCodexLibraryPlugin(marketplaceRoot, { repoRoot, transport, libraryHome, mode })
    plugin = { ...plugin, totalBytes: built.totalBytes, files: built.files }
  }
  const configResult = backupAndWriteText(configPath, nextToml, { dryRun })
  return {
    target: 'codex',
    transport,
    mode,
    dryRun,
    changed: configResult.changed || !dryRun,
    plugin,
    config: configResult,
  }
}

export function installZcode(opts = {}) {
  const home = path.resolve(opts.home ?? os.homedir())
  const repoRoot = path.resolve(opts.repo ?? opts.repoRoot ?? DEFAULT_REPO_ROOT)
  const mode = opts.mode ?? 'shadow'
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)
  if (!VALID_MODES.has(mode)) throw new Error(`Unsupported mode: ${mode}`)

  const marketRoot = path.join(home, '.zcode', 'local-marketplace-library')
  const marketPluginDir = path.join(marketRoot, 'plugins', ZCODE_PLUGIN_NAME)
  const marketManifestPath = path.join(marketRoot, 'marketplace.json')
  const zcodeCli = path.join(home, '.zcode', 'cli')
  const pluginRoot = path.join(zcodeCli, 'plugins')
  const configPath = path.join(zcodeCli, 'config.json')
  const knownPath = path.join(pluginRoot, 'known_marketplaces.json')
  const installedPath = path.join(pluginRoot, 'installed_plugins.json')
  const cacheMarketDir = path.join(pluginRoot, 'marketplaces', ZCODE_MARKET_ID)
  const cacheMarketManifest = path.join(cacheMarketDir, 'marketplace.json')
  const cachePluginDir = path.join(pluginRoot, 'cache', ZCODE_MARKET_ID, ZCODE_PLUGIN_NAME, ZCODE_PLUGIN_VERSION)

  // Validate all existing JSON files before writing anything.
  const prevMarket = readJsonStrict(marketManifestPath, { plugins: [] })
  const prevKnown = readJsonStrict(knownPath, { version: 1, marketplaces: [] })
  const prevInstalled = readJsonStrict(installedPath, { version: 1, plugins: [] })
  const prevConfig = readJsonStrict(configPath, {})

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
  const installedEntry = {
    id: ZCODE_PLUGIN_ID,
    name: ZCODE_PLUGIN_NAME,
    marketplace: ZCODE_MARKET_ID,
    version: ZCODE_PLUGIN_VERSION,
    installPath: cachePluginDir,
    installedAt: existingInstIdx >= 0 ? (installedList[existingInstIdx].installedAt || nowIso) : nowIso,
    updatedAt: existingInstIdx >= 0 && JSON.stringify(installedList[existingInstIdx].installPath) === JSON.stringify(cachePluginDir)
      ? (installedList[existingInstIdx].updatedAt || nowIso)
      : nowIso,
    scope: 'user',
    source: `./plugins/${ZCODE_PLUGIN_NAME}`,
    cacheTransactionId: existingInstIdx >= 0 && installedList[existingInstIdx].cacheTransactionId
      ? installedList[existingInstIdx].cacheTransactionId
      : crypto.randomUUID(),
  }
  if (existingInstIdx >= 0) installedList[existingInstIdx] = { ...installedList[existingInstIdx], ...installedEntry }
  else installedList.push(installedEntry)
  const nextInstalledText = JSON.stringify({ ...prevInstalled, version: prevInstalled.version ?? 1, plugins: installedList }, null, 2) + '\n'

  const prevPluginsCfg = prevConfig.plugins && typeof prevConfig.plugins === 'object' && !Array.isArray(prevConfig.plugins)
    ? prevConfig.plugins
    : {}
  const prevExtra = prevPluginsCfg.extraKnownMarketplaces && typeof prevPluginsCfg.extraKnownMarketplaces === 'object' && !Array.isArray(prevPluginsCfg.extraKnownMarketplaces)
    ? prevPluginsCfg.extraKnownMarketplaces
    : {}
  const prevEnabled = prevPluginsCfg.enabledPlugins && typeof prevPluginsCfg.enabledPlugins === 'object' && !Array.isArray(prevPluginsCfg.enabledPlugins)
    ? prevPluginsCfg.enabledPlugins
    : {}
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

  let plugin = { marketRoot, pluginDir: marketPluginDir, cachePluginDir, pluginId: ZCODE_PLUGIN_ID, dryRun }
  if (!dryRun) {
    const built = buildZcodeLibraryPlugin(marketPluginDir, { repoRoot, pluginName: ZCODE_PLUGIN_NAME, libraryHome, mode })
    replaceDirAtomic(path.join(cacheMarketDir, 'plugins', ZCODE_PLUGIN_NAME), staging => copyTree(marketPluginDir, staging))
    replaceDirAtomic(cachePluginDir, staging => copyTree(marketPluginDir, staging))
    plugin = { ...plugin, totalBytes: built.totalBytes, files: built.files }
  }

  const marketRes = backupAndWriteText(marketManifestPath, marketText, { dryRun })
  const cacheMarketRes = backupAndWriteText(cacheMarketManifest, marketText, { dryRun })
  const knownRes = backupAndWriteText(knownPath, nextKnownText, { dryRun })
  const installedRes = backupAndWriteText(installedPath, nextInstalledText, { dryRun })
  const configRes = backupAndWriteText(configPath, nextConfigText, { dryRun })

  return {
    target: 'zcode',
    mode,
    dryRun,
    changed: [marketRes, cacheMarketRes, knownRes, installedRes, configRes].some(r => r.changed),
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
  const mode = opts.mode ?? 'shadow'
  const libraryHome = opts.libraryHome ? path.resolve(opts.libraryHome) : null
  const dryRun = Boolean(opts.dryRun)
  if (!VALID_MODES.has(mode)) throw new Error(`Unsupported mode: ${mode}`)

  const configDir = path.join(home, '.gemini', 'config')
  const hooksPath = path.join(configDir, 'hooks.json')
  const mcpPath = path.join(configDir, 'mcp_config.json')
  const agAdapterPath = path.resolve(repoRoot, 'agent-memory', 'library', 'adapters', 'antigravity.mjs')
  const mcpServerPath = path.resolve(repoRoot, 'agent-memory', 'library', 'mcp-server.mjs')

  const origHooks = readJsonStrict(hooksPath, {})
  const origMcp = readJsonStrict(mcpPath, { mcpServers: {} })

  const cmdParts = [`node "${agAdapterPath}"`]
  if (libraryHome) cmdParts.push(`--home "${libraryHome}"`)
  cmdParts.push(`--mode ${mode}`)
  const command = cmdParts.join(' ')

  const nextHooks = {
    ...origHooks,
    [AG_HOOK_NAME]: {
      PreInvocation: [{ type: 'command', command, timeout: 10 }],
      PostToolUse: [{ matcher: AG_TOOL_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] }],
      Stop: [{ type: 'command', command, timeout: 15 }],
    },
  }

  const prevServers = origMcp.mcpServers && typeof origMcp.mcpServers === 'object' && !Array.isArray(origMcp.mcpServers)
    ? origMcp.mcpServers
    : {}
  const mcpEnv = {
    ...(libraryHome ? { AGENT_MEMORY_HOME: libraryHome } : {}),
    AGENT_MEMORY_INJECT_MODE: mode,
  }
  const nextMcp = {
    ...origMcp,
    mcpServers: {
      ...prevServers,
      'agent-memory-library': {
        command: process.execPath,
        args: [mcpServerPath, '--agent', 'antigravity'],
        env: mcpEnv,
        timeoutMs: 30000,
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
  const mode = opts.mode ?? 'shadow'
  if (!VALID_MODES.has(mode)) throw new Error(`Unsupported mode: ${mode}`)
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
    mode: 'shadow',
    transport: 'combined',
    dryRun: false,
    help: false,
  }
  const flagMap = {
    '--target': 'target',
    '--home': 'home',
    '--repo': 'repo',
    '--library-home': 'libraryHome',
    '--mode': 'mode',
    '--transport': 'transport',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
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
    '  --mode <shadow|auto|off>                  注入模式（默认 shadow）',
    '  --transport <combined|stdio|command>      Codex 传输模式（默认 combined）',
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
