// 读取层高密度记忆聚合（方案 B）：只读五端 + 可选 Antigravity 原始账本，
// 将同轮问答与显式高密度记录聚合成记忆单元，同时保留全部底层物理引用以供逐字回读。
import fs from 'node:fs'
import path from 'node:path'
import { refOf } from '../recall.mjs'
import { readStream, repoRoot, streams } from '../repo.mjs'
import { speakerOf, turnKey } from '../../tools/mem-recall.mjs'

const KIND = {
  'user/message': 'message',
  'assistant/message': 'message',
  'tool/call': 'tool',
  'tool/result': 'tool',
  'session/title': 'note',
  artifact: 'artifact',
}

const EXPLICIT_HIGH_KINDS = new Set(['decision', 'finding', 'todo', 'note', 'data', 'artifact'])
const FILLER_RE = /^(?:好|好的|继续|嗯|行|ok|okay|yes|no|是|否|可以|开始|明白|了解|收到|对|不对|谢谢|thx|thanks|go|run|done|continue|next)[。！!?.？~～\s]*$/iu
const COMPACTION_RE = /^发起上下文压缩请求/
const ADJACENT_PAIR_WINDOW_MS = 180_000

function normalizeRow(entry, line, raw) {
  const type = String(raw.type || '')
  const who = speakerOf(raw.who)
  const kind = entry.source === 'opencode' ? String(raw.kind || 'message') : (KIND[type] || type || 'message')
  const rec = {
    source: entry.source,
    store: entry.path,
    workspace: entry.workspace || raw.ws || '',
    line,
    id: raw.id || null,
    ts: Number(raw.ts || 0),
    who,
    kind,
    text: String(raw.text ?? ''),
    sid: raw.sid || null,
    messageID: raw.messageID || null,
    ordinal: Number.isSafeInteger(raw.ordinal) ? raw.ordinal : null,
    completion: typeof raw.completion === 'string' ? raw.completion : null,
    turnID: raw.turnID ?? null,
    turn: raw.turn ?? null,
    tool: raw.tool || null,
    rawType: type || String(raw.kind || ''),
    references: [],
  }
  if (entry.source === 'opencode') {
    rec.seq = Number.isSafeInteger(raw.seq) ? raw.seq : null
    if (rec.kind === 'episode' && raw.source?.type === 'derived.observation') {
      rec.evidenceIds = Array.isArray(raw.sourceIDs) ? raw.sourceIDs.filter(id => typeof id === 'string') : []
      rec.requestSeq = Number.isSafeInteger(raw.requestSeq) ? raw.requestSeq : null
    }
  }
  rec.ref = refOf(rec)
  return rec
}

export function dashboardStreams() {
  const base = streams().list.slice()
  const agFile = path.join(repoRoot(), 'antigravity', 'stream.jsonl')
  if (fs.existsSync(agFile)) {
    base.push({ source: 'antigravity', path: agFile, workspace: null })
  }
  return base
}

export function dashboardStamp(list = dashboardStreams()) {
  return JSON.stringify(list.map(entry => {
    const stat = fs.statSync(entry.path, { throwIfNoEntry: false })
    return [entry.source, entry.path, stat?.size, stat?.mtimeMs, stat?.ctimeMs]
  }))
}

export function loadDashboardRecords() {
  const list = dashboardStreams()
  const stamp = dashboardStamp(list)
  const records = []
  const byRef = new Map()
  const byId = new Map()
  const bySeq = new Map()
  const identity = (record, id) => JSON.stringify([record.store, record.sid, id])

  for (const entry of list) {
    const { entries, missing } = readStream(entry.path)
    if (missing) continue
    for (const { row, line } of entries) {
      const rec = normalizeRow(entry, line, row)
      if (!rec.text.trim()) continue
      records.push(rec)
      byRef.set(rec.ref, rec)
      if (rec.source === 'opencode' && rec.sid) {
        if (rec.id) byId.set(identity(rec, rec.id), rec.ref)
        if (rec.seq != null) bySeq.set(identity(rec, rec.seq), rec.ref)
      }
    }
  }

  for (const rec of records) {
    if (!rec.evidenceIds) continue
    const refs = rec.evidenceIds.map(id => byId.get(identity(rec, id)))
    if (rec.requestSeq != null) refs.push(bySeq.get(identity(rec, rec.requestSeq)))
    rec.references = [...new Set(refs.filter(Boolean))]
  }

  return { records, byRef, stamp }
}

