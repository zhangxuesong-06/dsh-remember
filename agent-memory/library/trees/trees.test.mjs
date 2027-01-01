import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolvePaths } from '../config.mjs'
import { openLibraryDb } from '../catalog/db.mjs'
import { archiveCard, getCard, recordCardOpened } from '../catalog/cards.mjs'
import { bootstrapLibrary, syncSources } from '../catalog/sync.mjs'
import { renderCallSlip } from './call-slip.mjs'
import { evaluateInjection, computeUtility } from './inject-tree.mjs'
import { runIngestTree } from './ingest-tree.mjs'

function sandbox() {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'library-'))
  const opts = { repoRoot: temp.path, env: {}, includeLegacy: false }
  function write(name, rows, append = false) {
    const file = path.join(temp.path, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const data = rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n'
    fs.writeFileSync(file, data, { flag: append ? 'a' : 'w' })
    return file
  }
  return { ...resolvePaths(opts), opts, write, [Symbol.dispose]: () => temp.remove() }
}

const cwd = 'E:/one/app'
const testInfo = { path: 'tests/collector.test.mjs', name: 'collector' }
const failed = { type: 'test/observation', caseTest: { ...testInfo, passed: false }, status: 'completed', error: 'Z_DATA_ERROR' }
const write = { who: 'tool', tool: 'Edit', paths: ['src/collector.mjs'], status: 'completed' }
const passed = { ...failed, caseTest: { ...testInfo, passed: true }, error: '' }
const summary = { who: 'assistant', text: '已把处理过程改为分段累积，并验证了空数据。' }
const correction = { who: 'user', text: '不要再一次性读取所有原始数据，改成流式读取。' }
function session(rows, sid = 's') {
  return rows.map((item, i) => ({ workspace: cwd, sid, ts: i + 1, ...item }))
}

function cards(db) {
  return db.prepare('SELECT id FROM cards ORDER BY rowid').all().map(row => getCard(db, row.id))
}

test('fail → edit → pass → assistant survives one-row batches and duplicate ingestion', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  box.write('zcode/stream.jsonl', session([failed, write, passed, summary]))
  const rows = []
  for (let i = 0; i < 4; i++) {
    assert.equal(cards(db).length, 0)
    syncSources(db, { ...box.opts, maxTotalRows: 1, runIngest(db, batch) {
      rows.push(...batch)
      runIngestTree(db, batch)
    } })
  }
  runIngestTree(db, rows)
  const result = cards(db)
  assert.equal(result.length, 1)
  const [card] = result
  assert.equal(card.kind, 'playbook')
  assert.equal(card.confidence, 0.72)
  assert.equal(card.status, 'active')
  assert.deepEqual(card.evidence_refs, ['zcode:1', 'zcode:2', 'zcode:3', 'zcode:4'])
  for (const key of ['src/collector.mjs', testInfo.path, 'z_data_error']) {
    assert.ok(card.anchors.some(a => a.key === key))
  }
})

test('bare completion, a different test or command, failed writes and interrupted output cannot close a loop', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const cmd = { who: 'tool', command: 'npm test -- --suite export', exitCode: 1 }
  const samples = [
    [failed, write, { ...passed, caseTest: undefined }, summary],
    [failed, write, { ...passed, caseTest: { ...passed.caseTest, name: 'other' } }, summary],
    [failed, write, { ...passed, caseTest: { ...passed.caseTest, passed: false }, exitCode: 0 }, summary],
    [failed, { ...write, status: 'error' }, passed, summary],
    [failed, { ...write, tool: 'Read' }, passed, summary],
    [failed, write, passed],
    [failed, write, { ...passed, workspace: 'E:/two/app' }, summary],
    [failed, write, { ...passed, sid: 'other' }, summary],
    [cmd, write, { ...cmd, command: 'npm test -- --suite upload', exitCode: 0 }, summary],
    [cmd, write, { ...cmd, exitCode: undefined, status: 'completed' }, summary],
    [cmd, write, { ...cmd, exitCode: 0, truncated: true }, summary],
    [cmd, write, { ...cmd, exitCode: 0, status: 'cancelled' }, summary],
    [cmd, write, { ...cmd, exitCode: 0, completion: 'interrupted' }, summary],
    [cmd, write, { ...cmd, exitCode: 0, status: 'error' }, summary],
    [cmd, write, { ...cmd, exitCode: 0 }, { who: 'assistant', text: 'OK' }],
  ]
  box.write('codex/stream.jsonl', samples.flatMap((rows, i) => session(rows, String(i))))
  syncSources(db, box.opts)
  assert.deepEqual(cards(db), [])
})

