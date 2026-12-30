/* SPDX-License-Identifier: MPL-2.0
 * Adapted from Gaia Sky, commit 29a096b9ef26b164cc4d0f3c9239ca567b78f4bb:
 * https://github.com/langurmonkey/gaiasky/tree/29a096b9ef26b164cc4d0f3c9239ca567b78f4bb/assets/shader
 * star.group.quad.vertex.glsl and star.group.quad.fragment.glsl.
 * License text: gaia-sky-MPL-2.0.txt in this directory (also served at /gaia-sky-MPL-2.0.txt).
 */

// Strictly <= 12 vertex attributes (well within WebGL2's universal 16-attribute guarantee!)
const STAR_MOTION_GLSL = /* glsl */ `
attribute vec3 posNebula;
attribute vec3 posSpiral;
attribute vec3 posSphere;
attribute vec3 posStream;
attribute vec3 nebulaCenter;
attribute vec4 starMeta;
attribute vec4 starMotion; // xy = damped-spring NDC offset, zw = NDC velocity
attribute vec3 starStyle;  // x = starSize, y = starFlags, z = starIndex
attribute float emphasis;

uniform float uTime;
uniform float uPhase;
uniform float uMorphSpeed;
uniform float uMotionScale;
uniform float uWorldScale;
uniform float uDensityGain;
uniform float uPixelRatio;
uniform vec2 uViewport;
uniform float uHoveredIndex;
uniform float uSelectedIndex;

vec2 rot2(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
}

vec4 weightsForPhase(float ph) {
  float p = mod(ph, 4.0);
  if (p < 0.0) p += 4.0;
  float f = floor(p);
  float frac = p - f;
  float u = 0.5 - 0.5 * cos(3.14159265 * frac);
  float s = u * u * (3.0 - 2.0 * u);
  int a = int(f);
  vec4 w = vec4(0.0);
  if (a == 0) { w.x = 1.0 - s; w.y = s; }
  else if (a == 1) { w.y = 1.0 - s; w.z = s; }
  else if (a == 2) { w.z = 1.0 - s; w.w = s; }
  else { w.w = 1.0 - s; w.x = s; }
  return w;
}

vec3 evalStarWorld(float t, float ph) {
  float pMod = mod(ph, 4.0);
  if (pMod < 0.0) pMod += 4.0;
  float transWave = sin(3.14159265 * fract(pMod));
  float phLocal = ph + starMeta.x * transWave * 1.45 * uMotionScale;
  vec4 w = weightsForPhase(phLocal);

  vec3 pos = vec3(0.0);
  float yAmp = sqrt(max(uWorldScale, 1.0));

  if (w.x > 0.001) {
    vec3 relN = posNebula - nebulaCenter;
    relN.xz = rot2(relN.xz, t * starMeta.y * 0.26 * uMotionScale);
    relN.y += sin(t * 0.62 + starMeta.w) * 2.1 * yAmp * uMotionScale;
    pos += (nebulaCenter + relN) * w.x;
  }
  if (w.y > 0.001) {
    vec3 pSpi = posSpiral;
    pSpi.xz = rot2(pSpi.xz, t * starMeta.z * 0.32 * uMotionScale);
    pSpi.y += cos(t * 0.48 + starMeta.w) * 1.5 * yAmp * uMotionScale;
    pos += pSpi * w.y;
  }
  if (w.z > 0.001) {
    vec3 pSph = posSphere * (1.0 + 0.024 * sin(t * 0.72 + starMeta.w) * uMotionScale);
    pSph.xz = rot2(pSph.xz, t * 0.095 * uMotionScale);
    pos += pSph * w.z;
  }
  if (w.w > 0.001) {
    vec3 pStr = posStream;
    pStr.xz = rot2(pStr.xz, t * (0.24 + starMeta.z * 0.34) * uMotionScale);
    pStr.y += sin(t * 0.95 + starMeta.w) * 2.4 * yAmp * uMotionScale;
    pos += pStr * w.w;
  }

  float trans = 1.0 - max(max(w.x, w.y), max(w.z, w.w));
  if (trans > 0.001) {
    pos.xz = rot2(pos.xz, trans * (0.58 + starMeta.x * 1.6) * uMotionScale);
    pos.y += sin(trans * 3.14159265 + starMeta.w) * 6.8 * yAmp * trans * uMotionScale;
  }
  return pos;
}
`

