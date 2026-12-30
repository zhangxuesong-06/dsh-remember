#!/usr/bin/env node
// self-memory —— 给我自己用的长期记忆（独立实现，不依赖任何外部程序）
//
// 自己的话自己落盘，一个库管全部：
//   流    ~/.workbuddy/mem/stream.jsonl    一条一行，只增不改；每条带 ws（来自哪个工作区）
//   段    按「一次见面 / 一件事」切（换会话 / 隔 2 小时 / 收尾语 / 转场 / 话题漂移 / 14 轮 / 3200 字）
//   线索  每轮最多 3 行「这事你以前碰过」，只给段号和日期
//   锚    醒来时给最近几段 + 出口
//
// 落盘不靠「记得去记」：由 WorkBuddy 的 hook 直接调这个脚本
//   首条有效提示       → 醒来：最近几段 + 怎么翻
//   UserPromptSubmit  → 记下用户这句话；顺手算 0–3 行线索
//   PreToolUse        → 记下「我动了什么手」（只认 Bash/Write/Edit，读文件不当记忆）
//   Stop              → 记下我最后说的那段话
//
// 用法：
//   node mem.mjs stats|episodes [n]|dump [n]
//   node mem.mjs recall <一句话|#段号|YYYY-MM-DD>
//   node mem.mjs trace  <一句话>
//   node mem.mjs remember <要记住的事> [--key 名字]
//   node mem.mjs arrive | prime <一句话> | ws
//   node mem.mjs hook                     ← 给 hook 用，stdin 吃 JSON
// 参数：--ws <工作区子串>  --limit n  --full

