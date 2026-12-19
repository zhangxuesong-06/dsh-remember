// Durable JSONL storage. Legacy files are enrolled as a baseline, never rewritten.
// A separate checkpoint detects changed/deleted/reordered bytes, including tail loss.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkedAppend, checkpointEntry, inspectJournal, readCheckpoint as readJournalCheckpoint, scanJournal, sha256, stamp, withJournalLock, writeCheckpoint, writeDurably } from './mem-journal-files.mjs'

export { sha256, stamp }
export const FILES = ['stream.jsonl', 'tools.jsonl', 'episodes.jsonl', 'marks.jsonl']

export const scanFile = file => scanJournal(file, true)
const appendSeal = ({ sha256: hash, records, maxSeq }) => sha256(JSON.stringify([hash, records, maxSeq]))
export const maxSequence = rows => rows.reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0)

export function checkedCheckpoint(previous, bytes, hash, records, metadata) {
  const next = checkpointEntry(previous, bytes, hash, records, { ...metadata, textChecked: true })
  next.appendSeal = appendSeal(next)
  return next
}

export function openJournal(root, onAppend) {
  const checkpoint = path.join(root, 'integrity.json')
  const readCheckpoint = () => readJournalCheckpoint(checkpoint)
  const atomicWrite = (file, value) => writeCheckpoint(file, JSON.stringify(value, null, 2))
  const locked = (fn, timeout) => withJournalLock(root, fn, timeout)
  // Extend the digest already computed for the validated prefix when appending.
  const inspect = (name, saved, forAppend = false) =>
    inspectJournal(path.join(root, name), saved, { includePartialLine: true, forAppend })
  function writeChecked(name, prepare, shortcut, lockTimeout) {
    if (!FILES.includes(name)) throw new Error('Unknown journal')
    locked(() => {
      const state = readCheckpoint()
      const old = state.files[name]
      const file = path.join(root, name)
      let digest, size, records, seq, history, separator
      if (shortcut && old && old.appendSeal === appendSeal(old)) digest = checkedAppend(file, old, shortcut)
      if (digest) {
        history = []
        size = old.bytes
        records = old.records
        seq = old.maxSeq
        separator = ''
      } else {
        const d = inspect(name, old, true)
        if (d.problems.length) throw new Error(`Integrity failure in ${name}: ${d.problems[0].reason}`)
        if (old && d.pending) throw new Error(`Uncheckpointed tail in ${name}; run verify and sync explicitly`)
        history = d.rows
        size = d.bytes.length
        records = history.length
        digest = d.digest
        separator = size && d.bytes[size - 1] !== 10 ? '\n' : ''
      }
      const rows = []
      prepare(history, (value, dedupeKey) => {
        const row = { ...value, id: value.id || randomUUID(), ts: value.ts ?? Date.now() }
        if (name === 'stream.jsonl') {
          seq ??= maxSequence(history)
          row.seq = ++seq
        }
        if (dedupeKey) row.eventKey = dedupeKey
        if (typeof row.text === 'string') row.hash = sha256(row.text)
        rows.push(row)
        return row
      })
      if (!rows.length) return
      const tail = Buffer.from(separator + rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8')
      // Enroll legacy data before the first append. Baseline is not a historical guarantee.
      if (!old) {
        state.files[name] = checkpointEntry(null, size, digest.copy().digest('hex'), records)
        atomicWrite(checkpoint, state)
      }
      const stat = writeDurably(file, tail, 'a', true)
      const hash = digest.update(tail).digest('hex')
      state.files[name] = checkedCheckpoint(state.files[name], size + tail.length, hash, records + rows.length, {
        ...(name === 'tools.jsonl' ? { previousSha256: state.files[name].sha256 } : {}),
        ...stamp(stat), maxSeq: seq,
      })
      atomicWrite(checkpoint, state)
      onAppend?.(name, old, state.files[name], tail, stat)
    }, lockTimeout)
  }
  // A scoped callback only needs prior rows when its exact string key could
  // occur in the verified prefix. Unscoped callbacks always see all rows.
  function append(name, value, { dedupeKey = null, beforeAppend, historyKey, lockTimeout } = {}) {
    let saved
    writeChecked(name, (rows, add) => {
      if (dedupeKey) saved = rows.find(row => row.eventKey === dedupeKey)
      if (saved) return
      beforeAppend?.(rows)
      saved = add(value, dedupeKey)
    }, beforeAppend && !historyKey ? undefined : { dedupeKey, historyKey }, lockTimeout)
    return saved
  }
  return { root, checkpoint, readCheckpoint, atomicWrite, locked, inspect, append, writeChecked,
    rows: (name) => scanFile(path.join(root, name)).rows }
}
