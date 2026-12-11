import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { createIntegrity as checkpoint, scan, sha256, snapshot as captureSnapshot } from './evidence-files.mjs'
export { artifactPaths, atomicWrite, putBlob, readBlob, scan, sha256, verifyBlobs } from './evidence-files.mjs'

// 库根：一处定义，hook / CLI / 维护进程都走这里，避免"写一份、备份另一份"。
// 只有显式 WORKBUDDY_MEM_HOME 才改道；否则固定共享根，不猜、不回落旧目录。
export function resolveRoot(env = process.env) {
  if (env.WORKBUDDY_MEM_HOME) return path.resolve(env.WORKBUDDY_MEM_HOME)
  return path.join(os.homedir(), '.agent-memory', 'workbuddy')
}

function acceptAppend(root, files, name, appendedLine) {
  const file = path.join(root, name)
  const saved = files[name]
  const checkPrefix = (bytes, hash) => {
    if (bytes.length < saved.bytes || hash !== saved.sha256) throw new Error('Journal checkpointed bytes changed; run verify')
  }
  let next
  if (saved && typeof appendedLine === 'string' && /^[^\n]+\n$/.test(appendedLine)) {
    const bytes = fs.readFileSync(file)
    const digest = createHash('sha256').update(bytes.subarray(0, saved.bytes))
    checkPrefix(bytes, digest.copy().digest('hex'))
    const tail = bytes.subarray(saved.bytes)
    if ((!saved.bytes || bytes[saved.bytes - 1] === 10) && tail.equals(Buffer.from(appendedLine))) {
      const row = JSON.parse(appendedLine)
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        next = { bytes: bytes.length, sha256: digest.update(tail).digest('hex'), records: saved.records + 1 }
      }
    }
  }
  if (!next) {
    const data = scan(file)
    // 另一个进程可能正在写最后一行；不要把半行接纳成基线。
    if (data.errors.length || data.partial) throw new Error('Journal has an incomplete or invalid tail; run verify')
    if (saved) checkPrefix(data.bytes, sha256(data.bytes.subarray(0, saved.bytes)))
    next = { bytes: data.bytes.length, sha256: sha256(data.bytes), records: data.rows.length }
  }
  files[name] = { ...next, baselineAt: saved?.baselineAt || new Date().toISOString() }
}

export function createIntegrity(root, names) {
  return checkpoint(root, names, { acceptRecord: acceptAppend })
}

export function snapshot(root, file, maxBytes) {
  return captureSnapshot(root, file, maxBytes)
}
