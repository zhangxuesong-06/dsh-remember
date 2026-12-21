import fs from 'node:fs'
import path from 'node:path'
import { checkedCheckpoint, FILES, maxSequence, openJournal, sha256, stamp } from './mem-journal-write.mjs'
import { withMutableState } from './mem-journal-state.mjs'
import { reclaimOwnerLock, reportIntegrity } from './mem-journal-files.mjs'
import { inspectStream } from './mem-stream.mjs'

export { scanFile, sha256 } from './mem-journal-write.mjs'

export function createJournal(root) {
  const journal = openJournal(root)
  const { checkpoint, readCheckpoint, atomicWrite, locked, inspect } = journal
  const inspectAll = () => reportIntegrity(FILES, readCheckpoint, (name, saved) => inspectStream(path.join(root, name), saved))
  function sync() {
    return locked(() => {
      const state = readCheckpoint()
      // Validate every old checkpoint before accepting new tails or baselines.
      const pending = []
      for (const name of FILES) {
        const d = inspect(name, state.files[name])
        if (d.problems.length) throw new Error(`Integrity failure in ${name}: ${d.problems[0].reason}`)
        if (d.bytes.length || state.files[name]) pending.push([name, d])
      }
      for (const [name, d] of pending) {
        const metadata = d.bytes.length ? stamp(fs.statSync(path.join(root, name))) : undefined
        state.files[name] = checkedCheckpoint(state.files[name], d.bytes.length, sha256(d.bytes), d.rows.length, {
          ...metadata, maxSeq: name === 'stream.jsonl' ? maxSequence(d.rows) : undefined,
        })
      }
      atomicWrite(checkpoint, state)
      return inspectAll()
    })
  }
  const unlock = () => reclaimOwnerLock(root, '.journal-lock', true)
  return { ...withMutableState(journal), verify: inspectAll, sync, unlock }
}
