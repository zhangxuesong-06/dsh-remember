import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { HOME, SESSIONS_DIR, personalWorkspace, workspaceDir } from './config.mjs'
import { archivedSessionIds, backfill } from './backfill.mjs'
import { compactQuotes, compactLimit, createTextSearch } from './mem-recall.mjs'
import { dayOf } from './assemble.mjs'
import { listWorkspaceSessions } from './session-file.mjs'
import { search, traceHits } from './retrieve.mjs'
import { Ledger } from './store.mjs'
import { isSubagent } from './subagent.mjs'
import { tokenize } from './tokenize.mjs'

const marker = 'personal-workspace.json'
const refOf = ({ ledger, id }) => `dsh:${basename(ledger.dir)}:${id + 1}`

// Persist the cwd of ordinary ledgers even when no native session file survives.
export function registerPersonalWorkspace(ledger, cwd) {
  try { writeFileSync(join(ledger.dir, marker), JSON.stringify(cwd), { flag: 'wx' }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
}

export function personalMemory(active) {
  const checked = new Map()
  const readable = new Map()
  let historyPolicy

  function directories(cfg) {
    const dirs = new Set()
    const add = cwd => { if (personalWorkspace(cfg, cwd)) dirs.add(workspaceDir(cwd)) }
    for (const cwd of cfg.workspaces) add(cwd)
    for (const entry of readdirSync(HOME, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        const dir = join(HOME, entry.name)
        const cwd = JSON.parse(readFileSync(join(dir, marker), 'utf8'))
        if (typeof cwd === 'string' && workspaceDir(cwd) === dir) add(cwd)
      } catch {}
    }
    return dirs
  }

  function readLedger(dir, cfg) {
    try {
      const open = active.get(dir)
      if (open) {
        open.refresh()
        return open
      }
      const stat = statSync(join(dir, 'stream.jsonl'))
      const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      let cached = readable.get(dir)
      if (cached?.version !== version) {
        cached?.ledger.close()
        const ledger = new Ledger(dir, { meetingGapMs: cfg.meetingGapMs }).open({ readOnly: true })
        cached = { version, ledger }
        readable.set(dir, cached)
      }
      return cached.ledger
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return null
    }
  }

  function ledgers(cfg) {
    const dirs = directories(cfg)
    for (const [dir, cached] of readable) {
      if (dirs.has(dir) && !active.has(dir)) continue
      cached.ledger.close()
      readable.delete(dir)
    }
    return [...dirs].map(dir => readLedger(dir, cfg)).filter(Boolean)
  }

  function syncHistory(cfg, archived) {
    if (!cfg.backfillOnMount) return
    const policy = JSON.stringify([cfg.lines, cfg.backfillSubagents, [...archived].sort()])
    if (policy !== historyPolicy) {
      checked.clear()
      historyPolicy = policy
    }
    const sessions = listWorkspaceSessions(SESSIONS_DIR, undefined, {
      seen: checked,
      allow: header => personalWorkspace(cfg, header.cwd)
        && (cfg.backfillSubagents !== false || !isSubagent(header))
        && !archived.has(header.id) && !archived.has(header.parentSession),
    })
    const groups = new Map()
    for (const session of sessions) {
      const cwd = session.header.cwd
      if (!groups.has(cwd)) groups.set(cwd, [])
      groups.get(cwd).push(session)
    }
    for (const [cwd, pending] of groups) {
      const dir = workspaceDir(cwd)
      const existing = active.get(dir)
      const ledger = existing || new Ledger(dir, { meetingGapMs: cfg.meetingGapMs }).open()
      try {
        ledger.refresh()
        ledger.withAppendStream(writer => backfill(ledger, cwd, cfg, null, {
          sessions: pending, reconcile: true, skip: archived, writer,
        }))
        registerPersonalWorkspace(ledger, cwd)
        for (const session of pending) checked.set(session.path, session.version)
      } finally { if (!existing) ledger.close() }
    }
  }

  const visible = (row, archived) => row && !archived.has(row.sid) && !archived.has(row.parentSession)
  const archives = cfg => cfg.includeArchived ? new Set() : archivedSessionIds()
  return {
    recall(cfg, args) {
      const query = args.query.trim()
      const archived = archives(cfg)
      syncHistory(cfg, archived)
      const sources = ledgers(cfg)
      const filter = row => visible(row, archived) && (!args.when || dayOf(row.ts) === args.when)
      let hits
      if (args.passage) {
        const records = sources.flatMap(ledger => ledger.docs.flatMap((row, id) => filter(row) && ['he', 'me'].includes(row.who)
          ? [{ ledger, id, who: row.who, ts: row.ts, text: ledger.fullText(id) }] : []))
        hits = createTextSearch(records, { tokenize, passages: true })(query, { n: compactLimit() })
      } else {
        hits = sources.flatMap(ledger => search(ledger, query, { filter, includeActs: false, limit: compactLimit(), recency: cfg.recency })
          .map(hit => ({ ...hit, ledger })))
          .sort((a, b) => b.score - a.score)
          .slice(0, compactLimit())
          .map(hit => ({ ...hit, text: hit.ledger.fullText(hit.id) }))
      }
      return compactQuotes(hits, query, { refOf, tokenize })
    },
    trace(cfg, query) {
      const archived = archives(cfg)
      syncHistory(cfg, archived)
      const hits = ledgers(cfg).flatMap(ledger => traceHits(ledger, query, row => visible(row, archived)).hits
        .map(hit => ({ ...hit, ledger, who: hit.forwarded ? 'forwarded' : hit.d.who })))
        .sort((a, b) => b.d.ts - a.d.ts)
      return compactQuotes(hits, query, { refOf, tokenize })
    },
    read(cfg, ref) {
      const match = /^dsh:([^:]+):(\d+)$/.exec(ref)
      if (!match) return null
      const dir = [...directories(cfg)].find(item => basename(item) === match[1])
      const ledger = dir && readLedger(dir, cfg)
      const id = Number(match[2]) - 1
      if (!Number.isSafeInteger(id) || !visible(ledger?.docs[id], archives(cfg))) return null
      return ledger.fullRecord(id, { exact: true })
    },
    close() {
      for (const { ledger } of readable.values()) ledger.close()
      readable.clear()
    },
  }
}