test('cross-file command verification joins by source, session, workspace and time even when the summary arrives first', () => {
  using box = sandbox()
  const cmd = { command: 'node --test verify.mjs', tool: 'Bash' }
  box.write('codex/stream.jsonl', session([{ ...summary, ts: 4 }]))
  box.write('codex/tools.jsonl', session([{ ...cmd, status: 'error' }, write, { ...cmd, source: { exitCode: 0 } }]))
  const report = bootstrapLibrary(box.opts)
  assert.equal(report.cards, 1)
  using db = openLibraryDb(box.dbPath)
  const [card] = cards(db)
  assert.equal(card.origin, 'cold_start')
  assert.ok(card.anchors.some(a => a.type === 'cmd' && a.key === 'node --test'))
  assert.deepEqual(card.evidence_refs, ['codex:tools:1', 'codex:tools:2', 'codex:tools:3', 'codex:1'])
})

test('user correction needs an adjacent anchor and a second distinct observation or an explicit open to promote', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const file = 'custom/stream.jsonl'
  box.write(file, [
    ...session([correction], 'no-anchor'),
    ...session([write, { ...correction, text: '不要再循环读取所有字段，可以吗？' }], 'question'),
    ...session([write, { who: 'user', turnId: '2', text: '下一项' }, { ...correction, turnId: '3' }], 'too-old').map((r, i) => ({ turnId: String(i + 1), ...r })),
    ...session([write, correction]),
  ])
  const seen = []
  syncSources(db, { ...box.opts, runIngest(db, rows) { seen.push(...rows); runIngestTree(db, rows) } })
  runIngestTree(db, seen)
  assert.equal(cards(db).length, 1)
  const [draft] = cards(db)
  assert.equal(draft.kind, 'dead_end')
  assert.equal(draft.status, 'draft')
  assert.equal(draft.confidence, 0.60)
  box.write(file, session([write, correction], 'repeat'), true)
  syncSources(db, box.opts)
  assert.equal(getCard(db, draft.id).status, 'active')
  assert.equal(cards(db).length, 1)
  box.write(file, session([write, { who: 'user', text: '不对，应该把输出写到临时目录再核对。' }], 'another'), true)
  syncSources(db, box.opts)
  const second = cards(db)[1]
  assert.equal(second.kind, 'decision')
  assert.equal(recordCardOpened(db, second.id, box).status, 'active')
})

test('cold start ignores isolated corrections and chatter and promotes only repeated anchored corrections or explicit labels', () => {
  using box = sandbox()
  box.write('dsh/app/stream.jsonl', [
    ...session([write, correction], 'a'), ...session([write, correction], 'b'),
    ...session([write, { who: 'user', text: '改成使用固定宽度的分块读取方式。' }], 'c'),
    ...session([
      { who: 'user', text: '继续' }, { who: 'assistant', text: '已经处理完毕' },
      { kind: 'decision', text: '使用只追加账本' }, { kind: 'finding', text: '定位到重复写入' },
      { kind: 'todo', text: '检查后续反馈' }, { pin: true, text: '重要约定请保留' },
      { starred: true, text: '星标内容' },
    ], 'labels'),
  ])
  bootstrapLibrary(box.opts)
  using db = openLibraryDb(box.dbPath)
  const all = cards(db)
  assert.equal(all.length, 6)
  assert.equal(all.filter(c => c.confidence === .88).length, 5)
  assert.equal(all.filter(c => c.kind === 'open_thread').length, 1)
  assert.ok(all.every(c => c.status === 'active' && c.evidence_refs.length && c.origin === 'cold_start'))
  assert.equal(all.find(c => c.kind === 'dead_end').evidence_refs.length, 2)
  assert.ok(all.some(c => c.pinned === 1))
})