// Analytical procedural instanced nebula clouds (1 draw call for all nebulae, ZERO texture quantization!)
export const nebulaCloudVertexShader = /* glsl */ `
attribute vec3 cloudCenter;
attribute vec3 cloudColorA;
attribute vec3 cloudColorB;
attribute vec4 cloudParams; // x = radius, y = seed, z = rotSpeed, w = nebulaIndex

uniform float uTime;
uniform float uMotionScale;
uniform float uNebulaWeight;
uniform float uActiveNebula;
uniform vec2 uViewport;

varying vec2 v_uv;
varying vec3 v_colA;
varying vec3 v_colB;
varying float v_seed;
varying float v_alpha;

void main() {
  if (uNebulaWeight <= 0.01) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_alpha = 0.0;
    return;
  }
  vec4 viewPos = modelViewMatrix * vec4(cloudCenter, 1.0);
  if (viewPos.z >= -2.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_alpha = 0.0;
    return;
  }

  float angle = cloudParams.y * 6.28318 + uTime * cloudParams.z * uMotionScale;
  float c = cos(angle);
  float s = sin(angle);
  vec2 local = vec2(position.x * 1.08, position.y * 0.88);
  vec2 rotated = vec2(local.x * c - local.y * s, local.x * s + local.y * c);

  float worldSize = cloudParams.x * 2.35;
  viewPos.xy += rotated * worldSize;
  gl_Position = projectionMatrix * viewPos;

  bool inRegion = uActiveNebula >= -0.5;
  bool isFocused = inRegion && abs(cloudParams.w - uActiveNebula) < 0.25;
  float regionMul = inRegion ? (isFocused ? 1.15 : 0.45) : 1.0;

  v_uv = uv;
  v_colA = cloudColorA;
  v_colB = cloudColorB;
  v_seed = cloudParams.y;
  v_alpha = 0.23 * uNebulaWeight * regionMul;
}
`

export const nebulaCloudFragmentShader = /* glsl */ `
varying vec2 v_uv;
varying vec3 v_colA;
varying vec3 v_colB;
varying float v_seed;
varying float v_alpha;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21) + v_seed * 17.3);
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void main() {
  if (v_alpha <= 0.002) discard;
  vec2 p = (v_uv - 0.5) * 2.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;

  float radial = pow(1.0 - r2, 2.35);
  float n1 = vnoise(p * 2.3 + vec2(3.1, 1.7));
  float n2 = vnoise(p * 4.5 + vec2(n1 * 1.4, -n1 * 1.2));
  float dust = 0.42 + 0.58 * abs(n2 * 2.0 - 1.0);
  float density = radial * smoothstep(0.08, 0.85, n1 * 0.68 + n2 * 0.45) * dust;
  if (density <= 0.002) discard;

  vec3 col = mix(v_colA, v_colB, clamp(n2 * 1.1, 0.0, 1.0));
  float a = clamp(v_alpha * density, 0.0, 0.42);
  gl_FragColor = vec4(col * a, a);
}
`

// Analytical smooth spiral galactic core glow
export const coreGlowVertexShader = /* glsl */ `
uniform float uCoreScale;
uniform float uCoreOpacity;
varying vec2 v_uv;
varying float v_opacity;

void main() {
  if (uCoreOpacity <= 0.005) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_opacity = 0.0;
    return;
  }
  vec4 viewPos = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  viewPos.xy += position.xy * uCoreScale;
  gl_Position = projectionMatrix * viewPos;
  v_uv = uv;
  v_opacity = uCoreOpacity;
}
`