import { readFileSync, appendFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { basename, isAbsolute, join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const argv = process.argv.slice(2)
if (argv[0] === 'methods') {
  const { publishedMethodCommand } = await import('./memory-method-recall.mjs')
  console.log(JSON.stringify(publishedMethodCommand(argv.slice(1), { cwd: process.cwd() })))
  process.exit(0)
}
const canonicalHook = argv.length === 1 && argv[0] === 'hook'
const casesEnabled = ['manual', 'auto'].includes(process.env.MEMORY_CASE_RECALL)
let hookInput
if (canonicalHook) {
  try { hookInput = JSON.parse(readStdin()) } catch {}
  if (hookInput?.hook_event_name === 'SessionStart' && hookInput.source !== 'compact') process.exit(0)
  if (hookInput && !['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStop', 'Stop'].includes(hookInput.hook_event_name)) process.exit(0)
}

const [evidence, evidenceFiles, artifacts, records, index, recall, tokens, memoryText, { runBackground }, tests] = await Promise.all([
  import('./mem-evidence.mjs'), import('./evidence-files.mjs'), import('./artifact-files.mjs'),
  import('./ledger-records.mjs'), import('./mem-index.mjs'), import('./mem-recall.mjs'),
  import('./tokenize.mjs'), import('./memory-text.mjs'), import('./background.mjs'),
  canonicalHook && ['PreToolUse', 'PostToolUse'].includes(hookInput?.hook_event_name)
    && casesEnabled ? import('./memory-regression.mjs') : null,
])
const { atomicWrite, createIntegrity, readBlob, snapshot, artifactPaths, sha256, verifyBlobs, resolveRoot } = evidence
const { collectContent, createPendingStore, pendingKey, stringifyToolPayload, toolCallKey, tryPutEvidence } = evidenceFiles
const { artifactRecords, snapshotVersions } = artifacts
const { appendLedgerLine, eachLedgerLine, encodeMark, encodeRecord, INDEX_CHARS, isSpeech, readMarks: readLedgerMarks, speechWindow, tailHasEvent, tailLines } = records
const { buildIndex, appendIndex, promptIndex, indexFresh } = index
const { addPostings, recallFlags } = recall
const { tokenize } = tokens
const { episodeItems, episodeSpeech, localClock, localDay } = memoryText

// 库根走 mem-evidence.resolveRoot：hook、CLI、维护进程共用同一个判断。
const ROOT = resolveRoot()
const STREAM = join(ROOT, 'stream.jsonl')
const MARKS = join(ROOT, 'marks.jsonl')
const PENDING = join(ROOT, 'pending.json')
const CFG_PATH = join(ROOT, 'config.json')
const DIAG = join(ROOT, 'diag.log')
const integrity = createIntegrity(ROOT, ['stream.jsonl', 'marks.jsonl'])
const MEMAINT = join(dirname(fileURLToPath(import.meta.url)), 'mem-maintenance.mjs')
const SELF = fileURLToPath(import.meta.url)
const INDEX_LOCK = join(ROOT, '.index-building')

function maybeIndex() {
  if (indexFresh(ROOT, 24 * 3600e3)) return
  try {
    if (existsSync(INDEX_LOCK)) {
      const age = Date.now() - statSync(INDEX_LOCK).mtimeMs
      if (age < 5 * 60e3) return
      unlinkSync(INDEX_LOCK)
    }
    writeFileSync(INDEX_LOCK, String(process.pid), 'utf8')
    runBackground(process.execPath, [SELF, 'index', 'build'], diag, '索引')
  } catch (e) { diag('索引启动失败：' + e.message) }
}

function maybeMaintenance() {
  if (process.env.WORKBUDDY_DISABLE_MAINTENANCE === '1') return
  runBackground(process.execPath, [MEMAINT, '--due', '--root', ROOT], diag, '维护')
}

const DEFAULT_CFG = {
  enabled: true,
  captureTools: true,
  capChars: { he: 6000, me: 6000, act: 240 },
  primeMax: 3,
  primeMaxDf: 22,
  primeFreshMin: 20,
  arrivalEpisodes: 4,
  recallMaxChars: 2400,
  recency: { t0: 0.25, alpha: 0.8, floor: 0 },
}

function diag(msg) {
  try {
    mkdirSync(ROOT, { recursive: true })
    appendFileSync(DIAG, new Date().toISOString() + '  ' + String(msg) + '\n', 'utf8')
  } catch {}
}

function loadCfg() {
  try {
    const raw = readFileSync(CFG_PATH, 'utf8').replace(/^\uFEFF/, '')
    const o = JSON.parse(raw)
    if (o && typeof o === 'object') {
      return { ...DEFAULT_CFG, ...o, capChars: { ...DEFAULT_CFG.capChars, ...(o.capChars || {}) }, recency: { ...DEFAULT_CFG.recency, ...(o.recency || {}) } }
    }
  } catch {}
  return { ...DEFAULT_CFG }
}
const cfg = loadCfg()

const recency = { ...cfg.recency, floor: cfg.recency.floor ?? 0 }

// 工作区标签：只取最后一段目录名，够认人就行
function wsOf(cwd) {
  const s = String(cwd || '').replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
  return (s.split('\\').filter(Boolean).pop() || 'root').slice(0, 40)
}

// ————————————————————— 写：只追加 —————————————————————

function append(cwd, rec, indexDb) {
  if (!cfg.enabled) return -1
  if (rec.who === 'act' && !cfg.captureTools) return -1
  let text = String(rec.text || '')
  if (!text) return -1
  // 默认不截断。只有配置显式打开 truncate 才按 capChars 截，并留下标记。
  if (cfg.truncate === true) {
    const cap = Number(cfg.capChars[rec.who]) || 6000
    if (cap > 0 && text.length > cap) text = text.slice(0, cap) + '…（截断）'
  }
  try {
    return integrity.locked(() => appendOnce(cwd, rec, text, indexDb))
  } catch (error) {
    diag('写流失败：' + error.message)
    return -1
  }
}

function appendOnce(cwd, rec, text, indexDb) {
  // 来源事件 ID 优先：同一事件重放多少次都只落一条。
  if (rec.eventKey) {
    try { if (tailHasEvent(STREAM, rec.eventKey)) return -1 } catch {}
  }

  // 同一个人十分钟内说了两遍一模一样的话不再记；动手不参与去重。
  // 有 eventKey 时不走内容指纹——不同事件说同样的话是两次经历。
  if (!rec.eventKey && isSpeech(rec.who)) {
    try {
      const tail = tailLines(STREAM, 40)
      const now = Date.now()
      for (const ln of tail) {
        let d
        try { d = JSON.parse(ln) } catch { continue }
        if (d.who !== rec.who || (d.sid || '') !== (rec.sid || '')) continue
        if (String(d.text || '') !== text) continue
        if (now - (Number(d.ts) || 0) < speechWindow(text)) return -1
      }
    } catch {}
  }

  const out = encodeRecord(rec, text, {
    workBuddy: { ws: rec.ws || wsOf(cwd), ...(isAbsolute(cwd) && { workspace: cwd }) },
  })
  const line = JSON.stringify(out) + '\n'
  appendLedgerLine(STREAM, line)
  try { integrity.record('stream.jsonl', line) } catch (error) { diag('检查点更新失败：' + error.message) }
  try { appendIndex(ROOT, out, tokenize, line, indexDb) } catch (error) { diag('索引追加失败：' + error.message) }
  return 0
}

const readMarks = () => readLedgerMarks(MARKS)

function remember(cwd, text, key) {
  const body = String(text || '')
  const rec = encodeMark(key, body, undefined, wsOf(cwd))
  const line = JSON.stringify(rec) + '\n'
  integrity.locked(() => {
    appendLedgerLine(MARKS, line)
    try { integrity.record('marks.jsonl', line) } catch (error) { diag('检查点更新失败：' + error.message) }
  })
  return rec
}

// ————————————————————— 读流、切段 —————————————————————

async function openStore({ quotesOnly = false, withTerms = !quotesOnly, withRecords = false } = {}) {
  let bytes
  try { bytes = readFileSync(STREAM) } catch { return null }

  const docs = []
  const records = []
  const postings = withTerms ? new Map() : null
  const docLen = []
  let totalLen = 0

  const completeBytes = eachLedgerLine(bytes, (rec, i) => {
    if (withRecords) records.push(rec || null)
    if (!rec) {
      docs.push(null)
      if (withTerms) { docLen[i] = 1; totalLen++ }
      return
    }
    const d = {
      i,
      ts: Number(rec.ts) || 0,
      who: rec.who || null,
      ws: rec.ws || null,
      sid: rec.sid || null,
      turn: rec.turn ?? null,
      tool: rec.tool || null,
      type: rec.type || null,
      text: String(rec.text || ''),
    }
    docs.push(d)
    if (!withTerms) return
    docLen[i] = addPostings(postings, i, tokenize(d.text.slice(0, INDEX_CHARS))) || 1
    totalLen += docLen[i]
  })

  if (quotesOnly) return { docs }
  const store = { docs, records, postings, docLen, totalLen, marks: readMarks(), bytes: completeBytes }
  const { episodeAnnotation, episodeTraces, segmentEpisodes } = await import('./episode-segments.mjs')
  store.episodes = segmentEpisodes(docs, { includeWorkspace: true }).map((episode, id) => ({
    ...episode,
    sid: episode.sid || docs[episode.from]?.sid || null,
    ws: episode.ws || docs[episode.from]?.ws || null,
    ...episodeAnnotation(episodeTraces(docs, episode), episode, true),
    id,
  }))
  const byDoc = new Array(docs.length)
  for (const episode of store.episodes) byDoc.fill(episode, episode.from, episode.to + 1)
  store.episodeAt = (id) => byDoc[id] || null
  return store
}

// FTS 按 rank 升序返回，每段第一条就是该段最高分。
function indexedGroups({ rows, episodes }) {
  const byId = new Map(episodes.map(e => [e.id, e]))
  const groups = new Map()
  for (const r of rows) {
    const ep = byId.get(r.episode_id)
    if (ep && !groups.has(ep.id)) groups.set(ep.id, { ep, score: -r.rank })
  }
  return groups.values()
}

// ————————————————————— 排版 —————————————————————

const dayOf = ts => localDay(Number(ts) || 0)
const mdOf = ts => localDay(Number(ts) || 0, false)
const clockOf = ts => localClock(Number(ts) || 0)
const kb = (n) => (n / 1024).toFixed(1) + ' KB'
const whoName = (w) => (w === 'he' ? '用户' : w === 'me' ? '我' : w === 'act' ? '动作' : '元信息')

function squeeze(s, max = 400) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : t.slice(0, max - 40) + ' … ' + t.slice(-30)
}

function renderEpisode(store, ep, opts = {}) {
  const budget = opts.maxChars || cfg.recallMaxChars
  const out = []
  let used = 0
  for (const { id, doc, count, actions } of episodeItems(store.docs, ep)) {
    if (count) { out.push(`　（动作：${actions}）`); continue }
    const line = `〔${mdOf(doc.ts)} ${clockOf(doc.ts)}〕${whoName(doc.who)}（行${id}）：${episodeSpeech(doc.text, opts.full)}`
    if (used + line.length > budget) { out.push('……（后面还有，先说到这）'); break }
    out.push(line)
    used += line.length
  }
  return out.join('\n\n')
}

function arriveBlock(store) {
  const markLines = (store ? store.marks.slice(-3) : []).map((m) => ` · 特意记下：${squeeze(m.text, 90)}`)
  if (!store || !store.episodes.length) {
    if (markLines.length) return ['【记忆】还没有说过的话，只有记下的：', ...markLines].join('\n')
    return `【记忆】库还是空的（${STREAM}）。这次说的话会自己记下来，不用谁提醒。`
  }
  const eps = store.episodes
  const recent = [...eps].sort((a, b) => b.endTs - a.endTs).slice(0, cfg.arrivalEpisodes)
  const says = store.says ?? store.docs.filter((d) => d && (d.who === 'he' || d.who === 'me')).length
  const total = store.episodeCount || eps.length
  const first = store.firstTs ?? Math.min(...eps.map((e) => e.startTs))
  const last = store.lastTs ?? Math.max(...eps.map((e) => e.endTs))
  const lines = recent.map((e) => ` #${e.id} ${mdOf(e.startTs)} ${clockOf(e.startTs)} ${e.turns} 回合${e.ws ? '〔' + e.ws + '〕' : ''} · ${e.title}`)
  return [
    '【记忆·醒来】这份是我自己记的（self-memory），不是别人给的摘要。',
    `${total} 段 / ${says} 句原话 · ${dayOf(first)} → ${dayOf(last)}`,
    '最近：',
    ...lines,
    ...(markLines.length ? ['记下的：', ...markLines] : []),
    '要细节就翻：recall <一句话|#段号> / trace <原话>（按字查，回答"说过没有"）。',
  ].join('\n')
}

function primeBlock(hits) {
  if (!hits.length) return ''
  const lines = hits.map((h) => ` #${h.ep.id} ${mdOf(h.ep.endTs)}${h.ep.ws ? '〔' + h.ep.ws + '〕' : ''} ${h.ep.title}`)
  return ['【记忆·浮上来】这事以前碰过（不是这次对话）：', ...lines, '要原话就 recall #段号。'].join('\n')
}

// ————————————————————— hook 模式 —————————————————————

function readStdin() {
  try { return readFileSync(0, 'utf8') } catch { return '' }
}

function tailTranscript(path) {
  try {
    const lines = tailLines(path, 40)
    for (let i = lines.length - 1; i >= 0; i--) {
      let o
      try { o = JSON.parse(lines[i]) } catch { continue }
      const msg = o.message || o
      if (!msg || (msg.role !== 'assistant' && o.type !== 'assistant')) continue
      const c = msg.content
      if (typeof c === 'string' && c.trim()) return c
      if (Array.isArray(c)) {
        const { text } = collectContent(c)
        if (text) return text
      }
    }
  } catch {}
  return ''
}

// ——— 工具证据：hook 每次都是新进程，前后配对必须落盘 ———

const pending = createPendingStore(ROOT, PENDING, atomicWrite,
  error => diag('写 pending 失败：' + error.message), { legacy: true })

function callIdOf(p) { return p.tool_use_id || p.tool_call_id || p.call_id || null }

function toolFields(p, sid, captureInput = false) {
  const name = String(p.tool_name || p.tool || 'tool')
  const args = p.tool_input || p.tool_args || {}
  const callId = callIdOf(p)
  const raw = captureInput ? stringifyToolPayload(args) : null
  const keyId = toolCallKey(name, raw ?? args, callId)
  return { name, args, raw, callId, keyId, key: pendingKey(sid, keyId), meta: metaFrom(p, args, name) }
}

// ——— 工具归类 ———
// 轻工具（读、查、列目录、待办）的结果只留摘要和小样本，不把整份文件写进证据；
// 出错时照样存完整证据，否则没法查原因。
const LIGHT_TOOLS = new Set([
  'read', 'readfile', 'read_file', 'grep', 'ripgrep', 'glob', 'ls', 'list', 'dir',
  'notebookread', 'websearch', 'todowrite', 'todo_write', 'todord', 'todos',
  'skill', 'memory', 'update_plan', 'search_data', 'get_cell_ranges',
])
const LIGHT_BLOB_MAX = 256 * 1024
const AGENT_TOOL = /^(task|agent|subagent|dispatch_agent|dispatchagent|task_agent|spawn_agent)$/

const normTool = (name) => String(name || '').split(/[.:]/).pop().toLowerCase()
const isLightTool = (name) => LIGHT_TOOLS.has(normTool(name))
const isAgentTool = (name) => AGENT_TOOL.test(normTool(name))
const saveEvidence = (body, label = '证据') => tryPutEvidence(ROOT, body, error => diag(`${label}写入失败：${error.message}`))

// 子智能体 / 专家信息：hook 负载和工具入参两处都可能有，谁都别漏。
// 注意 harness 的负载里常带 agent_type=cli（会话本身的运行方式），那不是子智能体，
// 所以只在「确实是子智能体工具」时才认 agent_type，且挡掉这些通用值。
const AGENT_TYPE_NOISE = /^(cli|main|primary|default|workbuddy|agent|app|desktop|web)$/i

function metaFrom(p, args, toolName = '') {
  const src = { ...(p && typeof p === 'object' ? p : {}), ...(args && typeof args === 'object' ? args : {}) }
  const pick = (...keys) => {
    for (const k of keys) {
      const v = src[k]
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
    }
    return null
  }
  const agentLike = isAgentTool(toolName)
  const typeKeys = agentLike
    ? ['subagent_type', 'subagentType', 'agent_type', 'agentType', 'agent_name', 'agentName']
    : ['subagent_type', 'subagentType', 'subagent_name', 'agent_name', 'agentName']
  let type = pick(...typeKeys)
  if (type && AGENT_TYPE_NOISE.test(type)) type = null
  const agent = {
    type,
    name: pick('agent_name', 'agentName', 'subagent_name'),
    id: pick('agent_id', 'agentId', 'subagent_id', 'subagentId'),
    description: pick('description', 'task', 'summary', 'title'),
  }
  const expert = {
    id: pick('expert_id', 'expertId', 'expert', 'plugin_id', 'pluginId', 'pluginId1'),
    name: pick('expert_name', 'expertName', 'plugin_name', 'pluginName'),
    team: pick('expert_team', 'expertTeam', 'team_id', 'teamId'),
  }
  // 插件市场那类调用：type=expert 时把候选 ID 记成专家来源
  if (!expert.id && /^expert$/i.test(String(src.type || ''))) {
    const cand = ['pluginId1', 'pluginId2', 'pluginId3'].map((k) => src[k]).filter(Boolean)
    if (cand.length) expert.id = cand.join(',')
  }
  return {
    agent: (agent.type || agent.name || agent.id) ? agent : null,
    expert: (expert.id || expert.name || expert.team) ? expert : null,
    prompt: pick('prompt', 'task_prompt', 'instructions'),
  }
}

function agentLabel(agent) {
  if (!agent) return '子智能体'
  const who = agent.type || agent.name || agent.id
  return who ? `子智能体 ${who}` : '子智能体'
}

function recordToolCall(p, cwd, sid) {
  const { name, args, raw, callId, keyId, key, meta } = toolFields(p, sid, true)
  const paths = artifactPaths(name, args, cwd)
  const before = paths.map((fp) => snapshot(ROOT, fp))
  const test = tests?.beginTest({ tool: name, input: args, cwd: p.cwd, sid, turn: p.turn_id, callId })
  pending.put(key, { paths, before, name, test, agent: meta.agent, expert: meta.expert })
  const evidence = saveEvidence(raw)
  append(cwd, {
    who: 'act', sid, text: `我调了 ${name}：${squeeze(raw, isLightTool(name) ? 160 : 300)}`, tool: name, type: 'tool/call',
    callId, turnID: p.turn_id, eventKey: `tool:${sid || ''}:${keyId}:call`, evidence,
    ...(meta.agent ? { agent: meta.agent } : {}),
    ...(meta.expert ? { expert: meta.expert } : {}),
    source: { type: 'hook.pre_tool', callId },
  })

  // 子智能体：单独留一条「派出去了」，带类型、任务描述和提示原文
  if (isAgentTool(name)) {
    const label = agentLabel(meta.agent)
    const desc = (meta.agent && meta.agent.description) || ''
    const promptText = meta.prompt || ''
    const promptBlob = promptText && saveEvidence(promptText, '子智能体提示')
    append(cwd, {
      who: 'act', sid, type: 'agent/start', tool: name, callId,
      agent: meta.agent || { type: null, name: null, id: null, description: null },
      text: `${label}${desc ? '：' + squeeze(desc, 120) : ''}${promptText ? `；提示 ${promptText.length} 字已存证据` : ''}`,
      evidence: promptBlob || evidence,
      eventKey: `agent:${sid || ''}:${keyId}:start`,
      source: { type: 'hook.pre_tool', callId },
    })
  }

  // 专家 / 专家团队：谁被选中、从哪个工具带出来的
  if (meta.expert) appendExpertRef(cwd, sid, meta.expert, name, keyId)
}

function appendExpertRef(cwd, sid, expert, toolName, keyId, note = '') {
  const label = expert.team ? `专家团队 ${expert.team}` : (expert.name || expert.id || '专家')
  const detail = expert.id && expert.name ? `（${expert.id}）` : ''
  append(cwd, {
    who: 'act', sid, type: 'expert/reference', tool: toolName, expert,
    text: `专家/团队：${label}${detail}${note ? '；' + note : ''}`,
    eventKey: `expert:${sid || ''}:${keyId}:${expert.team || expert.id || expert.name}`,
    source: { type: 'hook.pre_tool' },
  })
}

function recordToolResult(p, cwd, sid) {
  const { name, args, callId, keyId, key, meta } = toolFields(p, sid)
  const entry = pending.get(key)
  const agent = meta.agent || entry?.agent
  const expert = meta.expert || entry?.expert
  const response = p.tool_response !== undefined ? p.tool_response
    : p.tool_result !== undefined ? p.tool_result : (p.error !== undefined ? p.error : '')
  const text = stringifyToolPayload(response)
  const exit = response?.exitCode ?? response?.exit_code
  const nonzero = Number.isInteger(exit) && exit !== 0
  const toolError = !!(p.is_error || p.error || response?.is_error)
  const paths = (entry && entry.paths) || artifactPaths(name, args, cwd)
  const files = snapshotVersions(ROOT, paths, entry?.before)
  // 轻工具的大结果不落全文，只留摘要；出错一律留全文，否则查不了原因。
  const size = Buffer.byteLength(text || '', 'utf8')
  const light = isLightTool(name)
  const keepBlob = !!text && (!light || toolError || nonzero || size <= LIGHT_BLOB_MAX || isAgentTool(name))
  const evidence = keepBlob ? saveEvidence(text) : null
  const test = evidence && !toolError && tests?.finishTest(entry?.test, {
    tool: name, input: p.tool_input ?? p.tool_args, cwd: p.cwd, turn: p.turn_id, response,
  })
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  // A complete failing TAP run is still a completed test observation.
  const isError = toolError || (nonzero && !test)
  const summary = isError ? squeeze(text, 240) + '（报错了）'
    : /^(write|edit|patch|multiedit|multi_edit|apply_patch|ops_replace)$/i.test(name) ? `我处理了 ${name}：结果已存为证据`
    : light ? (squeeze(flat, 140) || '(无输出)') + (evidence ? '' : `（结果 ${Math.max(1, Math.round(size / 1024))} KB，未存全文）`)
    : (squeeze(flat, 220) || '(无输出)')
  const result = {
    who: 'act', sid, text: summary, tool: name, type: 'tool/result',
    callId, turnID: p.turn_id, status: isError ? 'error' : 'completed', evidence, files, linked: !!entry,
    ...(test && { caseTest: test }),
    eventKey: `tool:${sid || ''}:${keyId}:result`,
    agent, expert,
    source: { type: 'hook.post_tool', callId },
  }
  const saved = append(cwd, result)
  const completed = saved === 0 && entry && pending.take(key, entry)
  if (completed?.test && !test && evidence && name === 'Bash' && !agent && nativeTurn(p)
    && !p.error && !p.is_error && response?.stdout_bytes > 0 && response.stdout === undefined && response.content === undefined) {
    // Native Bash only reports counts here. Pin the test version again at exit,
    // before later edits can restore the original bytes.
    const after = tests?.beginTest({ tool: name, input: args, cwd: p.cwd, sid, turn: p.turn_id, callId })
    if (isDeepStrictEqual(after, completed.test)) {
      pending.put(evidenceKey(sid, callId, p.turn_id), { sid, callId, test: after, receipt: evidence.sha256 })
    }
  }

  // 子智能体回来：结果全文存证据，附耗时与成败
  if (isAgentTool(name)) {
    const duration = entry && entry.ts ? Date.now() - entry.ts : null
    append(cwd, {
      who: 'act', sid, type: 'agent/end', tool: name, callId,
      agent,
      status: isError ? 'error' : 'completed',
      durationMs: duration, evidence,
      text: `${agentLabel(agent)}结束：${isError ? '失败' : '完成'}${duration ? `，用时 ${(duration / 1000).toFixed(1)}s` : ''}；${squeeze(flat, 200) || '(无输出)'}`,
      eventKey: `agent:${sid || ''}:${keyId}:end`,
      source: { type: 'hook.post_tool', callId },
    })
  }
  if (saved === 0) projectArtifacts(cwd, result)
  return saved === 0 && (toolError || nonzero)
}

const evidenceKey = (sid, callId, turn) => sha256(JSON.stringify([sid, callId, turn]))
const nativeTurn = p => p.turn_id && p.turn_id === p.generation_id && !p.agent_id && !p.subagent_id
  && (!p.agent_type || AGENT_TYPE_NOISE.test(p.agent_type))

function transcriptResponse(result, receipt) {
  const text = result.output?.text
  const raw = result.providerData.toolResult?.rawResponse
  if (!raw || result.providerData.toolResult.content !== text || typeof text !== 'string'
    || sha256(JSON.stringify(raw)) !== receipt || raw.interrupted !== false || raw.sandboxDenied !== false
    || raw.truncated || raw.signal !== null || raw.stderr_bytes !== 0 || raw.stdoutBytesTruncated !== 0 || raw.stderrBytesTruncated !== 0) return
  const match = /^Stdout: ([\s\S]*)\nStderr: \(empty\)\nExit Code: ([01])\nSignal: \(none\)$/.exec(text)
  if (!match || raw.exitCode !== Number(match[2]) || raw.stdout_bytes !== Buffer.byteLength(match[1])) return
  if (raw.exitCode === 1) {
    if (raw.is_error !== true || !raw.error || !text.startsWith(raw.error) || raw.tool_error_code !== '8002') return
  } else if (raw.is_error || raw.error || raw.tool_error_code !== '0') return
  // A normal exit 1 is a completed test run. Keep the original error receipt intact.
  return { ...raw, is_error: false, error: null, truncated: false, stdout: match[1] }
}

// WorkBuddy writes the complete Bash output to its transcript after PostToolUse.
// Only this session's pending tests need the bounded tail, never a startup hook.
async function completeTests(p, sid) {
  const turn = p.turn_id
  if (!casesEnabled || !cfg.captureTools || !sid || !nativeTurn(p)
    || !p.transcript_path || !p.cwd || p.is_truncation_recovery) return
  const waiting = new Map()
  for (const [key, entry] of Object.entries(pending.read())) {
    if (entry?.receipt && entry.sid === sid && entry.test?.turn === turn && key === evidenceKey(sid, entry.callId, turn)) {
      waiting.set(entry.callId, { key, entry, rows: [] })
    }
  }
  if (!waiting.size) return
  const config = process.env.WORKBUDDY_CONFIG_DIR || process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy')
  const file = realpathSync.native(p.transcript_path)
  if (basename(file) !== sid + '.jsonl' || dirname(dirname(file)) !== join(realpathSync.native(config), 'projects')) return
  for (const line of tailLines(file, 200, 1024 * 1024)) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row?.sessionId === sid && row.providerData?.conversationRequestId === turn) waiting.get(row.callId)?.rows.push(row)
  }
  const { finishTest } = await import('./memory-regression.mjs')
  for (const [callId, { key, entry, rows }] of waiting) {
    const [call, result] = rows
    if (rows.length !== 2 || call.type !== 'function_call' || !call.id || result.type !== 'function_call_result'
      || result.parentId !== call.id || result.status !== 'completed' || result.output?.type !== 'text'
      || rows.some(row => row.name !== 'Bash' || row.cwd !== p.cwd)) continue
    let input
    try { input = JSON.parse(call.arguments) } catch { continue }
    if (input?.command !== entry.test.command) continue
    const response = transcriptResponse(result, entry.receipt)
    const caseTest = finishTest(entry.test, { tool: call.name, input, cwd: p.cwd, turn, response })
    const evidence = caseTest && saveEvidence(result.output.text)
    if (!evidence || !pending.take(key, entry)) continue
    const saved = append(p.cwd, { who: 'act', sid, turnID: turn, callId, tool: call.name, ts: entry.ts,
      type: 'test/observation', status: 'completed', caseTest, evidence, text: entry.test.command,
      eventKey: `test:${key}`, source: { type: 'hook.stop', callId, receipt: entry.receipt } })
    if (saved !== 0) pending.put(key, entry)
  }
}

