import { once } from 'node:events'
import { mode, renderCards } from './memory-cards.mjs'
import { readCaseRef, runCaseSync, searchCases, startCaseSync } from './memory-case-index.mjs'
export { caseSource } from './memory-case-index.mjs'

export function caseResult(source, cue, limit) {
  const result = mode() === 'off' ? { state: 'unavailable', cards: [] } : searchCases(source, { cue })
  return renderCards(result, limit)
}
export async function refreshCaseResult(source, cue) {
  const result = caseResult(source, cue)
  if (JSON.parse(result).state !== 'stale') return result
  const worker = startCaseSync(source.adapter, source.root, source.format)
  if (!worker) return result
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 500)
  try { await once(worker, 'close', { signal: controller.signal }) }
  catch { return result }
  finally { clearTimeout(timeout) }
  return caseResult(source, cue)
}
export function caseRead(source, ref, range) { return JSON.stringify(readCaseRef(source, ref, range)) }
export function caseCommand(sourceOf, command, args, recall = caseResult) {
  if (command === 'recall' && args.includes('--cases')) return recall(sourceOf(), args.filter(arg => arg !== '--cases').join(' '))
  if (['read', 'show'].includes(command) && args[0]?.startsWith('case:')) {
    const range = args.indexOf('--range')
    return caseRead(sourceOf(), args[0], range < 0 ? undefined : args[range + 1] ?? '')
  }
  if (command === 'case-index-sync' || command === 'case-index-rebuild') {
    const result = runCaseSync(sourceOf(), command === 'case-index-rebuild')
    if (result.state !== 'ready') process.exitCode = 1
    return JSON.stringify(result)
  }
  return null
}

export function printCaseCommand(output) {
  if (output === null) return
  console.log(output)
  process.exit(process.exitCode || 0)
}
