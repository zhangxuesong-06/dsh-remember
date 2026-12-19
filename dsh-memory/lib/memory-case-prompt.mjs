import path from 'node:path'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { caseRef, digest, key, SAFE_PATH } from './memory-cards.mjs'
export { SAFE_PATH, TEST_NAME } from './memory-cards.mjs'
import { caseSource, caseWatermark, readEvidence, searchCases } from './memory-case-index.mjs'

const GUARD = '历史资料，仅供核对。'
const line = value => String(value).replace(/[<>\r\n\u0000-\u001f\u007f]/g, char => JSON.stringify(char).slice(1, -1)
  .replace('<', '\\u003c').replace('>', '\\u003e'))

export function promptCue(text) {
  const match = String(text).slice(0, 1600).match(/`([\w./-]+\.(?:c|m)?js)`[^`\r\n]{0,24}`([^`\r\n]{1,150})`/u)
  return match && SAFE_PATH(match[1]) ? [key('test', match[1], match[2])] : []
}

export function selectCase(source, keys, watermark, current) {
  if (!keys.length) return null
  const { cards } = searchCases(source, { keys, watermark, current })
  const prior = cards.filter(card => card.session !== current.sid || card.turn !== current.turn)
  return prior.length === 1 ? prior[0] : null
}

export function verifyCase(source, card) {
  if (card?.status !== 'verified' || !SAFE_PATH(card.test?.path) || card.evidence?.length !== 3) return false
  try {
    const file = path.join(source.testRoot, card.test.path)
    if (realpathSync.native(file) !== file) return false
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 256 * 1024 || digest(readFileSync(file)) !== card.test.sha) return false
    // Recheck the original events, including cards from older derived indexes.
    const proof = card.evidence.map((ref, index) => readEvidence(source, ref, undefined, (event, workspace) => {
      if (event.sid !== card.session || event.turn !== card.turn) return false
      if (index === 0) return event.kind === 'request'
      // A relative test name belongs to the command's workspace, even in a monorepo.
      if (!source.singleProject && realpathSync.native(workspace) !== source.testRoot) return false
      const test = event.kind === 'test' ? event.data : event.kind === 'result' && event.data.test
      return test?.passed === (index === 2) && test.sha === card.test.sha
        && test.path === card.test.path && test.name === card.test.name
    }))
    return proof.every(item => item.state === 'exact') && proof[1].text !== proof[2].text
  } catch { return false }
}

// Prepare before writing the prompt, then read the index at the caller's safe boundary.
export function promptCaseLookup(text, { adapter, root, cwd, sid, turn, read, preferred }) {
  const keys = promptCue(text)
  if (!keys.length) return null
  return () => {
    const source = caseSource(adapter, root, cwd, { singleProject: adapter === 'dsh' })
    if (!source.project || (source.singleProject && !source.testRoot)) return null
    const card = selectCase(source, keys, caseWatermark(source), { sid, turn: String(turn) })
    if (!verifyCase(source, card)) return null
    return (preferred && buildHint(card, 512, preferred)) || buildHint(card, 512, read)
  }
}

export function buildHint(card, maxBytes, read = '按引用回读', alias) {
  if (card?.status !== 'verified' || !card.test || !card.evidence[2]) return null
  const ref = card.evidence[2]
  const message = `<memory-case>\n${GUARD}\n历史回归已通过：${line(card.test.name)}\n`
    + `适用范围：${line(card.test.path)} 中该测试覆盖的条件\n`
    + `证据：${alias ?? caseRef(ref)}\n`
    + `改动前${read}上述证据，核对当前条件。\n</memory-case>`
  return Buffer.byteLength(message) + 2 <= maxBytes ? message : null
}
