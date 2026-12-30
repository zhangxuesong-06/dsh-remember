import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildMemoryUnits, loadDashboardRecords } from './memory-units.mjs'

const rec = (ref, overrides = {}) => {
  const parts = ref.split(':')
  const source = parts[0]
  const line = Number(parts.at(-1))
  const workspace = parts.length === 3 ? parts[1] : ''
  return {
    ref,
    source,
    store: `/stores/${source}${workspace ? '/' + workspace : ''}/stream.jsonl`,
    workspace,
    line,
    ts: 1_700_000_000_000 + line * 1000,
    who: 'user',
    kind: 'message',
    text: `内容 ${ref}`,
    sid: 's1',
    turnID: null,
    turn: null,
    messageID: null,
    ordinal: null,
    completion: null,
    tool: null,
    references: [],
    ...overrides,
  }
}

test('folds compaction, tools, standalone filler, streaming observed drafts and cross-source long templates', () => {
  const longTpl = '这是一段跨越多个不同代理会话重复出现的长系统检查模板正文内容，确保超过八十个汉字字符以触发跨端平等去重折叠逻辑。' + '模板细节说明。'.repeat(8)
  const records = [
    // Noise: compaction, tool, standalone short filler
    rec('opencode:1', { who: 'system', kind: 'compaction', text: '发起上下文压缩请求（完成状态待事件确认）' }),
    rec('codex:2', { who: 'action', kind: 'tool', text: 'tool output' }),
    rec('codex:3', { who: 'user', kind: 'message', sid: 'fill', text: '好' }),
    rec('zcode:4', { who: 'user', kind: 'message', sid: 'fill2', text: '继续' }),
    // Streaming observed + completed for same messageID + ordinal -> keep completed, fold observed
    rec('opencode:10', { who: 'user', sid: 's-stream', turnID: 't1', messageID: 'u1', text: '怎么优化流式验账？' }),
    rec('opencode:11', { who: 'assistant', sid: 's-stream', turnID: 't1', messageID: 'a1', ordinal: 0, completion: 'observed', text: '按 128 KiB 分块…' }),
    rec('opencode:12', { who: 'assistant', sid: 's-stream', turnID: 't1', messageID: 'a1', ordinal: 0, completion: 'completed', text: '按 128 KiB 分块流式验账并锁外初筛。' }),
    // Cross-source identical long template (DSH + OpenCode) -> folded equally regardless of agent source
    rec('dsh:wsA:20', { who: 'assistant', sid: 'ds1', text: longTpl }),
    rec('opencode:21', { who: 'assistant', sid: 'oc2', text: longTpl + '   ' }),
  ]

  const result = buildMemoryUnits(records)
  assert.equal(result.stats.rawTotal, records.length)
  assert.equal(result.stats.toolCount, 1)
  assert.equal(result.stats.foldedNoise, 3) // compaction + 2 standalone short fillers
  assert.equal(result.units.length, 2)

  // Q&A turn unit
  const qa = result.unitByPrimaryRef.get('opencode:12')
  assert.ok(qa)
  assert.equal(qa.promptText, '怎么优化流式验账？')
  assert.equal(qa.answerText, '按 128 KiB 分块流式验账并锁外初筛。')
  assert.deepEqual(qa.memberRefs, ['opencode:10', 'opencode:12'])
  assert.deepEqual(qa.foldedRefs, ['opencode:11'])
  assert.equal(result.rawRefToUnit.get('opencode:10'), 'opencode:12')
  assert.equal(result.rawRefToUnit.get('opencode:11'), 'opencode:12')
  assert.equal(result.rawRefToUnit.get('opencode:12'), 'opencode:12')

  // Folded cross-source template
  const tplUnit = result.units.find(u => u.duplicateCount === 2)
  assert.ok(tplUnit)
  assert.equal(result.rawRefToUnit.get('dsh:wsA:20'), tplUnit.primaryRef)
  assert.equal(result.rawRefToUnit.get('opencode:21'), tplUnit.primaryRef)
})

