import { createCapture } from './mem-capture.mjs'
import { injectBackground, injectBlock, excerpt, memoryPage } from './mem-context.mjs'
import { quoteFields, rangeField } from './mem-recall.mjs'
import { caseSource, readCaseRef } from './memory-case-source.mjs'
import { caseRef, digest, mode, renderCards } from './memory-cards.mjs'
import { nodeRuntime, runBackground } from './background.mjs'
import { fileURLToPath } from 'node:url'

const directoryList = /^(?:dir(?: \/[bs]){0,2}|ls(?: -[al]+)?|find \. -maxdepth \d+ -type f(?: *\| *head -\d+)?)$/
const psList = /^Get-ChildItem(?: -(?:Force|Recurse|File))*(?: *\| *Select-Object(?: -(?:ExpandProperty|First \d+))? (?:(?:Mode|Length|(?:Full)?Name), *)*(?:Mode|Length|(?:Full)?Name))?(?: *\| *Format-Table -AutoSize)?$/i
const listing = cmd => directoryList.test(cmd) || psList.test(cmd)

export async function setupMemory(ctx, core, maintenance = fileURLToPath(new URL('./mem-maintenance.mjs', import.meta.url)), preloadedCases) {
  const ws = ctx.location?.directory || ''
  const cases = mode()
  const caseTools = cases === 'off' ? null : preloadedCases || await import('./memory-case-hint.mjs')
  const source = caseTools && caseSource('opencode', core.ROOT, ws, { tailPolicy: caseTools.openCodeTailPolicy })
  const atProjectRoot = source?.project && !ctx.location?.workspaceID && source.project === source.testRoot
  const auto = cases === 'auto' && atProjectRoot
  const methods = process.env.MEMORY_CASE_SOURCES !== undefined && ws && !ctx.location?.workspaceID
    ? await import('./memory-method-tools.mjs') : null
  const shellEvents = !!(atProjectRoot && ctx.event?.subscribe)
  const capture = createCapture(core, ws, { caseTools: atProjectRoot ? caseTools : null, shellEvents })
  let timer, worker, syncRequested = false, closed = false
  const scheduleSync = () => {
    if (!source || closed || process.env.MEMORY_DISABLE_MAINTENANCE === '1') return
    syncRequested = true
    if (worker || timer) return
    timer = setTimeout(() => {
      timer = undefined
      syncRequested = false
      worker = caseTools.startCaseSync('opencode', core.ROOT)
      worker?.on('close', () => {
        worker = undefined
        if (syncRequested) scheduleSync()
      })
    }, 200)
    timer.unref()
  }
  let maintenanceStarted = false
  const startMaintenance = () => {
    if (maintenanceStarted || process.env.MEMORY_DISABLE_MAINTENANCE === '1') return
    maintenanceStarted = true
    runBackground(nodeRuntime('OPENCODE_NODE'), [maintenance, '--root', core.ROOT, '--due', '--replay-projections'], core.diag, '维护')
  }
  const states = new Map()
  const state = (sid) => {
    if (!states.has(sid)) states.set(sid, { cue: '', wake: '', prime: '', hits: [], hitsCue: '', turn: 0, wakeTurn: -1,
      lastBlockKey: '', lastInjectedAt: 0, compactPending: false, compactIds: new Set(), promptID: null })
    return states.get(sid)
  }
  const pick = (sid, keys) => {
    const { promptID, caseTurn } = states.get(sid)
    return caseTools.selectCase(source, keys, caseTurn.watermark, { sid, turn: promptID })
  }
  const evidenceRef = card => card.evidence?.[2] && caseRef(card.evidence[2])
  const liveCase = (sid, turn) => {
    const card = pick(sid, turn.card.keys)
    return card?.id === turn.card.id && evidenceRef(card) === evidenceRef(turn.card) ? card : null
  }
  const resolveAlias = (ref, sid) => {
    const turn = states.get(sid)?.caseTurn
    const alias = turn?.delivered
    return (alias === ref || alias === 'case:' + ref) && liveCase(sid, turn) ? evidenceRef(turn.card) : ref
  }
  const safe = (fn) => async (e) => {
    try { return await fn(e) } catch (error) { core.diag('hook 出错：' + error.message) }
  }
  const hook = async (domain, name, fn) => {
    try { return await domain.hook(name, safe(fn)) } catch (error) { core.diag(`挂 ${name} 失败：${error.message}`) }
  }
  const persisted = async (sid) => {
    const value = await ctx.session.context({ sessionID: sid })
    const rows = Array.isArray(value) ? value : value?.data || []
    const s = state(sid)
    capture.messages(sid, rows)
    const user = [...rows].reverse().find((r) => r.type === 'user')
    if (user) s.cue = user.text
    else if (!s.cue) s.cue = core.readSession(sid).findLast(r => r.who === 'user')?.text || ''
    return rows
  }
  const promptHook = hook(ctx.session, 'prompt', (e) => {
    const original = String(e.prompt?.text || '')
    const text = original.trim()
    const s = state(e.sessionID)
    s.cue = text
    if (!e.messageID || e.messageID !== s.promptID) {
      s.turn += 1
      s.promptID = e.messageID
      s.hitsCue = ''
      s.lastBlockKey = ''
      s.compactPending = false
      if (auto) {
        s.caseTurn = { watermark: caseTools.caseWatermark(source), initial: caseTools.promptCue(text), observed: [], delivered: false,
          checkedTool: false, bytes: 0 }
      }
    }
    if (text) capture.user(e.sessionID, e.messageID, original)
    scheduleSync()
  })
  const contextHook = hook(ctx.session, 'context', async (e) => {
    const sid = e.sessionID, s = state(sid)
    const rows = await persisted(sid)
    if (auto && s.caseTurn) {
      const turn = s.caseTurn
      const checkpoint = rows.findLast(row => row.type === 'compaction' && row.status === 'completed' && row.id)?.id
      if (checkpoint && checkpoint !== turn.checkpoint) {
        if (turn.delivered) turn.compactPending = true
        turn.checkpoint = checkpoint
      }
      let card = null
      if (!turn.delivered && !turn.mutationStarted) {
        card = pick(sid, turn.initial)
        turn.initial = []
        if (!card && turn.observed.length && !turn.checkedTool) {
          turn.checkedTool = true
          card = pick(sid, turn.observed)
        }
      } else if (turn.delivered && turn.compactPending) {
        card = liveCase(sid, turn)
      }
      if (caseTools.verifyCase(source, card)) {
        const alias = s.promptID ? 'case:' + digest(sid + ':' + s.promptID).slice(0, 12) : undefined
        const hint = caseTools.buildHint(card, Math.min(512, 1536 - turn.bytes), '用 mem.read 或 mem_read 回读', alias)
        if (hint && injectBlock(e, hint, { systemFallback: false })) {
          turn.delivered = alias || true
          turn.card = card
          turn.bytes += Buffer.byteLength(hint) + 2
          turn.compactPending = false
        }
      }
    }
    if (methods && cases === 'auto' && !s.caseTurn?.delivered) {
      const guide = methods.methodGuide({ cwd: ws }, 'method.find')
      if (guide) injectBlock(e, guide, { systemFallback: false })
    }
    const hasMemoryTools = !e.tools || Object.keys(e.tools).some(k =>
      /(^|[._])mem([._]|$)/.test(k) || /^(execute|code|run|tool)$/i.test(k))
    const cliHint = '（当前模型无记忆工具，请用 CLI 查。）'
    const toolHint = hasMemoryTools ? '原文用 mem_read，归属用 mem_trace。' : cliHint
    if (s.wakeTurn !== s.turn) {
      s.wakeTurn = s.turn
      const pins = Object.entries(core.readPins()).slice(0, 4)
        .map(([k, v]) => `${k}: ${JSON.stringify(excerpt(v.text, 160))}`)
      const notable = (auto ? [] : core.readAll()).filter((r) => r.ws === ws && r.kind !== 'message' && r.kind !== 'compaction').slice(-2)
        .map((r) => `#${r.seq} <${r.kind}> ${JSON.stringify(excerpt(r.text, 90))}`)
      s.wake = [...pins, ...notable].join('\n')
    }

    if (s.hitsCue !== s.cue) {
      s.hitsCue = s.cue
      s.hits = s.cue && !auto
        ? core.recall(excerpt(s.cue, 1000), { n: 12 }).filter((h) => h.sid !== sid).slice(0, 3)
        : []
      s.prime = s.hits.map((h) => `#${h.seq} ${core.dayOf(h.ts)} <${h.kind}> ${JSON.stringify(excerpt(h.text, 120))}`).join('\n')
    }
    const blockKey = JSON.stringify([s.turn, s.cue, s.hits.map((h) => h.seq)])
    const repeat = !s.compactPending && blockKey === s.lastBlockKey && Date.now() - s.lastInjectedAt < 10 * 60e3
    const text = [s.wake, s.prime, toolHint].filter(Boolean).join('\n')
    if (s.wake || s.prime) {
      const compact = repeat && process.env.MEMORY_COMPACT_REPEAT !== '0'
        ? `【记忆】本轮已给：${s.hits.length ? s.hits.map((h) => '#' + h.seq).join(' ') : '钉住事实'}${hasMemoryTools ? '（细节用 mem_read）' : cliHint}`
        : null
      injectBackground(e, (compact || text).slice(0, compact ? 240 : 1600))
      s.compactPending = false
      s.lastBlockKey = blockKey
      s.lastInjectedAt = Date.now()
    }
  })
  const compactionHook = hook(ctx.session, 'compaction', async (e) => {
    await persisted(e.sessionID)
    const s = state(e.sessionID)
    const id = e.compactionID ?? e.id
    if (e.cancelled === true) {
      if (s.pendingCompactionID === id) {
        s.compactPending = false
      }
      return
    }
    if (id != null) {
      if (s.compactIds.has(id)) return
      s.compactIds.add(id)
      if (s.compactIds.size > 32) s.compactIds.delete(s.compactIds.values().next().value)
    }
    s.compactPending = true
    s.pendingCompactionID = id
    core.append({ who: 'system', kind: 'compaction', text: '发起上下文压缩请求（完成状态待事件确认）', ws, sid: e.sessionID })
  })
  const beforeHook = hook(ctx.tool, 'execute.before', (event) => {
    const turn = auto && state(event.sessionID).caseTurn
    if (turn && !/^(?:[\w-]+[._])?(?:read|grep|rg|glob|list|ls)$/i.test(event.tool)
      && !(event.tool === 'shell' && !event.input?.background
        && String(event.input?.command ?? '').split(';').every(cmd => listing(cmd.trim().replace(/[ \t]+/g, ' '))))) turn.mutationStarted = true
    return capture.before(event)
  })
  const afterHook = hook(ctx.tool, 'execute.after', (event) => {
    const row = capture.after(event)
    const turn = auto && state(event.sessionID).caseTurn
    if (row && turn && !turn.mutationStarted && !turn.delivered && !turn.checkedTool) {
      turn.observed = [...new Set([...turn.observed, ...caseTools.testCue(event, source.project)])].slice(0, 4)
    }
    scheduleSync()
    return row
  })
  const idleHook = hook(ctx.session, 'experimental.idle', async (e) => {
    await persisted(e.sessionID)
    capture.finish(e.sessionID, e.background?.length ? 'background-pending' : 'completed')
    startMaintenance()
    scheduleSync()
  })
  const hooks = await Promise.all([promptHook, contextHook, compactionHook, beforeHook, afterHook, idleHook])
  const controller = new AbortController()
  if (ctx.event?.subscribe) {
    const types = ['session.inbox.enqueued', 'session.text.ended', 'session.execution.succeeded',
      'session.execution.failed', 'session.execution.interrupted']
    if (shellEvents) types.push('shell.created', 'session.tool.progress')
    const consume = safe(async (event) => {
      const d = event.data, sid = d?.sessionID ?? d?.info?.metadata?.sessionID
      if (!sid) return
      const normalize = (p) => String(p).replaceAll('\\', '/').toLowerCase()
      if (event.location?.directory ? normalize(event.location.directory) !== normalize(ws) : !states.has(sid)) return
      if (event.type === 'shell.created' || event.type === 'session.tool.progress') capture.shellEvent(event.type, d)
      else if (event.type === 'session.inbox.enqueued' && d.item?.type === 'user') {
        capture.user(sid, d.inboxID, d.item.payload.text, event.created)
        state(sid).cue = d.item.payload.text
      } else if (event.type === 'session.text.ended') {
        capture.assistant(sid, d.assistantMessageID, d.ordinal, d.text, event.created)
      } else if (event.type.startsWith('session.execution.')) {
        await persisted(sid)
        capture.finish(sid, event.type.split('.').at(-1))
        startMaintenance()
        scheduleSync()
      }
    })
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) await consume(event)
      } catch (error) { if (!controller.signal.aborted) core.diag('事件流中断：' + error.message) }
    })()
  }
  let replayed = false
  const ensureProjections = () => {
    if (replayed) return
    try {
      capture.replay()
      replayed = true
    } catch (error) { core.diag('重放失败：' + error.message) }
  }
  await registerMemoryTools(ctx, core, ws, source, caseTools, resolveAlias, ensureProjections, methods)
  core.diag(`plugin v2 载入 · ws=${ws}`)
  return async () => {
    closed = true
    clearTimeout(timer)
    controller.abort()
    for (const h of hooks) await h?.dispose?.()
    core.diag('plugin v2 卸载')
  }
}

