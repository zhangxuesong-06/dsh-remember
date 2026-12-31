export { loadConfig, resolvePaths, workspaceInfo } from './config.mjs'
export { discoverSources, registerAgent } from './ledger/sources.mjs'
export { readByRef, readIncremental, normalizeRecord, parseRef, refOf } from './ledger/reader.mjs'
export { openLibraryDb, ensureSchema, withTransaction } from './catalog/db.mjs'
export { normalizeAnchor, extractAnchorsFromText, extractAnchorsFromTool, expandCardAnchors } from './catalog/anchors.mjs'
export {
  stableCardId, archiveCard, getCard, upsertDerivedCard, recordCardOpened,
  recordCardDemoted, flushPendingFeedback, replayCardsLog,
} from './catalog/cards.mjs'
export { bootstrapLibrary, syncSources } from './catalog/sync.mjs'
export { runIngestTree } from './trees/ingest-tree.mjs'
export { renderCallSlip } from './trees/call-slip.mjs'
export { computeUtility, evaluateInjection } from './trees/inject-tree.mjs'
export { handleHookEvent } from './hook-core.mjs'
export { createMcpHandler } from './mcp-server.mjs'
export { LIBRARY_TOOLS } from './mcp-tools.mjs'
