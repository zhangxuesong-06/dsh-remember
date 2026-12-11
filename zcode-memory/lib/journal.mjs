// 只增不改的流。钩子进程走的「瘦写入」路径：
// 只读尾部去重、拼一行、追加、fsync，不建反排索引——索引在常驻 MCP 里做。
import { appendFileSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs'
import { HOME, MARKS, STREAM, loadCfg, diag, redact } from './config.mjs'
import { createIntegrity } from './evidence.mjs'
import { encodeMark, encodeRecord, isSpeech, readMarks as readLedgerMarks, speechFingerprint, speechWindow } from './ledger-records.mjs'
import { readBytes, writeDurably } from './mem-journal-files.mjs'

const TAIL_LINES = 2000
const RECENT_LINES = 40

// 尾部窗口：eventKey 去重 + 内容指纹去重都在这里取。
function tailState() {
  const keys = new Set()
  const recent = new Map()
  let size = 0
  try { size = statSync(STREAM).size } catch { return { keys, recent, size: 0 } }
  // 从尾部倒着取一段：够 TAIL_LINES 行就停。
  let chunk = Math.min(size, 1024 * 1024)
  let text = ''
  let start = size
  while (start > 0 && (text.match(/\n/g) || []).length < TAIL_LINES && chunk <= 8 * 1024 * 1024) {
    start = Math.max(0, size - chunk)
    const fd = openSync(STREAM, 'r')
    try { text = readBytes(fd, start, size - start).toString('utf8') }
    finally { try { closeSync(fd) } catch {} }
    chunk *= 2
  }
  let lines = text.split('\n').filter((l) => l.trim())
  if (start > 0) lines = lines.slice(1) // 第一行可能被截断
  lines = lines.slice(-TAIL_LINES)
  const recentStart = lines.length - RECENT_LINES
  for (const [i, line] of lines.entries()) {
    try {
      const d = JSON.parse(line)
      if (d.eventKey) keys.add(d.eventKey)
      if (i >= recentStart && d.text && isSpeech(d.who)) {
        recent.set(speechFingerprint(d.who, d.sid, String(d.text)), d.ts || 0)
      }
    } catch {}
  }
  return { keys, recent, size }
}

export function writeLine(rec) {
  const line = JSON.stringify(rec) + '\n'
  writeDurably(STREAM, line, 'a')
  return Buffer.byteLength(line, 'utf8')
}

// 追加一条。返回 null 表示被去重/被拦掉，否则返回落盘记录。
export function append(rec, opts = {}) {
  const cfg = opts.cfg || loadCfg()
  if (cfg.enabled === false) return null
  let text = String(rec.text || '')
  if (!text) return null
  if (cfg.redact) text = redact(text)

  const d = encodeRecord(rec, text, { hook: true })

  mkdirSync(HOME, { recursive: true })
  const tail = tailState()
  if (d.eventKey && tail.keys.has(d.eventKey)) return null

  if (isSpeech(d.who) && opts.dedupe !== false && !d.eventKey) {
    const at = tail.recent.get(speechFingerprint(d.who, d.sid, d.text))
    // 尾部窗口里记的是「写进来的时刻」还是事件时刻分不清，两种都挡。
    if (at && Math.abs(d.ts - at) < speechWindow(text)) return null
  }

  writeLine(d)
  // 小库才每次重算基线；大库让 maintenance / cli sync 收口，别在钩子热路径上做 O(N)。
  if (tail.size < 2 * 1024 * 1024) {
    try { createIntegrity(HOME, ['stream.jsonl', 'marks.jsonl']).record('stream.jsonl') } catch (e) {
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
  appendFileSync(MARKS, JSON.stringify(rec) + '\n', 'utf8')
  try { createIntegrity(HOME, ['stream.jsonl', 'marks.jsonl']).record('marks.jsonl') } catch (e) {
    diag('integrity 记录失败：' + (e && e.message))
  }
  append({
    who: 'assistant', ts: rec.ts, ws, wsName, sid, text: body, type: 'note',
    eventKey: 'mark:' + rec.id, source: { type: 'mark', markID: rec.id },
  }, { dedupe: false })
  return rec
}

export const readMarks = () => readLedgerMarks(MARKS)
