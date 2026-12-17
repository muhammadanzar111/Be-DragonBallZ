import { computeHandRig, toScreen } from '../utils/bodyMath.js'

/* =====================================================================================
 * Become DragonBallZ: canvas VFX engine
 *
 * Performance rules (60 FPS):
 *  - NO ctx.shadowBlur in the render loop (it is only used once at load time to bake the flame sprite).
 *    All glow comes from pre-rendered offscreen radial sprites that are drawImage()'d with additive
 *    blending ('lighter').
 *  - Particles live in fixed-size typed-array pools (zero allocation per frame).
 *  - Gradients are only created for the few long beam layers; everything else is a sprite blit.
 *  - Rendering reads the *predicted* pose every frame, so origin / aim / aura follow the body
 *    at display rate (60 Hz) with no trailing smoothing stage.
 * ===================================================================================== */

const TAU = Math.PI * 2
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const lerp = (a, b, t) => a + (b - a) * t
const damp = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt))
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}
const easeOut = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3)

function rng(seed) {
  let a = (seed >>> 0) || 1
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/* ------------------------------------------------------------------ sprites */

function makeCanvas(w, h) {
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    return c
  }
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  return null
}

let SPR = null

function radialSprite(size, stops) {
  const c = makeCanvas(size, size)
  const g = c.getContext('2d')
  const gr = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  stops.forEach(([o, col]) => gr.addColorStop(o, col))
  g.fillStyle = gr
  g.fillRect(0, 0, size, size)
  return c
}

/* ------------------------------------------------------------------ procedural noise (sprite generation only) */

function hash3(x, y, z, seed) {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177) ^ Math.imul(seed, 2147483647)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}
function vnoise(x, y, z, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const xf = x - xi, yf = y - yi, zf = z - zi
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf)
  const n = (dx, dy, dz) => hash3(xi + dx, yi + dy, zi + dz, seed)
  const x00 = lerp(n(0, 0, 0), n(1, 0, 0), u), x10 = lerp(n(0, 1, 0), n(1, 1, 0), u)
  const x01 = lerp(n(0, 0, 1), n(1, 0, 1), u), x11 = lerp(n(0, 1, 1), n(1, 1, 1), u)
  return lerp(lerp(x00, x10, v), lerp(x01, x11, v), w)
}
function fbm(x, y, z, seed) {
  let sum = 0, amp = 0.5, f = 1
  for (let i = 0; i < 4; i += 1) { sum += amp * vnoise(x * f, y * f, z * f, seed + i * 7); amp *= 0.5; f *= 2.03 }
  return sum / 0.9375
}
function rampColor(t) {
  // blue -> cyan -> pale cyan -> white
  if (t > 0.88) { const k = (t - 0.88) / 0.12; return [lerp(150, 255, k), lerp(225, 255, k), 255] }
  if (t > 0.45) { const k = (t - 0.45) / 0.43; return [lerp(30, 150, k), lerp(170, 225, k), 255] }
  const k = t / 0.45
  return [lerp(10, 30, k), lerp(70, 170, k), 255]
}
function plasmaSprite(size, seed) {
  const c = makeCanvas(size, size)
  const g = c.getContext('2d')
  const img = g.createImageData(size, size)
  const d = img.data
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const nx = ((px + 0.5) / size) * 2 - 1
      const ny = ((py + 0.5) / size) * 2 - 1
      const r = Math.hypot(nx, ny)
      const i = (py * size + px) * 4
      if (r >= 1) { d[i + 3] = 0; continue }
      const th = Math.atan2(ny, nx)
      const cx = Math.cos(th), cy = Math.sin(th)
      const n = fbm(cx * 1.7 + seed * 0.31, cy * 1.7 + seed * 0.13, r * 1.6 + seed * 0.07, seed)
      const n2 = fbm(cx * 3.4 + 9, cy * 3.4 + 4, r * 3 + seed, seed + 5)
      const edge = clamp(0.42 + 0.95 * (n - 0.5), 0.2, 0.64) // ragged, uneven boundary
      const core = smooth(edge + 0.3, edge - 0.26, r)
      const wisp = Math.exp(-Math.max(0, r - edge) * 4.2) * (0.3 + 1.0 * n2) * (1 - smooth(0.72, 1, r))
      const v = clamp(core * 0.84 + wisp * 0.5, 0, 1)
      const col = rampColor(clamp(v, 0, 1))
      d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2]
      d[i + 3] = clamp(v * 1.1, 0, 1) * (1 - smooth(0.88, 1, r)) * 255
    }
  }
  g.putImageData(img, 0, 0)
  return c
}
function raysSprite(size) {
  const c = makeCanvas(size, size)
  const g = c.getContext('2d')
  const img = g.createImageData(size, size)
  const d = img.data
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const nx = ((px + 0.5) / size) * 2 - 1
      const ny = ((py + 0.5) / size) * 2 - 1
      const r = Math.hypot(nx, ny)
      const i = (py * size + px) * 4
      if (r >= 1) { d[i + 3] = 0; continue }
      const th = Math.atan2(ny, nx)
      const ray = Math.pow(Math.max(0, fbm(Math.cos(th) * 4 + 1.1, Math.sin(th) * 4 + 2.2, 0, 11) * 1.7 - 0.55), 2)
      const radial = smooth(0.16, 0.34, r) * (1 - smooth(0.5, 0.98, r))
      const v = clamp(ray * radial * 2.4, 0, 1)
      d[i] = 190; d[i + 1] = 240; d[i + 2] = 255; d[i + 3] = v * 255
    }
  }
  g.putImageData(img, 0, 0)
  return c
}


