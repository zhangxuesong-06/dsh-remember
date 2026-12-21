import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createCapture } from '../mem-capture.mjs'
import { openJournal } from '../mem-journal-write.mjs'
import { snapshot, readBlob, artifactPaths } from '../mem-artifacts.mjs'
import { injectBackground } from '../mem-context.mjs'
import { setupMemory } from '../mem-plugin.mjs'
import { caseSource, closeCaseIndexCache, runCaseSync } from '../memory-case-index.mjs'
import * as caseTools from '../memory-case-hint.mjs'

const base = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA, 'Temp/opencode') : os.tmpdir()
fs.mkdirSync(base, { recursive: true })
const root = fs.mkdtempSync(path.join(base, 'memory-test-'))
process.env.OPENCODE_MEM_HOME = root
process.env.MEMORY_DISABLE_MAINTENANCE = '1'
const core = await import('../mem-core.mjs')
beforeEach(() => { closeCaseIndexCache(); fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root) })
after(() => { closeCaseIndexCache(); fs.rmSync(root, { recursive: true, force: true }) })

test('完整保存长回答中部和尾部；相同开头不合并；来源事件重放幂等', () => {
  const c = createCapture(core, root)
  const long = '开头'.repeat(3000) + '中部必须保留' + '末尾'.repeat(3000)
  c.user('s', 'u1', '继续', 1)
  c.user('s', 'u2', '继续', 2)
  const a = c.assistant('s', 'a1', 0, long, 3)
  c.assistant('s', 'a1', 0, long, 3)
  c.assistant('s', 'a2', 0, long + '另一种实现', 4)
  assert.equal(core.readAll().length, 4)
  assert.equal(core.getRecord(a.seq).text, long)
  assert.equal(core.trace('中部必须保留').length, 2)
  assert.equal(core.verify().status, 'OK')
})
test('跨进程检查点能跳过旧行解析，仍校验旧字节、最大编号和重复事件', () => {
  const append = (dedupeKey, beforeAppend) => core.journal.append('stream.jsonl', { text: 'fresh' }, { dedupeKey, beforeAppend })
  const prefix = '{"text":"legacy","seq":84,"eventKey":"old"}'
  fs.writeFileSync(core.STREAM, prefix + '\n{"text":"second","seq":3}')
  assert.equal(append('first').seq, 85)
  const parse = JSON.parse
  try {
    JSON.parse = (text, ...args) => {
      assert.notEqual(text, prefix, 'verified history should not be reparsed')
      return parse(text, ...args)
    }
    assert.equal(append('unique').seq, 86)
  } finally { JSON.parse = parse }
  assert.equal(append('old').seq, 84)
  assert.equal(append('using-history', rows => assert.equal(rows.length, 4)).seq, 87)
  const checkpoint = path.join(root, 'integrity.json')
  const saved = JSON.parse(fs.readFileSync(checkpoint, 'utf8'))
  saved.files['stream.jsonl'].maxSeq = 2
  fs.writeFileSync(checkpoint, JSON.stringify(saved))
  assert.equal(append('after-stale-metadata').seq, 88)
  const original = fs.readFileSync(core.STREAM, 'utf8')
  fs.writeFileSync(core.STREAM, original.replace('legacy', 'edited'))
  assert.throws(() => append('unseen'), /checkpointed bytes changed/)
  fs.writeFileSync(core.STREAM, original + '{"text":"pending"}\n')
  assert.throws(() => append('pending'), /Uncheckpointed tail/)
})

test('OpenCode 追加后复用已核对的历史，外部追加不能丢，返回值保持落盘形态', () => {
  const first = core.append({ text: '旧行', sid: 'past', eventKey: 'old' })
  const before = core.readAll()
  const prefix = JSON.stringify(first)
  const parse = JSON.parse
  let reparsed = false
  try {
    JSON.parse = (line, ...args) => {
      if (line === prefix) reparsed = true
      return parse(line, ...args)
    }
    const next = core.append({ text: '新行', source: { tag: 'new', unused: undefined } })
    next.source.tag = 'changed'
    assert.deepEqual(core.readAll()[1].source, { tag: 'new' })
  } finally { JSON.parse = parse }
  assert.equal(reparsed, false)
  assert.equal(before.length, 1)
  core.journal.append('stream.jsonl', { text: '另一个写入者' })
  core.append({ text: '最后一行' })
  assert.deepEqual(core.readAll().map(r => r.text), ['旧行', '新行', '另一个写入者', '最后一行'])
})

test('OpenCode 切换账本时同 ID 不同正文不能沿用旧索引', () => {
  fs.writeFileSync(core.STREAM, '{"id":"same","text":"quartz"}\n')
  assert.equal(core.recall('quartz').length, 1)
  fs.writeFileSync(core.STREAM, '{"id":"same","text":"pluto"}\n{"text":"other"}\n')
  assert.equal(core.recall('quartz').length, 0)
  assert.equal(core.recall('pluto')[0]?.id, 'same')
})

test('旧账本转义过的事件键仍只写一次', () => {
  fs.writeFileSync(core.STREAM, '{"eventKey":"\\u0061bc","seq":9,"text":"legacy"}\n')
  core.journal.append('stream.jsonl', { text: 'next' })
  const result = core.journal.append('stream.jsonl', { text: 'duplicate' }, { dedupeKey: 'abc' })
  assert.equal(result.seq, 9)
  assert.equal(core.readAll().length, 2)
})

test('工具彩色输出和 Windows 路径不触发全文解析，跨块转义键仍查重', context => {
  const first = JSON.stringify({ text: 'C:\\users\\logs \x1b[32mOK\x1b[0m' })
  const head = first + '\n{"eventKey":"'
  fs.writeFileSync(core.STREAM, head.padStart(256 * 1024 - 3) + '\\u0062","text":"old"}\n')
  const append = dedupeKey => core.journal.append('stream.jsonl', { text: 'new' }, { dedupeKey })
  append('enroll')
  assert.equal(append('b').text, 'old')
  fs.writeFileSync(core.TOOLS, first + '\n')
  core.journal.append('tools.jsonl', { text: 'enroll' })
  const parse = JSON.parse
  context.mock.method(JSON, 'parse', (line, ...args) => {
    assert.notEqual(line, first)
    return parse(line, ...args)
  })
  core.journal.append('tools.jsonl', { text: 'new' }, { dedupeKey: 'new' })
})

test('同步后的首条用户消息按字节验账，重投、恢复旧会话及助手去重仍有效', context => {
  const first = createCapture(core, root)
  first.user('prior', 'u1', 'earlier')
  first.assistant('prior', 'a1', 0, 'first answer')
  first.user('prior', 'u2', 'later')
  assert.equal(core.journal.sync().status, 'OK')
  const capture = createCapture(core, root)
  const read = fs.readFileSync
  const observer = context.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, core.STREAM, '首条消息不应先构造整本历史')
    return read(file, ...args)
  })
  const row = capture.user('fresh', 'u3', 'now')
  assert.equal(capture.user('fresh', 'u3', 'now').id, row.id)
  observer.mock.restore()
  assert.equal(capture.latestTurn('fresh'), 'u3')
  assert.equal(capture.latestTurn('prior'), 'u2')
  capture.user('prior', 'u1', 'earlier')
  assert.equal(capture.latestTurn('prior'), 'u2')
  capture.assistant('prior', 'a1', 1, 'first answer')
  assert.equal(core.readAll().length, 4)
})

