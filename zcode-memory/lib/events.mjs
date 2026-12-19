// ZCode 钩子载荷 → 共享库的记录。
//
// 载荷同时给驼峰和蛇形两套字段（ZCode 内部对象整体展开 + Claude 兼容别名），
// 这里统一按「蛇形优先、驼峰兜底」取，少一处兼容就少一处静默丢数据。
import { HOME, wsNameOf, wsOf } from './config.mjs'
import { artifactPaths, sha256, snapshot } from './evidence.mjs'
import { clipToolText as clip, stringifyToolPayload as stringify, toolCallKey, tryPutEvidence } from './evidence-files.mjs'
import { artifactRecords, snapshotVersions } from './artifact-files.mjs'
import { putPending, takePending } from './pending.mjs'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { beginTest, finishTest } from './memory-regression.mjs'

const pick = (p, ...names) => {
  for (const n of names) if (p[n] !== undefined && p[n] !== null && p[n] !== '') return p[n]
  return null
}

export function fields(payload, now = Date.now()) {
  const hookCwd = pick(payload, 'cwd', 'cwd_path')
  const cwd = hookCwd || process.cwd()
  const rawTs = Number(pick(payload, 'timestamp', 'ts'))
  return {
    event: pick(payload, 'hook_event_name', 'hookEventName') || '',
    sid: pick(payload, 'session_id', 'sessionId') || null,
    cwd,
    hookCwd,
    ws: wsOf(cwd),
    wsName: wsNameOf(cwd),
    ts: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : now,
    turn: pick(payload, 'turnId', 'turn_id', 'turnID'),
    source: pick(payload, 'source'),
    prompt: pick(payload, 'prompt'),
    last: pick(payload, 'last_assistant_message', 'lastAssistantMessage', 'responseText', 'responsePreview'),
    tool: pick(payload, 'tool_name', 'toolName'),
    input: pick(payload, 'tool_input', 'toolInput'),
    callId: pick(payload, 'tool_use_id', 'toolUseId', 'toolCallId', 'tool_call_id', 'call_id'),
    response: pick(payload, 'tool_response', 'toolResponse'),
    error: pick(payload, 'error'),
    errorDetails: pick(payload, 'error_details', 'errorDetails'),
    isInterrupt: Boolean(pick(payload, 'is_interrupt', 'isInterrupt')),
    model: pick(payload, 'model'),
  }
}

function base(f, who, type, extra = {}) {
  return { who, type, ts: f.ts, ws: f.ws, wsName: f.wsName, sid: f.sid, turn: f.turn,
    ...(typeof f.cwd === 'string' && isAbsolute(f.cwd) ? { workspace: f.cwd } : {}), ...extra }
}

export function toolRecord(f, type, text, callId, eventKey, source, evidence, details) {
  return base(f, 'act', type, {
    text, tool: f.tool, callId, ...details, eventKey,
    ...(evidence ? { evidence } : {}), source,
  })
}

// ——— 用户原话 ———
export function userRecords(f) {
  const text = String(f.prompt ?? '')
  const normalized = text.trim()
  if (!normalized) return []
  // 极短的斜杠命令不是话，是操作。
  if (/^\/\S{0,39}$/.test(normalized)) return []
  return [base(f, 'he', 'user/message', {
    text,
    eventKey: `user:${f.sid || ''}:${f.turn ?? ''}:${sha256(normalized).slice(0, 8)}`,
    source: { type: 'hook.user_prompt' },
  })]
}

