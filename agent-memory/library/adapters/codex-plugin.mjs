import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const NTFS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY'])
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4))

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

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    renameWithRetry(tmp, filePath)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}
const SHARED_ENV_VARS = [
  'AGENT_MEMORY_HOME',
  'AGENT_MEMORY_INJECT_MODE',
  'AGENT_MEMORY_ONNX_MODEL_DIR',
  'CODEX_MEMORY_HOME',
  'CODEX_HOME',
]

export const SKILL_CONTENT = `---
name: memory-library
description: 收到 [记忆索书单 #C-...] 时若可能适用或拟采纳，作答前必先调 library_read("C-...") 核对 L0 原文与参数/边界；若摘要已明确不适用可直接排除。并支持跨会话记忆检索与归档。
---

- 收到 \`[记忆索书单 #C-...]\` 时，只要可能适用、拿不准或拟采纳旧结论，无论此前是否已从 \`library_recall\` 看到摘录，作答前都须先调 \`library_read("C-...")\` 核对 L0 原文与具体参数/边界；若摘要或排除项已明确表明不适用，可直接排除以省往返。
- 若因当前条件不符或命中排除项而拒绝旧方案，须区分“采用的决议编号”（未采用填 \`NONE\`）与“已核验并排除的旧记录”，不得把被拒绝的编号填入采用编号。
- 优先使用 \`library_*\` 工具（查经验 \`library_recall\`、按原字查证 \`library_trace\`、确认结论后归档 \`library_archive\`），无需同时轮询旧记忆库；调用 \`library_recall\` / \`library_trace\` 时务必传入当前目录 \`cwd\`，仅在明确需要跨项目参考其他仓库时再显式开启跨项目范围。
- 经 \`library_read\` 核验已足以裁决时直接作答，不必追加 \`library_recall\`；若当前工作区无命中结果，不要在多个记忆库间反复换词重试，直接依据当前源码独立判断。
`

function buildHooksManifest(repoRoot, transport, envOverride) {
  const codexAdapterPath = path.resolve(repoRoot, 'agent-memory', 'library', 'adapters', 'codex.mjs').replaceAll('\\', '/')

  if (transport === 'command') {
    const home = envOverride?.AGENT_MEMORY_HOME
    const mode = envOverride?.AGENT_MEMORY_INJECT_MODE
    if (mode && !['off', 'shadow', 'auto'].includes(mode)) throw new Error(`Unsupported inject mode: ${mode}`)
    const hookCommand = quote => {
      const args = ['node', quote(codexAdapterPath)]
      if (home) args.push('--home', quote(home))
      if (mode) args.push('--mode', mode)
      return args.join(' ')
    }
    const command = hookCommand(value => `'${value.replaceAll("'", "'\\''")}'`)
    const commandWindows = hookCommand(value => `"${value.replaceAll('\\', '/')}"`)
    const entry = () => [{ hooks: [{ type: 'command', command, commandWindows, timeout: 15 }] }]
    return {
      hooks: {
        UserPromptSubmit: entry(),
        PostToolUse: entry(),
        Stop: entry(),
      },
    }
  }

  const mcpHook = extraFields => {
    const fields = ['hook_event_name', 'session_id', 'turn_id', 'cwd', ...extraFields]
    const input = Object.fromEntries(fields.map(key => [key, '${' + key + '}']))
    return [{
      hooks: [{
        type: 'mcp_tool',
        server: transport === 'combined' ? 'agent-memory-library' : 'codex_library_events',
        tool: 'dispatch',
        input,
        timeout: 15,
      }],
    }]
  }

  return {
    hooks: {
      UserPromptSubmit: mcpHook(['prompt']),
      PostToolUse: mcpHook(['tool_use_id', 'tool_name', 'tool_input', 'tool_response']),
      Stop: mcpHook(['last_assistant_message']),
    },
  }
}

