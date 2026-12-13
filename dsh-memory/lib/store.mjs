import { appendFileSync, closeSync, openSync, statSync } from 'node:fs'
import { createIntegrity } from './evidence.mjs'
import { LedgerBase } from './ledger-base.mjs'

export class Ledger extends LedgerBase {
  constructor(dir, opts = {}) {
    super(dir, opts, createIntegrity)
    this._postings = null
  }

  // ——— 打开 ———
  open({ readOnly = false } = {}) {
    this.readOnly = readOnly
    return this._open(readOnly)
  }

  _scanStream() {
    this._eventKeys.clear()
    this._postings = null
    this._docLen = null
    super._scanStream()
  }

  refresh() {
    const stat = statSync(this.streamPath)
    if (stat.size === this.bytes) return stat
    if (this._fd !== null) { closeSync(this._fd); this._fd = null }
    this._reindex(stat.size)
    return stat
  }

  withAppendStream(run) {
    const writer = { fd: null, stat: null }
    try { return run(writer) }
    finally { if (writer.fd !== null) closeSync(writer.fd) }
  }
  _writeRow(line, { writer }, stat) {
    if (writer) {
      // Reopen if another process replaced the file between historical appends.
      if (writer.fd !== null && (writer.stat.ino !== stat.ino || writer.stat.dev !== stat.dev)) {
        closeSync(writer.fd)
        writer.fd = null
      }
      if (writer.fd === null) {
        writer.fd = openSync(this.streamPath, 'a')
        writer.stat = stat
      }
    }
    appendFileSync(writer?.fd ?? this.streamPath, line, 'utf8')
  }

  _checkpointRow({ deferIntegrity }, line) {
    if (!deferIntegrity) this.checkpointStream(line)
  }

  checkpointStream(line) {
    try { this.integrity.record('stream.jsonl', line); this._lastIntegrityError = null }
    catch (e) { this._lastIntegrityError = e && e.message }
  }

  saveState() {
    if (this.readOnly) return
    const tmp = this.statePath + '.tmp'
    this._saveState(tmp)
  }
}
export function recordByRef(ledger, ref) {
  return /^\d+$/.test(ref) ? ledger.fullRecord(Number(ref)) : ledger.rows().find(row => row.id === ref)
}
