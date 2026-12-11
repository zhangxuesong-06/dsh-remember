// ZCode 钩子入口：一次事件起一个进程，只做「解析 + 追加 + 注入」。
//
// 三条铁律：
//   1. 任何异常都吞掉，永远 exit 0——钩子是同步内联执行的，报错会挡住用户。
//   2. 不返回任何权限决定（PreToolUse 里绝不 allow/deny）。
//   3. 只在 stdout 输出严格 JSON；没有要注入的东西就什么都不输出。
import { readFileSync, statSync, writeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { HOME, STREAM, diag, inScope, loadCfg } from '../lib/config.mjs'
import { append } from '../lib/journal.mjs'
import { assistantRecords, failToolRecords, fields, postToolRecords, preToolRecords, titleRecord, userRecords } from '../lib/events.mjs'
import { loadSession, saveSession } from '../lib/sessions.mjs'

const RULE = [
  '【先分清归属，再开口】',
  '这四件事不是一件事：我说过的、他说过的、我引用过或假设过的、我为了举例编的。',
  '要回答「我是不是说过这个」「你答应过我什么」——先用 trace 查原话，不要凭印象。',
  'trace 说没有，就是没有；别拿 recall 里「很像的一段」顶上。',
  '查到就把会话编号和行号一起说出来。',
].join('\n')

const HINT = '你有一套跨会话的长期记忆（MCP 工具：recall / trace / remember / memory_stats / memory_read）。原始对话会自动落盘，不用你手动记。'

function readStdin() {
  try { return readFileSync(0, 'utf8') } catch { return '' }
}

function emit(eventName, extra) {
  try {
    if (!extra) return
    // 用 writeSync 而不是 process.stdout：后面紧跟 process.exit，异步写可能被截断。
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: extra } }) + '\n')
  } catch {}
}

async function openLedger(budget, options) {
  try {
    const size = statSync(STREAM).size
    if (size > budget) return null
  } catch { return null }
  const { Ledger } = await import('../lib/store.mjs')
  return new Ledger(HOME, options).open()
}

function appendAll(records) {
  for (const rec of records || []) {
    try { append(rec) } catch (e) { diag('append 失败：' + (e && e.message)) }
  }
}

// 维护子进程：校验、接纳基线、快照、保留。默认 12 小时一次，失败只写 diag。
let maintenanceStarted = false
function startMaintenance() {
  if (maintenanceStarted || process.env.ZCODE_DISABLE_MAINTENANCE === '1') return
  maintenanceStarted = true
  try {
    const script = fileURLToPath(new URL('../tools/maintenance.mjs', import.meta.url))
    const child = spawn(process.execPath, [script, '--due'], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env })
    child.on('error', (e) => diag('维护进程失败：' + e.message))
    child.on('exit', (code) => { if (code) diag('维护进程退出：' + code) })
    child.unref()
  } catch (e) { diag('维护启动失败：' + (e && e.message)) }
}

function onSessionStart(f) {
  if (f.source !== 'compact') return
  const state = loadSession(f.sid)
  state.compacted = true
  saveSession(f.sid, state)
  emit('SessionStart', '上下文刚被压缩过一次：更早的对话不在眼前了，但记录还在。拿不准的事用 trace/recall 查，不要当没发生过。')
}

async function promptBlocks(f, cfg, state, text, hint) {
  const firstPrompt = !state.openingShown
  const blocks = firstPrompt ? [HINT, RULE] : []
  if (hint) blocks.push(hint)
  const opening = firstPrompt && !state.titleWritten && !state.compacted
    && [cfg.arrival, cfg.anchor, cfg.facts].some(value => value !== false)
  const prime = !hint && cfg.perTurnPriming !== false && state.lastCue !== text
  let ledger
  try {
    if (opening || prime) ledger = await openLedger(cfg.hookBudgetBytes, { arrivalOnly: !prime })
    if (ledger) {
      const assemble = await import('../lib/assemble.mjs')
      if (opening) {
        if (cfg.arrival !== false) blocks.push(assemble.arrivalBlock(ledger, cfg))
        if (cfg.anchor !== false) blocks.push(assemble.anchorBlock(ledger, cfg))
        if (cfg.facts !== false) blocks.push(assemble.factsBlock(ledger, cfg))
      }
      if (prime) appendPriming(assemble, ledger, text, cfg, f.sid, state, blocks)
    }
  } catch (error) { diag('首次提示或预激活失败：' + error.message) }
  finally { if (ledger) ledger.close() }
  if (firstPrompt) state.openingShown = true
  return blocks.filter(Boolean).join('\n\n')
}

