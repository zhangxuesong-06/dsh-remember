// 紧凑主题星云聚团、自动 c-TF-IDF 命名与无私人文本几何缓存。
// 遵循用户原则：所有 Agent 来源一律平等参与聚团，不按来源隔离。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import createGraph from 'ngraph.graph'
import forceLayout from 'ngraph.forcelayout'
import { tok } from '../../tools/mem-tokenize.mjs'
import { pointDistance, randomFrom } from './graph-data.mjs'

export const NEBULA_PALETTES = [
  { color: '#4ea7e8', rgb1: [38, 108, 185], rgb2: [24, 56, 138] },
  { color: '#9a78e6', rgb1: [108, 68, 186], rgb2: [52, 44, 142] },
  { color: '#46c7a8', rgb1: [34, 132, 126], rgb2: [28, 76, 128] },
  { color: '#d99a5e', rgb1: [165, 94, 54], rgb2: [122, 48, 88] },
  { color: '#d172a8', rgb1: [148, 58, 118], rgb2: [82, 48, 142] },
  { color: '#5d92db', rgb1: [44, 86, 162], rgb2: [32, 108, 128] },
  { color: '#cfa963', rgb1: [152, 112, 56], rgb2: [115, 62, 64] },
  { color: '#63b8dc', rgb1: [48, 118, 158], rgb2: [52, 66, 144] },
  { color: '#7ea6f2', rgb1: [62, 92, 182], rgb2: [46, 52, 128] },
  { color: '#6ec79a', rgb1: [42, 124, 96], rgb2: [28, 74, 104] },
  { color: '#c483d9', rgb1: [126, 62, 156], rgb2: [64, 48, 136] },
  { color: '#d68972', rgb1: [154, 78, 66], rgb2: [96, 48, 92] },
]

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'are', 'was', 'were', 'not', 'but', 'you', 'your',
  'can', 'will', 'all', 'one', 'use', 'using', 'into', 'out', 'also', 'when', 'only', 'then', 'than', 'true', 'false',
  'null', 'undefined', 'const', 'let', 'var', 'return', 'function', 'async', 'await', 'import', 'export', 'file',
  'code', 'test', 'json', 'http', 'https', 'node', 'mjs', 'js', 'ts', 'md', 'txt', 'src', 'lib', 'bin',
  '一个', '这个', '那个', '我们', '你们', '他们', '可以', '需要', '已经', '没有', '不是', '就是', '还是', '或者',
  '如果', '因为', '所以', '但是', '然后', '现在', '目前', '当前', '这里', '那里', '一下', '一些', '什么', '怎么',
  '为什么', '如何', '继续', '确认', '检查', '修改', '修复', '更新', '添加', '删除', '问题', '结果', '文件', '代码',
  '测试', '目录', '路径', '内容', '记录', '数据', '支持', '使用', '通过', '进行', '完成', '实现', '相关', '详细',
  '主题记录', '合成细节', '边界条件', '围绕', '讨论',
])

const compare = (a, b) => (a < b ? -1 : Number(a > b))
const round2 = v => Math.round(v * 100) / 100

function addWeightedEdge(adj, a, b, weight) {
  if (a === b || weight <= 0) return
  let ma = adj[a]
  if (!ma) { ma = new Map(); adj[a] = ma }
  ma.set(b, (ma.get(b) || 0) + weight)
  let mb = adj[b]
  if (!mb) { mb = new Map(); adj[b] = mb }
  mb.set(a, (mb.get(a) || 0) + weight)
}

