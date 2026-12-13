// 只增不改的流。钩子进程走的「瘦写入」路径：
// 只读尾部去重、拼一行、追加、fsync，不建反排索引——索引在常驻 MCP 里做。
import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { HOME, MARKS, STREAM, loadCfg, diag, redact } from './config.mjs'
import { createIntegrity } from './evidence.mjs'
import { encodeMark, encodeRecord, isSpeech, readMarks as readLedgerMarks, speechFingerprint, speechWindow, tailHasEvent, tailLines } from './ledger-records.mjs'
import { writeDurably } from './mem-journal-files.mjs'

const TAIL_BYTES = 8 * 1024 * 1024

function appendLine(rec) {
  const line = JSON.stringify(rec) + '\n'
  writeDurably(STREAM, line, 'a')
  return line
}

export const writeLine = rec => Buffer.byteLength(appendLine(rec), 'utf8')

// 追加一条。返回 null 表示被去重/被拦掉，否则返回落盘记录。
export function append(rec, opts = {}) {
  const cfg = opts.cfg || loadCfg()
  if (cfg.enabled === false) return null
  let text = String(rec.text || '')
  if (!text) return null
  if (cfg.redact) text = redact(text)

  const d = encodeRecord(rec, text, { hook: true })

  mkdirSync(HOME, { recursive: true })
  const size = statSync(STREAM, { throwIfNoEntry: false })?.size || 0
  if (size && d.eventKey && tailHasEvent(STREAM, d.eventKey, TAIL_BYTES)) return null

  if (size && !d.eventKey && opts.dedupe !== false && isSpeech(d.who)) {
    const fingerprint = speechFingerprint(d.who, d.sid, d.text)
    for (const line of tailLines(STREAM, 40, TAIL_BYTES).reverse()) {
      let prior
      try { prior = JSON.parse(line) } catch { continue }
      if (!prior?.text || speechFingerprint(prior.who, prior.sid, String(prior.text)) !== fingerprint) continue
      if (prior.ts && Math.abs(d.ts - prior.ts) < speechWindow(text)) return null
      break
    }
  }

  const line = appendLine(d)
  // 小库才每次重算基线；大库让 maintenance / cli sync 收口，别在钩子热路径上做 O(N)。
  if (size < 2 * 1024 * 1024) {
    try { createIntegrity(HOME, ['stream.jsonl', 'marks.jsonl']).record('stream.jsonl', line) } catch (e) {
      diag('integrity 记录失败：' + (e && e.message))
    }
  }
  return d
}

// 显式记下的一条笔记：marks.jsonl 是事实，stream 里镜像一条，跨库 recall 才看得见。
export function mark({ key, text, weight = 1, ws = null, wsName = null, sid = null }) {
  const body = String(text || '')
  if (!body) return null
  mkdirSync(HOME, { recursive: true })
  const rec = encodeMark(key, body, weight)
  const line = JSON.stringify(rec) + '\n'
  appendFileSync(MARKS, line, 'utf8')
  try { createIntegrity(HOME, ['stream.jsonl', 'marks.jsonl']).record('marks.jsonl', line) } catch (e) {
    diag('integrity 记录失败：' + (e && e.message))
  }
  append({
    who: 'assistant', ts: rec.ts, ws, wsName, sid, text: body, type: 'note',
    eventKey: 'mark:' + rec.id, source: { type: 'mark', markID: rec.id },
  }, { dedupe: false })
  return rec
}

export const readMarks = () => readLedgerMarks(MARKS)
