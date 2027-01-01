import { writeSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { createAdapter } from './sdk.mjs'

const READ_TOOLS = new Set([
  'read', 'read_file', 'view_file', 'grep', 'glob', 'grep_search', 'find_by_name', 'list_dir',
])
const SHELL_TOOLS = new Set([
  'bash', 'exec_command', 'shell_command', 'run_command', 'powershell', 'pwsh',
])
const WRITE_TOOLS = new Set([
  'write', 'edit', 'applypatch', 'apply_patch', 'multiedit', 'notebookedit', 'write_file', 'edit_file',
])

const PATH_KEYS = ['path', 'file_path', 'filePath', 'Path', 'TargetFile', 'SearchPath', 'DirectoryPath', 'notebook_path']
const QUERY_KEYS = ['pattern', 'query', 'Query', 'Pattern']

const PRIMARY_FILE_READERS = new Set([
  'cat', 'get-content', 'gc', 'type', 'head', 'tail', 'nl', 'bat', 'less', 'more',
])
const PRIMARY_SEARCHERS = new Set([
  'rg', 'grep', 'egrep', 'fgrep', 'select-string', 'sls', 'findstr',
])
const SAFE_PIPELINE_FILTERS = new Set([
  'select-object', 'select', 'where-object', 'where', 'measure-object', 'measure',
  'sort-object', 'sort', 'uniq', 'wc', 'cut', 'tr', 'out-string', 'format-table', 'ft',
  'format-list', 'fl', 'cd', 'set-location', 'sl', 'pushd', 'popd', 'pwd',
])
const GIT_READ_SUBCOMMANDS = new Set(['show', 'diff', 'log'])

const HEAD_TAIL_VALUE_FLAGS = new Set(['-n', '-c', '--lines', '--bytes'])
const GC_VALUE_FLAGS = new Set(['-totalcount', '-head', '-tail', '-readcount', '-encoding', '-delimiter', '-stream'])
const BAT_VALUE_FLAGS = new Set(['-r', '--line-range', '-l', '--language', '--theme', '--style'])
const SEARCHER_SHORT_VALUE_FLAGS = new Set(['-A', '-B', '-C', '-m', '-g', '-t', '-T', '-f'])
const SEARCHER_LONG_VALUE_FLAGS = new Set([
  '--after-context', '--before-context', '--context', '--max-count', '--glob', '--iglob',
  '--type', '--type-not', '--file', '--encoding', '--include', '--exclude', '--exclude-dir',
  '--color', '--colors', '-context', '-encoding', '-exclude', '-include',
])
const GIT_PRE_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])
const GIT_SUB_SHORT_VALUE_FLAGS = new Set(['-n', '-S', '-G', '-L', '-U'])
const GIT_SUB_LONG_VALUE_FLAGS = new Set(['--max-count', '--format', '--pretty', '--since', '--until', '--author'])

function unique(items) {
  return [...new Set(items.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))]
}

function clipError(text) {
  return String(text ?? '').trim().slice(0, 400)
}

function extractPathsFromInput(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return []
  const found = []
  for (const key of PATH_KEYS) {
    const val = toolInput[key]
    if (typeof val === 'string' && val.trim()) found.push(val.trim())
    else if (Array.isArray(val)) {
      for (const item of val) if (typeof item === 'string' && item.trim()) found.push(item.trim())
    }
  }
  if (Array.isArray(toolInput.paths)) {
    for (const item of toolInput.paths) if (typeof item === 'string' && item.trim()) found.push(item.trim())
  }
  const patchText = [toolInput.patch, toolInput.input, toolInput.diff].find(v => typeof v === 'string')
  if (patchText) {
    for (const [, file] of patchText.matchAll(/^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm)) {
      if (file.trim()) found.push(file.trim())
    }
    for (const [, file] of patchText.matchAll(/^\+{3}\s+(?:[ab]\/)?([^\s\t]+)$/gm)) {
      if (file.trim() && file.trim() !== '/dev/null') found.push(file.trim())
    }
  }
  return unique(found)
}

