import { computeFormations, FORMATION_NAMES, formationScale, formationWeights } from './formations.mjs'
import { canAutoRotate, randomFrom, sources, starEmphasis } from './graph-data.mjs'
import {
  bokehFragmentShader,
  bokehVertexShader,
  coreGlowFragmentShader,
  coreGlowVertexShader,
  nebulaCloudFragmentShader,
  nebulaCloudVertexShader,
  pointFragmentShader,
  pointVertexShader,
  spaceBackdropFragmentShader,
  spaceBackdropVertexShader,
  starFragmentShader,
  starVertexShader,
  streamFragmentShader,
  streamVertexShader,
} from './gaia-star-shaders.mjs'

const MORPH_CYCLE_SECONDS = 44
const HERO_STREAK_THRESHOLD = 400
const HERO_STREAK_CAP = 320
const STREAMLINE_POINTS = 15
const MAX_STREAMLINES = 64

// Critically-damped silky fluid spring constants (zero buzzing, zero popping, exact return to 0!)
const SPRING_K = 15.0
const SPRING_DAMP = 6.6
const BRUSH_RADIUS = 0.22 // Aspect-corrected NDC (~13% of screen width)
const MAX_DISP = 0.19

function rot2XZ(x, z, a) {
  const c = Math.cos(a)
  const s = Math.sin(a)
  return [x * c - z * s, x * s + z * c]
}