test('OpenCode 恢复当前会话和生成任务时不解析无关会话的消息或工具', t => {
  const first = createCapture(core, root)
  first.user('foreign', 'u', 'irrelevant-message')
  first.before({ sessionID: 'foreign', id: 'irrelevant-tool', tool: 'test', input: {} })
  first.user('active', 'request', 'current')
  first.assistant('active', 'answer', 0, '原始回答')
  const tool = { sessionID: 'active', id: 'shared', tool: 'test', input: {} }
  const call = first.before(tool)
  const resumed = createCapture(core, root)
  let unrelated = 0
  const parse = JSON.parse
  const observation = t.mock.method(JSON, 'parse', (line, ...args) => {
    if (String(line).includes('irrelevant-')) unrelated++
    return parse(line, ...args)
  })
  assert.equal(resumed.latestTurn('active'), 'request')
  const reply = resumed.assistant('active', 'answer', 1, '原始回答')
  assert.equal(reply.ordinal, 0)
  const result = resumed.after({ ...tool, status: 'completed', result: 'ok' })
  assert.equal(result.callEventID, call.id)
  assert.equal(result.turnID, 'request')
  const episode = resumed.finish('active')
  assert.deepEqual(episode.answerIDs, [reply.id])
  assert.deepEqual(episode.toolEventIDs, [call.id, result.id])
  observation.mock.restore()
  assert.equal(unrelated, 0)
  assert.equal(resumed.latestTurn('foreign'), 'u')
  assert.equal(core.verify().status, 'OK')
})

test('按会话回读兼容跨块长行、旧转义、尾行和其他进程的追加', () => {
  const sid = 'active/轨道🚉'
  const long = { sid, text: '跨块🚉'.repeat(40000) }
  const rows = [
    '\uFEFF' + JSON.stringify({ sid, text: '首行' }),
    JSON.stringify({ sid: 'unrelated', text: sid }),
    JSON.stringify(long),
    '{"sid":"\\u0061ctive\\/轨道🚉","text":"转义"}',
    '{"sid":"active/轨道🚉","text":',
    JSON.stringify({ sid, text: '尾行' }),
  ]
  fs.writeFileSync(core.STREAM, rows.join('\r\n'))
  const expected = [{ sid, text: '首行' }, long, { sid, text: '转义' }, { sid, text: '尾行' }]
  assert.deepEqual(core.readSession(sid), expected)
  assert.deepEqual(core.readSession(sid, true), [])
  assert.deepEqual(core.readSession('missing'), [])
  assert.deepEqual(core.readAll().filter(r => r.sid === sid), expected)
  assert.deepEqual(core.readSession(sid), expected)
  const extra = { sid, text: '追加' }
  fs.appendFileSync(core.STREAM, '\n' + JSON.stringify(extra) + '\n')
  assert.deepEqual(core.readSession(sid), [...expected, extra])
})

test('重新收到超出事件缓存的旧消息时，后续工具仍归属最新一轮', () => {
  const first = createCapture(core, root)
  const old = first.user('s', 'early', 'earlier')
  core.appendReplay(Array.from({ length: 5000 }, (_, i) => ({ who: 'system', eventKey: `item:${i}`, text: 'entry' })))
  first.user('s', 'latest', 'current')
  const resumed = createCapture(core, root)
  assert.equal(resumed.latestTurn('s'), 'latest')
  assert.equal(resumed.user('s', 'early', 'earlier').id, old.id)
  assert.equal(resumed.latestTurn('s'), 'latest')
})

test('仅依赖当前轮的追加在新轮跳过历史解析，匹配或转义时检查原记录', () => {
  const append = (turnID, check) => core.journal.append('stream.jsonl', { text: 'cue', turnID }, {
    dedupeKey: 'event-' + turnID, historyKey: turnID, beforeAppend: check,
  })
  fs.writeFileSync(core.TOOLS, '{"text":"legacy","turnID":"\\u006fbserved"}\n')
  core.journal.append('tools.jsonl', { text: 'later' })
  core.journal.append('tools.jsonl', { text: 'tool' }, {
    historyKey: 'observed', beforeAppend: rows => assert.equal(rows[0].turnID, 'observed'),
  })
  append('earlier')
  append('brand-new', rows => assert.equal(rows.length, 0))
  append('earlier', () => assert.fail('duplicate event'))
  core.journal.append('stream.jsonl', { text: 'revised' }, {
    dedupeKey: 'revision', historyKey: 'earlier', beforeAppend: rows => assert.equal(rows.length, 2),
  })
})

test('同一消息的 observed/final 同文只留一条；recall 视图去重', () => {
  const c = createCapture(core, root)
  c.user('s', 'u', '问', 1)
  c.assistant('s', 'm1', 0, '同一段最终回答', 2, null, 'observed')
  c.assistant('s', 'm1', 0, '同一段最终回答', 3, null, 'text-ended')
  c.assistant('s', 'm1', 1, '同一段最终回答', 4, null, 'completed')
  assert.equal(core.trace('同一段最终回答').length, 1)
  core.append({ who: 'assistant', kind: 'message', sid: 's', messageID: 'm2', ordinal: 0, text: '重复视图测试内容足够长，用来验证派生去重。' })
  core.append({ who: 'assistant', kind: 'message', sid: 's', messageID: 'm2', ordinal: 0, text: '重复视图测试内容足够长，用来验证派生去重。' })
  const hits = core.recall('重复视图测试内容', { n: 5 })
  assert.equal(hits.filter((h) => h.text.includes('重复视图测试内容')).length, 1)
})

test('空的规范会话快照不会阻止后续补记可见正文', () => {
  const capture = createCapture(core, root)
  const user = { id: 'u', type: 'user', text: '' }
  const assistant = { id: 'a', type: 'assistant', time: { created: 1 }, content: [] }
  capture.messages('s', [user, assistant])
  capture.messages('s', [
    { ...user, text: '合成问题' },
    { ...assistant, content: [{ type: 'text', text: '中断前已显示的回答' }] },
  ])
  assert.deepEqual(core.readAll().map((row) => [row.text, row.turnID]), [
    ['合成问题', 'u'], ['中断前已显示的回答', 'u'],
  ])
})

test('仅空白变化的最终回答保留原有排版和原文', () => {
  const capture = createCapture(core, root)
  capture.assistant('s', 'a', 0, 'result value', 1, 'u', 'observed')
  const final = capture.assistant('s', 'a', 0, 'result\n    value', 2, 'u', 'completed')
  assert.equal(core.getRecord(final.seq).text, 'result\n    value')
  assert.equal(final.completion, 'completed')
})

test('默认回忆不把 episode 摘要排到原话前面', () => {
  core.append({ who: 'assistant', kind: 'message', text: '缓存方案用本地文件，这是当时的原话。' })
  core.append({ who: 'system', kind: 'episode', text: '任务摘录：缓存方案用本地文件。' })
  const hits = core.recall('缓存方案 本地文件', { n: 5 })
  assert.ok(hits.length >= 1)
  assert.notEqual(hits[0].kind, 'episode')
})

test('成功写入关联前后版本；失败写入只有错误证据', () => {
  const c = createCapture(core, root), file = path.join(root, 'feature.js')
  fs.writeFileSync(file, 'version one')
  c.user('s', 'u', '实现缓存功能', 1)
  const e = { sessionID: 's', id: 'call', messageID: 'a', tool: 'edit', input: { path: file } }
  c.before(e)
  assert.equal(core.readAll().filter((r) => r.kind === 'artifact').length, 0)
  fs.writeFileSync(file, 'version two')
  c.after({ ...e, status: 'completed', result: { content: 'done' } })
  c.after({ ...e, status: 'completed', result: { content: 'done' } })
  const artifacts = core.readAll().filter((r) => r.kind === 'artifact')
  assert.equal(artifacts.length, 1)
  assert.equal(readBlob(root, artifacts[0].versions.before.sha256).toString(), 'version one')
  assert.equal(readBlob(root, artifacts[0].versions.after.sha256).toString(), 'version two')
  c.before({ ...e, id: 'failed' })
  c.after({ ...e, id: 'failed', status: 'error', error: new Error('permission denied') })
  assert.equal(core.readAll().filter((r) => r.kind === 'artifact').length, 1)
  assert.equal(core.readTools().filter((r) => r.phase === 'error').length, 1)
  assert.match(core.readTools().find((r) => r.phase === 'error').error, /permission denied/)
  assert.equal(core.verify().status, 'OK')
})

