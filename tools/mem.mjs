#!/usr/bin/env node
// mem —— 记忆的 CLI。真正的读写在 tools/mem-core.mjs，插件用的是同一份。
//
//   node tools/mem.mjs add "文本" [--kind decision] [--ws 路径]
//   node tools/mem.mjs recall "一句话" [-n 5] [--scope build/docker]
//   node tools/mem.mjs trace "原话片段"
//   node tools/mem.mjs remember "…" [--key 名字]
//   node tools/mem.mjs map
//   node tools/mem.mjs alias <词> <同义词,同义词>
//   node tools/mem.mjs brief
//   node tools/mem.mjs stats
//   node tools/mem.mjs pin <key> "文本"

import * as core from './mem-core.mjs'
import { createCapture } from './mem-capture.mjs'
import { memoryPage } from './mem-context.mjs'
import { recallFlags } from './mem-recall.mjs'
import { caseSource } from './memory-case-index.mjs'
import { caseRead, caseResult } from '../dsh-memory/lib/memory-case-tools.mjs'
const { append, mark, recall, trace, map, stats, readAll, readPins, readMarks, setPin, addAlias, readAliases, dayOf, buildAssocIndex, assocNeighbors, readAssoc, toolStats, compact, verify, health } = core

const [cmd, ...rest] = process.argv.slice(2)
const caseLookup = () => caseSource('opencode', core.ROOT, process.cwd())

if (cmd === 'recall' && rest.includes('--cases')) {
  const { text, flags } = parseArgs(rest.filter(arg => arg !== '--cases'))
  console.log(caseResult(caseLookup(), text, flags.n))
  process.exit(0)
}
if ((cmd === 'show' || cmd === 'read') && rest[0]?.startsWith('case:')) {
  console.log(caseRead(caseLookup(), rest[0], parseArgs(rest.slice(1)).flags.range))
  process.exit(0)
}

function parseArgs(args) {
  const flags = {}
  const words = []
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { flags[args[i].slice(2)] = args[i + 1]; i++ }
    else if (args[i] === '-n') { flags.n = args[i + 1]; i++ }
    else words.push(args[i])
  }
  return { text: words.join(' ').trim(), flags }
}

const fmt = (d) => {
  const tags = [d.kind !== 'message' ? `<${d.kind}>` : '', d.ws ? `[${d.ws.split(/[\\/]/).pop()}]` : '']
    .filter(Boolean).join(' ')
  return `#${d.seq} ${dayOf(d.ts)}${tags ? ' ' + tags : ''} ${d.text}`
}

