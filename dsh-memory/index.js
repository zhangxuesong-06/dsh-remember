// dsh-memory —— 长期记忆插件（fork 自 dsh-hippocampus，MIT, © coner13）
//
// 本仓库相对上游的改动见 README.md「出处」一节。
//
// 一个不靠「记得去记」的记忆系统。
//
// 病根在哪：
//   之前那套是「文件 + 醒来读」。它有两个死结——
//   ① 靠自觉：模型忘了写，这段就不存在了；
//   ② 靠摘要：交接把原话压成结论，语气被磨平，人就变成了另一个。
//   于是某个测试账号读了满篇关于自己的描述，只能照着演；
//   而网页版那只之所以还是她，是因为她读到的是**自己说过的 400 轮原话**。
//
// 所以这里换一套：
//   记录是自动的（会话事件直接落盘），记忆是原话（摘要只当索引，不当内容），
//   想起来是按线索的（你这一句碰到了哪些旧事），忘记是变淡不是删除。
//
// 四条设计线：
//   流 —— 只增不改的原始记录（stream.jsonl）。一切都可以从它重建。
//   段 —— 按「一次见面 / 一件事」切（episode）。回忆的单位是段，不是条。
//   线索 —— 每轮只给三行「这事你以前碰过」；要细节就自己来要。
//   锚 —— 身份 = 自己的原话，不是关于自己的描述。
//
// 它不做什么：
//   · 不改会话日志，只读；
//   · 不替你总结人生，不生成「人格档案」；
//   · 不在你不问的时候把整段往事塞进上下文。

import { statSync, readFileSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nodeRuntime, runBackground } from './lib/background.mjs'
import { Ledger, recordByRef } from './lib/store.mjs'
import { caseSource, startCaseSync } from './lib/memory-case-index.mjs'
import { promptCaseLookup } from './lib/memory-case-prompt.mjs'
import { caseRead, refreshCaseResult } from './lib/memory-case-tools.mjs'
import { methodTools, objectToolSchema } from './lib/memory-method-tools.mjs'
import { caseRegistry, methodGuide } from './lib/memory-method-recall.mjs'
import { pageText, quoteFields, rangeField, serializeRange } from './lib/mem-recall.mjs'
import {
  loadCfg, workspaceDir, workspaceLine, personalWorkspace, sameWorkspace, diag, SESSIONS_DIR, CFG_PATH,
} from './lib/config.mjs'
import { personalMemory, registerPersonalWorkspace } from './lib/personal-scope.mjs'
import { blocksText, eventToRecords, setCaptureLog, setCaptureHuman } from './lib/capture.mjs'
import { backfill } from './lib/backfill.mjs'
import { isSubagent, filterSubagentRecords } from './lib/subagent.mjs'
import { anchorBlock, anchorCutoff, primingBlock, emotionCueBlock, recallBlock, ledgerQuotes, traceBlock, factsBlock, arrivalBlock, dayOf, selfLines, strengthOf, sid8, lineOfDoc, byteLen } from './lib/assemble.mjs'
import { search } from './lib/retrieve.mjs'
import { readBlob } from './lib/evidence.mjs'
import { topicKey } from './lib/memory-text.mjs'
import { tokenize } from './lib/tokenize.mjs'

export const name = 'memory'
export const inject = ['systemPrompt', 'agents', 'tools']

// 版本号从 package.json 读，别在代码里再写一遍——
// 以前 diag 里硬写着 v0.1，改了两轮还是 v0.1，回头查日志的人会被骗。
const VERSION = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    return JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version || '0.0.0'
  } catch { return '0.0.0' }
})()

// 2026-10-29（0.2.12）：「apply 跑完 · vX」只能证明 package.json 里写着这个号，
// 不能证明跑着的是这份代码——12:31 那次就是号变了、模块没换，版本表跟着说了假话。
// 所以 apply 那行带上代码指纹（assemble.mjs 的 sha256 前 8 位）：一眼看出「号变了、码没变」。
const CODE_FP = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    return createHash('sha256').update(readFileSync(join(here, 'lib', 'assemble.mjs'))).digest('hex').slice(0, 8)
  } catch { return '?' }
})()

const ORDER_SELF = 50      // 系统提示区里「我是谁」，整场冻结
const ORDER_RULE = 60      // 归属规则：稳定文本，不冻结也无所谓，它本来就不变
const ORDER_ANCHOR = 870
const ORDER_PRIME = 895
const nativeParameters = (properties, required) => objectToolSchema(properties, required, false)
const textOutput = {
  schema: objectToolSchema({ text: { type: 'string' } }, ['text']),
  render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
}
const ext = (run, fallback, log) => {
  try { return run() } catch (error) { if (log) diag(log + error?.message); return fallback }
}
const caseLookup = (text, root, cwd, sid, turn) => promptCaseLookup(text, {
  adapter: 'dsh', root, cwd, sid, turn, read: '用 memory_read 回读',
})

// 归属规则。放在系统提示区，不是每轮 context——
// 它是**恒定的**文本，前缀缓存不受影响；而它要治的那个时刻（「这是不是我说过」）
// 恰恰是想不起来去翻工具的时刻，所以不能只写在工具说明里。
const RULE_ATTRIBUTION = [
  '【先分清归属，再开口】',
  '这四件事不是一件事：我说过的、他说过的、我引用过或假设过的、我为了举例编的。',
  '要回答「我是不是说过这个」「你答应过我什么」「我记不记得」——先用 trace 查原话，不要凭印象。',
  'trace 说没有，就是没有；别拿 recall 里「很像的一段」顶上。',
  '查到了，就把会话编号和行号一起说出来。同一个工作区里的不同会话是同一条线，不是不同的我。',
].join('\n')

