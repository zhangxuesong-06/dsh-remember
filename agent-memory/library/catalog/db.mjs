import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_cursors (
  store_key     TEXT PRIMARY KEY,
  file_path     TEXT NOT NULL,
  file_identity TEXT NOT NULL,
  byte_offset   INTEGER NOT NULL DEFAULT 0,
  line_count    INTEGER NOT NULL DEFAULT 0,
  prefix_sha256 TEXT NOT NULL DEFAULT '',
  updated_ts    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS l0_chunks (
  ref           TEXT PRIMARY KEY,
  store_key     TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL,
  workspace     TEXT NOT NULL DEFAULT '',
  ws_hash       TEXT NOT NULL DEFAULT '',
  ws_name       TEXT NOT NULL DEFAULT '',
  sid           TEXT,
  turn_key      TEXT,
  who           TEXT NOT NULL,
  kind          TEXT NOT NULL,
  ts            INTEGER NOT NULL DEFAULT 0,
  text          TEXT NOT NULL,
  meta_json     TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_l0_sid_ts ON l0_chunks(sid, ts);
CREATE INDEX IF NOT EXISTS idx_l0_ws_ts  ON l0_chunks(ws_hash, ts DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS l0_fts USING fts5(
  ref UNINDEXED,
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS shelves (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  top_anchors   TEXT NOT NULL DEFAULT '[]',
  card_count    INTEGER NOT NULL DEFAULT 0,
  updated_ts    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('playbook','dead_end','decision','open_thread')),
  status          TEXT NOT NULL CHECK (status IN ('draft','active','demoted','superseded','archived')),
  origin          TEXT NOT NULL CHECK (origin IN ('agent_archived','rule_extracted','cold_start')),
  scope           TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace','global')),
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL,
  action_hint     TEXT NOT NULL DEFAULT '',
  conditions_json TEXT NOT NULL DEFAULT '[]',
  exclusions_json TEXT NOT NULL DEFAULT '[]',
  evidence_json   TEXT NOT NULL,
  shelf_id        TEXT REFERENCES shelves(id) ON DELETE SET NULL,
  superseded_by   TEXT REFERENCES cards(id) ON DELETE SET NULL,
  ws_hash         TEXT NOT NULL DEFAULT '',
  ws_name         TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT '',
  pinned          INTEGER NOT NULL DEFAULT 0,
  confidence      REAL NOT NULL DEFAULT 0.8,
  injected_count  INTEGER NOT NULL DEFAULT 0,
  opened_count    INTEGER NOT NULL DEFAULT 0,
  dismissed_count INTEGER NOT NULL DEFAULT 0,
  created_ts      INTEGER NOT NULL,
  updated_ts      INTEGER NOT NULL,
  pending_event   TEXT,
  last_used_ts    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cards_status_kind ON cards(status, kind);
CREATE INDEX IF NOT EXISTS idx_cards_scope_ws    ON cards(scope, ws_hash, ws_name);
CREATE INDEX IF NOT EXISTS idx_cards_shelf       ON cards(shelf_id);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  card_id UNINDEXED,
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS card_anchors (
  anchor_type TEXT NOT NULL CHECK (anchor_type IN ('file','basename','dir','symbol','cmd','error')),
  anchor_key  TEXT NOT NULL,
  card_id     TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  weight      REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (anchor_type, anchor_key, card_id)
);
CREATE INDEX IF NOT EXISTS idx_anchors_lookup ON card_anchors(anchor_type, anchor_key);

CREATE TABLE IF NOT EXISTS card_vectors (
  card_id     TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  model_fp    TEXT NOT NULL,
  dim         INTEGER NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_ts  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS injection_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('shadow','auto')),
  adapter     TEXT NOT NULL,
  sid         TEXT NOT NULL,
  turn_key    TEXT NOT NULL DEFAULT '',
  trigger     TEXT NOT NULL CHECK (trigger IN ('T1_prompt','T2_read','T3_pre_action','T3_failure')),
  card_id     TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  hit_channel TEXT NOT NULL,
  hit_key     TEXT NOT NULL DEFAULT '',
  score       REAL NOT NULL,
  opened      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_inj_sid_card ON injection_log(sid, card_id);
CREATE INDEX IF NOT EXISTS idx_inj_ts       ON injection_log(ts DESC);

CREATE INDEX IF NOT EXISTS idx_l0_store ON l0_chunks(store_key);
CREATE INDEX IF NOT EXISTS idx_l0_session ON l0_chunks(source, sid, ws_name, ts);
CREATE INDEX IF NOT EXISTS idx_anchors_card ON card_anchors(card_id);
CREATE INDEX IF NOT EXISTS idx_pending ON cards(id) WHERE pending_event IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inj_turn ON injection_log(adapter, sid, turn_key);
CREATE INDEX IF NOT EXISTS idx_inj_card ON injection_log(card_id, id DESC);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hook_sessions (
  adapter TEXT, sid TEXT, turn_key TEXT NOT NULL, after_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (adapter, sid)
);
CREATE TABLE IF NOT EXISTS evaluated (
  adapter TEXT, sid TEXT, trigger TEXT, hit_key TEXT, ts INTEGER NOT NULL,
  PRIMARY KEY (adapter, sid, trigger, hit_key)
);
CREATE INDEX IF NOT EXISTS idx_evaluated_ts ON evaluated(ts);
PRAGMA user_version = 1;
`

const PROJECTION = `
CREATE TABLE IF NOT EXISTS card_events (
  event_id TEXT PRIMARY KEY, dedupe_key TEXT UNIQUE, ref TEXT NOT NULL,
  card_id TEXT NOT NULL, op TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS source_fragments (
  store_key TEXT PRIMARY KEY, size INTEGER NOT NULL, bytes BLOB NOT NULL
);
PRAGMA user_version = 2;
`

// Check the nearest existing ancestor before creating directories. Checking only
// the final path would already have made changes through a redirected parent.
export function verifyPath(file) {
  let current = path.resolve(file)
  while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
    const parent = path.dirname(current)
    if (parent === current) throw new Error('Missing root for library path')
    current = parent
  }
  if (path.relative(current, fs.realpathSync.native(current)) !== '') {
    throw new Error('Redirected library path: ' + current)
  }
}

export function openLibraryDb(dbPath, { readOnly = false, profile = 'write', busyTimeoutMs, requireWriter = false } = {}) {
  const timeout = busyTimeoutMs ?? (profile === 'hot' ? 0 : 1500)
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 2147483647) {
    throw new RangeError('Invalid SQLite timeout')
  }
  let walPresent = false
  if (dbPath !== ':memory:') {
    dbPath = path.resolve(dbPath)
    verifyPath(dbPath)
    if (!readOnly && !fs.existsSync(dbPath)) fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = dbPath + suffix
      const stat = fs.lstatSync(sidecar, { throwIfNoEntry: false })
      if (suffix === '-wal') walPresent = Boolean(stat)
      if (stat?.isSymbolicLink()) {
        throw new Error('Redirected library path: ' + sidecar)
      }
    }
  }
  const db = new DatabaseSync(dbPath, { readOnly, timeout })
  try {
    db.exec('PRAGMA foreign_keys = ON')
    if (!readOnly) {
      // SQLite loads the entire schema for the journal pragmas. If another
      // connection has a WAL open, let a nonwaiting hook detect contention
      // first. The hook still takes its own atomic transaction after setup.
      if (requireWriter && timeout === 0 && walPresent) db.exec('BEGIN IMMEDIATE; ROLLBACK')
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
      ensureSchema(db)
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function ensureSchema(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get()
  if (version > 4) throw new Error('Unsupported library schema version ' + version)
  if (version === 4) return
  withTransaction(db, () => {
    // A competing opener may have completed the migration while we waited.
    const current = db.prepare('PRAGMA user_version').get().user_version
    if (!current) db.exec(SCHEMA)
    if (current < 2) db.exec(PROJECTION)
    if (current < 3) db.exec(`
      ALTER TABLE hook_sessions ADD COLUMN blocked_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE l0_chunks ADD COLUMN digest TEXT NOT NULL DEFAULT '';
      CREATE TABLE card_evidence (
        card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
        ref TEXT NOT NULL, digest TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (card_id, ref)
      );
      CREATE INDEX idx_evidence_ref ON card_evidence(ref);
      CREATE INDEX idx_stale_evidence ON card_evidence(card_id) WHERE stale=1;
      CREATE INDEX idx_cards_exclusions ON cards(id) WHERE status='active' AND exclusions_json!='[]';
      PRAGMA user_version = 3;
    `)
    if (current < 4) db.exec(`
      CREATE TABLE rebuilds (store_key TEXT PRIMARY KEY, through_rowid INTEGER NOT NULL);
      CREATE VIEW current_chunks AS SELECT l.rowid AS rowid, l.* FROM l0_chunks l
        WHERE NOT EXISTS (SELECT 1 FROM rebuilds r
          WHERE r.store_key=l.store_key AND l.rowid<=r.through_rowid);
      CREATE INDEX idx_superseded_by ON cards(superseded_by);
      CREATE TRIGGER retire_chunk AFTER DELETE ON l0_chunks BEGIN
        DELETE FROM l0_fts WHERE rowid=old.rowid;
      END;
      CREATE TRIGGER retire_card AFTER DELETE ON cards BEGIN
        DELETE FROM cards_fts WHERE rowid=old.rowid;
      END;
      PRAGMA user_version = 4;
    `)
  })
}

// Synchronous by design. An inner mutation participates in the same commit.
export function withTransaction(db, fn) {
  if (db.isTransaction) return fn()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    if (result?.then) throw new TypeError('A SQLite transaction must be synchronous')
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
