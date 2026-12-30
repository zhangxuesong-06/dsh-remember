// 四种三维形态的确定性坐标生成（成片星云 / 旋臂星河 / 呼吸星穹 / 流光星环）与连续周期权重。
// 按星点总量自适应尺度：小库紧凑，万级记忆自动舒展为宏阔星云与星河。
import { randomFrom, sources } from './graph-data.mjs'

export const FORMATION_NAMES = Object.freeze(['nebula', 'spiral', 'sphere', 'stream'])

const SOURCE_ORDER = Object.keys(sources)

export function formationScale(count) {
  return Math.min(3.6, Math.max(1.0, Math.pow(Math.max(1, count) / 350, 0.25)))
}

export function formationWeights(phase) {
  let ph = phase % 4
  if (ph < 0) ph += 4
  const idxA = Math.floor(ph) % 4
  const idxB = (idxA + 1) % 4
  const frac = ph - Math.floor(ph)
  const u = 0.5 - 0.5 * Math.cos(Math.PI * frac)
  const smooth = u * u * (3 - 2 * u)
  const weights = [0, 0, 0, 0]
  weights[idxA] = 1 - smooth
  weights[idxB] = smooth
  return weights
}

export function computeFormations(stars, nebulae = [], totalUnits = 0) {
  const n = stars.length
  const totalCount = totalUnits || nebulae.reduce((sum, neb) => sum + (neb?.count || 0), 0) || n
  const scale = formationScale(totalCount)
  const nebula = new Float32Array(n * 3)
  const spiral = new Float32Array(n * 3)
  const sphere = new Float32Array(n * 3)
  const stream = new Float32Array(n * 3)
  const meta = new Float32Array(n * 4) // [phaseOffset, swirlSpeed, orbitSpeed, twinklePhase]
  if (!n) return { nebula, spiral, sphere, stream, meta, scale }

  const nebCount = Math.max(1, nebulae.length)
  const golden = Math.PI * (3 - Math.sqrt(5))
  const capDirs = Array.from({ length: nebCount }, (_, idx) => {
    if (nebCount === 1) return [0, 0, 1]
    const y = 1 - (idx / (nebCount - 1)) * 1.68 - 0.16
    const r = Math.sqrt(Math.max(0, 1 - y * y))
    const th = golden * idx
    return [Math.cos(th) * r, y, Math.sin(th) * r]
  })

  const chronoOrder = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => (stars[a].ts || 0) - (stars[b].ts || 0) || (stars[a].ref < stars[b].ref ? -1 : 1))
  const chronoRank = new Int32Array(n)
  chronoOrder.forEach((idx, rank) => { chronoRank[idx] = rank })

  const yScale = Math.sqrt(scale)
  const arms = nebCount >= 6 ? 3 : 2

  for (let i = 0; i < n; i++) {
    const star = stars[i]
    const rand = randomFrom(star.ref || String(i))
    const ni = Math.max(0, Math.min(nebCount - 1, star.nebulaIndex ?? 0))
    const neb = nebulae[ni] || { center: [0, 0, 0], radius: 48 * scale }
    const [nx, ny, nz] = star.position || [0, 0, 0]

    // 1. Nebula (server-computed cluster coordinates)
    nebula[i * 3] = nx
    nebula[i * 3 + 1] = ny
    nebula[i * 3 + 2] = nz

    // 2. Lush Multi-Arm Spiral Galaxy with airy disc halo (no narrow S-clump!)
    const arm = ni % arms
    const isHaloDust = rand() < 0.24
    const rNorm = star.highDensity
      ? (0.10 + Math.pow(rand(), 0.78) * 0.74)
      : (0.12 + Math.pow(rand(), 0.68) * 0.88)
    const rSp = (16 + rNorm * 192) * scale
    const armAngle = (arm / arms) * Math.PI * 2
    const wind = rNorm * 4.2 // Full graceful 240-degree logarithmic spiral sweep at every scale
    const spread = isHaloDust ? ((rand() - 0.5) * Math.PI * 2) : ((rand() - 0.5) * (0.58 + rNorm * 0.62))
    const angSp = armAngle + wind + spread
    const ySp = (rand() - 0.5) * (14 + 28 * Math.exp(-rNorm * 2.4)) * yScale
    spiral[i * 3] = Math.cos(angSp) * rSp
    spiral[i * 3 + 1] = ySp
    spiral[i * 3 + 2] = Math.sin(angSp) * rSp

    // 3. Celestial Sphere (each nebula forms a cohesive spherical cap)
    const cap = capDirs[ni]
    const capSpread = nebCount <= 4 ? 0.82 : 0.68
    let sx = cap[0] + (rand() - 0.5) * capSpread
    let sy = cap[1] + (rand() - 0.5) * capSpread
    let sz = cap[2] + (rand() - 0.5) * capSpread
    const sl = Math.hypot(sx, sy, sz) || 1
    const sphR = (star.highDensity ? (132 + rand() * 24) : (146 + (rand() - 0.5) * 34)) * scale
    sphere[i * 3] = (sx / sl) * sphR
    sphere[i * 3 + 1] = (sy / sl) * sphR
    sphere[i * 3 + 2] = (sz / sl) * sphR

    // 4. Luminous Orbital Stream (wide sweeping cosmic river ordered by time)
    const tNorm = n > 1 ? chronoRank[i] / (n - 1) : 0
    const theta = tNorm * Math.PI * 2 + (rand() - 0.5) * 0.28
    const srcIdx = Math.max(0, SOURCE_ORDER.indexOf(star.source))
    const majR = (138 + (srcIdx - 2.5) * 12 + (rand() - 0.5) * 18) * scale
    const tubeAngle = rand() * Math.PI * 2
    const tubeR = (star.highDensity ? (15 + rand() * 10) : (6 + rand() * 22)) * scale
    stream[i * 3] = (majR + Math.cos(tubeAngle) * tubeR) * Math.cos(theta)
    stream[i * 3 + 1] = Math.sin(tubeAngle) * tubeR + Math.sin(theta * 2) * 22 * scale
    stream[i * 3 + 2] = (majR + Math.cos(tubeAngle) * tubeR) * Math.sin(theta)

    // Per-star smooth GPU flow metadata
    const localR = Math.hypot(nx - neb.center[0], nz - neb.center[2]) / scale
    meta[i * 4] = (ni / nebCount) * 0.16 + (rand() - 0.5) * 0.08
    meta[i * 4 + 1] = (ni % 2 === 0 ? 1 : -1) * (0.08 + 1.15 / (localR + 18))
    meta[i * 4 + 2] = 0.14 + 2.8 / (rSp / scale + 20)
    meta[i * 4 + 3] = rand() * Math.PI * 2
  }

  return { nebula, spiral, sphere, stream, meta, scale }
}
