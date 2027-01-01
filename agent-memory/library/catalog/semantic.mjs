import { canReadCard, cardFilter } from './cards.mjs'
import { withTransaction } from './db.mjs'

const BATCH_SIZE = 16
const eligible = cardFilter({ allWorkspaces: true, statuses: ['active', 'draft', 'demoted'] })

async function localModel(directory) {
  const { loadLocalModel } = await import('../../dashboard/semantic/model.mjs')
  return loadLocalModel(directory)
}

function cardText(row) {
  const conditions = row.conditions ?? JSON.parse(row.conditions_json)
  return [row.title, row.summary, row.action_hint, ...conditions].filter(Boolean).join('\n')
}

function unitVector(values, dimension) {
  if (values?.length !== dimension) return null
  const vector = Float32Array.from(values)
  let squared = 0
  for (const value of vector) squared += value * value
  if (!Number.isFinite(squared) || !squared) return null
  const norm = Math.sqrt(squared)
  for (let i = 0; i < dimension; i++) vector[i] /= norm
  return vector
}

function cachedVector(blob, dimension) {
  if (!(blob instanceof Uint8Array) || blob.byteLength !== dimension * 4) return null
  return unitVector(new Float32Array(blob.buffer, blob.byteOffset, dimension), dimension)
}

function similarity(a, b) {
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return Math.min(1, dot)
}

// The caller supplies only cards visible to this request. A channel never caches grants or hits.
export function createSemanticChannel({ modelDir, loadModel = localModel } = {}) {
  let loading
  let enabled = false

  async function run(db, rows, query) {
    const scores = new Map()
    let indexed = 0
    if (!modelDir?.trim() || !rows.length) return { indexed, scores }
    try {
      loading ??= Promise.resolve().then(() => loadModel(modelDir)).catch(error => {
        loading = null
        throw error
      })
      const model = await loading
      const { fingerprint, dimension, threshold = 0.78 } = model
      if (!fingerprint || !Number.isSafeInteger(dimension) || dimension <= 0 || !Number.isFinite(threshold)) {
        throw new Error('Invalid local embedding model')
      }
      const target = query ? unitVector((await model.embed([query]))[0], dimension) : null
      if (query && !target) throw new Error('Invalid query embedding')
      function score(id, vector) {
        if (!target) return
        const cosine = similarity(target, vector)
        if (cosine >= threshold) scores.set(id, cosine)
      }

      // updated_ts is the card revision, not the wall time of inference. A replacement
      // or a stale source detected while awaiting the model must not publish a vector.
      const read = db.prepare(`SELECT vector_blob FROM card_vectors v JOIN cards c ON c.id=v.card_id
        WHERE c.id=? AND c.updated_ts=? AND v.updated_ts=c.updated_ts AND model_fp=? AND dim=?
          AND ${eligible.where}`)
      const save = db.prepare(`INSERT OR REPLACE INTO card_vectors(card_id,model_fp,dim,vector_blob,updated_ts)
        SELECT c.id,?,?,?,c.updated_ts FROM cards c WHERE c.id=? AND c.updated_ts=? AND ${eligible.where}`)
      for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
        const misses = []
        for (const row of rows.slice(offset, offset + BATCH_SIZE)) {
          const cached = read.get(row.id, row.updated_ts, fingerprint, dimension, ...eligible.args)
          const vector = cachedVector(cached?.vector_blob, dimension)
          if (vector) score(row.id, vector)
          else misses.push(row)
        }
        if (!misses.length) continue
        const output = await model.embed(misses.map(cardText))
        const vectors = misses.map((_, i) => unitVector(output[i], dimension))
        if (vectors.includes(null)) throw new Error('Invalid card embedding')
        // Never hold the SQLite writer lock across asynchronous CPU inference.
        withTransaction(db, () => {
          for (const [i, row] of misses.entries()) {
            const written = save.run(fingerprint, dimension, vectors[i], row.id, row.updated_ts, ...eligible.args)
            if (written.changes) {
              indexed++
              score(row.id, vectors[i])
            }
          }
        })
      }
      enabled = true
    } catch {
      // Optional model/runtime failures must leave ordinary SQLite recall and archive usable.
      enabled = false
      scores.clear()
    }
    return { indexed, scores }
  }

  return {
    get enabled() { return enabled },
    async index(db, rows) { return (await run(db, rows)).indexed },
    async rank(db, query, rows) { return (await run(db, rows, query)).scores },
  }
}

export function semanticRows(db, filters) {
  const { where, args } = cardFilter(filters)
  const rows = db.prepare(`SELECT c.id,c.title,c.summary,c.action_hint,c.conditions_json,c.updated_ts,
    c.source,c.evidence_json FROM cards c WHERE ${where} ORDER BY c.id`).all(...args)
  return rows.filter(row => canReadCard(db, row, filters.dshStores))
}

export async function vectorizeCards(db, opts = {}) {
  const modelDir = opts.modelDir ?? (opts.env ?? process.env).AGENT_MEMORY_ONNX_MODEL_DIR
  if (!modelDir?.trim()) return { enabled: false, indexed: 0 }
  const channel = createSemanticChannel({ modelDir, loadModel: opts.loadModel })
  const visible = semanticRows(db, { allWorkspaces: true, statuses: ['active', 'draft', 'demoted'], dshStores: opts.dshStores })
  const indexed = await channel.index(db, visible)
  return { enabled: channel.enabled, indexed }
}
