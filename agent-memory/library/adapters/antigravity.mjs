#!/usr/bin/env node
// Antigravity two-step relay companion adapter.
// Keep top-level imports minimal so PreInvocation(invocationNum > 0) never loads
// SQLite, hook-core.mjs, or codex.mjs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mergePendingSlip, popPendingSlip } from './sdk.mjs'

const READ_TOOLS = new Set([
  'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'view_file_outline', 'view_code_item',
])
const SHELL_TOOLS = new Set(['run_command', 'bash', 'exec_command'])
const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
])
const PATH_KEYS = ['Path', 'TargetFile', 'SearchPath', 'DirectoryPath', 'AbsolutePath', 'path', 'file_path', 'filePath']
const QUERY_KEYS = ['Query', 'Pattern', 'query', 'pattern']

function extractUserRequest(raw) {
  const text = String(raw ?? '')
  const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(text)
  return (match ? match[1] : text).trim()
}

function resolveCwd(payload) {
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) return payload.cwd.trim()
  if (Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()) {
    return payload.workspacePaths[0].trim()
  }
  return process.cwd()
}

function extractPaths(args) {
  if (!args || typeof args !== 'object') return []
  const out = []
  for (const key of PATH_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) out.push(val.trim())
    else if (Array.isArray(val)) {
      for (const item of val) if (typeof item === 'string' && item.trim()) out.push(item.trim())
    }
  }
  return [...new Set(out)]
}

function extractQuery(args) {
  if (!args || typeof args !== 'object') return undefined
  for (const key of QUERY_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

function clipError(text) {
  return String(text ?? '').trim().slice(0, 400)
}

function toInjectSteps(injectText) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: injectText,
        },
      },
    ],
  }
}

export function resolveScratchDir(payload) {
  if (typeof payload?.scratchDir === 'string' && payload.scratchDir.trim()) {
    return path.resolve(payload.scratchDir.trim())
  }
  if (typeof payload?.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()) {
    return path.join(path.resolve(payload.artifactDirectoryPath.trim()), 'scratch')
  }
  const sid = typeof payload?.conversationId === 'string' && payload.conversationId.trim()
    ? payload.conversationId.trim()
    : 'default'
  return path.join(os.tmpdir(), 'agent-memory-library-ag-scratch', sid.replace(/[^a-z0-9._-]/gi, '_').slice(0, 64))
}

export function classifyAntigravityTool(toolName, args, errText, cwd, classifyCodexToolFn = null) {
  const name = String(toolName ?? '').trim()
  const lower = name.toLowerCase()
  const safeArgs = args && typeof args === 'object' ? args : {}
  const error = typeof errText === 'string' ? errText.trim() : ''

  if (READ_TOOLS.has(lower)) {
    const paths = extractPaths(safeArgs)
    const query = extractQuery(safeArgs)
    const tool = {
      name,
      ...(paths.length ? { paths } : {}),
      ...(query ? { query } : {}),
      ...(error ? { exitCode: 1, errorText: clipError(error) } : {}),
    }
    return { eventType: error ? 'tool_fail' : 'tool_read', tool }
  }

  if (SHELL_TOOLS.has(lower)) {
    const command = String(safeArgs.CommandLine ?? safeArgs.command ?? safeArgs.cmd ?? '').trim()
    if (!command) return null
    if (typeof classifyCodexToolFn === 'function') {
      const response = error ? { isError: true, error } : ''
      const res = classifyCodexToolFn('run_command', { command }, response, cwd)
      if (error && res?.eventType === 'tool_fail' && res.tool?.errorText) {
        const lines = res.tool.errorText.split(/\r?\n/)
        let start = 0
        while (start < lines.length && (!lines[start].trim() || /^(?:exit\s+(?:status|code)(?::\s*|\s+)\d+|process exited with code \d+|\[exit code:\s*\d+\])(?=\s|$)/i.test(lines[start].trim()))) {
          start++
        }
        if (start > 0 && start < lines.length) {
          return { ...res, tool: { ...res.tool, errorText: clipError(lines.slice(start).join('\n')) } }
        }
      }
      return res
    }
    return {
      eventType: error ? 'tool_fail' : 'tool_write',
      tool: {
        name,
        command,
        ...(error ? { exitCode: 1, errorText: clipError(error) } : {}),
      },
    }
  }

  if (WRITE_TOOLS.has(lower)) {
    const paths = extractPaths(safeArgs)
    const tool = {
      name,
      ...(paths.length ? { paths } : {}),
      ...(error ? { exitCode: 1, errorText: clipError(error) } : {}),
    }
    return { eventType: error ? 'tool_fail' : 'tool_write', tool }
  }

  return null
}

