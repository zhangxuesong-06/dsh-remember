// ZCode 钩子入口：一次事件起一个进程，只做「解析 + 追加 + 注入」。
//
// 三条铁律：
//   1. 任何异常都吞掉，永远 exit 0——钩子是同步内联执行的，报错会挡住用户。
//   2. 不返回任何权限决定（PreToolUse 里绝不 allow/deny）。
//   3. 只在 stdout 输出严格 JSON；没有要注入的东西就什么都不输出。
import { readFileSync, statSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HOME, STREAM, diag, inScope, loadCfg, wsNameOf, wsOf } from '../lib/config.mjs'

const RULE = [
  '【先分清归属，再开口】',
  '这四件事不是一件事：我说过的、他说过的、我引用过或假设过的、我为了举例编的。',
  '要回答「我是不是说过这个」「你答应过我什么」——先用 trace 查原话，不要凭印象。',
  'trace 说没有，就是没有；别拿 recall 里「很像的一段」顶上。',
  '查到就把会话编号和行号一起说出来。',
].join('\n')

const HINT = '你有一套跨会话的长期记忆（MCP 工具：recall / trace / remember / memory_stats / memory_read）。原始对话会自动落盘，不用你手动记。'

// Keep event normalization local. The large record/evidence module is loaded
// only for events that actually write or inject memory.
const pick = (payload, ...names) => {
  for (const name of names) if (payload[name] !== undefined && payload[name] !== null && payload[name] !== '') return payload[name]
  return null
}
function fields(payload, now = Date.now()) {
  const hookCwd = pick(payload, 'cwd', 'cwd_path')
  const cwd = hookCwd || process.cwd()
  const rawTs = Number(pick(payload, 'timestamp', 'ts'))
  return {
    event: pick(payload, 'hook_event_name', 'hookEventName') || '',
    sid: pick(payload, 'session_id', 'sessionId') || null,
    cwd,
    hookCwd,
    ws: wsOf(cwd),
    wsName: wsNameOf(cwd),
    ts: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : now,
    turn: pick(payload, 'turnId', 'turn_id', 'turnID'),
    source: pick(payload, 'source'),
    prompt: pick(payload, 'prompt'),
    last: pick(payload, 'last_assistant_message', 'lastAssistantMessage', 'responseText', 'responsePreview'),
    tool: pick(payload, 'tool_name', 'toolName'),
    input: pick(payload, 'tool_input', 'toolInput'),
    callId: pick(payload, 'tool_use_id', 'toolUseId', 'toolCallId', 'tool_call_id', 'call_id'),
    response: pick(payload, 'tool_response', 'toolResponse'),
    error: pick(payload, 'error'),
    errorDetails: pick(payload, 'error_details', 'errorDetails'),
    isInterrupt: Boolean(pick(payload, 'is_interrupt', 'isInterrupt')),
    model: pick(payload, 'model'),
  }
}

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

async function openLedger(budget) {
  try {
    const size = statSync(STREAM).size
    if (size > budget) return null
  } catch { return null }
  const { Ledger } = await import('../lib/store.mjs')
  return new Ledger(HOME).open()
}

async function appendAll(records, cfg) {
  try {
    const { appendBatch } = await import('../lib/journal.mjs')
    appendBatch(records, cfg)
    return true
  }
  catch (e) { diag('append 失败：' + (e && e.message)); return false }
}

// 维护子进程：校验、接纳基线、快照、保留。默认 12 小时一次，失败只写 diag。
async function onSessionStart(f) {
  if (f.source !== 'compact') return
  const { loadSession, saveSession } = await import('../lib/sessions.mjs')
  const state = loadSession(f.sid)
  state.compacted = true
  saveSession(f.sid, state)
  emit('SessionStart', '上下文刚被压缩过一次：更早的对话不在眼前了，但记录还在。拿不准的事用 trace/recall 查，不要当没发生过。')
}

