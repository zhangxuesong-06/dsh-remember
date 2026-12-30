import { sources } from './graph-data.mjs'
import { createGraph } from './graph-view.mjs'

const $ = id => document.getElementById(id)
const roles = { user: '用户', assistant: '助手', action: '工具', meta: '派生记录' }
const kinds = {
  qa: '完整问答',
  message: '对话',
  tool: '工具',
  artifact: '产物',
  decision: '结论',
  finding: '发现',
  todo: '待办',
  data: '数据',
  note: '笔记',
  episode: '会话摘要',
}
const formationLabels = {
  nebula: '星云',
  spiral: '旋臂',
  sphere: '星穹',
  stream: '流光',
}
const dateFmt = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
})

const pageSize = 8
const pages = { results: 0, saved: 0 }
let tab = 'results'
let filters = new URLSearchParams()
let requestId = 0
let detailId = 0
let regionRequestId = 0
let selectedUnitRef = null
let detailUnit = null
let overviewRevision = null
let loadedMode = null
let pendingAtlas = null
let activeHighlights = []
let semanticEnabled = false
let activeSourceSpotlight = ''
let currentMorphMode = 'auto'
let dominantFormation = 'nebula'

const starsByRef = new Map()
let macroStarsCache = []
let nebulaeList = []
let lastStats = null
let activeRegionIndex = null
let activeRegionTotal = 0

const fullMap = $('full-map')
fullMap.checked = new URLSearchParams(location.search).get('all') !== '0'

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function setMessage(id, text) {
  const node = $(id)
  node.textContent = text || ''
  node.hidden = !text
}

function dateLabel(ts) {
  return ts && Number.isFinite(new Date(ts).getTime()) ? dateFmt.format(ts) : ''
}

function recordClass(record) {
  return [
    sources[record.source]?.label || record.source,
    record.source === 'dsh' && record.workspace,
    roles[record.who] || kinds[record.kind] || record.kind,
  ].filter(Boolean).join(' · ')
}

async function api(route, options) {
  const res = await fetch(route, options)
  const payload = await res.json()
  if (!res.ok) throw new Error(payload.error || '请求失败')
  return payload
}

function saveFavorite(ref, saved, revision) {
  return api('/api/favorites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Memory-Dashboard': '1' },
    body: JSON.stringify({ ref, saved, revision }),
  })
}

// Instant 0ms hover preview card (works for both crisp stars AND nebula clouds!)
function updateHoverCard(info) {
  const card = $('hover-card')
  if (!info) {
    card.hidden = true
    return
  }
  const srcEl = $('hover-source')
  const nebEl = $('hover-nebula')
  if (info.type === 'nebula' && info.nebula) {
    srcEl.textContent = '主题星云'
    srcEl.removeAttribute('data-source')
    nebEl.textContent = `${info.nebula.count || 0} 颗记忆`
    nebEl.hidden = false
    $('hover-title').textContent = info.nebula.name || '记忆星云'
    $('hover-hint').textContent = '双击星云进入区域，展开全部星点（其余星云景深虚化）'
  } else if (info.star) {
    const { star, nebula } = info
    srcEl.textContent = sources[star.source]?.label || star.source
    srcEl.dataset.source = star.source
    nebEl.textContent = nebula?.name || ''
    nebEl.hidden = !nebula?.name
    $('hover-title').textContent = star.title || star.ref
    $('hover-hint').textContent = '点击展开高密度记忆与逐字原话'
  } else {
    card.hidden = true
    return
  }
  card.hidden = false

  const pad = 16
  const rect = card.getBoundingClientRect()
  const left = Math.min(innerWidth - rect.width - 12, Math.max(12, info.x + pad))
  const top = info.y + pad + rect.height > innerHeight - 12
    ? Math.max(12, info.y - rect.height - 12)
    : Math.max(12, info.y + pad)
  card.style.left = `${left}px`
  card.style.top = `${top}px`
}

function updateMorphDockUI() {
  $('morph-auto-label').textContent = `连续流变 · ${formationLabels[dominantFormation] || '星云'}`
  for (const btn of $('morph-dock').querySelectorAll('[data-mode]')) {
    const active = btn.dataset.mode === currentMorphMode
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-pressed', String(active))
  }
}