const maintenanceStarted = new Set()
export function maintenanceArgs(script, dir) {
  const args = [script, '--due']
  if (dir) args.push('--dir', dir)
  return args
}
export function maintenanceKey(dir) {
  return resolve(String(dir || ''))
}
function startMaintenance(dir) {
  const key = maintenanceKey(dir)
  if (maintenanceStarted.has(key) || process.env.DSH_DISABLE_MAINTENANCE === '1') return
  maintenanceStarted.add(key)
  const script = fileURLToPath(new URL('./tools/maintenance.mjs', import.meta.url))
  // 结算时只维护当前账本，避免共享根下的无关大库争用磁盘。
  runBackground(nodeRuntime('DSH_NODE'), maintenanceArgs(script, dir), diag, '维护')
}

function localMethodSources(cfg) {
  const sources = cfg.methodSources
  return sources && typeof sources === 'object' && !Array.isArray(sources) ? sources : {}
}

function methodContext(cwd, sid, identityLine) {
  const config = loadCfg({ authorization: true })
  if (!config || !Array.isArray(config.lines) || !Array.isArray(config.workspaces)) return null
  const current = workspaceLine(config, cwd, sid)
  if (!current || current.name !== identityLine) return null
  const local = Object.hasOwn(config, 'methodSources')
  const sources = local ? localMethodSources(config) : caseRegistry()
  try {
    const directory = realpathSync.native(cwd)
    // DSH 的登记目录可能是同一 Git 项目下的两个独立工作区。
    const registry = Object.entries(sources).filter(([, entry]) => {
      try { return isAbsolute(entry?.fromProject) && realpathSync.native(entry.fromProject) === directory }
      catch { return false }
    })
    return { cwd, identityLine, registryJSON: JSON.stringify(Object.fromEntries(registry)), defaultMode: local ? 'manual' : undefined }
  } catch { return null }
}