async function registerMemoryTools(ctx, core, ws, source, caseTools, resolveAlias, ensureProjections, methods) {
  await ctx.tool.transform((editor) => {
    methods?.addOpenCodeMethods(editor, (_name, input, execute) => JSON.stringify(execute(input, { cwd: ws })))
    editor.namespace({ name: 'mem', description: '本地长期记忆：查原话、任务、产物和执行证据' })
    const add = (name, description, properties, required, execute) => editor.add({
      name, description, options: { namespace: 'mem', codemode: true },
      input: { type: 'object', properties, required, additionalProperties: false }, execute,
    })
    add('read', '按编号/ID读取记忆原文，或按 blob 哈希读取本地工具结果/文件版本。长文本分段读取。', {
      ref: { type: 'string', description: '记录编号、记录 ID 或 64 位 blob 哈希' },
      offset: { type: 'number' }, limit: { type: 'number' },
      range: rangeField,
    }, ['ref'], async (input, invocation) => {
      const ref = resolveAlias(input.ref, invocation?.sessionID)
      if (ref.startsWith('case:')) {
        const proof = readCaseRef(source ?? caseSource('opencode', core.ROOT, ws), ref, input.range)
        if (ref !== input.ref && proof.state === 'exact') proof.ref = ref
        return { content: JSON.stringify(proof) }
      }
      ensureProjections()
      let row = core.getRecord(input.ref)
      if (!row && /^[a-f0-9]{64}$/.test(input.ref)) row = { id: input.ref, text: core.evidence(input.ref).toString('utf8') }
      return { content: memoryPage(row, input) }
    })
    add('recall', '按线索查旧事。返回带来源的原文摘录；详情用 read，不能把相似命中当事实。', {
      query: { type: 'string' }, n: { type: 'number' }, scope: { type: 'string' },
      ...quoteFields,
      ...(source ? { cases: { type: 'boolean', description: '查当前项目的短条目和证据引用。' } } : {}),
    }, ['query'], async (input) => {
      if (source && input.cases) {
        return { content: renderCards(caseTools.searchCases(source, { cue: input.query, pendingRecall: true }), input.n) }
      }
      ensureProjections()
      if (input.passage || input.compact) {
        return { content: core.recallQuotes(input.query, { n: input.n, scope: input.scope, passages: input.passage }) }
      }
      const hits = core.recall(input.query, { n: Math.max(1, Math.min(10, Number(input.n) || 5)), scope: input.scope || null })
      return { content: hits.length ? hits.map((h) => `#${h.seq} ${core.dayOf(h.ts)} <${h.kind}> [${h.who}]\n${excerpt(h.text, 420)}\n来源：${JSON.stringify(h.source || { sid: h.sid, legacy: true })}`).join('\n\n')
        + '\n\n（这里只给摘录；要完整原文用 mem_read #编号。）'
        : '（没有相关记录。）' + (hits.hint || '') }
    })
    add('trace', '按字核对原话和归属；系统派生记录不算助手说过的话。', {
      query: { type: 'string' },
    }, ['query'], async (input) => {
      ensureProjections()
      const hits = core.trace(input.query).slice(-10)
      return { content: hits.length ? hits.map((h) => `#${h.seq} ${h.attribution}\n${h.text.slice(Math.max(0, h.text.indexOf(input.query) - 80), Math.max(0, h.text.indexOf(input.query) - 80) + 1200)}`).join('\n\n') : '（按字没有这句。）' }
    })
    add('map', '记忆地图：有哪些主题、各多少条。', {}, [], async () => {
      ensureProjections()
      return { content: core.map() }
    })
    add('alias', '给主词添加逗号分隔的同义词。', {
      term: { type: 'string' }, synonyms: { type: 'string' },
    }, ['term', 'synonyms'], async (input) => ({ content: JSON.stringify(core.addAlias(input.term, input.synonyms)) }))
    add('remember', '显式记下一条判断或稳定信息；自动记录仍保存原始证据。', {
      text: { type: 'string' }, key: { type: 'string' },
    }, ['text'], async (input) => {
      core.mark(input.text, input.key || null, ws)
      return { content: '记下了。' }
    })
  })
}
