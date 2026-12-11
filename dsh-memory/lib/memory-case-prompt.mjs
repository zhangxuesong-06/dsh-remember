import path from 'node:path'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { caseRef, digest, key } from './memory-cards.mjs'
import { caseSource, caseWatermark, readEvidence, searchCases } from './memory-case-index.mjs'

const TEST_PATH = /^[\w./-]+\.(?:c|m)?js$/
export const SAFE_PATH = file => TEST_PATH.test(file || '') && !file.startsWith('/') && !file.split('/').includes('..')
export const TEST_NAME = /^.{1,150}$/u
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
    const file = path.join(source.project, card.test.path)
    if (realpathSync.native(file) !== file) return false
    const stat = statSync(file)
    return stat.isFile() && stat.size <= 256 * 1024 && digest(readFileSync(file)) === card.test.sha
      && card.evidence.every(ref => readEvidence(source, ref).state === 'exact')
  } catch { return false }
}

// Prepare before writing the prompt, then read the index at the caller's safe boundary.
export function promptCaseLookup(text, { adapter, root, cwd, sid, turn, read, preferred }) {
  const keys = promptCue(text)
  if (!keys.length) return null
  return () => {
    const source = caseSource(adapter, root, cwd)
    if (!source.project) return null
    const card = selectCase(source, keys, caseWatermark(source), { sid, turn })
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