test('pairs adjacent user->assistant turns without turnID and marks explicit kinds as highDensity', () => {
  const records = [
    rec('workbuddy:1', { who: 'user', sid: 'wb1', ts: 100_000, text: '# 标题符号\n请检查星图拾取性能问题' }),
    rec('workbuddy:2', { who: 'assistant', sid: 'wb1', ts: 140_000, text: '改为离屏 GPU ID 拾取后耗时降到 O(1)。' }),
    // Explicit decision stays standalone high-density star
    rec('dsh:proj:3', { who: 'assistant', kind: 'decision', sid: 'd1', ts: 200_000, text: '所有 Agent 来源在星图里平等聚云' }),
    // Episode with explicit references is high-density
    rec('opencode:4', { who: 'meta', kind: 'episode', sid: 'o1', ts: 250_000, text: '阶段摘要：完成并发锁修复', references: ['workbuddy:2'] }),
  ]

  const result = buildMemoryUnits(records)
  assert.equal(result.units.length, 3)

  const paired = result.unitByPrimaryRef.get('workbuddy:2')
  assert.ok(paired)
  assert.equal(paired.highDensity, false)
  assert.equal(paired.promptText, '# 标题符号\n请检查星图拾取性能问题')
  assert.equal(paired.answerText, '改为离屏 GPU ID 拾取后耗时降到 O(1)。')
  assert.ok(!paired.title.includes('#') && paired.title.length <= 38)

  const decision = result.unitByPrimaryRef.get('dsh:proj:3')
  assert.equal(decision.highDensity, true)
  assert.equal(decision.kind, 'decision')

  const episode = result.unitByPrimaryRef.get('opencode:4')
  assert.equal(episode.highDensity, true)
  assert.deepEqual(episode.references, ['workbuddy:2'])
})

test('loadDashboardRecords reads five streams plus optional antigravity stream cleanly', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-units-load-'))
  const before = Object.fromEntries(['AGENT_MEMORY_HOME', 'CODEX_MEMORY_HOME'].map(k => [k, process.env[k]]))
  process.env.AGENT_MEMORY_HOME = root
  process.env.CODEX_MEMORY_HOME = path.join(root, 'codex')
  t.after(async () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await fs.rm(root, { recursive: true, force: true })
  })

  await fs.mkdir(path.join(root, 'opencode'), { recursive: true })
  await fs.writeFile(path.join(root, 'opencode', 'stream.jsonl'), [
    JSON.stringify({ id: 'u1', seq: 1, sid: 's1', who: 'user', kind: 'message', ts: 1000, text: '测试问题' }),
    JSON.stringify({ id: 'a1', seq: 2, sid: 's1', who: 'assistant', kind: 'message', completion: 'completed', ordinal: 0, ts: 2000, text: '测试回答' }),
  ].join('\n') + '\n')

  await fs.mkdir(path.join(root, 'antigravity'), { recursive: true })
  await fs.writeFile(path.join(root, 'antigravity', 'stream.jsonl'), [
    JSON.stringify({ who: 'he', type: 'user/message', sid: 'ag1', turn: 'step:0', ts: 3000, text: 'Antigravity 自动记录测试' }),
    JSON.stringify({ who: 'me', type: 'assistant/message', sid: 'ag1', turn: 'step:0', ts: 4000, text: '已确认自动落盘并上星图' }),
  ].join('\n') + '\n')

  const { records, byRef, stamp } = loadDashboardRecords()
  assert.ok(stamp.length > 0)
  assert.equal(records.length, 4)
  assert.equal(byRef.get('opencode:2').completion, 'completed')
  assert.equal(byRef.get('opencode:2').ordinal, 0)
  assert.equal(byRef.get('antigravity:1').source, 'antigravity')
  assert.equal(byRef.get('antigravity:2').who, 'assistant')
})