function projectArtifacts(cwd, result, existingKeys = null) {
  if (!result.eventKey) return 0
  let added = 0
  for (const record of artifactRecords(result, {
    eventPrefix: result.eventKey.replace(/:result$/, ''), fields: { sid: result.sid, ws: result.ws },
    source: { type: 'hook.observation', callId: result.callId, ...(existingKeys && { replayed: true }) },
  })) {
    if (existingKeys?.has(record.eventKey) || existingKeys?.has(`${result.eventKey}:artifact:${record.path}`)) continue
    if (append(cwd, record) === 0) {
      added++
      existingKeys?.add(record.eventKey)
    }
  }
  return added
}

function replayArtifacts(store) {
  const keys = new Set(store.records.filter(Boolean).map((r) => r.eventKey).filter(Boolean))
  let added = 0
  for (const result of store.records) {
    if (result?.type === 'tool/result') added += projectArtifacts(process.cwd(), result, keys)
  }
  return added
}
function writeOut(obj) {
  try { process.stdout.write(JSON.stringify(obj)) } catch {}
}

function sessionStart(payload) {
  if (payload.source === 'compact') writeOut({ hookSpecificOutput: { hookEventName: 'SessionStart',
    additionalContext: '【记忆】更早的上下文已压缩。需要旧决定或原话时，用 recall 或 trace 回查。' } })
}