function buildAffinityGraph(units, rawRefToUnit) {
  const n = units.length
  const adj = new Array(n)
  const indexByPrimary = new Map(units.map((u, i) => [u.primaryRef, i]))

  // 1. Explicit references (highest weight = 1.0)
  for (let i = 0; i < n; i++) {
    for (const ref of units[i].references || []) {
      const targetPrimary = rawRefToUnit?.get(ref) ?? ref
      const j = indexByPrimary.get(targetPrimary)
      if (j !== undefined && j !== i) addWeightedEdge(adj, i, j, 1.0)
    }
  }

  // 2. Same-session chronological neighbors (weight = 0.55)
  const bySid = new Map()
  for (let i = 0; i < n; i++) {
    const u = units[i]
    if (!u.sid) continue
    const key = `${u.source}|${u.sid}`
    if (!bySid.has(key)) bySid.set(key, [])
    bySid.get(key).push(i)
  }
  for (const list of bySid.values()) {
    list.sort((a, b) => (units[a].ts || 0) - (units[b].ts || 0) || a - b)
    for (let k = 0; k + 1 < list.length; k++) {
      const a = list[k], b = list[k + 1]
      const dt = Math.abs((units[b].ts || 0) - (units[a].ts || 0))
      if (!units[a].ts || !units[b].ts || dt <= 30 * 60_000) addWeightedEdge(adj, a, b, 0.55)
    }
  }

  // 3. Source-agnostic TF-IDF sparse cosine similarity (Top-6 >= 0.22)
  const docFreq = new Map()
  const docTermCounts = new Array(n)
  for (let i = 0; i < n; i++) {
    const u = units[i]
    const raw = `${u.title || ''} ${u.title || ''} ${(u.searchText || '').slice(0, 480)}`
    const terms = tok(raw)
    const tf = new Map()
    for (const term of terms) {
      if (term.length < 2 || STOP_WORDS.has(term) || /^\d+$/.test(term)) continue
      tf.set(term, (tf.get(term) || 0) + 1)
    }
    docTermCounts[i] = tf
    for (const term of tf.keys()) docFreq.set(term, (docFreq.get(term) || 0) + 1)
  }

  const maxDf = n >= 12 ? Math.floor(n * 0.35) : n
  const vectors = new Array(n)
  const postings = new Map()

  for (let i = 0; i < n; i++) {
    const tf = docTermCounts[i]
    const weighted = []
    for (const [term, count] of tf) {
      const df = docFreq.get(term) || 1
      if (df > maxDf && n >= 12) continue
      const idf = Math.log(1 + (n + 1) / (df + 0.5))
      const w = (1 + Math.log(count)) * idf
      weighted.push([term, w])
    }
    weighted.sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))
    const top = weighted.slice(0, 20)
    const norm = Math.sqrt(top.reduce((s, [, w]) => s + w * w, 0)) || 1
    const normalized = top.map(([term, w]) => [term, w / norm])
    vectors[i] = normalized
    for (const [term, w] of normalized) {
      let bucket = postings.get(term)
      if (!bucket) { bucket = []; postings.set(term, bucket) }
      bucket.push([i, w])
    }
  }

  // Cap dense posting lists to keep large ledgers (10k-100k) fast and bounded
  const maxPosting = n > 15000 ? 100 : n > 2000 ? 180 : 280
  for (const [term, bucket] of postings) {
    if (bucket.length > maxPosting) {
      bucket.sort((a, b) => b[1] - a[1] || a[0] - b[0])
      postings.set(term, bucket.slice(0, maxPosting))
    }
  }

  for (let i = 0; i < n; i++) {
    const vec = vectors[i]
    if (!vec.length) continue
    const scores = new Map()
    for (const [term, wi] of vec) {
      const bucket = postings.get(term)
      if (!bucket) continue
      for (const [j, wj] of bucket) {
        if (j === i) continue
        scores.set(j, (scores.get(j) || 0) + wi * wj)
      }
    }
    const candidates = []
    for (const [j, score] of scores) {
      if (score >= 0.22) candidates.push([j, score])
    }
    candidates.sort((a, b) => b[1] - a[1] || a[0] - b[0])
    for (const [j, score] of candidates.slice(0, 6)) {
      addWeightedEdge(adj, i, j, score * 0.85)
    }
  }

  return { adj, vectors }
}

function splitGiantCluster(members, adj) {
  // Deterministic 2-way split by choosing 2 maximally separated seeds inside the cluster
  const memberSet = new Set(members)
  let seedA = members[0]
  let bestDeg = -1
  for (const id of members) {
    let deg = 0
    if (adj[id]) {
      for (const [nb, w] of adj[id]) if (memberSet.has(nb)) deg += w
    }
    if (deg > bestDeg) { bestDeg = deg; seedA = id }
  }
  const scoreA = new Map([[seedA, 10]])
  if (adj[seedA]) {
    for (const [nb, w] of adj[seedA]) if (memberSet.has(nb)) scoreA.set(nb, w)
  }
  let seedB = members.at(-1)
  let minConn = Infinity
  for (const id of members) {
    if (id === seedA) continue
    const conn = scoreA.get(id) || 0
    if (conn < minConn) { minConn = conn; seedB = id }
  }
  const groupA = [seedA]
  const groupB = [seedB]
  const setA = new Set([seedA])
  const setB = new Set([seedB])
  for (const id of members) {
    if (id === seedA || id === seedB) continue
    let wA = 0, wB = 0
    if (adj[id]) {
      for (const [nb, w] of adj[id]) {
        if (setA.has(nb)) wA += w
        if (setB.has(nb)) wB += w
      }
    }
    if (wA > wB || (wA === wB && groupA.length <= groupB.length)) {
      groupA.push(id); setA.add(id)
    } else {
      groupB.push(id); setB.add(id)
    }
  }
  return [groupA, groupB].filter(g => g.length > 0)
}

