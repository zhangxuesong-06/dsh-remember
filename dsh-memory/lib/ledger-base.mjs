// DSH and ZCode share the journal format. The adapters choose when to refresh and checkpoint.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { readBytes, sameVersion, sha256, stamp, statID } from './mem-journal-files.mjs'
import { join } from 'node:path'
import { artifactRecords } from './artifact-files.mjs'
import { scan, verifyBlobs } from './evidence.mjs'
import { appendLedgerLine, eachLedgerLine, encodeMark, encodeRecord, INDEX_CHARS, isSpeech, readMarks, recentWindow, speechFingerprint, speechWindow } from './ledger-records.mjs'
import { addPostings } from './mem-recall.mjs'
import { tokenize } from './tokenize.mjs'
import { episodeAnnotation, episodeLimits, episodeTraces, segmentEpisodes } from './episode-segments.mjs'

const STATE_VERSION = 6

// Live relays used a line prefix, historical imports a session prefix. Both
// carry the same message ID within this ledger. Keep the stored keys intact.
function eventIdentity(row) {
  return row.type === 'user/message' && row.source?.kind === 'relay' && row.source.gid
    ? `relay:${row.source.gid}` : row.eventKey
}

export class LedgerBase {
  constructor(dir, opts, createIntegrity) {
    this.dir = dir
    for (const [key, limit] of Object.entries(episodeLimits)) this[key] = opts[key] ?? limit

    this.streamPath = join(dir, 'stream.jsonl')
    this.statePath = join(dir, 'state.json')
    this.marksPath = join(dir, 'marks.jsonl')
    // 序号账本单独放：它是「事实」不是缓存。
    // 混在 state.json 里的话，索引一作废、序号也跟着忘，回填就会把旧会话重倒一遍。
    this.seqsPath = join(dir, 'seqs.json')
    this.integrity = createIntegrity(dir, ['stream.jsonl', 'marks.jsonl'])
    this._eventKeys = new Set()
    this._postings = null

    this.docs = []            // 按行号索引
    this.episodes = []
    this.marks = []
    this.meta = {}            // 别处要持久化的小东西（比如冻结下来的身份锚）
    this.seqs = {}            // sid -> 已收到最大的事件序号（实时收的和回填的去重）
    this._recent = new Map()  // 内容指纹 -> 时间（换插件、重开、多个实例抢写时兜底去重）
    this.bytes = 0
    this._fd = null
    this._dirty = false
  }

  _open(readOnly = false) {
    if (!readOnly) {
      mkdirSync(this.dir, { recursive: true })
      if (!existsSync(this.streamPath)) closeSync(openSync(this.streamPath, 'a'))
    }
    this.marks = readMarks(this.marksPath)

    let state = null
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8'))
      if (raw && raw.v === STATE_VERSION) state = raw
    } catch {}

    // 分段缓存过期时仍要保留身份锚和已接收的事件序号。
    if (state?.meta) this.meta = state.meta
    this._loadSeqs(state)

