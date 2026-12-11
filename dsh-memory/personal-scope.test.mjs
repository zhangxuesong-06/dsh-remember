import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { buildPackage } from '../agent-memory/tools/build-package.mjs'

test('DSH 个人模式自动接入新目录，跨目录逐字回读并隔离命名身份线', async (t) => {
  const fixture = fs.mkdtempSync(path.join(tmpdir(), 'dsh-personal-'))
  const home = path.join(fixture, 'dsh')
  const memory = path.join(home, 'memory')
  const installed = path.join(fixture, 'candidate')
  process.env.DSH_HOME = home
  process.env.DSH_MEMORY_HOME = memory
  process.env.DSH_DISABLE_MAINTENANCE = '1'
  delete process.env.MEMORY_CASE_SOURCES
  const cleanup = []
  t.after(() => {
    for (const dispose of cleanup) dispose()
    const normalized = path.resolve(fixture)
    assert.equal(path.dirname(normalized), path.resolve(tmpdir()))
    fs.rmSync(normalized, { recursive: true, force: true })
  })
  buildPackage('dsh', installed)
  const { pathToFileURL } = await import('node:url')
  const { workspaceDir } = await import(pathToFileURL(path.join(installed, 'lib', 'config.mjs')))
  const { apply } = await import(pathToFileURL(path.join(installed, 'index.js')))
  const cwd = name => path.join(fixture, name)
  const [old, fresh, privateCwd, legacy] = ['old', 'new', 'private', 'legacy'].map(cwd)
  for (const dir of [old, fresh, privateCwd, legacy, memory]) fs.mkdirSync(dir, { recursive: true })
  const cfgFile = path.join(memory, 'config.json')
  const config = { enabled: true, scope: 'personal', workspaces: [legacy],
    lines: [{ cwd: privateCwd, name: 'separate', root: 'private-live', members: ['private-old'] }] }
  const save = (patch = {}) => fs.writeFileSync(cfgFile, JSON.stringify({ ...config, ...patch }))
  save()
  const pack = rows => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join('')))
  const time = Date.now() - 10000
  const event = (text, seq = 1) => ({ type: 'user/message', seq, time: time + seq,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const historic = (id, workspace, text, reply) => {
    const dir = path.join(home, 'sessions', path.basename(workspace), id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
      pack([{ type: 'session', id, cwd: workspace, createdAt: time }]),
      pack([event(text), ...(reply ? [{ type: 'assistant/message', seq: 2, time: time + 2,
        data: { message: { content: [{ type: 'text', text: reply }] } } }] : [])]),
    ]))
  }
  const oldText = '量尺校验旧方案 😀\r\n  双边标记'
  const liveText = '轨迹零点校验的新会话记录'
  const privateText = '身份线专属校验长句'
  const privateReply = '我会和你一起核对这份旧记录，再把我们的决定记清楚。'
  const privatePrompt = '这次新会话先核对身份线的旧记录。'
  const queuedReply = '身份线日志中已持久化、尚未进入实时采集的回复。'
  const legacyText = '迁移前的校验旧账本原文'
  const archivedText = '归档校验备忘不得出现在查询中'
  const missed = '实时游标之前的日志补录记录'
  historic('old-history', old, oldText)
  historic('archived', old, archivedText)
  historic('private-old', privateCwd, privateText, privateReply)
  historic('private-live', privateCwd, privatePrompt, queuedReply)
  historic('private-unassigned', privateCwd, '未登记会话不应被导入')
  historic('new-live', fresh, missed)
  fs.mkdirSync(path.join(home, 'storages'))
  fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), JSON.stringify({ archivedSessionIds: ['archived'] }))
  fs.mkdirSync(workspaceDir(legacy), { recursive: true })
  fs.writeFileSync(path.join(workspaceDir(legacy), 'stream.jsonl'), '\n' + JSON.stringify({ who: 'me', sid: 'ledger-only', text: legacyText, ts: time }) + '\n')
  const host = (id, workspace) => {
    const tools = new Map()
    const contexts = new Map()
    const sections = new Map()
    const session = { id, header: { cwd: workspace }, deriveMessages: () => [] }
    const agent = { id, session, ctx: { on() {}, tools: { register(tool) { tools.set(tool.name, tool) } },
      systemPrompt: { section(provider) { sections.set(provider.name, provider.text) }, context(provider) {
        contexts.set(provider.name, provider.text)
        return () => contexts.delete(provider.name)
      } } } }
    return { agent, tools, contexts, sections }
  }
  const freshHost = host('new-live', fresh)
  const privateHost = host('private-live', privateCwd)
  const unassigned = host('private-unassigned', privateCwd)
  const listeners = new Map()
  apply({ on: (name, fn) => listeners.set(name, fn), effect: fn => cleanup.push(fn()),
    agents: { list: () => [freshHost.agent, privateHost.agent, unassigned.agent] } })
  assert.ok(freshHost.tools.has('recall'), '新工作区应自动挂载记忆')
  assert.equal(fs.existsSync(workspaceDir(old)), false, '挂载时不导入全局历史')
  listeners.get('session/event')(freshHost.agent.session, { type: 'session/created', seq: 0 })
  assert.equal(fs.existsSync(workspaceDir(fresh)), false, '挂载和空会话事件无需开库')
  assert.equal(unassigned.tools.size, 0)
  const privateLedger = workspaceDir(privateCwd, 'separate')
  assert.equal(fs.existsSync(privateLedger), false, '命名线挂载也不打开账本')
  listeners.get('session/event')(privateHost.agent.session, event(privatePrompt))
  const privateAnchor = privateHost.sections.get('hippocampus-self')
  const privateArrival = privateHost.contexts.get('hippocampus-arrival')
  assert.ok(privateAnchor().includes(privateReply), '空账本的首轮可用旧助手原话作身份锚')
  assert.ok(privateArrival().includes(privateReply), '首轮开场能引用旧会话')
  assert.ok(!privateArrival().includes(privatePrompt), '开场概况只引用已经发生的会话')
  assert.ok(!privateArrival().includes(queuedReply))
  const privateRows = fs.readFileSync(path.join(privateLedger, 'stream.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(privateRows.filter(row => row.text === privatePrompt).length, 1)
  assert.ok(!privateRows.some(row => row.text === '未登记会话不应被导入'))
  listeners.get('session/event')(freshHost.agent.session, event(liveText, 2))
  const call = async (target, tool, args) => (await target.tools.get(tool).execute(args)).text
  const recall = async (target, query) => JSON.parse(await call(target, 'recall', { query, compact: true }))
  const match = (hits, text) => hits.find(hit => hit.text === text)
  assert.ok(match(await recall(privateHost, queuedReply), queuedReply), '显式回查补齐首轮推迟的日志尾部')
  const oldHit = match(await recall(freshHost, '量尺校验旧方案'), oldText)
  assert.ok(oldHit)
  assert.equal(oldHit.who, 'user')
  assert.deepEqual(JSON.parse(await call(freshHost, 'memory_read', { ref: oldHit.ref, range: `${oldHit.start}:${oldHit.end}` })), oldHit)
  assert.ok(match(await recall(freshHost, liveText), liveText))
  assert.ok(match(await recall(freshHost, missed), missed))
  assert.ok(match(await recall(freshHost, legacyText), legacyText))
  assert.deepEqual(JSON.parse(await call(freshHost, 'trace', { query: privateText })), [])
  assert.equal(match(await recall(freshHost, privateText), privateText), undefined)
  assert.equal(match(await recall(freshHost, archivedText), archivedText), undefined)
  assert.equal(match(await recall(privateHost, oldText), oldText), undefined)
  assert.match(await call(freshHost, 'trace', { query: '双边标记' }), new RegExp(oldHit.ref))
  const shard = path.join(workspaceDir(old), 'stream.jsonl')
  const first = fs.readFileSync(shard, 'utf8')
  await recall(freshHost, oldText)
  assert.equal(fs.readFileSync(shard, 'utf8'), first, '重复查询不重放旧会话')

  const next = host('next-live', cwd('later'))
  fs.mkdirSync(next.agent.session.header.cwd)
  const nextText = '我会和你一起核对这一条旧记录。'
  const nextLedger = workspaceDir(next.agent.session.header.cwd)
  fs.mkdirSync(nextLedger)
  fs.writeFileSync(path.join(nextLedger, 'stream.jsonl'), JSON.stringify({ who: 'me', sid: 'past', text: nextText, ts: time }) + '\n')
  listeners.get('agent/created')({ agent: next.agent })
  assert.ok(match(await recall(next, liveText), liveText), '后创建的会话能回查另一新工作区')
  const arrival = next.contexts.get('hippocampus-arrival')
  const anchor = next.sections.get('hippocampus-self')
  assert.ok(arrival().includes(nextText), '撤回前会话仍可生成开场提示')
  assert.ok(anchor().includes(nextText), '撤回前会话仍可提供身份锚')
  save({ lines: [...config.lines, { cwd: old, name: 'newly-private', root: 'old-history' }] })
  assert.doesNotMatch(await call(next, 'memory_read', { ref: oldHit.ref }), /双边标记/)
  assert.equal(match(await recall(next, oldText), oldText), undefined)
  save({ scope: 'workspace' })
  assert.match(await call(next, 'memory_read', { ref: oldHit.ref }), /没有该账本的访问权限/)
  assert.equal(arrival(), '', '撤回后已缓存的开场提示也不再提供')
  assert.equal(anchor(), '', '撤回后系统提示不再包含身份锚')
})
