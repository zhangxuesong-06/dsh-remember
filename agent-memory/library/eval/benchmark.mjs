import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  archiveCard, bootstrapLibrary, createMcpHandler, getCard, handleHookEvent,
  openLibraryDb, recordCardDemoted, recordCardOpened, replayCardsLog, resolvePaths,
} from '../index.mjs'
import { hook, makeFixtures, negativeCases, read, workspace } from './fixtures.mjs'

function options(repoRoot) {
  return { repoRoot, includeLegacy: false, env: { AGENT_MEMORY_INJECT_MODE: 'auto' },
    onError(error) { throw error } }
}

function seedControls(db, opts) {
  const { cardsLogPath } = resolvePaths(opts)
  function create(file, extra = {}) {
    return archiveCard(db, cardsLogPath, {
      cwd: workspace, kind: 'dead_end', title: file, summary: '此路径不支持并行写入。',
      anchors: { file: [file] }, ...extra,
    }, opts).card.id
  }
  const old = create('legacy/setup.json')
  create('current/config.json', { supersedes: old })
  create('lib/index.mjs', { scope: 'global' })
  return create('src/blocked.mjs', {
    anchors: { file: ['src/blocked.mjs', 'src/skip.mjs'] }, exclusions: ['file:src/skip.mjs', '纯静态页面'],
  })
}

function p95(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return Number(sorted[Math.ceil(sorted.length * .95) - 1].toFixed(3))
}

async function checkFeedback(opts) {
  const { dbPath, cardsLogPath } = resolvePaths(opts)
  const file = 'src/observe.mjs'
  let id
  {
    using db = openLibraryDb(dbPath)
    const { card } = archiveCard(db, cardsLogPath, {
      cwd: workspace, kind: 'decision', title: '观察窗口', summary: '使用同一组时间戳。', anchors: { file: [file] },
    }, opts)
    id = card.id
    for (let i = 1; i <= 5; i++) {
      const hit = await handleHookEvent(read('feedback-' + i, file), opts)
      if (!hit.injectText || hit.matchedCards[0] !== id || getCard(db, id).injected_count !== i) return false
    }
    if (getCard(db, id).status !== 'demoted') return false
    await handleHookEvent(hook('feedback-5', 'stop'), opts)
  }
  fs.unlinkSync(dbPath)
  using db = openLibraryDb(dbPath)
  replayCardsLog(db, cardsLogPath)
  if (getCard(db, id).status !== 'demoted') return false
  if ((await handleHookEvent(read('sixth', file), opts)).injectText) return false
  const mcp = createMcpHandler(opts)
  try {
    const response = await mcp.handleMessage({ id: 1, jsonrpc: '2.0', method: 'tools/call',
      params: { name: 'library_read', arguments: { id } } })
    const current = getCard(db, id)
    return !response.result.isError && current.status === 'active' && current.opened_count === 1 &&
      Boolean((await handleHookEvent(read('recovered', file), opts)).injectText)
  } finally {
    mcp.close()
  }
}

async function checkReplacement(opts) {
  const { dbPath, cardsLogPath } = resolvePaths(opts)
  const dir = path.join(opts.repoRoot, 'synthetic')
  fs.mkdirSync(dir, { recursive: true })
  const stream = path.join(dir, 'stream.jsonl')
  const replace = file => fs.writeFileSync(stream, JSON.stringify({ kind: 'decision', workspace, text: '核实 ' + file }) + '\n')
  replace('src/old.mjs')
  bootstrapLibrary(opts)
  const hit = await handleHookEvent(read('initial', 'src/old.mjs'), opts)
  if (!hit.injectText) return false
  const id = hit.matchedCards[0]
  {
    using db = openLibraryDb(dbPath)
    recordCardDemoted(db, id, { cardsLogPath })
    recordCardOpened(db, id, { cardsLogPath })
  }
  replace('src/new.mjs')
  fs.unlinkSync(dbPath)
  bootstrapLibrary(opts)
  const old = await handleHookEvent(read('check-old', 'src/old.mjs'), opts)
  const fresh = await handleHookEvent(read('check-new', 'src/new.mjs'), opts)
  return !old.injectText && Boolean(fresh.injectText) && fresh.matchedCards[0] !== id
}

