import { expandCardAnchors, extractAnchorsFromText, extractAnchorsFromTool } from '../catalog/anchors.mjs'
import { getCard, stableCardId, upsertDerivedCard } from '../catalog/cards.mjs'
import { withTransaction } from '../catalog/db.mjs'

function anchorsOf(row) {
  const opts = { cwd: row.workspace }
  return expandCardAnchors([
    ...extractAnchorsFromTool(row.meta, opts),
    ...extractAnchorsFromText(row.text, opts),
  ], opts)
}

function explicit(row) {
  return ['decision', 'finding', 'todo', 'pin'].includes(row.kind) || row.meta.pinned || row.meta.starred
}

function isCorrection(row) {
  const text = row.text.trim()
  return (row.who === 'user' || row.meta.rawType === 'user/message') &&
    text.length >= 12 && text.length <= 400 && !/[?？]|[吗么呢]\s*[。！!]*$|能否|是否/.test(text) &&
    /不要再|别用|不对[，,\s]*应该|改成|禁止|取消/.test(text)
}

function correctionAnchors(rows, at) {
  const user = rows[at]
  const turns = new Set([user.turnKey])
  const own = anchorsOf(user)
  if (own.some(a => a.type === 'file' || a.type === 'cmd')) return own
  for (let i = at - 1; i >= 0; i--) {
    const row = rows[i]
    turns.add(row.turnKey)
    if (turns.size > 2) break
    if (row.who === 'tool') {
      const anchors = anchorsOf(row)
      if (anchors.length) return anchors
    }
    if (!user.turnKey && row.who === 'user') break
  }
  if (user.turnKey) {
    for (const row of rows.slice(at + 1)) {
      if (row.turnKey !== user.turnKey) break
      if (row.who === 'tool') return anchorsOf(row)
    }
  }
  return []
}

function correction(db, rows, at, cold) {
  const row = rows[at]
  const anchors = correctionAnchors(rows, at)
  if (!anchors.length) return null
  const kind = /不要再|别用|禁止|取消/.test(row.text) ? 'dead_end' : 'decision'
  const signature = row.text.toLowerCase().replace(/[\s，。！,.!]/g, '')
  const id = stableCardId(JSON.stringify([kind, row.wsHash || row.wsName, anchors[0].key, signature]))
  const existing = getCard(db, id)
  if (existing?.evidence_refs.includes(row.ref)) return null
  // In cold start, a single observation is only a candidate. Store its ref
  // across batch boundaries, never project it into the searchable card pool.
  const key = 'correction:' + id
  const first = db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value
  if (cold && !existing && !first) {
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key, row.ref)
    return null
  }
  if (first === row.ref) return null
  const refs = [row.ref]
  if (first) {
    if (db.prepare('SELECT 1 FROM current_chunks WHERE ref=?').get(first)) refs.unshift(first)
    db.prepare('DELETE FROM meta WHERE key=?').run(key)
  }
  return { id, kind, anchors, evidence_refs: refs, confidence: 0.6, status: existing || refs.length > 1 ? 'active' : 'draft' }
}

function interrupted(meta) {
  return meta.incomplete || meta.paired === false || meta.output?.truncated ||
    /cancel|truncat|interrupt|abort|timeout|incomplete/i.test([meta.status, meta.phase, meta.completion].join(' '))
}

function validation(meta) {
  const test = meta.caseTest
  const testPath = [test?.path, meta.testPath].find(value => typeof value === 'string' && value.trim())
  const command = [meta.command, meta.testCommand].find(value => typeof value === 'string' && value.trim())
  // An exit code verifies the full command, never just a shared suite path.
  // A structured test result, in contrast, identifies its own case.
  const byCase = typeof test?.passed === 'boolean' && testPath
  if ((!byCase && !command) || interrupted(meta)) return null
  const key = byCase ? JSON.stringify(['case', testPath.replaceAll('\\', '/'), test.name ?? ''])
    : JSON.stringify(['command', command.trim()])
  const failed = test?.passed === false || meta.status === 'error' ||
    (Number.isInteger(meta.exitCode) && meta.exitCode !== 0)
  const passed = test?.passed === true || meta.exitCode === 0
  if (!failed && (!passed || meta.status === 'failed' || meta.error)) return null
  return { key, failed, testPath }
}

function isWrite(meta) {
  if (interrupted(meta) || /error|failed/.test(meta.status) || meta.error || meta.exitCode) return false
  const name = meta.fileOp || meta.tool || meta.rawType
  return meta.paths?.length && /^(?:write|edit|multiedit|apply_patch|applypatch|tool_write|write_file|edit_file|replace_file_content|update|create|modify|patch)$/i.test(name)
}