function assistantText(payload, fallback) {
  const text = String(payload.last_assistant_message || fallback || '')
  if (text.trim()) return text
  return payload.transcript_path ? tailTranscript(payload.transcript_path) : ''
}

function recordSpeech(cwd, sid, text, { turn_id: turnID, generation_id }, role, messageID, indexDb) {
  const user = role === 'user'
  const key = messageID || (turnID && turnID === generation_id && `generation:${turnID}:${sha256(text)}`)
  return append(cwd, {
    who: user ? 'he' : 'me', sid, text, type: `${role}/message`, messageID, turnID,
    eventKey: key ? `${role}:${sid || ''}:${key}` : null,
    source: { type: user ? 'hook.user_prompt' : 'hook.stop', messageID },
  }, indexDb)
}

async function promptBlock(prompt, sid, indexDb) {
  const indexed = promptIndex(ROOT, prompt, tokenize, sid, cfg.arrivalEpisodes, indexDb)
  const store = indexed ? null : await openStore({ withTerms: false })
  let opening = indexed?.arrival
  if (opening) opening.marks = readMarks()
  if (!indexed && sid && !store?.docs.some(row => row?.sid === sid && row.who === 'he')) {
    opening = store || { episodes: [], marks: readMarks() }
  }
  let hits = []
  if (indexed?.rows.length || store) {
    const { priming, rankPriming } = await import('./retrieve.mjs')
    const opts = { max: cfg.primeMax, excludeSid: sid, recency, maxDf: cfg.primeMaxDf, freshMin: cfg.primeFreshMin }
    hits = indexed ? rankPriming(indexedGroups(indexed), indexed.recent, { ...opts, freshMin: opts.freshMin || 20 })
      : priming(store, prompt, opts)
  }
  return { opening: !!opening, block: [opening && arriveBlock(opening), primeBlock(hits)].filter(Boolean).join('\n\n') }
}