export const coreGlowFragmentShader = /* glsl */ `
varying vec2 v_uv;
varying float v_opacity;

void main() {
  if (v_opacity <= 0.002) discard;
  vec2 p = (v_uv - 0.5) * 2.0;
  float r2 = dot(p, p);
  if (r2 >= 1.0) discard;
  float r = sqrt(r2);
  float falloff = (0.65 * exp(-r2 * 7.5) + 0.35 * exp(-r2 * 2.8)) * (1.0 - smoothstep(0.65, 1.0, r));
  vec3 col = mix(vec3(0.32, 0.46, 0.86), vec3(0.76, 0.72, 1.0), exp(-r2 * 9.0));
  float a = clamp(v_opacity * falloff, 0.0, 0.55);
  gl_FragColor = vec4(col * a, a);
}
`

// Tier 1: Featured Hero Landmark Stars (12 total vertex attributes, elongated trails + spikes)
export const starVertexShader = /* glsl */ `
${STAR_MOTION_GLSL}

attribute vec3 starColor;
attribute vec3 nebulaColor;

uniform float uColorByNebula;
uniform float uTrailScale;

varying vec4 v_col;
varying vec2 v_local;
varying float v_tailRatio;
varying float v_high;
varying float v_wake;

void main() {
  vec3 worldCur = evalStarWorld(uTime, uPhase);
  float dt = 0.24;
  vec3 worldPrev = evalStarWorld(uTime - dt, uPhase - uMorphSpeed * dt);

  vec4 viewCur = modelViewMatrix * vec4(worldCur, 1.0);
  vec4 projCur = projectionMatrix * viewCur;
  if (projCur.w <= 0.1) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_col = vec4(0.0);
    v_local = vec2(0.0);
    v_tailRatio = 0.0;
    v_high = 0.0;
    v_wake = 0.0;
    return;
  }
  vec4 viewPrev = modelViewMatrix * vec4(worldPrev, 1.0);
  vec4 projPrev = projectionMatrix * viewPrev;
  float dist = max(length(viewCur.xyz), 1.0);
  vec2 ndcCur = projCur.xy / projCur.w;
  vec2 ndcPrev = projPrev.w > 0.1 ? (projPrev.xy / projPrev.w) : ndcCur;

  float starSize = starStyle.x;
  bool isHigh = starStyle.y > 0.5;
  float starIdx = starStyle.z;
  bool isSelected = abs(starIdx - uSelectedIndex) < 0.25;
  bool isHovered = abs(starIdx - uHoveredIndex) < 0.25;

  vec2 disp = isSelected ? vec2(0.0) : starMotion.xy;
  vec2 vel = isSelected ? vec2(0.0) : starMotion.zw;
  projCur.xy += disp * projCur.w;

  float wakeEnergy = clamp(length(disp) * 14.0 + length(vel) * 3.5, 0.0, 1.5);
  vec2 flowPx = (ndcCur - ndcPrev) * 0.5 * uViewport;
  vec2 velPx = vel * 0.14 * uViewport;
  vec2 trailVec = (flowPx * 3.0 + velPx) * uTrailScale * uMotionScale;
  float speedPx = length(trailVec);
  vec2 forward = speedPx > 0.25 ? (trailVec / speedPx) : vec2(1.0, 0.0);
  vec2 side = vec2(-forward.y, forward.x);

  float solidAngle = (starSize * sqrt(uWorldScale)) / dist;
  float twinkle = 0.88 + 0.12 * sin(uTime * 2.1 + starMeta.w) * uMotionScale;
  float baseOpacity = mix(0.38, 0.90, smoothstep(0.0020, 0.018, solidAngle));
  float boundaryFade = smoothstep(8.0, 34.0, dist);
  float halfSize = clamp(solidAngle * uViewport.y * 0.52, 2.2, isHigh ? 12.0 : 7.5);
  halfSize *= mix(0.76, 1.32, clamp(emphasis - 0.1, 0.0, 1.0));
  if (isHovered) halfSize = max(halfSize * 1.42, 9.0);
  if (isSelected) halfSize = max(halfSize * 1.65, 12.5);

  float maxTail = (isHigh ? 56.0 : 42.0) + min(wakeEnergy * 30.0, 30.0);
  float tailPx = clamp(speedPx * 1.55, 0.0, maxTail);
  if (emphasis < 0.22) tailPx *= 0.35;
  float tailRatio = tailPx / max(halfSize, 1.0);

  vec2 q = position.xy;
  float alongPx = q.x >= 0.0
    ? (q.x * 2.0 * halfSize)
    : (q.x * 2.0 * (halfSize + tailPx));
  float acrossPx = q.y * 2.0 * halfSize;
  vec2 offsetPx = forward * alongPx + side * acrossPx;

  projCur.xy += offsetPx * (2.0 / uViewport) * projCur.w;
  gl_Position = projCur;

  vec3 baseColor = mix(starColor, nebulaColor, uColorByNebula);
  baseColor = mix(baseColor, vec3(0.84, 0.94, 1.0), clamp(wakeEnergy * 0.34, 0.0, 0.45));
  if (isSelected) baseColor = mix(baseColor, vec3(0.96, 0.93, 1.0), 0.55);
  else if (isHovered) baseColor = mix(baseColor, vec3(0.92, 0.97, 1.0), 0.38);

  float alpha = clamp(baseOpacity * emphasis * twinkle * boundaryFade * mix(0.82, 1.0, uDensityGain) + wakeEnergy * 0.20, 0.0, 0.96);
  if (isSelected || isHovered) alpha = 0.98;

  v_col = vec4(baseColor, alpha);
  v_local = vec2(alongPx / max(halfSize, 1.0), acrossPx / max(halfSize, 1.0));
  v_tailRatio = tailRatio;
  v_high = (isHigh || isSelected || isHovered) ? 1.0 : 0.0;
  v_wake = wakeEnergy;
}
`