/** Soft-edged beam cross-section texture, periodic along the beam. Turbulence is baked in as smooth width
 *  modulation of each glow layer (so edges stay soft, never hard-clipped), and scrolled along the beam at
 *  draw time. Texture height covers +-70 "canvas-360 px" around the beam axis. */
const BEAM_UNITS = 70
function beamTexture() {
  const W = 1024
  const H = 256
  const c = makeCanvas(W, H)
  const g = c.getContext('2d')
  g.globalCompositeOperation = 'lighter'
  const texelsPerUnit = H / (2 * BEAM_UNITS)
  const layers = [
    { half: 57, a: 1, turb: 0.12, p: 0, stops: [[0, 'rgba(37,99,235,0)'], [0.28, 'rgba(37,99,235,0.45)'], [0.5, 'rgba(96,165,250,0.7)'], [0.72, 'rgba(37,99,235,0.45)'], [1, 'rgba(37,99,235,0)']] },
    { half: 34.8, a: 1, turb: 0.2, p: 0.31, stops: [[0, 'rgba(34,211,238,0)'], [0.25, 'rgba(34,211,238,0.8)'], [0.5, 'rgba(190,245,255,0.95)'], [0.75, 'rgba(34,211,238,0.8)'], [1, 'rgba(34,211,238,0)']] },
    { half: 34.8, a: 0.7, turb: 0.26, p: 0.63, stops: [[0, 'rgba(120,230,255,0)'], [0.5, 'rgba(200,250,255,0.55)'], [1, 'rgba(120,230,255,0)']] },
    { half: 17.4, a: 1, turb: 0.14, p: 0.8, stops: [[0, 'rgba(255,255,255,0)'], [0.2, 'rgba(255,255,255,0.9)'], [0.38, 'rgba(255,255,255,1)'], [0.62, 'rgba(255,255,255,1)'], [0.8, 'rgba(255,255,255,0.9)'], [1, 'rgba(255,255,255,0)']] },
  ]
  for (let x = 0; x < W; x += 1) {
    const u = x / W
    layers.forEach((L) => {
      const wv = 1 + L.turb * (0.55 * Math.sin(TAU * (3 * u + L.p)) + 0.3 * Math.sin(TAU * (7 * u + L.p * 2)) + 0.15 * Math.sin(TAU * (15 * u + L.p * 3)))
      const h = L.half * wv * texelsPerUnit
      const grad = g.createLinearGradient(0, H / 2 - h, 0, H / 2 + h)
      L.stops.forEach(([o, col]) => grad.addColorStop(o, col))
      g.globalAlpha = L.a
      g.fillStyle = grad
      g.fillRect(x, 0, 1, H)
    })
  }
  g.globalAlpha = 1
  return c
}


function buildSprites() {

  // Turbulent plasma sprites for the charge ball: a white-hot ragged mass with a cyan fringe, as in the video.
  // Generated once at load time from fractal noise (never per frame). Three different seeds are layered and
  // rotated at different speeds, so the edge keeps shifting smoothly.
  const plasma = [11, 23, 37].map((seed) => plasmaSprite(192, seed))
  const rays = raysSprite(192)

  SPR = {
    white: radialSprite(128, [[0, 'rgba(255,255,255,1)'], [0.25, 'rgba(255,255,255,0.55)'], [0.6, 'rgba(255,255,255,0.12)'], [1, 'rgba(255,255,255,0)']]),
    cyan: radialSprite(128, [[0, 'rgba(235,252,255,1)'], [0.2, 'rgba(120,225,255,0.7)'], [0.55, 'rgba(40,150,255,0.25)'], [1, 'rgba(30,100,255,0)']]),
    blue: radialSprite(128, [[0, 'rgba(200,225,255,0.95)'], [0.3, 'rgba(70,130,255,0.5)'], [0.7, 'rgba(40,80,255,0.12)'], [1, 'rgba(30,60,255,0)']]),
    gold: radialSprite(128, [[0, 'rgba(255,255,230,1)'], [0.22, 'rgba(255,225,90,0.75)'], [0.6, 'rgba(255,170,20,0.25)'], [1, 'rgba(255,140,0,0)']]),
    plasma,
    rays,
    beam: beamTexture(),
    ring: radialSprite(256, [[0, 'rgba(255,255,255,0)'], [0.74, 'rgba(255,255,255,0)'], [0.87, 'rgba(255,255,255,0.9)'], [0.94, 'rgba(180,230,255,0.35)'], [1, 'rgba(255,255,255,0)']]),
  }
}

function blit(ctx, sprite, x, y, w, h = w, alpha = 1) {
  if (alpha <= 0.003) return
  ctx.globalAlpha = alpha
  ctx.drawImage(sprite, x - w / 2, y - h / 2, w, h)
}

/* ------------------------------------------------------------------ pooled particles */

function makePool(n) {
  return {
    n,
    cur: 0,
    x: new Float32Array(n), y: new Float32Array(n),
    vx: new Float32Array(n), vy: new Float32Array(n),
    life: new Float32Array(n), max: new Float32Array(n),
    size: new Float32Array(n), kind: new Uint8Array(n),
  }
}

function spawn(pool, x, y, vx, vy, life, size, kind = 0) {
  let i = pool.cur
  for (let k = 0; k < pool.n; k += 1) {
    const j = (pool.cur + k) % pool.n
    if (pool.life[j] <= 0) { i = j; break }
  }
  pool.x[i] = x; pool.y[i] = y; pool.vx[i] = vx; pool.vy[i] = vy
  pool.life[i] = life; pool.max[i] = life; pool.size[i] = size; pool.kind[i] = kind
  pool.cur = (i + 1) % pool.n
}

