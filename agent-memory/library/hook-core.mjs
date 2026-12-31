import { randomUUID } from 'node:crypto'
import { loadConfig, resolvePaths } from './config.mjs'
import { openLibraryDb, withTransaction } from './catalog/db.mjs'
import { flushPendingFeedback, recordCardDemoted } from './catalog/cards.mjs'
import { syncSources } from './catalog/sync.mjs'
import { evaluateInjection, promptExclusions } from './trees/inject-tree.mjs'

function sessionContext(db, event) {
  const { adapter, sid, eventType } = event
  const session = db.prepare('SELECT * FROM hook_sessions WHERE adapter=? AND sid=?').get(adapter, sid)
  let afterId = session?.after_id ?? 0
  if (eventType === 'compact') {
    afterId = db.prepare('SELECT coalesce(max(id),0) AS id FROM injection_log WHERE adapter=? AND sid=?').get(adapter, sid).id
    db.prepare('DELETE FROM evaluated WHERE adapter=? AND sid=?').run(adapter, sid)
  }
  const reset = eventType === 'prompt' || eventType === 'compact' || eventType === 'stop'
  const turnKey = !reset && !event.turnId ? session?.turn_key ?? '' : String(event.turnId || randomUUID())
  let blocked = JSON.parse(session?.blocked_json ?? '[]')
  if (reset || (event.turnId && turnKey !== session?.turn_key)) {
    blocked = eventType === 'prompt' ? promptExclusions(db, event) : []
    db.prepare(`INSERT OR REPLACE INTO hook_sessions(adapter,sid,turn_key,after_id,blocked_json)
      VALUES(?,?,?,?,?)`).run(adapter, sid, turnKey, afterId, JSON.stringify(blocked))
  }
  return { ...event, turnKey, afterId, blocked }
}

function audit(db, ctx, mode, selected) {
  const { ts, adapter, sid, turnKey } = ctx
  for (const { card, score, channel, hitKey, trigger } of selected) {
    db.prepare(`INSERT INTO injection_log(ts,mode,adapter,sid,turn_key,trigger,card_id,hit_channel,hit_key,score)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ts, mode, adapter, sid, turnKey, trigger, card.id, channel, hitKey, score)
    if (mode === 'auto') {
      db.prepare('UPDATE cards SET injected_count=injected_count+1, last_used_ts=? WHERE id=?').run(ts, card.id)
      if (card.injected_count + 1 >= 5 && card.opened_count === 0 && !card.pinned) {
        recordCardDemoted(db, card.id, { ts, defer: true })
      }
    }
  }
}

function stop(db, ctx, opts, config, paths, deadlineMs) {
  try {
    flushPendingFeedback(db, { ...paths, deadlineMs, lockTimeoutMs: 0, limit: config.stopSyncMaxRows })
  } catch (error) {
    // A busy append lock leaves the event UUID in SQLite for the next Stop.
    if (!/busy/i.test(error.message)) throw error
  }
  db.prepare('DELETE FROM evaluated WHERE ts<?').run(ctx.ts - config.dedupeWindowMs)
  return syncSources(db, { ...opts, config, deadlineMs }).rowsAdded
}

// One immediate transaction covers gating, audit and exposure. A busy writer
// leaves neither a phantom hit nor a remembered evaluation for the next try.
export async function handleHookEvent(event, opts = {}) {
  const started = Date.now()
  const config = { ...loadConfig(opts), ...opts.config }
  const result = { syncedRows: 0, mode: config.mode, injectText: null, matchedCards: [] }
  if (!event?.adapter || !event.sid || (config.mode === 'off' && event.eventType !== 'stop')) return result
  try {
    const paths = resolvePaths(opts)
    using db = openLibraryDb(paths.dbPath, { profile: 'hot', requireWriter: true })
    return withTransaction(db, () => {
      const ctx = sessionContext(db, { ...event, ts: event.ts ?? started })
      if (ctx.eventType === 'stop') {
        const syncedRows = stop(db, ctx, opts, config, paths, started + config.stopSyncBudgetMs)
        return { ...result, syncedRows }
      }
      if (ctx.eventType === 'compact') return result
      const { selected, injectText } = evaluateInjection(db, ctx, { config, record: true })
      audit(db, ctx, config.mode, selected)
      return { ...result, injectText, matchedCards: selected.map(item => item.card.id) }
    })
  } catch (error) {
    opts.onError?.(error)
    return result
  }
}