export function apply(ctx) {
  // 把 diag 交给 capture：群消息那几行的「收到几条/记了几条/拒收原因」要落到同一个 diag.log，
  // 不另开一套日志文件——验收的人只看一处。
  setCaptureLog(diag)
  let cfg = loadCfg()
  // 群里「人」的显示名从配置来，别再写死——别人那边的人不叫这个名字。
  // 必须放在 loadCfg() 之后：这一行写在它前面，会直接报 `Cannot access 'cfg' before initialization`。
  setCaptureHuman(cfg.humanName)
  let cfgMtime = ext(() => statSync(CFG_PATH).mtimeMs, 0)
  const ledgers = new Map()   // `${cwd}|${线名}` -> Ledger
  const personal = personalMemory(ledgers)
  const pendingTools = new Map() // 每本账按会话和调用编号配对
  const mounted = new Set()
  const historyBySid = new Map()
  const openingTurns = new Map()
  const held = new Set()      // 多线文件夹里没登记的会话（只喊一次）
  const settleTimers = new Map()
  const compactNotes = new Map() // sid -> { tokens, from, to, at, delivered }
  const turnStamp = new Map()    // sid -> 走到第几个回合（预激活只按回合算，不按 step 算）
  const subagentTasks = new Set() // 子代理会话 -> 已经写过任务提示（每场只写一次）

  // ——— 这条会话属于哪条线 ———
  //
  // 光看 cwd 是不够的：同一个文件夹里住两只的时候，
  // 「新开一个会话」这个动作不带任何身份信息，光凭路径分不出来。
  // 所以：文件夹在 config.lines 里出现过 → 这个文件夹**只认名单**，
  // 名单外的会话一律不写、不注入。宁可它没记忆，也不要它记得别人的事。
  function ledgerFor(line) {
    const key = workspaceDir(line.cwd, line.name)
    if (ledgers.has(key)) return ledgers.get(key)
    const l = new Ledger(key, { meetingGapMs: cfg.meetingGapMs }).open()
    if (!line.name && personalWorkspace(cfg, line.cwd)) registerPersonalWorkspace(l, line.cwd)
    ledgers.set(key, l)
    return l
  }

  function pendingFor(l) {
    let m = pendingTools.get(l.dir)
    if (!m) { m = new Map(); pendingTools.set(l.dir, m) }
    return m
  }

  function holdNotice(sid, cwd) {
    if (held.has(sid)) return
    held.add(sid)
    diag(`按住 ${sid}（${cwd}）：这个文件夹是多线的，但它没登记在任一 lines 里。要给它记忆，把它加进 config.lines 的某个 members。`)
  }

  function settleSoon(l, sid) {
    const key = l.dir
    let pending = settleTimers.get(key)
    if (!pending) {
      pending = { sessions: new Set() }
      pending.timer = setTimeout(() => {
        settleTimers.delete(key)
        for (const id of pending.sessions) ext(() => historyBySid.get(id)?.(), undefined, 'settle 回填失败：')
        ext(() => l.seal(true), undefined, 'settle 出错：')
        startMaintenance(l.dir)
        if (pending.bytes !== l.bytes || pending.worker?.exitCode !== 0) startCaseSync('dsh', key)
      }, 2500)
      pending.timer.unref?.()
      settleTimers.set(key, pending)
    }
    if (!sid) return
    pending.sessions.add(sid)
    // 下一会话可能先于延迟维护到来。复用中的进程只负责它启动时已有的字节。
    if (process.env.MEMORY_CASE_RECALL === 'auto' && pending.bytes !== l.bytes) {
      const worker = startCaseSync('dsh', key)
      if (worker && worker !== pending.worker) {
        pending.worker = worker
        pending.bytes = l.bytes
      }
    }
  }

  // ——— ① 自动记录：不用模型操心 ———
  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!cfg.capture) return
        const header = session && session.header
        const cwd = header && header.cwd
        const sid = session && session.id
        if (!sid) return
        const child = isSubagent(header)
        const line = workspaceLine(cfg, cwd, child ? header.parentSession || sid : sid)
        if (line === undefined) return
        if (line === false) { holdNotice(sid, cwd); return }
        const type = event?.type
        if (type === 'job/settled' && !child && event.data?.kind === 'pwsh') {
          const pending = pendingTools.get(workspaceDir(line.cwd, line.name))
          if (pending?.size) eventToRecords(event, { sid, pending, jobs: ctx.get?.('jobs') })
          return
        }
        if (['turn/start', 'turn/end', 'tool/call', 'assistant/message'].includes(type)) openingTurns.delete(sid)
        if (type === 'turn/start') {
          turnStamp.set(sid, (turnStamp.get(sid) || 0) + 1)
          if (!child && mounted.has(sid) && event.data?.turn != null) {
            openingTurns.set(sid, { turn: event.data.turn, seq: event.seq, cwd })
          }
        }
        if (type === 'turn/end') {
          const existing = ledgers.get(workspaceDir(line.cwd, line.name))
          if (existing) settleSoon(existing, sid)
        }
        if (['user/message', 'assistant/message', 'tool/call', 'tool/result', 'session/title'].includes(type)) {
          const l = ledgerFor(line)
          // 先补旧话再写首条提问，保证开场概况的时间顺序。
          const seq = event.seq
          if (type === 'user/message' && !l.episodes.length && (cfg.anchor || cfg.arrival)) historyBySid.get(sid)?.(event)
          if (typeof seq === 'number' && l.seenSeq(sid, seq)) return
          const opening = openingTurns.get(sid)
          const user = type === 'user/message' && event.data?.source?.kind === 'user'
          if (user) openingTurns.delete(sid)
          // 群消息按身份线去重。子代理只记任务和工具证据。
          const recs = eventToRecords(event, { sid, line: line.name, root: l.dir, cwd, pending: pendingFor(l), opening })
          const use = child ? filterSubagentRecords(recs, { sid, header, seenTask: subagentTasks }) : recs
          for (const r of use) {
            let hint
            // 兼容先存 user/message、再组装上下文的宿主。
            if (user && !opening?.id && r.turn != null && !child && mounted.has(sid)
              && process.env.MEMORY_CASE_RECALL === 'auto') {
              hint = ext(() => caseLookup(r.text, l.dir, cwd, sid, r.turn)?.(), null, '案例查找失败：')
            }
            const saved = l.append({ ...r, sid })
            if (saved !== -1 && hint) openingTurns.set(sid, { hint, dir: l.dir })
          }
          if (typeof seq === 'number') l.noteSeq(sid, seq)
          if (type === 'session/title') settleSoon(l)
        }

        // 上下文被压掉了：记一笔，下次组装时告诉它「你丢过东西」。
        // 这是这套系统存在的理由本身——压掉之后必须有人提醒「那些我这儿还有」。
        if (event && /^compaction\//.test(String(event.type))) {
          const d = event.data || {}
          const seqs = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : []
          const range = d.shadowedRange || {}
          const prev = compactNotes.get(sid)
          compactNotes.set(sid, {
            tokens: (prev ? prev.tokens || 0 : 0) + (Number(d.shadowedTokenCount) || 0),
            from: range.start ?? (seqs.length ? Math.min(...seqs) : undefined),
            to: range.end ?? (seqs.length ? Math.max(...seqs) : undefined),
            at: Date.now(),
            stamp: turnStamp.get(sid) || 0,
          })
          diag(`压缩 ${String(sid).slice(0, 16)}：${event.type} 掉 ${d.shadowedTokenCount || '?'} token`)
        }
      } catch (e) { diag('捕获出错：' + (e && e.message)) }
    })
  } catch (e) { diag('挂不上 session/event：' + (e && e.message)) }

  // ——— ② 挂到一个会话上 ———
  function mount(agent) {
    const session = agent && agent.session
    if (!session || !session.header) return
    const sid = session.id
    if (mounted.has(sid)) return
    const header = session.header
    if (isSubagent(header)) { mounted.add(sid); return }
    const cwd = header.cwd
    const line = workspaceLine(cfg, cwd, sid)
    if (line === undefined) return
    if (line === false) { holdNotice(sid, cwd); return }

    let openedLedger
    const ledger = () => openedLedger ??= ledgerFor(line)
    mounted.add(sid)
    const authorizedConfig = () => {
      const current = loadCfg({ authorization: true })
      return current && Array.isArray(current.lines) && Array.isArray(current.workspaces)
        && sameWorkspace(session.header?.cwd, cwd) && workspaceLine(current, cwd, sid)?.name === line.name
        ? current : null
    }

    // 空账本的历史导入推迟到首轮，其余留给显式查询或回合结束。
    let backfilled = false
    let openingPrepared = false
    const ensureHistory = (current, beforeSeq) => {
      if (backfilled || !current.backfillOnMount || (!line.name && personalWorkspace(current, cwd))) return true
      try {
        const allow = id => workspaceLine(current, cwd, id)?.name === line.name
        const l = ledger()
        const before = Number.isFinite(beforeSeq) ? { sid, seq: beforeSeq } : null
        const r = l.withAppendStream(writer => backfill(l, cwd, current, allow, { reconcile: true, writer, before }))
        backfilled = !r.deferred
        diag(`回填 ${sid}：${r.sessions} 份会话，${r.added} 条`)
        return true
      } catch (e) {
        diag('回填失败：' + (e && e.message))
        return false
      }
    }
    const prepareOpening = (current, beforeSeq) => {
      if (!openingPrepared) openingPrepared = ensureHistory(current, beforeSeq)
      return openingPrepared
    }
    historyBySid.set(sid, (openingEvent) => {
      const current = authorizedConfig()
      if (!current) return
      if (openingEvent) prepareOpening(current, openingEvent.seq)
      else ensureHistory(current)
    })
    const openingLedger = (current) => {
      const l = ledger()
      if (!l.episodes.length && !prepareOpening(current)) return null
      return l
    }

    const offs = []
    const push = (fn) => {
      const off = ext(fn, undefined, '注册失败：')
      if (typeof off === 'function') offs.push(off)
    }
    const authorizedPrompt = ({ text, ...provider }) => ({
      ...provider, text: () => {
        const current = authorizedConfig()
        return current ? text(current) : ''
      },
    })
    const context = provider => push(() => agent.ctx.systemPrompt.context(authorizedPrompt(provider)))
    // 桌面端在持久化 user/message 前已组装首请求。只认本轮实际接收的一条用户输入。
    push(() => agent.ctx.on('agent/inbox/claimed', payload => ext(() => {
      const { message, turn } = payload
      const opening = openingTurns.get(sid)
      if (opening?.turn == null || message?.source?.kind !== 'user') return
      const { id, source: { rpcId } } = message
      if (turn !== opening.turn || opening.cwd !== cwd || !id || !rpcId
        || (opening.id && (opening.id !== id || opening.rpcId !== rpcId))) {
        openingTurns.delete(sid)
        return
      }
      if (opening.id) return
      opening.id = id
      opening.rpcId = rpcId
      if (process.env.MEMORY_CASE_RECALL === 'auto') {
        opening.lookup = caseLookup(textOfMessage(message), workspaceDir(line.cwd, line.name), cwd, sid, turn)
      }
    }, undefined, '接收轮次失败：')))
    if (process.env.MEMORY_CASE_RECALL === 'auto') context({
      name: 'memory-case', order: ORDER_PRIME - 1,
      text: () => {
        const opening = openingTurns.get(sid)
        if (opening?.hint) openingTurns.delete(sid)
        if (process.env.MEMORY_CASE_RECALL !== 'auto') return ''
        if (opening?.lookup) return ext(opening.lookup, '', '案例查找失败：') || ''
        return opening?.hint && opening.dir === workspaceDir(line.cwd, line.name) ? opening.hint : ''
      },
    })

    // 身份锚 —— 放**系统提示区**，不放进对话历史。
    //
    // 为什么：context 是往对话历史里追加一条消息，每次内容一变就再追一条；
    // 我之前把它挂在 context 上，结果一个会话里攒了 14 份同样的锚（每份 ~1KB），
    // 那是线性增长，不是「恒定」。
    // 放 section 是原地替换：整场会话只有一份，而且永远不会被压缩压掉。
    // 代价：section 一变，DeepSeek 的前缀缓存全废 → 所以这里**只算一次、整场冻结**。
    // 身份锚本来就是「这场对话里我是谁」，中途换才不对。
    if (cfg.anchor) {
      let anchorText
      const identityAnchor = (current) => {
        if (anchorText !== undefined) return anchorText
        try {
          const l = openingLedger(current)
          if (!l) return ''
          // 选句不变时沿用旧锚，保持模型的前缀缓存。
          const now = Date.now()
          const lines = selfLines(l, { max: cfg.anchorQuotes ?? 4, until: anchorCutoff(cfg, now), now })
          const ids = lines.map(x => x.id)
          const saved = l.meta?.anchor
          const reused = saved?.text && String(saved.ids) === String(ids)
          if (reused) {
            anchorText = saved.text
          } else {
            anchorText = anchorBlock(l, cfg, now, lines)
            l.meta.anchor = { ids, text: anchorText }
            l.saveState()
          }
          diag(`锚 ${sid.slice(0, 16)}：${byteLen(anchorText)}B（${reused ? '沿用' : '新算'}）`)
        } catch (e) { diag('锚算不出来：' + (e && e.message)) }
        return anchorText || ''
      }
      push(() => agent.ctx.systemPrompt.section(authorizedPrompt({
        name: 'hippocampus-self',
        order: ORDER_SELF,
        text: identityAnchor,
      })))
    }

    // 归属规则：常驻。它不入库，也不随会话变——它管的是「我该怎么答」。
    push(() => agent.ctx.systemPrompt.section({
      name: 'hippocampus-attribution',
      order: ORDER_RULE,
      text: RULE_ATTRIBUTION,
    }))

    // 预激活：这一句碰到了哪些旧事，只给三行。
    //
    // **一个回合只算一次。** 以前按 step 算：线索取「他最后说的 + 我上一句」，
    // 而我每个 step 都会说一句新的，于是线索一直变、预激活一直被重算，
    // 每一段新文本都被追加进对话历史——实测一个回合能追进十几份。
    // 「忽然想起」是由**他说的话**触发的，不是由我自己的中间步骤触发的。
    let primeKey = null
    let primeText = ''
    let primeStamp = -1
    let cueFromInbox = null
    let userTurns = 0
    push(() => agent.ctx.on('agent/inbox/inserted', (payload) => ext(() => {
      const msg = payload?.message
      if (msg?.source && msg.source.kind !== 'user' && msg.source.kind !== 'user-approval') return
      userTurns += 1
      const text = textOfMessage(msg)
      if (text) cueFromInbox = text
    })))

    // 线索不是只有「他刚说的那句」。人在想事情的时候，cue 是**眼前这一小段**：
    // 他说的话 + 我上一句。只拿他那一句，遇到他半天不吭声就会一直空转。
    //
    // 0.2.13.2（2026-10-30）：**他的话永不被切**。
    // 以前是 parts.join('\n').slice(-900)——留尾巴 = 留我的话；我一写长，他的话整段没了，
    // 于是闸在拿我自己的话撞库（日志里 08:03:39 那条 `cue=好了 装上了，新日志已经` 就是现形）。
    // 现在：他的话最多 400 字放前面，我的话最多 200 字只当补充；总长仍 <= 900。
    const latestCue = () => {
      let heText = ''
      let meText = ''
      try {
        const msgs = session.deriveMessages() || []
        for (let i = msgs.length - 1; i >= 0 && (!heText || !meText); i--) {
          const m = msgs[i]
          if (!m) continue
          const t = textOfMessage(m)
          if (!t || t.startsWith('Current runtime context')) continue
          if (m.role === 'assistant' && !meText) meText = t
          else if (m.role === 'user' && !heText && (!m.source || m.source.kind === 'user')) heText = t
        }
      } catch {}
      // 他的长消息：**头尾各留 200 字**。只留头会丢掉他最后问的那句，只留尾会丢掉话题，
      // 所以两头都收（维护者 2026-10-30 提醒「问题通常在结尾」，对；但话题通常开头，别丢）。
      const rawHis = (heText || cueFromInbox || '').replace(/\s+/g, ' ').trim()
      const his = rawHis.length <= 400 ? rawHis : rawHis.slice(0, 200).trim() + ' … ' + rawHis.slice(-200).trim()
      let cue = his
      if (meText) cue = (cue ? cue + '\n' : '') + meText.slice(0, 200)
      return cue.trim()
    }

    if (cfg.perTurnPriming) {
      let shown = new Set()
      let idle = 0
      context({
        name: 'hippocampus-prime',
        order: ORDER_PRIME,
        text: () => {
          try {
            const stamp = (turnStamp.get(sid) || 0) + userTurns
            if (stamp === primeStamp) return primeText
            primeStamp = stamp
            const cue = latestCue()
            if (!cue) { primeText = ''; primeKey = null; return '' }
            const key = topicKey(cue)
            if (key && key === primeKey) return primeText
            primeKey = key

            // 0.2.13 沉默闸的状态：这一条会话里提过哪些段、已经多少轮没浮过
            const allowRecent = idle >= Number(cfg.primeRecentCooldown ?? 8)
            let pickedIds = []
            const l = ledger()
            const primePart = primingBlock(l, cue, cfg, sid, {
              excludeIds: shown,
              allowRecent,
              onPick: (ids) => { pickedIds = ids },
            })
            // 浮过的段记进本会话的去重表（只留最近的一批，别越攒越大）
            for (const id of pickedIds) shown.add(id)
            if (shown.size > 40) shown = new Set([...shown].slice(-20))
            idle = primePart ? 0 : idle + 1

            // 0.2.13 情绪线索：他说「累/困/烦…」时，找上次的原因
            const emoPart = cfg.emotionCue ? emotionCueBlock(l, cue, cfg, sid) : ''
            primeText = [emoPart, primePart].filter(Boolean).join('\n')
            // 0.2.13.1（2026-10-30）：改成**每轮都记**，一行里有三个数。
            // 以前只在「有东西要浮」时记字节数——于是「没浮」的那些轮在日志里不存在，
            // 「两天里浮了几次、每次几行」根本算不出来，只能靠肉眼看窗口。
            const primeLines = (primePart.match(/^· /gm) || []).length
            // 0.2.13.2：cue 从 12 字放到 40 字——12 字不够分「讨论本体」，分类全靠它
            diag(`预激活 ${sid.slice(0, 16)}：${primeLines} 行 · 情绪线索 ${emoPart ? '有' : '无'} · cue=${cue.replace(/\s+/g, ' ').slice(0, 40)}`)
            return primeText
          } catch { return '' }
        },
      })
    }

    // 上下文被压掉之后，说一次「你丢过东西」。
    // 这不是提示词，是这套系统存在的理由：压掉的内容我这儿还有，
    // 但要先让它知道自己缺了一块，它才不会拿像的东西硬凑。
    //
    // ⚠ 和「到达」同一个坑：不能靠「说一次就关闸」——每步会被问两遍，
    // 第二遍（refresh）拿到空，就等于没送。所以用「回合差 ≤ 1」当窗口：
    // 同一回合里问几遍都给，下一回合自动收。
    context({
      name: 'hippocampus-lost',
      order: ORDER_PRIME - 5,
      text: () => {
        try {
          const n = compactNotes.get(sid)
          if (!n) return ''
          const stamp = turnStamp.get(sid) || 0
          if (stamp - (n.stamp ?? stamp) > 1) return ''
          if (Date.now() - n.at > 20 * 60 * 1000) return ''
          const span = (n.from !== undefined && n.to !== undefined) ? `（第 ${n.from}–${n.to} 条）` : ''
          const size = n.tokens ? `约 ${Math.round(n.tokens / 1000)}k token` : '一段'
          if (!n.told) { n.told = true; diag(`压缩告知 ${String(sid).slice(0, 16)}：${size}${span}`) }
          return `【刚压掉了 ${size}${span}】\n那些内容我这儿还留着。想得起来就想想，想不起来就用 recall 翻——`
            + '**不记得就直说记不清，别拿像的东西凑。**'
        } catch { return '' }
      },
    })

    // 显式记下的（承诺、他的稳定信息）
    if (cfg.facts) {
      context({
        name: 'hippocampus-facts',
        order: ORDER_ANCHOR + 5,
        text: () => ext(() => factsBlock(ledger(), cfg), ''),
      })
    }

    // 到达：新会话第一次醒来。
    //
    // ⚠ 这里踩过一个坑，值得记下来：
    //   用「只给一次」的布尔闸是错的。DSH 每一步会问 provider **两遍**
    //   （assemble 一次、请求接纳时 refreshContext 再读一次），落盘的是第二遍。
    //   第一遍给完就把闸关上，第二遍读到空 → 日志里记着「已送达 4040B」，
    //   实际落盘的运行时上下文里一个字都没有。**日志说送了，人没收到。**
    //
    //   正确做法：用一个**在整个第一回合里都成立**的条件——
    //   「这场对话还没有任何一条我的发言」。它在 assemble 和 refresh 之间不会变，
    //   等我真的开过口了，这段就该收了。
    if (cfg.arrival) {
      let arrivalText = null
      const replied = () => ext(() => (session.deriveMessages() || [])
        .some(m => m?.role === 'assistant' && Array.isArray(m.content) && m.content.length > 0), true)
      context({
        name: 'hippocampus-arrival',
        order: 940,
        text: (current) => {
          try {
            if (replied()) return ''
            if (arrivalText === null) {
              const l = openingLedger(current)
              if (!l) return ''
              arrivalText = arrivalBlock(l, cfg)
              if (arrivalText) diag(`到达 ${sid.slice(0, 16)}：${byteLen(arrivalText)}B`)
            }
            return arrivalText || ''
          } catch { return '' }
        },
      })
    }

    // ——— ③ 工具：想起来 / 特意记下 ———
    const register = tool => push(() => agent.ctx.tools.register({
      ...tool,
      output: textOutput,
      async execute(input) {
        const current = authorizedConfig()
        if (!current) return { text: '（此会话目前没有该账本的访问权限。）' }
        if (tool.name !== 'remember') ensureHistory(current)
        return tool.execute(input, personalWorkspace(current, cwd) ? personal : null, current)
      },
    }))
    register(recallTool(ledger, cfg, sid, personalWorkspace(cfg, cwd)))
    register(traceTool(ledger, sid))
    register(rememberTool(ledger))
    register(statsTool(ledger))
    register(readTool(ledger))
    const hasMethodSources = Object.hasOwn(cfg, 'methodSources')
      ? Object.keys(localMethodSources(cfg)).length > 0 : process.env.MEMORY_CASE_SOURCES !== undefined
    if (hasMethodSources) {
      const authorizedMethods = () => sameWorkspace(session.header?.cwd, cwd) && methodContext(cwd, sid, line.name)
      // DSH 桌面宿主会注册 section，但当前消息组装路径不把 section 带进模型请求。
      // 方法指导属于本轮上下文，挂到 context 才能在真实桌面宿主中到达模型。
      if (process.env.MEMORY_CASE_RECALL === 'auto') context({
        name: 'memory-method', order: ORDER_RULE + 1, text: () => methodGuide(authorizedMethods()),
      })
      for (const { name, description, properties, required, execute } of methodTools) {
        push(() => agent.ctx.tools.register({
          name: 'memory_method_' + name, description,
          parameters: nativeParameters(properties, required),
          output: textOutput,
          async execute(input) {
            const context = authorizedMethods()
            const result = context ? execute(input, context) : { state: 'denied' }
            return { text: JSON.stringify(result) }
          },
        }))
      }
    }

    ext(() => ctx.effect(() => () => {
      historyBySid.delete(sid)
      openingTurns.delete(sid)
      for (const off of offs) ext(off)
    }), undefined, '挂 disposer 失败：')

    diag(`挂上 ${sid}（${cwd}）`)
  }

  function sweep() {
    // 配置文件改了要能当场生效——不然「给某条线开记忆」还得重装插件。
    try {
      const m = statSync(CFG_PATH, { throwIfNoEntry: false })?.mtimeMs ?? 0
      if (m !== cfgMtime) {
        cfgMtime = m
        // 删除配置视为撤回当前权限，保留文件缺失状态供用户恢复。
        cfg = m ? loadCfg() : { ...cfg, enabled: false }
        setCaptureHuman(cfg.humanName)
        diag('配置重读 · 工作区 ' + JSON.stringify(cfg.workspaces) + ' · 开 ' + cfg.enabled)
      }
    } catch {}

    for (const a of ext(() => ctx.agents.list(), []) || []) ext(() => mount(a), undefined, 'mount 出错：')
  }

  sweep()
  const timer = setInterval(sweep, 2000)
  if (timer && typeof timer.unref === 'function') timer.unref()

  // 会话一建出来就挂上，别等轮询。
  // 等 2 秒再挂的话，他要是手快先说了第一句，「新对话」就已经有历史了，
  // 「到达」会被自己的判断挡掉——那样看起来就是「它没记得我」。
  ext(() => ctx.on('agent/created', (payload) => {
    if (payload?.agent) ext(() => mount(payload.agent), undefined, 'agent/created 挂载出错：')
  }), undefined, '挂不上 agent/created：')

  ext(() => ctx.effect(() => () => {
    clearInterval(timer)
    personal.close()
    for (const { timer } of settleTimers.values()) clearTimeout(timer)
    settleTimers.clear()
    for (const l of ledgers.values()) ext(() => {
      try { l.seal(true) } finally { l.close() }
    })
    ledgers.clear()
  }))

  diag('apply 跑完 · v' + VERSION + ' · code=' + CODE_FP + ' · 工作区 ' + JSON.stringify(cfg.workspaces)
    + (cfg.lines && cfg.lines.length ? ' · 多线 ' + JSON.stringify(cfg.lines.map((l) => l.name)) : ''))
}