export const starFragmentShader = /* glsl */ `
varying vec4 v_col;
varying vec2 v_local;
varying float v_tailRatio;
varying float v_high;
varying float v_wake;

void main() {
  if (v_col.a <= 0.005) discard;

  float r2 = dot(v_local, v_local);
  float r = sqrt(r2);
  float headCore = exp(-r2 * 22.0);
  float headHalo = 0.32 * exp(-r2 * 5.0) * (1.0 - smoothstep(0.65, 1.05, r));

  float spikes = 0.0;
  if (v_high > 0.5 && r < 1.0) {
    float sx = exp(-abs(v_local.y) * 16.0) * exp(-abs(v_local.x) * 3.6);
    float sy = exp(-abs(v_local.x) * 16.0) * exp(-abs(v_local.y) * 3.6);
    spikes = (sx + sy) * 0.40 * (1.0 - smoothstep(0.55, 1.0, r));
  }

  float trail = 0.0;
  if (v_local.x < 0.05 && v_tailRatio > 0.22) {
    float t = clamp(-v_local.x / (v_tailRatio + 0.55), 0.0, 1.0);
    float width = mix(0.32, 0.055, t);
    float across = exp(-(v_local.y * v_local.y) / max(width * width * 0.48, 0.001));
    float along = pow(1.0 - t, 1.35) * smoothstep(0.0, 0.08, -v_local.x + 0.08);
    trail = across * along * (0.58 + 0.24 * v_wake) * smoothstep(0.22, 1.0, v_tailRatio);
  }

  float intensity = headCore * 0.92 + headHalo + spikes + trail;
  if (intensity <= 0.004) discard;

  vec3 tint = mix(v_col.rgb * 0.86, v_col.rgb + vec3(0.30), clamp(headCore * 0.85, 0.0, 1.0));
  vec3 outRgb = clamp(tint * v_col.a * intensity, 0.0, 0.92);
  gl_FragColor = vec4(outRgb, clamp(v_col.a * intensity, 0.0, 1.0));
}
`

