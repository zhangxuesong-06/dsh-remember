#!/usr/bin/env node
// Antigravity 生命周期钩子入口：轻量解析 + 延迟加载 zcode-memory 共享账本写入。
//
// 铁律：
//   1. 任何异常都吞掉，永远输出严格合法的 protojson `{}` 并 exit 0，绝不阻断代理循环。
//   2. PreInvocation 仅在 invocationNum === 0 时写入用户原话；后续续调不加载任何账本模块。
//   3. Stop 仅从 transcript.jsonl / transcript_full.jsonl 读取可见 assistant 正文，绝不保存 thinking。
import { existsSync, readFileSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
])

const HANDLED_EVENTS = new Set(['PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'])

function parseLedgerArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ledger' && argv[i + 1]) return argv[i + 1]
    if (argv[i].startsWith('--ledger=')) return argv[i].slice('--ledger='.length)
  }
  return process.env.ZCODE_MEM_HOME || path.join(os.homedir(), '.agent-memory', 'antigravity')
}

function readStdin() {
  try { return readFileSync(0, 'utf8') } catch { return '' }
}

function emitEmpty() {
  try { writeSync(1, '{}\n') } catch {}
}

function extractUserRequest(raw) {
  const text = String(raw || '')
  const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(text)
  return (match ? match[1] : text).trim()
}

function readJsonLines(file) {
  try {
    if (!file || !existsSync(file)) return []
    const raw = readFileSync(file, 'utf8')
    const out = []
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch {}
    }
    return out
  } catch {
    return []
  }
}

function readTurnFromTranscript(transcriptPath) {
  const rows = readJsonLines(transcriptPath)
  if (!rows.length) return { userText: '', replies: [] }
  let lastUserIdx = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.type === 'USER_INPUT') {
      lastUserIdx = i
      break
    }
  }
  const start = lastUserIdx >= 0 ? lastUserIdx : 0
  let fullByStep = null
  const resolveFullContent = (entry) => {
    const truncated = Array.isArray(entry?.truncated_fields) && entry.truncated_fields.includes('content')
    if (!truncated) return String(entry?.content ?? '')
    if (!fullByStep) {
      fullByStep = new Map()
      const sibling = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl')
      for (const row of readJsonLines(sibling)) {
        if (row && Number.isSafeInteger(row.step_index)) fullByStep.set(row.step_index, row)
      }
    }
    const full = fullByStep.get(entry.step_index)
    return typeof full?.content === 'string' ? full.content : String(entry?.content ?? '')
  }

  let userText = ''
  if (lastUserIdx >= 0) {
    userText = extractUserRequest(resolveFullContent(rows[lastUserIdx]))
  }
  const replies = []
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]
    if (row?.type !== 'PLANNER_RESPONSE') continue
    const content = resolveFullContent(row)
    if (!content.trim()) continue
    replies.push({
      stepIndex: Number.isSafeInteger(row.step_index) ? row.step_index : i,
      text: content,
      ts: row.created_at ? Date.parse(row.created_at) : NaN,
    })
  }
  return { userText, replies }
}

function extractWritePaths(toolName, args, cwd) {
  if (!WRITE_TOOLS.has(String(toolName || '').toLowerCase()) || !args || typeof args !== 'object') return []
  const candidates = [args.Path, args.TargetFile, args.path, args.file_path, args.filePath]
  const out = []
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) out.push(path.resolve(cwd, raw))
  }
  return [...new Set(out)]
}

function resolveCwd(payload) {
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) return payload.cwd
  if (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()) {
    return payload.workspacePaths[0]
  }
  return process.cwd()
}