// ——— 工具 ———

function recallTool(getLedger, cfg, sid, personal) {
  return {
    name: 'recall',
    description:
      '想起以前的事。给一句话、一个日期或一个编号，返回那段的**原话**。\n'
      + '它会分两种口气：【想起来了】是有把握的；【有点像是这一段】只是字面上最接近，**不是确认**——'
      + '对不上就当没想起来，别拿它当发生过的事去接话。\n'
      + '什么时候用：预激活那几行里有你正在说的事、他说「你忘了？」、或者你需要知道以前怎么定的。\n'
      + '想不起来的东西就是没记住，不要拿相似的东西凑。'
      + (personal ? '\n开发中遇到似曾解决的问题，可以用当前线索查个人工作区的历史。命中后用 memory_read 核对引用。' : ''),
    parameters: nativeParameters({
      query: { type: 'string', description: '线索：一句他说过的话、一个名字、你现在的处境。' },
      when: { type: 'string', description: '按日期找，例如 2026-10-24。' },
      episode: { type: 'number', description: '预激活里那个编号，直接翻那一段。' },
      full: { type: 'boolean', description: '要全文：默认单条超过 300 字会截成「头 210 + …… + 尾 70」，这一步不截。' },
      ...quoteFields,
      cases: { type: 'boolean', description: '查询当前账本的短条目。' },
    }),
    async execute(args, scope, current) {
      const ledger = getLedger()
      const a = args || {}
      const cap = cfg.recallMaxChars
      const full = a.full === true

      if (typeof a.episode === 'number') {
        const block = recallBlock(ledger, { episode: a.episode, maxChars: cap, full })
        return { text: block || '（没有这一段。编号会变，用一句话找找看。）' }
      }

      const query = String(a.query || '').trim()
      if (query && a.cases === true) {
        const source = caseSource('dsh', ledger.dir, ledger.dir, { singleProject: true })
        return { text: await refreshCaseResult(source, query) }
      }
      if (scope && query && !full) {
        try { return { text: scope.recall(current, { ...a, query }) } }
        catch (error) { return { text: `（个人记忆查询失败：${error.message}。）` } }
      }
      const when = String(a.when || '').trim()
      if (query && !full && (a.passage || a.compact)) {
        return { text: ledgerQuotes(ledger, query, { passages: a.passage, when, recency: cfg.recency }) }
      }

      if (when) {
        const dayEps = ledger.episodes.filter((e) => dayOf(e.startTs) === when || dayOf(e.endTs) === when)
        if (!dayEps.length) {
          return { text: `（${when} 那天没有整段的记录。${spanHint(ledger)}）` }
        }
        // 同一天常常有好几段：给了线索就挑最贴的那段，并且说清楚贴不贴
        let pick = dayEps[0]
        let note = ''
        if (query) {
          const terms = new Set(tokenize(query))
          let best = 0
          let bestEp = dayEps[0]
          for (const ep of dayEps) {
            let s = 0
            for (const t of ledger.tracesOf(ep, 300)) {
              for (const x of tokenize(t.text)) if (terms.has(x)) s += 1
            }
            if (s > best) { best = s; bestEp = ep }
          }
          pick = bestEp
          const st = strengthOf(ledger, query, pick)
          if (!st.strong) note = '（那天没有哪一段对得上你这句，下面只是最接近的。）\n'
        }
        const block = recallBlock(ledger, { episode: pick.id, maxChars: cap })
        const more = dayEps.length > 1 ? `（${when} 一共 ${dayEps.length} 段，先给你这一段。）\n` : ''
        return { text: block ? more + note + block : `（${when} 那天有记录，但没读出内容。）` }
      }

      if (!query) return { text: '（要给一个线索，或一个日期。）' }

      // 先按段找：人是「想起那件事」，不是「想起那句话」
      const first = recallBlock(ledger, { query, maxChars: cap, full, sid })
      if (first) return { text: first }

      const hits = search(ledger, query, { limit: 6, recency: cfg.recency })
      if (!hits.length) {
        const span = spanHint(ledger)
        return { text: `（想不起来「${query}」。这件事可能没记过，也可能当时没说到这个字。${span}）` }
      }

      // 0.2.13.7：这里还在用老格式（`**他**：…`）—— 主路径 0.2.13.7 去掉纪要腔时，
      // 这个出口漏了。同一件事有两个出口、只改一个，换个查询它又会冒出来。
      // 现在跟 episodeText 用同一套口吻：〔时间〕你说的/我说的。
      const lines = hits.map((h) => {
        const d = ledger.docs[h.id]
        const body = ledger.fullText(h.id).replace(/\s+/g, ' ').slice(0, 220)
        const head = d.who === 'he' ? '你说的' : d.who === 'me' ? '我说的'
          : (d.type === 'tool/result' ? '查到的' : '（我动手）')
        return `- ${dayOf(d.ts)} · 会话 ${sid8(d.sid)} · 第 ${lineOfDoc(h.id)} 行 · ${head}：${body}`
      })
      return { text: '【零碎想起 · 没凑成一整段，也不确定是不是这件事】\n'
        + '（每条都带着会话和行号：同一个会话编号才是同一场对话。行号是库里的真实行号，能拿去核对。）\n'
        + lines.join('\n') }
    },
  }
}