function clusterUnits(units, adj) {
  const n = units.length
  if (!n) return []
  const labels = Int32Array.from({ length: n }, (_, i) => i)

  for (let round = 0; round < 12; round++) {
    let changed = false
    for (let i = 0; i < n; i++) {
      const neighbors = adj[i]
      if (!neighbors || !neighbors.size) continue
      const tally = new Map()
      for (const [j, w] of neighbors) {
        const lbl = labels[j]
        tally.set(lbl, (tally.get(lbl) || 0) + w)
      }
      let bestLbl = labels[i]
      let bestScore = -1
      for (const [lbl, score] of tally) {
        if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && lbl < bestLbl)) {
          bestScore = score
          bestLbl = lbl
        }
      }
      if (bestLbl !== labels[i]) {
        labels[i] = bestLbl
        changed = true
      }
    }
    if (!changed) break
  }

  const byLabel = new Map()
  for (let i = 0; i < n; i++) {
    const lbl = labels[i]
    if (!byLabel.has(lbl)) byLabel.set(lbl, [])
    byLabel.get(lbl).push(i)
  }

  let clusters = [...byLabel.values()].sort((a, b) => b.length - a.length || a[0] - b[0])

  // Split giant clusters so large real ledgers (10k-100k) form 16-24 well-proportioned regions
  const maxNebulaeTarget = n >= 20000 ? 24 : n >= 10000 ? 18 : 14
  const maxClusterSize = Math.max(12, Math.floor(n * (n >= 20000 ? 0.11 : n >= 10000 ? 0.18 : 0.28)))
  if (n >= 30) {
    let splitPass = 0
    while (splitPass < 6 && clusters.length < maxNebulaeTarget - 2) {
      const next = []
      let didSplit = false
      for (const group of clusters) {
        if (group.length > maxClusterSize && clusters.length + next.length < maxNebulaeTarget) {
          next.push(...splitGiantCluster(group, adj))
          didSplit = true
        } else {
          next.push(group)
        }
      }
      clusters = next.sort((a, b) => b.length - a.length || a[0] - b[0])
      if (!didSplit) break
      splitPass += 1
    }
  }

  // Absorb micro-clusters (< 4) when total n >= 12 and merge excess beyond maxNebulae
  const maxNebulae = Math.min(maxNebulaeTarget, Math.max(1, Math.ceil(n / 6)))
  const owner = new Int32Array(n)
  const assignOwners = () => {
    clusters.forEach((group, cIdx) => { for (const id of group) owner[id] = cIdx })
  }

  const absorbIndex = (smallIdx) => {
    const members = clusters[smallIdx]
    const affinity = new Map()
    for (const id of members) {
      const nbs = adj[id]
      if (!nbs) continue
      for (const [nb, w] of nbs) {
        const target = owner[nb]
        if (target !== smallIdx) affinity.set(target, (affinity.get(target) || 0) + w)
      }
    }
    let targetIdx = -1
    let bestW = -1
    for (const [cIdx, w] of affinity) {
      if (w > bestW || (w === bestW && cIdx < targetIdx)) { bestW = w; targetIdx = cIdx }
    }
    if (targetIdx < 0) {
      // Fallback: pick smallest remaining cluster so isolated dust stays compact
      targetIdx = clusters.length - 1 === smallIdx ? clusters.length - 2 : clusters.length - 1
    }
    if (targetIdx >= 0 && targetIdx !== smallIdx) {
      clusters[targetIdx].push(...members)
      clusters.splice(smallIdx, 1)
      clusters.sort((a, b) => b.length - a.length || a[0] - b[0])
      return true
    }
    return false
  }

  if (n >= 12) {
    while (clusters.length > 1) {
      assignOwners()
      const microIdx = clusters.findIndex(g => g.length < 4)
      if (microIdx >= 0 && clusters.length > 2) {
        if (!absorbIndex(microIdx)) break
        continue
      }
      if (clusters.length > maxNebulae) {
        if (!absorbIndex(clusters.length - 1)) break
        continue
      }
      break
    }
  }

  return clusters.sort((a, b) => b.length - a.length || a[0] - b[0])
}