let graph = null
try {
  graph = await createGraph($('graph'), $('marker'), {
    onSelect: ref => select(ref),
    onHover: info => updateHoverCard(info),
    onEnterRegion: idx => enterRegion(idx),
    onFormationChange: mode => { currentMorphMode = mode; updateMorphDockUI() },
    onDominantFormation: name => { dominantFormation = name; updateMorphDockUI() },
  })
} catch (error) {
  console.error('三维记忆星云初始化失败', error)
}

for (const [id, source] of Object.entries(sources)) {
  $('source').append(new Option(source.label, id))
  const pill = element('button', source.label, 'legend-pill')
  pill.type = 'button'
  pill.dataset.source = id
  pill.setAttribute('aria-pressed', 'false')
  pill.addEventListener('click', () => {
    activeSourceSpotlight = activeSourceSpotlight === id ? '' : id
    $('legend').classList.toggle('has-filter', Boolean(activeSourceSpotlight))
    for (const btn of $('legend').querySelectorAll('.legend-pill')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.source === activeSourceSpotlight))
    }
    graph?.setSourceFilter(activeSourceSpotlight)
  })
  $('legend').append(pill)
}

for (const id of ['zoom-in', 'zoom-out', 'reset', 'toggle-labels', 'toggle-flow', 'color-by-source', 'full-map', 'focus', 'toggle-regions']) {
  $(id).disabled = !graph
}
for (const btn of $('morph-dock').querySelectorAll('button')) {
  btn.disabled = !graph
}

function setSearchPanelOpen(open) {
  if (open) setRegionPanelOpen(false)
  $('search-panel').hidden = !open
  $('toggle-search-panel').setAttribute('aria-expanded', String(open))
}

function setRegionPanelOpen(open) {
  if (open) setSearchPanelOpen(false)
  $('region-panel').hidden = !open
  $('toggle-regions').setAttribute('aria-expanded', String(open))
}

function renderRegionDirectory() {
  const list = $('region-list')
  list.replaceChildren(...nebulaeList.map((neb, idx) => {
    const li = element('li')
    const btn = element('button', undefined, 'region-item')
    btn.type = 'button'
    btn.style.setProperty('--neb-color', neb.color || '#6ba8f2')
    btn.setAttribute('aria-pressed', String(activeRegionIndex === idx))
    const left = element('span', undefined, 'region-item-left')
    left.append(element('span', undefined, 'region-item-dot'))
    const text = element('span', undefined, 'region-item-text')
    text.append(
      element('span', neb.name || `星云 ${idx + 1}`, 'region-item-name'),
      element('span', neb.keywords || `${neb.highCount || 0} 颗核心记忆`, 'region-item-kw'),
    )
    left.append(text)
    btn.append(left, element('span', `${neb.count || 0} 颗`, 'region-item-count'))
    btn.addEventListener('click', () => {
      setRegionPanelOpen(false)
      enterRegion(idx)
    })
    li.append(btn)
    return li
  }))
  $('region-panel-title').textContent = `${nebulaeList.length} 片主题星域 · 点击进入展开`
  $('region-exit-inline').hidden = activeRegionIndex === null
}

function renderRegionBanner() {
  const banner = $('region-banner')
  if (activeRegionIndex === null || !nebulaeList[activeRegionIndex]) {
    banner.hidden = true
    return
  }
  const neb = nebulaeList[activeRegionIndex]
  $('region-banner-dot').style.setProperty('--neb-color', neb.color || '#6ba8f2')
  $('region-banner-name').textContent = `星域 · ${neb.name}`
  const shown = starsByRef.size
  $('region-banner-count').textContent = activeRegionTotal > shown
    ? `已展开 ${shown.toLocaleString()} / ${activeRegionTotal.toLocaleString()} 颗`
    : `已展开全部 ${shown.toLocaleString()} 颗`
  banner.hidden = false
}