test('投影中断后从持久化结果恢复，不重复记产物；任务摘要链接事实和完整回答', () => {
  let fail = true
  const c = createCapture({ ...core, append: (r) => {
    if (r.kind === 'artifact' && fail) { fail = false; throw new Error('simulated interruption') }
    return core.append(r)
  } }, root)
  c.user('s', 'u', '实现缓存', 1)
  const file = path.join(root, 'cache.js')
  const e = { sessionID: 's', id: 'call', tool: 'write', input: { path: file } }
  c.before(e)
  fs.writeFileSync(file, 'cache implementation')
  assert.throws(() => c.after({ ...e, status: 'completed', result: { content: 'saved' } }), /simulated/)
  c.replay(); c.replay()
  assert.equal(core.readAll().filter((r) => r.kind === 'artifact').length, 1)
  const answer = c.assistant('s', 'a', 0, '选择这个方案的原因是本地运行；实现细节在 cache.js。', 3)
  const episode = c.finish('s')
  c.finish('s'); c.replay()
  assert.equal(core.readAll().filter((r) => r.kind === 'episode').length, 1)
  assert.ok(episode.answerIDs.includes(answer.id))
  assert.equal(episode.source.inferredReason, false)
  assert.notEqual(core.trace('选择这个方案')[1]?.attribution, '我说的')
})

test('重放在同一次验账中补齐缺项并去重，保留另一个写入者已追加的原文', (context) => {
  const realFile = path.join(root, 'artifact.txt')
  fs.writeFileSync(realFile, 'synthetic file content')
  const saved = snapshot(root, realFile)
  assert.equal(saved.state, 'saved')
  const capture = createCapture(core, root)
  core.appendTool({ sid: 'synthetic', phase: 'completed', tool: 'write', files: [{ path: realFile }] })
  for (let i = 1; i <= 3; i++) {
    const result = { id: `historical-result-${i}`, sid: 'synthetic', phase: 'completed', tool: 'write', files: [
      { path: path.join(root, `file-${i}.txt`), before: { state: 'missing' }, after: saved },
    ] }
    core.appendTool(result)
    if (i === 2) core.appendTool(result)
  }
  core.journal.append('episodes.jsonl', { text: '任务摘要', kind: 'episode', ts: 1 })
  core.journal.append('marks.jsonl', { text: '手工标记' })
  core.journal.append('stream.jsonl', { id: 'from-another-writer', text: '重放前由另一写入者提交' })

  const originalRead = fs.readFileSync
  let scans = 0
  const read = context.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === core.STREAM) scans++
    return originalRead(...args)
  })
  assert.equal(capture.replay(), 4)
  assert.equal(scans, 1)
  const bytes = originalRead(core.STREAM)
  const checkpoint = originalRead(path.join(root, 'integrity.json'))
  scans = 0
  assert.equal(capture.replay(), 4)
  assert.equal(scans, 1)
  read.mock.restore()

  const rows = core.readAll()
  assert.deepEqual(rows.map(row => row.seq), [1, 2, 3, 4, 5, 6])
  assert.equal(rows[0].id, 'from-another-writer')
  assert.deepEqual(rows.slice(1).map(row => row.kind), ['artifact', 'artifact', 'artifact', 'episode', 'note'])
  assert.deepEqual(fs.readFileSync(core.STREAM), bytes)
  assert.deepEqual(fs.readFileSync(path.join(root, 'integrity.json')), checkpoint)
  assert.equal(core.verify().status, 'OK')
})

test('流式验账保留跨块中文、行号、损坏前缀和正文指纹，不把整个账本装入内存', t => {
  const line = JSON.stringify({ seq: 1, text: '大行🌏'.repeat(34000) })
  const original = '\uFEFF' + line + '\r\n\n{"seq":7,"text":"旧行"}'
  fs.writeFileSync(core.STREAM, original)
  assert.equal(core.syncIntegrity().status, 'OK')
  const read = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, core.STREAM)
    return read(file, ...args)
  })
  const good = core.journal.verify()
  assert.equal(good.status, 'OK')
  assert.equal(good.files['stream.jsonl'].records, 2)
  fs.appendFileSync(core.STREAM, '\n{"text":"新行"}\n')
  assert.equal(core.journal.verify().status, 'PENDING')
  fs.writeFileSync(core.STREAM, original.replace('旧行', '改动') + '\n[]\n{"seq":8,"text":"bad","hash":"wrong"}\n{')
  const damaged = core.journal.verify()
  assert.equal(damaged.status, 'BAD')
  assert.deepEqual(damaged.problems.map(({ line, id, reason }) => [line, id, reason]), [
    [4, undefined, 'invalid JSON record'], [6, undefined, 'invalid JSON record'],
    [undefined, undefined, 'checkpointed bytes changed, deleted or reordered'], [undefined, 8, 'text hash mismatch'],
  ])
  fs.truncateSync(core.STREAM, 0)
  assert.equal(core.journal.verify().problems[0].reason, 'truncated or missing file')
})

test('大库重放已齐全时不占写锁，缺项只补一次，仍拒绝坏前缀和未接纳尾部', t => {
  const capture = createCapture(core, root)
  core.append({ text: 'x'.repeat(2 ** 21) })
  core.journal.append('marks.jsonl', { id: 'a', text: '补记中文🚀' })
  core.journal.append('marks.jsonl', { id: 'a', text: '同一事件' })
  core.journal.append('tools.jsonl', { phase: 'call', summary: '历史'.repeat(30000) })
  const { mkdirSync, readFileSync } = fs
  const fullReads = []
  let locks = 0
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (dir === path.join(root, '.journal-lock')) locks++
    return mkdirSync(dir, ...args)
  })
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === core.STREAM || file === core.TOOLS) fullReads.push(file)
    return readFileSync(file, ...args)
  })
  capture.replay()
  assert.equal(locks, 1)
  const bytes = readFileSync(core.STREAM)
  assert.ok(bytes.includes('补记中文🚀'))
  assert.ok(!bytes.includes('同一事件'))
  capture.replay()
  assert.equal(locks, 1)
  assert.deepEqual(fullReads, [])
  assert.deepEqual(readFileSync(core.STREAM), bytes)
  fs.appendFileSync(core.STREAM, '{}\n')
  assert.throws(() => capture.replay(), /Uncheckpointed tail/)
  bytes[bytes.indexOf('xxx')] = 121
  fs.writeFileSync(core.STREAM, bytes)
  assert.throws(() => capture.replay(), /Integrity failure/)
  assert.deepEqual(readFileSync(core.STREAM), bytes)
})

test('预扫描后若有人换成空账本，重放必须按锁内版本重新去重', t => {
  const capture = createCapture(core, root)
  core.append({ text: 'x'.repeat(2 ** 21), eventKey: 'mark:one' })
  core.journal.append('marks.jsonl', { id: 'one', text: '旧库已有' })
  core.journal.append('marks.jsonl', { id: 'two', text: '旧库缺少' })
  const mkdir = fs.mkdirSync
  let replaced = false
  t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
    if (!replaced && dir === path.join(root, '.journal-lock')) {
      replaced = true
      fs.writeFileSync(core.STREAM, '')
      fs.unlinkSync(path.join(root, 'integrity.json'))
      core.syncIntegrity()
    }
    return mkdir(dir, ...args)
  })
  capture.replay()
  assert.ok(replaced)
  assert.deepEqual(core.readAll().map(row => [row.seq, row.text]), [[1, '旧库已有'], [2, '旧库缺少']])
  assert.equal(core.journal.verify().status, 'OK')
})