function stepPool(pool, dt, gy = 0, drag = 0) {
  const damping = Math.exp(-drag * dt)
  for (let i = 0; i < pool.n; i += 1) {
    if (pool.life[i] <= 0) continue
    pool.life[i] -= dt
    pool.vy[i] += gy * dt
    pool.vx[i] *= damping
    pool.vy[i] *= damping
    pool.x[i] += pool.vx[i] * dt
    pool.y[i] += pool.vy[i] * dt
  }
}

function drawPool(ctx, pool, sprites, alpha = 1) {
  for (let i = 0; i < pool.n; i += 1) {
    if (pool.life[i] <= 0) continue
    const t = pool.life[i] / pool.max[i]
    const a = Math.sin(clamp(t, 0, 1) * Math.PI * 0.5 + 0.0) * alpha
    const s = pool.size[i] * (0.5 + 0.5 * t)
    blit(ctx, sprites[pool.kind[i]], pool.x[i], pool.y[i], s, s, a)
  }
}

/* ------------------------------------------------------------------ per fighter state */

function createFx(id) {
  return {
    id,
    prevState: 'READY',
    prevSsj: false,
    prevPower: 'READY',
    ball: { x: 0, y: 0, r: 0, a: 0, spin: 0 },
    beamAngle: null,
    flash: 0,
    flashGold: 0,
    bounce: 0,
    bounceWarm: 0,
    rings: [],
    callout: { text: '', pop: 0 },
    stars: Array.from({ length: 56 }, () => ({ u: Math.random(), v: Math.random(), phase: Math.random() * TAU, speed: 0.9 + Math.random() * 2.2, size: 0.8 + Math.random() * 1.5 })),
    embers: makePool(110),
    vortex: { n: 60, ang: new Float32Array(60), rad: new Float32Array(60), w: new Float32Array(60), on: new Uint8Array(60), cur: 0 },
    time: 0,
  }
}
const fxList = [createFx(0), createFx(1)]

/** Builds the procedural sprites up front (call when a session starts) so the first frame never hitches. */
export function prepareDbzRenderer() {
  if (!SPR) buildSprites()
}

export function resetDbzRenderer() {
  fxList[0] = createFx(0)
  fxList[1] = createFx(1)
}

function addRing(fx, x, y, maxR, life, width, color) {
  if (fx.rings.length > 10) fx.rings.shift()
  fx.rings.push({ x, y, age: 0, life, maxR, width, color })
}

/* ------------------------------------------------------------------ geometry helpers */

function getBodyBox(pose, width, height, mirror) {
  const vis = (p, m = 0.3) => p && (p.visibility ?? p.presence ?? 1) > m
  const ls = pose[11]
  const rs = pose[12]
  const shoulder = toScreen({ x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 }, width, height, mirror)
  const sw = Math.max(40, Math.hypot((ls.x - rs.x) * width, (ls.y - rs.y) * height))
  const nose = vis(pose[0]) ? toScreen(pose[0], width, height, mirror) : { x: shoulder.x, y: shoulder.y - sw * 0.85 }
  const hips = vis(pose[23], 0.35) && vis(pose[24], 0.35)
    ? toScreen({ x: (pose[23].x + pose[24].x) / 2, y: (pose[23].y + pose[24].y) / 2 }, width, height, mirror)
    : { x: shoulder.x, y: shoulder.y + sw * 1.5 }
  const ankleYs = [27, 28].filter((i) => vis(pose[i], 0.35)).map((i) => toScreen(pose[i], width, height, mirror).y)
  const top = nose.y - sw * 0.75
  const bottom = Math.min(height * 1.04, ankleYs.length ? Math.max(...ankleYs) + sw * 0.2 : hips.y + sw * 2.4)
  return { cx: (shoulder.x + hips.x) / 2, top, bottom: Math.max(bottom, top + sw * 2), halfW: sw * 1.4, sw, head: { x: nose.x, y: nose.y - sw * 0.28 }, shoulder, hips }
}

/* ------------------------------------------------------------------ main entry */

export function renderDbzArena(ctx, width, height, fighters, mirror = false, tick = 0, deltaSeconds = 1 / 60) {
  if (!SPR) buildSprites()
  if (!SPR) return
  const dt = clamp(deltaSeconds, 0, 0.05)
  const time = tick / 60
  const unit = height / 720

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  const ctxs = []
  fighters.forEach((fighter, index) => {
    if (!fighter) return
    const fx = fxList[fighter.id ?? index] || fxList[0]
    fx.time = time
    const hasBody = Boolean(fighter.pose && fighter.framing && fighter.framing.mode !== 'NO_BODY')
    const rig = hasBody ? computeHandRig(fighter.pose) : null
    const originN = rig ? rig.palmCenter : fighter.handCenter
    const origin = originN ? toScreen(originN, width, height, mirror) : null
    const aimN = rig?.aim || fighter.beamDirection || { x: mirror ? 1 : -1, y: 0 }
    const aim = { x: mirror ? -aimN.x : aimN.x, y: aimN.y }
    const box = hasBody ? getBodyBox(fighter.pose, width, height, mirror) : null
    // gap between the two wrists (the most reliable tracking points) in canvas pixels; decides the ball size
    let gapPx = 0
    if (hasBody && fighter.pose[15] && fighter.pose[16]) {
      const lw = toScreen(fighter.pose[15], width, height, mirror)
      const rw = toScreen(fighter.pose[16], width, height, mirror)
      gapPx = Math.hypot(lw.x - rw.x, lw.y - rw.y)
    }
    ctxs.push({ fighter, fx, origin, aim, box, hasBody, gapPx })
    detectTransitions(fx, fighter, origin, box, unit, height)
    updateEnvelopes(fx, fighter, dt)
  })

  // 1) room / environment bounce light (behind everything else)
  ctxs.forEach((c) => drawRoomLight(ctx, width, height, c, unit))

  // 2) body effects: aura, cocoon, stars
  ctxs.forEach((c) => {
    if (!c.box) return
    const { fighter, fx, box } = c
    drawStars(ctx, box, fx, fighter, dt)
    const power = fighter.powerState === 'POWERING_UP' && !fighter.isSuperSaiyan
    if (power) drawCocoon(ctx, c)
    if (fighter.isSuperSaiyan) drawSaiyanAura(ctx, c, dt, unit)
  })

  // 3) combat: orb, beam, rings, sparks
  ctxs.forEach((c) => {
    const { fighter, fx, origin } = c
    if (origin) {
      updateOrb(fx, fighter, origin, c.gapPx, height, dt)
      drawChargeOrb(ctx, c, height / 360, dt)
      if (fighter.state === 'FIRING' || fighter.state === 'RECOVER') drawBeam(ctx, width, height, c, dt)
    }
    drawRings(ctx, fx, dt)
  })

  // 4) screen-space flashes and edge light
  ctxs.forEach(({ fx }) => drawScreenFlash(ctx, width, height, fx))
  ctxs.forEach(({ fighter }) => { if (fighter.state === 'FIRING') drawEdgeLight(ctx, width, height, fighter, time) })

  ctx.restore()

  // 5) comic text (normal blending)
  ctxs.forEach(({ fighter, fx }) => drawCallouts(ctx, width, fighter, fx, time, dt))
}

