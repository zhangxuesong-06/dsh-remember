import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const SHARED_ENV_VARS = [
  'AGENT_MEMORY_HOME',
  'AGENT_MEMORY_INJECT_MODE',
  'AGENT_MEMORY_ONNX_MODEL_DIR',
  'CODEX_MEMORY_HOME',
  'CODEX_HOME',
]

const SKILL_CONTENT = `---
name: memory-library
description: 按记忆索书单核验并读写跨会话记忆图书馆卡片。
---

- 收到 \`[记忆索书单 #C-...]\` 时，对照当前条件与排除项，复用前先调 \`library_read("C-...")\` 核验原文。
- 主动查经验用 \`library_recall\`，按原字查证用 \`library_trace\`，确认结论后用 \`library_archive\` 归档。
`

function buildHooksManifest(repoRoot, transport) {
  const codexAdapterPath = path.resolve(repoRoot, 'agent-memory', 'library', 'adapters', 'codex.mjs').replaceAll('\\', '/')

  if (transport === 'command') {
    const command = `node "${codexAdapterPath}"`
    const entry = () => [{ hooks: [{ type: 'command', command, commandWindows: command, timeout: 15 }] }]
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

export function buildCodexLibraryPlugin(marketplaceRoot, opts = {}) {
  if (typeof marketplaceRoot !== 'string' || !marketplaceRoot.trim()) {
    throw new TypeError('marketplaceRoot must be a non-empty string')
  }
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    transport = 'stdio',
    pluginName = 'codex-memory-library',
    marketplaceName = 'local-agent-memory-library',
    libraryHome = null,
  } = opts
  const hasExplicitMode = Object.hasOwn(opts, 'mode') && opts.mode !== undefined && opts.mode !== null
  const mode = hasExplicitMode ? String(opts.mode) : 'shadow'

  if (!['stdio', 'command', 'combined'].includes(transport)) {
    throw new Error(`Unsupported transport: ${transport}`)
  }

  const resolvedRoot = path.resolve(marketplaceRoot)
  const resolvedRepo = path.resolve(repoRoot)
  const pluginDir = path.join(resolvedRoot, 'plugins', pluginName)

  const existingStat = fs.lstatSync(pluginDir, { throwIfNoEntry: false })
  if (existingStat?.isDirectory() && fs.readdirSync(pluginDir).length > 0) {
    const marker = path.join(pluginDir, '.codex-plugin', 'plugin.json')
    let existingName = null
    try { existingName = JSON.parse(fs.readFileSync(marker, 'utf8')).name } catch {}
    if (existingName !== pluginName) {
      throw new Error(`Refusing to overwrite unrelated directory: ${pluginDir}`)
    }
  }

  const marketplacePath = path.join(resolvedRoot, '.agents', 'plugins', 'marketplace.json')
  if (fs.existsSync(marketplacePath)) {
    let existingMarketName = null
    try { existingMarketName = JSON.parse(fs.readFileSync(marketplacePath, 'utf8')).name } catch {}
    if (existingMarketName !== marketplaceName) {
      throw new Error(`Refusing to overwrite unrelated marketplace manifest: ${marketplacePath}`)
    }
  }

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
  const hooksJson = buildHooksManifest(resolvedRepo, transport)

  const pluginFiles = [
    ['.codex-plugin/plugin.json', JSON.stringify(pluginJson, null, 2) + '\n'],
    ['.mcp.json', JSON.stringify(mcpJson, null, 2) + '\n'],
    ['hooks/hooks.json', JSON.stringify(hooksJson) + '\n'],
    ['skills/memory-library/SKILL.md', SKILL_CONTENT],
  ]

  let totalBytes = 0
  const files = []
  for (const [relPath, content] of pluginFiles) {
    const fullPath = path.join(pluginDir, relPath)
    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.writeFileSync(fullPath, content, 'utf8')
    totalBytes += Buffer.byteLength(content, 'utf8')
    files.push(relPath)
  }

  fs.mkdirSync(path.dirname(marketplacePath), { recursive: true })
  fs.writeFileSync(marketplacePath, JSON.stringify({
    name: marketplaceName,
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: `./plugins/${pluginName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }, null, 2) + '\n', 'utf8')

  return {
    marketplaceRoot: resolvedRoot,
    pluginDir,
    totalBytes,
    files,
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

  const targetHeaderRe = new RegExp(`^\\s*\\[plugins\\.\\s*(?:"${escapeRegex(pluginKey)}"|'${escapeRegex(pluginKey)}')\\s*\\]\\s*(?:#.*)?$`)
  const anyHeaderRe = /^\s*\[/
  const enabledKeyRe = /^(\s*enabled\s*=\s*)(?:true|false)(\s*(?:#.*)?)$/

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