test('OpenCode 挂载不读账本，首次显式查询补齐投影', async (context) => {
  const mode = process.env.MEMORY_CASE_RECALL
  process.env.MEMORY_CASE_RECALL = 'off'
  context.after(() => {
    if (mode === undefined) delete process.env.MEMORY_CASE_RECALL
    else process.env.MEMORY_CASE_RECALL = mode
  })
  core.append({ who: 'user', sid: 'old', messageID: 'prior', text: '启动前的原话' })
  core.journal.append('marks.jsonl', { text: '需要投影的标记' })
  const read = fs.readFileSync
  let scans = 0
  let readTool
  const observer = context.mock.method(fs, 'readFileSync', (...args) => {
    if (args[0] === core.STREAM || String(args[0]) === path.join(root, 'tools.jsonl')) scans++
    return read(...args)
  })
  const registration = Promise.withResolvers()
  const pendingHooks = []
  const hook = name => { pendingHooks.push(name); return registration.promise }
  const ctx = { location: { directory: root }, session: { hook }, tool: { hook, transform(register) {
    register({ namespace() {}, add(tool) { if (tool.name === 'read') readTool = tool.execute } })
  } } }
  const mounting = setupMemory(ctx, core)
  await new Promise(resolve => setImmediate(resolve))
  const startedBeforeAcknowledgement = pendingHooks.slice()
  registration.resolve()
  const dispose = await mounting
  assert.deepEqual(startedBeforeAcknowledgement, ['prompt', 'context', 'compaction', 'execute.before', 'execute.after', 'experimental.idle'])
  assert.equal(scans, 0)
  observer.mock.restore()
  assert.match((await readTool({ ref: '2' })).content, /需要投影的标记/)
  await dispose()
  assert.deepEqual(core.readAll().map(row => row.text), ['启动前的原话', '需要投影的标记'])
})

for (const state of ['modified prefix', 'uncheckpointed tail']) {
  test(`重放遇到 ${state} 时停止补写且不修改现有字节`, () => {
    core.append({ text: 'trusted text' })
    core.journal.append('marks.jsonl', { text: 'missing projection' })
    const original = fs.readFileSync(core.STREAM, 'utf8')
    const changed = state === 'modified prefix' ? original.replace('trusted', 'changed')
      : original + JSON.stringify({ text: 'uncheckpointed' }) + '\n'
    fs.writeFileSync(core.STREAM, changed)
    const checkpoint = fs.readFileSync(path.join(root, 'integrity.json'))
    assert.throws(() => createCapture(core, root).replay(),
      state === 'modified prefix' ? /Integrity failure/ : /Uncheckpointed tail/)
    assert.equal(fs.readFileSync(core.STREAM, 'utf8'), changed)
    assert.deepEqual(fs.readFileSync(path.join(root, 'integrity.json')), checkpoint)
  })
}

for (const change of ['text', 'metadata', 'delete', 'reorder', 'tail', 'invalid']) {
  test(`检查点检测 ${change} 损坏；不接纳坏字节`, () => {
    core.append({ text: 'first', who: 'user' })
    core.append({ text: 'second', who: 'assistant' })
    const file = core.STREAM
    const bytes = fs.readFileSync(file, 'utf8'), lines = bytes.trimEnd().split('\n')
    const changed = change === 'text' ? bytes.replace('first', 'fIrst')
      : change === 'metadata' ? bytes.replace('"who":"user"', '"who":"evil"')
      : change === 'delete' ? lines[1] + '\n'
      : change === 'reorder' ? lines.reverse().join('\n') + '\n'
      : change === 'tail' ? lines[0] + '\n' : bytes + '{broken'
    fs.writeFileSync(file, changed)
    assert.equal(core.verify().status, 'BAD')
    assert.throws(() => core.syncIntegrity(), /Integrity failure/)
    assert.throws(() => core.append({ text: 'third' }), /Integrity failure/)
    assert.equal(fs.readFileSync(file, 'utf8'), changed)
  })
}

test('合法但未提交的尾部需显式接纳；保留原始字节', () => {
  core.append({ text: 'committed' })
  fs.appendFileSync(core.STREAM, JSON.stringify({ text: 'crash tail' }) + '\n')
  const bytes = fs.readFileSync(core.STREAM)
  assert.equal(core.verify().status, 'PENDING')
  assert.throws(() => core.append({ text: 'next' }), /Uncheckpointed tail/)
  core.syncIntegrity()
  assert.equal(core.verify().status, 'OK')
  assert.deepEqual(fs.readFileSync(core.STREAM), bytes)
})

test('老账本接纳只建立当前基线，不冒充历史校验；compact 禁止改写', () => {
  const bytes = Buffer.from(JSON.stringify({ seq: 7, text: 'legacy' }) + '\n')
  fs.writeFileSync(core.STREAM, bytes)
  assert.equal(core.verify().status, 'UNTRACKED')
  core.syncIntegrity()
  assert.equal(core.verify().noHash, 1)
  assert.deepEqual(fs.readFileSync(core.STREAM), bytes)
  assert.throws(() => core.compact({ apply: true }), /只追加/)
})

test('不支持硬链接时仍逐字保存快照，竞争中已有的损坏证据不能覆盖', t => {
  const file = path.join(root, 'binary')
  const bytes = Buffer.from([0, 13, 10, 255])
  fs.writeFileSync(file, bytes)
  let competing
  t.mock.method(fs, 'linkSync', (_, target) => {
    if (competing) fs.writeFileSync(target, 'original')
    throw Object.assign(new Error('links unavailable'), { code: 'EPERM' })
  })
  const saved = snapshot(root, file)
  assert.equal(saved.state, 'saved')
  assert.deepEqual(readBlob(root, saved.sha256), bytes)
  competing = true
  fs.writeFileSync(file, 'another')
  assert.match(snapshot(root, file).error, /corrupt/)
  const blobs = path.join(root, 'blobs')
  const other = fs.readdirSync(blobs).filter(name => name !== saved.sha256)
  assert.equal(other.length, 1)
  assert.equal(fs.readFileSync(path.join(blobs, other[0]), 'utf8'), 'original')
})

test('丢失或损坏的文件版本可检测，大文件快照明确标记跳过', () => {
  const file = path.join(root, 'data.txt')
  fs.writeFileSync(file, 'saved evidence')
  const version = snapshot(root, file)
  core.append({ text: 'artifact', versions: { after: version } })
  assert.equal(snapshot(root, file, 1).state, 'oversize')
  fs.writeFileSync(path.join(root, 'blobs', version.sha256), 'broken')
  assert.equal(core.verify().status, 'BAD')
})

test('同义词单独命中可召回；patch 的增删改和移动路径都能识别', () => {
  core.append({ text: 'vmware implementation' })
  core.addAlias('vmware', '虚拟机')
  assert.ok(core.recall('虚拟机').some((r) => r.text === 'vmware implementation'))
  assert.equal(artifactPaths('functions.apply_patch', { patchText: '*** Add File: a\n*** Update File: b\n*** Move to: c\n*** Delete File: d\n' }, root).length, 4)
  assert.deepEqual(artifactPaths('mcp.ops_replace', { path: 'a' }, root, 'shared'), [path.join(root, 'a')])
  assert.deepEqual(artifactPaths('notebook_edit', { notebook_path: 'b' }, root, 'extended'), [path.join(root, 'b')])
})

test('默认相关优先、新鲜只加分；衰减模式仍偏向新记录', () => {
  const now = Date.now()
  core.append({ who: 'assistant', kind: 'message', sid: 's', messageID: 'old', ts: now - 40 * 864e5,
    text: '缓存方案用本地文件 缓存方案 缓存方案 缓存方案' })
  core.append({ who: 'assistant', kind: 'message', sid: 's', messageID: 'new', ts: now, text: '缓存方案' })
  // 默认 boost：相关的老记录不该因为 40 天前就被埋掉。
  assert.equal(core.recall('缓存方案 本地文件', { n: 2 })[0].messageID, 'old')
  // 需要旧行为时可以显式回到衰减。
  const decay = core.recall('缓存方案 本地文件', { n: 2, rank: { recency: { mode: 'decay' } } })
  assert.equal(decay[0].messageID, 'new')
  const flat = core.recall('缓存方案 本地文件', { n: 2, rank: { recency: { mode: 'decay', floor: 1 } } })
  assert.equal(flat[0].messageID, 'old')
})

