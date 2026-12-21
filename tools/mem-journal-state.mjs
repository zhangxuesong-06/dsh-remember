import fs from 'node:fs'
import path from 'node:path'
import { replayPrefix } from './mem-stream.mjs'

export function withMutableState({ root, append, writeChecked, readCheckpoint, rows, locked, atomicWrite }) {
  function appendStreamBatch(values, replay = false) {
    if (!values.length) return
    const name = 'stream.jsonl'
    const prefix = replay && replayPrefix(path.join(root, name), readCheckpoint?.().files[name], values)
    if (prefix?.complete) return
    let checked
    const added = []
    writeChecked(name, (rows, add, verifiedKeys) => {
      checked = rows
      const known = verifiedKeys ?? new Set(rows.map(row => row.eventKey))
      for (const value of values) {
        if (value.eventKey && known.has(value.eventKey)) continue
        known.add(value.eventKey)
        added.push(add(value, value.eventKey))
      }
    }, prefix)
    if (replay) return
    return added.length ? checked.concat(added) : checked
  }
  function updateJson(name, update) {
    if (!['pins.json', 'aliases.json', 'methods.json'].includes(name)) throw new Error('Unknown mutable state')
    return locked(() => {
      const file = path.join(root, name)
      const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {}
      const next = update(old)
      atomicWrite(file, next)
      return next
    })
  }
  return { root, append, appendStreamBatch, rows, updateJson }
}