if (cmd === 'add') {
  const { text, flags } = parseArgs(rest)
  if (!text) { console.error('要写点什么'); process.exit(2) }
  try {
    const row = append({ who: 'assistant', kind: flags.kind || 'note', text, ws: flags.ws || '', sid: flags.sid || 'cli' },
      { lockTimeout: 60000 })
    console.log('+' + row.seq)
  } catch (error) {
    if (error.code === 'ELOCKED') console.error('等待记忆库写锁超过 60 秒，未追加记录。')
    else if (['EPERM', 'EACCES'].includes(error.code)) console.error(`记忆库操作权限受限（${error.code}），请检查写入权限。`, error.message)
    else throw error
    process.exitCode = 1
  }
} else if (cmd === 'remember') {
  const { text, flags } = parseArgs(rest)
  if (!text) { console.error('要记什么'); process.exit(2) }
  mark(text, flags.key || null, flags.ws || '')
  console.log('记下了')
} else if (cmd === 'pin') {
  const key = rest[0]
  const text = rest.slice(1).join(' ').trim()
  if (!key || !text) { console.error('用法: pin <key> "文本"'); process.exit(2) }
  setPin(key, text)
  console.log('钉住: ' + key)
} else if (cmd === 'alias') {
  const term = rest[0]
  const syn = rest.slice(1).join(' ')
  if (!term || !syn) { console.error('用法: alias <词> <同义词,同义词>'); process.exit(2) }
  const r = addAlias(term, syn)
  console.log(`${r.key} → ${r.synonyms.join(', ')}`)
} else if (cmd === 'recall') {
  const { words, compact, passages } = recallFlags(rest)
  const { text, flags } = parseArgs(words)
  if (!text) { console.error('要查什么'); process.exit(2) }
  if (compact || passages) {
    console.log(core.recallQuotes(text, { n: flags.n, ws: flags.ws, scope: flags.scope, passages }))
    process.exit(0)
  }
  const hits = recall(text, { n: Number(flags.n) || 5, ws: flags.ws || null, scope: flags.scope || null })
  if (hits.note) console.log(`（${hits.note}）`)
  if (hits.aliasHit && hits.aliasHit.length) console.log(`（别名命中：${hits.aliasHit.join(', ')}）`)
  if (hits.assocHit && hits.assocHit.length) console.log(`（联想命中：${hits.assocHit.join(', ')}）`)
  if (!hits.length) { console.log(`（没有相关的。库里 ${readAll().length} 条。）`); if (hits.hint) console.log(hits.hint); process.exit(0) }
  for (const h of hits) console.log(fmt(h) + `  ~${h.score.toFixed(2)}`)
} else if (cmd === 'trace') {
  const q = rest.join(' ')
  const hits = trace(q)
  if (!hits.length) { console.log('（按字没有这句。）'); process.exit(0) }
  for (const h of hits.slice(-10)) console.log(`${fmt(h)}  · ${h.attribution}`)
} else if (cmd === 'assoc') {
  const sub = rest[0]
  if (sub === 'build') {
    const m = buildAssocIndex()
    console.log(`联想图：${m.terms} 个词 · ${m.edges} 条边 · 基于 ${m.docCount} 条`)
  } else if (sub === 'show') {
    const term = String(rest[1] || '').toLowerCase()
    const nb = assocNeighbors(term)
    if (nb === null) { console.log('（还没有联想图，先跑 assoc build）'); process.exit(0) }
    if (!nb.length) { console.log(`（「${term}」没有联想词）`); process.exit(0) }
    console.log(`${term} →`)
    for (const [w, pmi, n] of nb) console.log(`  ${w}  pmi ${pmi} · 共现 ${n}`)
  } else {
    console.log('用法: assoc build | assoc show <词>')
  }
} else if (cmd === 'verify') {
  const v = verify()
  console.log(`ledger=${v.status} 总计 ${v.total} · 已校验 ${v.checked} · 老记录无指纹 ${v.noHash} · blobs ${v.blobs} · 异常 ${v.bad}`)
  if (v.status === 'BAD') {
    for (const p of v.problems.slice(0, 10)) console.log(JSON.stringify(p))
    if (v.pending) console.log('有未纳入检查点的记录；确认来源后用 sync 接纳。sync 不会修复损坏字节。')
    process.exitCode = 1
  } else if (v.status !== 'OK') {
    console.log('提示：有未纳入检查点的尾部或历史基线；不是损坏。用 sync 检查后接纳。')
  }
} else if (cmd === 'sync') {
  console.log(JSON.stringify(core.syncIntegrity(), null, 2))
} else if (cmd === 'unlock') {
  console.log(core.unlockJournal() ? '已释放死亡进程留下的锁' : '没有锁')
} else if (cmd === 'replay') {
  createCapture(core, '').replay()
  console.log('已从持久化事件重放派生记录（按来源 ID 去重）')
} else if (cmd === 'show') {
  const { text, flags } = parseArgs(rest)
  let row = core.getRecord(text)
  if (!row && /^[a-f0-9]{64}$/.test(text)) row = { id: text, text: core.evidence(text).toString('utf8') }
  console.log(memoryPage(row, flags))
} else if (cmd === 'health') {
  const result = health({ report: true })
  console.log(result.line)
  if (!result.ok) process.exitCode = 1
} else if (cmd === 'compact') {
  const apply = rest.includes('--apply')
  const r = compact({ apply })
  console.log(`总计 ${r.total} 条 · 保留 ${r.kept} · 重复 ${r.dropped}`)
  if (r.apply) console.log(`已压实，备份：${r.backup}`)
  else if (r.dropped) console.log('只是同会话重复文本统计；保留原始账本，不支持 --apply。')
} else if (cmd === 'toolstats') {
  const s = toolStats()
  console.log(`工具调用 ${s.total} 条 · ${(s.bytes / 1024).toFixed(1)} KB · 文件操作 ${s.fileOps}`)
  const byTool = Object.entries(s.byTool).sort((a, b) => b[1] - a[1]).slice(0, 12)
  if (byTool.length) console.log('按工具: ' + byTool.map(([k, v]) => `${k} ${v}`).join(' · '))
  const byPhase = Object.entries(s.byPhase)
  if (byPhase.length) console.log('按阶段: ' + byPhase.map(([k, v]) => `${k} ${v}`).join(' · '))
} else if (cmd === 'map') {
  console.log(map())
} else if (cmd === 'brief') {
  const docs = readAll()
  const pins = readPins()
  const marks = readMarks()
  const aliases = readAliases()
  const pinLines = Object.entries(pins)
  console.log(`# 记忆 · ${docs.length} 条 · ${pinLines.length} 钉住 · ${marks.length} 特意记下 · ${Object.keys(aliases).length} 别名\n`)
  if (pinLines.length) {
    console.log('## 钉住')
    for (const [k, v] of pinLines) console.log(`- ${k}: ${v.text}`)
    console.log('')
  }
  if (marks.length) {
    console.log('## 特意记下（最近 5）')
    for (const m of marks.slice(-5)) console.log(`- ${dayOf(m.ts)}${m.key ? ` (${m.key})` : ''} ${m.text}`)
    console.log('')
  }
  const recent = docs.slice(-8)
  if (recent.length) {
    console.log('## 最近 8 条')
    for (const d of recent) console.log('- ' + fmt(d).replace(/^#\d+\s/, ''))
  }
} else if (cmd === 'stats') {
  const s = stats()
  console.log(`条目 ${s.total} · ${(s.bytes / 1024).toFixed(1)} KB · ${s.marks} 记下 · ${s.pins} 钉住`)
  console.log('kind: ' + Object.entries(s.byKind).map(([k, v]) => `${k} ${v}`).join(' · '))
  const ws = Object.entries(s.byWs).filter(([k]) => k)
  if (ws.length) console.log('ws:   ' + ws.map(([k, v]) => `${k.split(/[\\/]/).pop()} ${v}`).join(' · '))
} else {
  console.log(`用法:
  node tools/mem.mjs add "文本" [--kind decision] [--ws 路径]
  node tools/mem.mjs recall "一句话" [-n 5] [--scope build/docker]
  node tools/mem.mjs trace "原话片段"
  node tools/mem.mjs remember "…" [--key 名字]
  node tools/mem.mjs map
  node tools/mem.mjs alias <词> <同义词,同义词>
  node tools/mem.mjs brief
  node tools/mem.mjs stats
  node tools/mem.mjs show <编号|ID|blob哈希> [--offset 0] [--limit 12000]
  node tools/mem.mjs verify | health | toolstats
  node tools/mem.mjs sync       # 检查后接纳历史基线/合法未提交尾部，不修坏字节
  node tools/mem.mjs replay     # 从持久事件重建缺失的派生记录
  node tools/mem.mjs unlock     # 仅释放已死亡写入进程的锁
  node tools/mem.mjs pin <key> "文本"`)
}