export function cleanTitle(text, maxChars = 38) {
  const lines = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map(line => line
      .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)+/, '')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean)
  const picked = lines.find(line => line.length >= 4) || lines[0] || ''
  if (!picked) return '未命名记忆'
  const firstSentence = picked.split(/(?<=[。！？!?])\s+/)[0] || picked
  const base = firstSentence.length >= 8 ? firstSentence : picked
  return base.length <= maxChars ? base : base.slice(0, maxChars - 1) + '…'
}

function clipPreview(text, maxChars = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean.length <= maxChars ? clean : clean.slice(0, maxChars - 1) + '…'
}

function isStandaloneFiller(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return true
  if (trimmed.length <= 2) return true
  return trimmed.length <= 6 && FILLER_RE.test(trimmed)
}

function isCompactionNoise(rec) {
  return rec.kind === 'compaction' || rec.rawType === 'compaction' || COMPACTION_RE.test(rec.text.trim())
}

function isSessionTitleMeta(rec) {
  return rec.rawType === 'session/title' && rec.who === 'meta'
}

function isExplicitHighDensity(rec) {
  if (isSessionTitleMeta(rec)) return false
  if (EXPLICIT_HIGH_KINDS.has(rec.kind)) return true
  if (rec.kind === 'episode' && Array.isArray(rec.references) && rec.references.length > 0) return true
  return false
}