async function runHook(p) {
  if (!cfg.enabled) return
  if (!canonicalHook) try { p = JSON.parse(readStdin()) } catch {}
  if (p === undefined) { diag('hook 输入不是 JSON'); return }
  const ev = p.hook_event_name || ''
  if (!cfg.captureTools && ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStop'].includes(ev)) return
  const cwd = p.cwd || process.env.CODEBUDDY_PROJECT_DIR || process.cwd()
  const sid = p.session_id || null
  if (typeof p.generation_id === 'string' && p.generation_id.trim()) p.turn_id ??= p.generation_id

  if (ev === 'SessionStart') {
    sessionStart(p)
    return
  }

  if (ev === 'UserPromptSubmit') {
    const original = String(p.prompt || '')
    const prompt = original.trim()
    if (!prompt) return
    if (prompt.startsWith('/') && prompt.length < 40) return
    const indexDb = index.openPromptIndex(ROOT)
    try {
      let block = '', opening
      try { ({ block, opening } = await promptBlock(prompt, sid, indexDb)) } catch (error) { diag('醒来或预激活失败：' + error.message) }
      let hint
      if (process.env.MEMORY_CASE_RECALL === 'auto' && !p.is_internal_continuation && sid && p.turn_id != null && p.cwd) {
        try {
          hint = prompt.includes('`') && (await import('./memory-case-prompt.mjs')).promptCaseLookup(prompt, { adapter: 'workbuddy', root: ROOT, cwd, sid,
            turn: p.turn_id, read: '用 mem.mjs show 回读' })?.()
          if (!hint && opening && process.env.MEMORY_CASE_SOURCES) {
            hint = (await import('./memory-method-recall.mjs')).methodGuide({ cwd }, new URL(import.meta.url))
          }
        } catch (error) { diag('案例查找失败：' + error.message) }
      }
      const saved = recordSpeech(cwd, sid, original, p, 'user', p.message_id || p.prompt_id || null, indexDb)
      if (hint && saved === 0) block = [hint, block].filter(Boolean).join('\n\n')
      if (block) writeOut({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: block } })
    } finally { indexDb?.close() }
    return
  }

  if (ev === 'PreToolUse') {
    recordToolCall(p, cwd, sid)
    return
  }

  if (ev === 'PostToolUse' || ev === 'PostToolUseFailure') {
    const failed = recordToolResult(ev === 'PostToolUseFailure' ? { ...p, is_error: true } : p, cwd, sid)
    if (failed && p.cwd && sid && process.env.MEMORY_CASE_RECALL === 'auto' && process.env.MEMORY_CASE_SOURCES) {
      try {
        const hint = (await import('./memory-method-recall.mjs')).methodGuide({ cwd }, new URL(import.meta.url))
        if (hint) writeOut({ hookSpecificOutput: { hookEventName: ev, additionalContext: '上一工具失败。' + hint } })
      } catch (error) { diag('失败后方法提示失败：' + error.message) }
    }
    return
  }

  // 子会话收尾（harness 若发这个事件就给一份更完整的报告；不发也不影响上面那条 agent/end）
  if (ev === 'SubagentStop') {
    const meta = metaFrom(p, {}, 'Task')
    const text = assistantText(p, p.result)
    if (!text && !meta.agent) return
    const callId = callIdOf(p)
    const evidence = text ? saveEvidence(text, '子智能体报告') : null
    append(cwd, {
      who: 'act', sid, type: 'agent/report', tool: 'Task', callId,
      agent: meta.agent, status: p.is_error ? 'error' : 'completed', evidence,
      text: `${agentLabel(meta.agent)}收尾报告：${squeeze(text, 200) || '(无输出)'}`,
      eventKey: `agent:${sid || ''}:${callId || sha256(text).slice(0, 16)}:report`,
      source: { type: 'hook.subagent_stop', callId },
    })
    return
  }

  if (ev === 'Stop') {
    try { await completeTests(p, sid) } catch (error) { diag('测试输出核验失败：' + error.message) }
    const text = assistantText(p)
    if (!text) return
    recordSpeech(cwd, sid, text, p, 'assistant', p.message_id || p.assistant_message_id || null)
    if (process.env.WORKBUDDY_DISABLE_MAINTENANCE !== '1') {
      maybeIndex()
      maybeMaintenance()
      const { startCaseSync } = await import('./memory-case-index.mjs')
      startCaseSync('workbuddy', ROOT)
    }
    return
  }
}