export async function handlePayload(payload, { ledger = parseLedgerArg() } = {}) {
  if (!payload || typeof payload !== 'object') return {}
  const event = String(payload.hookEventName || payload.hook_event_name || '')
  if (!HANDLED_EVENTS.has(event)) return {}
  if (event === 'PreInvocation' && Number(payload.invocationNum ?? 0) !== 0) return {}

  // Set ZCODE_MEM_HOME before dynamically importing zcode-memory modules.
  process.env.ZCODE_MEM_HOME = path.resolve(ledger)

  const [config, journal, sessions, evidence, evidenceFiles, artifacts, pendingStore, events] = await Promise.all([
    import('../../zcode-memory/lib/config.mjs'),
    import('../../zcode-memory/lib/journal.mjs'),
    import('../../zcode-memory/lib/sessions.mjs'),
    import('../../zcode-memory/lib/evidence.mjs'),
    import('../../zcode-memory/lib/evidence-files.mjs'),
    import('../../zcode-memory/lib/artifact-files.mjs'),
    import('../../zcode-memory/lib/pending.mjs'),
    import('../../zcode-memory/lib/events.mjs'),
  ])

  const cfg = config.loadCfg()
  if (cfg.enabled === false) return {}
  const cwd = resolveCwd(payload)
  if (!config.inScope(cfg, cwd)) return {}

  const sid = typeof payload.conversationId === 'string' && payload.conversationId ? payload.conversationId : null
  const ws = config.wsOf(cwd)
  const wsName = config.wsNameOf(cwd)
  const now = Date.now()
  const baseFields = (who, type, turn, extra = {}) => ({
    who, type, ts: now, ws, wsName, sid, turn,
    ...(path.isAbsolute(cwd) ? { workspace: cwd } : {}),
    ...extra,
  })

  try {
    if (event === 'PreInvocation') {
      const text = String(payload.lastUserInput ?? '')
      const normalized = text.trim()
      if (!normalized || /^\/\S{0,39}$/.test(normalized)) return {}
      const turn = `step:${Number.isSafeInteger(payload.initialNumSteps) ? payload.initialNumSteps : 0}`
      const hash = evidence.sha256(normalized).slice(0, 12)
      const state = sessions.loadSession(sid)
      const records = [baseFields('he', 'user/message', turn, {
        text,
        eventKey: `user:${sid || ''}:${turn}:${hash.slice(0, 8)}`,
        source: { type: 'antigravity.pre_invocation' },
      })]
      if (!state.titleWritten) {
        records.push(baseFields('meta', 'session/title', turn, {
          text: `这个对话叫「${evidenceFiles.clipToolText(normalized, 30)}」`,
          eventKey: `title:${sid || ''}`,
          source: { type: 'antigravity.session_title' },
        }))
        state.titleWritten = true
      }
      state.lastTurn = turn
      state.lastUserHash = hash
      sessions.saveSession(sid, state)
      journal.appendBatch(records, cfg)
      return {}
    }

    if (event === 'PreToolUse') {
      if (cfg.capture === false) return {}
      const call = payload.toolCall
      const toolName = typeof call?.name === 'string' ? call.name : ''
      if (!toolName) return {}
      const args = call?.args ?? {}
      const callId = evidenceFiles.toolCallKey(toolName, args, call?.id || null)
      const turn = `step:${Number.isSafeInteger(payload.stepIdx) ? payload.stepIdx : 0}`
      const paths = extractWritePaths(toolName, args, cwd)
      const before = paths.map(file => {
        try { return evidence.snapshot(config.HOME, file, cfg.maxBlobBytes) }
        catch { return { path: file, state: 'unreadable' } }
      })
      if (paths.length) pendingStore.putPending(sid, callId, { paths, before, name: toolName })
      const body = evidenceFiles.stringifyToolPayload(args)
      const ev = body && evidenceFiles.tryPutEvidence(config.HOME, body)
      const rec = events.toolRecord(
        { ts: now, ws, wsName, sid, turn, cwd, tool: toolName },
        'tool/call',
        `我调了 ${toolName}：${evidenceFiles.clipToolText(body, 2000)}`,
        callId,
        `tool:${sid || ''}:${callId}:call`,
        { type: 'antigravity.pre_tool', callId },
        ev,
      )
      journal.appendBatch([rec], cfg)
      return {}
    }

    if (event === 'PostToolUse') {
      if (cfg.capture === false) return {}
      const call = payload.toolCall
      const toolName = typeof call?.name === 'string' ? call.name : ''
      if (!toolName) return {}
      const args = call?.args ?? {}
      const callId = evidenceFiles.toolCallKey(toolName, args, call?.id || null)
      const turn = `step:${Number.isSafeInteger(payload.stepIdx) ? payload.stepIdx : 0}`
      const pending = pendingStore.takePending(sid, callId)
      const errText = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : ''

      if (errText) {
        const ev = evidenceFiles.tryPutEvidence(config.HOME, errText)
        const rec = events.toolRecord(
          { ts: now, ws, wsName, sid, turn, cwd, tool: toolName },
          'tool/result',
          `Error: ${evidenceFiles.clipToolText(errText, 400)}`,
          callId,
          `tool:${sid || ''}:${callId}:result`,
          { type: 'antigravity.post_tool_error', callId },
          ev,
          { status: 'error' },
        )
        journal.appendBatch([rec], cfg)
        return {}
      }

      const paths = pending?.paths?.length ? pending.paths : extractWritePaths(toolName, args, cwd)
      const before = pending?.before?.length ? pending.before : null
      const files = artifacts.snapshotVersions(config.HOME, paths, before, { positional: true, maxBytes: cfg.maxBlobBytes })
      const summary = files.length
        ? `我处理了 ${toolName}：已校验 ${files.length} 个文件快照`
        : `我处理了 ${toolName}：已完成`
      const resultRec = events.toolRecord(
        { ts: now, ws, wsName, sid, turn, cwd, tool: toolName },
        'tool/result',
        summary,
        callId,
        `tool:${sid || ''}:${callId}:result`,
        { type: 'antigravity.post_tool', callId },
        null,
        { status: 'completed', ...(files.length ? { files } : {}) },
      )
      const out = [resultRec, ...artifacts.artifactRecords({ ...resultRec, files }, {
        fields: baseFields('act', 'artifact', turn, { callId }),
        source: { type: 'antigravity.tool_observation', callId },
      })]
      journal.appendBatch(out, cfg)
      return {}
    }

    if (event === 'Stop') {
      const state = sessions.loadSession(sid)
      const turn = state.lastTurn || `exec:${Number.isSafeInteger(payload.executionNum) ? payload.executionNum : 0}`
      const records = []
      const { userText, replies } = readTurnFromTranscript(payload.transcriptPath)
      const fallbackUser = userText || String(payload.lastUserInput || '').trim()
      if (fallbackUser && !/^\/\S{0,39}$/.test(fallbackUser)) {
        const hash = evidence.sha256(fallbackUser).slice(0, 12)
        if (state.lastUserHash !== hash) {
          records.push(baseFields('he', 'user/message', turn, {
            text: fallbackUser,
            eventKey: `user:${sid || ''}:${turn}:${hash.slice(0, 8)}`,
            source: { type: 'antigravity.stop_backfill' },
          }))
          if (!state.titleWritten) {
            records.push(baseFields('meta', 'session/title', turn, {
              text: `这个对话叫「${evidenceFiles.clipToolText(fallbackUser, 30)}」`,
              eventKey: `title:${sid || ''}`,
              source: { type: 'antigravity.session_title' },
            }))
            state.titleWritten = true
          }
          state.lastUserHash = hash
        }
      }
      for (const reply of replies) {
        const hash = evidence.sha256(reply.text.trim()).slice(0, 8)
        records.push({
          ...baseFields('me', 'assistant/message', turn, {
            text: reply.text,
            eventKey: `assistant:${sid || ''}:step:${reply.stepIndex}:${hash}`,
            source: { type: 'antigravity.stop', stepIndex: reply.stepIndex },
          }),
          ts: Number.isFinite(reply.ts) ? reply.ts : now,
        })
      }
      if (records.length) journal.appendBatch(records, cfg)
      sessions.saveSession(sid, state)

      if (process.env.MEMORY_DISABLE_MAINTENANCE !== '1') {
        try {
          const { nodeRuntime, runBackground } = await import('../../zcode-memory/lib/background.mjs')
          const maint = fileURLToPath(new URL('../../zcode-memory/tools/maintenance.mjs', import.meta.url))
          runBackground(nodeRuntime('ANTIGRAVITY_NODE'), [maint, '--due'], config.diag, '维护', {
            env: { ...process.env, ZCODE_MEM_HOME: config.HOME },
          })
        } catch (error) {
          config.diag('后台维护启动失败：' + error.message)
        }
      }
      return {}
    }
  } catch (error) {
    try { config.diag(`antigravity-hook(${event}) 出错：${error?.message || error}`) } catch {}
  }
  return {}
}

async function main() {
  try {
    const raw = readStdin()
    if (!raw.trim()) { emitEmpty(); return }
    let payload
    try { payload = JSON.parse(raw) } catch { emitEmpty(); return }
    await handlePayload(payload)
  } catch {}
  emitEmpty()
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().finally(() => process.exit(0))
}