// 会话标题：只在每场会话的第一句用户话时写一次（由 sessions 状态保证）。
export function titleRecord(f) {
  const text = String(f.prompt ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  return base(f, 'meta', 'session/title', {
    text: `这个对话叫「${clip(text, 30)}」`,
    eventKey: `title:${f.sid || ''}`,
    source: { type: 'hook.session_title' },
  })
}

// ——— 助手最后一段 ———
export function assistantRecords(f) {
  const text = String(f.last ?? '')
  const normalized = text.trim()
  if (!normalized) return []
  return [base(f, 'me', 'assistant/message', {
    text,
    eventKey: `assistant:${f.sid || ''}:${f.turn ?? ''}:${sha256(normalized).slice(0, 8)}`,
    source: { type: 'hook.stop' },
  })]
}

// ——— 工具调用 ———
export function preToolRecords(f, cfg) {
  if (!f.tool) return []
  const callId = toolCallKey(f.tool, f.input, f.callId)
  const paths = artifactPaths(f.tool, f.input, f.cwd)
  const before = []
  for (const p of paths) {
    try { before.push(snapshot(HOME, p, cfg.maxBlobBytes)) } catch { before.push({ path: p, state: 'unreadable' }) }
  }
  const test = beginTest({ ...f, cwd: f.hookCwd })
  if (paths.length || test) putPending(f.sid, callId, { paths, before, name: f.tool, test })

  const body = stringify(f.input ?? {})
  const evidence = body && tryPutEvidence(HOME, body)

  return [toolRecord(f, 'tool/call', `我调了 ${f.tool}：${clip(body, 2000)}`, callId,
    `tool:${f.sid || ''}:${callId}:call`, { type: 'hook.pre_tool', callId }, evidence)]
}

function bashResponse(f) {
  const r = f.response
  if (f.tool !== 'Bash' || !r || (r.stdoutTruncated === undefined && r.stderrTruncated === undefined)) return r
  if (r.status !== 'completed' || r.exitCode !== 0 || r.interrupted !== false || r.timedOut !== false
    || r.cancelled !== false || r.stdoutTruncated !== false || r.stderrTruncated !== false || r.truncated
    || r.stderr !== '' || r.stderrBytes !== 0 || typeof r.stdout !== 'string' || Buffer.byteLength(r.stdout) !== r.stdoutBytes) return
  return { ...r, truncated: false }
}

export function postToolRecords(f, cfg) {
  if (!f.tool) return []
  const callId = toolCallKey(f.tool, f.input, f.callId)
  const pending = takePending(f.sid, callId)
  const paths = pending && Array.isArray(pending.paths) && pending.paths.length
    ? pending.paths
    : artifactPaths(f.tool, f.input, f.cwd)
  const before = pending && Array.isArray(pending.before) && pending.before.length
    ? pending.before
    : null

  const body = stringify(f.response ?? '')
  const evidence = body && tryPutEvidence(HOME, body)

  const files = snapshotVersions(HOME, paths, before, { positional: true, maxBytes: cfg.maxBlobBytes })
  const test = pending?.test && evidence && !f.isInterrupt && !f.error &&
    finishTest(pending.test, { ...f, cwd: f.hookCwd, response: bashResponse(f) })

  const text = body.length > 400 ? `我处理了 ${f.tool}：结果已存为证据` : `我处理了 ${f.tool}：${clip(body, 400)}`
  const records = [toolRecord(f, 'tool/result', text, callId, `tool:${f.sid || ''}:${callId}:result`,
    { type: 'hook.post_tool', callId }, evidence, { status: 'completed', ...(files.length ? { files } : {}), ...(test && { caseTest: test }) })]

  records.push(...artifactRecords({ ...records[0], files }, {
    fields: base(f, 'act', 'artifact', { callId }), source: { type: 'tool.observation', callId },
  }))
  return records
}

export const testKey = (f, callId) => 'test:' + sha256(JSON.stringify([f.sid, f.turn, callId]))

export function failToolRecords(f) {
  if (!f.tool) return []
  const callId = toolCallKey(f.tool, f.input, f.callId)
  // 把 pending 收掉：失败不会产生产物，但文件可能已经被半写。
  const pending = takePending(f.sid, callId)
  const detail = [f.error, f.errorDetails ? stringify(f.errorDetails) : ''].filter(Boolean).join('\n')
  const text = `Error: ${clip(detail || '工具调用失败', 400)}${f.isInterrupt ? '（被中断）' : ''}`
  const evidence = detail && tryPutEvidence(HOME, detail)
  // The host commits its structured exit and truncation fields after this hook.
  // Bind the failure receipt to the test version at both ends of the command.
  if (pending?.test && evidence && f.tool === 'Bash' && !f.isInterrupt && f.errorDetails?.type === 'tool_execution_failed'
    && f.errorDetails.message === f.error && /^Exit code 1\nTAP version 13\n/.test(f.error)
    && isDeepStrictEqual(pending.test, beginTest({ ...f, cwd: f.hookCwd }))) {
    const key = testKey(f, callId)
    putPending(f.sid, key, { key, sid: f.sid, callId, test: pending.test, evidence, observedAt: f.ts })
  }
  return [toolRecord(f, 'tool/result', text, callId, `tool:${f.sid || ''}:${callId}:result`,
    { type: 'hook.post_tool_failure', callId }, evidence, { status: 'error' })]
}
