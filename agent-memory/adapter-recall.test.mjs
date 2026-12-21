import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildPackage } from './tools/build-package.mjs'
import { createJournal } from '../tools/mem-journal.mjs'
import { createMethodRecord } from './method-recall.mjs'
import { caseSource, closeCaseIndexCache, runCaseSync } from '../dsh-memory/lib/memory-case-index.mjs'
import { method, prepareTransfer, testFile, testName } from './fixtures/method-transfer.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const query = '稀土磁环 zirconium'
const original = `${'背景材料说明。'.repeat(500)}\r\n  🧲 ${query}\n    保留缩进。${'其他文字。'.repeat(90)}`

function run(args, env, input) {
  const result = spawnSync(process.execPath, args, { cwd: repo, env, input, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout
}

test('五端多进程同时写各自账本，独立事件全部落盘，同一来源只记一次', context =>
  checkConcurrentWriters(context, { shared: false }))

test('五端多进程共写同一账本，来源去重、序号和检查点一致', context =>
  checkConcurrentWriters(context, { shared: true }))

test('ZCode 写入已有检查点的大账本后，Codex 和 OpenCode 可直接接着写', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-shared-large-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, ZCODE_MEM_HOME: dir, CODEX_MEMORY_HOME: dir, MEMORY_CASE_RECALL: 'off',
    MEMORY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' }
  fs.writeFileSync(path.join(dir, 'config.json'), '{"enabled":true,"exclude":[],"workspaces":[],"hookBudgetBytes":0}')
  const journal = createJournal(dir)
  const stream = 'stream.jsonl'
  journal.append(stream, { text: 'x'.repeat(2 * 1024 * 1024), sid: 'seed' })
  const submit = (sid, turn, prompt) => JSON.stringify({ hook_event_name: 'UserPromptSubmit',
    session_id: sid, turn_id: turn, cwd: dir, prompt })
  const zcode = turn => run(['zcode-memory/bin/hook.mjs'], env, submit('zcode', turn, '原文 ' + turn))
  zcode('first')
  assert.equal(journal.verify().status, 'OK')
  const codex = run(['codex-memory/hook.mjs'], env, submit('codex', 'second', '第二条'))
  assert.deepEqual(JSON.parse(codex), {})
  zcode('third')
  zcode('third')
  journal.append(stream, { text: '第四条', sid: 'opencode' })
  const rows = journal.rows(stream).filter(r => r.type !== 'session/title')
  assert.deepEqual(rows.slice(1).map(r => r.text), ['原文 first', '第二条', '原文 third', '第四条'])
  assert.deepEqual(rows.filter(r => r.seq).map(r => r.seq), [1, 2, 3])
  assert.equal(journal.verify().status, 'OK')
  const file = path.join(dir, 'integrity.json')
  const before = fs.readFileSync(file)
  fs.appendFileSync(path.join(dir, stream), '{"text":"外部追加，待确认"}\n')
  zcode('after-external')
  assert.deepEqual(fs.readFileSync(file), before)
  assert.equal(journal.verify().status, 'PENDING')
  assert.throws(() => journal.append(stream, { text: '不应接纳未知尾部' }), /Uncheckpointed tail/)
})

test('跨端交接保留严格检查点的序号，既有外部尾部仍需显式接纳', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-strict-handoff-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, ZCODE_MEM_HOME: dir, WORKBUDDY_MEM_HOME: dir, MEMORY_CASE_RECALL: 'off',
    WORKBUDDY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' }
  fs.writeFileSync(path.join(dir, 'config.json'), '{"enabled":true,"exclude":[],"workspaces":[]}')
  const journal = createJournal(dir)
  const stream = 'stream.jsonl'
  const file = path.join(dir, stream)
  const checkpoint = path.join(dir, 'integrity.json')
  const read = () => JSON.parse(fs.readFileSync(checkpoint)).files[stream]
  const submit = (entry, id) => run(entry, env, JSON.stringify({ hook_event_name: 'UserPromptSubmit',
    session_id: id, message_id: id, turn_id: id, cwd: dir, prompt: '合成消息 ' + id }))
  const wb = ['workbuddy-memory/bin/mem.mjs', 'hook']
  const zc = ['zcode-memory/bin/hook.mjs']
  journal.append(stream, { text: '开头' })
  submit(wb, 'one')
  submit(zc, 'two')
  assert.equal(read().maxSeq, 1)
  // 健康交接允许流式验前缀，不必读出整个文件重新解析所有行。
  const originalRead = fs.readFileSync
  const guard = t.mock.method(fs, 'readFileSync', function (name, ...args) {
    assert.notEqual(name, file)
    return originalRead.call(this, name, ...args)
  })
  try { assert.equal(journal.append(stream, { text: '继续' }).seq, 2) }
  finally { guard.mock.restore() }
  // 失配的序号不能原样续签。
  const state = JSON.parse(fs.readFileSync(checkpoint))
  state.files[stream].maxSeq = 999
  fs.writeFileSync(checkpoint, JSON.stringify(state))
  submit(zc, 'three')
  assert.equal(journal.append(stream, { text: '序号复核' }).seq, 3)
  const before = read()
  fs.appendFileSync(file, '{"text":"未知来源"}\n')
  submit(wb, 'four')
  submit(zc, 'five')
  assert.deepEqual(read(), before)
  assert.equal(journal.verify().status, 'PENDING')
  assert.equal(journal.sync().status, 'OK')
  assert.equal(journal.append(stream, { text: '确认后继续' }).seq, 4)
})