async function promptBlocks(f, cfg, state, text, hint) {
  const firstPrompt = !state.openingShown
  const blocks = firstPrompt ? [HINT, RULE] : []
  if (firstPrompt && !hint && process.env.MEMORY_CASE_RECALL === 'auto' && process.env.MEMORY_CASE_SOURCES && f.hookCwd && f.sid) {
    try { blocks.push((await import('../lib/memory-method-tools.mjs')).methodGuide({ cwd: f.hookCwd })) }
    catch (e) { diag('方法指引失败：' + e.message) }
  }
  if (hint) blocks.push(hint)
  const opening = firstPrompt && !state.titleWritten && !state.compacted
    && [cfg.arrival, cfg.anchor, cfg.facts].some(value => value !== false)
  const prime = !hint && cfg.perTurnPriming !== false && state.lastCue !== text
  let ledger
  try {
    if (opening || prime) ledger = await openLedger(cfg.hookBudgetBytes)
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
  if (!firstCaseEvent(f, state) || !text.includes('`')) return null
  try {
    const { promptCaseLookup } = await import('../lib/memory-case-prompt.mjs')
    if (typeof f.hookCwd !== 'string') return null
    const read = '用 memory_read（id 填完整 case: 引用）回读'
    return promptCaseLookup(text, {
      adapter: 'zcode', root: HOME, cwd: f.hookCwd, sid: f.sid, turn: f.turn,
      read, preferred: '同批用 Read 读取当前测试和实现，并' + read,
    })?.() ?? null
  } catch (e) { diag('案例回查失败：' + e.message); return null }
}

async function onUserPrompt(f, cfg) {
  const text = String(f.prompt || '')
  if (!text.trim()) return
  const [{ loadSession, saveSession }, { userRecords, titleRecord }] = await Promise.all([
    import('../lib/sessions.mjs'), import('../lib/events.mjs'),
  ])
  const state = loadSession(f.sid)
  // The current prompt is about to make the derived index stale.
  const hint = await caseHint(f, state, text)
  const context = await promptBlocks(f, cfg, state, text, hint)

  if (cfg.capture !== false) {
    const records = userRecords(f)
    const title = !state.titleWritten && titleRecord(f)
    if (title) records.push(title)
    if (await appendAll(records, cfg) && title) state.titleWritten = true
  }

  const saved = saveSession(f.sid, state)
  if (!hint || saved) emit('UserPromptSubmit', context)
}

// A failed repository or directory probe must not spend the turn's only retry hint.
function discoveryOnly(command) {
  if (typeof command !== 'string') return false
  const probe = /^(?:cd|pwd|ls|dir|Get-ChildItem|git\s+(?:status|log|ls-files|rev-parse))\b/i
  return command.trim().split(/&&|\|\||[;|\r\n]/).every(step => probe.test(step.trim()))
}

async function methodFailureHint(f) {
  if (process.env.MEMORY_CASE_RECALL !== 'auto' || !process.env.MEMORY_CASE_SOURCES
    || typeof f.sid !== 'string' || typeof f.turn !== 'string' || !f.turn || typeof f.hookCwd !== 'string') return null
  if (discoveryOnly(f.input?.command)) return null
  const { loadSession, saveSession } = await import('../lib/sessions.mjs')
  const state = loadSession(f.sid)
  const turns = Array.isArray(state.methodFailureTurns) ? state.methodFailureTurns : []
  if (turns.includes(f.turn)) return null
  const { methodGuide } = await import('../lib/memory-method-tools.mjs')
  const guide = methodGuide({ cwd: f.hookCwd })
  if (!guide) return null
  state.methodFailureTurns = [...turns.slice(-31), f.turn]
  saveSession(f.sid, state)
  return `刚刚的工具或测试失败。${guide}`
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
  const eventName = payload.hook_event_name || payload.hookEventName || ''
  if (!['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'].includes(eventName)) return
  const cfg = loadCfg()
  if (cfg.enabled === false) return
  const f = fields(payload)
  const scoped = inScope(cfg, f.cwd)
  if (process.env.ZCODE_MEMORY_DEBUG === '1') diag(`debug event=${f.event} ws=${f.ws} scope=${scoped}`)

  if (!scoped) return

  switch (f.event) {
    case 'SessionStart':
      await onSessionStart(f)
      break
    case 'UserPromptSubmit':
      await onUserPrompt(f, cfg)
      break
    case 'PreToolUse': {
      if (process.env.MEMORY_CASE_RECALL === 'auto') {
        const { loadSession, saveSession } = await import('../lib/sessions.mjs')
        const state = loadSession(f.sid)
        if (firstCaseEvent(f, state)) saveSession(f.sid, state)
      }
      if (cfg.capture !== false) {
        const { preToolRecords } = await import('../lib/events.mjs')
        await appendAll(preToolRecords(f, cfg), cfg)
      }
      break
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      let methodHint = null
      if (f.event === 'PostToolUseFailure') {
        try { methodHint = await methodFailureHint(f) }
        catch (e) { diag('失败后的方法指引失败：' + e.message) }
      }
      if (cfg.capture !== false) {
        const { postToolRecords, failToolRecords } = await import('../lib/events.mjs')
        await appendAll(f.event === 'PostToolUse' ? postToolRecords(f, cfg) : failToolRecords(f), cfg)
      }
      if (methodHint) emit('PostToolUseFailure', methodHint)
      break
    }
    case 'Stop': {
      if (cfg.capture !== false) {
        if (f.sid && f.turn && f.hookCwd && !f.isInterrupt && ['manual', 'auto'].includes(process.env.MEMORY_CASE_RECALL)) {
          const { readPending } = await import('../lib/pending.mjs')
          const entries = Object.values(readPending()).filter(entry => entry?.sid === f.sid &&
            entry.test?.turn === f.turn && entry.evidence && entry.key)
          if (entries.length) {
            try {
              const { completeTests } = await import('../tools/backfill.mjs')
              await completeTests(f, entries)
            } catch (error) { diag('测试回执核验失败：' + error.message) }
          }
        }
        const { assistantRecords } = await import('../lib/events.mjs')
        const recs = assistantRecords(f)
        if (!recs.length) diag(`stop 空正文：sid=${f.sid || '?'} turn=${f.turn || '?'}（可用 tools/backfill.mjs 回填）`)
        await appendAll(recs, cfg)
        if (process.env.ZCODE_DISABLE_MAINTENANCE !== '1') {
          const { runBackground } = await import('../lib/background.mjs')
          const script = fileURLToPath(new URL('../tools/maintenance.mjs', import.meta.url))
          runBackground(process.execPath, [script, '--due'], diag, '维护')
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
