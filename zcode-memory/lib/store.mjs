import { appendFileSync, closeSync, openSync } from 'node:fs'
import { uniqueTempSuffix } from './config-files.mjs'
import { createIntegrity } from './evidence.mjs'
import { LedgerBase } from './ledger-base.mjs'
import { readBytes } from './mem-journal-files.mjs'

export class Ledger extends LedgerBase {
  constructor(dir, opts = {}) {
    super(dir, opts, createIntegrity)
    this.workspaceEpisodes = true
  }

  // ——— 打开 ———
  open() {
    return this._open()
  }

  _writeRow(line) {
    appendFileSync(this.streamPath, line, 'utf8')
  }

  _checkpointRow(opts, line) {
    try { this.integrity.record('stream.jsonl', line) } catch (e) { this._lastIntegrityError = e && e.message }
  }

  // 常驻读侧用：钩子进程把新行追加到盘上，这里只解析新增的那一段。
  // 只处理到最后一个完整换行为止——写入方可能正写到一半。
  syncTail() {
    const stat = this.refresh(true)
    if (stat.size <= this.bytes) return 0
    const start = this.bytes
    let added = 0
    let fd = null
    try {
      fd = openSync(this.streamPath, 'r')
      added = this._indexBuffer(readBytes(fd, start, stat.size - start), start)
      this._stream = stat
    } finally {
      if (fd !== null) try { closeSync(fd) } catch {}
    }
    if (added) { this._dirty = true; this.seal(false) }
    return added
  }

  // 工作区别名表：ws 是规范化路径，wsName 只用于展示。
  workspaces() {
    const map = new Map()
    for (const d of this.docs) {
      if (!d || !d.ws) continue
      let row = map.get(d.ws)
      if (!row) { row = { ws: d.ws, name: d.wsName || d.ws, records: 0, lastTs: 0 }; map.set(d.ws, row) }
      row.records += 1
      if (d.ts > row.lastTs) row.lastTs = d.ts
    }
    return [...map.values()].sort((a, b) => b.lastTs - a.lastTs)
  }

  saveState() {
    // 临时文件名必须唯一：钩子进程和常驻 MCP 可能同时写，固定 `.tmp` 会互相覆盖。
    this._saveState(this.statePath + uniqueTempSuffix())
  }
}