export async function handleAntigravityPayload(payload, opts = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
    const event = String(payload.hookEventName ?? payload.hook_event_name ?? '')
    const sid = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : ''
    if (!sid) return {}
    if (event !== 'PreInvocation' && event !== 'PostToolUse' && event !== 'Stop') return {}

    const now = Number.isFinite(opts.now) ? opts.now : Date.now()
    const scratchDir = resolveScratchDir(payload)

    if (event === 'PreInvocation') {
      const invNum = Number(payload.invocationNum ?? 0)
      if (invNum > 0) {
        // Strict fast path: never import hook-core.mjs, node:sqlite, or codex.mjs.
        const pending = popPendingSlip(scratchDir, sid, { now })
        if (!pending) return {}
        // A mode change after PostToolUse must also silence an already queued slip.
        const mode = opts.config?.mode ?? (await import('../config.mjs')).loadConfig(opts).mode
        return mode === 'auto' ? toInjectSteps(pending.injectText) : {}
      }

      // New turn: discard any stale leftover slip from a previously interrupted turn.
      popPendingSlip(scratchDir, sid, { now })
      const text = extractUserRequest(payload.lastUserInput)
      if (!text) return {}
      const cwd = resolveCwd(payload)
      const stepNum = Number.isSafeInteger(payload.initialNumSteps) ? payload.initialNumSteps : 0
      if (/^\/compact$/i.test(text)) {
        const handleHookEvent = opts.handleHookEvent ?? (await import('../hook-core.mjs')).handleHookEvent
        await handleHookEvent({
          adapter: 'antigravity',
          eventType: 'compact',
          sid,
          turnId: `step:${stepNum}`,
          cwd,
          ts: now,
        }, opts)
        return {}
      }
      if (/^\/\S{0,39}$/.test(text)) return {}
      const handleHookEvent = opts.handleHookEvent ?? (await import('../hook-core.mjs')).handleHookEvent
      const res = await handleHookEvent({
        adapter: 'antigravity',
        eventType: 'prompt',
        sid,
        turnId: `step:${stepNum}`,
        cwd,
        ts: now,
        text,
      }, opts)
      return typeof res?.injectText === 'string' && res.injectText ? toInjectSteps(res.injectText) : {}
    }

    if (event === 'PostToolUse') {
      const call = payload.toolCall
      const toolName = typeof call?.name === 'string' ? call.name.trim() : ''
      if (!toolName) return {}
      const lower = toolName.toLowerCase()
      if (!READ_TOOLS.has(lower) && !SHELL_TOOLS.has(lower) && !WRITE_TOOLS.has(lower)) return {}

      const cwd = resolveCwd(payload)
      const errText = typeof payload.error === 'string' ? payload.error.trim() : ''
      const classifyCodexToolFn = SHELL_TOOLS.has(lower)
        ? (await import('./codex.mjs')).classifyCodexTool
        : null
      const classified = classifyAntigravityTool(toolName, call?.args, errText, cwd, classifyCodexToolFn)
      if (!classified) return {}

      const stepIdx = Number.isSafeInteger(payload.stepIdx) ? payload.stepIdx : 0
      void stepIdx
      const callId = typeof call?.id === 'string' && call.id.trim() ? call.id.trim() : undefined
      const handleHookEvent = opts.handleHookEvent ?? (await import('../hook-core.mjs')).handleHookEvent
      // Omit turnId so hook-core inherits the turn opened by PreInvocation(0),
      // keeping promptExclusions (blocked_json) active and enforcing maxSlipsPerTurn = 2.
      const res = await handleHookEvent({
        adapter: 'antigravity',
        eventType: classified.eventType,
        sid,
        cwd,
        ts: now,
        tool: {
          ...classified.tool,
          ...(callId ? { callId } : {}),
        },
      }, opts)

      if (typeof res?.injectText === 'string' && res.injectText) {
        const newCards = Array.isArray(res.matchedCards) ? res.matchedCards : []
        mergePendingSlip(scratchDir, sid, (existing) => {
          if (!existing?.injectText) {
            return { injectText: res.injectText, cards: newCards, ttlMs: 30000, ts: now }
          }
          const existingCards = Array.isArray(existing.cards) ? existing.cards : []
          const alreadyPresent = existing.injectText.includes(res.injectText) ||
            (newCards.length > 0 && newCards.every(id => existingCards.includes(id)))
          if (alreadyPresent) {
            return { ...existing, ts: now }
          }
          return {
            injectText: `${existing.injectText}\n\n${res.injectText}`,
            cards: [...new Set([...existingCards, ...newCards])],
            ttlMs: 30000,
            ts: now,
          }
        }, { now })
      }
      return {}
    }

    // Stop: bounded incremental sync, never emit decision: "continue".
    const cwd = resolveCwd(payload)
    const execNum = Number.isSafeInteger(payload.executionNum) ? payload.executionNum : 0
    const handleHookEvent = opts.handleHookEvent ?? (await import('../hook-core.mjs')).handleHookEvent
    await handleHookEvent({
      adapter: 'antigravity',
      eventType: 'stop',
      sid,
      turnId: `exec:${execNum}`,
      cwd,
      ts: now,
    }, opts)
    return {}
  } catch {
    return {}
  }
}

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
  let out = {}
  try {
    const { home, mode } = parseCliArgs(process.argv.slice(2))
    let rawText = ''
    try { rawText = fs.readFileSync(0, 'utf8') } catch { rawText = '' }
    const trimmed = rawText.trim()
    if (trimmed) {
      let payload = null
      try { payload = JSON.parse(trimmed) } catch { payload = null }
      if (payload && typeof payload === 'object') {
        const env = {
          ...process.env,
          ...(home ? { AGENT_MEMORY_HOME: path.resolve(home) } : {}),
          ...(mode ? { AGENT_MEMORY_INJECT_MODE: mode } : {}),
        }
        const opts = {
          ...(home ? { repoRoot: path.resolve(home) } : {}),
          env,
        }
        const res = await handleAntigravityPayload(payload, opts)
        if (res && typeof res === 'object' && !Array.isArray(res)) out = res
      }
    }
  } catch {
    out = {}
  }
  let line = '{}\n'
  try { line = JSON.stringify(out) + '\n' } catch { line = '{}\n' }
  writeAllStdout(line)
}

if (import.meta.main) {
  await runCli()
  process.exit(0)
}
