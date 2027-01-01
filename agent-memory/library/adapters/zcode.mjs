#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createAdapter } from './sdk.mjs'
import { classifyCodexTool } from './codex.mjs'
import { SKILL_CONTENT } from './codex-plugin.mjs'

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..')
const INJECT_EVENTS = new Set(['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'])
const TOOL_MATCHER = 'Read|Grep|Glob|Bash|Write|Edit|ApplyPatch|MultiEdit|NotebookEdit'
const EXIT_HEADER_RE = /^(?:Process exited with code (\d+)|Exit (?:code|status)(?::\s*|\s+)(\d+)|\[exit code:\s*(\d+)\])(?=\s|$)/i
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

function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined
  for (const key of keys) {
    const val = obj[key]
    if (val !== undefined && val !== null && val !== '') return val
  }
  return undefined
}

function clipError(text) {
  return String(text ?? '').trim().slice(0, 400)
}

function collectErrorParts(...parts) {
  const out = []
  const seen = new Set()
  for (const part of parts) {
    if (part === undefined || part === null || part === '') continue
    let text = ''
    if (typeof part === 'string') {
      text = part.trim()
    } else {
      try {
        const json = JSON.stringify(part)
        if (json && json !== '{}' && json !== '""') text = json
      } catch {}
    }
    if (text && !seen.has(text)) {
      seen.add(text)
      out.push(text)
    }
  }
  return out
}

function extractExitCodeFromText(text) {
  const match = String(text ?? '').match(EXIT_HEADER_RE)
  if (!match) return undefined
  const raw = match[1] ?? match[2] ?? match[3]
  const parsed = Number(raw)
  return Number.isInteger(parsed) ? parsed : undefined
}

function unwrapExitHeaders(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  let start = 0
  while (start < lines.length && (!lines[start].trim() || EXIT_HEADER_RE.test(lines[start].trim()))) {
    start++
  }
  if (start > 0 && start < lines.length) {
    return lines.slice(start).join('\n').trim()
  }
  return String(text ?? '').trim()
}

export function classifyZcodeTool(toolName, toolInput, toolResponse, cwd, { failed = false, error, errorDetails } = {}) {
  const combinedExplicit = collectErrorParts(error, errorDetails).join('\n')
  const explicitErr = clipError(combinedExplicit)
  const responseExit = toolResponse && typeof toolResponse === 'object' && Number.isInteger(toolResponse.exitCode)
    ? toolResponse.exitCode
    : undefined
  const response = explicitErr
    ? {
        isError: true,
        error: explicitErr,
        output: toolResponse,
        ...(responseExit !== undefined ? { exitCode: responseExit } : {}),
      }
    : toolResponse
  const classified = classifyCodexTool(toolName, toolInput, response, cwd)
  if (!classified) return null
  if (failed || classified.eventType === 'tool_fail') {
    const respDetail = toolResponse && typeof toolResponse === 'object'
      ? collectErrorParts(toolResponse.stderr, toolResponse.error, toolResponse.output)
      : collectErrorParts(toolResponse)
    const mergedRaw = collectErrorParts(combinedExplicit, ...respDetail, classified.tool?.errorText).join('\n')
    const errText = clipError(unwrapExitHeaders(mergedRaw))
    const parsedExit = extractExitCodeFromText(mergedRaw)
    const exitCode = Number.isInteger(responseExit)
      ? responseExit
      : (parsedExit !== undefined ? parsedExit : (Number.isInteger(classified.tool?.exitCode) ? classified.tool.exitCode : 1))
    return {
      eventType: 'tool_fail',
      tool: {
        ...classified.tool,
        exitCode,
        ...(errText ? { errorText: errText } : {}),
      },
    }
  }
  return classified
}

