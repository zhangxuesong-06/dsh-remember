// Shared by live hooks and replay tests. All summaries point back to source rows.
import path from 'node:path'
import { streamRows } from './mem-stream.mjs'
import { sha256 } from './mem-journal-write.mjs'
import { artifactPaths, changedArtifacts, snapshot, snapshotVersions, putBlob } from './mem-artifacts.mjs'
import { excerpt } from './mem-context.mjs'

const keyOf = (...parts) => sha256(JSON.stringify(parts))
const fileOperation = (tool) => /(?:^|[._])(read|write|edit|patch|glob|grep|list|ls|rg|multiedit|multi_edit|apply_patch)$/.test(String(tool))

export function createCapture(core, ws, { caseTools, shellEvents = false } = {}) {
  const { append, appendReplay, appendTool, readSession, ROOT, journal } = core
  const known = new Map()
  const historyLoaded = new Set()
  const assistantSeen = new Map()
  const processedMessages = new Set()
  const lastUserBySid = new Map()
  const rememberAssistant = (sid, messageID, text, row) => {
    const slot = `${sid || ''}|${messageID || ''}`
    const key = String(text || '')
    let m = assistantSeen.get(slot)
    if (!m) { m = new Map(); assistantSeen.set(slot, m) }
    if (row) m.set(key, row)
    return m.get(key)
  }
  function loadHistory(sid) {
    if (historyLoaded.has(sid)) return
    for (const r of readSession(sid)) {
      if (r.eventKey) rememberKey(r)
      if (r.who === 'user') lastUserBySid.set(r.sid, r)
      if (r.kind === 'message' && r.who === 'assistant' && r.messageID) {
        rememberAssistant(r.sid, r.messageID, r.text, r)
      }
    }
    historyLoaded.add(sid)
  }
  // 工具事件很频繁；每次 before/after 都重读整个 tools.jsonl 会随库增长变慢。
  const toolByEvent = new Map()
  const toolByCall = new Map()
  const toolsLoaded = new Set()
  function loadToolHistory(sid) {
    if (toolsLoaded.has(sid)) return
    for (const r of readSession(sid, true)) {
      if (r.eventKey) toolByEvent.set(r.eventKey, r)
      if (r.phase === 'call' && r.callID) toolByCall.set(`${r.sid || ''}|${r.callID}`, r)
    }
    toolsLoaded.add(sid)
  }
  const shells = new Map(), shellDirs = new WeakMap()
  function shellEvent(type, data) {
    if (type === 'shell.created') {
      const info = data.info
      if (!info?.id || !caseTools?.tapPath('shell', info)) return
      shells.set(info.id, info)
      if (shells.size > 64) shells.delete(shells.keys().next().value)
    } else {
      const id = data.metadata?.shellID
      const shell = shells.get(id)
      const call = toolByCall.get(`${data.sessionID}|${data.id}`)
      if (shell?.metadata?.sessionID === data.sessionID && call?.testPath && call.messageID
        && call.messageID === data.assistantMessageID && call.testCommand === shell.command) {
        shells.delete(id)
        shellDirs.set(call, shellDirs.has(call) ? null : shell.cwd)
      }
    }
  }
  function rememberKey(row) {
    known.set(row.eventKey, row)
    if (known.size > 5000) known.delete(known.keys().next().value)
  }
  function rememberEvent(row) {
    // A fresh user message has a stable event key checked by the writer.
    // Only assistant text matching and turn recovery require historical rows.
    if (known.has(row.eventKey)) return known.get(row.eventKey)
    const saved = append(row)
    if (saved) rememberKey(saved)
    // An evicted duplicate can come back from the journal on session resume.
    if (saved?.who === 'user' && saved.seq > (lastUserBySid.get(saved.sid)?.seq ?? 0)) {
      lastUserBySid.set(saved.sid, saved)
    }
    return saved
  }
  function rememberTool(row) {
    const saved = appendTool(row)
    if (saved) {
      if (saved.eventKey) toolByEvent.set(saved.eventKey, saved)
      if (saved.phase === 'call' && saved.callID) toolByCall.set(`${saved.sid || ''}|${saved.callID}`, saved)
    }
    return saved
  }
  const latestTurn = (sid) => {
    loadHistory(sid)
    const row = lastUserBySid.get(sid)
    return row ? row.messageID || row.id || 'legacy:' + row.seq : ''
  }
  function user(sid, messageID, text, ts) {
    if (!messageID || !String(text).trim()) return null
    return rememberEvent({ who: 'user', kind: 'message', ws, sid, messageID, turnID: messageID, text, ts,
      source: { type: 'session.user', messageID }, eventKey: keyOf('user', sid, messageID) })
  }
  function assistant(sid, messageID, ordinal, text, ts, turnID = latestTurn(sid), completion = 'text-ended') {
    if (!messageID || !String(text).trim()) return null
    loadHistory(sid)
    // 每段只留首次可见和最终版本。同消息同文去重，ordinal 可能变化。
    const stage = completion === 'completed' || completion === 'text-ended' ? 'final' : 'observed'
    const seen = rememberAssistant(sid, messageID, text)
    if (seen) return seen
    const eventKey = keyOf('assistant', sid, messageID, ordinal, stage)
    const prior = known.get(eventKey)
    if (prior) return prior
    const saved = rememberEvent({ who: 'assistant', kind: 'message', ws, sid, messageID, ordinal, turnID, text, ts, completion,
      source: { type: 'session.text', messageID, ordinal }, eventKey })
    if (saved) rememberAssistant(sid, messageID, text, saved)
    return saved
  }
  function messages(sid, list) {
    let turnID = ''
    for (const m of list || []) {
      if (m.type === 'user') {
        turnID = m.id
        const key = m.id ? `u:${sid}|${m.id}` : null
        if (key && processedMessages.has(key)) continue
        if (user(sid, m.id, m.text, m.time?.created) && key) processedMessages.add(key)
      } else if (m.type === 'assistant') {
        const completed = !!m.time?.completed
        const key = m.id && completed ? `a:${sid}|${m.id}` : null
        if (key && processedMessages.has(key)) continue
        let captured = false
        for (const [ordinal, part] of (m.content || []).entries()) {
          if (part.type !== 'text') continue
          const row = assistant(sid, m.id, ordinal, part.text, m.time?.created, turnID || latestTurn(sid), completed ? 'completed' : 'observed')
          if (row) captured = true
        }
        if (key && captured) processedMessages.add(key)
      }
    }
  }
  function before(e) {
    const sid = e.sessionID, callID = e.id
    if (!sid || !callID) throw new Error('Tool event lacks session/call ID')
    loadToolHistory(sid)
    const eventKey = keyOf('call', sid, callID)
    const prior = toolByEvent.get(eventKey)
    if (prior) return prior
    const input = e.input ?? {}
    const files = artifactPaths(e.tool, input, ws).map((p) => snapshot(ROOT, p))
    const testPath = caseTools?.testLocation(e.tool, input, ws, input.workdir ?? (shellEvents ? ws : null))
    if (testPath) files.push(snapshot(ROOT, testPath, 256 * 1024))
    return rememberTool({ sid, ws, callID, messageID: e.messageID, turnID: latestTurn(sid),
      tool: e.tool, phase: 'call', eventKey, fileOp: !!files.length || fileOperation(e.tool),
      ...(testPath ? { testPath, testCommand: input.command } : {}),
      input: putBlob(ROOT, JSON.stringify(input)), files })
  }
  function* artifacts(row) {
    if (row.phase !== 'completed') return
    for (const artifact of changedArtifacts(row.files || [], row.tool)) {
      yield { who: 'system', kind: 'artifact', ws: row.ws, sid: row.sid, turnID: row.turnID, ts: row.ts,
        ...artifact, source: { type: 'tool.observation', toolEventID: row.id, callID: row.callID },
        eventKey: keyOf('artifact', row.id, artifact.path) }
    }
  }
  function project(row) {
    for (const artifact of artifacts(row)) append(artifact)
  }
  function after(e) {
    const sid = e.sessionID, callID = e.id
    if (!sid || !callID) throw new Error('Tool event lacks session/call ID')
    loadToolHistory(sid)
    const eventKey = keyOf('result', sid, callID)
    const prior = toolByEvent.get(eventKey)
    if (prior) { project(prior); return prior }
    const call = toolByCall.get(`${sid}|${callID}`) || null
    const cwd = shellEvents ? shellDirs.get(call) : e.input?.workdir
    shellDirs.delete(call)
    const testPath = caseTools && call?.testPath && call.tool === e.tool && call.testCommand === e.input?.command
      && caseTools.testLocation(e.tool, e.input, ws, cwd) === call.testPath && call.testPath
    const paths = call?.files?.map((f) => f.path) || artifactPaths(e.tool, e.input, ws)
    const files = snapshotVersions(ROOT, paths.filter(p => p !== call?.testPath || testPath), call?.files, { includePath: false })
    const testFile = testPath && files.find(file => file.path === testPath)
    const caseTest = testFile && e.status === 'completed'
      ? caseTools.testObservation(e.input, e.result, testFile.before?.sha256, testFile.after?.sha256) : null
    const error = e.error ? { name: e.error.name, message: e.error.message || String(e.error), ...e.error } : undefined
    const row = rememberTool({ sid, ws, callID, messageID: e.messageID, turnID: call?.turnID || latestTurn(sid),
      tool: e.tool, phase: e.status === 'completed' ? 'completed' : 'error', eventKey, fileOp: !!files.length || fileOperation(e.tool),
      callEventID: call?.id, paired: !!call, files, durationMs: call ? Math.max(0, Date.now() - call.ts) : null,
      error: error ? String(error.message || error).slice(0, 300) : undefined,
      ...(caseTest ? { caseTest } : {}),
      output: putBlob(ROOT, JSON.stringify(e.status === 'completed' ? e.result ?? null : error ?? null)) })
    project(row)
    return row
  }
  function replay() {
    const records = []
    for (const row of streamRows(path.join(ROOT, 'tools.jsonl'))) {
      for (const artifact of artifacts(row)) records.push(artifact)
    }
    const count = records.length
    for (const row of streamRows(path.join(ROOT, 'episodes.jsonl'))) records.push({ ...row, id: undefined, eventKey: 'episode:' + row.id })
    for (const row of streamRows(path.join(ROOT, 'marks.jsonl'))) records.push({ who: 'assistant', kind: 'note', text: row.text, ws: row.ws,
      source: { markID: row.id }, eventKey: 'mark:' + (row.id || keyOf(row)) })
    appendReplay(records, true)
    return count
  }
  function finish(sid, status = 'completed', turnID = latestTurn(sid)) {
    if (status === 'succeeded') status = 'completed'
    if (!turnID) return null
    const rows = readSession(sid)
    const docs = rows.filter((r) => r.turnID === turnID && r.kind !== 'episode')
    const calls = readSession(sid, true).filter((r) => r.turnID === turnID)
    const results = calls.filter((r) => r.phase === 'completed' || r.phase === 'error')
    const request = docs.find((r) => r.who === 'user') || rows.find((r) => r.who === 'user'
      && (r.messageID === turnID || r.id === turnID || 'legacy:' + r.seq === turnID))
    const answers = docs.filter((r) => r.who === 'assistant' && r.kind === 'message')
    const artifacts = docs.filter((r) => r.kind === 'artifact')
    if (!results.length && !answers.length) return null
    const sourceIDs = [...docs.map((r) => r.id), ...calls.map((r) => r.id), request?.id || (request ? 'stream:#' + request.seq : '')].filter(Boolean).sort()
    const text = [
      `任务摘录：${excerpt(request?.text || '（未捕获）', 240)}`,
      `执行状态：${status}；工具完成 ${results.filter((r) => r.phase === 'completed').length}，报错 ${results.filter((r) => r.phase === 'error').length}。工具完成只代表调用返回。`,
      ...artifacts.map((r) => `产物 #${r.seq}：${r.path}`),
      ...answers.map((r) => `助手摘录 #${r.seq}：${excerpt(r.text, 360)}`),
    ].join('\n')
    const row = journal.append('episodes.jsonl', { who: 'system', kind: 'episode', ws, sid, turnID, text,
      status, sourceIDs, requestID: request?.id, requestSeq: request?.seq, answerIDs: answers.map((r) => r.id),
      toolEventIDs: calls.map((r) => r.id), artifactIDs: artifacts.map((r) => r.id),
      source: { type: 'derived.observation', inferredReason: false } },
    { dedupeKey: keyOf('episode', sid, turnID, status, sourceIDs) })
    return append({ ...row, id: undefined, eventKey: 'episode:' + row.id })
  }
  return { user, assistant, messages, before, after, replay, finish, latestTurn, shellEvent }
}