function playbooks(rows, fresh, emit) {
  const calls = new Map()
  const failures = new Map()
  const verified = new Map()
  for (const row of rows) {
    if (row.who === 'assistant' || row.meta.rawType === 'assistant/message') {
      if (row.text.trim().length < 8 || /^(?:\[?compacted|conversation summary|上下文已压缩)/i.test(row.text)) continue
      for (const { failure, edits, pass, testPath } of verified.values()) {
        const refs = [failure.ref, ...edits.map(edit => edit.ref), pass.ref, row.ref]
        if (!refs.some(ref => fresh.has(ref))) continue
        const files = edits.flatMap(edit => edit.meta.paths)
        const anchors = extractAnchorsFromTool({ ...failure.meta, paths: files, testPath,
          errorText: failure.meta.error || failure.meta.stderr || failure.meta.output }, { cwd: row.workspace })
        if (!anchors.some(a => a.type === 'file' && !testPath?.endsWith(a.key))) continue
        emit(row, { kind: 'playbook', anchors, evidence_refs: refs, confidence: 0.72 })
      }
      verified.clear()
      continue
    }
    if (row.who !== 'tool') continue
    let meta = row.meta
    if (meta.rawType === 'tool/call' || meta.phase === 'call') {
      if (meta.callId || meta.id) calls.set(meta.callId || meta.id, meta)
      continue
    }
    const call = calls.get(meta.callId || meta.callEventID)
    if (call) meta = { ...call, ...meta }
    if (isWrite(meta)) {
      for (const state of failures.values()) state.edits.push({ ...row, meta })
      continue
    }
    const check = validation(meta)
    if (!check) continue
    if (check.failed) {
      verified.delete(check.key)
      failures.set(check.key, { failure: { ...row, meta }, edits: [], testPath: check.testPath })
    } else {
      const state = failures.get(check.key)
      if (state?.edits.length) verified.set(check.key, { ...state, pass: row })
      failures.delete(check.key)
    }
  }
}

// Look on both sides: a stream summary can be indexed before the tools file
// that proves it. Keep the context bounded on long-lived sessions.
function context(db, batch) {
  const first = batch[0]
  const query = `SELECT rowid AS chunkId, ref, source, workspace, ws_hash AS wsHash, ws_name AS wsName,
    sid, turn_key AS turnKey, who, kind, ts, text, meta_json FROM current_chunks
    WHERE source=? AND sid=? AND ws_name=? AND ws_hash=?`
  const args = [first.source, first.sid, first.wsName, first.wsHash]
  const newest = Math.max(...batch.map(row => row.ts))
  const oldest = Math.min(...batch.map(row => row.ts))
  const before = db.prepare(query + ' AND ts<=? ORDER BY ts DESC, rowid DESC LIMIT 96').all(...args, oldest)
  const after = db.prepare(query + ' AND ts>=? ORDER BY ts,rowid LIMIT 96').all(...args, newest)
  // One store's verification batch can straddle a summary from another store.
  const middle = db.prepare(query + ' AND ts>? AND ts<? ORDER BY ts,rowid LIMIT ?')
    .all(...args, oldest, newest, batch.length + 96)
  const all = new Map(batch.map(row => [row.ref, row]))
  for (const record of [...before, ...middle, ...after]) {
    if (!all.has(record.ref)) all.set(record.ref, { ...record, meta: JSON.parse(record.meta_json) })
  }
  return [...all.values()].sort((a, b) => a.ts - b.ts || a.chunkId - b.chunkId)
}

export function runIngestTree(db, rows, { mode = 'incremental' } = {}) {
  const cold = mode === 'cold_start'
  const sessions = new Map()
  const ids = new Set()
  const fresh = new Set(rows.map(r => r.ref))
  function emit(row, fields) {
    if (!fields) return
    const card = upsertDerivedCard(db, {
      origin: cold ? 'cold_start' : 'rule_extracted', scope: row.wsHash || row.wsName ? 'workspace' : 'global',
      cwd: row.workspace, source: row.source, title: row.text, summary: row.text, ts: row.ts,
      // A tool dump can contain thousands of symbols. Keep a card's posting
      // list bounded like the query side while L1 retains the full text.
      ...fields, anchors: fields.anchors.slice(0, 48),
    })
    ids.add(card.id)
  }
  return withTransaction(db, () => {
    for (const row of rows) {
      if (row.kind === 'card_log') continue
      if (explicit(row) && row.text.trim()) {
        emit(row, { kind: row.kind === 'todo' ? 'open_thread' : 'decision', confidence: 0.88,
          anchors: anchorsOf(row), evidence_refs: [row.ref],
          pinned: row.kind === 'pin' || row.meta.pinned || row.meta.starred })
      }
      if (!row.sid) continue
      const key = JSON.stringify([row.source, row.sid, row.wsHash, row.wsName])
      if (!sessions.has(key)) sessions.set(key, [])
      sessions.get(key).push(row)
    }
    for (const batch of sessions.values()) {
      if (!batch.some(r => r.who === 'tool' || r.who === 'assistant' || isCorrection(r))) continue
      const sequence = context(db, batch)
      playbooks(sequence, fresh, emit)
      for (let i = 0; i < sequence.length; i++) {
        const row = sequence[i]
        if (!explicit(row) && isCorrection(row)) emit(row, correction(db, sequence, i, cold))
      }
    }
    return { cardIds: [...ids] }
  })
}