function archive(db, box, extra = {}) {
  return archiveCard(db, box.cardsLogPath, {
    kind: 'playbook', title: '在边界处缓冲', summary: '保留未完成的记录并等待下一批内容。',
    anchors: { file: ['src/parts/collector.mjs'] }, cwd, confidence: .72, ...extra,
  }, box.opts).card
}

function select(db, event, options = {}) {
  const ctx = { adapter: 'codex', sid: 'sample', cwd, ts: Date.now(), ...event }
  return evaluateInjection(db, ctx, { config: { mode: 'auto', ...options } }).selected
}

test('precise file path needs no FTS overlap, same directory and same basename alone cannot qualify', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const card = archive(db, box)
  const read = (file, workspace = cwd) => select(db, { eventType: 'tool_read', cwd: workspace, tool: { paths: [file] } })
  const [match] = read('src/parts/collector.mjs')
  assert.equal(match.card.id, card.id)
  assert.equal(match.channel, 'anchor')
  assert.equal(match.score, .72)
  assert.equal(computeUtility(card), 1)
  assert.equal(computeUtility({ opened_count: 0, injected_count: 4 }), .55)
  assert.equal(computeUtility({ opened_count: 10, injected_count: 0 }), 1.2)
  assert.deepEqual(read('src/parts/other.mjs'), [])
  assert.deepEqual(read('other/collector.mjs'), [])
  assert.deepEqual(read('src/parts/collector.mjs', 'E:/two/app'), [])
  assert.deepEqual(read('src/parts/collector.mjs', 'C:/old/app'), [])
  assert.deepEqual(read('src/parts/collector.mjs', 'app'), [])
  assert.equal(read('E:\\ONE\\APP\\src\\parts\\collector.mjs')[0].card.id, card.id)
  assert.deepEqual(read('E:/two/app/src/parts/collector.mjs'), [])
  db.prepare('UPDATE cards SET injected_count=4').run()
  assert.equal(read('src/parts/collector.mjs')[0].card.id, card.id)
})

test('T1 symbols, T3 command/error requirement, platform and command exclusions, and replacement', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const anchors = { file: ['config/app.json'], cmd: ['npm run build'], symbol: ['verifyExport'], error: ['Z_DATA_ERROR'] }
  const old = archive(db, box, { anchors, kind: 'dead_end', confidence: .98 })
  const current = archive(db, box, { anchors, kind: 'dead_end', confidence: .98,
    summary: '检查导出的内容', supersedes: old.id,
    exclusions: ['os:linux', 'cmd:npm run skip', 'file:docs/*.md', '纯静态页面'],
  })
  const prompt = text => select(db, { eventType: 'prompt', platform: 'win32', text })
  const fail = tool => select(db, { eventType: 'tool_fail', platform: 'win32', tool })
  assert.equal(prompt('检查 verifyExport 的结果')[0].card.id, current.id)
  assert.deepEqual(prompt('仅处理纯静态页面 verifyExport'), [])
  assert.deepEqual(prompt('继续'), [])
  assert.equal(fail({ errorText: '2026-12-01T11:33:11Z Z_DATA_ERROR' })[0].card.id, current.id)
  assert.equal(fail({ command: 'npm run build' })[0].card.id, current.id)
  assert.deepEqual(fail({ paths: ['config/app.json'] }), [])
  assert.deepEqual(fail({ command: 'npm run skip', errorText: 'Z_DATA_ERROR' }), [])
  assert.deepEqual(fail({ errorText: 'Z_DATA_ERROR', paths: ['docs/a.md'] }), [])
  assert.deepEqual(select(db, { eventType: 'tool_write', platform: 'linux', tool: { command: 'npm run build' } }), [])
  assert.equal(select(db, { eventType: 'tool_write', platform: 'win32', tool: { command: 'npm run build' } })[0].card.id, current.id)
})