export function toZcodeStandardEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const eventName = String(pick(raw, 'hook_event_name', 'hookEventName') ?? '')
  const sid = pick(raw, 'session_id', 'sessionId')
  if (typeof sid !== 'string' || !sid.trim()) return null

  const cwd = String(pick(raw, 'cwd', 'cwd_path') ?? process.cwd())
  const turnId = pick(raw, 'turnId', 'turn_id', 'turnID')
  const rawTs = Number(pick(raw, 'timestamp', 'ts'))
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Date.now()
  const base = {
    adapter: 'zcode',
    sid: sid.trim(),
    ...(turnId !== undefined ? { turnId: String(turnId) } : {}),
    cwd,
    ts,
  }

  switch (eventName) {
    case 'SessionStart':
      return pick(raw, 'source') === 'compact'
        ? { ...base, eventType: 'compact' }
        : null
    case 'UserPromptSubmit': {
      const prompt = pick(raw, 'prompt')
      if (typeof prompt !== 'string' || !prompt.trim()) return null
      return { ...base, eventType: 'prompt', text: prompt }
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const toolName = String(pick(raw, 'tool_name', 'toolName') ?? '').trim()
      if (!toolName) return null
      const toolInput = pick(raw, 'tool_input', 'toolInput')
      const toolResponse = raw.tool_response ?? raw.toolResponse
      const callId = pick(raw, 'tool_use_id', 'toolUseId', 'toolCallId', 'tool_call_id', 'call_id')
      const error = pick(raw, 'error')
      const errorDetails = pick(raw, 'error_details', 'errorDetails')
      const classified = classifyZcodeTool(toolName, toolInput, toolResponse, cwd, {
        failed: eventName === 'PostToolUseFailure',
        error,
        errorDetails,
      })
      if (!classified) return null
      return {
        ...base,
        eventType: classified.eventType,
        tool: {
          ...classified.tool,
          ...(callId !== undefined ? { callId: String(callId) } : {}),
        },
      }
    }
    case 'Stop':
      return { ...base, eventType: 'stop' }
    default:
      return null
  }
}

export function fromZcodeCoreResult(coreResult, raw) {
  const eventName = String(pick(raw, 'hook_event_name', 'hookEventName') ?? '')
  const injectText = coreResult?.injectText
  if (typeof injectText !== 'string' || !injectText || !INJECT_EVENTS.has(eventName)) {
    return {}
  }
  return {
    hookSpecificOutput: {
      hookEventName: eventName,
      additionalContext: injectText,
    },
  }
}

export const zcodeAdapter = createAdapter({
  name: 'zcode',
  toStandardEvent: toZcodeStandardEvent,
  fromCoreResult: fromZcodeCoreResult,
  emptyOutput: () => ({}),
})

export function parseCliArgs(argv = process.argv.slice(2)) {
  let home = null
  let mode = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--home') {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error('--home 缺少参数值')
      home = value
    } else if (arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length)
      if (!value) throw new Error('--home 缺少参数值')
      home = value
    } else if (arg === '--mode') {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error('--mode 缺少参数值')
      mode = value
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length)
      if (!value) throw new Error('--mode 缺少参数值')
      mode = value
    }
  }
  if (mode !== null && !['off', 'shadow', 'auto'].includes(mode)) {
    throw new Error(`Unsupported inject mode: ${mode}`)
  }
  return { home, mode }
}