function extractReadablePhrases(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' ')
  const rawMatches = clean.match(/[a-zA-Z][a-zA-Z0-9._-]{2,24}|[\u4e00-\u9fff]{2,14}/gu) || []
  const out = []
  for (const token of rawMatches) {
    if (/^[a-zA-Z]/.test(token)) {
      const lower = token.toLowerCase()
      if (!STOP_WORDS.has(lower)) out.push(token)
      continue
    }
    // Split long Chinese clauses along common function/question characters to preserve domain nouns
    const pieces = token.split(/[的了在和与把用为到从对是有不这那哪给让按中上下里后前将及或被之所等时个吗呢吧啊么请帮要想能会就也都很好再只可还已]/u)
    for (const piece of pieces) {
      if (piece.length >= 2 && piece.length <= 6 && !STOP_WORDS.has(piece)) {
        out.push(piece)
      } else if (piece.length > 6) {
        for (let i = 0; i + 4 <= piece.length; i += 2) {
          const sub = piece.slice(i, i + 4)
          if (!STOP_WORDS.has(sub)) out.push(sub)
        }
      }
    }
  }
  return out
}

export function labelNebulae(nebulae, units, unitNebula) {
  const k = nebulae.length
  if (!k) return nebulae
  const clusterTF = Array.from({ length: k }, () => new Map())
  const clusterDF = new Map()
  const displayCase = new Map()

  for (const unit of units) {
    const cIdx = unitNebula.get(unit.primaryRef)
    if (cIdx === undefined || cIdx < 0 || cIdx >= k) continue
    const tf = clusterTF[cIdx]
    const seen = new Set()
    const addPhrase = (phrase, weight) => {
      const key = phrase.toLowerCase()
      if (STOP_WORDS.has(key)) return
      if (!displayCase.has(key) || (/[A-Z]/.test(phrase) && !/[A-Z]/.test(displayCase.get(key)))) {
        displayCase.set(key, phrase)
      }
      tf.set(key, (tf.get(key) || 0) + weight)
      seen.add(key)
    }
    for (const p of extractReadablePhrases(unit.title)) addPhrase(p, 3)
    for (const p of extractReadablePhrases(unit.preview)) addPhrase(p, 1)
    for (const key of seen) clusterDF.set(key, (clusterDF.get(key) || 0) + 1)
  }

  // Count how many distinct clusters contain each term for c-TF-IDF
  const termClusterCount = new Map()
  for (let c = 0; c < k; c++) {
    for (const key of clusterTF[c].keys()) {
      termClusterCount.set(key, (termClusterCount.get(key) || 0) + 1)
    }
  }

  for (let c = 0; c < k; c++) {
    const scored = []
    for (const [key, tf] of clusterTF[c]) {
      const cdf = termClusterCount.get(key) || 1
      const idf = Math.log(1 + (k + 1) / (cdf + 0.45))
      scored.push([key, tf * idf])
    }
    scored.sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))
    const chosen = []
    for (const [key] of scored) {
      const label = displayCase.get(key) || key
      if (chosen.some(prev => prev.toLowerCase().includes(key) || key.includes(prev.toLowerCase()))) continue
      chosen.push(label)
      if (chosen.length === 3) break
    }
    nebulae[c].name = chosen.length ? chosen.slice(0, 2).join(' · ') : `记忆星云 ${c + 1}`
    nebulae[c].keywords = chosen.join(' · ')
  }
  return nebulae
}

