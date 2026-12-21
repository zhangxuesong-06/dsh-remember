// 只增不改的流。钩子进程走的「瘦写入」路径：
// 一次钩子的记录共用尾部去重、追加、fsync 和校验点。
import { statSync } from 'node:fs'
import { HOME, MARKS, STREAM, loadCfg, diag, redact } from './config.mjs'
import { createIntegrity } from './evidence.mjs'
import { appendLedgerLine, encodeMark, encodeRecord, isSpeech, readMarks as readLedgerMarks, speechFingerprint, speechWindow, tailEventKeys, tailLines } from './ledger-records.mjs'

const TAIL_BYTES = 8 * 1024 * 1024
const integrity = createIntegrity(HOME, ['stream.jsonl', 'marks.jsonl'])

function writeRows(rows) {
  const lines = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  appendLedgerLine(STREAM, lines)
  return lines
}

export const writeLine = rec => integrity.locked(() => Buffer.byteLength(writeRows([rec])))

function repeatedSpeech(d) {
  const fingerprint = speechFingerprint(d.who, d.sid, d.text)
  for (const line of tailLines(STREAM, 40, TAIL_BYTES).reverse()) {
    let prior
    try { prior = JSON.parse(line) } catch { continue }
    if (!prior?.text || speechFingerprint(prior.who, prior.sid, String(prior.text)) !== fingerprint) continue
    return prior.ts && Math.abs(d.ts - prior.ts) < speechWindow(d.text)
  }
}

export function append(rec, opts = {}) {
  return appendBatch([rec], opts.cfg || loadCfg(), opts.dedupe !== false)
}

export function appendBatch(records, cfg, dedupe = true) {
  if (cfg.enabled === false || !records.length) return null
  return integrity.locked(() => appendOnce(records, cfg, dedupe))
}

function appendOnce(records, cfg, dedupe) {
  const size = statSync(STREAM, { throwIfNoEntry: false })?.size || 0
  const keys = records.map(r => r.eventKey).filter(Boolean)
  const seen = size && keys.length ? tailEventKeys(STREAM, keys, TAIL_BYTES) : new Set()
  const rows = []
  for (const rec of records) {
    const text = String(rec.text || '')
    if (!text || seen.has(rec.eventKey)) continue
    const d = encodeRecord(rec, cfg.redact ? redact(text) : text, { hook: true })
    if (d.eventKey) seen.add(d.eventKey)
    else if (size && dedupe && isSpeech(d.who) && repeatedSpeech(d)) continue
    rows.push(d)
  }
  if (!rows.length) return null
  const line = writeRows(rows)
  // 已有检查点要在释放写锁前推进，避免后续严格写入器遇到未确认尾部。
  // 大库首次建基线仍留给维护，正常追加只分块校验旧字节。
  try {
    integrity.record('stream.jsonl', line, size >= 2 * 1024 * 1024 ? { extendFrom: size } : undefined)
  } catch (e) {
    diag('integrity 记录失败：' + (e && e.message))
  }
  return rows[0]
}

// 显式记下的一条笔记：marks.jsonl 是事实，stream 里镜像一条，跨库 recall 才看得见。
export function mark({ key, text, weight = 1, ws = null, wsName = null, sid = null }) {
  const body = String(text || '')
  if (!body) return null
  const rec = encodeMark(key, body, weight)
  const line = JSON.stringify(rec) + '\n'
  integrity.locked(() => {
    appendLedgerLine(MARKS, line)
    try { integrity.record('marks.jsonl', line) } catch (error) {
      diag('integrity 记录失败：' + error.message)
    }
    append({
      who: 'assistant', ts: rec.ts, ws, wsName, sid, text: body, type: 'note',
      eventKey: 'mark:' + rec.id, source: { type: 'mark', markID: rec.id },
    }, { dedupe: false })
  })
  return rec
}

export const readMarks = () => readLedgerMarks(MARKS)