test('T2 does not bridge a short workspace name into a matching full project path', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const legacy = archive(db, box, { cwd: 'app' })
  assert.equal(legacy.ws_hash, '')
  assert.equal(legacy.ws_name, 'app')
  for (const workspace of [cwd, 'E:/two/app', 'C:/old/app']) {
    const event = { eventType: 'tool_read', cwd: workspace, tool: { paths: ['src/parts/collector.mjs'] } }
    assert.deepEqual(select(db, event), [])
  }
})

test('global basename isolation, pinned noise and explicit file exclusions', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const scoped = archive(db, box, { exclusions: ['file:src/parts/collector.mjs'] })
  const read = (file, workspace = cwd) => select(db, { eventType: 'tool_read', cwd: workspace, tool: { paths: [file] } })
  assert.deepEqual(read('src/parts/collector.mjs'), [])
  db.prepare("UPDATE cards SET exclusions_json='[]' WHERE id=?").run(scoped.id)
  assert.equal(read('src/parts/collector.mjs')[0].card.id, scoped.id)
  assert.deepEqual(read('src/parts/collector.mjs', 'E:/one/other'), [])
  archive(db, box, { scope: 'global', anchors: { file: ['lib/index.js'] }, confidence: 1 })
  assert.deepEqual(read('other/index.js', 'E:/one/other'), [])
  assert.equal(read('lib/index.js', 'E:/one/other').length, 1)
  for (const file of ['node_modules/x/app.js', 'build/dist/test.mjs', '.git/hooks/x', 'package-lock.json', 'app.dll']) {
    archive(db, box, { anchors: { file: [file] }, pinned: true })
    assert.deepEqual(read(file), [])
  }
})

test('call slip budgets UTF-8 bytes across CJK and astral symbols while preserving ID, boundaries and read instruction', () => {
  const card = {
    id: 'C-0123abcd', kind: 'playbook', summary: '缓存分批🪁'.repeat(45), action_hint: '先核验'.repeat(42),
    conditions: ['匹配分支'], exclusions: ['已迁移', '排除'.repeat(80)],
  }
  for (const maxBytes of [320, 240, 180, 112]) {
    const slip = renderCallSlip(card, { key: '目录🧩'.repeat(64), trigger: 'T2_read' }, { maxBytes })
    assert.ok(Buffer.byteLength(slip) <= maxBytes)
    assert.ok(slip.includes('#' + card.id))
    assert.match(slip, /可能适用须?先调 library_read/)
    assert.ok(slip.includes('library_read("C-0123abcd") 核对原文'))
    assert.match(slip, /排除.*填 NONE。$/)
    assert.ok(!slip.includes('\uFFFD') && slip.isWellFormed())
    if (maxBytes === 320) assert.ok(slip.includes('已迁移'))
  }
  assert.equal(renderCallSlip(card, { key: 'x' }, { maxBytes: 16 }), '')
  assert.equal(renderCallSlip(card, {}, { maxBytes: NaN }), renderCallSlip(card))
})

test('compact slips retain the conditional read instruction even at the byte boundary', () => {
  const card = { id: 'C-0123abcd', kind: 'dead_end', summary: '中文🪁'.repeat(80) }
  const minimum = '[#C-0123abcd]\n可能适用先调 library_read("C-0123abcd") 核对原文；排除填 NONE。'
  const maxBytes = Buffer.byteLength(minimum)
  assert.equal(renderCallSlip(card, {}, { maxBytes }), minimum)
  assert.equal(renderCallSlip(card, {}, { maxBytes: maxBytes - 1 }), '')
})

test('full slips distinguish an index summary from verified evidence', () => {
  const card = { id: 'C-0123abcd', kind: 'playbook', summary: '同一批次允许重传。'.repeat(30) }
  const slip = renderCallSlip(card, { key: 'src/sink.mjs' }, { maxBytes: 1024 })
  assert.ok(slip.startsWith('[记忆索书单 #C-0123abcd | playbook | 命中: src/sink.mjs]'))
  assert.ok(slip.includes('\n摘要(非全文): 同一批次'))
  assert.ok(slip.endsWith('可能适用须先调 library_read("C-0123abcd") 核对原文与参数；明确不适用可直接排除，编号填 NONE。'))
  assert.doesNotMatch(slip, /结论:|停搜|勿查旧库/)
  assert.ok(Buffer.byteLength(slip) <= 320)
})

