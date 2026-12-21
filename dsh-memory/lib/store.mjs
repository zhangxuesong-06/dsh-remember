import { appendFileSync, closeSync, openSync } from 'node:fs'
import { createIntegrity } from './evidence.mjs'
import { uniqueTempSuffix } from './config-files.mjs'
import { LedgerBase } from './ledger-base.mjs'

export class Ledger extends LedgerBase {
  constructor(dir, opts = {}) {
    super(dir, opts, createIntegrity)
  }

  // ——— 打开 ———
  open({ readOnly = false } = {}) {
    this.readOnly = readOnly
    return this._open(readOnly)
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

  _checkpointRow({ checkpointBatch }, line) {
    if (checkpointBatch) checkpointBatch.push(line)
    else this.checkpointStream(line)
  }

  checkpointStream(line) {
    try { this.integrity.record('stream.jsonl', line); this._lastIntegrityError = null }
    catch (e) { this._lastIntegrityError = e && e.message }
  }

  saveState() {
    if (this.readOnly) return
    const tmp = this.statePath + uniqueTempSuffix()
    this._saveState(tmp)
  }
}
export function recordByRef(ledger, ref) {
  return /^\d+$/.test(ref) ? ledger.fullRecord(Number(ref)) : ledger.rows().find(row => row.id === ref)
}