async function checkConcurrentWriters(context, { shared }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-concurrent-'))
  context.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const entries = {
    opencode: ['--input-type=module', '-e', `
      import * as core from './tools/mem-core.mjs'
      import { createCapture } from './tools/mem-capture.mjs'
      createCapture(core, process.cwd()).user('session-opencode', process.argv[1], process.argv[1])
    `],
    codex: ['codex-memory/hook.mjs'],
    dsh: ['--input-type=module', '-e', `
      import { Ledger } from './dsh-memory/lib/store.mjs'
      const ledger = new Ledger(process.env.DSH_MEMORY_HOME).open()
      ledger.append({ who: 'he', sid: 'session-dsh', text: process.argv[1], eventKey: process.argv[1] })
      ledger.close()
    `],
    workbuddy: ['workbuddy-memory/bin/mem.mjs', 'hook'],
    zcode: ['zcode-memory/bin/hook.mjs'],
  }
  const execute = promisify(execFile)
  const slowAppend = 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    for (const method of ['openSync', 'appendFileSync']) {
      const original = fs[method]
      fs[method] = (file, ...args) => {
        if (String(file).endsWith('stream.jsonl') && (method === 'appendFileSync' || String(args[0]).startsWith('a')))
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150)
        return original(file, ...args)
      }
    }
    syncBuiltinESMExports()
  `)
  const writers = []
  const expectedByDir = new Map()
  for (const [adapter, entry] of Object.entries(entries)) {
    const dir = path.join(base, shared ? 'shared' : adapter)
    if (!expectedByDir.has(dir)) {
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'config.json'), '{"enabled":true,"exclude":[],"workspaces":[]}')
      expectedByDir.set(dir, new Set())
    }
    const env = { ...process.env, AGENT_MEMORY_HOME: base, OPENCODE_MEM_HOME: dir, CODEX_MEMORY_HOME: dir,
      DSH_MEMORY_HOME: dir, WORKBUDDY_MEM_HOME: dir, ZCODE_MEM_HOME: dir, MEMORY_CASE_RECALL: 'off',
      MEMORY_DISABLE_MAINTENANCE: '1', WORKBUDDY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' }
    for (const id of ['shared', 'shared', 'first', 'second']) {
      const text = `${adapter}-${id}`
      expectedByDir.get(dir).add(text)
      const script = entry[0] === '--input-type=module'
      const args = ['--import', slowAppend, ...entry]
      if (script) args.push(text)
      const writer = execute(process.execPath, args, { cwd: repo, env, windowsHide: true })
      writer.child.stdin.end(script ? undefined : JSON.stringify({ hook_event_name: 'UserPromptSubmit',
        cwd: dir, session_id: `session-${adapter}`, message_id: id, turn_id: id, turnId: id, prompt: text }))
      writers.push(writer)
    }
  }
  for (const result of await Promise.allSettled(writers)) if (result.status === 'rejected') throw result.reason
  for (const [dir, expected] of expectedByDir) {
    const journal = createJournal(dir)
    const rows = journal.rows('stream.jsonl')
    const prompts = rows.filter(row => row.type !== 'session/title')
    assert.deepEqual(prompts.map(row => row.text).sort(), [...expected].sort())
    const numbered = prompts.filter(row => ['session-opencode', 'session-codex'].includes(row.sid))
    assert.deepEqual(numbered.map(row => row.seq), numbered.map((row, index) => index + 1))
    assert.equal(new Set(rows.map(row => row.eventKey)).size, rows.length, dir)
    assert.equal(journal.verify().status, 'OK', dir)
    const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, 'integrity.json'), 'utf8'))
    assert.equal(checkpoint.files['stream.jsonl'].records, rows.length, dir)
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('.journal-lock')), [])
  }
}

for (const [adapter, entry] of [['workbuddy', ['workbuddy-memory/bin/mem.mjs', 'hook']], ['zcode', ['zcode-memory/bin/hook.mjs']]]) {
  test(`${adapter} 独立钩子不拼接残行，完成上一行后同一事件可以重试`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-tail-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const env = { ...process.env, WORKBUDDY_MEM_HOME: dir, ZCODE_MEM_HOME: dir, MEMORY_CASE_RECALL: 'off',
      WORKBUDDY_DISABLE_MAINTENANCE: '1', ZCODE_DISABLE_MAINTENANCE: '1' }
    fs.writeFileSync(path.join(dir, 'config.json'), '{"enabled":true,"exclude":[],"workspaces":[]}')
    const file = path.join(dir, 'stream.jsonl')
    const part = '{"text":"未写完'
    const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 's', message_id: 'm', turnId: '1', prompt: query })
    fs.writeFileSync(file, part)
    run(entry, env, input)
    assert.equal(fs.readFileSync(file, 'utf8'), part)
    fs.appendFileSync(file, '"}\n')
    run(entry, env, input)
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(rows.filter(row => row.type === 'user/message').map(row => row.text), [query])
  })
}

function exercise(recall, wholeRecall, read, primaryRef) {
  const compact = recall(query)
  assert.ok(Buffer.byteLength(compact) <= 3072)
  const hits = JSON.parse(compact)
  assert.ok(hits.length >= 2 && hits.length <= 5)
  assert.equal(new Set(hits.map((hit) => hit.ref)).size, hits.length)
  const [hit] = hits
  assert.equal(hit.ref, primaryRef)
  assert.equal(hit.who, 'assistant')
  assert.ok(hit.start > 2000)
  assert.ok(hit.text.includes(`🧲 ${query}\n    保留缩进`))
  assert.ok(hit.end - hit.start <= 192)
  assert.equal(hit.text, original.slice(hit.start, hit.end))
  assert.deepEqual(JSON.parse(read(hit.ref, `${hit.start}:${hit.end}`)), hit)
  assert.ok(Array.isArray(JSON.parse(wholeRecall(query))))
}

test('四端 CLI 分段定位、紧凑摘录及原样回读，DSH 与 WorkBuddy 保留工作区边界', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-recall-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, DSH_MEMORY_HOME: path.join(dir, 'dsh'), OPENCODE_MEM_HOME: path.join(dir, 'oc'),
    WORKBUDDY_MEM_HOME: path.join(dir, 'wb'), ZCODE_MEM_HOME: path.join(dir, 'zc'), MEMORY_DISABLE_MAINTENANCE: '1' }
  const cwd = path.join(dir, 'workspace')
  const rows = [original, ...Array.from({ length: 8 }, (_, i) => `${'填充文字。'.repeat(70)} 稀土磁环 材料${i}\n${'界'.repeat(200)}`)]
    .map((text, i) => ({ text, who: 'me', sid: `session-${i}`, ws: 'project-a', ts: 1000, type: 'assistant/message' }))
  const write = (root, data) => {
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'stream.jsonl'), data.map((row) => JSON.stringify(row) + '\n').join(''))
  }
  const dsh = path.join(dir, 'dsh-package')
  const zcode = path.join(dir, 'zcode-package')
  buildPackage('dsh', dsh)
  buildPackage('zcode', zcode)
  run(['workbuddy-memory/install.mjs'], { ...env, HOME: dir, USERPROFILE: dir })
  const dshDir = (workspace) => run(['--input-type=module', '-e',
    `import { workspaceDir } from ${JSON.stringify(new URL('../dsh-memory/lib/config.mjs', import.meta.url).href)}; console.log(workspaceDir(process.argv[1]))`, workspace], env).trim()
  const outside = { ...rows[0], text: query, ws: 'project-b' }
  write(dshDir(cwd), rows)
  write(dshDir(path.join(dir, 'elsewhere')), [outside])
  write(env.ZCODE_MEM_HOME, rows)
  write(env.WORKBUDDY_MEM_HOME, [...rows, outside])
  write(env.OPENCODE_MEM_HOME, rows.map((row, i) => ({ ...row, seq: i + 1, id: `oc-${i}`, who: 'assistant', kind: 'message' })))

  for (const [entry, prefix, scope, ref] of [
    ['tools/mem.mjs', [], ['--ws', 'project-a'], '#1'],
    [path.join(dsh, 'cli.mjs'), [cwd], [], '0'],
    [path.join(dir, '.workbuddy', 'skills', 'self-memory', 'bin', 'mem.mjs'), [], ['--ws', 'project-a'], '0'],
    [path.join(zcode, 'bin', 'cli.mjs'), [], [], '0'],
  ]) {
    const cli = (command, ...args) => run([entry, command, ...prefix, ...args], env)
    exercise((query) => cli('recall', query, ...scope, '--rank', 'passage'),
      (query) => cli('recall', query, ...scope, '--compact'),
      (ref, range) => cli('show', ref, '--range', range), ref)
  }
  const opencode = run(['--input-type=module', '-'], env, `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === '@opencode/plugin') {
        return { url: 'data:text/javascript,export const Plugin={define:x=>x}', shortCircuit: true }
      }
      return next(specifier, context)
    } })
    const { default: plugin } = await import(${JSON.stringify(new URL('../plugin/self-memory/index.js', import.meta.url).href)})
    const tools = new Map()
    const hook = async () => ({ dispose() {} })
    const cleanup = await plugin.setup({ session: { hook }, tool: { hook,
      transform: (fn) => fn({ namespace() {}, add: (tool) => tools.set(tool.name, tool) }),
    } })
    assert.equal(typeof cleanup, 'function')
    const result = await tools.get('recall').execute({ query: ${JSON.stringify(query)}, passage: true })
    const [quote] = JSON.parse(result.content)
    const read = await tools.get('read').execute({ ref: quote.ref, range: quote.start + ':' + quote.end })
    assert.deepEqual(JSON.parse(read.content), quote)
    console.log(quote.ref)
    await cleanup()
  `)
  assert.equal(opencode.trim(), '#1')
  const rpc = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const response = run([path.join(zcode, 'bin', 'mcp.mjs')], env,
    [rpc(1, 'recall', { query, passage: true }), rpc(2, 'memory_read', { id: '0', range: '0:30' })].join('\n') + '\n')
    .trim().split('\n').map(JSON.parse)
  assert.equal(JSON.parse(response[0].result.content[0].text)[0].ref, '0')
  assert.equal(JSON.parse(response[1].result.content[0].text).text, original.slice(0, 30))
})

test('五种方法来源保持发布引用与原始证据，逐源撤权，重复接纳和索引不增条目', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-handoff-'))
  t.after(() => { closeCaseIndexCache(); fs.rmSync(dir, { recursive: true, force: true }) })
  const f = prepareTransfer(dir, 'async-alignment')
  const publication = createMethodRecord(f.source, f.publisher, method, { file: testFile, name: testName })
  const [origin] = publication.text.match(/case:[\w:-]+/)
  const cli = path.join(repo, 'agent-memory', 'recall.mjs')
  const env = { ...process.env, MEMORY_CASE_RECALL: 'manual', MEMORY_CASE_RESTORE: '' }
  const registry = {}
  const refs = new Map()
  const command = (sources, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'methods', ...args], {
      cwd: f.flight, encoding: 'utf8', env: { ...env, MEMORY_CASE_SOURCES: JSON.stringify(sources) },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }

  for (const adapter of ['opencode', 'codex', 'dsh', 'workbuddy', 'zcode']) {
    const root = path.join(dir, adapter)
    fs.mkdirSync(root)
    const source = caseSource(adapter, root, f.publisher, { singleProject: adapter === 'dsh' })
    const row = { ...publication, ws: source.project, text: publication.text.replace('method:' + method.id,
      `method:${adapter}-${method.id}\n宿主：matrixproof${adapter}`) }
    const journal = createJournal(root)
    const append = () => journal.append('stream.jsonl', row, { dedupeKey: publication.id })
    append()
    assert.equal(runCaseSync(source).state, 'ready')
    const entry = { adapter, root, project: source.project, fromProject: f.flight, methods: true }
    const grants = { [adapter]: entry, mirror: entry }
    const find = () => command(grants, 'find', '--mechanism', 'matrixproof' + adapter)
    const first = find()
    assert.equal(first.state, 'ready')
    assert.equal(first.proof?.source, adapter)
    assert.equal(first.proof.origin, origin)
    assert.equal(first.proof.text, row.text)
    assert.deepEqual(command(grants, 'show', 'mirror', first.proof.ref), { state: 'exact', origin, text: row.text })
    const ledger = path.join(root, 'stream.jsonl')
    const bytes = fs.readFileSync(ledger)
    append()
    assert.deepEqual(fs.readFileSync(ledger), bytes)
    assert.equal(journal.rows('stream.jsonl').length, 1)
    assert.equal(runCaseSync(source).progress, 0)
    assert.deepEqual(find(), first)
    registry[adapter] = entry
    refs.set(adapter, first.proof.ref)
  }
  assert.equal(new Set(refs.values()).size, refs.size)
  const { dsh, ...partial } = registry
  assert.deepEqual(command(partial, 'show', 'dsh', refs.get('dsh')), { state: 'denied' })
  assert.equal(command(partial, 'show', 'workbuddy', refs.get('workbuddy')).state, 'exact')
})
