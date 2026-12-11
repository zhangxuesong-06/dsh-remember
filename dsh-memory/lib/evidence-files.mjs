// Shared file primitives for the DSH, ZCode and WorkBuddy evidence ledgers.
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { artifactPaths as collectPaths, putBlob, sha256 } from './artifact-files.mjs'
import { checkpointEntry, inspectJournal, readCheckpoint, reportIntegrity, scanJournal, writeCheckpoint } from './mem-journal-files.mjs'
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
  return { text: parts.join('\n').trim(), images }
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
  return { read, write }
}

export function createIntegrity(root, names = ['stream.jsonl', 'marks.jsonl'], {
  acceptRecord, acceptEmpty = true,
} = {}) {
  const checkpoint = path.join(root, 'integrity.json')
  const read = () => readCheckpoint(checkpoint)
  const inspect = (name, saved) => inspectJournal(path.join(root, name), saved)
  const verify = () => reportIntegrity(names, read, inspect)
  const accept = (state, name, record = false) => {
    const previous = state.files[name]
    const data = inspect(name, previous)
    if (data.problems.length) throw new Error(`Integrity failure in ${name}: ${data.problems[0].reason}`)
    if (data.partial) throw new Error(record && acceptEmpty
      ? 'Journal has an incomplete tail; run verify'
      : `Incomplete tail in ${name}; wait for the writer to finish`)
    if (data.bytes.length || previous || (record && acceptEmpty)) {
      state.files[name] = checkpointEntry(previous, data.bytes.length, sha256(data.bytes), data.rows.length)
    }
  }
  const sync = () => {
    const state = read()
    for (const name of names) accept(state, name)
    atomicWrite(checkpoint, state)
    return verify()
  }
  // 每次追加后调用：把当前字节接纳为新基线。失败时不吞掉——调用方记日志。
  const record = (name, appendedLine) => {
    if (!names.includes(name)) throw new Error('Unknown integrity file')
    const state = read()
    if (acceptRecord) acceptRecord(root, state.files, name, appendedLine)
    else accept(state, name, true)
    atomicWrite(checkpoint, state)
  }
  return { root, names, verify, sync, record }
}

export function artifactPaths(tool, input, directory, extended = false) {
  return collectPaths(tool || '', input, directory || '.', extended ? 'extended' : 'shared')
}