export function buildMemoryUnits(records, { favoriteRefs = new Set() } = {}) {
  const rawTotal = records.length
  let toolCount = 0
  let foldedNoise = 0
  let foldedDrafts = 0
  let foldedDuplicates = 0

  // 1. Separate non-browsable tools, compaction noise, session-title meta, and streaming drafts
  const draftGroups = new Map()
  const keptPhase1 = []

  for (const rec of records) {
    if (rec.kind === 'tool') { toolCount += 1; continue }
    if (isCompactionNoise(rec) || isSessionTitleMeta(rec)) { foldedNoise += 1; continue }
    if (rec.who === 'assistant' && rec.messageID && rec.completion) {
      const key = JSON.stringify([rec.store, rec.sid || '', rec.messageID, rec.ordinal ?? 0])
      if (!draftGroups.has(key)) draftGroups.set(key, [])
      draftGroups.get(key).push(rec)
    }
    keptPhase1.push(rec)
  }

  // Fold streaming 'observed' drafts whenever a completed/text-ended version exists
  const foldedDraftMap = new Map() // keeperRef -> string[]
  const droppedDraftRefs = new Set()
  for (const group of draftGroups.values()) {
    if (group.length < 2) continue
    const finals = group.filter(r => r.completion === 'completed' || r.completion === 'text-ended')
    if (!finals.length) continue
    const keeper = finals.at(-1)
    const folded = []
    for (const candidate of group) {
      if (candidate.ref === keeper.ref) continue
      if (candidate.completion === 'observed') {
        droppedDraftRefs.add(candidate.ref)
        folded.push(candidate.ref)
        foldedDrafts += 1
      }
    }
    if (folded.length) foldedDraftMap.set(keeper.ref, folded)
  }

  const activeRecords = keptPhase1.filter(rec => !droppedDraftRefs.has(rec.ref))

  // 2. Split explicit high-density records vs conversational records
  const rawUnits = []
  const conversational = []

  for (const rec of activeRecords) {
    if (isExplicitHighDensity(rec)) {
      const foldedRefs = foldedDraftMap.get(rec.ref) ?? []
      rawUnits.push({
        primaryRef: rec.ref,
        source: rec.source,
        workspace: rec.workspace || '',
        sid: rec.sid || null,
        kind: rec.kind,
        highDensity: true,
        favorited: favoriteRefs.has(rec.ref),
        ts: rec.ts || 0,
        title: cleanTitle(rec.text),
        preview: clipPreview(rec.text),
        promptText: rec.who === 'user' ? rec.text : '',
        answerText: rec.who === 'user' ? '' : rec.text,
        memberRefs: [rec.ref],
        foldedRefs: [...foldedRefs],
        references: [...new Set(rec.references || [])],
        duplicateCount: 1,
        searchText: rec.text,
      })
    } else {
      conversational.push(rec)
    }
  }

  // 3. Group conversational records by turnKey, falling back to adjacent user->assistant pairing within same session
  const keyedTurns = new Map()
  const unturned = []
  for (const rec of conversational) {
    const tk = turnKey(rec)
    if (tk) {
      if (!keyedTurns.has(tk)) keyedTurns.set(tk, [])
      keyedTurns.get(tk).push(rec)
    } else {
      unturned.push(rec)
    }
  }

  const turnGroups = [...keyedTurns.values()]

  // Pair unturned records chronologically within each (store, sid)
  const bySession = new Map()
  for (const rec of unturned) {
    const sk = rec.sid ? JSON.stringify([rec.store, rec.sid]) : `solo:${rec.ref}`
    if (!bySession.has(sk)) bySession.set(sk, [])
    bySession.get(sk).push(rec)
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => (a.ts || 0) - (b.ts || 0) || a.line - b.line)
    for (let i = 0; i < list.length; i++) {
      const cur = list[i]
      const next = list[i + 1]
      if (cur.who === 'user' && next && next.who === 'assistant'
        && (!cur.ts || !next.ts || Math.abs(next.ts - cur.ts) <= ADJACENT_PAIR_WINDOW_MS)) {
        turnGroups.push([cur, next])
        i += 1
      } else {
        turnGroups.push([cur])
      }
    }
  }

  // Convert each turn group into a MemoryUnit (folding standalone short filler)
  for (const group of turnGroups) {
    group.sort((a, b) => (a.ts || 0) - (b.ts || 0) || a.line - b.line)
    const users = group.filter(r => r.who === 'user')
    const assistants = group.filter(r => r.who !== 'user')
    const promptText = users.map(r => r.text).join('\n\n')
    const answerText = assistants.map(r => r.text).join('\n\n')

    if (!assistants.length && isStandaloneFiller(promptText) && !group.some(r => favoriteRefs.has(r.ref))) {
      foldedNoise += group.length
      continue
    }

    const primary = assistants.at(-1) || group.at(-1)
    const memberRefs = group.map(r => r.ref)
    const foldedRefs = group.flatMap(r => foldedDraftMap.get(r.ref) ?? [])
    const references = [...new Set(group.flatMap(r => r.references || []))]
    const favorited = memberRefs.some(ref => favoriteRefs.has(ref))
    const ts = Math.max(...group.map(r => r.ts || 0))
    const combinedText = [promptText, answerText].filter(Boolean).join('\n')

    rawUnits.push({
      primaryRef: primary.ref,
      source: primary.source,
      workspace: primary.workspace || users[0]?.workspace || '',
      sid: primary.sid || users[0]?.sid || null,
      kind: users.length && assistants.length ? 'qa' : primary.kind,
      highDensity: favorited,
      favorited,
      ts,
      title: cleanTitle(promptText || answerText),
      preview: clipPreview(answerText || promptText),
      promptText,
      answerText,
      memberRefs,
      foldedRefs,
      references,
      duplicateCount: 1,
      searchText: combinedText,
    })
  }

  // 4. Cross-source long-template deduplication (source-agnostic per user decision!)
  rawUnits.sort((a, b) => (a.ts || 0) - (b.ts || 0) || (a.primaryRef < b.primaryRef ? -1 : 1))
  const templateIndex = new Map()
  const units = []

  for (const unit of rawUnits) {
    const normBody = (unit.answerText || unit.promptText || '').replace(/\s+/g, ' ').trim()
    const tplKey = normBody.length >= 80 ? normBody.slice(0, 120) : null
    if (tplKey && templateIndex.has(tplKey)) {
      const keeper = templateIndex.get(tplKey)
      keeper.duplicateCount += 1
      keeper.foldedRefs.push(...unit.memberRefs, ...unit.foldedRefs)
      if (unit.favorited) {
        keeper.favorited = true
        keeper.highDensity = true
      }
      if (unit.highDensity) keeper.highDensity = true
      if (unit.ts > keeper.ts) keeper.ts = unit.ts
      for (const ref of unit.references) {
        if (!keeper.references.includes(ref)) keeper.references.push(ref)
      }
      foldedDuplicates += 1
      continue
    }
    if (tplKey) templateIndex.set(tplKey, unit)
    units.push(unit)
  }

  // 5. Build lookup maps & summary statistics
  const unitByPrimaryRef = new Map()
  const rawRefToUnit = new Map()
  const sourcesCount = {}
  let highDensityCount = 0

  for (const unit of units) {
    unitByPrimaryRef.set(unit.primaryRef, unit)
    if (unit.highDensity) highDensityCount += 1
    sourcesCount[unit.source] = (sourcesCount[unit.source] || 0) + 1
    rawRefToUnit.set(unit.primaryRef, unit.primaryRef)
    for (const ref of unit.memberRefs) rawRefToUnit.set(ref, unit.primaryRef)
    for (const ref of unit.foldedRefs) rawRefToUnit.set(ref, unit.primaryRef)
  }

  return {
    units,
    unitByPrimaryRef,
    rawRefToUnit,
    stats: {
      rawTotal,
      toolCount,
      foldedNoise,
      foldedDrafts,
      foldedDuplicates,
      aggregatedTotal: units.length,
      highDensityCount,
      sources: sourcesCount,
    },
  }
}