export async function createGraph(host, marker, callbacks = {}) {
  if (!document.createElement('canvas').getContext('webgl2')) return null
  const [THREE, { OrbitControls }] = await Promise.all([
    import('/vendor/three.module.js'),
    import('/vendor/OrbitControls.js'),
  ])

  const renderer = new THREE.WebGLRenderer({ alpha: false, antialias: false, powerPreference: 'high-performance' })
  renderer.setPixelRatio(1)
  renderer.setClearColor(0x03050c, 1)
  host.append(renderer.domElement)

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(48, 1, 2, 24000)
  camera.position.set(160, 115, 420)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.065
  controls.rotateSpeed = 0.56
  controls.zoomSpeed = 0.85
  controls.autoRotateSpeed = 0.20
  controls.minDistance = 24
  controls.maxDistance = 8000

  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let motionEnabled = !reduced.matches
  let morphAuto = !reduced.matches
  let pinnedFormation = null
  let activeNebulaIndex = null
  let phase = 0
  let animTime = 0
  let colorByNebula = true
  let flowEnabled = true
  let labelsVisible = false
  let drawerShift = 0
  let worldScale = 1
  let totalUnitCount = 0

  function screenBlendingProps() {
    return {
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneMinusDstColorFactor,
      blendDst: THREE.OneFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      toneMapped: false,
    }
  }

  // Deep-space radial vignette backdrop
  const bgGeo = new THREE.PlaneGeometry(1, 1)
  const bgMat = new THREE.ShaderMaterial({
    vertexShader: spaceBackdropVertexShader,
    fragmentShader: spaceBackdropFragmentShader,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  })
  const bgMesh = new THREE.Mesh(bgGeo, bgMat)
  bgMesh.frustumCulled = false
  bgMesh.renderOrder = -100
  scene.add(bgMesh)

  // Distant ambient stardust
  const bgDustCount = 280
  const bgDustPos = new Float32Array(bgDustCount * 3)
  const bgDustCol = new Float32Array(bgDustCount * 3)
  const bgRand = randomFrom('deep-space-dust-v1')
  for (let i = 0; i < bgDustCount; i++) {
    const r = 740 + bgRand() * 1450
    const th = bgRand() * Math.PI * 2
    const ph = Math.acos(2 * bgRand() - 1)
    bgDustPos[i * 3] = r * Math.sin(ph) * Math.cos(th)
    bgDustPos[i * 3 + 1] = r * Math.cos(ph)
    bgDustPos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th)
    const lum = 0.14 + bgRand() * 0.20
    bgDustCol[i * 3] = lum * 0.78
    bgDustCol[i * 3 + 1] = lum * 0.86
    bgDustCol[i * 3 + 2] = lum * 1.05
  }
  const bgDustGeo = new THREE.BufferGeometry()
  bgDustGeo.setAttribute('position', new THREE.BufferAttribute(bgDustPos, 3))
  bgDustGeo.setAttribute('color', new THREE.BufferAttribute(bgDustCol, 3))
  const bgDustMat = new THREE.PointsMaterial({
    size: 1.5,
    vertexColors: true,
    transparent: true,
    opacity: 0.40,
    depthWrite: false,
    sizeAttenuation: false,
  })
  const bgDust = new THREE.Points(bgDustGeo, bgDustMat)
  bgDust.renderOrder = -90
  scene.add(bgDust)

  const sharedUniforms = {
    uTime: { value: 0 },
    uPhase: { value: 0 },
    uMorphSpeed: { value: 4 / MORPH_CYCLE_SECONDS },
    uMotionScale: { value: motionEnabled ? 1 : 0 },
    uTrailScale: { value: 1 },
    uColorByNebula: { value: 1 },
    uWorldScale: { value: 1 },
    uDensityGain: { value: 1 },
    uPixelRatio: { value: 1 },
    uActiveNebula: { value: -1 },
    uNebulaWeight: { value: 1 },
    uCoreScale: { value: 185 },
    uCoreOpacity: { value: 0 },
    uViewport: { value: new THREE.Vector2(1, 1) },
    uHoveredIndex: { value: -1 },
    uSelectedIndex: { value: -1 },
  }

  // Analytical Instanced Nebula Clouds (1 draw call!)
  const nebulaCloudMat = new THREE.ShaderMaterial({
    vertexShader: nebulaCloudVertexShader,
    fragmentShader: nebulaCloudFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })
  let nebulaCloudMesh = null

  // Analytical Smooth Spiral Galactic Core Glow
  const coreGeo = new THREE.PlaneGeometry(1, 1)
  const coreMat = new THREE.ShaderMaterial({
    vertexShader: coreGlowVertexShader,
    fragmentShader: coreGlowFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })
  const coreMesh = new THREE.Mesh(coreGeo, coreMat)
  coreMesh.frustumCulled = false
  coreMesh.renderOrder = -35
  scene.add(coreMesh)

  // Celestial sphere armillary rings
  const sphereRings = new THREE.Group()
  sphereRings.renderOrder = -30
  const ringMat = new THREE.LineBasicMaterial({
    color: 0x5c84d6,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  })
  function makeCircleLoop(radius, tiltX, tiltZ) {
    const pts = []
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2
      pts.push(new THREE.Vector3(Math.cos(a) * radius, 0, Math.sin(a) * radius))
    }
    const g = new THREE.BufferGeometry().setFromPoints(pts)
    const loop = new THREE.LineLoop(g, ringMat)
    loop.rotation.set(tiltX, 0, tiltZ)
    return loop
  }
  sphereRings.add(makeCircleLoop(160, 0, 0))
  sphereRings.add(makeCircleLoop(160, Math.PI / 2, 0.35))
  sphereRings.add(makeCircleLoop(160, Math.PI / 2, -0.95))
  scene.add(sphereRings)

  // Graceful 3D Cosmic Silk Streamlines (64 long curves)
  const segPerRibbon = STREAMLINE_POINTS - 1
  const totalStreamVerts = MAX_STREAMLINES * segPerRibbon * 2
  const streamPositions = new Float32Array(totalStreamVerts * 3)
  const streamColors = new Float32Array(totalStreamVerts * 3)
  const streamGeo = new THREE.BufferGeometry()
  const streamPosAttr = new THREE.BufferAttribute(streamPositions, 3)
  streamPosAttr.setUsage(THREE.DynamicDrawUsage)
  const streamColAttr = new THREE.BufferAttribute(streamColors, 3)
  streamColAttr.setUsage(THREE.DynamicDrawUsage)
  streamGeo.setAttribute('position', streamPosAttr)
  streamGeo.setAttribute('color', streamColAttr)
  const streamMat = new THREE.ShaderMaterial({
    vertexShader: streamVertexShader,
    fragmentShader: streamFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })
  const streamLines = new THREE.LineSegments(streamGeo, streamMat)
  streamLines.frustumCulled = false
  streamLines.renderOrder = -12
  scene.add(streamLines)
  let ribbonSeeds = []

  // Selected star evidence / relation filaments
  const relationMat = new THREE.LineBasicMaterial({
    color: 0x99b8ff,
    ...screenBlendingProps(),
    opacity: 0.62,
  })
  const relationLine = new THREE.LineSegments(new THREE.BufferGeometry(), relationMat)
  relationLine.frustumCulled = false
  relationLine.renderOrder = 5
  scene.add(relationLine)

  const bokehMaterial = new THREE.ShaderMaterial({
    vertexShader: bokehVertexShader,
    fragmentShader: bokehFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })

  const heroMaterial = new THREE.ShaderMaterial({
    vertexShader: starVertexShader,
    fragmentShader: starFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })

  const bulkMaterial = new THREE.ShaderMaterial({
    vertexShader: pointVertexShader,
    fragmentShader: pointFragmentShader,
    uniforms: sharedUniforms,
    ...screenBlendingProps(),
  })

  // Optional floating nebula label DOM overlay
  const labelOverlay = document.createElement('div')
  labelOverlay.className = 'nebula-labels'
  labelOverlay.hidden = true
  host.append(labelOverlay)
  let labelEls = []

  // Scene & real damped-spring fluid physics state
  let starList = []
  let starByRef = new Map()
  let nebulaeList = []
  let formationData = null
  let heroIndices = []
  let bokehPoints = null
  let bokehCount = 0
  let bokehFormData = null
  let bokehNebIdx = null
  let bokehMotion = null // vec4: [ox, oy, vx, vy]
  let heroMesh = null
  let bulkPoints = null
  let fullPointGeo = null
  let starMotion = null // vec4: [ox, oy, vx, vy]
  let starInertia = null
  let physicsActive = false

  // Pending mouse velocity accumulator (read & cleared once per animation frame!)
  let lastCursorNdc = null
  let pendingBrush = null // { x, y, vx, vy }

  // Camera follow & fly-to state
  let selectedRef = null
  let lastTrackedPos = null // THREE.Vector3 for live star camera follow!
  let hoveredRef = null
  let hoveredNebulaIdx = null
  let highlightRanks = new Map()
  let relatedRefs = []
  let activeSourceFilter = ''
  let moving = null
  let pointerDownPt = null
  let interacting = false
  let lastInput = -Infinity
  let previousFrame
  let lastPickTime = 0
  const projected = new THREE.Vector3()
  const viewProj = new THREE.Matrix4()
  const tmpTargetVec = new THREE.Vector3()
  const tmpOffsetVec = new THREE.Vector3()
  const overviewDirection = new THREE.Vector3(0.20, 0.28, 1).normalize()

  function resize() {
    const { clientWidth: width, clientHeight: height } = host
    if (!width || !height) return
    renderer.setPixelRatio(1)
    renderer.setSize(width, height)
    sharedUniforms.uPixelRatio.value = 1
    sharedUniforms.uViewport.value.set(width, height)
    camera.aspect = width / height
    updateCameraProjectionOffset()
  }

  function updateCameraProjectionOffset() {
    const { clientWidth: width, clientHeight: height } = host
    if (!width || !height) return
    if (drawerShift > 0.001 && width > 820) {
      camera.setViewOffset(width, height, 155 * drawerShift, 0, width, height)
    } else {
      camera.clearViewOffset()
    }
    camera.updateProjectionMatrix()
  }

  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(host)
  resize()

  // Strictly zero-allocation JS world evaluator matching GLSL evalStarWorld(t, ph)
  const _ptOut = [0, 0, 0]
  function evalWorldInto(form, nebIdxArr, index, out, t = animTime, ph = phase) {
    const i3 = index * 3
    const i4 = index * 4
    const phaseOff = form.meta[i4]
    const swirlSpd = form.meta[i4 + 1]
    const orbitSpd = form.meta[i4 + 2]
    const twPhase = form.meta[i4 + 3]
    const mScale = motionEnabled ? 1 : 0
    const yAmp = Math.sqrt(Math.max(worldScale, 1))

    let pMod = ph % 4
    if (pMod < 0) pMod += 4
    const transWave = Math.sin(Math.PI * (pMod - Math.floor(pMod)))
    let phLocal = (ph + phaseOff * transWave * 1.45 * mScale) % 4
    if (phLocal < 0) phLocal += 4
    const idxA = Math.floor(phLocal) % 4
    const frac = phLocal - Math.floor(phLocal)
    const u = 0.5 - 0.5 * Math.cos(Math.PI * frac)
    const sm = u * u * (3 - 2 * u)
    let w0 = 0, w1 = 0, w2 = 0, w3 = 0
    if (idxA === 0) { w0 = 1 - sm; w1 = sm }
    else if (idxA === 1) { w1 = 1 - sm; w2 = sm }
    else if (idxA === 2) { w2 = 1 - sm; w3 = sm }
    else { w3 = 1 - sm; w0 = sm }

    let x = 0, y = 0, z = 0
    if (w0 > 0.001) {
      const ni = nebIdxArr ? nebIdxArr[index] : starList[index].nebulaIndex
      const neb = nebulaeList[ni] || { center: [0, 0, 0] }
      const cx = neb.center[0], cy = neb.center[1], cz = neb.center[2]
      const rx0 = form.nebula[i3] - cx
      const ry0 = form.nebula[i3 + 1] - cy
      const rz0 = form.nebula[i3 + 2] - cz
      const a = t * swirlSpd * 0.26 * mScale
      const c = Math.cos(a), s = Math.sin(a)
      x += (cx + rx0 * c - rz0 * s) * w0
      y += (cy + ry0 + Math.sin(t * 0.62 + twPhase) * 2.1 * yAmp * mScale) * w0
      z += (cz + rx0 * s + rz0 * c) * w0
    }
    if (w1 > 0.001) {
      const sx0 = form.spiral[i3], sz0 = form.spiral[i3 + 2]
      const a = t * orbitSpd * 0.32 * mScale
      const c = Math.cos(a), s = Math.sin(a)
      x += (sx0 * c - sz0 * s) * w1
      y += (form.spiral[i3 + 1] + Math.cos(t * 0.48 + twPhase) * 1.5 * yAmp * mScale) * w1
      z += (sx0 * s + sz0 * c) * w1
    }
    if (w2 > 0.001) {
      const breath = 1 + 0.024 * Math.sin(t * 0.72 + twPhase) * mScale
      const px0 = form.sphere[i3] * breath, pz0 = form.sphere[i3 + 2] * breath
      const a = t * 0.095 * mScale
      const c = Math.cos(a), s = Math.sin(a)
      x += (px0 * c - pz0 * s) * w2
      y += (form.sphere[i3 + 1] * breath) * w2
      z += (px0 * s + pz0 * c) * w2
    }
    if (w3 > 0.001) {
      const tx0 = form.stream[i3], tz0 = form.stream[i3 + 2]
      const a = t * (0.24 + orbitSpd * 0.34) * mScale
      const c = Math.cos(a), s = Math.sin(a)
      x += (tx0 * c - tz0 * s) * w3
      y += (form.stream[i3 + 1] + Math.sin(t * 0.95 + twPhase) * 2.4 * yAmp * mScale) * w3
      z += (tx0 * s + tz0 * c) * w3
    }

    const maxW = w0 > w1 ? (w0 > w2 ? (w0 > w3 ? w0 : w3) : (w2 > w3 ? w2 : w3)) : (w1 > w2 ? (w1 > w3 ? w1 : w3) : (w2 > w3 ? w2 : w3))
    const trans = 1 - maxW
    if (trans > 0.001) {
      const a = trans * (0.58 + phaseOff * 1.6) * mScale
      const c = Math.cos(a), s = Math.sin(a)
      const nx = x * c - z * s
      const nz = x * s + z * c
      x = nx; z = nz
      y += Math.sin(trans * Math.PI + twPhase) * 6.8 * yAmp * trans * mScale
    }
    out[0] = x; out[1] = y; out[2] = z
  }

  function evalStarWorldJS(index) {
    if (!formationData || index < 0 || index >= starList.length) return [0, 0, 0]
    const out = [0, 0, 0]
    evalWorldInto(formationData, null, index, out)
    return out
  }

  // Real critically-damped fluid wake physics (zero popping, zero circular hole, zero buzzing!)
  function stepFluidPhysics(dt) {
    if (!motionEnabled || (!pendingBrush && !physicsActive)) return
    const aspect = host.clientWidth / Math.max(host.clientHeight, 1)
    const brush = pendingBrush
    pendingBrush = null

    let m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, m12, m13, m14, m15
    if (brush) {
      viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      const m = viewProj.elements
      m0 = m[0]; m1 = m[1]; m2 = m[2]; m3 = m[3]
      m4 = m[4]; m5 = m[5]; m6 = m[6]; m7 = m[7]
      m8 = m[8]; m9 = m[9]; m10 = m[10]; m11 = m[11]
      m12 = m[12]; m13 = m[13]; m14 = m[14]; m15 = m[15]
    }

    const rInv2 = 1 / (BRUSH_RADIUS * BRUSH_RADIUS)
    let stillMoving = false

    // 1. Apply continuous brushstroke velocity impulse + spring integration to crisp stars
    const n = starList.length
    if (n > 0 && starMotion && formationData) {
      const selIdx = selectedRef && starByRef.has(selectedRef) ? starByRef.get(selectedRef).index : -1
      for (let i = 0; i < n; i++) {
        const i4 = i * 4
        let ox = starMotion[i4]
        let oy = starMotion[i4 + 1]
        let vx = starMotion[i4 + 2]
        let vy = starMotion[i4 + 3]

        if (brush && i !== selIdx) {
          evalWorldInto(formationData, null, i, _ptOut)
          const wx = _ptOut[0], wy = _ptOut[1], wz = _ptOut[2]
          const cw = m3 * wx + m7 * wy + m11 * wz + m15
          if (cw > 0.1) {
            const invW = 1 / cw
            const sx = (m0 * wx + m4 * wy + m8 * wz + m12) * invW + ox
            const sy = (m1 * wx + m5 * wy + m9 * wz + m13) * invW + oy
            const dx = (sx - brush.x) * aspect
            const dy = sy - brush.y
            if (Math.abs(dx) < BRUSH_RADIUS && Math.abs(dy) < BRUSH_RADIUS) {
              const d2 = dx * dx + dy * dy
              if (d2 < BRUSH_RADIUS * BRUSH_RADIUS) {
                const fall = 1 - d2 * rInv2
                const w = fall * fall * starInertia[i]
                // Pure aerodynamic drag along cursor velocity + gentle hydrodynamic wake parting (NO circular hole!)
                const cross = dx * brush.vy - dy * brush.vx
                const curl = cross >= 0 ? 1 : -1
                vx += (brush.vx * 0.62 + brush.vy * curl * 0.16) * w / aspect
                vy += (brush.vy * 0.62 - brush.vx * curl * 0.16) * w
              }
            }
          }
        }

        if (ox !== 0 || oy !== 0 || vx !== 0 || vy !== 0) {
          vx += (-SPRING_K * ox - SPRING_DAMP * vx) * dt
          vy += (-SPRING_K * oy - SPRING_DAMP * vy) * dt
          ox += vx * dt
          oy += vy * dt

          const mag2 = ox * ox * aspect * aspect + oy * oy
          if (mag2 > MAX_DISP * MAX_DISP) {
            const s = MAX_DISP / Math.sqrt(mag2)
            ox *= s; oy *= s
            vx *= 0.65; vy *= 0.65
          }
          if (Math.abs(ox) < 0.00008 && Math.abs(oy) < 0.00008 && Math.abs(vx) < 0.0004 && Math.abs(vy) < 0.0004) {
            ox = 0; oy = 0; vx = 0; vy = 0
          } else {
            stillMoving = true
          }
          starMotion[i4] = ox
          starMotion[i4 + 1] = oy
          starMotion[i4 + 2] = vx
          starMotion[i4 + 3] = vy
        }
      }

      const fullMotAttr = fullPointGeo?.getAttribute('starMotion')
      if (fullMotAttr) fullMotAttr.needsUpdate = true

      if (heroMesh) {
        const hMot = heroMesh.geometry.getAttribute('starMotion')
        if (heroIndices.length === n) {
          hMot.needsUpdate = true
        } else {
          for (let hi = 0; hi < heroIndices.length; hi++) {
            const si4 = heroIndices[hi] * 4
            const hi4 = hi * 4
            hMot.array[hi4] = starMotion[si4]
            hMot.array[hi4 + 1] = starMotion[si4 + 1]
            hMot.array[hi4 + 2] = starMotion[si4 + 2]
            hMot.array[hi4 + 3] = starMotion[si4 + 3]
          }
          hMot.needsUpdate = true
        }
      }
    }

    // 2. Apply same silky fluid drift to the ~480 soft bokeh orbs
    if (bokehCount > 0 && bokehMotion && bokehFormData) {
      for (let i = 0; i < bokehCount; i++) {
        const i4 = i * 4
        let ox = bokehMotion[i4]
        let oy = bokehMotion[i4 + 1]
        let vx = bokehMotion[i4 + 2]
        let vy = bokehMotion[i4 + 3]

        if (brush) {
          evalWorldInto(bokehFormData, bokehNebIdx, i, _ptOut)
          const wx = _ptOut[0], wy = _ptOut[1], wz = _ptOut[2]
          const cw = m3 * wx + m7 * wy + m11 * wz + m15
          if (cw > 0.1) {
            const invW = 1 / cw
            const sx = (m0 * wx + m4 * wy + m8 * wz + m12) * invW + ox
            const sy = (m1 * wx + m5 * wy + m9 * wz + m13) * invW + oy
            const dx = (sx - brush.x) * aspect
            const dy = sy - brush.y
            if (Math.abs(dx) < BRUSH_RADIUS * 1.2 && Math.abs(dy) < BRUSH_RADIUS * 1.2) {
              const d2 = dx * dx + dy * dy
              const br2 = (BRUSH_RADIUS * 1.2) * (BRUSH_RADIUS * 1.2)
              if (d2 < br2) {
                const fall = 1 - d2 / br2
                const w = fall * fall * 0.42
                vx += (brush.vx * w) / aspect
                vy += brush.vy * w
              }
            }
          }
        }

        if (ox !== 0 || oy !== 0 || vx !== 0 || vy !== 0) {
          vx += (-SPRING_K * 0.72 * ox - SPRING_DAMP * 0.85 * vx) * dt
          vy += (-SPRING_K * 0.72 * oy - SPRING_DAMP * 0.85 * vy) * dt
          ox += vx * dt
          oy += vy * dt
          if (Math.abs(ox) < 0.0001 && Math.abs(oy) < 0.0001 && Math.abs(vx) < 0.0005 && Math.abs(vy) < 0.0005) {
            ox = 0; oy = 0; vx = 0; vy = 0
          } else {
            stillMoving = true
          }
          bokehMotion[i4] = ox
          bokehMotion[i4 + 1] = oy
          bokehMotion[i4 + 2] = vx
          bokehMotion[i4 + 3] = vy
        }
      }
      const bkAttr = bokehPoints?.geometry.getAttribute('starMotion')
      if (bkAttr) bkAttr.needsUpdate = true
    }

    physicsActive = stillMoving
  }

  function rebuildNebulaClouds() {
    if (nebulaCloudMesh) {
      scene.remove(nebulaCloudMesh)
      nebulaCloudMesh.geometry.dispose()
      nebulaCloudMesh = null
    }
    labelOverlay.replaceChildren()
    labelEls = []

    const k = nebulaeList.length
    if (!k) return

    const plane = new THREE.PlaneGeometry(1, 1)
    const geo = new THREE.InstancedBufferGeometry().copy(plane)
    plane.dispose()
    geo.instanceCount = k

    const centers = new Float32Array(k * 3)
    const colA = new Float32Array(k * 3)
    const colB = new Float32Array(k * 3)
    const params = new Float32Array(k * 4)

    nebulaeList.forEach((neb, idx) => {
      const rand = randomFrom(`${neb.id}:proc-cloud`)
      centers[idx * 3] = neb.center[0]
      centers[idx * 3 + 1] = neb.center[1]
      centers[idx * 3 + 2] = neb.center[2]
      const rgb1 = neb.rgb1 || [48, 118, 185]
      const rgb2 = neb.rgb2 || [32, 62, 142]
      colA[idx * 3] = rgb1[0] / 255
      colA[idx * 3 + 1] = rgb1[1] / 255
      colA[idx * 3 + 2] = rgb1[2] / 255
      colB[idx * 3] = rgb2[0] / 255
      colB[idx * 3 + 1] = rgb2[1] / 255
      colB[idx * 3 + 2] = rgb2[2] / 255
      params[idx * 4] = Math.max(38, neb.radius || 46)
      params[idx * 4 + 1] = rand()
      params[idx * 4 + 2] = (idx % 2 === 0 ? 1 : -1) * (0.012 + rand() * 0.014)
      params[idx * 4 + 3] = idx

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'nebula-tag'
      btn.style.setProperty('--neb-color', neb.color || '#6ba8f2')
      const titleSpan = document.createElement('span')
      titleSpan.className = 'nebula-tag-name'
      titleSpan.textContent = neb.name
      const countSpan = document.createElement('span')
      countSpan.className = 'nebula-tag-count'
      countSpan.textContent = `${neb.count}`
      btn.append(titleSpan, countSpan)
      btn.addEventListener('click', () => callbacks.onEnterRegion?.(idx))
      labelOverlay.append(btn)
      labelEls.push({ el: btn, neb, idx })
    })

    geo.setAttribute('cloudCenter', new THREE.InstancedBufferAttribute(centers, 3))
    geo.setAttribute('cloudColorA', new THREE.InstancedBufferAttribute(colA, 3))
    geo.setAttribute('cloudColorB', new THREE.InstancedBufferAttribute(colB, 3))
    geo.setAttribute('cloudParams', new THREE.InstancedBufferAttribute(params, 4))

    nebulaCloudMesh = new THREE.Mesh(geo, nebulaCloudMat)
    nebulaCloudMesh.frustumCulled = false
    nebulaCloudMesh.renderOrder = -40
    scene.add(nebulaCloudMesh)
  }

  function rebuildBokehField() {
    if (bokehPoints) {
      scene.remove(bokehPoints)
      bokehPoints.geometry.dispose()
      bokehPoints = null
    }
    bokehCount = 0
    bokehFormData = null
    bokehNebIdx = null
    bokehMotion = null
    if (!nebulaeList.length) return

    const syntheticStars = []
    const bokehInfos = []
    const bokehColors = []
    const k = nebulaeList.length
    const budgetTotal = Math.min(480, Math.max(140, k * 24))

    for (let ni = 0; ni < k; ni++) {
      const neb = nebulaeList[ni]
      const rand = randomFrom(`bokeh:${neb.id}:${ni}`)
      const perNeb = Math.max(14, Math.min(34, Math.round((budgetTotal / k) * (0.78 + 0.44 * Math.min(1, Math.log10((neb.count || 10) + 1) / 3.8)))))
      const radius = neb.radius || 48 * worldScale
      const [cx, cy, cz] = neb.center || [0, 0, 0]
      const rgb1 = neb.rgb1 || [78, 167, 232]
      const rgb2 = neb.rgb2 || [108, 68, 186]

      for (let m = 0; m < perNeb; m++) {
        const spread = 0.16 + Math.pow(rand(), 0.62) * 0.94
        const a1 = rand() * Math.PI * 2
        const a2 = Math.acos(2 * rand() - 1)
        const r = spread * radius * 0.92
        const px = cx + r * Math.sin(a2) * Math.cos(a1)
        const py = cy + r * Math.cos(a2) * 0.72
        const pz = cz + r * Math.sin(a2) * Math.sin(a1)

        syntheticStars.push({
          ref: `bk:${ni}:${m}`,
          source: 'opencode',
          nebulaIndex: ni,
          highDensity: m % 5 === 0,
          position: [px, py, pz],
          ts: ni * 1000 + m,
        })

        const cmix = rand()
        bokehColors.push(
          Math.min(1, ((rgb1[0] * (1 - cmix) + rgb2[0] * cmix) / 255) * 1.42),
          Math.min(1, ((rgb1[1] * (1 - cmix) + rgb2[1] * cmix) / 255) * 1.42),
          Math.min(1, ((rgb1[2] * (1 - cmix) + rgb2[2] * cmix) / 255) * 1.52),
        )
        const softSeed = rand()
        bokehInfos.push(14 + softSeed * 18, ni, softSeed)
      }
    }

    bokehFormData = computeFormations(syntheticStars, nebulaeList, totalUnitCount)
    bokehCount = syntheticStars.length
    bokehNebIdx = new Int32Array(syntheticStars.map(s => s.nebulaIndex))
    bokehMotion = new Float32Array(bokehCount * 4)

    const bkCenters = new Float32Array(bokehCount * 3)
    const bkStyles = new Float32Array(bokehCount * 3)
    for (let i = 0; i < bokehCount; i++) {
      const c = nebulaeList[bokehNebIdx[i]]?.center || [0, 0, 0]
      bkCenters[i * 3] = c[0]
      bkCenters[i * 3 + 1] = c[1]
      bkCenters[i * 3 + 2] = c[2]
      bkStyles[i * 3] = 8
      bkStyles[i * 3 + 1] = 0
      bkStyles[i * 3 + 2] = -9
    }

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(bokehFormData.nebula, 3))
    geo.setAttribute('posNebula', new THREE.BufferAttribute(bokehFormData.nebula, 3))
    geo.setAttribute('posSpiral', new THREE.BufferAttribute(bokehFormData.spiral, 3))
    geo.setAttribute('posSphere', new THREE.BufferAttribute(bokehFormData.sphere, 3))
    geo.setAttribute('posStream', new THREE.BufferAttribute(bokehFormData.stream, 3))
    geo.setAttribute('nebulaCenter', new THREE.BufferAttribute(bkCenters, 3))
    geo.setAttribute('starMeta', new THREE.BufferAttribute(bokehFormData.meta, 4))
    const bkMotAttr = new THREE.BufferAttribute(bokehMotion, 4)
    bkMotAttr.setUsage(THREE.DynamicDrawUsage)
    geo.setAttribute('starMotion', bkMotAttr)
    geo.setAttribute('starStyle', new THREE.BufferAttribute(bkStyles, 3))
    geo.setAttribute('emphasis', new THREE.BufferAttribute(new Float32Array(bokehCount).fill(1), 1))
    geo.setAttribute('bokehColor', new THREE.BufferAttribute(new Float32Array(bokehColors), 3))
    geo.setAttribute('bokehInfo', new THREE.BufferAttribute(new Float32Array(bokehInfos), 3))

    bokehPoints = new THREE.Points(geo, bokehMaterial)
    bokehPoints.frustumCulled = false
    bokehPoints.renderOrder = -22
    scene.add(bokehPoints)
  }

  function buildRibbonSeeds() {
    ribbonSeeds = []
    if (!nebulaeList.length) return
    const rand = randomFrom('cosmic-streamlines-v6')
    const targetCount = activeNebulaIndex !== null ? 44 : Math.min(MAX_STREAMLINES, Math.max(36, nebulaeList.length * 4))
    const nebCount = nebulaeList.length
    const arms = nebCount >= 6 ? 3 : 2
    const sc = worldScale
    for (let i = 0; i < targetCount; i++) {
      const ni = activeNebulaIndex !== null ? activeNebulaIndex : (i % nebCount)
      const neb = nebulaeList[ni] || { center: [0, 0, 0], radius: 48 * sc, rgb1: [78, 167, 232], rgb2: [108, 68, 186] }
      const arm = ni % arms
      const rNorm = 0.14 + Math.pow(rand(), 0.72) * 0.86
      const rSp = (18 + rNorm * 192) * sc
      const angSp = (arm / arms) * Math.PI * 2 + rNorm * 4.2 + (rand() - 0.5) * 0.7
      const rNeb = 14 + rand() * Math.max(26, (neb.radius || 44 * sc) * 0.96)
      const angNeb = rand() * Math.PI * 2
      const yNeb = (rand() - 0.5) * Math.max(16, (neb.radius || 44 * sc) * 0.62)
      const sphAz = rand() * Math.PI * 2
      const sphEl = (rand() - 0.5) * 2.1
      const sphR = (146 + (rand() - 0.5) * 26) * sc
      const stMaj = (126 + rand() * 34) * sc
      const stTh = rand() * Math.PI * 2
      const stTube = (rand() - 0.5) * 22 * sc
      const speed = 0.48 + rand() * 0.68
      const colMix = rand()
      const rC = (neb.rgb1[0] * (1 - colMix) + neb.rgb2[0] * colMix) / 255
      const gC = (neb.rgb1[1] * (1 - colMix) + neb.rgb2[1] * colMix) / 255
      const bC = (neb.rgb1[2] * (1 - colMix) + neb.rgb2[2] * colMix) / 255
      ribbonSeeds.push({
        cx: neb.center[0], cy: neb.center[1], cz: neb.center[2],
        rNeb, angNeb, yNeb,
        rSp, angSp, ySp: (rand() - 0.5) * 18 * Math.sqrt(sc),
        sphAz, sphEl, sphR,
        stMaj, stTh, stTube,
        dir: ni % 2 === 0 ? 1 : -1,
        speed,
        nebAngular: (0.28 + (10 * sc) / (rNeb + 18 * sc)) * speed,
        spiAngular: (0.24 + (14 * sc) / (rSp + 24 * sc)) * speed,
        color: [Math.min(1, rC * 1.24), Math.min(1, gC * 1.24), Math.min(1, bC * 1.34)],
      })
    }
  }

  function evalRibbonPointFast(seed, t, w, trans, sc) {
    let x = 0, y = 0, z = 0
    if (w[0] > 0.001) {
      const aN = seed.angNeb + t * seed.dir * seed.nebAngular
      x += (seed.cx + Math.cos(aN) * seed.rNeb) * w[0]
      y += (seed.cy + seed.yNeb + Math.sin(aN * 2) * 4 * sc) * w[0]
      z += (seed.cz + Math.sin(aN) * seed.rNeb) * w[0]
    }
    if (w[1] > 0.001) {
      const aSp = seed.angSp + t * seed.spiAngular
      x += Math.cos(aSp) * seed.rSp * w[1]
      y += (seed.ySp + Math.sin(aSp * 2) * 3 * sc) * w[1]
      z += Math.sin(aSp) * seed.rSp * w[1]
    }
    if (w[2] > 0.001) {
      const az = seed.sphAz + t * 0.34 * seed.speed * seed.dir
      const el = seed.sphEl + Math.sin(az) * 0.16
      const cosEl = Math.cos(el) * seed.sphR
      x += cosEl * Math.cos(az) * w[2]
      y += Math.sin(el) * seed.sphR * w[2]
      z += cosEl * Math.sin(az) * w[2]
    }
    if (w[3] > 0.001) {
      const th = seed.stTh + t * 0.58 * seed.speed
      const rr = seed.stMaj + Math.cos(th * 3) * 6 * sc
      x += rr * Math.cos(th) * w[3]
      y += (seed.stTube + Math.sin(th * 2) * 20 * sc) * w[3]
      z += rr * Math.sin(th) * w[3]
    }
    if (trans > 0.001) {
      ;[x, z] = rot2XZ(x, z, trans * 0.55)
    }
    return [x, y, z]
  }

  const stepFades = Array.from({ length: STREAMLINE_POINTS }, (_, s) => Math.pow(1 - s / segPerRibbon, 1.45) * 0.68)

  function updateStreamlines() {
    streamLines.visible = flowEnabled && ribbonSeeds.length > 0
    if (!streamLines.visible) return
    const stepDt = 0.125
    const phaseStep = morphAuto && !selectedRef && activeNebulaIndex === null ? (4 / MORPH_CYCLE_SECONDS) * stepDt : 0
    const stepW = new Array(STREAMLINE_POINTS)
    const stepTrans = new Float32Array(STREAMLINE_POINTS)
    for (let s = 0; s < STREAMLINE_POINTS; s++) {
      const w = formationWeights(phase - s * phaseStep)
      stepW[s] = w
      stepTrans[s] = 1 - Math.max(w[0], w[1], w[2], w[3])
    }

    let vIdx = 0
    const sc = worldScale
    for (let i = 0; i < ribbonSeeds.length; i++) {
      const seed = ribbonSeeds[i]
      const [rC, gC, bC] = seed.color
      let prev = evalRibbonPointFast(seed, animTime, stepW[0], stepTrans[0], sc)
      for (let s = 1; s < STREAMLINE_POINTS; s++) {
        const cur = evalRibbonPointFast(seed, animTime - s * stepDt, stepW[s], stepTrans[s], sc)
        const f0 = stepFades[s - 1]
        const f1 = stepFades[s]
        const pOff = vIdx * 3
        streamPositions[pOff] = prev[0]
        streamPositions[pOff + 1] = prev[1]
        streamPositions[pOff + 2] = prev[2]
        streamPositions[pOff + 3] = cur[0]
        streamPositions[pOff + 4] = cur[1]
        streamPositions[pOff + 5] = cur[2]

        streamColors[pOff] = rC * f0
        streamColors[pOff + 1] = gC * f0
        streamColors[pOff + 2] = bC * f0
        streamColors[pOff + 3] = rC * f1
        streamColors[pOff + 4] = gC * f1
        streamColors[pOff + 5] = bC * f1

        vIdx += 2
        prev = cur
      }
    }
    streamGeo.setDrawRange(0, vIdx)
    streamPosAttr.needsUpdate = true
    streamColAttr.needsUpdate = true
  }

  function updateRelations() {
    const coords = []
    if (selectedRef && starByRef.has(selectedRef) && relatedRefs.length) {
      const origin = evalStarWorldJS(starByRef.get(selectedRef).index)
      for (const ref of relatedRefs) {
        const target = starByRef.get(ref)
        if (!target) continue
        const pt = evalStarWorldJS(target.index)
        coords.push(origin[0], origin[1], origin[2], pt[0], pt[1], pt[2])
      }
    }
    relationLine.geometry.dispose()
    relationLine.geometry = new THREE.BufferGeometry()
    if (coords.length) {
      relationLine.geometry.setAttribute('position', new THREE.Float32BufferAttribute(coords, 3))
    }
  }

  function restyle() {
    if (!fullPointGeo && !heroMesh) return
    const center = starByRef.get(selectedRef)?.position ?? starByRef.get(highlightRanks.keys().next().value)?.position
    const neighborSet = new Set(relatedRefs)
    const style = { selected: selectedRef, center, ranks: highlightRanks, neighbors: neighborSet }

    const fullEm = fullPointGeo?.getAttribute('emphasis')
    const heroEm = heroMesh?.geometry.getAttribute('emphasis')
    const hasFilter = Boolean(activeSourceFilter)
    const hasFocusStyle = Boolean(selectedRef || highlightRanks.size || hasFilter)

    if (fullEm) {
      if (!hasFocusStyle) {
        fullEm.array.fill(1)
      } else {
        for (let i = 0; i < starList.length; i++) {
          const star = starList[i]
          let em = starEmphasis(star.ref, star.position, style)
          if (hasFilter && star.source !== activeSourceFilter) {
            em = Math.min(em, star.ref === selectedRef ? 2.2 : 0.08)
          }
          fullEm.array[i] = em
        }
      }
      fullEm.needsUpdate = true
    }

    if (heroEm) {
      for (let hi = 0; hi < heroIndices.length; hi++) {
        const idx = heroIndices[hi]
        heroEm.array[hi] = fullEm ? fullEm.array[idx] : 1
      }
      heroEm.needsUpdate = true
    }

    sharedUniforms.uSelectedIndex.value = selectedRef && starByRef.has(selectedRef) ? starByRef.get(selectedRef).index : -1
    updateRelations()
  }

  function selectHeroIndices(n) {
    if (n <= HERO_STREAK_THRESHOLD) {
      return Array.from({ length: n }, (_, i) => i)
    }
    const chosen = new Uint8Array(n)
    const out = []
    for (let i = 0; i < n; i++) {
      if (starList[i].saved) { chosen[i] = 1; out.push(i) }
    }
    const highList = []
    for (let i = 0; i < n; i++) {
      if (!chosen[i] && starList[i].highDensity) highList.push(i)
    }
    const highBudget = Math.max(0, HERO_STREAK_CAP - out.length)
    const highStep = highList.length > highBudget ? highList.length / highBudget : 1
    for (let p = 0; p < highList.length && out.length < HERO_STREAK_CAP; p += highStep) {
      const idx = highList[Math.floor(p)]
      if (!chosen[idx]) { chosen[idx] = 1; out.push(idx) }
    }
    if (out.length < HERO_STREAK_CAP) {
      const rem = HERO_STREAK_CAP - out.length
      const step = Math.max(1, n / rem)
      for (let p = 0; p < n && out.length < HERO_STREAK_CAP; p += step) {
        const idx = Math.floor(p)
        if (!chosen[idx]) { chosen[idx] = 1; out.push(idx) }
      }
    }
    return out
  }

  function disposeStarObjects() {
    if (heroMesh) {
      scene.remove(heroMesh)
      heroMesh.geometry.dispose()
      heroMesh = null
    }
    if (bulkPoints) {
      scene.remove(bulkPoints)
      bulkPoints.geometry.dispose()
      bulkPoints = null
    }
    if (fullPointGeo) {
      fullPointGeo.dispose()
      fullPointGeo = null
    }
  }

  function setAtlas({ stars = [], nebulae = [], activeNebula = null, totalUnits = 0 }) {
    const nebulaeChanged = nebulae.length !== nebulaeList.length
      || nebulae.some((n, i) => n.id !== nebulaeList[i]?.id || n.count !== nebulaeList[i]?.count)
    const regionChanged = activeNebula !== activeNebulaIndex

    nebulaeList = nebulae
    activeNebulaIndex = activeNebula
    sharedUniforms.uActiveNebula.value = activeNebulaIndex === null ? -1 : activeNebulaIndex

    starList = stars.map((tuple, index) => {
      const [ref, source, nebulaIndex, flags, x, y, z, ts, title] = tuple
      return {
        ref,
        source,
        nebulaIndex: Math.max(0, Math.min(Math.max(0, nebulae.length - 1), nebulaIndex || 0)),
        flags: flags || 0,
        highDensity: Boolean((flags || 0) & 1),
        saved: Boolean((flags || 0) & 2),
        standalone: Boolean((flags || 0) & 4),
        position: [x, y, z],
        ts: ts || 0,
        title: title || ref,
        index,
      }
    })
    starByRef = new Map(starList.map(s => [s.ref, s]))
    if (selectedRef && !starByRef.has(selectedRef)) {
      selectedRef = null
      lastTrackedPos = null
    }
    if (hoveredRef && !starByRef.has(hoveredRef)) setHover(null)

    const n = starList.length
    totalUnitCount = totalUnits || nebulaeList.reduce((s, item) => s + (item.count || 0), 0) || n
    formationData = computeFormations(starList, nebulaeList, totalUnitCount)
    worldScale = formationData.scale || formationScale(totalUnitCount)

    sharedUniforms.uWorldScale.value = worldScale
    sharedUniforms.uDensityGain.value = n > 3000 ? Math.max(0.62, Math.pow(3000 / n, 0.18)) : 1.0
    sharedUniforms.uCoreScale.value = 185 * worldScale
    sphereRings.scale.setScalar(worldScale)
    bgDust.scale.setScalar(worldScale)
    controls.maxDistance = Math.max(3600, 2600 * worldScale)

    disposeStarObjects()
    starMotion = new Float32Array(n * 4)
    starInertia = new Float32Array(n)
    physicsActive = false

    if (n > 0) {
      const nebulaCenters = new Float32Array(n * 3)
      const starColors = new Float32Array(n * 3)
      const nebulaColors = new Float32Array(n * 3)
      const starStyles = new Float32Array(n * 3) // [size, flags, index]
      const emphasisArr = new Float32Array(n).fill(1)
      const tmpColor = new THREE.Color()

      for (let i = 0; i < n; i++) {
        const star = starList[i]
        const neb = nebulaeList[star.nebulaIndex] || { center: [0, 0, 0], color: '#6ba8f2' }
        nebulaCenters[i * 3] = neb.center[0]
        nebulaCenters[i * 3 + 1] = neb.center[1]
        nebulaCenters[i * 3 + 2] = neb.center[2]

        tmpColor.set(sources[star.source]?.color ?? '#9bb8e8')
        starColors[i * 3] = tmpColor.r
        starColors[i * 3 + 1] = tmpColor.g
        starColors[i * 3 + 2] = tmpColor.b

        tmpColor.set(neb.color ?? '#6ba8f2')
        const rJitter = randomFrom(star.ref)
        const lumMul = star.highDensity ? (1.16 + rJitter() * 0.14) : (0.78 + rJitter() * 0.34)
        nebulaColors[i * 3] = Math.min(1, tmpColor.r * lumMul)
        nebulaColors[i * 3 + 1] = Math.min(1, tmpColor.g * lumMul)
        nebulaColors[i * 3 + 2] = Math.min(1, tmpColor.b * lumMul)

        const rSize = rJitter()
        starStyles[i * 3] = star.highDensity
          ? (5.8 + 3.8 * Math.pow(rSize, 1.5))
          : (2.4 + 3.2 * Math.pow(rSize, 2.2))
        starStyles[i * 3 + 1] = (star.highDensity || star.saved) ? 1 : 0
        starStyles[i * 3 + 2] = i
        starInertia[i] = 0.65 + rJitter() * 0.72
      }

      fullPointGeo = new THREE.BufferGeometry()
      fullPointGeo.setAttribute('position', new THREE.BufferAttribute(formationData.nebula, 3))
      fullPointGeo.setAttribute('posNebula', new THREE.BufferAttribute(formationData.nebula, 3))
      fullPointGeo.setAttribute('posSpiral', new THREE.BufferAttribute(formationData.spiral, 3))
      fullPointGeo.setAttribute('posSphere', new THREE.BufferAttribute(formationData.sphere, 3))
      fullPointGeo.setAttribute('posStream', new THREE.BufferAttribute(formationData.stream, 3))
      fullPointGeo.setAttribute('nebulaCenter', new THREE.BufferAttribute(nebulaCenters, 3))
      fullPointGeo.setAttribute('starMeta', new THREE.BufferAttribute(formationData.meta, 4))
      const fullMotAttr = new THREE.BufferAttribute(starMotion, 4)
      fullMotAttr.setUsage(THREE.DynamicDrawUsage)
      fullPointGeo.setAttribute('starMotion', fullMotAttr)
      fullPointGeo.setAttribute('starStyle', new THREE.BufferAttribute(starStyles, 3))
      fullPointGeo.setAttribute('starColor', new THREE.BufferAttribute(starColors, 3))
      fullPointGeo.setAttribute('nebulaColor', new THREE.BufferAttribute(nebulaColors, 3))
      fullPointGeo.setAttribute('emphasis', new THREE.BufferAttribute(emphasisArr, 1))

      heroIndices = selectHeroIndices(n)
      const hCount = heroIndices.length
      const plane = new THREE.PlaneGeometry(1, 1)
      const heroGeo = new THREE.InstancedBufferGeometry().copy(plane)
      plane.dispose()
      // Strip unused PlaneGeometry normal & uv so heroGeo uses strictly 12 attributes (<= 16 WebGL2 limit!)
      heroGeo.deleteAttribute('normal')
      heroGeo.deleteAttribute('uv')
      heroGeo.instanceCount = hCount

      if (hCount === n) {
        heroGeo.setAttribute('posNebula', new THREE.InstancedBufferAttribute(formationData.nebula, 3))
        heroGeo.setAttribute('posSpiral', new THREE.InstancedBufferAttribute(formationData.spiral, 3))
        heroGeo.setAttribute('posSphere', new THREE.InstancedBufferAttribute(formationData.sphere, 3))
        heroGeo.setAttribute('posStream', new THREE.InstancedBufferAttribute(formationData.stream, 3))
        heroGeo.setAttribute('nebulaCenter', new THREE.InstancedBufferAttribute(nebulaCenters, 3))
        heroGeo.setAttribute('starMeta', new THREE.InstancedBufferAttribute(formationData.meta, 4))
        const hMotAttr = new THREE.InstancedBufferAttribute(starMotion, 4)
        hMotAttr.setUsage(THREE.DynamicDrawUsage)
        heroGeo.setAttribute('starMotion', hMotAttr)
        heroGeo.setAttribute('starStyle', new THREE.InstancedBufferAttribute(starStyles, 3))
        heroGeo.setAttribute('starColor', new THREE.InstancedBufferAttribute(starColors, 3))
        heroGeo.setAttribute('nebulaColor', new THREE.InstancedBufferAttribute(nebulaColors, 3))
        heroGeo.setAttribute('emphasis', new THREE.InstancedBufferAttribute(new Float32Array(n).fill(1), 1))
      } else {
        const hNeb = new Float32Array(hCount * 3)
        const hSpi = new Float32Array(hCount * 3)
        const hSph = new Float32Array(hCount * 3)
        const hStr = new Float32Array(hCount * 3)
        const hCen = new Float32Array(hCount * 3)
        const hMeta = new Float32Array(hCount * 4)
        const hCol = new Float32Array(hCount * 3)
        const hNCol = new Float32Array(hCount * 3)
        const hSty = new Float32Array(hCount * 3)
        const isHero = new Uint8Array(n)

        for (let hi = 0; hi < hCount; hi++) {
          const si = heroIndices[hi]
          isHero[si] = 1
          const hi3 = hi * 3, si3 = si * 3
          const hi4 = hi * 4, si4 = si * 4
          hNeb[hi3] = formationData.nebula[si3]; hNeb[hi3 + 1] = formationData.nebula[si3 + 1]; hNeb[hi3 + 2] = formationData.nebula[si3 + 2]
          hSpi[hi3] = formationData.spiral[si3]; hSpi[hi3 + 1] = formationData.spiral[si3 + 1]; hSpi[hi3 + 2] = formationData.spiral[si3 + 2]
          hSph[hi3] = formationData.sphere[si3]; hSph[hi3 + 1] = formationData.sphere[si3 + 1]; hSph[hi3 + 2] = formationData.sphere[si3 + 2]
          hStr[hi3] = formationData.stream[si3]; hStr[hi3 + 1] = formationData.stream[si3 + 1]; hStr[hi3 + 2] = formationData.stream[si3 + 2]
          hCen[hi3] = nebulaCenters[si3]; hCen[hi3 + 1] = nebulaCenters[si3 + 1]; hCen[hi3 + 2] = nebulaCenters[si3 + 2]
          hMeta[hi4] = formationData.meta[si4]; hMeta[hi4 + 1] = formationData.meta[si4 + 1]; hMeta[hi4 + 2] = formationData.meta[si4 + 2]; hMeta[hi4 + 3] = formationData.meta[si4 + 3]
          hCol[hi3] = starColors[si3]; hCol[hi3 + 1] = starColors[si3 + 1]; hCol[hi3 + 2] = starColors[si3 + 2]
          hNCol[hi3] = nebulaColors[si3]; hNCol[hi3 + 1] = nebulaColors[si3 + 1]; hNCol[hi3 + 2] = nebulaColors[si3 + 2]
          hSty[hi3] = starStyles[si3]; hSty[hi3 + 1] = starStyles[si3 + 1]; hSty[hi3 + 2] = starStyles[si3 + 2]
        }

        heroGeo.setAttribute('posNebula', new THREE.InstancedBufferAttribute(hNeb, 3))
        heroGeo.setAttribute('posSpiral', new THREE.InstancedBufferAttribute(hSpi, 3))
        heroGeo.setAttribute('posSphere', new THREE.InstancedBufferAttribute(hSph, 3))
        heroGeo.setAttribute('posStream', new THREE.InstancedBufferAttribute(hStr, 3))
        heroGeo.setAttribute('nebulaCenter', new THREE.InstancedBufferAttribute(hCen, 3))
        heroGeo.setAttribute('starMeta', new THREE.InstancedBufferAttribute(hMeta, 4))
        const hMotAttr = new THREE.InstancedBufferAttribute(new Float32Array(hCount * 4), 4)
        hMotAttr.setUsage(THREE.DynamicDrawUsage)
        heroGeo.setAttribute('starMotion', hMotAttr)
        heroGeo.setAttribute('starStyle', new THREE.InstancedBufferAttribute(hSty, 3))
        heroGeo.setAttribute('starColor', new THREE.InstancedBufferAttribute(hCol, 3))
        heroGeo.setAttribute('nebulaColor', new THREE.InstancedBufferAttribute(hNCol, 3))
        heroGeo.setAttribute('emphasis', new THREE.InstancedBufferAttribute(new Float32Array(hCount).fill(1), 1))

        const bulkIndices = new Uint32Array(n - hCount)
        let bp = 0
        for (let i = 0; i < n; i++) {
          if (!isHero[i]) bulkIndices[bp++] = i
        }
        const bulkGeo = new THREE.BufferGeometry()
        for (const [attrName, attr] of Object.entries(fullPointGeo.attributes)) {
          bulkGeo.setAttribute(attrName, attr)
        }
        bulkGeo.setIndex(new THREE.BufferAttribute(bulkIndices, 1))
        bulkPoints = new THREE.Points(bulkGeo, bulkMaterial)
        bulkPoints.frustumCulled = false
        bulkPoints.renderOrder = -2
        scene.add(bulkPoints)
      }

      heroMesh = new THREE.Mesh(heroGeo, heroMaterial)
      heroMesh.frustumCulled = false
      heroMesh.renderOrder = 0
      scene.add(heroMesh)
    }

    if (nebulaeChanged || !bokehPoints) {
      rebuildNebulaClouds()
      rebuildBokehField()
    }
    if (nebulaeChanged || regionChanged || !ribbonSeeds.length) {
      buildRibbonSeeds()
    }
    restyle()
  }

  function moveCamera(target, destination, animate = true, trackRef = null) {
    if (!animate || reduced.matches) {
      moving = null
      camera.position.copy(destination)
      controls.target.copy(target)
      controls.update()
      if (trackRef) lastTrackedPos = target.clone()
      return
    }
    moving = {
      startTime: performance.now(),
      duration: 760,
      startTarget: controls.target.clone(),
      startOffset: camera.position.clone().sub(controls.target),
      target: target.clone(),
      endOffset: destination.clone().sub(target),
      trackRef,
    }
  }

  function reset(animate = true) {
    selectedRef = null
    lastTrackedPos = null
    relatedRefs = []
    setHover(null)
    restyle()
    const center = new THREE.Vector3(0, 0, 0)
    let radius = 175 * worldScale
    if (nebulaeList.length) {
      for (const neb of nebulaeList) {
        center.x += neb.center[0]
        center.y += neb.center[1]
        center.z += neb.center[2]
      }
      center.divideScalar(nebulaeList.length)
      let maxExtent = 120 * worldScale
      for (const neb of nebulaeList) {
        const d = Math.hypot(neb.center[0] - center.x, neb.center[1] - center.y, neb.center[2] - center.z)
        maxExtent = Math.max(maxExtent, d + (neb.radius || 44) * 0.58)
      }
      radius = maxExtent
    }
    const vFovRad = (camera.fov * Math.PI) / 180
    const halfFov = Math.atan(Math.tan(vFovRad * 0.5) * Math.min(camera.aspect, 1.15))
    const dist = (radius / Math.sin(halfFov)) * 0.78
    moveCamera(center, center.clone().addScaledVector(overviewDirection, dist), animate)
  }

  // Smooth fly-to + continuous live camera follow (随动跟踪选中星点!)
  function focus(ref, wide = false) {
    const star = starByRef.get(ref)
    if (!star) return
    selectedRef = ref
    setHover(null)
    restyle()
    const pt = evalStarWorldJS(star.index)
    const target = new THREE.Vector3(pt[0], pt[1], pt[2])
    lastTrackedPos = target.clone()
    const dir = camera.position.clone().sub(controls.target)
    if (dir.lengthSq() < 1) dir.copy(overviewDirection)
    dir.normalize()
    const scaleRoot = Math.sqrt(worldScale)
    const dist = (wide ? 210 : 105) * scaleRoot
    moveCamera(target, target.clone().addScaledVector(dir, dist), true, ref)
  }

  // Dramatic close-in fly-to for entering a nebula region (always clears star lock & morphs to nebula!)
  function focusNebula(nebulaIndex) {
    const neb = nebulaeList[nebulaIndex]
    if (!neb) return
    selectedRef = null
    lastTrackedPos = null
    relatedRefs = []
    setHover(null)
    setFormationMode('nebula')
    restyle()
    const target = new THREE.Vector3(...neb.center)
    const dir = camera.position.clone().sub(controls.target)
    if (dir.lengthSq() < 1) dir.copy(overviewDirection)
    dir.normalize()
    const dist = Math.max(120, (neb.radius || 52) * 1.48)
    moveCamera(target, target.clone().addScaledVector(dir, dist), true)
  }

  function setFormationMode(mode) {
    if (mode === 'auto') {
      morphAuto = !reduced.matches
      pinnedFormation = null
    } else {
      const idx = FORMATION_NAMES.indexOf(mode)
      if (idx >= 0) {
        morphAuto = false
        pinnedFormation = idx
      }
    }
    callbacks.onFormationChange?.(morphAuto ? 'auto' : FORMATION_NAMES[pinnedFormation ?? 0])
  }

  // Zero-allocation CPU star picking including exact live fluid displacement
  function pickStarAt(clientX, clientY) {
    if (!formationData || !starList.length) return null
    const box = renderer.domElement.getBoundingClientRect()
    const mx = clientX - box.left
    const my = clientY - box.top
    const halfW = box.width * 0.5
    const halfH = box.height * 0.5
    if (mx < 0 || my < 0 || mx > box.width || my > box.height) return null

    viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    const m = viewProj.elements
    const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3]
    const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7]
    const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11]
    const m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15]

    let bestDist2 = 144 // 12px hit radius
    let bestZ = Infinity
    let bestRef = null

    for (let i = 0; i < starList.length; i++) {
      evalWorldInto(formationData, null, i, _ptOut)
      const x = _ptOut[0], y = _ptOut[1], z = _ptOut[2]
      const cw = m3 * x + m7 * y + m11 * z + m15
      if (cw <= 0.1) continue
      const invW = 1 / cw
      const ndcZ = (m2 * x + m6 * y + m10 * z + m14) * invW
      if (ndcZ < -1 || ndcZ >= 1) continue
      const ox = starMotion ? starMotion[i * 4] : 0
      const oy = starMotion ? starMotion[i * 4 + 1] : 0
      const sx = ((m0 * x + m4 * y + m8 * z + m12) * invW + ox + 1) * halfW
      const dx = sx - mx
      if (dx * dx > bestDist2) continue
      const sy = (1 - ((m1 * x + m5 * y + m9 * z + m13) * invW + oy)) * halfH
      const dy = sy - my
      const d2 = dx * dx + dy * dy
      if (d2 < bestDist2 || (d2 === bestDist2 && ndcZ < bestZ)) {
        bestDist2 = d2
        bestZ = ndcZ
        bestRef = starList[i].ref
      }
    }
    return bestRef
  }

  function pickNebulaAt(clientX, clientY) {
    if (!nebulaeList.length) return null
    const wNeb = formationWeights(phase)[0]
    if (wNeb < 0.35) return null
    const box = renderer.domElement.getBoundingClientRect()
    const mx = clientX - box.left
    const my = clientY - box.top
    const halfFovTan = Math.tan((camera.fov * Math.PI) / 360)
    let bestIdx = null
    let bestScore = Infinity
    for (let i = 0; i < nebulaeList.length; i++) {
      const neb = nebulaeList[i]
      projected.set(neb.center[0], neb.center[1], neb.center[2])
      const camDist = camera.position.distanceTo(projected)
      projected.project(camera)
      if (projected.z < -1 || projected.z >= 1) continue
      const sx = (projected.x + 1) * box.width * 0.5
      const sy = (1 - projected.y) * box.height * 0.5
      const pxRadius = Math.max(36, Math.min(200, ((neb.radius || 46) / Math.max(camDist * halfFovTan, 1)) * box.height * 0.58))
      const d = Math.hypot(mx - sx, my - sy)
      if (d <= pxRadius) {
        const score = (d / pxRadius) + camDist * 0.0001
        if (score < bestScore) {
          bestScore = score
          bestIdx = i
        }
      }
    }
    return bestIdx
  }

  function setHover(ref, clientX = 0, clientY = 0, nebIdx = null) {
    const prevRef = hoveredRef
    const prevNeb = hoveredNebulaIdx
    hoveredRef = ref
    hoveredNebulaIdx = ref ? null : nebIdx
    host.classList.toggle('over-node', Boolean(ref || nebIdx !== null))
    sharedUniforms.uHoveredIndex.value = ref && starByRef.has(ref) ? starByRef.get(ref).index : -1

    if (ref) {
      const star = starByRef.get(ref)
      const neb = star ? nebulaeList[star.nebulaIndex] : null
      callbacks.onHover?.({ type: 'star', star, nebula: neb, x: clientX, y: clientY })
    } else if (nebIdx !== null && nebulaeList[nebIdx]) {
      callbacks.onHover?.({ type: 'nebula', nebulaIndex: nebIdx, nebula: nebulaeList[nebIdx], x: clientX, y: clientY })
    } else if (prevRef || prevNeb !== null) {
      callbacks.onHover?.(null)
    }
  }

  // Accumulate pure mouse motion velocity for fluid stardust brush (ZERO circular force field!)
  function recordCursorMotion(clientX, clientY) {
    const box = renderer.domElement.getBoundingClientRect()
    if (!box.width || !box.height) return
    const ndcX = ((clientX - box.left) / box.width) * 2 - 1
    const ndcY = 1 - ((clientY - box.top) / box.height) * 2
    const aspect = box.width / Math.max(box.height, 1)
    if (!lastCursorNdc) {
      lastCursorNdc = [ndcX, ndcY]
      return
    }
    const dx = (ndcX - lastCursorNdc[0]) * aspect
    const dy = ndcY - lastCursorNdc[1]
    lastCursorNdc[0] = ndcX
    lastCursorNdc[1] = ndcY

    // Clamp single-frame jump so fast entry never blasts stars
    const len = Math.hypot(dx, dy)
    if (len < 0.001) return
    const cap = Math.min(len, 0.16)
    const scale = (cap / len) * 14.0
    const vx = dx * scale
    const vy = dy * scale
    if (pendingBrush) {
      pendingBrush.x = ndcX
      pendingBrush.y = ndcY
      pendingBrush.vx = Math.max(-2.6, Math.min(2.6, pendingBrush.vx + vx))
      pendingBrush.vy = Math.max(-2.6, Math.min(2.6, pendingBrush.vy + vy))
    } else {
      pendingBrush = { x: ndcX, y: ndcY, vx, vy }
    }
  }

  controls.addEventListener('start', () => {
    interacting = true
    moving = null
  })
  controls.addEventListener('end', () => {
    interacting = false
    lastInput = performance.now()
    host.classList.remove('is-dragging')
  })

  renderer.domElement.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0) pointerDownPt = [event.clientX, event.clientY]
    else pointerDownPt = null
  })
  renderer.domElement.addEventListener('pointermove', event => {
    if (pointerDownPt && Math.hypot(pointerDownPt[0] - event.clientX, pointerDownPt[1] - event.clientY) > 5) {
      pointerDownPt = null
      setHover(null)
      host.classList.add('is-dragging')
    }
    if (!interacting && event.pointerType === 'mouse') {
      recordCursorMotion(event.clientX, event.clientY)
      const now = performance.now()
      if (!moving && now - lastPickTime >= 65) {
        lastPickTime = now
        const starRef = pickStarAt(event.clientX, event.clientY)
        const nebIdx = !starRef && activeNebulaIndex === null ? pickNebulaAt(event.clientX, event.clientY) : null
        setHover(starRef, event.clientX, event.clientY, nebIdx)
      }
    }
  })
  renderer.domElement.addEventListener('pointerup', event => {
    if (!event.isPrimary || event.button !== 0) return
    if (pointerDownPt && Math.hypot(pointerDownPt[0] - event.clientX, pointerDownPt[1] - event.clientY) <= 5) {
      const ref = pickStarAt(event.clientX, event.clientY)
      if (ref) callbacks.onSelect?.(ref)
    }
    pointerDownPt = null
  })
  renderer.domElement.addEventListener('dblclick', event => {
    const nebIdx = pickNebulaAt(event.clientX, event.clientY)
    if (nebIdx !== null) {
      setHover(null)
      callbacks.onEnterRegion?.(nebIdx)
    }
  })
  renderer.domElement.addEventListener('pointercancel', () => { pointerDownPt = null })
  renderer.domElement.addEventListener('pointerleave', () => {
    lastCursorNdc = null
    setHover(null)
  })

  reduced.addEventListener('change', ({ matches }) => {
    motionEnabled = !matches
    if (matches) morphAuto = false
    sharedUniforms.uMotionScale.value = motionEnabled ? 1 : 0
  })

  let targetDrawerShift = 0
  let lastReportedFormation = 'nebula'

  renderer.setAnimationLoop(now => {
    if (document.hidden) {
      previousFrame = now
      return
    }
    const dt = previousFrame === undefined ? 0 : Math.min(0.05, (now - previousFrame) / 1000)
    previousFrame = now

    if (motionEnabled) animTime += dt

    // Always allow smooth morph to target nebula when entering a region!
    let morphSpeed = 0
    if (motionEnabled && !interacting) {
      if (activeNebulaIndex !== null) {
        let diff = 0 - phase
        if (diff > 2) diff -= 4
        if (diff < -2) diff += 4
        if (Math.abs(diff) > 0.001) {
          const step = diff * Math.min(1, dt * 4.2)
          phase = (phase + step + 4) % 4
          morphSpeed = step / Math.max(dt, 0.001)
        } else {
          phase = 0
        }
      } else if (!selectedRef) {
        if (morphAuto) {
          morphSpeed = 4 / MORPH_CYCLE_SECONDS
          phase = (phase + dt * morphSpeed) % 4
        } else if (pinnedFormation !== null) {
          let diff = pinnedFormation - phase
          if (diff > 2) diff -= 4
          if (diff < -2) diff += 4
          if (Math.abs(diff) > 0.001) {
            const step = diff * Math.min(1, dt * 3.8)
            phase = (phase + step + 4) % 4
            morphSpeed = step / Math.max(dt, 0.001)
          } else {
            phase = pinnedFormation
          }
        }
      }
    }

    // Smooth camera fly-to (live-tracks moving target star during flight!)
    if (moving) {
      if (moving.trackRef && starByRef.has(moving.trackRef)) {
        const live = evalStarWorldJS(starByRef.get(moving.trackRef).index)
        moving.target.set(live[0], live[1], live[2])
        lastTrackedPos = moving.target.clone()
      }
      const t = Math.min(1, Math.max(0, (now - moving.startTime) / moving.duration))
      const eased = 1 - Math.pow(1 - t, 3)
      controls.target.lerpVectors(moving.startTarget, moving.target, eased)
      tmpOffsetVec.lerpVectors(moving.startOffset, moving.endOffset, eased)
      camera.position.copy(controls.target).add(tmpOffsetVec)
      if (t === 1) moving = null
    } else if (selectedRef && starByRef.has(selectedRef)) {
      // Continuous live camera follow (随动): camera & orbit pivot ride smoothly with the moving selected star!
      const live = evalStarWorldJS(starByRef.get(selectedRef).index)
      tmpTargetVec.set(live[0], live[1], live[2])
      if (lastTrackedPos) {
        const dx = tmpTargetVec.x - lastTrackedPos.x
        const dy = tmpTargetVec.y - lastTrackedPos.y
        const dz = tmpTargetVec.z - lastTrackedPos.z
        controls.target.x += dx; controls.target.y += dy; controls.target.z += dz
        camera.position.x += dx; camera.position.y += dy; camera.position.z += dz
      }
      lastTrackedPos = tmpTargetVec.clone()
    }

    if (Math.abs(drawerShift - targetDrawerShift) > 0.002) {
      drawerShift += (targetDrawerShift - drawerShift) * Math.min(1, dt * 8)
      updateCameraProjectionOffset()
    }

    sharedUniforms.uTime.value = animTime
    sharedUniforms.uPhase.value = phase
    sharedUniforms.uMorphSpeed.value = morphSpeed
    sharedUniforms.uMotionScale.value = motionEnabled ? 1 : 0
    sharedUniforms.uColorByNebula.value = colorByNebula ? 1 : 0

    const weights = formationWeights(phase)
    const [wNeb, wSpi, wSph] = weights
    sharedUniforms.uNebulaWeight.value = wNeb
    if (nebulaCloudMesh) nebulaCloudMesh.visible = wNeb > 0.015
    sharedUniforms.uCoreOpacity.value = 0.42 * wSpi
    coreMesh.visible = wSpi > 0.015
    ringMat.opacity = 0.16 * wSph
    sphereRings.visible = wSph > 0.015
    if (sphereRings.visible && motionEnabled) sphereRings.rotation.y = animTime * 0.08

    const domIdx = weights.indexOf(Math.max(...weights))
    const domName = FORMATION_NAMES[domIdx]
    if (domName !== lastReportedFormation) {
      lastReportedFormation = domName
      callbacks.onDominantFormation?.(domName)
    }

    controls.autoRotate = canAutoRotate({
      enabled: motionEnabled,
      hasRecords: starList.length > 0,
      selected: selectedRef,
      hovered: null,
      busy: Boolean(moving) || interacting || now - lastInput < 1500,
      hidden: document.hidden,
    })
    controls.update()
    camera.updateMatrixWorld()

    // Step real fluid spring physics AFTER camera update so screen projections are exact
    stepFluidPhysics(dt)

    updateStreamlines()
    if (selectedRef && relatedRefs.length) updateRelations()

    const selStar = selectedRef ? starByRef.get(selectedRef) : null
    if (selStar) {
      const p = evalStarWorldJS(selStar.index)
      projected.set(p[0], p[1], p[2]).project(camera)
    }
    marker.hidden = !selStar || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1 || Math.abs(projected.z) >= 1
    if (!marker.hidden) {
      marker.style.left = `${(projected.x + 1) * host.clientWidth * 0.5}px`
      marker.style.top = `${(1 - projected.y) * host.clientHeight * 0.5}px`
    }

    labelOverlay.hidden = !labelsVisible || wNeb < 0.25
    if (!labelOverlay.hidden) {
      const w = host.clientWidth
      const h = host.clientHeight
      for (const item of labelEls) {
        projected.set(item.neb.center[0], item.neb.center[1] + (item.neb.radius || 36) * 0.25, item.neb.center[2]).project(camera)
        const visible = projected.z >= -1 && projected.z < 1 && Math.abs(projected.x) <= 1.05 && Math.abs(projected.y) <= 1.05
        item.el.hidden = !visible
        if (visible) {
          item.el.style.left = `${(projected.x + 1) * w * 0.5}px`
          item.el.style.top = `${(1 - projected.y) * h * 0.5}px`
          const dim = activeNebulaIndex !== null && item.idx !== activeNebulaIndex ? 0.42 : 1
          item.el.style.opacity = String(Math.min(1, wNeb * 1.15) * dim)
          item.el.classList.toggle('is-active-region', item.idx === activeNebulaIndex)
        }
      }
    }

    renderer.render(scene, camera)
  })

  return {
    setAtlas,
    focus,
    focusNebula,
    reset,
    setFormationMode,
    setDrawerOpen(open) { targetDrawerShift = open ? 1 : 0 },
    setColorMode(byNebula) { colorByNebula = Boolean(byNebula) },
    setFlowVisible(enabled) { flowEnabled = Boolean(enabled) },
    setLabelsVisible(enabled) { labelsVisible = Boolean(enabled) },
    setSourceFilter(source) { activeSourceFilter = source || ''; restyle() },
    highlights(refs) { highlightRanks = new Map(refs.map((ref, i) => [ref, i])); restyle() },
    neighbors(refs) { relatedRefs = refs || []; restyle() },
    clearSelection() { selectedRef = null; lastTrackedPos = null; relatedRefs = []; restyle() },
    zoom(factor) {
      const dir = camera.position.clone().sub(controls.target)
      const dist = THREE.MathUtils.clamp(dir.length() / factor, controls.minDistance, controls.maxDistance)
      moveCamera(controls.target.clone(), controls.target.clone().add(dir.setLength(dist)))
    },
  }
}
