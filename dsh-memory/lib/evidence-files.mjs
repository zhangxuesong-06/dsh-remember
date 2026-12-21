// Shared file primitives for the DSH, ZCode and WorkBuddy evidence ledgers.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { artifactPaths as collectPaths, putBlob, sha256 } from './artifact-files.mjs'
import { appendSeal, checkedAppend, checkedCheckpoint, checkRecordHashes, checkpointEntry, inspectJournal, maxSequence, readCheckpoint, reportIntegrity, scanJournal, withJournalLock, withOwnerLock, writeCheckpoint } from './mem-journal-files.mjs'
export { putBlob, readBlob, sha256, snapshot, verifyBlobs } from './artifact-files.mjs'

export const atomicWrite = (file, value) => writeCheckpoint(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
export const scan = file => scanJournal(file)

export function stringifyToolPayload(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) } catch { return String(value) }
}

export function toolCallKey(name, input, callId) {
  return callId || sha256(name + '\0' + stringifyToolPayload(input)).slice(0, 16)
}

export function tryPutEvidence(root, body, onError) {
  try { return putBlob(root, body) } catch (error) { onError?.(error); return null }
}

export function clipToolText(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : text.slice(0, limit) + '…'
}

export function collectContent(content) {
  let images = 0
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'text' && block.text) parts.push(block.text)
    else if (block?.type === 'image') images++
  }
  const text = typeof content === 'string' ? content : parts.join('\n')
  return { text: text.trim() ? text : '', images }
}

export const pendingKey = (sid, callId) => `${sid || ''}|${callId || ''}`

export function createPendingStore(root, file, writeText, onError, { legacy = false } = {}) {
  const ttl = 6 * 60 * 60 * 1000
  function read() {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (value && typeof value === 'object' && (legacy || !Array.isArray(value))) return value
    } catch {}
    return {}
  }
  function write(map) {
    try {
      mkdirSync(root, { recursive: true })
      const now = Date.now()
      const clean = legacy ? map : {}
      for (const [key, entry] of Object.entries(map || {})) {
        if (legacy) {
          if (!entry?.ts || now - entry.ts > ttl) delete clean[key]
        } else if (typeof entry?.ts === 'number' && now - entry.ts < ttl) clean[key] = entry
      }
      writeText(file, JSON.stringify(clean))
      return true
    } catch (error) { onError(error); return false }
  }
  // Independent hook processes may be handling unrelated calls at the same time.
  function update(key, entry, expected) {
    if (!entry && !existsSync(file)) return null
    try {
      return withOwnerLock(root, '.pending-lock', { timeout: 500, interval: 5, busy: 'Pending tools are busy' }, () => {
        const map = read()
        if (entry) {
          map[key] = { ...entry, ts: Date.now() }
          return write(map)
        }
        const saved = map[key]
        if (!saved || (expected && saved.ts !== expected.ts)) return null
        delete map[key]
        return write(map) && Date.now() - saved.ts < ttl ? saved : null
      })
    } catch (error) { onError(error); return null }
  }
  const get = key => {
    const entry = read()[key]
    return entry && Date.now() - entry.ts < ttl ? entry : null
  }
  return { read, write, get, put: (key, entry) => update(key, entry), take: (key, expected) => update(key, null, expected) }
}

export function createIntegrity(root, names = ['stream.jsonl', 'marks.jsonl'], { acceptEmpty = true } = {}) {
  const checkpoint = path.join(root, 'integrity.json')
  let writing = false
  function locked(run) {
    if (writing) return run()
    return withJournalLock(root, () => {
      writing = true
      try { return run() } finally { writing = false }
    })
  }
  const read = () => readCheckpoint(checkpoint)
  const inspect = (name, saved) => inspectJournal(path.join(root, name), saved)
  const verify = () => reportIntegrity(names, read, inspect)
  const accept = (state, name, record = false, line) => {
    const previous = state.files[name]
    // Preserve the shared journal's stricter append rules and sequence counter.
    // A damaged seal requires a fresh scan before reusing any counts.
    const strict = previous?.appendSeal !== undefined
    const save = (bytes, hash, rows, extend = false) => {
      const records = rows.length + (extend ? previous.records : 0)
      if (strict) {
        const maxSeq = name === 'stream.jsonl'
          ? Math.max(extend ? previous.maxSeq ?? 0 : 0, maxSequence(rows)) : undefined
        state.files[name] = checkedCheckpoint(previous, bytes, hash, records, { maxSeq })
      } else {
        state.files[name] = checkpointEntry(previous, bytes, hash, records, { textChecked: true })
      }
    }
    if (typeof line === 'string' && line.endsWith('\n') && !/(?:^|\n)\s*\n/.test(line)
      && (!strict || previous.appendSeal === appendSeal(previous))) {
      const digest = checkedAppend(path.join(root, name), previous, { line })
      if (digest) {
        const rows = line.slice(0, -1).split('\n').map(JSON.parse)
        if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error(`Invalid record in ${name}`)
        const problems = []
        checkRecordHashes(rows, problems)
        if (problems.length) throw new Error(`Integrity failure in ${name}: ${problems[0].reason}`)
        save(previous.bytes + Buffer.byteLength(line), digest.digest('hex'), rows, true)
        return
      }
    }
    const data = inspect(name, previous)
    if (data.problems.length) throw new Error(`Integrity failure in ${name}: ${data.problems[0].reason}`)
    if (data.partial) throw new Error(record && acceptEmpty
      ? 'Journal has an incomplete tail; run verify'
      : `Incomplete tail in ${name}; wait for the writer to finish`)
    // A writer can vouch for its own bytes, not an intervening external tail.
    if (strict && typeof line === 'string' && !data.bytes.subarray(previous.bytes).equals(Buffer.from(line))) {
      throw new Error(`Uncheckpointed tail in ${name}; run verify and sync explicitly`)
    }
    if (data.bytes.length || previous || (record && acceptEmpty)) {
      save(data.bytes.length, sha256(data.bytes), data.rows)
    }
  }
  const sync = () => locked(() => {
    const state = read()
    for (const name of names) accept(state, name)
    atomicWrite(checkpoint, state)
    return verify()
  })
  // 每次追加后调用：把当前字节接纳为新基线。失败时不吞掉——调用方记日志。
  const record = (name, appendedLine, { extendFrom } = {}) => locked(() => {
    if (!names.includes(name)) throw new Error('Unknown integrity file')
    const state = read()
    // Large standalone hooks only extend a baseline that covered the entire
    // file just before this append. Leave enrollment and gaps to explicit sync.
    if (extendFrom !== undefined && state.files[name]?.bytes !== extendFrom) return
    accept(state, name, true, appendedLine)
    atomicWrite(checkpoint, state)
  })
  return { root, names, verify, sync, record, locked }
}

export function artifactPaths(tool, input, directory, extended = false) {
  return collectPaths(tool || '', input, directory || '.', extended ? 'extended' : 'shared')
}
