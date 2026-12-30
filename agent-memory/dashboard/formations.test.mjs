import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeFormations, FORMATION_NAMES, formationScale, formationWeights } from './formations.mjs'

test('formationWeights forms a smooth cyclic partition of unity across all 4 shapes', () => {
  assert.deepEqual(FORMATION_NAMES, ['nebula', 'spiral', 'sphere', 'stream'])
  for (let i = 0; i < 4; i++) {
    const w = formationWeights(i)
    assert.equal(w.length, 4)
    assert.ok(Math.abs(w[i] - 1) < 1e-9)
    assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-9)
  }
  for (const phase of [0.25, 0.5, 1.37, 2.8, 3.6, 4.5, -0.4]) {
    const w = formationWeights(phase)
    assert.ok(w.every(v => Number.isFinite(v) && v >= 0 && v <= 1))
    assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-6, `sum != 1 at phase ${phase}: ${w}`)
  }
})

test('computeFormations handles empty and single-star sets safely', () => {
  const empty = computeFormations([], [])
  assert.equal(empty.nebula.length, 0)
  assert.equal(empty.spiral.length, 0)
  assert.equal(empty.sphere.length, 0)
  assert.equal(empty.stream.length, 0)

  const single = computeFormations(
    [{ ref: 'opencode:1', source: 'opencode', nebulaIndex: 0, highDensity: true, position: [10, 5, -3], ts: 1000 }],
    [{ center: [10, 5, -3], radius: 30 }],
  )
  for (const name of FORMATION_NAMES) {
    assert.equal(single[name].length, 3)
    assert.ok([...single[name]].every(Number.isFinite))
  }
})

test('computeFormations produces compact deterministic 3D coordinates preserving nebula coherence', () => {
  const nebulae = Array.from({ length: 6 }, (_, i) => ({
    center: [Math.cos(i) * 90, (i - 2.5) * 20, Math.sin(i) * 90],
    radius: 52,
  }))
  const sources = ['opencode', 'dsh', 'workbuddy', 'zcode', 'codex', 'antigravity']
  const stars = Array.from({ length: 180 }, (_, i) => {
    const ni = i % nebulae.length
    const c = nebulae[ni].center
    return {
      ref: `${sources[i % sources.length]}:${i + 1}`,
      source: sources[i % sources.length],
      nebulaIndex: ni,
      highDensity: i % 10 === 0,
      position: [c[0] + (i % 7) * 4 - 12, c[1] + (i % 5) * 3 - 6, c[2] + (i % 9) * 3 - 12],
      ts: 1_700_000_000_000 + i * 60_000,
    }
  })

  const first = computeFormations(stars, nebulae)
  const second = computeFormations(stars, nebulae)
  for (const name of FORMATION_NAMES) {
    assert.deepEqual(first[name], second[name])
    assert.equal(first[name].length, stars.length * 3)
    for (let i = 0; i < stars.length; i++) {
      const x = first[name][i * 3], y = first[name][i * 3 + 1], z = first[name][i * 3 + 2]
      assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))
      const r = Math.hypot(x, y, z)
      assert.ok(r <= 250, `${name} star ${i} out of compact envelope: r=${r}`)
    }
  }
  assert.equal(first.meta.length, stars.length * 4)
  assert.ok([...first.meta].every(Number.isFinite))
  assert.equal(first.scale, 1)
  assert.ok(formationScale(60000) >= 3.4 && formationScale(60000) <= 3.6)
})