// Tier 2: Crisp Ultra-Light Pinpoint Stars (12 total vertex attributes)
export const pointVertexShader = /* glsl */ `
${STAR_MOTION_GLSL}

attribute vec3 starColor;
attribute vec3 nebulaColor;

uniform float uColorByNebula;

varying vec4 v_col;

void main() {
  vec3 worldCur = evalStarWorld(uTime, uPhase);
  vec4 viewCur = modelViewMatrix * vec4(worldCur, 1.0);
  vec4 projCur = projectionMatrix * viewCur;
  if (projCur.w <= 0.1) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    v_col = vec4(0.0);
    return;
  }

  float dist = max(length(viewCur.xyz), 1.0);
  float starSize = starStyle.x;
  float starIdx = starStyle.z;
  bool isSelected = abs(starIdx - uSelectedIndex) < 0.25;
  bool isHovered = abs(starIdx - uHoveredIndex) < 0.25;

  vec2 disp = isSelected ? vec2(0.0) : starMotion.xy;
  projCur.xy += disp * projCur.w;
  gl_Position = projCur;

  float wakeEnergy = clamp(length(disp) * 14.0, 0.0, 1.4);
  float solidAngle = (starSize * sqrt(uWorldScale)) / dist;
  float cssSize = clamp(solidAngle * uViewport.y * 0.62, 1.8, 4.8);
  cssSize *= mix(0.76, 1.25, clamp(emphasis - 0.1, 0.0, 1.0));
  if (emphasis > 1.2) cssSize = max(cssSize, 5.5);
  if (isHovered) cssSize = max(cssSize * 1.9, 10.0);
  if (isSelected) cssSize = max(cssSize * 2.4, 14.0);
  gl_PointSize = cssSize * uPixelRatio;

  vec3 baseColor = mix(starColor, nebulaColor, uColorByNebula);
  baseColor = mix(baseColor, vec3(0.84, 0.94, 1.0), clamp(wakeEnergy * 0.36, 0.0, 0.48));
  if (isSelected) baseColor = mix(baseColor, vec3(0.98, 0.95, 1.0), 0.6);
  else if (isHovered) baseColor = mix(baseColor, vec3(0.92, 0.97, 1.0), 0.45);

  float baseOpacity = mix(0.32, 0.84, smoothstep(0.0018, 0.016, solidAngle)) * uDensityGain;
  float boundaryFade = smoothstep(8.0, 34.0, dist);
  float alpha = clamp(baseOpacity * emphasis * boundaryFade + wakeEnergy * 0.24, 0.0, 0.92);
  if (isSelected || isHovered) alpha = 0.98;
  v_col = vec4(baseColor, alpha);
}
`

export const pointFragmentShader = /* glsl */ `
varying vec4 v_col;

void main() {
  if (v_col.a <= 0.008) discard;
  vec2 p = gl_PointCoord - vec2(0.5);
  float r2 = dot(p, p) * 4.0;
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 5.6) * (1.0 - r2);
  vec3 tint = v_col.rgb + vec3(0.22 * core);
  vec3 outRgb = clamp(tint * v_col.a * core, 0.0, 0.88);
  gl_FragColor = vec4(outRgb, clamp(v_col.a * core, 0.0, 1.0));
}
`

export const streamVertexShader = /* glsl */ `
attribute vec3 color;
varying vec3 v_col;

void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  v_col = color;
}
`

export const streamFragmentShader = /* glsl */ `
varying vec3 v_col;

void main() {
  gl_FragColor = vec4(clamp(v_col, 0.0, 0.85), 1.0);
}
`