function renderStats() {
  if (!graph) {
    $('scene-count').textContent = '当前浏览器不支持 WebGL2，可直接使用列表检索记忆'
    return
  }
  const nShown = starsByRef.size
  const nNeb = nebulaeList.length
  const aggTotal = lastStats?.aggregatedTotal ?? nShown
  const rawTotal = lastStats?.rawTotal ?? aggTotal
  if (activeRegionIndex !== null && nebulaeList[activeRegionIndex]) {
    const neb = nebulaeList[activeRegionIndex]
    $('scene-count').textContent = `深入「${neb.name}」· 已展开 ${nShown.toLocaleString()} 颗星点（其余 ${Math.max(0, nNeb - 1)} 片星云景深虚化）`
  } else if (!fullMap.checked) {
    $('scene-count').textContent = `极简 360 预览 · ${nNeb} 片星云（全库 ${aggTotal.toLocaleString()} 颗聚合记忆）`
  } else if (aggTotal > nShown) {
    $('scene-count').textContent = `${nNeb} 片主题星云 · 共 ${aggTotal.toLocaleString()} 颗聚合记忆（宏观精览 ${nShown.toLocaleString()} 颗 + 虚化星尘，双击星云展开）`
  } else {
    $('scene-count').textContent = nShown
      ? `${nNeb} 片主题星云 · ${nShown.toLocaleString()} 颗聚合记忆星（源自 ${rawTotal.toLocaleString()} 条原始记录）`
      : '暂无可显示的记忆星点'
  }
  setMessage('map-message', nShown ? '' : '本地账本里还没有可聚合的记忆记录。')
}

function syncGraphAtlas() {
  graph?.setAtlas({
    stars: [...starsByRef.values()],
    nebulae: nebulaeList,
    activeNebula: activeRegionIndex,
    totalUnits: lastStats?.aggregatedTotal || 0,
  })
  renderStats()
  renderRegionBanner()
  renderRegionDirectory()
}

function loadNebulaAtlas() {
  if (!graph) {
    renderStats()
    setMessage('map-message', '当前浏览器无法加载三维星云，仍可点击左上角列表检索与管理记忆。')
    setSearchPanelOpen(true)
    return Promise.resolve()
  }
  const mode = fullMap.checked ? 'macro' : '360'
  if (pendingAtlas?.mode === mode) return pendingAtlas.request
  const job = { mode }
  pendingAtlas = job
  job.request = api('/api/atlas/nebula?view=' + mode).then(snapshot => {
    if (pendingAtlas !== job || (snapshot.revision === overviewRevision && loadedMode === mode && activeRegionIndex === null)) return
    loadedMode = mode
    overviewRevision = snapshot.revision
    activeRegionIndex = null
    activeRegionTotal = 0
    nebulaeList = snapshot.nebulae || []
    lastStats = snapshot.stats || null
    macroStarsCache = snapshot.stars || []
    starsByRef.clear()
    for (const tuple of macroStarsCache) starsByRef.set(tuple[0], tuple)
    syncGraphAtlas()
    if (selectedUnitRef && starsByRef.has(selectedUnitRef)) graph.focus(selectedUnitRef)
    else graph.reset(false)
  }).catch(error => {
    if (pendingAtlas === job) setMessage('map-message', error.message)
  }).finally(() => {
    if (pendingAtlas === job) pendingAtlas = null
  })
  return job.request
}

async function enterRegion(nebulaIndex) {
  if (!graph || nebulaIndex == null || !nebulaeList[nebulaIndex]) return
  const req = ++regionRequestId
  // Cancel any open star detail / accidental click #1 from dblclick, and fly camera in immediately!
  closeDrawer()
  $('hover-card').hidden = true
  graph.focusNebula(nebulaIndex)
  setMessage('map-message', `正在展开「${nebulaeList[nebulaIndex].name}」星域…`)
  try {
    const data = await api('/api/atlas/nebula?nebula=' + nebulaIndex)
    if (req !== regionRequestId) return
    overviewRevision = data.revision
    nebulaeList = data.nebulae || nebulaeList
    lastStats = data.stats || lastStats
    activeRegionIndex = data.nebulaIndex
    activeRegionTotal = data.totalInNebula || data.stars.length
    starsByRef.clear()
    for (const tuple of data.stars || []) starsByRef.set(tuple[0], tuple)
    setMessage('map-message', '')
    syncGraphAtlas()
  } catch (error) {
    if (req === regionRequestId) setMessage('map-message', error.message)
  }
}

function exitRegion({ targetMode = null, animateReset = true } = {}) {
  if (activeRegionIndex === null) {
    if (targetMode) graph?.setFormationMode(targetMode)
    return
  }
  regionRequestId += 1
  activeRegionIndex = null
  activeRegionTotal = 0
  starsByRef.clear()
  for (const tuple of macroStarsCache) starsByRef.set(tuple[0], tuple)
  syncGraphAtlas()
  if (targetMode) graph?.setFormationMode(targetMode)
  if (animateReset) graph?.reset(true)
}