test('检索打分可调类别权重；episode 默认仍低于原话', () => {
  const ts = Date.now() - 864e5
  core.append({ who: 'system', kind: 'episode', text: '任务摘录：缓存方案用本地文件', ts })
  core.append({ who: 'assistant', kind: 'message', text: '缓存方案用本地文件', ts })
  const def = core.recall('缓存方案 本地文件', { n: 2 })
  assert.equal(def[0].kind, 'message')
  const boosted = core.recall('缓存方案 本地文件', { n: 2, rank: { kindWeight: { episode: 2 } } })
  assert.equal(boosted[0].kind, 'episode')
})

test('评测工具按「提问 → 当时回答」判定命中，并区分老记录', async () => {
  const { buildCases, evaluate } = await import('../eval-recall.mjs')
  const now = Date.now()
  const rows = [
    { who: 'user', kind: 'message', messageID: 'u1', seq: 1, ts: now, text: '缓存方案用本地文件还是 Redis 集群' },
    { who: 'assistant', kind: 'message', turnID: 'u1', seq: 2, ts: now, text: '用本地文件，不用 Redis。' },
    { who: 'user', kind: 'message', messageID: 'u2', seq: 3, ts: now - 10 * 864e5, text: '另一个问题是什么什么' },
    { who: 'assistant', kind: 'message', turnID: 'u2', seq: 4, ts: now - 10 * 864e5, text: '另一个回答。' },
  ]
  const cases = buildCases(rows)
  assert.equal(cases.length, 2)
  const fake = (q) => (q.includes('缓存')
    ? [{ seq: 9, messageID: 'x', turnID: 'x', text: '噪声' }, { seq: 2, messageID: 'a1', turnID: 'u1', text: '回答' }]
    : [{ seq: 4, messageID: 'a2', turnID: 'u2', text: '回答' }])
  const r = evaluate(cases, {}, now, fake)
  assert.equal(r.all.hit1, 0.5)
  assert.equal(r.all.hit8, 1)
  assert.equal(r.old.n, 1)
  assert.equal(r.old.hit8, 1)
})

test('多个进程并发追加无丢失，来源 ID 去重也跨进程有效', async () => {
  const moduleURL = new URL('../mem-journal.mjs', import.meta.url).href
  await Promise.all([0, 1, 2, 3].map((worker) => new Promise((resolve, reject) => {
    const script = `import {createJournal} from ${JSON.stringify(moduleURL)}; const j=createJournal(${JSON.stringify(root)}); for(let i=0;i<10;i++)j.append('stream.jsonl',{text:'worker '+${worker}+' '+i},{dedupeKey:${JSON.stringify(worker + ':')}+i});j.append('stream.jsonl',{text:'shared'},{dedupeKey:'shared'});`
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { windowsHide: true })
    let errors = ''
    child.stderr.on('data', (b) => { errors += b })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(errors)))
  })))
  const rows = core.readAll()
  assert.equal(rows.length, 41)
  assert.equal(new Set(rows.map((r) => r.seq)).size, 41)
  assert.equal(core.verify().status, 'OK')
})

for (const content of ['original', [{ type: 'text', text: 'original' }, { type: 'image', image: 'example' }]]) {
  test(`背景注入不改原始消息，重复调用不会堆叠：${typeof content}`, () => {
    const original = [{ role: 'user', content }], copy = structuredClone(original)
    const e = { messages: original, system: [] }
    injectBackground(e, 'historical evidence')
    injectBackground(e, 'historical evidence')
    assert.deepEqual(original, copy)
    assert.equal((JSON.stringify(e.messages).match(/<memory-background>/g) || []).length, 1)
  })
}

test('OpenCode 提问原文保留首尾空白，重复钩子和上下文补记不改写已接纳的消息', async t => {
  const hooks = {}
  const text = '  开头🚉\r\n  第二行\t\r\n'
  const hook = (name, fn) => { hooks[name] = fn }
  const cleanup = await setupMemory({
    location: { directory: root },
    session: { hook, context: async () => [{ type: 'user', id: 'u', text }] },
    tool: { hook, transform: fn => fn({ namespace() {}, add() {} }) },
  }, core)
  t.after(cleanup)
  const event = { sessionID: 's', messageID: 'u', prompt: { text } }
  await hooks.prompt(event)
  assert.deepEqual(core.readAll().map(row => row.text), [text])
  await hooks.prompt(event)
  await hooks.prompt({ ...event, messageID: 'blank', prompt: { text: '\r\n \t ' } })
  await hooks.context({ sessionID: 's', messages: [{ role: 'user', content: text }], system: [] })
  assert.deepEqual(core.readAll().map(row => row.text), [text])
  assert.equal(core.verify().status, 'OK')
})

test('插件在文本结束时保存最后回答；续调每次注入，持久历史没有注入内容', async () => {
  const hooks = {}, tools = []
  let finished
  const consumed = new Promise((resolve) => { finished = resolve })
  const canonical = [{ id: 'u', type: 'user', text: '保存最后回答', time: { created: 1 } }]
  const ctx = {
    location: { directory: root },
    session: { hook: async (name, fn) => { hooks[name] = fn; return { dispose() {} } }, context: async () => canonical },
    tool: { hook: async (name, fn) => { hooks[name] = fn; return { dispose() {} } },
      transform: async (fn) => fn({ namespace() {}, add(t) { tools.push(t) } }) },
    event: { async *subscribe() {
      yield { type: 'session.text.ended', location: { directory: root }, created: 2,
        data: { sessionID: 's', assistantMessageID: 'a', ordinal: 0, text: '最后回答含实现细节' } }
      yield { type: 'session.text.ended', location: { directory: root + '-other' }, created: 3,
        data: { sessionID: 's', assistantMessageID: 'foreign', ordinal: 0, text: '别的工作区' } }
      finished()
    } },
  }
  core.setPin('test', 'memory anchor')
  const cleanup = await setupMemory(ctx, core)
  await hooks.prompt({ sessionID: 's', messageID: 'u-new', prompt: { text: '新会话第一句' } })
  await hooks.prompt({ sessionID: 's', messageID: 'u-new', prompt: { text: '新会话第一句' } })
  assert.equal(core.trace('新会话第一句').length, 1)
  await consumed
  assert.equal(core.trace('最后回答含实现细节').length, 1)
  assert.equal(core.trace('别的工作区').length, 0)
  const lengths = []
  for (let i = 0; i < 2; i++) {
    const e = { sessionID: 's', messages: [{ role: 'user', content: '保存最后回答' }], system: [] }
    await hooks.context(e)
    assert.match(e.messages[0].content, /memory-background/)
    lengths.push(e.messages[0].content.length)
    if (i === 1) assert.match(e.messages[0].content, /本轮已给/)
  }
  assert.ok(lengths[1] < lengths[0], `compact=${lengths[1]} full=${lengths[0]}`)
  const noTools = { sessionID: 's', messages: [{ role: 'user', content: '保存最后回答' }], system: [], tools: {} }
  await hooks.context(noTools)
  assert.match(noTools.messages[0].content, /当前模型无记忆工具/)
  const codeMode = { sessionID: 's', messages: [{ role: 'user', content: '保存最后回答' }], system: [], tools: { execute: { description: 'code mode' } } }
  await hooks.context(codeMode)
  assert.match(codeMode.messages[0].content, /mem_read/)
  assert.doesNotMatch(codeMode.messages[0].content, /当前模型无记忆工具/)
  for (const id of ['compact-a', 'compact-b']) {
    await hooks.compaction({ sessionID: 's', id })
    await hooks.compaction({ sessionID: 's', id })
    const resumed = { sessionID: 's', messages: [{ role: 'user', content: '保存最后回答' }], tools: {} }
    await hooks.context(resumed)
    assert.match(resumed.messages[0].content, /memory anchor/)
    assert.doesNotMatch(resumed.messages[0].content, /本轮已给/)
    await hooks.compaction({ sessionID: 's', id })
    const continued = { sessionID: 's', messages: [{ role: 'user', content: '保存最后回答' }] }
    await hooks.context(continued)
    assert.match(continued.messages[0].content, /本轮已给/)
  }
  assert.ok(core.readAll().every((r) => !r.text.includes('memory-background')))
  const read = tools.find((t) => t.name === 'read')
  const row = core.readAll().find((r) => r.who === 'assistant')
  assert.match((await read.execute({ ref: String(row.seq) })).content, /最后回答含实现细节/)
  const recall = tools.find((t) => t.name === 'recall')
  const result = await recall.execute({ query: '最后回答含实现细节', passage: true })
  const [quote] = JSON.parse(result.content)
  assert.equal(quote.ref, `#${row.seq}`)
  assert.deepEqual(JSON.parse((await read.execute({ ref: quote.ref, range: `${quote.start}:${quote.end}` })).content), quote)
  await cleanup()
})

