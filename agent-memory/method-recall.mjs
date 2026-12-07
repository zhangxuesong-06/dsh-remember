import { pathToFileURL } from 'node:url'
import { legacyMethodQuery, readPublishedMethod } from '../dsh-memory/lib/memory-method-recall.mjs'
export { recallMethods } from '../dsh-memory/lib/memory-method-recall.mjs'
import { caseRef, key } from '../dsh-memory/lib/memory-cards.mjs'
import { caseWatermark, readEvidence } from '../dsh-memory/lib/memory-case-index.mjs'
import { selectCase, verifyCase } from '../dsh-memory/lib/memory-case-prompt.mjs'

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const EVIDENCE = '\n\n--- 验证原文 ---\n'
const FIELDS = { title: '方法', symptoms: '线索', applies: '适用', exclude: '排除', check: '先核对', validate: '验证' }

// An operator supplies the procedure and chooses the proof to publish from a verified case.
export function createMethodRecord(source, project, method, { file, name }) {
  if (typeof method.id !== 'string' || !ID.test(method.id)) throw new Error('Invalid method ID')
  const fields = Object.entries(FIELDS).map(([field, label]) => {
    const value = method[field]
    if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid method field ${field}`)
    return `${label}：${value.trim()}`
  })
  const summary = [`method:${method.id}`, ...fields].join('\n')
  if (Buffer.byteLength(summary + EVIDENCE) > 700) throw new Error('Method summary exceeds the publication budget')
  const card = selectCase(source, [key('test', file, name)], caseWatermark(source), { sid: null, turn: null })
  if (!verifyCase(source, card)) throw new Error('Verified publication evidence required')
  const origin = card.evidence[2]
  const proof = readEvidence(source, origin)
  if (proof.state !== 'exact' || proof.text.length > 10_000) throw new Error('Publication proof unavailable or too long')
  const sourceRef = caseRef(origin)
  return { ws: project, id: `method:${method.id}`, kind: 'decision', text: summary + EVIDENCE + sourceRef + '\n' + proof.text }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [command, ...args] = process.argv.slice(2)
  const withProof = command === 'recall' && args[0] === '--with-proof'
  if (withProof) args.shift()
  const [value, ...rest] = args
  const context = { cwd: process.cwd() }
  if (command === 'recall' && value) console.log(JSON.stringify(legacyMethodQuery(args.join(' '), context, { withProof })))
  else if (command === 'show' && rest.length === 1) console.log(JSON.stringify(readPublishedMethod({ source: value, ref: rest[0] }, context)))
  else {
    console.error('Usage: method-recall.mjs recall [--with-proof] <query> | show <source> <case:ref>')
    process.exitCode = 2
  }
}