async function contention(db, opts, file) {
  const durations = []
  const options = { ...opts, onError(error) { if (error.errcode !== 5) throw error } }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (let i = 0; i < 50; i++) {
      const start = performance.now()
      const result = await handleHookEvent(read('locked-' + i, file), options)
      durations.push(performance.now() - start)
      if (result.injectText || result.matchedCards.length) throw new Error('Unexpected injection during write lock')
    }
  } finally {
    db.exec('ROLLBACK')
  }
  return p95(durations)
}

export async function runBenchmark() {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'library-bench-'))
  const opts = options(path.join(temp.path, 'corpus'))
  const { rows, cases } = makeFixtures()
  const source = path.join(opts.repoRoot, 'synthetic')
  fs.mkdirSync(source, { recursive: true })
  fs.writeFileSync(path.join(source, 'stream.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  bootstrapLibrary(opts)
  using db = openLibraryDb(resolvePaths(opts).dbPath)
  const guardId = seedControls(db, opts)
  const metrics = {
    l0Rows: db.prepare('SELECT count(*) AS n FROM l0_chunks').get().n,
    l2Cards: db.prepare('SELECT count(*) AS n FROM cards').get().n,
    wrongReuse: 0, maxSlipBytes: 0, invalidSlips: 0,
  }
  const ids = new Map(db.prepare(`SELECT id, json_extract(evidence_json,'$[0]') AS ref FROM cards
    WHERE kind='playbook' AND confidence=0.72`).all().map(row => [row.ref, row.id]))
  const times = { t1: [], t2: [], t3: [] }
  const hits = { t1: 0, t2: 0, t3: 0 }
  async function sample(name, event, expected) {
    const started = performance.now()
    const { matchedCards, injectText } = await handleHookEvent(event, opts)
    times[name].push(performance.now() - started)
    if (!injectText) return
    if (matchedCards.length === 1 && matchedCards[0] === expected) hits[name]++
    else metrics.wrongReuse++
    metrics.maxSlipBytes = Math.max(metrics.maxSlipBytes, Buffer.byteLength(injectText))
    if (!injectText.isWellFormed() || injectText.includes('\uFFFD') || !injectText.includes('library_read("' + expected + '")')) {
      metrics.invalidSlips++
    }
  }
  for (const [i, item] of cases.entries()) {
    const expected = ids.get(item.failureRef)
    await sample('t2', read('read-' + i, item.file), expected)
    await sample('t1', hook('prompt-' + i, 'prompt', { text: '请检查 ' + item.file + ' 的边界处理' }), expected)
    await sample('t3', hook('failure-' + i, 'tool_fail', { tool: { errorText: item.error } }), expected)
  }
  await sample('t2', read('dead-end', 'src/blocked.mjs'), guardId)
  const negatives = negativeCases(cases[0].file)
  metrics.negativeSamples = negatives.length + 1
  for (const event of negatives) {
    const result = await handleHookEvent(event, opts)
    if (result.injectText || result.matchedCards.length) metrics.wrongReuse++
  }
  for (const key of Object.keys(times)) {
    metrics[key + 'Samples'] = times[key].length
    metrics[key + 'HitRate'] = hits[key] / times[key].length
    metrics[key + 'P95Ms'] = p95(times[key])
  }
  metrics.lockP95Ms = await contention(db, opts, cases[0].file)
  metrics.replacementOk = await checkReplacement(options(path.join(temp.path, 'replacement')))
  if (!metrics.replacementOk) metrics.wrongReuse++
  metrics.autoDemotedOk = await checkFeedback(options(path.join(temp.path, 'feedback')))
  const passed = metrics.l0Rows === 10000 && metrics.l2Cards === 1000 && metrics.wrongReuse === 0 &&
    metrics.t1HitRate === 1 && metrics.t2HitRate === 1 && metrics.t3HitRate === 1 && metrics.autoDemotedOk &&
    metrics.lockP95Ms < 2 && metrics.t2P95Ms < 15 && metrics.t1P95Ms < 30 && metrics.maxSlipBytes <= 320 && !metrics.invalidSlips
  return { passed, metrics }
}

if (import.meta.main) {
  const result = await runBenchmark()
  console.log(JSON.stringify(result, null, 2))
  if (!result.passed) process.exitCode = 1
}