test('工具长输出完整保留；缺少 before 时明确标记未配对', () => {
  const c = createCapture(core, root)
  const output = 'head'.repeat(2000) + 'MIDDLE_EVIDENCE' + 'tail'.repeat(2000)
  const result = c.after({ sessionID: 's', id: 'unpaired', tool: 'shell', status: 'completed', result: { content: output } })
  assert.equal(result.paired, false)
  assert.equal(JSON.parse(core.evidence(result.output.sha256)).content, output)
  assert.equal(core.verify().status, 'OK')
})

test('OpenCode 用宿主 shell ID 核对实际目录，相同命令的并发调用不串账', () => {
  const test = 'verified.test.mjs'
  const other = fs.mkdtempSync(path.join(root, 'shell-scope-'))
  for (const dir of [root, other]) fs.writeFileSync(path.join(dir, test), 'import test from "node:test"; test("verified", () => {})\n')
  const command = `node --test --test-reporter=tap ${test}`
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const { stdout, status } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', test], { cwd: root, env, encoding: 'utf8' })
  assert.equal(status, 0)
  const capture = createCapture(core, root, { caseTools, shellEvents: true })
  const calls = ['local', 'foreign', 'wrong-message', 'missing'].map(id => ({ tool: 'shell', sessionID: 'test',
    messageID: 'assistant', id, input: { command, ...(id === 'foreign' ? { workdir: root } : {}) } }))
  for (const call of calls) capture.before(call)
  for (const call of calls.slice(0, -1).reverse()) capture.shellEvent('shell.created', { info: { id: 'sh-' + call.id,
    command, cwd: call.id === 'foreign' ? other : root, metadata: { sessionID: 'test' } } })
  for (const call of calls.slice(0, -1)) capture.shellEvent('session.tool.progress', { id: call.id, sessionID: 'test',
    assistantMessageID: call.id === 'wrong-message' ? 'other-assistant' : 'assistant', metadata: { shellID: 'sh-' + call.id } })
  const results = calls.map(call => capture.after({ ...call, status: 'completed', result: { content: stdout, exitCode: status } }))
  assert.deepEqual(results.map(row => row.caseTest?.passed), [true, undefined, undefined, undefined])
  assert.ok(results.slice(1).every(row => row.files.length === 0), 'Unconfirmed directories cannot produce local artifacts')
  assert.equal(JSON.parse(core.evidence(core.readTools().find(row => row.callID === 'local' && row.phase === 'call').input.sha256)).workdir, undefined)
})