export function renderZcodeLibraryPluginFiles(opts = {}) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    pluginName = 'zcode-memory-library',
    libraryHome = null,
  } = opts
  const hasExplicitMode = Object.hasOwn(opts, 'mode') && opts.mode !== undefined && opts.mode !== null
  const mode = hasExplicitMode ? String(opts.mode) : 'shadow'
  if (!['off', 'shadow', 'auto'].includes(mode)) {
    throw new Error(`Unsupported inject mode: ${mode}`)
  }

  const resolvedRepo = path.resolve(repoRoot)
  const resolvedHome = libraryHome ? path.resolve(libraryHome) : null
  const zcodeAdapterPath = path.resolve(resolvedRepo, 'agent-memory', 'library', 'adapters', 'zcode.mjs')
  const mcpServerPath = path.resolve(resolvedRepo, 'agent-memory', 'library', 'mcp-server.mjs')

  const hookArgs = [zcodeAdapterPath]
  if (resolvedHome) hookArgs.push('--home', resolvedHome)
  if (hasExplicitMode) hookArgs.push('--mode', mode)

  const mcpEnv = (resolvedHome || hasExplicitMode)
    ? {
        ...(resolvedHome ? { AGENT_MEMORY_HOME: resolvedHome } : {}),
        ...(hasExplicitMode ? { AGENT_MEMORY_INJECT_MODE: mode } : {}),
      }
    : null

  const hookEntry = (matcher) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'process', command: process.execPath, args: hookArgs, timeoutMs: 15000 }],
  })

  const pluginJson = {
    name: pluginName,
    version: '0.1.0',
    description: '伴生记忆图书馆插件（T2 零报错召回 + 无冲突 library_* MCP）。',
    author: { name: 'local' },
    license: 'MIT',
    skills: './skills',
  }
  const mcpJson = {
    mcpServers: {
      'agent-memory-library': {
        command: process.execPath,
        args: [mcpServerPath, '--agent', 'zcode'],
        ...(mcpEnv ? { env: mcpEnv } : {}),
        timeoutMs: 30000,
      },
    },
  }
  const hooksJson = {
    hooks: {
      SessionStart: [hookEntry('^compact$')],
      UserPromptSubmit: [hookEntry()],
      PostToolUse: [hookEntry(TOOL_MATCHER)],
      PostToolUseFailure: [hookEntry(TOOL_MATCHER)],
      Stop: [hookEntry()],
    },
  }

  const entries = [
    ['.zcode-plugin/plugin.json', JSON.stringify(pluginJson, null, 2) + '\n'],
    ['.mcp.json', JSON.stringify(mcpJson, null, 2) + '\n'],
    ['hooks/hooks.json', JSON.stringify(hooksJson) + '\n'],
    ['skills/memory-library/SKILL.md', SKILL_CONTENT],
  ]

  const files = new Map()
  let totalBytes = 0
  for (const [relPath, content] of entries) {
    files.set(relPath, content)
    totalBytes += Buffer.byteLength(content, 'utf8')
  }
  return { pluginName, files, totalBytes }
}

export function assertZcodePluginDirectory(pluginDir, pluginName) {
  const existing = fs.lstatSync(pluginDir, { throwIfNoEntry: false })
  if (!existing) return
  if (existing.isDirectory()) {
    if (fs.readdirSync(pluginDir).length === 0) return
    const marker = path.join(pluginDir, '.zcode-plugin', 'plugin.json')
    try {
      if (JSON.parse(fs.readFileSync(marker, 'utf8')).name === pluginName) return
    } catch { /* Missing or unreadable ownership marker. */ }
  }
  throw new Error(`Refusing to overwrite unrelated directory: ${pluginDir}`)
}

export function buildZcodeLibraryPlugin(pluginDir, opts = {}) {
  if (typeof pluginDir !== 'string' || !pluginDir.trim()) {
    throw new TypeError('pluginDir must be a non-empty string')
  }
  const { pluginName, files, totalBytes } = renderZcodeLibraryPluginFiles(opts)
  const resolvedDir = path.resolve(pluginDir)
  assertZcodePluginDirectory(resolvedDir, pluginName)

  replaceDirAtomic(resolvedDir, (staging) => {
    for (const [relPath, content] of files) {
      const fullPath = path.join(staging, relPath)
      fs.mkdirSync(path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, content, 'utf8')
    }
  })

  return { pluginDir: resolvedDir, totalBytes, files: [...files.keys()] }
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

async function runCli() {
  try {
    const { home, mode } = parseCliArgs(process.argv.slice(2))
    let rawText = ''
    try { rawText = fs.readFileSync(0, 'utf8') } catch { return }
    const trimmed = rawText.trim()
    if (!trimmed) return
    let payload
    try { payload = JSON.parse(trimmed) } catch { return }
    const stdEvent = toZcodeStandardEvent(payload)
    if (!stdEvent) return
    const env = {
      ...process.env,
      ...(home ? { AGENT_MEMORY_HOME: path.resolve(home) } : {}),
      ...(mode ? { AGENT_MEMORY_INJECT_MODE: mode } : {}),
    }
    const opts = {
      ...(home ? { repoRoot: path.resolve(home) } : {}),
      env,
    }
    const output = await zcodeAdapter.runPayload(payload, opts)
    if (output && typeof output === 'object' && output.hookSpecificOutput) {
      writeAllStdout(JSON.stringify(output) + '\n')
    }
  } catch {}
}

if (import.meta.main) {
  await runCli()
  process.exit(0)
}