/* ------------------------------------------------------------------ transitions & envelopes */

function detectTransitions(fx, fighter, origin, box, unit, height) {
  const state = fighter.state
  if (state !== fx.prevState) {
    if (state === 'FIRING' && origin) {
      fx.flash = 1
      fx.bounceWarm = Math.max(fx.bounceWarm, fighter.isSuperSaiyan ? 0.5 : 0)
      addRing(fx, origin.x, origin.y, height * 0.3, 0.6, 3.4 * (height / 360), 0) // one thin expanding ring
    }
    fx.prevState = state
  }
  const ssj = Boolean(fighter.isSuperSaiyan)
  if (ssj && !fx.prevSsj && box) {
    fx.flashGold = 1
    fx.bounceWarm = 1
    const cy = (box.top + box.bottom) / 2
    addRing(fx, box.cx, cy, height * 0.62, 0.9, 20 * unit, 1)
    addRing(fx, box.cx, cy, height * 0.42, 0.7, 10 * unit, 2)
    addRing(fx, box.cx, cy, height * 0.3, 0.55, 6 * unit, 1)
    for (let i = 0; i < 60; i += 1) {
      const a = Math.random() * TAU
      const sp = (120 + Math.random() * 480) * unit
      spawn(fx.embers, box.cx, cy, Math.cos(a) * sp, Math.sin(a) * sp - 80 * unit, 0.9 + Math.random() * 1.2, (8 + Math.random() * 14) * unit, 0)
    }
  }
  fx.prevSsj = ssj
}

function updateEnvelopes(fx, fighter, dt) {
  const firing = fighter.state === 'FIRING'
  const recover = fighter.state === 'RECOVER'
  const target = firing ? 1 : recover ? clamp(fighter.beamAlpha ?? 0, 0, 1) * 0.55 : 0
  fx.bounce = damp(fx.bounce, target, firing ? 18 : recover ? 6 : 40, dt)
  fx.flash = Math.max(0, fx.flash - dt / 0.24)
  fx.flashGold = Math.max(0, fx.flashGold - dt / 0.55)
  const warmTarget = fighter.isSuperSaiyan ? 0.16 : 0
  fx.bounceWarm = fx.bounceWarm > warmTarget ? Math.max(warmTarget, fx.bounceWarm - dt / 1.4) : damp(fx.bounceWarm, warmTarget, 3, dt)
}

/* ------------------------------------------------------------------ environment light */

function drawRoomLight(ctx, width, height, c, unit) {
  const { fighter, fx, origin, aim } = c
  const t = fx.time
  if (fx.bounce > 0.01 && origin) {
    const flicker = 0.9 + 0.1 * Math.sin(t * 38) + 0.05 * Math.sin(t * 91)
    const k = fx.bounce * flicker
    // broad cool wash across the whole room
    ctx.globalAlpha = 1
    ctx.fillStyle = `rgba(110,180,255,${0.055 * k})`
    ctx.fillRect(0, 0, width, height)
    // light pooling around the hands
    blit(ctx, SPR.cyan, origin.x, origin.y, Math.max(width, height) * 2.0, Math.max(width, height) * 2.0, 0.26 * k)
    // wall lit along the beam path
    const angle = Math.atan2(aim.y, aim.x)
    const len = Math.hypot(width, height) * 1.25
    ctx.save()
    ctx.translate(origin.x, origin.y)
    ctx.rotate(angle)
    blit(ctx, SPR.white, len * 0.5, 0, len * 1.05, height * 0.5, 0.34 * k)
    blit(ctx, SPR.cyan, len * 0.5, 0, len * 1.05, height * 0.95, 0.3 * k)
    ctx.restore()
  }
  if (fx.bounceWarm > 0.01) {
    const pulse = 0.88 + 0.12 * Math.sin(t * 7)
    ctx.globalAlpha = 1
    ctx.fillStyle = `rgba(255,196,70,${0.22 * fx.bounceWarm * pulse})`
    ctx.fillRect(0, 0, width, height)
    if (c.box) blit(ctx, SPR.gold, c.box.cx, (c.box.top + c.box.bottom) / 2, height * 2, height * 2, 0.35 * fx.bounceWarm * pulse)
  }
  void fighter
  void unit
}