function extractQueryFromInput(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return undefined
  for (const key of QUERY_KEYS) {
    const val = toolInput[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

const EXIT_CODE_LINE_RE = /^(?:Process exited with code (\d+)|Exit (?:code|status)(?::\s*|\s+)(\d+)|\[exit code:\s*(\d+)\])(?=\s|$)/im
const CODEX_TERMINAL_OUTPUT_RE = /^Chunk ID:[^\r\n]*\r?\nWall time:[^\r\n]*\r?\nProcess exited with code \d+[^\r\n]*(?:\r?\nOriginal token count:[^\r\n]*)?\r?\nOutput:\r?\n([\s\S]*)$/i
const SAFE_STDERR_REDIR_RE = /^(?:&1|\s*(?:\/dev\/null|\$null|nul))(?=$|[\s;|&])/i

function unwrapFailureBody(text) {
  const codexBody = text.match(CODEX_TERMINAL_OUTPUT_RE)
  if (codexBody && codexBody[1].trim()) return codexBody[1].trim()
  const lines = text.trim().split(/\r?\n/)
  let start = 0
  while (start < lines.length && (!lines[start].trim() || EXIT_CODE_LINE_RE.test(lines[start].trim()))) {
    start++
  }
  if (start > 0 && start < lines.length) {
    return lines.slice(start).join('\n').trim()
  }
  return text.trim()
}

function parseFailureText(text, { readOnly = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return { failed: false }
  const exitMatch = text.match(EXIT_CODE_LINE_RE)
  if (exitMatch) {
    const code = Number(exitMatch[1] ?? exitMatch[2] ?? exitMatch[3])
    if (code === 0) return { failed: false }
    if (Number.isFinite(code) && code > 0) {
      return { failed: true, exitCode: code, errorText: clipError(unwrapFailureBody(text)) }
    }
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('Error:')) {
    return { failed: true, errorText: clipError(trimmed) }
  }
  if (!readOnly && (/ERR_ASSERTION/.test(text) || /\bnot ok \d+ -/.test(text))) {
    return { failed: true, errorText: clipError(trimmed) }
  }
  return { failed: false }
}

function numericExitCode(obj) {
  for (const candidate of [obj.exitCode, obj.exit_code, obj.metadata?.exitCode, obj.metadata?.exit_code]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return null
}

function inspectToolFailure(toolResponse, { readOnly = false } = {}) {
  if (toolResponse === null || toolResponse === undefined) return { failed: false }
  if (typeof toolResponse === 'string') return parseFailureText(toolResponse, { readOnly })
  if (typeof toolResponse === 'object') {
    const code = numericExitCode(toolResponse)
    const explicitError = (
      toolResponse.isError === true ||
      toolResponse.is_error === true ||
      toolResponse.status === 'error'
    )
    const parts = [
      toolResponse.error,
      toolResponse.stderr,
      toolResponse.message,
      toolResponse.output,
      toolResponse.text,
      toolResponse.stdout,
    ].filter(v => typeof v === 'string' && v.trim())
    const text = parts.join('\n')

    if (code !== null && code !== 0) {
      return { failed: true, exitCode: code, errorText: clipError(text || JSON.stringify(toolResponse)) }
    }
    if (explicitError) {
      const fromText = parseFailureText(text, { readOnly: false })
      return {
        failed: true,
        exitCode: code ?? fromText.exitCode,
        errorText: clipError(text || JSON.stringify(toolResponse)),
      }
    }
    if (code === 0) return { failed: false }
    return parseFailureText(text, { readOnly })
  }
  return { failed: false }
}

function looksLikePath(token) {
  if (typeof token !== 'string') return false
  const val = token.trim().replace(/^['"]|['"]$/g, '')
  if (!val || val === '.' || val === '..' || val.startsWith('-')) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val)) return false
  if (/[*?]/.test(val)) return false
  if (/^\/[a-zA-Z](?::.*)?$/.test(val)) return false
  if (val.includes('/') || val.includes('\\')) return true
  return /\.[a-zA-Z][a-zA-Z0-9]{0,10}$/.test(val)
}

function splitShellCommand(command) {
  const segments = []
  let current = []
  let token = ''
  let inToken = false
  let quoted = false
  let quoteChar = ''
  let hasUnsafeSyntax = false

  const flushToken = () => {
    if (inToken) {
      current.push({ value: token, quoted })
      token = ''
      inToken = false
      quoted = false
    }
  }
  const flushSegment = () => {
    flushToken()
    if (current.length) {
      segments.push(current)
      current = []
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quoteChar) {
      if (
        quoteChar === '"' &&
        ch === '\\' &&
        (command[i + 1] === '"' || command[i + 1] === '\\' || command[i + 1] === '$' || command[i + 1] === '`')
      ) {
        token += command[i + 1]
        i++
      } else if (ch === quoteChar) {
        quoteChar = ''
      } else {
        if (quoteChar === '"' && ((ch === '$' && command[i + 1] === '(') || ch === '`')) {
          hasUnsafeSyntax = true
        }
        token += ch
      }
      continue
    }

    if (ch === '\'' || ch === '"') {
      quoteChar = ch
      inToken = true
      quoted = true
      continue
    }

    if (ch === '\r' || ch === '\n' || ch === ';') {
      flushSegment()
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') i++
      flushSegment()
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') i++
      flushSegment()
      continue
    }
    if ((ch === '$' && command[i + 1] === '(') || ch === '`' || (ch === '<' && command[i + 1] === '(')) {
      hasUnsafeSyntax = true
      token += ch
      inToken = true
      continue
    }
    if (ch === '>') {
      const rest = command.slice(i + 1)
      const isStderrFd = !quoted && token === '2'
      const safeMatch = isStderrFd ? rest.match(SAFE_STDERR_REDIR_RE) : null
      if (safeMatch) {
        token = ''
        inToken = false
        i += safeMatch[0].length
      } else {
        hasUnsafeSyntax = true
        if (command[i + 1] === '>') i++
        flushToken()
      }
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }

    token += ch
    inToken = true
  }
  flushSegment()

  return { segments, hasUnsafeSyntax }
}

function stripEnvAssignments(tokens) {
  let idx = 0
  while (idx < tokens.length && !tokens[idx].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx].value)) {
    idx++
  }
  return tokens.slice(idx)
}

function extractCommandName(tok) {
  return path.posix.basename(tok.value.replaceAll('\\', '/')).replace(/\.exe$/i, '').toLowerCase()
}

function collectFallbackPaths(segments) {
  const paths = []
  for (const rawSeg of segments) {
    const seg = stripEnvAssignments(rawSeg)
    for (let i = 1; i < seg.length; i++) {
      const val = seg[i].value
      if (looksLikePath(val)) paths.push(val)
    }
  }
  return unique(paths)
}

function analyzeShellCommand(command) {
  const { segments, hasUnsafeSyntax } = splitShellCommand(command)
  let hasPrimaryRead = false
  let hasWriteSegment = false
  const paths = []
  let query

  for (const rawSeg of segments) {
    const seg = stripEnvAssignments(rawSeg)
    if (!seg.length) continue
    const cmdName = extractCommandName(seg[0])
    const args = seg.slice(1)

    if (PRIMARY_FILE_READERS.has(cmdName)) {
      hasPrimaryRead = true
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value
        const lower = val.toLowerCase()
        if (!args[i].quoted && (lower === '-path' || lower === '-literalpath')) {
          const next = args[++i]?.value
          if (next) {
            for (const item of next.split(',')) if (looksLikePath(item)) paths.push(item.trim())
          }
          continue
        }
        if (!args[i].quoted && (lower.startsWith('-path:') || lower.startsWith('-literalpath:'))) {
          const colonIdx = val.indexOf(':')
          const inlinePaths = val.slice(colonIdx + 1)
          for (const item of inlinePaths.split(',')) if (looksLikePath(item)) paths.push(item.trim())
          continue
        }
        const takesValue = !args[i].quoted && (
          ((cmdName === 'head' || cmdName === 'tail') && HEAD_TAIL_VALUE_FLAGS.has(val)) ||
          ((cmdName === 'get-content' || cmdName === 'gc') && GC_VALUE_FLAGS.has(lower)) ||
          (cmdName === 'bat' && BAT_VALUE_FLAGS.has(val))
        )
        if (takesValue) {
          i++
          continue
        }
        if (!args[i].quoted && val.startsWith('-')) continue
        if (looksLikePath(val)) paths.push(val)
      }
      continue
    }

    if (cmdName === 'sed') {
      let quiet = false
      let inPlace = false
      let hasScriptFlag = false
      for (const arg of args) {
        if (arg.quoted) continue
        if (/^-[a-zA-Z]*i/.test(arg.value) || /^--in-place(?:=|$)/.test(arg.value)) inPlace = true
        if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg.value) || arg.value === '--quiet' || arg.value === '--silent') quiet = true
        if (arg.value === '-e' || arg.value === '-f' || arg.value.startsWith('--expression=') || arg.value.startsWith('--file=')) {
          hasScriptFlag = true
        }
      }
      if (!quiet || inPlace) {
        hasWriteSegment = true
        continue
      }
      hasPrimaryRead = true
      let skippedExpr = hasScriptFlag
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value
        if (!args[i].quoted && (val === '-e' || val === '-f')) {
          i++
          continue
        }
        if (!args[i].quoted && val.startsWith('-')) continue
        if (!skippedExpr) {
          skippedExpr = true
          continue
        }
        if (looksLikePath(val)) paths.push(val)
      }
      continue
    }

    if (PRIMARY_SEARCHERS.has(cmdName)) {
      hasPrimaryRead = true
      let segQuery
      let afterDoubleDash = false
      for (let i = 0; i < args.length; i++) {
        const val = args[i].value
        const lower = val.toLowerCase()
        if (!afterDoubleDash && !args[i].quoted && val === '--') {
          afterDoubleDash = true
          continue
        }
        if (!afterDoubleDash && !args[i].quoted) {
          if (lower === '-e' || lower === '--regexp' || lower === '-pattern') {
            const pat = args[++i]?.value
            if (pat && !segQuery) segQuery = pat
            continue
          }
          if (lower.startsWith('--regexp=')) {
            const pat = val.slice('--regexp='.length)
            if (pat && !segQuery) segQuery = pat
            continue
          }
          if (lower.startsWith('-pattern:')) {
            const pat = val.slice('-pattern:'.length)
            if (pat && !segQuery) segQuery = pat
            continue
          }
          if (lower.startsWith('/c:')) {
            const pat = val.slice(3)
            if (pat && !segQuery) segQuery = pat
            continue
          }
          if (lower === '-path' || lower === '-literalpath' || lower === '--path') {
            const next = args[++i]?.value
            if (next) {
              for (const item of next.split(',')) if (looksLikePath(item)) paths.push(item.trim())
            }
            continue
          }
          if (lower.startsWith('-path:') || lower.startsWith('-literalpath:') || lower.startsWith('--path=')) {
            const sepIdx = lower.startsWith('--path=') ? val.indexOf('=') : val.indexOf(':')
            const inlinePaths = val.slice(sepIdx + 1)
            for (const item of inlinePaths.split(',')) if (looksLikePath(item)) paths.push(item.trim())
            continue
          }
          if (SEARCHER_SHORT_VALUE_FLAGS.has(val) || SEARCHER_LONG_VALUE_FLAGS.has(lower)) {
            i++
            continue
          }
          if (val.startsWith('-') || /^\/[a-zA-Z]+$/.test(val)) continue
        }
        if (!segQuery) {
          segQuery = val
        } else if (looksLikePath(val)) {
          paths.push(val)
        }
      }
      if (segQuery && !query) query = segQuery
      continue
    }

    if (cmdName === 'git') {
      let idx = 0
      while (idx < args.length) {
        const val = args[idx].value
        if (!args[idx].quoted && GIT_PRE_VALUE_FLAGS.has(val)) {
          idx += 2
          continue
        }
        if (!args[idx].quoted && val.startsWith('-')) {
          idx++
          continue
        }
        break
      }
      const subcmd = args[idx]?.value?.toLowerCase() ?? ''
      const rest = args.slice(idx + 1)
      const writesOutput = rest.some(a => !a.quoted && (a.value === '-o' || a.value === '--output' || a.value.startsWith('--output=')))
      if (!GIT_READ_SUBCOMMANDS.has(subcmd) || writesOutput) {
        hasWriteSegment = true
        continue
      }
      hasPrimaryRead = true
      let afterDoubleDash = false
      for (let i = 0; i < rest.length; i++) {
        const val = rest[i].value
        const lower = val.toLowerCase()
        if (!afterDoubleDash && !rest[i].quoted && val === '--') {
          afterDoubleDash = true
          continue
        }
        if (!afterDoubleDash && !rest[i].quoted) {
          if (GIT_SUB_SHORT_VALUE_FLAGS.has(val) || GIT_SUB_LONG_VALUE_FLAGS.has(lower)) {
            i++
            continue
          }
          if (val.startsWith('-')) continue
        }
        if (subcmd === 'show') {
          const revPath = val.match(/^([^/\\:]{2,}):(.+)$/)
          if (revPath && looksLikePath(revPath[2])) {
            paths.push(revPath[2])
            continue
          }
        }
        if (looksLikePath(val)) paths.push(val)
      }
      continue
    }

    if (cmdName === 'sort') {
      const writesOutput = args.some(a => (
        a.value === '-o' ||
        a.value.startsWith('-o') ||
        /^-[bdfgiMhnRrVuzc]+o/.test(a.value) ||
        a.value === '--output' ||
        a.value.startsWith('--output=') ||
        /^\/o(?:utput)?(?::|$)/i.test(a.value)
      ))
      if (writesOutput) hasWriteSegment = true
      continue
    }

    if (SAFE_PIPELINE_FILTERS.has(cmdName)) {
      continue
    }

    hasWriteSegment = true
  }

  const uniquePaths = unique(paths)
  const isReadOnly = !hasUnsafeSyntax && hasPrimaryRead && !hasWriteSegment && (uniquePaths.length > 0 || Boolean(query))
  return {
    isReadOnly,
    paths: isReadOnly ? uniquePaths : collectFallbackPaths(segments),
    query: isReadOnly ? query : undefined,
  }
}