async function promoteRefs(refs) {
  if (!graph || !refs.length) return []
  const missing = [...new Set(refs)].filter(ref => !starsByRef.has(ref))
  if (!missing.length) return []
  const batches = [missing.slice(0, 50), missing.slice(50, 100)].filter(b => b.length)
  const resolved = []
  let changed = false
  for (const batch of batches) {
    const params = new URLSearchParams()
    for (const ref of batch) params.append('ref', ref)
    const data = await api('/api/atlas/nebula?' + params)
    if (data.revision !== overviewRevision) {
      await loadNebulaAtlas()
      return []
    }
    for (const tuple of data.stars || []) {
      resolved.push(tuple[0])
      if (!starsByRef.has(tuple[0])) {
        starsByRef.set(tuple[0], tuple)
        changed = true
      }
    }
  }
  if (changed) syncGraphAtlas()
  return resolved
}

function recordItem(record) {
  const li = element('li')
  const btn = element('button', undefined, 'record')
  btn.type = 'button'
  btn.dataset.ref = record.ref
  btn.setAttribute('aria-pressed', String(record.ref === selectedUnitRef || detailUnit?.matchedRef === record.ref))
  const top = element('span', undefined, 'record-top')
  const src = element('span', recordClass(record), 'record-source')
  src.dataset.source = record.source
  top.append(src, element('span', dateLabel(record.ts)))
  btn.append(top, element('span', record.preview, 'preview'), element('span', record.ref, 'reference'))
  btn.addEventListener('click', () => select(record.ref))
  li.append(btn)
  return li
}

function unavailableItem(ref) {
  const li = element('li', undefined, 'unavailable')
  const btn = element('button', '移除收藏')
  btn.type = 'button'
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try {
      await saveFavorite(ref, false)
      await refresh()
    } catch (error) {
      setMessage('message', error.message)
      btn.disabled = false
    }
  })
  li.append(element('span', '原记录已变化或无法读取 · ' + ref), btn)
  return li
}

function highlightListSelection() {
  for (const btn of $('items').querySelectorAll('[data-ref]')) {
    const match = btn.dataset.ref === selectedUnitRef || btn.dataset.ref === detailUnit?.matchedRef
    btn.setAttribute('aria-pressed', String(match))
  }
}

function renderList(data) {
  const query = filters.get('q')
  const inResults = tab === 'results'
  $('results-label').textContent = query ? '搜索结果' : '近期记忆'
  $('items').replaceChildren(
    ...data.records.map(recordItem),
    ...data.unavailable.map(unavailableItem),
  )
  if (!$('items').childElementCount) {
    const text = inResults ? (query ? '没有匹配的记忆。' : '当前来源还没有可浏览的记忆。') : '打开一条记忆星点即可收藏。'
    $('items').append(element('li', text, 'empty'))
  }
  $('count').textContent = data.atRecallLimit ? `前 ${data.total} 条` : `${data.total} 条`
  const pageCount = Math.max(1, Math.ceil(data.total / pageSize))
  $('pages').hidden = pageCount <= 1
  $('previous').disabled = !pages[tab]
  $('next').disabled = pages[tab] + 1 >= pageCount
  $('page').textContent = `${pages[tab] + 1} / ${pageCount}`
  $('demo-label').hidden = !data.demo
  semanticEnabled = Boolean(data.semanticEnabled)

  activeHighlights = inResults ? (data.highlights ?? []) : []
  graph?.highlights(activeHighlights)
}

async function refresh({ first = false } = {}) {
  const req = ++requestId
  const priorDetail = detailId
  const currentTab = tab
  const params = currentTab === 'saved' ? new URLSearchParams({ favorites: '1' }) : new URLSearchParams(filters)
  params.set('limit', pageSize)
  if (currentTab === 'results' && params.get('q')) params.set('highlights', '1')
  params.set('offset', pages[currentTab] * pageSize)
  setMessage('message', '')
  $('refresh').disabled = true
  try {
    const data = await api('/api/records?' + params)
    if (req !== requestId) return
    const maxPage = Math.max(0, Math.ceil(data.total / pageSize) - 1)
    if (pages[currentTab] > maxPage) {
      pages[currentTab] = maxPage
      await refresh({ first })
      return
    }
    renderList(data)
    if (graph && activeHighlights.length) {
      const mapped = await promoteRefs(activeHighlights)
      if (req === requestId && mapped.length) {
        graph.highlights([...new Set([...activeHighlights, ...mapped])])
      }
    }
    if (req !== requestId) return
    if (first && priorDetail === detailId && data.records.length) {
      select(data.records[0].ref, data.mode === 'recall')
    }
  } catch (error) {
    if (req === requestId) setMessage('message', error.message)
  } finally {
    if (req === requestId) $('refresh').disabled = false
  }
}