function drawScreenFlash(ctx, width, height, fx) {
  if (fx.flash > 0.01) {
    ctx.globalAlpha = 1
    ctx.fillStyle = `rgba(255,255,255,${0.7 * fx.flash * fx.flash})`
    ctx.fillRect(0, 0, width, height)
  }
  if (fx.flashGold > 0.01) {
    ctx.globalAlpha = 1
    ctx.fillStyle = `rgba(255,248,215,${0.85 * Math.pow(fx.flashGold, 1.5)})`
    ctx.fillRect(0, 0, width, height)
  }
}

function drawEdgeLight(ctx, width, height, fighter, time) {
  const burst = clamp(1 - (fighter.fireElapsed || 0) / 0.4, 0, 1)
  const pulse = 0.1 + Math.sin(time * 27) * 0.03 + burst * 0.28
  const e = Math.round(Math.min(width, height) * 0.13)
  ctx.globalAlpha = 1
  const edge = (x0, y0, x1, y1, rx, ry, rw, rh, color) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1)
    g.addColorStop(0, `${color} ${pulse})`)
    g.addColorStop(1, `${color} 0)`)
    ctx.fillStyle = g
    ctx.fillRect(rx, ry, rw, rh)
  }
  edge(0, 0, 0, e, 0, 0, width, e, 'rgba(56,189,248,')
  edge(0, height, 0, height - e, 0, height - e, width, e, 'rgba(37,99,235,')
  edge(0, 0, e, 0, 0, 0, e, height, 'rgba(34,211,238,')
  edge(width, 0, width - e, 0, width - e, 0, e, height, 'rgba(34,211,238,')
}

/* ------------------------------------------------------------------ body dots */

// Small pinpoint dots on the body, only while charging / firing / powering up (as in the reference video).
// Nothing is drawn while idle, and there are no flares or crosses.
function drawStars(ctx, box, fx, fighter, dt) {
  const active = fighter.state === 'CHARGING' || fighter.state === 'FIRING' || fighter.state === 'RECOVER' ||
    fighter.powerState === 'POWERING_UP' || fighter.isSuperSaiyan
  if (!active) return
  const gold = fighter.isSuperSaiyan || fighter.powerState === 'POWERING_UP'
  const t = fx.time
  ctx.globalAlpha = 1
  ctx.fillStyle = gold ? 'rgba(255,236,140,0.85)' : 'rgba(200,238,255,0.8)'
  ctx.beginPath()
  fx.stars.forEach((s) => {
    if (fighter.isSuperSaiyan) { s.v -= dt * 0.04 * s.speed; if (s.v < 0) s.v += 1 }
    const spread = 0.35 + 0.65 * Math.sin(s.v * Math.PI)
    const x = box.cx + (s.u - 0.5) * 2 * box.halfW * 0.7 * spread
    const y = box.top + s.v * (box.bottom - box.top)
    const tw = 0.4 + 0.6 * Math.pow(Math.max(0, Math.sin(t * s.speed * 3 + s.phase)), 2)
    const r = Math.max(1, s.size * 0.8 * tw)
    ctx.moveTo(x + r, y)
    ctx.arc(x, y, r, 0, TAU)
  })
  ctx.fill()
}

/* ------------------------------------------------------------------ charge orb */

// The ball's size follows the gap between your two hands: hands apart = bigger ball, hands closer = smaller
// ball. It never grows on its own while charging.
function updateOrb(fx, fighter, origin, gapPx, height, dt) {
  const ball = fx.ball
  const charging = fighter.state === 'CHARGING'
  if (charging) {
    const targetR = clamp(gapPx * 0.575, height * 0.035, height * 0.32)
    if (ball.a < 0.03) ball.r = targetR // appears at the size your hands are asking for
    ball.r = damp(ball.r, targetR, 40, dt) // follows the hands in both directions (~25 ms)
    ball.a = damp(ball.a, 1, 30, dt)
  } else {
    ball.a = damp(ball.a, 0, 30, dt) // gone almost immediately when the charge ends or the hands leave
  }
  // The ball sits exactly between the palms: no positional smoothing, so it never trails the hands
  ball.x = origin.x
  ball.y = origin.y
  ball.spin += dt
}