test('模糊需求在读到回归锚点后、第一次修改前收到可回读的旧案例', async (t) => {
  process.env.MEMORY_CASE_RECALL = 'auto'
  t.after(() => delete process.env.MEMORY_CASE_RECALL)
  const file = 'export.test.mjs'
  const name = 'retries share export_id'
  fs.writeFileSync(path.join(root, file), `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport count from './count.mjs'\ntest('${name}', () => assert.equal(count, 1))\n`)
  const capture = createCapture(core, root, { caseTools })
  capture.user('old', 'old-user', '导出断了再点别多一份', 1)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  for (const count of [2, 1]) {
    fs.writeFileSync(path.join(root, 'count.mjs'), `export default ${count}`)
    const event = { sessionID: 'old', id: 'test-' + count, tool: 'shell', input: { command: `node --test --test-reporter=tap ${file}`, workdir: root } }
    capture.before(event)
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: root, env, encoding: 'utf8' })
    const row = capture.after({ ...event, status: 'completed', result: { content: result.stdout, exitCode: result.status } })
    assert.equal(row.caseTest?.passed, count === 1, JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr, file: row.files[0] }))
  }
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  const hooks = {}, tools = []
  const canonical = [{ id: 'new-user', type: 'user', text: '导出断了再点别多一份', time: { created: Date.now() } }]
  const hook = async (name, fn) => { hooks[name] = fn }
  const cleanup = await setupMemory({ location: { directory: root }, session: { hook, context: async () => canonical },
    tool: { hook, transform: async (fn) => fn({ namespace() {}, add: tool => tools.push(tool) }) } }, core)
  t.after(cleanup)
  const recallCases = () => tools.find(tool => tool.name === 'recall').execute({ query: name, cases: true })
  const manual = await recallCases()
  assert.ok(Buffer.byteLength(manual.content) <= 3072)
  assert.ok(JSON.parse(manual.content).cards.some(card => card.status === 'verified'))
  process.env.MEMORY_CASE_RECALL = 'off'
  try { assert.equal((await recallCases()).content, manual.content) }
  finally { process.env.MEMORY_CASE_RECALL = 'auto' }
  await hooks['execute.before']({ sessionID: 'lookup', id: 'recall', tool: 'mem_recall', input: { query: name, cases: true } })
  assert.equal((await recallCases()).content, manual.content, 'The lookup must tolerate capturing its own pending call')
  await hooks['execute.before']({ sessionID: 'lookup', id: 'read', tool: 'read', input: { path: file } })
  assert.equal(JSON.parse((await recallCases()).content).state, 'stale')
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  await hooks['execute.before']({ sessionID: 'lookup', id: 'second-recall', tool: 'mem.recall', input: { query: name, cases: true } })
  core.append({ kind: 'correction', who: 'user', ws: root, text: 'An unrelated unsynced correction' })
  assert.equal(JSON.parse((await recallCases()).content).state, 'stale')
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  await hooks.prompt({ sessionID: 'new', messageID: 'new-user', prompt: { text: canonical[0].text } })
  const next = async () => {
    const event = { sessionID: 'new', messages: [{ role: 'user', content: canonical[0].text }], tools: {} }
    await hooks.context(event)
    return event.messages[0].content
  }
  assert.doesNotMatch(await next(), /memory-case/)
  const listing = 'Get-ChildItem -Force -Recurse | Select-Object FullName, Length | Format-Table -AutoSize'
  const grep = { sessionID: 'new', id: 'grep', tool: 'grep', status: 'completed', input: { pattern: name },
    result: {
      output: [{ entry: { path: file, type: 'file' }, line: 4,
        text: `test('${name}', () => assert.equal(count, 1))\n` }],
      content: [{ type: 'text', text: `Found 1 match\n${file}:\n  Line 4: test('${name}', () => assert.equal(count, 1))\n` }],
      metadata: { matches: 1, truncated: false },
    } }
  await hooks['execute.before'](grep)
  await hooks['execute.after'](grep)
  const shown = await next()
  assert.match(shown, /历史回归已通过：retries share export_id/)
  const reader = tools.find(tool => tool.name === 'read')
  const read = async (ref, sessionID) => JSON.parse((await reader.execute({ ref }, { sessionID })).content)
  const stable = JSON.parse(manual.content).cards.find(card => card.status === 'verified').evidence[2].ref
  const ref = shown.match(/case:[\w:-]+/)[0]
  assert.match(ref, /^case:[a-f0-9]{12}$/)
  const original = await read(stable)
  assert.match(original.text, /# pass 1/)
  assert.deepEqual(await read(ref, 'new'), { ...original, ref: stable })
  assert.deepEqual(await read(ref.slice(5), 'new'), { ...original, ref: stable })
  assert.equal((await reader.execute({ ref: ref.slice(5) }, { sessionID: 'another-session' })).content, '（没有这个记录。）')
  assert.equal((await read(ref, 'another-session')).state, 'denied')
  assert.equal((await read(ref)).state, 'denied')
  assert.doesNotMatch(await next(), /memory-case/)
  await hooks.compaction({ sessionID: 'new', id: 'compact-failed' })
  assert.doesNotMatch(await next(), /memory-case/)
  canonical.push({ id: 'compact-failed', type: 'compaction', status: 'failed' })
  assert.doesNotMatch(await next(), /memory-case/)
  const hintBytes = Buffer.byteLength(shown.match(/<memory-case>[\s\S]*<\/memory-case>/)[0]) + 2
  for (let sent = 1; (sent + 1) * hintBytes <= 1536; sent++) {
    const id = 'compact-' + sent
    await hooks.compaction({ sessionID: 'new', id })
    canonical.push({ id, type: 'compaction', status: 'completed' })
    assert.equal(await next(), shown)
    assert.doesNotMatch(await next(), /memory-case/)
  }
  canonical.push({ id: 'compact-over-budget', type: 'compaction', status: 'completed' })
  assert.doesNotMatch(await next(), /memory-case/)
  canonical.length = 1
  for (const order of [['write', 'grep'], ['grep', 'write']]) {
    assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
    const sid = order.join('-')
    const messageID = sid + '-user'
    canonical[0] = { ...canonical[0], id: messageID }
    await hooks.prompt({ sessionID: sid, messageID, prompt: { text: canonical[0].text } })
    for (const tool of order) {
      const event = { sessionID: sid, id: tool, tool, input: {}, status: 'completed',
        result: { content: `${file}:4:test('${name}', () => assert.equal(count, 1))` } }
      await hooks['execute.before'](event)
      await hooks['execute.after'](event)
    }
    const outgoing = { sessionID: sid, messages: [{ role: 'user', content: canonical[0].text }] }
    await hooks.context(outgoing)
    assert.doesNotMatch(outgoing.messages[0].content, /memory-case/)
  }
  for (const [command, expected] of [[listing, true], ['Get-ChildItem -Force | Select-Object Mode,Length,Name', true],
    ['Get-ChildItem -Force; Get-ChildItem -Recurse -File | Select-Object -ExpandProperty FullName', true],
    ['Get-ChildItem -Force -Recurse | Select-Object -First 100 FullName', true],
    ['dir /s /b', true],
    ['ls', true], ['ls -la', true], ['ls -la; find . -maxdepth 2 -type f | head -50', true],
    ['find . -type f -delete', false], ['ls > listing.txt', false], ['ls; Set-Content out.txt x', false],
    ['Get-ChildItem | Select-Object @{Name="x"; Expression={Set-Content x y}}', false], ['node --test', false]]) {
    assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
    const sid = 'shell-' + command
    canonical[0] = { ...canonical[0], id: sid }
    await hooks.prompt({ sessionID: sid, messageID: sid, prompt: { text: canonical[0].text } })
    const shell = { sessionID: sid, id: 'shell', tool: 'shell', input: { command } }
    await hooks['execute.before'](shell)
    await hooks['execute.after']({ ...shell, status: 'completed', result: { output: 'synthetic listing' } })
    const find = { ...grep, sessionID: sid }
    await hooks['execute.before'](find)
    await hooks['execute.after'](find)
    const outgoing = { sessionID: sid, messages: [{ role: 'user', content: canonical[0].text }] }
    await hooks.context(outgoing)
    assert.equal(outgoing.messages[0].content.includes('<memory-case>'), expected, command)
  }
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  canonical[0] = { ...canonical[0], id: 'changed-test', text: `核对 \`${file}\` 的 \`${name}\`` }
  await hooks.prompt({ sessionID: 'new', messageID: 'changed-test', prompt: { text: canonical[0].text } })
  assert.equal((await read(ref, 'new')).state, 'denied')
  const originalTest = fs.readFileSync(path.join(root, file), 'utf8')
  fs.appendFileSync(path.join(root, file), '// 同名测试，条件已修改\n')
  assert.doesNotMatch(await next(), /memory-case/)
  const other = fs.mkdtempSync(path.join(root, 'other-'))
  fs.copyFileSync(path.join(root, file), path.join(other, file))
  const misplaced = { sessionID: 'old', id: 'wrong-directory', tool: 'shell',
    input: { command: `node --test --test-reporter=tap ${file}`, workdir: root } }
  capture.before(misplaced)
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: root, env, encoding: 'utf8' })
  assert.equal(capture.after({ ...misplaced, input: { ...misplaced.input, workdir: other },
    status: 'completed', result: { content: result.stdout, exitCode: result.status } }).caseTest, undefined)
  fs.writeFileSync(path.join(root, file), originalTest)
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  canonical[0] = { ...canonical[0], id: 'corrected-test' }
  await hooks.prompt({ sessionID: 'new', messageID: 'corrected-test', prompt: { text: canonical[0].text } })
  const pending = (await next()).match(/case:[\w:-]+/)[0]
  assert.notEqual(pending, ref)
  assert.equal((await read(ref, 'new')).state, 'denied')
  assert.equal((await read(pending, 'new')).state, 'exact')
  const card = JSON.parse(manual.content).cards.find(item => item.status === 'verified')
  core.append({ kind: 'correction', who: 'user', ws: root, text: '撤回旧修法', supersedes: card.id })
  assert.equal((await read(pending, 'new')).state, 'denied')
  assert.equal(runCaseSync(caseSource('opencode', root, root)).state, 'ready')
  assert.equal((await read(pending, 'new')).state, 'denied')
  assert.deepEqual(await read(stable), original)
  assert.ok(core.readAll().every(row => !row.text.includes('memory-case')))
  process.env.MEMORY_CASE_RECALL = 'off'
  const offHooks = {}, offTools = new Map()
  const offHook = async (name, fn) => { offHooks[name] = fn }
  const offCleanup = await setupMemory({ location: { directory: root },
    session: { hook: offHook, context: async () => canonical },
    tool: { hook: offHook, transform: fn => fn({ namespace() {}, add: tool => offTools.set(tool.name, tool) }) } }, core)
  try {
    const offRead = async ref => (await offTools.get('read').execute({ ref }, { sessionID: 'new' })).content
    assert.equal(await offRead(stable), JSON.stringify(original))
    assert.equal(await offRead(ref), '{"state":"denied"}')
    assert.equal(offTools.get('recall').input.properties.cases, undefined)
    const e = { sessionID: 'off', messageID: 'off-user', prompt: { text: canonical[0].text } }
    await offHooks.prompt(e)
    const outgoing = { sessionID: e.sessionID, messages: [{ role: 'user', content: e.prompt.text }] }
    await offHooks.context(outgoing)
    assert.doesNotMatch(outgoing.messages[0].content, /<memory-case>/)
  } finally { await offCleanup() }
})

test('写锁交接短暂拒绝创建目录或读取旧持有者时，写入只执行一次', t => {
  const dir = path.join(root, '.journal-lock')
  const owner = path.join(dir, 'owner.json')
  const { mkdirSync, readFileSync } = fs
  const denied = () => Object.assign(new Error('disappearing lock'), { code: 'EPERM' })
  let creates = 0, probes = 0, entries = 0
  mkdirSync(dir)
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid }))
  t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (file === dir && ++creates === 1) throw denied()
    return mkdirSync(file, ...args)
  })
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === owner && ++probes === 1) {
      fs.unlinkSync(owner)
      fs.rmdirSync(dir)
      throw denied()
    }
    return readFileSync(file, ...args)
  })
  const saved = core.journal.append('stream.jsonl', { text: '接写' }, {
    beforeAppend() { entries++ },
  })
  assert.equal(saved.seq, 1)
  assert.equal(entries, 1)
  assert.equal(creates, 3)
  assert.equal(probes, 1)
  assert.equal(core.verify().status, 'OK')
  assert.equal(fs.existsSync(dir), false)
})