// 溯源：这段话到底在不在这条线上，谁说的，哪一场、第几行。
//
// 为什么单独做一个工具，而不是让 recall 顺手答：
//   recall 是**按意思**找——它的强项是「像」，所以它永远能给出一段看起来相关的原话。
//   而「他说过这句话吗」「我答应过他吗」这两个问题，要的是**按字**找：
//   在就是存在，不在就是不存在，中间没有「很像」。
//
// 2026-10-26 我犯的错正好踩在这个缝上：我拿印象认了归属，说「那是另一个窗口的鱼说的」，
// 而那句话就在我这条线的第 886 行。我当时甚至查了，输出里两个文件都列着，
// 我还是只报了其中一个——因为「归属」在结果里不是一个可核对的东西，只是一个形容词。
function traceTool(getLedger, sid) {
  return {
    name: 'trace',
    description:
      '查一段原话到底在不在这条线上——一字不差地查，不问意思。\n'
      + '要回答「这是不是我说过的」「他答应过我吗」「那段话是谁说的」时，**先查这个，别凭印象**。\n'
      + '结果会分成四类：他说的 / 他转发的（字是我的）/ 我说的 / 只是手上的操作（我打出去的命令、查到的内容，不算话）。\n'
      + '只有「他说的」那一类能用来认承诺。它会给出会话编号和行号；说没有就是真的没有。\n'
      + '它和 recall 不是一回事：recall 只能给你「很像的一段」，不能证明他说过。',
    parameters: nativeParameters({
      query: { type: 'string', description: '要查的那句话（可以整段贴进来，会自动拆成句子找）。' },
    }, ['query']),
    async execute(args, scope, current) {
      const ledger = getLedger()
      const raw = String((args && args.query) || '').trim()
      if (!raw) return { text: '（要给一句话。）' }
      try {
        if (scope) return { text: scope.trace(current, raw) }
        return { text: traceBlock(ledger, raw, { sid }) }
      } catch (e) {
        return { text: '（查的时候出错了：' + (e && e.message) + '。这次不算查过，别当成「没有」。）' }
      }
    },
  }
}