function drawChargeOrb(ctx, c, S, dt) {
  const { fighter, fx } = c
  const ball = fx.ball
  if (ball.a < 0.015 || ball.r < 2) return
  const charge = clamp((fighter.charge || 0) / 100, 0, 1)
  const { x, y } = ball
  const t = fx.time
  const R = ball.r * (1 + 0.04 * Math.sin(t * 22) + 0.02 * Math.sin(t * 57))
  const bright = ball.a // size AND brightness depend only on the hands: charging never makes the ball grow

  // wide glow around the ball
  blit(ctx, SPR.cyan, x, y, R * 5.6, R * 5.6, 0.7 * bright)
  blit(ctx, SPR.blue, x, y, R * 3.8, R * 3.8, 0.65 * bright)

  // three turbulent plasma layers, rotating at different speeds
  const layers = [[0, 0.9, 3.6, 0.62], [1, -1.35, 3.3, 0.55], [2, 2.2, 3.0, 0.5]]
  layers.forEach(([idx, speed, size, alpha]) => {
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(ball.spin * speed + idx * 2.1)
    const wobble = 1 + 0.05 * Math.sin(t * (6 + idx * 2.3) + idx)
    ctx.globalAlpha = alpha * bright
    ctx.drawImage(SPR.plasma[idx], (-R * size * wobble) / 2, (-R * size * wobble) / 2, R * size * wobble, R * size * wobble)
    ctx.restore()
  })

  // ragged cyan wisps radiating from the edge
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(ball.spin * 0.7)
  ctx.globalAlpha = 0.3 * bright
  ctx.drawImage(SPR.rays, -R * 1.7, -R * 1.7, R * 3.4, R * 3.4)
  ctx.restore()

  // white-hot core
  blit(ctx, SPR.white, x, y, R * 1.5, R * 1.5, 0.55 * bright)
  blit(ctx, SPR.white, x, y, R * 0.8, R * 0.8, 0.75 * bright)

  // thin faint spinning ring around the ball
  ctx.globalAlpha = 0.28 * bright
  ctx.strokeStyle = 'rgba(190,240,255,1)'
  ctx.lineWidth = Math.max(1, 1.1 * S)
  ctx.beginPath()
  ctx.arc(x, y, R * 1.55, ball.spin * 1.6, ball.spin * 1.6 + Math.PI * 1.55)
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(x, y, R * 1.55, ball.spin * 1.6 + Math.PI * 1.75, ball.spin * 1.6 + TAU - 0.1)
  ctx.stroke()

  // small particles pulled in towards the ball
  const v = fx.vortex
  const spawnRate = (10 + charge * 30) * dt
  let toSpawn = Math.floor(spawnRate) + (Math.random() < spawnRate % 1 ? 1 : 0)
  for (let i = 0; i < v.n && toSpawn > 0; i += 1) {
    if (v.on[i]) continue
    v.on[i] = 1
    v.ang[i] = Math.random() * TAU
    v.rad[i] = R * (2.3 + Math.random() * 1.4)
    v.w[i] = 2.4 + Math.random() * 2.4
    toSpawn -= 1
  }
  for (let i = 0; i < v.n; i += 1) {
    if (!v.on[i]) continue
    const k = clamp(1 - v.rad[i] / (R * 3.7), 0, 1)
    v.ang[i] += v.w[i] * (1 + k * 3) * dt
    v.rad[i] -= (R * 1.4 + R * 2.2 * k) * dt
    if (v.rad[i] < R * 0.6) { v.on[i] = 0; continue }
    const size = (3.5 + 4 * k) * S
    blit(ctx, i % 3 === 0 ? SPR.white : SPR.cyan, x + Math.cos(v.ang[i]) * v.rad[i], y + Math.sin(v.ang[i]) * v.rad[i] * 0.92, size, size, (0.35 + 0.65 * k) * bright)
  }
  if (ball.a < 0.02) v.on.fill(0)
}

/* ------------------------------------------------------------------ Kamehameha beam */

/** Thin curving lightning branches (like the crackle around the hands in the video). */
function drawTendril(ctx, rand, len, k, alpha) {
  const steps = 7
  let x = 0
  let y = 0
  let ang = rand() * TAU
  const pts = [[0, 0]]
  for (let i = 0; i < steps; i += 1) {
    ang += (rand() - 0.5) * 0.9
    x += (Math.cos(ang) * len) / steps
    y += (Math.sin(ang) * len) / steps
    pts.push([x, y])
  }
  const stroke = (list, w, col) => {
    ctx.lineWidth = w
    ctx.strokeStyle = col
    ctx.beginPath()
    list.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)))
    ctx.stroke()
  }
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  stroke(pts, 1.8 * k, `rgba(90,200,255,${0.5 * alpha})`)
  stroke(pts, 0.8 * k, `rgba(255,255,255,${0.9 * alpha})`)
  // one short side branch
  const bi = 2 + Math.floor(rand() * 3)
  const [bx, by] = pts[bi]
  const bang = Math.atan2(pts[bi + 1][1] - by, pts[bi + 1][0] - bx) + (rand() < 0.5 ? 0.9 : -0.9)
  const branch = [[bx, by], [bx + Math.cos(bang) * len * 0.22, by + Math.sin(bang) * len * 0.22], [bx + Math.cos(bang + 0.3) * len * 0.4, by + Math.sin(bang + 0.3) * len * 0.4]]
  stroke(branch, 1.3 * k, `rgba(90,200,255,${0.45 * alpha})`)
  stroke(branch, 0.6 * k, `rgba(255,255,255,${0.8 * alpha})`)
}

