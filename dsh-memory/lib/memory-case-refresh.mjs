import { once } from 'node:events'
import { caseResult, startCaseSync } from './memory-case-index.mjs'

const workers = new Map()
export function syncCases(adapter, root) {
  const key = `${adapter}:${root}`
  let worker = workers.get(key)
  if (worker) return worker
  worker = startCaseSync(adapter, root)
  if (worker) {
    workers.set(key, worker)
    worker.once('close', () => workers.delete(key))
  }
  return worker
}

export async function refreshCaseResult(source, cue) {
  const result = caseResult(source, cue)
  if (JSON.parse(result).state !== 'stale') return result
  const worker = syncCases(source.adapter, source.root)
  if (!worker) return result
  const controller = new AbortController()
  // This deadline keeps a request pending even if the client has closed stdin.
  const timeout = setTimeout(() => controller.abort(), 500)
  try { await once(worker, 'close', { signal: controller.signal }) }
  catch { return result }
  finally { clearTimeout(timeout) }
  return caseResult(source, cue)
}