function rememberTool(getLedger) {
  return {
    name: 'remember',
    description:
      '特意记下一件事。平常的话会自动记，不用管；这里只放**不想让它变淡**的：答应过的事、'
      + '他的稳定信息、某个你不想忘的瞬间。\n'
      + '同一件会变的事（某个习惯、你们在做的项目）用同一个 key，新的会盖住旧的，旧的不会消失。',
    parameters: nativeParameters({
      text: { type: 'string', description: '要记住的那句话，用你自己的话。' },
      key: { type: 'string', description: '同一件持续的事用同一个 key，例如「某个习惯」。' },
      weight: { type: 'number', description: '多重：1 平常，2 重要，3 核心。默认 1。' },
    }, ['text']),
    async execute(args) {
      const ledger = getLedger()
      const a = args || {}
      const text = String(a.text || '').trim()
      if (!text) return { text: '（没有内容，没记。）' }
      ledger.mark({ key: a.key ? String(a.key) : null, text, weight: Number(a.weight) || 1 })
      return { text: a.key ? `记下了（${a.key}）。` : '记下了。' }
    },
  }
}

// ——— 记忆库概览 ———
// 你问「攒了多少、都记了些什么」时用它。也可以当健康检查：数字不动就是没在记。
function statsTool(getLedger) {
  return {
    name: 'memory_stats',
    description:
      '看一眼记忆库现在的样子：记了多少句、多少段、占多大、从哪天到哪天、最近几段是什么。\n'
      + '数字不涨就说明没在记（先查 config 里的 workspaces 和 enabled）。',
    parameters: nativeParameters({
      recent: { type: 'number', description: '列出最近几段，默认 5，最多 20。' },
    }),
    async execute(args) {
      const ledger = getLedger()
      const a = args || {}
      const n = Math.min(20, Math.max(0, Number(a.recent) || 5))
      const s = ledger.stats()
      const eps = ledger.episodes || []
      const first = eps.length ? dayOf(eps[0].startTs) : '—'
      const last = eps.length ? dayOf(eps[eps.length - 1].endTs) : '—'
      const today = dayOf(Date.now())
      const todayEps = eps.filter((e) => dayOf(e.endTs) === today).length
      const byDomain = new Map()
      for (const e of eps) {
        const k = e.domain || 'chat'
        byDomain.set(k, (byDomain.get(k) || 0) + 1)
      }
      const domainLine = [...byDomain.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} ${v}`).join(' · ')
      const health = ledger.verify()
      const lines = [
        `记录 ${s.traces} 句 · ${s.episodes} 段 · ${(s.bytes / 1048576).toFixed(2)} MB`,
        `跨度 ${first} → ${last} · 今天新增 ${todayEps} 段`,
        domainLine ? `用途 ${domainLine}` : '',
        `账本 ${health.status} · 证据 ${health.blobs} 个`,
        `库位置 ${s.dir}`,
      ].filter(Boolean)
      if (n && eps.length) {
        lines.push('', '最近几段：')
        for (const e of eps.slice(-n).reverse()) {
          const t = String(e.title || '').replace(/\s+/g, ' ').slice(0, 40) || '（无标题）'
          lines.push(`· #${e.id} ${dayOf(e.startTs)} ${t} · ${e.turns} 回合`)
        }
      }
      return { text: lines.join('\n') }
    },
  }
}