function layoutCompactNebulae(clusters, units, adj) {
  const k = clusters.length
  const worldScale = Math.min(3.6, Math.max(1.0, Math.pow(Math.max(1, units.length) / 350, 0.25)))
  const radiusBoost = Math.min(1.68, 0.72 + 0.28 * worldScale)
  const radii = clusters.map(g => Math.min(265, Math.max(26, (20 + 11.2 * Math.cbrt(g.length)) * radiusBoost)))
  const envelopeMax = 158 * worldScale

  // 1. Macro centers for nebula clouds (compact at small counts, spacious & airy at 10k-100k stars)
  const centers = new Array(k)
  if (k === 1) {
    centers[0] = [0, 0, 0]
  } else {
    const macro = createGraph()
    for (let c = 0; c < k; c++) macro.addNode(c)
    const owner = new Int32Array(units.length)
    clusters.forEach((g, c) => { for (const id of g) owner[id] = c })
    const bridgeWeights = new Map()
    for (let i = 0; i < units.length; i++) {
      const ca = owner[i]
      if (!adj[i]) continue
      for (const [j, w] of adj[i]) {
        const cb = owner[j]
        if (cb > ca) {
          const bk = `${ca}:${cb}`
          bridgeWeights.set(bk, (bridgeWeights.get(bk) || 0) + w)
        }
      }
    }
    for (const [bk, w] of bridgeWeights) {
      if (w >= 0.4) {
        const [a, b] = bk.split(':').map(Number)
        macro.addLink(a, b)
      }
    }
    const macroLayout = forceLayout(macro, { dimensions: 3, springLength: 42 * worldScale, gravity: -2.2 })
    // Deterministic initial placement on golden sphere before physics refinement
    const golden = Math.PI * (3 - Math.sqrt(5))
    for (let c = 0; c < k; c++) {
      const y = k === 1 ? 0 : 1 - (c / (k - 1)) * 1.65 - 0.175
      const rr = Math.sqrt(Math.max(0, 1 - y * y))
      const th = golden * c
      macroLayout.setNodePosition(c, Math.cos(th) * rr * 95 * worldScale, y * 75 * worldScale, Math.sin(th) * rr * 95 * worldScale)
    }
    for (let s = 0; s < 65; s++) macroLayout.step()
    const rawCenters = Array.from({ length: k }, (_, c) => {
      const p = macroLayout.getNodePosition(c)
      return [p.x, p.y, p.z]
    })
    macroLayout.dispose()

    // Normalize into scaled spheroid envelope and relax overlaps gently
    const mean = [0, 1, 2].map(ax => rawCenters.reduce((s, p) => s + p[ax], 0) / k)
    const maxDist = Math.max(1, ...rawCenters.map(p => pointDistance(p, mean)))
    const targetSpan = Math.min(envelopeMax * 0.94, (64 + Math.sqrt(k) * 28) * worldScale)
    for (let c = 0; c < k; c++) {
      centers[c] = [
        (rawCenters[c][0] - mean[0]) / maxDist * targetSpan,
        (rawCenters[c][1] - mean[1]) / maxDist * targetSpan * 0.74,
        (rawCenters[c][2] - mean[2]) / maxDist * targetSpan * 0.92,
      ]
    }
    // Soft overlap relaxation keeping clusters nestled closely with clear dark dust channels
    const sepRatio = worldScale > 1.5 ? 1.08 : 0.92
    for (let iter = 0; iter < 28; iter++) {
      for (let a = 0; a < k; a++) {
        for (let b = a + 1; b < k; b++) {
          const dx = centers[b][0] - centers[a][0]
          const dy = centers[b][1] - centers[a][1]
          const dz = centers[b][2] - centers[a][2]
          const dist = Math.hypot(dx, dy, dz) || 0.01
          const minSep = (radii[a] + radii[b]) * sepRatio
          if (dist < minSep) {
            const push = (minSep - dist) * 0.36
            const ux = dx / dist, uy = dy / dist, uz = dz / dist
            centers[a][0] -= ux * push; centers[a][1] -= uy * push; centers[a][2] -= uz * push
            centers[b][0] += ux * push; centers[b][1] += uy * push; centers[b][2] += uz * push
          }
        }
      }
      // Pull gently back inside scaled envelope
      for (let c = 0; c < k; c++) {
        const d = Math.hypot(...centers[c])
        if (d > envelopeMax) {
          const scale = envelopeMax / d
          centers[c][0] *= scale; centers[c][1] *= scale; centers[c][2] *= scale
        }
      }
    }
    for (let c = 0; c < k; c++) centers[c] = centers[c].map(round2)
  }

  // 2. Micro star placement inside each compact nebula
  const positions = new Map()
  const unitNebula = new Map()

  for (let c = 0; c < k; c++) {
    const members = clusters[c]
    const center = centers[c]
    const radius = radii[c]
    for (const idx of members) unitNebula.set(units[idx].primaryRef, c)

    if (members.length === 1) {
      positions.set(units[members[0]].primaryRef, [...center])
      continue
    }

    if (members.length <= 160) {
      const memberSet = new Set(members)
      const sub = createGraph()
      for (const idx of members) sub.addNode(idx)
      for (const idx of members) {
        if (!adj[idx]) continue
        for (const [nb] of adj[idx]) {
          if (nb > idx && memberSet.has(nb)) sub.addLink(idx, nb)
        }
      }
      const layout = forceLayout(sub, { dimensions: 3, springLength: 10 })
      const steps = members.length <= 16 ? 26 : 44
      for (let s = 0; s < steps; s++) layout.step()
      const local = members.map(idx => {
        const p = layout.getNodePosition(idx)
        return [p.x, p.y, p.z]
      })
      layout.dispose()
      const mean = [0, 1, 2].map(ax => local.reduce((s, p) => s + p[ax], 0) / local.length)
      const extent = Math.max(1, ...local.map(p => pointDistance(p, mean)))
      for (let m = 0; m < members.length; m++) {
        const u = units[members[m]]
        const shrink = u.highDensity ? 0.62 : 0.96
        const pt = [
          round2(center[0] + ((local[m][0] - mean[0]) / extent) * radius * shrink),
          round2(center[1] + ((local[m][1] - mean[1]) / extent) * radius * shrink * 0.68),
          round2(center[2] + ((local[m][2] - mean[2]) / extent) * radius * shrink),
        ]
        positions.set(u.primaryRef, pt)
      }
    } else {
      // Airy 5-filament organic nebula wisps for large clusters (>160 units)
      const pockets = [
        [0, 0, 0],
        [radius * 0.42, radius * 0.16, -radius * 0.32],
        [-radius * 0.40, -radius * 0.18, radius * 0.34],
        [radius * 0.24, -radius * 0.24, radius * 0.38],
        [-radius * 0.26, radius * 0.22, -radius * 0.36],
      ]
      for (let m = 0; m < members.length; m++) {
        const u = units[members[m]]
        const rand = randomFrom(u.primaryRef)
        const pocket = pockets[m % pockets.length]
        const radialSpread = u.highDensity
          ? (0.14 + Math.pow(rand(), 0.85) * 0.56)
          : (0.18 + Math.pow(rand(), 0.64) * 0.82)
        const localR = radialSpread * radius * 0.78
        const a1 = rand() * Math.PI * 2
        const a2 = Math.acos(2 * rand() - 1)
        const twist = radialSpread * 0.9
        const lx = localR * Math.sin(a2) * Math.cos(a1 + twist)
        const ly = localR * Math.cos(a2) * 0.74
        const lz = localR * Math.sin(a2) * Math.sin(a1 + twist)
        const pt = [
          round2(center[0] + pocket[0] * 0.68 + lx),
          round2(center[1] + pocket[1] * 0.68 + ly),
          round2(center[2] + pocket[2] * 0.68 + lz),
        ]
        positions.set(u.primaryRef, pt)
      }
    }
  }

  // 3. Extract sparse high-signal bridges (cross-nebula + strong intra-nebula anchors)
  const crossCandidates = []
  const intraCandidates = []
  for (let i = 0; i < units.length; i++) {
    if (!adj[i]) continue
    const ca = unitNebula.get(units[i].primaryRef)
    for (const [j, w] of adj[i]) {
      if (j <= i) continue
      const cb = unitNebula.get(units[j].primaryRef)
      if (ca !== cb) crossCandidates.push([i, j, w])
      else if (w >= 0.55 || units[i].highDensity || units[j].highDensity) intraCandidates.push([i, j, w])
    }
  }
  crossCandidates.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1])
  intraCandidates.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1])

  // Keep up to 2 strongest bridges per nebula pair (total <= 120 cross + 160 intra)
  const pairSeen = new Map()
  const bridges = []
  for (const [a, b] of crossCandidates) {
    const ca = unitNebula.get(units[a].primaryRef), cb = unitNebula.get(units[b].primaryRef)
    const pk = ca < cb ? `${ca}:${cb}` : `${cb}:${ca}`
    const count = pairSeen.get(pk) || 0
    if (count >= 2) continue
    pairSeen.set(pk, count + 1)
    bridges.push([a, b, 1]) // 1 = cross-nebula bridge
    if (bridges.length >= 120) break
  }
  let intraCount = 0
  for (const [a, b] of intraCandidates) {
    bridges.push([a, b, 0]) // 0 = intra-nebula link
    if (++intraCount >= 160) break
  }

  const nebulae = clusters.map((members, idx) => {
    const paletteIdx = idx % NEBULA_PALETTES.length
    const pal = NEBULA_PALETTES[paletteIdx]
    const highCount = members.filter(i => units[i].highDensity).length
    return {
      id: `neb-${idx}`,
      paletteIdx,
      color: pal.color,
      rgb1: pal.rgb1,
      rgb2: pal.rgb2,
      center: centers[idx],
      radius: round2(radii[idx]),
      count: members.length,
      highCount,
      name: `记忆星云 ${idx + 1}`,
      keywords: '',
    }
  })

  const orderedPositions = new Map(units.map(u => [u.primaryRef, positions.get(u.primaryRef)]))
  return { nebulae, positions: orderedPositions, unitNebula, bridges }
}

