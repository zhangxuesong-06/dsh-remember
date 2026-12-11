import { verifyBlobs as verify } from './mem-artifacts.mjs'

export function verifyBlobs(root, rows) {
  return verify(root, recordsWithEvidence(rows))
}

function* recordsWithEvidence(rows) {
  for (const row of rows) {
    if (row?.source?.type === 'codex.hook' && row.source.hook === 'PostToolUse') {
      // The host's raw tool arguments can contain checksums unrelated to the ledger.
      const { input, ...record } = row
      yield record
    } else yield row
  }
}