function drawBeam(ctx, width, height, c, dt) {
  const { fighter, fx, origin, aim } = c
  const t = fx.time
  const targetAngle = Math.atan2(aim.y, aim.x)
  if (fx.beamAngle === null || fighter.state === 'FIRING' && (fighter.fireElapsed || 0) < 0.04) fx.beamAngle = targetAngle
  else {
    let d = targetAngle - fx.beamAngle
    while (d > Math.PI) d -= TAU
    while (d < -Math.PI) d += TAU
    fx.beamAngle += d * (1 - Math.exp(-dt * 70)) // ~14 ms: effectively instant, just removes 1-frame jitter
  }

  const k = (height / 360) * 1.4 // widths are px on a 360 px tall canvas (x1.4, measured against the reference video)
  const recover = fighter.state === 'RECOVER'
  const p = recover ? clamp(1 - (fighter.beamAlpha ?? 0), 0, 1) : 0 // 0..1 over the recover window
  const elapsed = fighter.fireElapsed || 0
  const grow = recover ? 1 : easeOut(elapsed / 0.18)
  const startup = 1 + 0.3 * Math.max(0, 1 - elapsed / 0.35)
  const ssj = fighter.isSuperSaiyan ? 1.15 : 1
  // Recover, measured from the reference video: the beam thins smoothly (about 54% after 0.1 s, 29% after
  // 0.2 s, 10% after 0.35 s) as a full-length filament, then is gone at ~0.45 s.
  const tau = p * 0.8 // seconds since the recover phase started
  const taper = recover ? Math.max(0.03, Math.exp(-6 * tau)) : 1
  const lengthMul = recover ? 1 : grow
  const alpha = recover ? 1 - smooth(0.36, 0.46, tau) : 1
  const widthScale = taper * startup * ssj * k * (1 + 0.03 * Math.sin(t * 42))
  const length = Math.hypot(width, height) * 1.25 * lengthMul
  if (length < 4 || alpha <= 0.01) return

  ctx.save()
  ctx.translate(origin.x, origin.y)
  ctx.rotate(fx.beamAngle)

  // soft, turbulent beam body: scrolls the pre-rendered texture along the beam
  const tex = SPR.beam
  const TW = tex.width
  const TH = tex.height
  const halfH = BEAM_UNITS * widthScale
  const pxPerTexel = k * 1.0
  const scroll = (t * 140) % TW
  // draws texture slice [xa, xb] of the beam with a given half-height and alpha
  const slice = (xa, xb, hh, a) => {
    let x = xa
    while (x < xb - 0.01) {
      const tex0 = (x / pxPerTexel + scroll) % TW
      const srcW = Math.min(TW - tex0, (xb - x) / pxPerTexel)
      const dw = srcW * pxPerTexel
      if (dw < 0.25) break
      ctx.globalAlpha = a
      ctx.drawImage(tex, tex0, 0, srcW, TH, x, -hh, dw, hh * 2)
      x += dw
    }
  }
  // the beam grows out of the hands: fades in and widens over the first stretch (no hard start edge)
  const fadeLen = Math.min(length, 70 * k)
  const step = Math.max(1.5, 1.6 * k)
  for (let xa = 0; xa < fadeLen; xa += step) {
    const xb = Math.min(fadeLen, xa + step)
    const f = smooth(0, fadeLen, (xa + xb) / 2)
    slice(xa, xb, halfH * lerp(0.5, 1, f), alpha * f)
  }
  if (length > fadeLen) slice(fadeLen, length, halfH, alpha)

  if (!recover || tau < 0.3) {
    const live = recover ? 1 - smooth(0, 0.3, tau) : 1
    const rand = rng(Math.floor(t * 30) * 4099 + fx.id * 53)
    // bright flare where the beam leaves the hands
    const flare = 40 * k * startup * live * (1 + 0.08 * Math.sin(t * 66))
    ctx.globalAlpha = 1
    blit(ctx, SPR.white, 0, 0, flare * 1.3, flare * 1.3, 0.95 * live)
    blit(ctx, SPR.cyan, 0, 0, flare * 3, flare * 3, 0.7 * live)
    // thin crackling branches off the hands
    for (let i = 0; i < 5; i += 1) drawTendril(ctx, rand, (26 + rand() * 40) * k * live, k, live)
  }
  ctx.restore()
}

/* ------------------------------------------------------------------ shockwave rings */

function drawRings(ctx, fx, dt) {
  for (let i = fx.rings.length - 1; i >= 0; i -= 1) {
    const ring = fx.rings[i]
    ring.age += dt
    const u = ring.age / ring.life
    if (u >= 1) { fx.rings.splice(i, 1); continue }
    const e = easeOut(u)
    const r = Math.max(6, ring.maxR * e)
    const a = Math.pow(1 - u, 1.6)
    const warm = ring.color === 1
    const white = ring.color === 2
    // soft glow ring sprite + crisp 1-3px ring on top
    blit(ctx, SPR.ring, ring.x, ring.y, r * 2.25, r * 2.25, 0.5 * a)
    ctx.globalAlpha = a
    ctx.strokeStyle = white ? 'rgba(255,255,255,0.95)' : warm ? 'rgba(255,225,110,0.95)' : 'rgba(170,230,255,0.95)'
    ctx.lineWidth = Math.max(1.5, ring.width * (1 - u))
    ctx.beginPath()
    ctx.arc(ring.x, ring.y, r, 0, TAU)
    ctx.stroke()
  }
}

/* ------------------------------------------------------------------ power-up (blue -> gold energy pillars) */

function drawCocoon(ctx, c) {
  const { fighter, fx, box } = c
  const power = clamp(fighter.powerProgress || 0, 0, 1)
  const gold = smooth(0.25, 0.95, power)
  const t = fx.time
  const cy = (box.top + box.bottom) / 2
  const h = box.bottom - box.top
  const flick = 0.85 + 0.15 * Math.sin(t * 33)

  // soft glow around the body, blue cross-fading to gold
  blit(ctx, SPR.blue, box.cx, cy, box.halfW * 3.1, h * 1.35, (1 - gold) * (0.3 + 0.45 * power) * flick)
  blit(ctx, SPR.gold, box.cx, cy, box.halfW * 3.1, h * 1.35, gold * (0.3 + 0.5 * power) * flick)

  // tall glowing energy columns on both sides of the body
  for (let side = -1; side <= 1; side += 2) {
    for (let n = 0; n < 2; n += 1) {
      const fl = 0.75 + 0.25 * Math.sin(t * 54 + side * 2 + n * 3)
      const x = box.cx + side * box.halfW * (0.95 + n * 0.32)
      const w = box.sw * (n === 0 ? 0.95 : 0.6) * (0.55 + power * 0.45)
      const top = box.top - h * 0.25
      const g = ctx.createLinearGradient(x - w, 0, x + w, 0)
      const edgeCol = gold > 0.5 ? 'rgba(255,215,70,0)' : 'rgba(90,190,255,0)'
      const midCol = gold > 0.5 ? `rgba(255,225,100,${0.62 * fl})` : `rgba(130,210,255,${0.62 * fl})`
      g.addColorStop(0, edgeCol)
      g.addColorStop(0.38, midCol)
      g.addColorStop(0.5, `rgba(255,255,255,${0.8 * fl})`)
      g.addColorStop(0.62, midCol)
      g.addColorStop(1, edgeCol)
      ctx.globalAlpha = 1
      ctx.fillStyle = g
      ctx.fillRect(x - w, top, w * 2, box.bottom + h * 0.05 - top)
    }
  }
}