function buildMcpManifest(repoRoot, transport, envOverride) {
  const mcpServerPath = path.resolve(repoRoot, 'agent-memory', 'library', 'mcp-server.mjs')
  const codexAdapterPath = path.resolve(repoRoot, 'agent-memory', 'library', 'adapters', 'codex.mjs')

  const makeEntry = args => ({
    command: process.execPath,
    args,
    env_vars: [...SHARED_ENV_VARS],
    ...(envOverride ? { env: { ...envOverride } } : {}),
  })

  const libraryArgs = [mcpServerPath, '--agent', 'codex']
  if (transport === 'combined') libraryArgs.push('--codex-dispatch')
  const mcpServers = {
    'agent-memory-library': makeEntry(libraryArgs),
  }
  if (transport === 'stdio') {
    mcpServers.codex_library_events = makeEntry([codexAdapterPath, '--stdio'])
  }
  return { mcpServers }
}

export function renderCodexLibraryPluginFiles(opts = {}) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    transport = 'combined',
    pluginName = 'codex-memory-library',
    marketplaceName = 'local-agent-memory-library',
    libraryHome = null,
  } = opts
  const hasExplicitMode = Object.hasOwn(opts, 'mode') && opts.mode !== undefined && opts.mode !== null
  const mode = hasExplicitMode ? String(opts.mode) : 'shadow'

  if (!['stdio', 'command', 'combined'].includes(transport)) {
    throw new Error(`Unsupported transport: ${transport}`)
  }

  const resolvedRepo = path.resolve(repoRoot)
  const envOverride = (libraryHome || hasExplicitMode)
    ? {
        ...(libraryHome ? { AGENT_MEMORY_HOME: path.resolve(libraryHome) } : {}),
        ...(hasExplicitMode ? { AGENT_MEMORY_INJECT_MODE: mode } : {}),
      }
    : null

  const pluginJson = {
    name: pluginName,
    version: '0.1.0',
    description: 'Companion Memory Library plugin (T2 zero-error recall + library_* MCP)',
    hooks: './hooks/hooks.json',
    mcpServers: './.mcp.json',
    skills: './skills/',
  }
  const mcpJson = buildMcpManifest(resolvedRepo, transport, envOverride)
  const hooksJson = buildHooksManifest(resolvedRepo, transport, envOverride)

  const entries = [
    ['.codex-plugin/plugin.json', JSON.stringify(pluginJson, null, 2) + '\n'],
    ['.mcp.json', JSON.stringify(mcpJson, null, 2) + '\n'],
    ['hooks/hooks.json', JSON.stringify(hooksJson) + '\n'],
    ['skills/memory-library/SKILL.md', SKILL_CONTENT],
  ]

  const pluginFiles = new Map()
  let totalBytes = 0
  for (const [relPath, content] of entries) {
    pluginFiles.set(relPath, content)
    totalBytes += Buffer.byteLength(content, 'utf8')
  }

  const marketplaceJson = JSON.stringify({
    name: marketplaceName,
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: `./plugins/${pluginName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }, null, 2) + '\n'

  return {
    pluginName,
    marketplaceName,
    pluginFiles,
    marketplaceJson,
    totalBytes,
  }
}

export function assertCodexPluginDirectory(pluginDir, pluginName) {
  const stat = fs.lstatSync(pluginDir, { throwIfNoEntry: false })
  if (!stat) return
  if (stat.isDirectory()) {
    if (!fs.readdirSync(pluginDir).length) return
    const marker = path.join(pluginDir, '.codex-plugin', 'plugin.json')
    try {
      if (JSON.parse(fs.readFileSync(marker, 'utf8')).name === pluginName) return
    } catch {}
  }
  throw new Error(`Refusing to overwrite unrelated directory: ${pluginDir}`)
}

export function planCodexLibraryPlugin(marketplaceRoot, opts = {}) {
  if (typeof marketplaceRoot !== 'string' || !marketplaceRoot.trim()) {
    throw new TypeError('marketplaceRoot must be a non-empty string')
  }
  const rendered = renderCodexLibraryPluginFiles(opts)
  const { pluginName, marketplaceName } = rendered
  const resolvedRoot = path.resolve(marketplaceRoot)
  const pluginDir = path.join(resolvedRoot, 'plugins', pluginName)
  assertCodexPluginDirectory(pluginDir, pluginName)

  const marketplacePath = path.join(resolvedRoot, '.agents', 'plugins', 'marketplace.json')
  if (fs.existsSync(marketplacePath)) {
    const existing = JSON.parse(fs.readFileSync(marketplacePath, 'utf8').replace(/^\uFEFF/, ''))
    if (existing?.name !== marketplaceName || !Array.isArray(existing.plugins)) {
      throw new Error(`Refusing to overwrite unrelated marketplace manifest: ${marketplacePath}`)
    }
    const [listing] = JSON.parse(rendered.marketplaceJson).plugins
    const index = existing.plugins.findIndex(entry => entry?.name === pluginName)
    if (index < 0) existing.plugins.push(listing)
    else existing.plugins[index] = listing
    rendered.marketplaceJson = JSON.stringify(existing, null, 2) + '\n'
  }
  return { ...rendered, marketplaceRoot: resolvedRoot, pluginDir, marketplacePath }
}

export function buildCodexLibraryPlugin(marketplaceRoot, opts = {}) {
  const { marketplaceRoot: resolvedRoot, pluginDir, marketplacePath, pluginFiles, marketplaceJson, totalBytes } =
    planCodexLibraryPlugin(marketplaceRoot, opts)

  replaceDirAtomic(pluginDir, (staging) => {
    for (const [relPath, content] of pluginFiles) {
      const fullPath = path.join(staging, relPath)
      fs.mkdirSync(path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, content, 'utf8')
    }
  })

  writeFileAtomic(marketplacePath, marketplaceJson)

  return {
    marketplaceRoot: resolvedRoot,
    pluginDir,
    totalBytes,
    files: [...pluginFiles.keys()],
  }
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function mergeCodexConfig(existingToml = '', opts = {}) {
  const {
    pluginName = 'codex-memory-library',
    marketplaceName = 'local-agent-memory-library',
    enabled = true,
  } = opts
  const pluginKey = `${pluginName}@${marketplaceName}`
  const header = `[plugins."${pluginKey}"]`
  const enabledLine = `enabled = ${enabled ? 'true' : 'false'}`
  const source = String(existingToml ?? '')
  const eol = source.includes('\r\n') ? '\r\n' : '\n'

  if (!source.trim()) {
    return `${header}${eol}${enabledLine}${eol}`
  }

  const hasTrailingNewline = source.endsWith('\n')
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  if (hasTrailingNewline) lines.pop()

  const targetHeaderRe = new RegExp(`^\\s*\\[\\s*(?:plugins|"plugins"|'plugins')\\s*\\.\\s*(?:"${escapeRegex(pluginKey)}"|'${escapeRegex(pluginKey)}')\\s*\\]\\s*(?:#.*)?$`)
  const anyHeaderRe = /^\s*\[/
  const enabledKeyRe = /^(\s*(?:enabled|"enabled"|'enabled')\s*=\s*)(?:true|false)(\s*(?:#.*)?)$/

  const startIdx = lines.findIndex(line => targetHeaderRe.test(line))
  if (startIdx >= 0) {
    let endIdx = startIdx + 1
    while (endIdx < lines.length && !anyHeaderRe.test(lines[endIdx])) endIdx++

    let updated = false
    for (let i = startIdx + 1; i < endIdx; i++) {
      if (enabledKeyRe.test(lines[i])) {
        lines[i] = lines[i].replace(enabledKeyRe, `$1${enabled ? 'true' : 'false'}$2`)
        updated = true
        break
      }
    }
    if (!updated) {
      lines.splice(startIdx + 1, 0, enabledLine)
    }
    return lines.join(eol) + eol
  }

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  lines.push('', header, enabledLine)
  return lines.join(eol) + eol
}