function closeDrawer() {
  detailId += 1
  detailUnit = null
  selectedUnitRef = null
  $('drawer').hidden = true
  graph?.setDrawerOpen(false)
  graph?.clearSelection()
  highlightListSelection()
}

function renderRawMembers(unit) {
  const members = unit.members || []
  $('raw-summary').textContent = `展开底层逐字原话与账本引用（${members.length} 条）`
  $('raw-details').open = false
  const frag = document.createDocumentFragment()
  for (const m of members) {
    const wrap = element('div', undefined, 'raw-item')
    const meta = element('div', undefined, 'raw-meta')
    const left = element('span', `${recordClass(m)}${m.tool ? ' · ' + m.tool : ''}`)
    const right = element('span', `${m.ref}${m.ts ? ' · ' + dateLabel(m.ts) : ''}`, 'raw-ref')
    meta.append(left, right)
    const pre = element('pre', m.text || '', 'raw-text')
    wrap.append(meta, pre)
    frag.append(wrap)
  }
  $('raw-list').replaceChildren(frag)
}

function renderRelatedItems(unit) {
  const list = unit.related || []
  $('related').hidden = list.length === 0
  const nodes = list.map(item => {
    const li = element('li')
    const btn = element('button', undefined, 'relation')
    btn.type = 'button'
    const top = element('span', undefined, 'relation-top')
    const tagText = item.kind === 'reference'
      ? '账本证据引用'
      : item.cross ? `跨星云关联 · ${item.nebulaName || ''}` : `同星云近邻 · ${item.nebulaName || ''}`
    const srcSpan = element('span', sources[item.source]?.label || item.source, 'record-source')
    srcSpan.dataset.source = item.source
    top.append(element('span', tagText), srcSpan)
    btn.append(top, element('span', item.title || item.preview || item.ref, 'relation-title'))
    btn.addEventListener('click', () => select(item.ref))
    li.append(btn)
    return li
  })
  $('related-items').replaceChildren(...nodes)
}

function showUnitDetail(unit) {
  detailUnit = unit
  selectedUnitRef = unit.primaryRef

  const srcEl = $('detail-source')
  srcEl.textContent = [
    sources[unit.source]?.label || unit.source,
    unit.source === 'dsh' && unit.workspace,
  ].filter(Boolean).join(' · ')
  srcEl.dataset.source = unit.source

  const kindLabel = kinds[unit.kind] || unit.kind || ''
  const kindEl = $('detail-kind')
  kindEl.textContent = unit.highDensity && kindLabel !== '结论' && kindLabel !== '发现'
    ? `${kindLabel} · 核心`
    : kindLabel
  kindEl.hidden = !kindLabel

  $('detail-time').textContent = dateLabel(unit.ts)
  $('detail-title').textContent = unit.title || unit.primaryRef

  if (unit.nebula) {
    $('detail-nebula').hidden = false
    $('detail-nebula-dot').style.setProperty('--neb-color', unit.nebula.color || '#6ba8f2')
    $('detail-nebula-name').textContent = `${unit.nebula.name}（${(unit.nebula.count || 0).toLocaleString()} 颗记忆星）`
    $('detail-nebula-kw').textContent = unit.nebula.keywords || ''
    const alreadyHere = activeRegionIndex === unit.nebula.index
    $('fly-nebula').textContent = alreadyHere ? '对准整片星云' : '进入星域展开'
    $('fly-nebula').onclick = () => {
      if (alreadyHere) graph?.focusNebula(unit.nebula.index)
      else enterRegion(unit.nebula.index)
    }
  } else {
    $('detail-nebula').hidden = true
  }

  const hasPrompt = Boolean(unit.promptText && unit.promptText.trim())
  const hasAnswer = Boolean(unit.answerText && unit.answerText.trim())
  $('block-prompt').hidden = !hasPrompt
  if (hasPrompt) $('detail-prompt').textContent = unit.promptText
  $('block-answer').hidden = !hasAnswer
  if (hasAnswer) {
    $('answer-heading').textContent = hasPrompt ? '核心回复 / 结论' : '记忆正文'
    $('detail-answer').textContent = unit.answerText
  }

  const foldedCount = (unit.foldedRefs?.length || 0) + Math.max(0, (unit.duplicateCount || 1) - 1)
  if (foldedCount > 0) {
    $('folded-note').hidden = false
    $('folded-note').textContent = `已自动折叠 ${foldedCount} 条重复模板或过程碎片，底部仍可展开全部逐字原文。`
  } else {
    $('folded-note').hidden = true
  }

  $('favorite').textContent = unit.saved ? '取消收藏' : '收藏'
  $('favorite').disabled = false
  $('copy').disabled = false
  $('focus').disabled = !graph

  renderRawMembers(unit)
  renderRelatedItems(unit)
  highlightListSelection()
}