// ————————————————————— CLI —————————————————————

const flags = { full: false, limit: null, key: null, ws: null }
const rest = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--full') flags.full = true
  else if (a === '--limit') flags.limit = Number(argv[++i]) || null
  else if (a === '--key') flags.key = argv[++i] || null
  else if (a === '--ws') flags.ws = (argv[++i] || '').toLowerCase()
  else rest.push(a)
}

const [cmd, ...args] = rest
if (cmd === 'hook') {
  try { await runHook(hookInput) } catch (e) { diag('hook 异常：' + (e && e.stack ? e.stack : e)) }
  process.exit(0)
}
const here = process.cwd()
const { caseSource } = await import('./memory-case-index.mjs')
const { caseCommand, printCaseCommand, refreshCaseResult } = await import('./memory-case-tools.mjs')
printCaseCommand(await caseCommand(() => caseSource('workbuddy', ROOT, here), cmd, args, refreshCaseResult))
const quoteFlags = cmd === 'recall' ? recallFlags(args) : null
const quotesOnly = !flags.full && (quoteFlags?.compact || quoteFlags?.passages)


if (!cmd || cmd === '-h' || cmd === '--help') {
  console.log(`self-memory —— 我自己的长期记忆

  node mem.mjs stats                       规模 / 时间跨度 / 最近几段
  node mem.mjs episodes [n]                最近 n 段
  node mem.mjs recall <一句话|#段号|日期>   按意思回想 / 唤醒整段
  node mem.mjs recall <线索> --cases       查当前项目的短条目（设置 MEMORY_CASE_RECALL=manual）
  node mem.mjs trace  <一句话>             按字查：谁说的、第几行
  node mem.mjs remember <要记住的事>       特意记下（--key 名字）
  node mem.mjs arrive                      醒来块
  node mem.mjs ws                          各工作区各记了多少
  node mem.mjs dump [n]                    最近 n 条原始记录
  node mem.mjs show <行号|ID|证据哈希>      看完整原文 / 工具输出 / 文件版本
  node mem.mjs show <行号> --range start:end  原样回读摘录
  node mem.mjs show <case:引用> [--range start:end]  回读案例证据
  node mem.mjs verify                      校验已接纳字节、正文指纹和证据
  node mem.mjs health                      一行体检
  node mem.mjs sync                        检查后接纳历史基线/合法尾部
  node mem.mjs replay                      从工具结果重建缺失的产物索引
  node mem.mjs maintenance --due            校验 + 快照（默认 12 小时一次）
  node mem.mjs maintenance --backup
  node mem.mjs maintenance --verify
  node mem.mjs maintenance --prune          默认只试算
  node mem.mjs index build                  重建派生检索索引（SQLite FTS）
  node mem.mjs case-index-sync               同步短条目索引
  node mem.mjs case-index-rebuild            从原账本重建短条目索引

  参数：--ws <工作区子串>  --limit n  --full  --compact  --rank passage
  数据：${STREAM}`)
  process.exit(0)
}