export function classifyCodexTool(toolName, toolInput, toolResponse, _cwd) {
  const name = String(toolName ?? '')
  const lower = name.toLowerCase()

  if (READ_TOOLS.has(lower)) {
    const paths = extractPathsFromInput(toolInput)
    const query = extractQueryFromInput(toolInput)
    return {
      eventType: 'tool_read',
      tool: {
        name,
        paths,
        ...(query ? { query } : {}),
      },
    }
  }

  if (SHELL_TOOLS.has(lower)) {
    const command = String(toolInput?.command ?? toolInput?.cmd ?? '')
    const analyzed = analyzeShellCommand(command)
    const failure = inspectToolFailure(toolResponse, { readOnly: analyzed.isReadOnly })
    if (failure.failed) {
      return {
        eventType: 'tool_fail',
        tool: {
          name,
          command,
          paths: analyzed.paths,
          ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
          errorText: failure.errorText,
        },
      }
    }
    if (analyzed.isReadOnly) {
      return {
        eventType: 'tool_read',
        tool: {
          name,
          command,
          paths: analyzed.paths,
          ...(analyzed.query ? { query: analyzed.query } : {}),
        },
      }
    }
    return {
      eventType: 'tool_write',
      tool: {
        name,
        command,
        paths: analyzed.paths,
      },
    }
  }

  if (WRITE_TOOLS.has(lower)) {
    const paths = extractPathsFromInput(toolInput)
    const failure = inspectToolFailure(toolResponse)
    if (failure.failed) {
      return {
        eventType: 'tool_fail',
        tool: {
          name,
          paths,
          ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
          errorText: failure.errorText,
        },
      }
    }
    return {
      eventType: 'tool_write',
      tool: {
        name,
        paths,
      },
    }
  }

  const paths = extractPathsFromInput(toolInput)
  const query = extractQueryFromInput(toolInput)
  const failure = inspectToolFailure(toolResponse)
  if (failure.failed) {
    return {
      eventType: 'tool_fail',
      tool: {
        name,
        paths,
        ...(query ? { query } : {}),
        ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
        errorText: failure.errorText,
      },
    }
  }
  return {
    eventType: 'tool_write',
    tool: {
      name,
      paths,
      ...(query ? { query } : {}),
    },
  }
}