async function select(ref, wide = false) {
  const req = ++detailId
  selectedUnitRef = ref
  detailUnit = null
  $('hover-card').hidden = true
  $('drawer').hidden = false
  graph?.setDrawerOpen(true)

  $('detail-title').textContent = '正在读取高密度记忆…'
  $('detail-nebula').hidden = true
  $('block-prompt').hidden = true
  $('block-answer').hidden = true
  $('folded-note').hidden = true
  $('favorite').disabled = true
  $('copy').disabled = true
  $('related').hidden = true
  $('semantic').hidden = true
  setMessage('detail-message', '')
  setMessage('semantic-status', '')
  highlightListSelection()

  const alreadyFocused = starsByRef.has(ref)
  if (alreadyFocused) graph?.focus(ref, wide)

  try {
    const unit = await api('/api/atlas/unit?ref=' + encodeURIComponent(ref))
    if (req !== detailId) return

    if (graph && !starsByRef.has(unit.primaryRef)) {
      await promoteRefs([unit.primaryRef])
    }
    if (req !== detailId) return

    showUnitDetail(unit)
    if (graph && starsByRef.has(unit.primaryRef)) {
      graph.neighbors((unit.related || []).map(item => item.ref))
      // Avoid restarting the camera fly-in if we already flew smoothly to this exact primaryRef
      if (!alreadyFocused || unit.primaryRef !== ref) {
        graph.focus(unit.primaryRef, wide)
      }
    }

    if (semanticEnabled) {
      $('semantic').hidden = false
      setMessage('semantic-status', '正在计算语义近邻…')
      api('/api/atlas/semantic?ref=' + encodeURIComponent(unit.primaryRef)).then(snapshot => {
        if (req !== detailId) return
        if (snapshot.status === 'updating') {
          setMessage('semantic-status', '账本有新记录，可稍后重开本条检查语义近邻。')
          return
        }
        const results = snapshot.status === 'ready' ? (snapshot.neighbors || []) : []
        setMessage('semantic-status', '')
        $('semantic').hidden = results.length === 0
        $('semantic-items').replaceChildren(...results.map(rec => {
          const li = element('li')
          const btn = element('button', undefined, 'relation')
          btn.type = 'button'
          const top = element('span', undefined, 'relation-top')
          top.append(element('span', `余弦 ${rec.score.toFixed(2)}`), element('span', rec.ref))
          btn.append(top, element('span', rec.preview || rec.ref, 'relation-title'))
          btn.addEventListener('click', () => select(rec.ref))
          li.append(btn)
          return li
        }))
      }).catch(error => {
        if (req === detailId) setMessage('semantic-status', error.message)
      })
    }
  } catch (error) {
    if (req === detailId) {
      $('detail-title').textContent = ref
      setMessage('detail-message', error.message)
    }
  }
}

// Search & region panels wiring
$('toggle-search-panel').addEventListener('click', () => {
  setSearchPanelOpen($('search-panel').hidden)
})
$('toggle-regions').addEventListener('click', () => {
  setRegionPanelOpen($('region-panel').hidden)
})
$('exit-region').addEventListener('click', () => exitRegion({ targetMode: 'auto', animateReset: true }))
$('region-exit-inline').addEventListener('click', () => {
  setRegionPanelOpen(false)
  exitRegion({ targetMode: 'auto', animateReset: true })
})
$('query').addEventListener('focus', () => setSearchPanelOpen(true))

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (!$('drawer').hidden) closeDrawer()
    else if (!$('search-panel').hidden) setSearchPanelOpen(false)
    else if (!$('region-panel').hidden) setRegionPanelOpen(false)
    else if (activeRegionIndex !== null) exitRegion({ targetMode: 'auto', animateReset: true })
  }
})
document.addEventListener('pointerdown', event => {
  if (!$('search-panel').hidden && !event.target.closest('.search-shell')) setSearchPanelOpen(false)
  if (!$('region-panel').hidden && !event.target.closest('.search-shell')) setRegionPanelOpen(false)
})