export function readNebulaCache(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (raw?.schema !== 4 || typeof raw.stamp !== 'string' || !Array.isArray(raw.nebulae) || !Array.isArray(raw.units)) {
      return null
    }
    return raw
  } catch {
    return null
  }
}

export function saveNebulaCache(file, cache) {
  if (!file || !cache) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600, flag: 'wx' })
      fs.renameSync(temp, file)
    } finally {
      fs.rmSync(temp, { force: true })
    }
  } catch {}
}

export function buildNebulaAtlas(inputUnits, { rawRefToUnit = new Map(), stamp = '', previousLayout = null } = {}) {
  const units = [...inputUnits].sort((a, b) => compare(a.primaryRef, b.primaryRef))
  if (!units.length) {
    return {
      units: [],
      nebulae: [],
      positions: new Map(),
      unitNebula: new Map(),
      bridges: [],
      cacheHit: false,
      layoutCache: { schema: 4, stamp, nebulae: [], units: [], bridges: [] },
    }
  }

  // Fast cache-hit path (zero private text persisted on disk; only re-runs fast c-TF-IDF labels!)
  if (previousLayout?.schema === 4 && previousLayout.stamp === stamp
    && previousLayout.units.length === units.length
    && previousLayout.units.every((row, i) => Array.isArray(row) && row[0] === units[i].primaryRef)) {
    const positions = new Map()
    const unitNebula = new Map()
    const counts = new Int32Array(previousLayout.nebulae.length)
    const highCounts = new Int32Array(previousLayout.nebulae.length)
    for (let i = 0; i < units.length; i++) {
      const [ref, nebIdx, x, y, z] = previousLayout.units[i]
      positions.set(ref, [x, y, z])
      unitNebula.set(ref, nebIdx)
      if (nebIdx >= 0 && nebIdx < counts.length) {
        counts[nebIdx] += 1
        if (units[i].highDensity) highCounts[nebIdx] += 1
      }
    }
    const nebulae = previousLayout.nebulae.map((item, idx) => {
      const pal = NEBULA_PALETTES[(item.paletteIdx ?? idx) % NEBULA_PALETTES.length]
      return {
        id: item.id,
        paletteIdx: item.paletteIdx ?? idx,
        color: pal.color,
        rgb1: pal.rgb1,
        rgb2: pal.rgb2,
        center: item.center,
        radius: item.radius,
        count: counts[idx],
        highCount: highCounts[idx],
        name: `记忆星云 ${idx + 1}`,
        keywords: '',
      }
    })
    labelNebulae(nebulae, units, unitNebula)
    return {
      units,
      nebulae,
      positions,
      unitNebula,
      bridges: Array.isArray(previousLayout.bridges) ? previousLayout.bridges : [],
      cacheHit: true,
      layoutCache: previousLayout,
    }
  }

  const { adj } = buildAffinityGraph(units, rawRefToUnit)
  const clusters = clusterUnits(units, adj)
  const { nebulae, positions, unitNebula, bridges } = layoutCompactNebulae(clusters, units, adj)
  labelNebulae(nebulae, units, unitNebula)

  // Strictly text-free cache payload: geometry, refs, palette index, and bridge indices only
  const layoutCache = {
    schema: 4,
    stamp,
    nebulae: nebulae.map(n => ({ id: n.id, center: n.center, radius: n.radius, paletteIdx: n.paletteIdx })),
    units: units.map(u => {
      const p = positions.get(u.primaryRef)
      return [u.primaryRef, unitNebula.get(u.primaryRef), p[0], p[1], p[2]]
    }),
    bridges,
  }

  return { units, nebulae, positions, unitNebula, bridges, cacheHit: false, layoutCache }
}