function toStandardEvent(raw) {
  if (!raw || typeof raw !== 'object') return null
  const sid = raw.session_id
  if (typeof sid !== 'string' || !sid.trim()) return null
  const hook = raw.hook_event_name
  const turnId = typeof raw.turn_id === 'string' && raw.turn_id ? raw.turn_id : undefined
  const cwd = typeof raw.cwd === 'string' ? raw.cwd : ''
  const ts = Number.isFinite(raw.ts) ? raw.ts : Date.now()

  if (hook === 'UserPromptSubmit') {
    return {
      adapter: 'codex',
      eventType: 'prompt',
      sid,
      ...(turnId ? { turnId } : {}),
      cwd,
      text: typeof raw.prompt === 'string' ? raw.prompt : '',
      ts,
    }
  }
  if (hook === 'PostToolUse') {
    const classified = classifyCodexTool(raw.tool_name, raw.tool_input, raw.tool_response, cwd)
    return {
      adapter: 'codex',
      eventType: classified.eventType,
      sid,
      ...(turnId ? { turnId } : {}),
      cwd,
      tool: {
        ...(raw.tool_use_id ? { callId: String(raw.tool_use_id) } : {}),
        ...classified.tool,
      },
      ts,
    }
  }
  if (hook === 'Stop') {
    return {
      adapter: 'codex',
      eventType: 'stop',
      sid,
      ...(turnId ? { turnId } : {}),
      cwd,
      ts,
    }
  }
  return null
}

