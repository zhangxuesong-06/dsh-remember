import path from 'node:path'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { digest, key, SAFE_PATH, TEST_NAME } from './memory-cards.mjs'
import { sameVersion, scopeOf, statID, toolGroup } from './memory-case-index.mjs'
export { caseWatermark, searchCases, startCaseSync } from './memory-case-index.mjs'
export { tapPath, testLocation, testObservation } from './memory-regression.mjs'
export { buildHint, promptCue, selectCase, verifyCase } from './memory-case-prompt.mjs'

// OpenCode writes the current prompt and tool events before serving model input.
export function openCodeTailPolicy(source, { watermark, current, pendingRecall }) {
  if (!watermark && !pendingRecall) return
  const checkpoint = JSON.parse(readFileSync(path.join(source.root, 'integrity.json'), 'utf8')).files
  return ({ db, stream, prior, stat, remaining, readTail }) => {
    const saved = checkpoint?.[stream + '.jsonl']
    if (stat.size && (saved?.bytes !== stat.size || saved.identity !== statID(stat) || !sameVersion(stat, saved))) return false
    if (!remaining || (!watermark && stream !== 'tools')) return
    if (remaining > 16 * 1024) return false
    const tail = readTail()
    if (tail.at(-1) !== 10) return false
    if (!watermark) {
      // The journal proves the prefix. A new call cannot project a card without an existing group.
      const row = JSON.parse(tail.toString('utf8'))
      return saved?.previousSha256 === (prior?.prefix ?? digest('')) && row.phase === 'call'
        && /^mem[._]recall$/.test(row.tool) && !!row.sid && !!row.callID && scopeOf(source, row) === source.project
        && !db.prepare('SELECT 1 FROM events WHERE project=? AND group_id=? LIMIT 1')
          .get(source.project, toolGroup(row.sid, row.callID))
    }
    for (const line of tail.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      const row = JSON.parse(line)
      if (['correction', 'withdrawal'].includes(row.kind || row.type)) return false
      if (stream === 'tools' && row.caseTest
        && (row.sid !== current?.sid || (row.turnID ?? row.turn) !== current?.turn)) return false
    }
    return true
  }
}

export function testCue(event, project) {
  const tool = /^(?:[\w-]+[._])?(grep|rg|read)$/i.exec(event.tool)?.[1].toLowerCase()
  const { output, content, metadata } = event.result ?? {}
  if (!tool || event.status !== 'completed' || metadata?.truncated) return []
  const found = new Set()
  const add = (file, name) => {
    if (SAFE_PATH(file) && TEST_NAME.test(name)) found.add(key('test', file, name))
  }
  const identify = (file, text, fromRead = false) => {
    if (typeof file !== 'string' || !file || typeof text !== 'string') return
    try {
      const absolute = fromRead && output.type === 'file' ? fileURLToPath(file) : path.resolve(project, file)
      const relative = path.relative(project, realpathSync.native(absolute)).split(path.sep).join('/')
      for (const match of text.slice(0, fromRead ? 8192 : 512).matchAll(/^\s*(?:test|it)\((['"])([^'"\r\n]+)\1/gm)) {
        if (!fromRead && match.index) break
        add(relative, match[2])
        if (!fromRead || found.size === 4) break
      }
    } catch {}
  }
  if (Array.isArray(output)) {
    if (!project || output.length > 64) return []
    for (const match of output) {
      if (match?.entry?.type === 'file') identify(match.entry.path, match.text)
      if (found.size === 4) break
    }
  } else if (project && output?.type === 'file' && tool === 'read') {
    identify(output.uri, output.content, true)
  } else if (project && output?.type === 'text' && tool === 'read' && !event.input?.workdir && !output.uri) {
    identify(event.input?.path, output.content, true)
  } else {
    const text = typeof event.result === 'string' ? event.result : content
    if (typeof text !== 'string') return []
    for (const [, file, , name] of text.slice(0, 8192).matchAll(/^([\w./-]+):\d+:\s*(?:test|it)\((['"])([^'"\r\n]+)\2/gm)) {
      add(file, name)
      if (found.size === 4) break
    }
  }
  return [...found]
}