if (cmd === 'maintenance') {
  const r = spawnSync(process.execPath, [MEMAINT, ...args], { stdio: 'inherit', windowsHide: true, env: process.env })
  process.exit(r.status || 0)
}

if (cmd === 'index') {
  const store = await openStore({ withTerms: false })
  if (!store) { console.log('（没有记忆流，先聊几句再建索引）'); process.exit(0) }
  const r = buildIndex(ROOT, store, tokenize)
  try { if (existsSync(INDEX_LOCK)) unlinkSync(INDEX_LOCK) } catch {}
  console.log(JSON.stringify(r))
  process.exit(r.ok ? 0 : 1)
}

if (cmd === 'remember') {
  const text = args.join(' ').trim()
  if (!text) { console.log('要记什么？'); process.exit(1) }
  const rec = remember(here, text, flags.key)
  console.log(`记下了（${dayOf(rec.ts)} ${clockOf(rec.ts)}${rec.key ? ' 键=' + rec.key : ''}）：${text}`)
  process.exit(0)
}

const store = await openStore({
  withRecords: ['stats', 'health', 'verify', 'sync', 'replay', 'show'].includes(cmd),
  quotesOnly: quotesOnly && quoteFlags.passages,
  withTerms: cmd === 'stats' || cmd === 'prime' || (cmd === 'recall' && !(quotesOnly && quoteFlags.passages)),
})
if (!store) {
  if (quotesOnly) { console.log('[]'); process.exit(0) }
  console.log(`还没有记忆：${STREAM}\n（hook 生效后，第一句话开始就会自己落盘）`)
  process.exit(0)
}

// 工作区过滤
const keep = (d) => !flags.ws || String(d.ws || '').toLowerCase().includes(flags.ws)
const workspaceFilter = flags.ws ? keep : undefined
const filteredEps = () => (flags.ws ? store.episodes.filter((e) => String(e.ws || '').toLowerCase().includes(flags.ws)) : store.episodes)

function ledgerHealth() {
  const v = integrity.verify()
  const rows = store.records.filter(Boolean)
  const blobs = verifyBlobs(ROOT, rows)
  const problems = [...v.problems, ...blobs.problems]
  return { status: problems.length ? 'BAD' : v.status, problems, blobs: blobs.checked,
    noHash: rows.filter((r) => !r.hash).length }
}