function fromCoreResult(result, raw) {
  if (
    (raw?.hook_event_name === 'UserPromptSubmit' || raw?.hook_event_name === 'PostToolUse') &&
    typeof result?.injectText === 'string' &&
    result.injectText.length > 0
  ) {
    return {
      hookSpecificOutput: {
        hookEventName: raw.hook_event_name,
        additionalContext: result.injectText,
      },
    }
  }
  return {}
}

export const codexAdapter = createAdapter({
  name: 'codex',
  toStandardEvent,
  fromCoreResult,
})

export function createCodexStdioServer(opts = {}) {
  async function handleMessage(msg) {
    let safeId = null
    try {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }
      }
      const { id, method, params = {} } = msg
      if (id !== undefined) safeId = id
      const reply = result => ({ jsonrpc: '2.0', id, result })
      const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

      if (typeof method !== 'string') return fail(-32600, 'Invalid request')
      if (id === undefined || method.startsWith('notifications/')) return null

      switch (method) {
        case 'initialize':
          return reply({
            protocolVersion: typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'codex_library_events', version: '0.1.0' },
          })
        case 'tools/list':
          return reply({ tools: [] })
        case 'ping':
          return reply({})
        case 'tools/call': {
          const threadId = params?._meta?.threadId
          const event = params?.arguments
          if (
            params?.name !== 'dispatch' ||
            typeof threadId !== 'string' ||
            threadId.length === 0 ||
            threadId !== event?.session_id
          ) {
            return fail(-32602, 'Invalid Codex library hook event')
          }
          const output = await codexAdapter.runPayload(event, opts)
          let text = '{}'
          try {
            const serialized = JSON.stringify(output)
            if (typeof serialized === 'string') text = serialized
          } catch {}
          return reply({ content: [{ type: 'text', text }] })
        }
        default:
          return fail(-32601, 'Method not found: ' + method)
      }
    } catch {
      return { jsonrpc: '2.0', id: safeId, error: { code: -32603, message: 'Internal error' } }
    }
  }

  return { handleMessage }
}