// Smooth native-resolution photographic bokeh stardust (~480 lightweight orbs, 12 total attributes)
export const bokehVertexShader = /* glsl */ `
${STAR_MOTION_GLSL}

attribute vec3 bokehColor;
attribute vec3 bokehInfo; // x = baseSize, y = nebulaIndex, z = softnessSeed

uniform float uActiveNebula;

varying vec4 v_col;
varying float v_blur;

void main() {
  vec3 worldCur = evalStarWorld(uTime, uPhase);
  vec4 viewCur = modelViewMatrix * vec4(worldCur, 1.0);
  vec4 projCur = projectionMatrix * viewCur;
  if (projCur.w <= 0.1) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    v_col = vec4(0.0);
    v_blur = 0.0;
    return;
  }

  float dist = max(length(viewCur.xyz), 1.0);
  projCur.xy += starMotion.xy * projCur.w;
  gl_Position = projCur;

  bool inRegionMode = uActiveNebula >= -0.5;
  bool isFocusedRegion = inRegionMode && abs(bokehInfo.y - uActiveNebula) < 0.25;

  float sizeMul = inRegionMode ? (isFocusedRegion ? 0.62 : 1.45) : 1.0;
  float solidAngle = (bokehInfo.x * sqrt(uWorldScale) * sizeMul) / dist;
  gl_PointSize = clamp(solidAngle * uViewport.y * 0.56, 6.0, isFocusedRegion ? 14.0 : 24.0) * uPixelRatio;

  float twinkle = 0.86 + 0.14 * sin(uTime * 1.15 + starMeta.w) * uMotionScale;
  float baseAlpha = inRegionMode
    ? (isFocusedRegion ? 0.032 : 0.15)
    : mix(0.075, 0.145, bokehInfo.z);
  float boundaryFade = smoothstep(22.0, 95.0, dist);
  float wakeEnergy = clamp(length(starMotion.xy) * 10.0, 0.0, 1.0);
  float alpha = clamp(baseAlpha * twinkle * boundaryFade + wakeEnergy * 0.06, 0.0, 0.24);

  v_col = vec4(bokehColor, alpha);
  v_blur = inRegionMode ? (isFocusedRegion ? 0.25 : 1.0) : (0.55 + 0.35 * bokehInfo.z);
}
`

export const bokehFragmentShader = /* glsl */ `
varying vec4 v_col;
varying float v_blur;

void main() {
  if (v_col.a <= 0.003) discard;
  vec2 p = gl_PointCoord - vec2(0.5);
  float r = length(p) * 2.0;
  if (r > 1.0) discard;
  float softCore = exp(-r * r * mix(4.2, 2.2, v_blur)) * (1.0 - smoothstep(0.55, 1.0, r));
  float rim = smoothstep(0.45, 0.76, r) * (1.0 - smoothstep(0.76, 1.0, r)) * 0.28 * v_blur;
  float mask = softCore + rim;
  vec3 outRgb = clamp(v_col.rgb * v_col.a * mask, 0.0, 0.42);
  gl_FragColor = vec4(outRgb, clamp(v_col.a * mask, 0.0, 1.0));
}
`

export const spaceBackdropVertexShader = /* glsl */ `
varying vec2 v_uv;
void main() {
  v_uv = uv;
  gl_Position = vec4(position.xy * 2.0, 0.9999, 1.0);
}
`

export const spaceBackdropFragmentShader = /* glsl */ `
varying vec2 v_uv;
void main() {
  vec2 p = v_uv - vec2(0.48, 0.48);
  float r = length(p * vec2(1.12, 0.95));
  vec3 centerCol = vec3(0.028, 0.048, 0.105);
  vec3 midCol = vec3(0.013, 0.022, 0.052);
  vec3 edgeCol = vec3(0.004, 0.007, 0.018);
  vec3 col = mix(centerCol, midCol, smoothstep(0.0, 0.48, r));
  col = mix(col, edgeCol, smoothstep(0.42, 0.98, r));
  gl_FragColor = vec4(col, 1.0);
}
`