// ——— 小工具 ———
function readTool(getLedger) {
  return {
    name: 'memory_read',
    description:
      '按行号或记录 ID 读取完整原文；也可以按 64 位证据哈希读取当时的工具输出/文件版本。\n'
      + '长文本分段读，不要用 recall 的摘录冒充原文。',
    parameters: nativeParameters({
      id: { type: 'number', description: '记录行号（从 0 开始）。' },
      ref: { type: 'string', description: '记录 ID、含工作区的 dsh: 引用或 64 位证据哈希。' },
      offset: { type: 'number', description: '从第几个字符开始，默认 0。' },
      limit: { type: 'number', description: '最多返回多少字符，默认 12000，最多 24000。' },
      range: rangeField,
    }),
    async execute(args, scope, current) {
      const ledger = getLedger()
      const a = args || {}
      let rec = null
      const ref = a.ref ? String(a.ref).replace(/^#/, '') : ''
      if (ref.startsWith('case:')) {
        return { text: caseRead(caseSource('dsh', ledger.dir, ledger.dir, { singleProject: true }), ref, a.range) }
      }
      if (ref.startsWith('dsh:')) {
        if (scope) rec = scope.read(current, ref)
      } else if (Number.isInteger(a.id)) rec = ledger.fullRecord(a.id)
      else if (/^[a-f0-9]{64}$/.test(ref) && !/^\d+$/.test(ref)) {
        try { return { text: readBlob(ledger.dir, ref).toString('utf8') } } catch (e) { return { text: '（证据读不出来：' + e.message + '）' } }
      } else if (ref) {
        rec = recordByRef(ledger, ref)
      }
      if (!rec) return { text: '（没有这条记录。）' }
      if (a.range !== undefined) {
        try { return { text: serializeRange(rec, Number.isInteger(a.id) ? String(a.id) : ref, a.range) } }
        catch (error) { return { text: error.message } }
      }
      return { text: pageText(rec, a, 'offset=') }
    },
  }
}

function spanHint(ledger) {
  if (!ledger.episodes.length) return ''
  const a = ledger.episodes[0]
  const b = ledger.episodes[ledger.episodes.length - 1]
  return `我这里的记录从 ${dayOf(a.startTs)} 到 ${dayOf(b.endTs)}，一共 ${ledger.episodes.length} 段。`
}

function textOfMessage(msg) {
  const content = msg?.content
  if (typeof content === 'string') return content.trim()
  const { text, images } = blocksText(content)
  return images ? `${text} [图×${images}]`.trim() : text
}