function writeLine(text) {
  try {
    const buf = Buffer.from(String(text), 'utf8')
    let sent = 0
    while (sent < buf.length) {
      const written = writeSync(1, buf, sent, buf.length - sent)
      if (written <= 0) break
      sent += written
    }
    return true
  } catch {
    return false
  }
}

async function runStdioLoop() {
  process.stdin.on('error', () => {})
  process.stdout.on('error', () => {})
  const server = createCodexStdioServer()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines.on('error', () => {})
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        if (!writeLine('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n')) break
        continue
      }
      let reply
      try {
        reply = await server.handleMessage(msg)
      } catch {
        const safeId = msg && typeof msg === 'object' && !Array.isArray(msg) && msg.id !== undefined ? msg.id : null
        reply = { jsonrpc: '2.0', id: safeId, error: { code: -32603, message: 'Internal error' } }
      }
      if (reply) {
        let serialized
        try {
          serialized = JSON.stringify(reply)
        } catch {
          serialized = '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}'
        }
        if (!writeLine(serialized + '\n')) break
      }
    }
  } catch {
    // Fail-open on stdio shutdown/pipe errors
  } finally {
    try { lines.close() } catch {}
  }
}

function commandOptions() {
  const { values: { home, mode } } = parseArgs({
    options: { home: { type: 'string' }, mode: { type: 'string' } },
  })
  const env = { ...process.env }
  if (home !== undefined) {
    if (!home.trim()) throw new Error('Empty library home')
    env.AGENT_MEMORY_HOME = path.resolve(home)
  }
  if (mode !== undefined) {
    if (!['off', 'shadow', 'auto'].includes(mode)) throw new Error(`Unsupported inject mode: ${mode}`)
    env.AGENT_MEMORY_INJECT_MODE = mode
  }
  return { env }
}

if (import.meta.main) {
  process.stdin.on('error', () => {})
  process.stdout.on('error', () => {})
  try {
    if (process.argv[2] === '--stdio') {
      await runStdioLoop()
    } else {
      await codexAdapter.runStdioCommand(commandOptions())
    }
  } catch {
    if (process.argv[2] !== '--stdio') {
      writeLine('{}\n')
    }
  }
}