/* ------------------------------------------------------------------ Super Saiyan aura */

// As in the reference video: one tall, smooth, glowing golden ellipse around the whole body,
// a golden glow on the head, and small gold dots drifting up. The person stays fully visible inside.
function drawSaiyanAura(ctx, c, dt, unit) {
  const { fighter, fx, box } = c
  const t = fx.time
  const I = clamp((fighter.auraTimer || 0) / 1.5, 0, 1)
  if (I <= 0.01) return

  const sw = box.sw
  const top = box.top - sw * 0.9
  const bottom = box.bottom + sw * 0.6
  const cx = box.cx
  const cy = (top + bottom) / 2
  const ry = (bottom - top) / 2
  const rx = sw * 1.05

  // soft golden haze inside the ring
  blit(ctx, SPR.gold, cx, cy, rx * 2.4, ry * 2.4, 0.2 * I)

  // the ellipse ring: wide glow -> body -> white-hot edge
  const rings = [
    { w: sw * 0.75, a: 0.16, color: 'rgb(255,170,0)', wob: 1 },
    { w: sw * 0.42, a: 0.42, color: 'rgb(255,196,10)', wob: 1 },
    { w: sw * 0.2, a: 0.85, color: 'rgb(255,222,50)', wob: 0.8 },
    { w: Math.max(2, sw * 0.05), a: 0.8, color: 'rgb(255,250,215)', wob: 0.6 },
  ]
  rings.forEach((ring) => {
    ctx.lineWidth = Math.max(2, ring.w)
    ctx.strokeStyle = ring.color
    ctx.globalAlpha = ring.a * I
    ctx.beginPath()
    for (let i = 0; i <= 72; i += 1) {
      const th = (i / 72) * TAU
      const wave = 1 + ring.wob * (0.012 * Math.sin(th * 6 - t * 7) + 0.008 * Math.sin(th * 11 + t * 9))
      const x = cx + Math.cos(th) * rx * wave
      const y = cy + Math.sin(th) * ry * wave
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.closePath()
    ctx.stroke()
  })

  // golden glow on the head (the hair)
  blit(ctx, SPR.gold, box.head.x, box.head.y - sw * 0.38, sw * 1.05, sw * 0.85, 0.7 * I)
  blit(ctx, SPR.white, box.head.x, box.head.y - sw * 0.42, sw * 0.42, sw * 0.32, 0.35 * I)

  // small gold dots drifting up inside and around the ring
  const rate = 55 * dt
  let n = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0)
  while (n-- > 0) {
    const th = Math.random() * TAU
    const rr = Math.sqrt(Math.random()) * 1.12
    spawn(fx.embers, cx + Math.cos(th) * rx * rr, cy + Math.sin(th) * ry * rr * 0.92, (Math.random() - 0.5) * 24 * unit, -(25 + Math.random() * 70) * unit, 1 + Math.random() * 1.4, (9 + Math.random() * 12) * unit, 0)
  }
  stepPool(fx.embers, dt, 0, 0.3)
  drawPool(ctx, fx.embers, [SPR.gold], I)
}

/* ------------------------------------------------------------------ comic text */

function drawCallouts(ctx, width, fighter, fx, time, dt) {
  let text = ''
  let opts = {}
  if (fighter.splashTimer > 0 && fighter.isSuperSaiyan) {
    text = 'SUPER SAIYAN!'
    opts = { big: true, subtitle: `Player ${fighter.id + 1} broke the limit`, gold: true }
  } else if (fighter.state === 'FIRING') text = 'HAAAA!'
  else if (fighter.state === 'CHARGING' && fighter.comicCallout) text = fighter.comicCallout
  if (text !== fx.callout.text) {
    fx.callout.text = text
    fx.callout.pop = 1
  }
  fx.callout.pop = Math.max(0, fx.callout.pop - dt / 0.22)
  if (!text) return
  const pop = fx.callout.pop
  const scale = 1 + 0.38 * pop * pop

  ctx.save()
  ctx.globalCompositeOperation = 'source-over'
  ctx.globalAlpha = 1
  ctx.translate(width / 2, (opts.big ? 64 : 50) + Math.sin(time * 33) * 1.5)
  ctx.rotate(-0.04)
  ctx.scale(scale, scale)
  ctx.font = `italic 900 ${opts.big ? 46 : 40}px "Barlow Condensed", Impact, "Arial Black", sans-serif`
  ctx.textAlign = 'center'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 11
  ctx.strokeStyle = opts.gold ? 'rgba(250,204,21,0.35)' : 'rgba(56,189,248,0.35)'
  ctx.strokeText(text, 0, 0)
  ctx.lineWidth = 6
  ctx.strokeStyle = '#090d16'
  ctx.strokeText(text, 0, 0)
  ctx.fillStyle = '#ffffff'
  ctx.fillText(text, 0, 0)
  if (opts.subtitle) {
    ctx.rotate(0.04)
    ctx.font = '700 16px Inter, system-ui, sans-serif'
    ctx.lineWidth = 4
    ctx.strokeStyle = 'rgba(9,13,22,0.9)'
    ctx.strokeText(opts.subtitle, 0, 28)
    ctx.fillStyle = '#fde047'
    ctx.fillText(opts.subtitle, 0, 28)
  }
  ctx.restore()
}