    const buffer = this._scanStream()
    const onDisk = buffer.length
    // ZCode 每次重开只延长已核验的前缀，复用本次扫描读到的字节。
    const unchangedSize = state?.streamBytes === onDisk
    const cached = Array.isArray(state?.episodes) ? state.episodes : null
    let reusable = cached && unchangedSize && state.streamStamp?.identity === statID(this._stream)
      && sameVersion(this._stream, state.streamStamp)
    if (this.workspaceEpisodes && buffer.at(-1) === 10) {
      const rules = Object.keys(episodeLimits).map(key => this[key])
      const seal = bytes => JSON.stringify([sha256(bytes), ...rules])
      if (cached && state.segmentSeal) {
        const size = state.streamBytes
        reusable = Number.isSafeInteger(size) && size > 0 && size <= onDisk && buffer[size - 1] === 10
          && state.segmentSeal === seal(buffer.subarray(0, size))
      }
      this._segmentSeal = reusable && unchangedSize ? state.segmentSeal : seal(buffer)
    }
    this.episodes = reusable ? cached : []
    if (!reusable || !unchangedSize) this.seal(true, true)
    return this
  }

  _loadSeqs(state) {
    this.seqs = {}
    try {
      const j = JSON.parse(readFileSync(this.seqsPath, 'utf8'))
      if (j && typeof j === 'object') this.seqs = j
    } catch {}
    if (!Object.keys(this.seqs).length && state && state.seqs) this.seqs = state.seqs
  }

  _saveSeqs() {
    return this.integrity.locked(() => this._mergeSeqs())
  }

  _mergeSeqs() {
    const tmp = this.seqsPath + '.tmp'
    try {
      // 和盘上已有的合并（每个 sid 取大的），不要整份覆盖。
      // 换文件、两个实例并行、或者一边回填一边实时写的时候，各自只知道见过的那几个 sid；
      // 直接覆盖会把别人记的序号抹掉，下一轮回填就整段重倒——这正是 seqs 单独成文件要防的事。
      let disk = {}
      try { disk = JSON.parse(readFileSync(this.seqsPath, 'utf8')) || {} } catch {}
      for (const [sid, seq] of Object.entries(this.seqs)) {
        if (typeof seq === 'number' && !(typeof disk[sid] === 'number' && disk[sid] >= seq)) disk[sid] = seq
      }
      this.seqs = disk
      writeFileSync(tmp, JSON.stringify(this.seqs), 'utf8')
      renameSync(tmp, this.seqsPath)
    } catch {}
  }

  _scanStream() {
    this._segmentSeal = undefined
    this._stream = statSync(this.streamPath)
    this.docs = []
    this._eventKeys.clear()
    this._recent.clear()
    this._postings = null
    this._primed = false
    this._docLen = null
    const buf = readFileSync(this.streamPath)
    this._indexBuffer(buf)
    // 拿流尾巴把「最近说过什么」预热一遍：
    // 插件重装那一刻会有两个实例并行，新实例如果从空的去重表开始，
    // 它一开库就把旧会话重倒一遍，于是同一句话进两次。
    const tail = Math.max(0, this.docs.length - 300)
    for (let i = tail; i < this.docs.length; i++) {
      const d = this.docs[i]
      if (d?.text && isSpeech(d.who)) this._recent.set(speechFingerprint(d.who, d.sid, d.text), Date.now())
    }
    return buf
  }

  _indexBuffer(buffer, start = 0) {
    // Keep physical slots across full and incremental reads. Retry unfinished bytes.
    let added = 0
    this.bytes = start + eachLedgerLine(buffer, (record, _index, offset, bytes) => {
      if (record && typeof record === 'object' && !Array.isArray(record)) {
        this._indexDoc(record, start + offset, bytes)
        added++
      } else this.docs.push(null)
    })
    return added
  }

  _indexDoc(d, off, bytes) {
    const event = eventIdentity(d)
    if (event) this._eventKeys.add(event)
    const id = this.docs.length
    const text = String(d.text || '').slice(0, INDEX_CHARS)
    const doc = {
      who: d.who || null, ts: d.ts || 0, sid: d.sid || null,
      turn: d.turn ?? null, tool: d.tool || null, text, off, bytes, type: d.type || null,
      id: d.id || null, eventKey: d.eventKey || null, messageID: d.messageID || null,
      turnID: d.turnID || null, hash: d.hash || null, evidence: d.evidence || null,
      versions: d.versions || null, status: d.status || null, artifact: !!d.artifact,
    }
    if (this.workspaceEpisodes) {
      doc.ws = d.ws || null
      doc.wsName = d.wsName || null
    } else doc.parentSession = d.source?.parentSession || null
    this.docs.push(doc)
    if (this._postings) this._indexTerms(id, text)
    return id
  }

  // A persistent ledger pays for the full index only on repeated use.
  primingPostings() {
    if (this._primed || this._postings) return this.postings
    this._primed = true
    return null
  }

  get postings() {
    if (!this._postings) {
      this._postings = new Map()
      this._docLen = []
      this._totalLen = 0
      this.docs.forEach((doc, id) => { if (doc) this._indexTerms(id, doc.text) })
    }
    return this._postings
  }

  get docLen() { return this._docLen ?? (this.postings && this._docLen) }
  get totalLen() { return this.postings && this._totalLen }

  _indexTerms(id, text) {
    const length = addPostings(this._postings, id, tokenize(text)) || 1
    this._docLen[id] = length
    this._totalLen += length
  }

  _reindex() {
    if (this._fd !== null) { closeSync(this._fd); this._fd = null }
    this._scanStream()
    this.episodes = []
    this.seal(true)
  }

  refresh(allowTail = false) {
    const stat = statSync(this.streamPath)
    const saved = stamp(this._stream)
    const reusable = stat.size === this.bytes
      ? sameVersion(stat, saved)
      : allowTail && stat.size > this.bytes
    if (!reusable || statID(stat) !== saved.identity) this._reindex()
    return stat
  }

  append(rec, opts = {}) {
    const text = String(rec.text || '')
    if (!text) return -1
    return this.integrity.locked(() => this._append(rec, text, opts))
  }

  _append(rec, text, opts) {
    const current = this.refresh()
    const event = eventIdentity(rec)
    if (event && this._eventKeys.has(event)) return -1

    // Only speech may be a duplicate. Repeated tool actions are separate evidence.
    let fp
    if (opts.dedupe !== false && !event && isSpeech(rec.who)) {
      fp = speechFingerprint(rec.who, rec.sid, text)
      const at = this._recent.get(fp)
      if (at && Date.now() - at < speechWindow(text)) return -1
    }

    const row = encodeRecord(rec, text, { workspace: this.workspaceEpisodes })
    const line = JSON.stringify(row) + '\n'
    const bytes = Buffer.byteLength(line, 'utf8')
    if (current.size !== this.bytes) throw new Error('Incomplete or changing ledger tail')
    this._writeRow(line, opts, current)
    this._stream = statSync(this.streamPath)
    const off = this.bytes
    this.bytes += bytes
    const id = this._indexDoc(row, off, bytes)
    if (fp) this._recent.set(fp, Date.now())
    if (this._recent.size > 4000) {
      const cut = Date.now() - recentWindow
      for (const [key, time] of this._recent) if (time < cut) this._recent.delete(key)
      if (this._recent.size > 6000) this._recent.clear()
    }
    this._checkpointRow(opts, line)
    this._dirty = true
    return id
  }

  fullRecord(id, { exact = false } = {}) {
    const d = this.docs[id]
    if (!d) return null
    try {
      if (this._fd === null) this._fd = openSync(this.streamPath, 'r')
      const buf = readBytes(this._fd, d.off, d.bytes)
      if (buf.length !== d.bytes) return exact ? null : { ...d }
      return JSON.parse(buf.toString('utf8'))
    } catch { return exact ? null : { ...d } }
  }

  fullText(id) {
    const d = this.docs[id]
    if (!d) return ''
    if (d.text.length < INDEX_CHARS) return d.text
    const row = this.fullRecord(id)
    return row ? String(row.text || '') : d.text
  }

  rows() {
    return scan(this.streamPath).rows
  }

  verify() {
    let result
    try { result = this.integrity.verify() } catch (e) {
      result = { ok: false, status: 'BUSY', problems: [{ reason: e.message }], files: {} }
    }
    const rows = this.rows()
    const blobs = verifyBlobs(this.dir, rows)
    const problems = [...result.problems, ...blobs.problems]
    return { ...result, ok: result.ok && !problems.length,
      status: problems.length ? 'BAD' : result.status, problems, blobs: blobs.checked,
      noHash: rows.filter((r) => !r.hash).length }
  }

  sync() {
    return this.integrity.sync()
  }

  health() {
    const s = this.stats()
    const v = this.verify()
    return { ...s, ledger: v.status, problems: v.problems.length, blobs: v.blobs, noHash: v.noHash }
  }

  replay() {
    const rows = this.rows()
    const keys = new Set(rows.map((r) => r.eventKey).filter(Boolean))
    let added = 0
    for (const r of rows) {
      if (r.type !== 'tool/result') continue
      for (const record of artifactRecords(r, {
        fields: { ts: r.ts }, source: { type: 'tool.observation', callID: r.callId, replayed: true },
      })) {
        if (!keys.has(record.eventKey) && this.append(record) >= 0) { added++; keys.add(record.eventKey) }
      }
    }
    return added
  }

  seal(saveNow = false, reopening = false) {
    const byWorkspace = this.workspaceEpisodes === true
    const rescanFrom = this.episodes.length ? this.episodes[this.episodes.length - 1].from : 0
    const kept = this.episodes.slice(0, Math.max(0, this.episodes.length - 1))

    const tail = segmentEpisodes(this.docs, {
      from: rescanFrom, meetingGapMs: this.meetingGapMs, minTurnsPerEpisode: this.minTurnsPerEpisode,
      maxTurnsPerEpisode: this.maxTurnsPerEpisode, maxCharsPerEpisode: this.maxCharsPerEpisode,
      splitWorkspace: byWorkspace, includeWorkspace: byWorkspace, reopening,
    })

    // 只有尾巴那几段要重算统计；已经封好的段原样留下，只重新编号。
    // （以前是把所有段都 _annotate 一遍，每次 turn/end 都要把整条线的原文再扫一次，
    //   会话一长就越来越慢——这是那种平时看不出来、越用越卡的 bug。）
    const annotated = tail.map((e) => this._annotate(e))
    this.episodes = kept.concat(annotated).map((e, i) => (e.id === i ? e : { ...e, id: i }))
    if (saveNow || this._dirty) this.saveState()
    return this.episodes.length
  }

  _annotate(ep) {
    const traces = this.tracesOf(ep)
    return {
      from: ep.from,
      to: ep.to,
      kind: 'episode',
      startTs: ep.startTs,
      endTs: ep.endTs,
      newMeeting: !!ep.newMeeting,
      sid: ep.sid || (this.docs[ep.from] && this.docs[ep.from].sid) || null,
      ...(this.workspaceEpisodes && {
        ws: ep.ws || this.docs[ep.from]?.ws || null,
        wsName: ep.wsName || this.docs[ep.from]?.wsName || null,
      }),
      chars: ep.chars || 0,
      ...episodeAnnotation(traces, ep),
      rehearsals: ep.rehearsals || 0,
      lastHit: ep.lastHit || 0,

    }
  }

  tracesOf(ep, limit = Infinity) {
    return episodeTraces(this.docs, ep, limit)
  }

  episodeAt(docId) {
    let low = 0, high = this.episodes.length - 1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const e = this.episodes[mid]
      if (docId < e.from) high = mid - 1
      else if (docId > e.to) low = mid + 1
      else return e
    }
    return null
  }

  mark({ key, text, weight = 1 }) {
    const body = String(text || '')
    const rec = encodeMark(key, body, weight)
    const line = JSON.stringify(rec) + '\n'
    this.integrity.locked(() => {
      appendLedgerLine(this.marksPath, line)
      this.marks.push(rec)
      try { this.integrity.record('marks.jsonl', line) } catch (e) { this._lastIntegrityError = e && e.message }
    })
    this.saveState()
    return rec
  }

  facts() {
    const byKey = new Map()
    const loose = []
    for (const m of this.marks) {
      if (!m.key) { loose.push(m); continue }
      const prev = byKey.get(m.key)
      byKey.set(m.key, { ...m, supersedes: prev ? prev.text : null })
    }
    return [...byKey.values(), ...loose]
  }

  seenSeq(sid, seq) {
    if (typeof seq !== 'number') return false
    const prev = this.seqs[sid]
    return typeof prev === 'number' && seq <= prev
  }

  _saveState(tmp) {
    if (this._dirty) this._segmentSeal = undefined
    const payload = {
      v: STATE_VERSION,
      savedAt: Date.now(),
      streamBytes: this.bytes,
      streamStamp: stamp(this._stream),
      segmentSeal: this._segmentSeal,
      episodes: this.episodes,
      meta: this.meta,
      seqs: this.seqs,
      marks: this.marks.length,
    }
    try {
      writeFileSync(tmp, JSON.stringify(payload), 'utf8')
      renameSync(tmp, this.statePath)
      this._dirty = false
    } catch (e) {
      this._lastSaveError = e && e.message
    }
    if (this._seqsDirty) { this._saveSeqs(); this._seqsDirty = false }
  }

  noteSeq(sid, seq) {
    if (typeof seq !== 'number') return
    const prev = this.seqs[sid]
    if (typeof prev !== 'number' || seq > prev) {
      this.seqs[sid] = seq
      this._seqsDirty = true
      // 每 20 条刷一次盘：这个文件很小，但「忘了序号」的代价是把旧会话重倒一遍
      this._seqsN = (this._seqsN || 0) + 1
      if (this._seqsN % 20 === 0) this._saveSeqs()
    }
  }

  stats({ includeTerms = true } = {}) {
    let traces = 0
    let acts = 0
    for (const d of this.docs) {
      if (!d) continue
      if (d.who === 'he' || d.who === 'me') traces += 1
      else if (d.who === 'act') acts += 1
    }
    return {
      dir: this.dir,
      bytes: this.bytes,
      docs: this.docs.length,
      traces,
      acts,
      episodes: this.episodes.length,
      terms: includeTerms ? this.postings.size : undefined,
      marks: this.marks.length,
    }
  }

  close() {
    if (this._seqsDirty) { this._saveSeqs(); this._seqsDirty = false }
    if (this._fd !== null) { try { closeSync(this._fd) } catch {}; this._fd = null }
  }
}