test('T1 never ranks shared path tokens as independent evidence for a sibling file', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const target = archive(db, box)
  archive(db, box, { title: '另一个文件', summary: '对于 src/parts/unrelated.mjs 使用显式长度。',
    confidence: .88, anchors: { file: ['src/parts/unrelated.mjs'] } })
  const prompt = text => select(db, { eventType: 'prompt', text })
  assert.equal(prompt('请检查 src/parts/collector.mjs 的边界处理')[0].card.id, target.id)
  assert.deepEqual(prompt('请检查 src/parts/new.mjs 的边界处理'), [])
})

test('review: exit codes cannot join different commands sharing a testPath', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const cmd = { who: 'tool', testPath: 'suite.mjs', command: 'npm test --suite fail', exitCode: 1 }
  box.write('codex/stream.jsonl', session([cmd, write, { ...cmd, exitCode: 0, command: 'npm test --suite other' }, summary]))
  syncSources(db, box.opts)
  assert.equal(cards(db).length, 0)
  box.write('codex/stream.jsonl', session([cmd, write, { ...cmd, exitCode: 0 }, summary], 'second'), true)
  syncSources(db, box.opts)
  assert.equal(cards(db).length, 1)
})

test('review: middle of a tools batch can contain an already indexed summary from the stream', () => {
  for (const batchSize of [32, 2, 1]) {
    using box = sandbox()
    using db = openLibraryDb(box.dbPath)
    box.write('codex/stream.jsonl', session([{ ...summary, ts: 4 }]))
    syncSources(db, box.opts)
    box.write('codex/tools.jsonl', session([failed, write, passed, { tool: 'Read', paths: ['other.js'], ts: 5 }]))
    while (syncSources(db, { ...box.opts, maxTotalRows: batchSize }).bytesRead) {}
    assert.equal(cards(db).length, 1, 'batch size ' + batchSize)
    assert.deepEqual(cards(db)[0].evidence_refs, ['codex:tools:1', 'codex:tools:2', 'codex:tools:3', 'codex:1'])
  }
})

test('T3 rejects unrelated npm scripts and prompt symbols cannot be fabricated from another path', () => {
  using box = sandbox()
  using db = openLibraryDb(box.dbPath)
  const card = archive(db, box, { kind: 'dead_end', anchors: { cmd: ['npm run build'] } })
  assert.deepEqual(select(db, { eventType: 'tool_fail', tool: { command: 'npm run lint' } }), [])
  assert.equal(select(db, { eventType: 'tool_fail', tool: { command: 'npm run build -- --dry' } })[0].card.id, card.id)
  const pathCard = archive(db, box, { anchors: { file: ['src/stable.js'] } })
  assert.equal(select(db, { eventType: 'prompt', text: '请修复src/stable.js中的问题' })[0].card.id, pathCard.id)
  assert.equal(select(db, { eventType: 'prompt', text: '请修复 src/stable.js.' })[0].card.id, pathCard.id)
})

test('live replacement discards a pending correction when its physical line changes', () => {
  using box = sandbox()
  const file = 'custom/stream.jsonl'
  const warning = { who: 'user', text: '禁止直接读取 src/unsafe.mjs 中的全部字段。' }
  box.write(file, session([warning]))
  assert.equal(bootstrapLibrary(box.opts).cards, 0)
  box.write(file, session([{ text: '无关内容' }, warning], 'new'))
  using db = openLibraryDb(box.dbPath)
  syncSources(db, box.opts)
  const [draft] = cards(db)
  assert.equal(draft.status, 'draft')
  assert.deepEqual(draft.evidence_refs, ['custom:2'])
  box.write(file, session([warning], 'third'), true)
  syncSources(db, box.opts)
  assert.equal(getCard(db, draft.id).status, 'active')
  assert.deepEqual(getCard(db, draft.id).evidence_refs, ['custom:2', 'custom:3'])
})
