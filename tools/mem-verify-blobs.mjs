import { readBlob } from './mem-artifacts.mjs'

export function verifyBlobs(root, rows) {
  const hashes = new Set()
  const visit = (value) => {
    if (!value || typeof value !== 'object') return
    if (typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)) hashes.add(value.sha256)
    for (const v of Object.values(value)) if (typeof v === 'object') visit(v)
  }
  for (const row of rows) {
    if (row?.source?.type === 'codex.hook' && row.source.hook === 'PostToolUse') {
      // The host's raw tool arguments can contain checksums unrelated to the ledger.
      const { input, ...record } = row
      visit(record)
    } else visit(row)
  }
  const problems = []
  for (const hash of hashes) {
    try { readBlob(root, hash) } catch (error) { problems.push({ blob: hash, reason: error.message }) }
  }
  return { checked: hashes.size, problems }
}