function setTab(next) {
  tab = next
  $('results-tab').setAttribute('aria-pressed', String(next === 'results'))
  $('saved-tab').setAttribute('aria-pressed', String(next === 'saved'))
}

$('results-tab').addEventListener('click', () => { setTab('results'); refresh() })
$('saved-tab').addEventListener('click', () => { setTab('saved'); refresh() })
$('search').addEventListener('submit', event => {
  event.preventDefault()
  setTab('results')
  setSearchPanelOpen(true)
  const mode = $('mode').value
  const query = $('query').value
  filters = new URLSearchParams({
    q: mode === 'trace' ? query : query.trim(),
    mode,
    source: $('source').value,
  })
  if ($('tools').checked) filters.set('tools', '1')
  pages.results = 0
  activeHighlights = []
  graph?.highlights([])
  refresh({ first: Boolean(filters.get('q')) })
})
$('previous').addEventListener('click', () => { pages[tab] -= 1; refresh() })
$('next').addEventListener('click', () => { pages[tab] += 1; refresh() })
$('refresh').addEventListener('click', async () => {
  overviewRevision = null
  activeRegionIndex = null
  await Promise.all([refresh(), loadNebulaAtlas()])
  if (selectedUnitRef) select(selectedUnitRef)
})

// Bottom-center formation morphing controls
for (const btn of $('morph-dock').querySelectorAll('[data-mode]')) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.mode
    if (selectedUnitRef && mode === 'auto') closeDrawer()
    if (activeRegionIndex !== null && mode !== 'nebula') {
      exitRegion({ targetMode: mode, animateReset: true })
      return
    }
    graph?.setFormationMode(mode)
  })
}

// Bottom-right view controls
$('zoom-in').addEventListener('click', () => graph?.zoom(1.24))
$('zoom-out').addEventListener('click', () => graph?.zoom(1 / 1.24))
$('reset').addEventListener('click', () => {
  activeHighlights = []
  graph?.highlights([])
  closeDrawer()
  if (activeRegionIndex !== null) exitRegion({ targetMode: 'auto', animateReset: true })
  else graph?.reset(true)
})
$('toggle-labels').addEventListener('change', event => graph?.setLabelsVisible(event.target.checked))
$('toggle-flow').addEventListener('change', event => graph?.setFlowVisible(event.target.checked))
$('color-by-source').addEventListener('change', event => graph?.setColorMode(!event.target.checked))
fullMap.addEventListener('change', async () => {
  const prior = detailId
  activeRegionIndex = null
  await loadNebulaAtlas()
  if (activeHighlights.length) await promoteRefs(activeHighlights)
  if (prior === detailId && selectedUnitRef) select(selectedUnitRef)
})

// Drawer actions
$('close-detail').addEventListener('click', closeDrawer)
$('focus').addEventListener('click', () => { if (selectedUnitRef) graph?.focus(selectedUnitRef) })
$('favorite').addEventListener('click', async () => {
  const unit = detailUnit
  if (!unit) return
  $('favorite').disabled = true
  try {
    unit.saved = (await saveFavorite(unit.primaryRef, !unit.saved, unit.favoriteRevision)).saved
    if (detailUnit === unit) {
      $('favorite').textContent = unit.saved ? '取消收藏' : '收藏'
      setMessage('detail-message', unit.saved ? '已收藏到本机工作台。' : '已取消收藏。')
    }
    if (tab === 'saved') await refresh()
  } catch (error) {
    if (detailUnit === unit) setMessage('detail-message', error.message)
  } finally {
    if (detailUnit === unit) $('favorite').disabled = false
  }
})
$('copy').addEventListener('click', async () => {
  const unit = detailUnit
  if (!unit) return
  try {
    await navigator.clipboard.writeText(unit.primaryRef)
    if (detailUnit === unit) setMessage('detail-message', `已复制引用：${unit.primaryRef}`)
  } catch {
    if (detailUnit === unit) setMessage('detail-message', `剪贴板不可用，引用为：${unit.primaryRef}`)
  }
})

// Initial boot
updateMorphDockUI()
refresh()
loadNebulaAtlas()
