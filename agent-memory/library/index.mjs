import { resolvePaths } from './config.mjs'
import { openLibraryDb } from './catalog/db.mjs'
import { refreshShelves } from './catalog/shelves.mjs'
import { bootstrapLibrary as bootstrapCatalog } from './catalog/sync.mjs'

export { loadConfig, workspaceInfo } from './config.mjs'
export { resolvePaths, openLibraryDb, refreshShelves }
export { discoverSources, registerAgent } from './ledger/sources.mjs'
export { readByRef, readIncremental, normalizeRecord, parseRef, refOf } from './ledger/reader.mjs'
export { ensureSchema, withTransaction } from './catalog/db.mjs'
export { normalizeAnchor, extractAnchorsFromText, extractAnchorsFromTool, expandCardAnchors } from './catalog/anchors.mjs'
export {
  stableCardId, archiveCard, getCard, upsertDerivedCard, recordCardOpened,
  recordCardDemoted, flushPendingFeedback, replayCardsLog,
} from './catalog/cards.mjs'
export { syncSources } from './catalog/sync.mjs'
export { listShelves } from './catalog/shelves.mjs'
export { runIngestTree } from './trees/ingest-tree.mjs'
export { renderCallSlip } from './trees/call-slip.mjs'
export { computeUtility, evaluateInjection } from './trees/inject-tree.mjs'
export { handleHookEvent } from './hook-core.mjs'
export { createMcpHandler } from './mcp-server.mjs'
export { LIBRARY_TOOLS } from './mcp-tools.mjs'

// Preserve the synchronous bootstrap API. Only the explicit offline batch loads vectors.
export function bootstrapLibrary(opts = {}) {
  const totals = bootstrapCatalog(opts)
  using db = openLibraryDb(resolvePaths(opts).dbPath)
  refreshShelves(db, { force: true })
  return totals
}

export async function vectorizeCards(db, opts) {
  const semantic = await import('./catalog/semantic.mjs')
  return semantic.vectorizeCards(db, opts)
}

if (import.meta.main && process.argv.length === 3 && process.argv[2] === '--bootstrap') {
  const totals = bootstrapLibrary()
  using db = openLibraryDb(resolvePaths().dbPath)
  const shelves = db.prepare('SELECT count(*) AS n FROM shelves').get().n
  const vectors = await vectorizeCards(db)
  console.log(JSON.stringify({ ...totals, shelves, vectors }))
}