test('写锁持续拒绝访问会有限重试并保留权限错误，区内失败不重跑', t => {
  const dir = path.join(root, '.journal-lock')
  const { mkdirSync } = fs
  const denied = Object.assign(new Error('denied'), { code: 'EPERM' })
  const journal = openJournal(root)
  let attempts = 0, calls = 0
  const mock = t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (file !== dir) return mkdirSync(file, ...args)
    assert.ok(++attempts <= 10)
    throw denied
  })
  assert.throws(() => journal.locked(() => assert.fail()), error => error === denied)
  assert.ok(attempts > 1)
  mock.mock.restore()
  assert.throws(() => journal.locked(() => { calls++; throw denied }), error => error === denied)
  assert.equal(calls, 1)
  assert.equal(fs.existsSync(dir), false)
})

test('写锁长时间竞争时减少存活探测，交出锁后才为其他进程让出一次等待', t => {
  const lock = path.join(root, '.journal-lock')
  const owner = path.join(lock, 'owner.json')
  fs.mkdirSync(lock)
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid }))
  let now = Date.now(), waits = 0, after = 0, probes = 0
  t.mock.method(Date, 'now', () => now)
  const kill = process.kill
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === process.pid && signal === 0) probes++
    return kill(pid, signal)
  })
  t.mock.method(Atomics, 'wait', (array, index, expected, ms) => {
    now += ms
    if (!fs.existsSync(lock)) { after++; return 'timed-out' }
    if (++waits === 40) {
      fs.unlinkSync(owner)
      fs.rmdirSync(lock)
    }
    return 'timed-out'
  })
  const journal = openJournal(root)
  assert.equal(journal.locked(() => 7), 7)
  assert.ok(probes > 0 && probes < waits / 2)
  assert.equal(after, 1)
  assert.deepEqual(fs.readdirSync(root), [])
  journal.locked(() => {})
  assert.equal(after, 1)
})

test('写锁登记失败后立即释放，权限拒绝与等待超时可区分', t => {
  const lock = path.join(root, '.journal-lock')
  const write = fs.writeFileSync
  const mock = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (file !== path.join(lock, 'owner.json')) return write(file, ...args)
    write(file, '')
    throw Object.assign(new Error('access denied'), { code: 'EPERM' })
  })
  assert.throws(() => core.append({ text: 'denied' }), { code: 'EPERM' })
  mock.mock.restore()
  assert.equal(fs.existsSync(lock), false)
  const journal = openJournal(root)
  journal.locked(() => {
    assert.throws(() => journal.locked(() => assert.fail(), 5), { code: 'ELOCKED' })
    assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'))).pid, process.pid)
  })
  assert.equal(core.append({ text: 'retry' }).seq, 1)
  assert.equal(core.verify().status, 'OK')
})

test('拒绝解锁活进程；非法可变状态不会被空对象覆盖', () => {
  const lock = path.join(root, '.journal-lock')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }))
  assert.throws(() => core.unlockJournal(), /still alive/)
  assert.ok(fs.existsSync(lock))
  fs.rmSync(lock, { recursive: true })
  fs.writeFileSync(core.ALIASES, '{broken')
  assert.throws(() => core.addAlias('a', 'b'))
  assert.equal(fs.readFileSync(core.ALIASES, 'utf8'), '{broken')
})

test('检查旧进程时写锁已交接，等待者不能删除新进程的锁', context => {
  const lock = path.join(root, '.journal-lock')
  const owner = path.join(lock, 'owner.json')
  const previous = 999999
  fs.mkdirSync(lock)
  fs.writeFileSync(owner, JSON.stringify({ pid: previous }))
  const probe = process.kill
  context.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== previous) return probe(pid, signal)
    fs.unlinkSync(owner)
    fs.rmdirSync(lock)
    fs.mkdirSync(lock)
    fs.writeFileSync(owner, JSON.stringify({ pid: process.pid }))
    throw Object.assign(new Error('writer exited'), { code: 'ESRCH' })
  })
  assert.throws(() => openJournal(root).locked(() => assert.fail('并发进入写入区'), 20), { code: 'ELOCKED' })
  assert.equal(JSON.parse(fs.readFileSync(owner)).pid, process.pid)
})

test('上下文压缩后仍能关联已有用户记录，派生记录不能冒充方案原因', () => {
  const user = core.append({ who: 'user', sid: 's', text: '实现功能' })
  const c = createCapture(core, root)
  const a = c.assistant('s', 'a', 0, '使用哈希是因为需要核对版本。', 3)
  assert.equal(a.turnID, user.id)
  const episode = c.finish('s')
  assert.equal(episode.requestID, user.id)
  assert.equal(episode.source.inferredReason, false)
})

test('verify 不抢写锁；死亡进程留下的锁可自动回收', () => {
  core.append({ text: 'lock test' })
  const lock = path.join(root, '.journal-lock')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999 }))
  // 读校验不应该碰写锁，也不应该把锁当成损坏。
  assert.equal(core.verify().status, 'OK')
  assert.ok(fs.existsSync(lock))
  // 写操作发现 owner 已死，自己回收后继续，而不是等满超时。
  const row = core.append({ text: 'after stale lock' })
  assert.ok(row && row.seq > 0)
  assert.equal(fs.existsSync(lock), false)
})

test('空 owner 的旧锁（软件更新杀进程）可自动回收', () => {
  core.append({ text: 'before empty lock' })
  const lock = path.join(root, '.journal-lock')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, 'owner.json'), '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  const row = core.append({ text: 'after empty owner lock' })
  assert.ok(row && row.seq > 0)
  assert.equal(fs.existsSync(lock), false)
})

test('维护 CLI：快照、verify、due 幂等', () => {
  core.append({ text: 'maintenance test' })
  const maint = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mem-maintenance.mjs')
  const run = (...args) => spawnSync(process.execPath, [maint, '--root', root, ...args], { encoding: 'utf8' })
  const backup = run('--backup')
  assert.equal(backup.status, 0, backup.stderr)
  assert.ok(fs.readdirSync(path.join(root, 'snapshots')).length >= 1)
  const verify = run('--verify')
  assert.equal(verify.status, 0, verify.stderr)
  const due1 = run('--due')
  assert.equal(due1.status, 0, due1.stderr)
  assert.match(due1.stdout, /lastRun/)
  const due2 = run('--due')
  assert.match(due2.stdout, /skipped/)

  const checkpoint = fs.readFileSync(path.join(root, 'maintenance.json'))
  const snapshots = fs.readdirSync(path.join(root, 'snapshots'))
  core.journal.append('marks.jsonl', { text: '上次维护后漏掉的标记投影' })
  const recover = () => run('--due', '--replay-projections')
  const recovered = recover()
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.match(recovered.stdout, /not due/)
  assert.ok(core.readAll().some(row => row.text === '上次维护后漏掉的标记投影'))
  const restored = fs.readFileSync(core.STREAM)
  assert.equal(recover().status, 0)
  assert.deepEqual(fs.readFileSync(core.STREAM), restored)
  assert.deepEqual(fs.readFileSync(path.join(root, 'maintenance.json')), checkpoint)
  assert.deepEqual(fs.readdirSync(path.join(root, 'snapshots')), snapshots)

  core.journal.append('marks.jsonl', { text: '账本损坏时禁止补写' })
  const corrupt = Buffer.from(restored.toString('utf8').replace('maintenance test', 'maintenance fake'))
  fs.writeFileSync(core.STREAM, corrupt)
  assert.equal(recover().status, 0)
  assert.deepEqual(fs.readFileSync(core.STREAM), corrupt)
})

test('中断回复保留已观察到的可见文本，排除隐藏推理', () => {
  const c = createCapture(core, root)
  c.messages('s', [{ type: 'assistant', id: 'interrupted', time: { created: 1 },
    content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: '可见的未完成实现细节' }] }])
  const row = core.readAll()[0]
  assert.equal(row.text, '可见的未完成实现细节')
  assert.equal(row.completion, 'observed')
  assert.equal(core.trace('private reasoning').length, 0)
})
