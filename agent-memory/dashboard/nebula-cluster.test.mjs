import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { buildNebulaAtlas, labelNebulae, readNebulaCache, saveNebulaCache } from './nebula-cluster.mjs'

function makeUnit(primaryRef, source, title, text, extra = {}) {
  return {
    primaryRef,
    source,
    workspace: extra.workspace || '',
    sid: extra.sid || primaryRef,
    kind: extra.kind || 'qa',
    highDensity: Boolean(extra.highDensity),
    favorited: Boolean(extra.favorited),
    ts: extra.ts || 1_700_000_000_000,
    title,
    preview: text.slice(0, 100),
    promptText: title,
    answerText: text,
    memberRefs: [primaryRef],
    foldedRefs: [],
    references: extra.references || [],
    duplicateCount: 1,
    searchText: `${title}\n${text}`,
  }
}

test('handles empty and tiny memory sets without NaN or crashes', () => {
  const empty = buildNebulaAtlas([], { rawRefToUnit: new Map(), stamp: 's0' })
  assert.deepEqual(empty.nebulae, [])
  assert.equal(empty.positions.size, 0)
  assert.deepEqual(empty.bridges, [])

  const tinyUnits = [
    makeUnit('opencode:1', 'opencode', '流式验账', '流式验账按 128 KiB 分块校验'),
    makeUnit('dsh:ws:2', 'dsh', '手眼标定', '手眼标定外参旋转矩阵核对'),
  ]
  const rawMap = new Map(tinyUnits.map(u => [u.primaryRef, u.primaryRef]))
  const tiny = buildNebulaAtlas(tinyUnits, { rawRefToUnit: rawMap, stamp: 's1' })
  assert.ok(tiny.nebulae.length >= 1)
  assert.equal(tiny.positions.size, 2)
  for (const pos of tiny.positions.values()) {
    assert.equal(pos.length, 3)
    assert.ok(pos.every(Number.isFinite))
  }
})

test('clusters related memories across ALL agent sources equally into compact nebulae with c-TF-IDF labels', () => {
  const sources = ['opencode', 'dsh', 'workbuddy', 'zcode', 'codex', 'antigravity']
  const topics = [
    { key: 'ledger', words: '流式验账 并发锁 检查点 快照恢复 journal-lock SHA256' },
    { key: 'calib', words: '手眼标定 相机外参 坐标系 雷达变换 calibrateHandEye' },
    { key: 'atlas', words: '三维星图 着色器 体积星云 光流丝带 WebGL2 Three.js' },
  ]
  const units = []
  let idx = 1
  for (const topic of topics) {
    for (let k = 0; k < 12; k++) {
      const src = sources[(idx + k) % sources.length]
      const ref = src === 'dsh' ? `dsh:ws${k % 2}:${idx}` : `${src}:${idx}`
      units.push(makeUnit(
        ref,
        src,
        `${topic.words.split(' ')[0]} · 主题记录 ${k}`,
        `围绕 ${topic.words} 讨论详细实现与边界条件 #${k}`,
        { ts: 1_700_000_000_000 + idx * 60_000, highDensity: k === 0 },
      ))
      idx += 1
    }
  }
  const rawRefToUnit = new Map(units.map(u => [u.primaryRef, u.primaryRef]))
  const first = buildNebulaAtlas(units, { rawRefToUnit, stamp: 'st-36' })
  const second = buildNebulaAtlas([...units].reverse(), { rawRefToUnit, stamp: 'st-36' })

  // Deterministic across input order
  assert.equal(first.nebulae.length, second.nebulae.length)
  assert.ok(first.nebulae.length >= 3 && first.nebulae.length <= 8)

  // Verify DSH & OpenCode & Antigravity from the same topic land in the SAME nebula!
  const ledgerUnits = units.slice(0, 12)
  const ledgerNebulae = new Set(ledgerUnits.map(u => first.unitNebula.get(u.primaryRef)))
  assert.equal(ledgerNebulae.size, 1, 'same-topic records across different agents (including DSH) must share a nebula')

  // Compact envelope check (all positions inside tight radius <= 260)
  for (const pos of first.positions.values()) {
    assert.ok(Math.hypot(...pos) <= 260, `point too far: ${pos}`)
  }

  // Labels reflect real domain terms without hallucination
  const allNames = first.nebulae.map(n => n.name).join(' ')
  assert.match(allNames, /流式验账|并发锁|检查点/)
  assert.match(allNames, /手眼标定|外参|坐标系/)
  assert.match(allNames, /星图|星云|着色器|WebGL2/)
})

test('nebula-layout cache stores zero private text and speeds up reload on matching stamp', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nebula-cache-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cacheFile = path.join(dir, 'nebula-layout.json')

  const secret = '绝密代号Orion99421'
  const units = Array.from({ length: 18 }, (_, i) => makeUnit(
    `opencode:${i + 1}`,
    'opencode',
    `${secret} 方案 ${i % 3}`,
    `包含 ${secret} 的测试文本，主题分簇 ${i % 3 === 0 ? '矩阵标定' : i % 3 === 1 ? '流式验账' : '星图渲染'}`,
  ))
  const rawRefToUnit = new Map(units.map(u => [u.primaryRef, u.primaryRef]))
  const built = buildNebulaAtlas(units, { rawRefToUnit, stamp: 'stamp-v1' })

  saveNebulaCache(cacheFile, built.layoutCache)
  const diskText = await fs.readFile(cacheFile, 'utf8')
  assert.doesNotMatch(diskText, new RegExp(secret), 'nebula-layout.json must contain ZERO private memory text')
  assert.doesNotMatch(diskText, /矩阵标定|流式验账|星图渲染/)

  const cached = readNebulaCache(cacheFile)
  assert.ok(cached)
  const reloaded = buildNebulaAtlas(units, { rawRefToUnit, stamp: 'stamp-v1', previousLayout: cached })
  assert.equal(reloaded.cacheHit, true)
  assert.deepEqual([...reloaded.positions.entries()], [...built.positions.entries()])
  assert.deepEqual(reloaded.nebulae.map(n => n.name), built.nebulae.map(n => n.name))
})

test('clusters 2,400 synthetic units quickly within performance budget', () => {
  const topics = [
    '流式验账 并发锁 校验点 字节摘要',
    '手眼标定 外参变换 旋转矩阵 坐标系',
    '三维星图 着色器 体积星云 光流丝带',
    '五端适配 延迟加载 包体上限 守卫测试',
    '跨项目复用 授权边界 排除条件 方法词表',
    '召回排序 新鲜加分 分段索引 覆盖率',
  ]
  const units = Array.from({ length: 2400 }, (_, i) => {
    const t = topics[i % topics.length]
    return makeUnit(`opencode:${i + 1}`, 'opencode', `${t.split(' ')[0]} #${i}`, `${t} 合成细节记录 ${i}`)
  })
  const rawRefToUnit = new Map(units.map(u => [u.primaryRef, u.primaryRef]))
  const start = performance.now()
  const result = buildNebulaAtlas(units, { rawRefToUnit, stamp: 'perf-2400' })
  const elapsed = performance.now() - start
  assert.ok(result.nebulae.length >= 4 && result.nebulae.length <= 16)
  assert.equal(result.positions.size, 2400)
  assert.ok(elapsed < 3000, `expected < 3000ms for 2400 units, got ${elapsed.toFixed(1)}ms`)
})