switch (cmd) {
  case 'stats': {
    const docs = store.docs.filter((d) => d && keep(d))
    const says = docs.filter((d) => d.who === 'he' || d.who === 'me')
    const acts = docs.filter((d) => d.who === 'act')
    const eps = filteredEps()
    let bytes = 0
    try { bytes = statSync(STREAM).size } catch {}
    console.log(`库：${STREAM}`)
    console.log(`记录 ${docs.length} 条（原话 ${says.length}，动作 ${acts.length}）· 段 ${eps.length} · 词 ${store.postings.size} · ${kb(bytes)} · 记下 ${store.marks.length}${flags.ws ? ` · 只看〔${flags.ws}〕` : ''}`)
    console.log(`账本 ${ledgerHealth().status}`)
    if (eps.length) console.log(`从 ${dayOf(Math.min(...eps.map((e) => e.startTs)))} 到 ${dayOf(Math.max(...eps.map((e) => e.endTs)))}`)
    for (const e of eps.slice(-(flags.limit || 6))) {
      console.log(` #${String(e.id).padStart(2)} ${dayOf(e.startTs)} ${clockOf(e.startTs)}  ${String(e.turns).padStart(2)} 回合  显著 ${e.salience.toFixed(2)}  ${String(e.domain).padEnd(8)} ${e.ws ? '〔' + e.ws + '〕' : ''}${e.title}`)
    }
    break
  }

  case 'verify':
    (await import('./cli-read.mjs')).printVerification(ledgerHealth(), store.records.length)
    break

  case 'health': {
    const h = ledgerHealth()
    let bytes = 0
    try { bytes = statSync(STREAM).size } catch {}
    console.log(`[memory] ${dayOf(Date.now())} 记录 ${store.records.length} · 原话 ${store.docs.filter((d) => d && (d.who === 'he' || d.who === 'me')).length} · 段 ${store.episodes.length} · ${kb(bytes)} · 记下 ${store.marks.length}`)
    console.log(`账本 ${h.status} · 异常 ${h.problems.length} · 证据 ${h.blobs} 个 · 老记录无指纹 ${h.noHash} · ${ROOT}`)
    const agentRecs = store.records.filter((r) => r && typeof r.type === 'string' && r.type.startsWith('agent/')).length
    const expertRecs = store.records.filter((r) => r && r.type === 'expert/reference').length
    let maintRoot = null
    try { maintRoot = JSON.parse(readFileSync(join(ROOT, 'maintenance.json'), 'utf8').replace(/^\uFEFF/, '')).root || null } catch {}
    const sameRoot = maintRoot ? resolve(maintRoot).toLowerCase() === resolve(ROOT).toLowerCase() : null
    console.log(`子智能体 ${agentRecs} 条 · 专家引用 ${expertRecs} 条 · 维护 ${maintRoot ? (sameRoot ? '指向本库' : '根不一致 → ' + maintRoot) : '还没跑过'}`)
    if (sameRoot === false) process.exitCode = 1
    if (h.status !== 'OK') process.exitCode = 1
    break
  }

  case 'sync':
    (await import('./cli-read.mjs')).printSync(integrity.sync(), store.records.length)
    break

  case 'replay':
    (await import('./cli-read.mjs')).printReplay(replayArtifacts(store))
    break

  case 'show': {
    const { printLedgerRecord } = await import('./cli-read.mjs')
    const readRecord = ref => /^\d+$/.test(ref) ? store.records[Number(ref)] : store.records.find(row => row?.id === ref)
    printLedgerRecord(args, readRecord, ref => readBlob(ROOT, ref))
    break
  }

  case 'ws': {
    const by = new Map()
    for (const d of store.docs) {
      if (!d || (d.who !== 'he' && d.who !== 'me')) continue
      const k = d.ws || '（未知）'
      const v = by.get(k) || { says: 0, last: 0 }
      v.says += 1
      v.last = Math.max(v.last, d.ts)
      by.set(k, v)
    }
    if (!by.size) { console.log('（还没有原话）'); break }
    for (const [k, v] of [...by].sort((a, b) => b[1].last - a[1].last)) {
      console.log(`${k.padEnd(28)} ${String(v.says).padStart(4)} 句 · 最后 ${dayOf(v.last)} ${clockOf(v.last)}`)
    }
    break
  }

  case 'episodes': {
    const n = Number(args[0]) || flags.limit || 20
    for (const e of filteredEps().slice(-n)) {
      console.log(`#${String(e.id).padStart(2)} ${dayOf(e.startTs)} ${clockOf(e.startTs)}–${clockOf(e.endTs)}  ${String(e.turns).padStart(2)} 回合  显著 ${e.salience.toFixed(2)}  ${String(e.domain).padEnd(8)} ${e.ws ? '〔' + e.ws + '〕' : ''}${e.title}`)
    }
    break
  }

  case 'recall': {
    const arg = quoteFlags.words.join(' ').trim()
    if (!arg) { console.log('要给一句话、#段号 或日期'); break }

    if (quotesOnly) {
      const { retrieveQuotes } = await import('./retrieve.mjs')
      console.log(retrieveQuotes(store, arg, { passages: quoteFlags.passages, n: flags.limit, filter: workspaceFilter, recency }))
      break
    }

    if (/^#?\d+$/.test(arg)) {
      const ep = store.episodes[Number(arg.replace('#', ''))]
      if (!ep) { console.log(`没有 #${arg.replace('#', '')}（现在 0–${store.episodes.length - 1}）`); break }
      console.log(`#${ep.id} ${dayOf(ep.startTs)} ${clockOf(ep.startTs)}–${clockOf(ep.endTs)} · ${ep.turns} 回合 · 显著 ${ep.salience.toFixed(2)} · ${ep.domain}${ep.ws ? ' · 〔' + ep.ws + '〕' : ''}`)
      console.log(`会话 ${ep.sid || '?'} · 行 ${ep.from}–${ep.to}`)
      console.log('')
      console.log(renderEpisode(store, ep, { full: flags.full }))
      break
    }

    const { episodeOnDay, isDateQuery } = await import('./cli-read.mjs')
    if (isDateQuery(arg)) {
      const hit = filteredEps().filter(episode => episodeOnDay(episode, arg, dayOf))
      if (!hit.length) { console.log(`（${arg} 那天没有记录）`); break }
      for (const ep of hit.slice(0, 3)) {
        console.log(`#${ep.id} ${dayOf(ep.startTs)} ${clockOf(ep.startTs)} · 显著 ${ep.salience.toFixed(2)} · ${ep.title}`)
        console.log(renderEpisode(store, ep))
        console.log('')
      }
      break
    }

    const { search } = await import('./retrieve.mjs')
    const hits = search(store, arg, { limit: flags.limit || 8, recency, filter: workspaceFilter })
    if (!hits.length) { console.log('（想不起来：库里没有字面对得上的）'); break }

    const groups = new Map()
    for (const h of hits) {
      const k = h.ep === null ? 'x' + h.id : 'e' + h.ep
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(h)
    }
    const top = [...groups.values()].sort((a, b) => b[0].score - a[0].score).slice(0, flags.limit ? 1 : 3)
    console.log(`（命中 ${hits.length} 条，按段聚合；要全段：recall #段号）`)
    for (const g of top) {
      const first = g[0]
      const ep = first.ep === null ? null : store.episodes[first.ep]
      if (ep) console.log(`\n#${ep.id} ${dayOf(ep.startTs)} ${clockOf(ep.startTs)} · ${ep.turns} 回合 · 显著 ${ep.salience.toFixed(2)} · ${ep.domain}${ep.ws ? ' · 〔' + ep.ws + '〕' : ''} · ${ep.title}`)
      for (const h of g) {
        const d = store.docs[h.id]
        if (!d) continue
        const body = d.who === 'act'
          ? `〔${mdOf(d.ts)} ${clockOf(d.ts)}〕动作（行${h.id}）：${squeeze(d.tool || d.text, 160)}`
          : `〔${mdOf(d.ts)} ${clockOf(d.ts)}〕${whoName(d.who)}（行${h.id}）：${squeeze(d.text, flags.full ? 4000 : 400)}`
        console.log('  ' + body)
      }
      if (ep) {
        const total = ep.turns
        const shown = g.filter((h) => store.docs[h.id] && store.docs[h.id].who !== 'act').length
        if (total > shown) console.log(`  （这段共 ${total} 句原话，还有 ${total - shown} 句没展开：recall #${ep.id}）`)
      }
    }
    break
  }

  case 'trace': {
    const arg = args.join(' ').trim()
    if (!arg) { console.log('要给一句话'); break }
    const { normTrace, traceHits } = await import('./retrieve.mjs')
    if (normTrace(arg).length < 3) { console.log('按字查至少要 3 个字（两字的词没有区分度）'); break }
    const r = traceHits(store, arg, workspaceFilter, null)
    if (!r.mode) {
      console.log(`按字没查到「${arg}」——库里一字不差地没有这句。\n（要意思相近用 recall。）`)
      break
    }
    const kind = (h) => (h.d.who === 'he' ? (h.forwarded ? '用户贴回的（转发）' : '用户说的') : h.d.who === 'me' ? '我说的' : h.d.who === 'act' ? '只是操作' : '元信息')
    const by = {}
    for (const h of r.hits) by[kind(h)] = (by[kind(h)] || 0) + 1
    console.log(`按字查到 ${r.hits.length} 处（${r.mode === 'exact' ? '原样命中' : '去引号后命中'}）`)
    console.log('归属：' + Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · '))
    console.log('')
    for (const h of r.hits.slice(0, flags.limit || 20)) {
      const ep = store.episodeAt(h.id)
      console.log(`${String(h.id).padStart(4)} 行  ${dayOf(h.d.ts)} ${clockOf(h.d.ts)}  ${kind(h)}${ep ? ' #' + ep.id : ''}${h.d.ws ? ' 〔' + h.d.ws + '〕' : ''}`)
      console.log('       ' + squeeze(h.d.text, 300))
    }
    if (r.hits.length > (flags.limit || 20)) console.log(`（还有 ${r.hits.length - (flags.limit || 20)} 处，--limit 调节）`)
    break
  }

  case 'arrive': {
    console.log(arriveBlock(store))
    break
  }

  case 'prime': {
    const arg = args.join(' ').trim()
    const { priming } = await import('./retrieve.mjs')
    console.log(primeBlock(priming(store, arg, { max: cfg.primeMax, maxDf: cfg.primeMaxDf, recency })) || '（没有浮上来的）')
    break
  }

  case 'dump': {
    const { printRecentDocuments } = await import('./cli-read.mjs')
    printRecentDocuments(store.docs, Number(args[0]) || flags.limit || 15, (id, d) =>
      `${id} ${dayOf(d.ts)} ${clockOf(d.ts)} ${String(d.who || '-').padEnd(4)} ${d.ws ? '〔' + d.ws + '〕' : ''}${squeeze(d.text, 130)}`)
    break
  }

  default:
    console.log(`不认识的命令：${cmd}（--help 看用法）`)
}