function firstCaseEvent(f, state) {
  if (process.env.MEMORY_CASE_RECALL !== 'auto' || typeof f.sid !== 'string' || !/^[\w.-]{1,120}$/.test(f.sid)
    || typeof f.turn !== 'string' || !f.turn || f.turn.length > 120) return false
  const turns = state.caseTurns ?? []
  if (!Array.isArray(turns)) {
    state.caseTurns = [f.turn]
    return false
  }
  if (turns.includes(f.turn)) return false
  state.caseTurns = [...turns.slice(-31), f.turn]
  return true
}

async function caseHint(f, state, text) {
  if (!firstCaseEvent(f, state)) return null
  try {
    const { buildHint, promptCue, selectCase, verifyCase } = await import('../lib/memory-case-prompt.mjs')
    const keys = promptCue(text)
    if (!keys.length || typeof f.hookCwd !== 'string') return null
    const { caseSource, caseWatermark } = await import('../lib/memory-case-index.mjs')
    const source = caseSource('zcode', HOME, f.hookCwd)
    if (!source.project) return null
    const card = selectCase(source, keys, caseWatermark(source), f)
    if (!verifyCase(source, card)) return null
    const read = '用 memory_read（id 填完整 case: 引用）回读'
    return buildHint(card, 512, '同批用 Read 读取当前测试和实现，并' + read) ?? buildHint(card, 512, read)
  } catch (e) { diag('案例回查失败：' + e.message); return null }
}

async function onUserPrompt(f, cfg) {
  const text = String(f.prompt || '')
  if (!text.trim()) return
  const state = loadSession(f.sid)
  // The current prompt is about to make the derived index stale.
  const hint = await caseHint(f, state, text)
  const context = await promptBlocks(f, cfg, state, text, hint)

  if (cfg.capture !== false) {
    appendAll(userRecords(f, cfg))
    if (!state.titleWritten) {
      const title = titleRecord(f)
      if (title) { append(title); state.titleWritten = true }
    }
  }

  const saved = saveSession(f.sid, state)
  if (!hint || saved) emit('UserPromptSubmit', context)
}

function appendPriming(assemble, ledger, text, cfg, sid, state, blocks) {
  const excludeIds = new Set(state.shownIds || [])
  const allowRecent = (state.idleTurns || 0) >= (cfg.primeRecentCooldown ?? 8)
  let picked = 0
  const prime = assemble.primingBlock(ledger, text, cfg, sid, {
    excludeIds,
    allowRecent,
    onPick: (ids) => {
      picked = ids.length
      for (const id of ids) excludeIds.add(id)
    },
  })
  if (prime) blocks.push(prime)
  const emo = assemble.emotionCueBlock(ledger, text, cfg, sid)
  if (emo) blocks.push(emo)
  state.shownIds = [...excludeIds].slice(-400)
  state.idleTurns = picked ? 0 : (state.idleTurns || 0) + 1
  state.lastCue = text
}

async function main() {
  const raw = readStdin()
  if (process.env.ZCODE_MEMORY_DEBUG === '1') diag(`debug stdin=${raw.length}`)
  if (!raw.trim()) return
  let payload
  try { payload = JSON.parse(raw) } catch { diag('debug JSON 解析失败'); return }
  const cfg = loadCfg()
  if (cfg.enabled === false) return
  const f = fields(payload)
  if (process.env.ZCODE_MEMORY_DEBUG === '1') diag(`debug event=${f.event} ws=${f.ws} scope=${inScope(cfg, f.cwd)}`)

  if (!inScope(cfg, f.cwd)) return

  switch (f.event) {
    case 'SessionStart':
      onSessionStart(f)
      break
    case 'UserPromptSubmit':
      await onUserPrompt(f, cfg)
      break
    case 'PreToolUse': {
      if (process.env.MEMORY_CASE_RECALL === 'auto') {
        const state = loadSession(f.sid)
        if (firstCaseEvent(f, state)) saveSession(f.sid, state)
      }
      if (cfg.capture !== false) appendAll(preToolRecords(f, cfg))
      break
    }
    case 'PostToolUse':
      if (cfg.capture !== false) appendAll(postToolRecords(f, cfg))
      break
    case 'PostToolUseFailure':
      if (cfg.capture !== false) appendAll(failToolRecords(f))
      break
    case 'Stop': {
      if (cfg.capture !== false) {
        const recs = assistantRecords(f)
        if (!recs.length) diag(`stop 空正文：sid=${f.sid || '?'} turn=${f.turn || '?'}（可用 tools/backfill.mjs 回填）`)
        appendAll(recs)
        if (process.env.ZCODE_DISABLE_MAINTENANCE !== '1') {
          startMaintenance()
          const { startCaseSync } = await import('../lib/memory-case-index.mjs')
          startCaseSync('zcode', HOME)
        }
      }
      break
    }
    default:
      break // PermissionRequest 等：不拦、不记
  }
}

try {
  await main()
} catch (e) {
  try { diag('hook 崩溃（已忽略）：' + (e && e.message)) } catch {}
}
process.exit(0)
