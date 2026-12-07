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

function buildSprites() {
  const star = makeCanvas(64, 64)
  {
    const g = star.getContext('2d')
    g.translate(32, 32)
    for (const [w, h, a] of [[30, 1.6, 0.95], [1.6, 30, 0.95], [18, 1.2, 0.5], [1.2, 18, 0.5]]) {
      const gr = g.createLinearGradient(-w, 0, w, 0)
      gr.addColorStop(0, 'rgba(255,255,255,0)')
      gr.addColorStop(0.5, `rgba(255,255,255,${a})`)
      gr.addColorStop(1, 'rgba(255,255,255,0)')
      g.fillStyle = w > h ? gr : 'rgba(0,0,0,0)'
      if (w > h) g.fillRect(-w, -h / 2, w * 2, h)
      else {
        const gv = g.createLinearGradient(0, -h, 0, h)
        gv.addColorStop(0, 'rgba(255,255,255,0)')
        gv.addColorStop(0.5, `rgba(255,255,255,${a})`)
        gv.addColorStop(1, 'rgba(255,255,255,0)')
        g.fillStyle = gv
        g.fillRect(-w / 2, -h, w, h * 2)
      }
    }
    const core = g.createRadialGradient(0, 0, 0, 0, 0, 9)
    core.addColorStop(0, 'rgba(255,255,255,1)')
    core.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = core
    g.fillRect(-9, -9, 18, 18)
  }

  // jagged flame tongue (base at bottom centre, tip at top): used for aura flames and spiky hair.
  // The soft glow is baked in ONCE here (shadowBlur at load time is free; it is never used per frame).
  const flame = makeCanvas(64, 192)
  {
    const g = flame.getContext('2d')
    const body = g.createLinearGradient(0, 188, 0, 6)
    body.addColorStop(0, 'rgba(255,240,150,0.95)')
    body.addColorStop(0.5, 'rgba(255,205,50,0.75)')
    body.addColorStop(1, 'rgba(255,150,0,0)')
    const shape = () => {
      g.beginPath()
      g.moveTo(14, 188)
      g.lineTo(19, 124)
      g.lineTo(12, 100)
      g.lineTo(24, 82)
      g.lineTo(19, 50)
      g.lineTo(32, 8)
      g.lineTo(42, 54)
      g.lineTo(40, 80)
      g.lineTo(53, 102)
      g.lineTo(46, 130)
      g.lineTo(50, 188)
      g.closePath()
    }
    g.shadowColor = 'rgba(255,190,40,0.9)'
    g.shadowBlur = 10
    g.fillStyle = body
    shape()
    g.fill()
    g.shadowBlur = 0
    g.globalAlpha = 0.55
    shape()
    g.fill()
  }

  SPR = {
    white: radialSprite(128, [[0, 'rgba(255,255,255,1)'], [0.25, 'rgba(255,255,255,0.55)'], [0.6, 'rgba(255,255,255,0.12)'], [1, 'rgba(255,255,255,0)']]),
    cyan: radialSprite(128, [[0, 'rgba(235,252,255,1)'], [0.2, 'rgba(120,225,255,0.7)'], [0.55, 'rgba(40,150,255,0.25)'], [1, 'rgba(30,100,255,0)']]),
    blue: radialSprite(128, [[0, 'rgba(200,225,255,0.95)'], [0.3, 'rgba(70,130,255,0.5)'], [0.7, 'rgba(40,80,255,0.12)'], [1, 'rgba(30,60,255,0)']]),
    gold: radialSprite(128, [[0, 'rgba(255,255,230,1)'], [0.22, 'rgba(255,225,90,0.75)'], [0.6, 'rgba(255,170,20,0.25)'], [1, 'rgba(255,140,0,0)']]),
    orb: radialSprite(256, [[0, 'rgba(255,255,255,0.95)'], [0.3, 'rgba(210,246,255,0.8)'], [0.68, 'rgba(70,190,255,0.45)'], [0.9, 'rgba(140,228,255,0.8)'], [0.97, 'rgba(255,255,255,0.95)'], [1, 'rgba(255,255,255,0)']]),
    ring: radialSprite(256, [[0, 'rgba(255,255,255,0)'], [0.74, 'rgba(255,255,255,0)'], [0.87, 'rgba(255,255,255,0.9)'], [0.94, 'rgba(180,230,255,0.35)'], [1, 'rgba(255,255,255,0)']]),
    star,
    flame,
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
    sparks: makePool(90),
    vortex: { n: 60, ang: new Float32Array(60), rad: new Float32Array(60), w: new Float32Array(60), on: new Uint8Array(60), cur: 0 },
    samples: [],
    time: 0,
  }
}
const fxList = [createFx(0), createFx(1)]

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

const AURA_BONES = [[11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 25], [25, 27], [24, 26], [26, 28]]

/** Points along the skeleton: flames/glow hang off these, so the aura hugs the real body contour. */
function collectContour(fx, pose, box, width, height, mirror) {
  const out = fx.samples
  out.length = 0
  const vis = (i) => pose[i] && (pose[i].visibility ?? pose[i].presence ?? 1) > 0.3
  const spacing = box.sw * 0.62
  AURA_BONES.forEach(([a, b]) => {
    if (!vis(a) || !vis(b)) return
    const p = toScreen(pose[a], width, height, mirror)
    const q = toScreen(pose[b], width, height, mirror)
    const len = Math.hypot(q.x - p.x, q.y - p.y)
    const n = Math.max(1, Math.round(len / spacing))
    for (let k = 0; k <= n; k += 1) {
      const t = k / n
      out.push({ x: lerp(p.x, q.x, t), y: lerp(p.y, q.y, t) })
    }
  })
  out.push({ x: box.head.x, y: box.head.y })
  return out
}

function drawBolt(ctx, rand, x1, y1, x2, y2, segments, jitter, widths, colors) {
  const dx = x2 - x1
  const dy = y2 - y1
  const length = Math.hypot(dx, dy) || 1
  const nx = -dy / length
  const ny = dx / length
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  widths.forEach((w, k) => {
    ctx.strokeStyle = colors[k]
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    const r = rng(Math.floor(rand() * 1e9) + 1) // same jag for every pass of one bolt
    for (let i = 1; i < segments; i += 1) {
      const t = i / segments
      const off = (r() - 0.5) * 2 * jitter * Math.sin(Math.PI * t)
      ctx.lineTo(x1 + dx * t + nx * off, y1 + dy * t + ny * off)
    }
    ctx.lineTo(x2, y2)
    ctx.stroke()
  })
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
    ctxs.push({ fighter, fx, origin, aim, box, hasBody })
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
    if (power) drawCocoon(ctx, c, width, height, mirror, dt, unit)
    if (fighter.isSuperSaiyan) drawSaiyanAura(ctx, c, width, height, mirror, dt, unit)
  })

  // 3) combat: orb, beam, rings, sparks
  ctxs.forEach((c) => {
    const { fighter, fx, origin } = c
    if (origin) {
      updateOrb(fx, fighter, origin, unit, dt)
      drawChargeOrb(ctx, c, unit, dt)
      if (fighter.state === 'FIRING' || fighter.state === 'RECOVER') drawBeam(ctx, width, height, c, unit, dt)
    }
    drawRings(ctx, fx, dt)
    stepPool(fx.sparks, dt, 220 * unit, 1.2)
    drawPool(ctx, fx.sparks, [SPR.white, SPR.cyan, SPR.gold], 1)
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
      addRing(fx, origin.x, origin.y, height * 0.34, 0.62, 16 * unit, 0)
      addRing(fx, origin.x, origin.y, height * 0.22, 0.5, 8 * unit, 2)
      for (let i = 0; i < 34; i += 1) {
        const a = Math.random() * TAU
        const sp = (160 + Math.random() * 520) * unit
        spawn(fx.sparks, origin.x, origin.y, Math.cos(a) * sp, Math.sin(a) * sp, 0.35 + Math.random() * 0.4, (10 + Math.random() * 16) * unit, Math.random() < 0.5 ? 0 : 1)
      }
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
  fx.bounce = damp(fx.bounce, target, firing ? 18 : 6, dt)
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

/* ------------------------------------------------------------------ ambient stars */

function drawStars(ctx, box, fx, fighter, dt) {
  const gold = fighter.isSuperSaiyan || fighter.powerState === 'POWERING_UP'
  const t = fx.time
  ctx.globalAlpha = 0.55
  ctx.fillStyle = gold ? 'rgba(255,238,150,1)' : 'rgba(190,235,255,1)'
  ctx.beginPath()
  const bright = []
  fx.stars.forEach((s) => {
    if (fighter.isSuperSaiyan) { s.v -= dt * 0.05 * s.speed; if (s.v < 0) s.v += 1 }
    const spread = 0.35 + 0.65 * Math.sin(s.v * Math.PI)
    const x = box.cx + (s.u - 0.5) * 2 * box.halfW * 0.82 * spread
    const y = box.top + s.v * (box.bottom - box.top)
    const tw = Math.pow(Math.max(0, Math.sin(t * s.speed * 3 + s.phase)), 3)
    ctx.moveTo(x + s.size, y)
    ctx.arc(x, y, s.size * (1 + tw * 0.6), 0, TAU)
    if (tw > 0.5) bright.push(x, y, tw)
  })
  ctx.fill()
  const sprite = SPR.star
  for (let i = 0; i < bright.length; i += 3) {
    blit(ctx, sprite, bright[i], bright[i + 1], 14 + bright[i + 2] * 10, 14 + bright[i + 2] * 10, 0.5 + bright[i + 2] * 0.5)
  }
}

/* ------------------------------------------------------------------ charge orb */

function updateOrb(fx, fighter, origin, unit, dt) {
  const ball = fx.ball
  const charging = fighter.state === 'CHARGING'
  if (charging) {
    const charge01 = clamp((fighter.charge || 0) / 100, 0, 1)
    const targetR = 720 * unit * (0.05 + 0.115 * Math.pow(charge01, 0.8))
    if (ball.a < 0.03) { ball.r = 720 * unit * 0.018 }
    ball.r = damp(ball.r, targetR, 12, dt)
    ball.a = damp(ball.a, 1, 22, dt)
  } else {
    ball.a = damp(ball.a, 0, fighter.state === 'FIRING' ? 26 : 12, dt)
  }
  // The orb sits exactly on the palms: no positional smoothing, so it never trails the hands
  ball.x = origin.x
  ball.y = origin.y
  ball.spin += dt * (2 + (fighter.charge || 0) / 30)
}

function drawChargeOrb(ctx, c, unit, dt) {
  const { fighter, fx } = c
  const ball = fx.ball
  if (ball.a < 0.015 || ball.r < 2) return
  const charge = clamp((fighter.charge || 0) / 100, 0, 1)
  const { x, y, a } = ball
  const t = fx.time
  const r = ball.r * (1 + 0.035 * Math.sin(t * 24) + charge * 0.02 * Math.sin(t * 61))

  // halos
  blit(ctx, SPR.cyan, x, y, r * 7, r * 7, 0.6 * a)
  blit(ctx, SPR.blue, x, y, r * 4.4, r * 4.4, 0.5 * a)
  // glass sphere
  blit(ctx, SPR.orb, x, y, r * 2.06, r * 2.06, a)
  // plasma swirl inside
  for (let i = 0; i < 4; i += 1) {
    const ang = ball.spin * (i % 2 ? -1 : 1) * (0.9 + i * 0.28) + i * 1.9
    blit(ctx, SPR.white, x + Math.cos(ang) * r * 0.42, y + Math.sin(ang * 1.2) * r * 0.42, r * 1.15, r * 1.15, 0.5 * a)
  }
  blit(ctx, SPR.white, x, y, r * 1.1 + Math.sin(t * 30) * r * 0.06, r * 1.1, a)

  // spinning radial energy ring: 14 spokes + two tilted orbit ellipses
  ctx.globalAlpha = 0.8 * a
  ctx.strokeStyle = 'rgba(205,243,255,0.95)'
  ctx.lineWidth = Math.max(1.2, r * 0.045)
  ctx.beginPath()
  const spokes = 14
  for (let i = 0; i < spokes; i += 1) {
    const ang = ball.spin * 1.4 + (i / spokes) * TAU
    const long = i % 2 === 0
    const r0 = r * 1.18
    const r1 = r * (long ? 1.62 : 1.38)
    ctx.moveTo(x + Math.cos(ang) * r0, y + Math.sin(ang) * r0)
    ctx.lineTo(x + Math.cos(ang) * r1, y + Math.sin(ang) * r1)
  }
  ctx.stroke()
  ctx.lineWidth = Math.max(1, r * 0.03)
  for (let i = 0; i < 2; i += 1) {
    ctx.beginPath()
    ctx.ellipse(x, y, r * (1.3 + i * 0.12), r * (0.42 + i * 0.14), ball.spin * (i ? -1.7 : 2.1) + i, 0, Math.PI * 1.45)
    ctx.stroke()
  }

  // inward-pulling particle vortex (spawns outside the orb and spirals into the palms)
  const v = fx.vortex
  const spawnRate = (28 + charge * 90) * dt
  let toSpawn = Math.floor(spawnRate) + (Math.random() < spawnRate % 1 ? 1 : 0)
  for (let i = 0; i < v.n && toSpawn > 0; i += 1) {
    if (v.on[i]) continue
    v.on[i] = 1
    v.ang[i] = Math.random() * TAU
    v.rad[i] = r * (2.4 + Math.random() * 1.6)
    v.w[i] = (2.4 + Math.random() * 2.4) * (Math.random() < 0.5 ? 1 : 1)
    toSpawn -= 1
  }
  for (let i = 0; i < v.n; i += 1) {
    if (!v.on[i]) continue
    const k = clamp(1 - v.rad[i] / (r * 4), 0, 1)
    v.ang[i] += v.w[i] * (1 + k * 3.2) * dt
    v.rad[i] -= (r * 1.5 + r * 2.4 * k) * dt
    if (v.rad[i] < r * 0.55) { v.on[i] = 0; continue }
    const px = x + Math.cos(v.ang[i]) * v.rad[i]
    const py = y + Math.sin(v.ang[i]) * v.rad[i] * 0.92
    const size = (7 + 7 * k) * unit
    blit(ctx, i % 3 === 0 ? SPR.white : SPR.cyan, px, py, size, size, (0.35 + 0.65 * k) * a)
  }
  if (!ball.a) v.on.fill(0)

  // electric arcs (held for 2 frames so they crackle instead of buzzing)
  const rand = rng(Math.floor(t * 30) * 733 + fx.id * 17)
  const bolts = 3 + Math.round(charge * 5)
  for (let i = 0; i < bolts; i += 1) {
    const ang = rand() * TAU
    const len = r * (0.5 + rand() * (0.5 + charge * 0.7))
    drawBolt(ctx, rand, x + Math.cos(ang) * r * 0.96, y + Math.sin(ang) * r * 0.96, x + Math.cos(ang) * (r + len), y + Math.sin(ang) * (r + len),
      6, r * 0.2, [Math.max(2, r * 0.09), Math.max(1, r * 0.03)], [`rgba(80,190,255,${0.55 * a})`, `rgba(255,255,255,${0.95 * a})`])
  }
}

/* ------------------------------------------------------------------ Kamehameha beam */

function beamPath(ctx, length, half, t, phase, turb, flare) {
  const step = 16
  const steps = Math.max(2, Math.ceil(length / step))
  const prof = (x) => lerp(0.45, 1, smooth(0, flare, x))
  const edge = (x, s) => half * prof(x) * (1 + turb * (
    0.55 * Math.sin(x * 0.021 - t * 21 + phase + s * 1.3) +
    0.3 * Math.sin(x * 0.047 - t * 34 + phase * 2 + s) +
    0.15 * Math.sin(x * 0.11 - t * 63 + s * 2)))
  ctx.beginPath()
  for (let i = 0; i <= steps; i += 1) {
    const x = Math.min(length, i * step)
    if (i === 0) ctx.moveTo(x, -edge(x, 1))
    else ctx.lineTo(x, -edge(x, 1))
  }
  for (let i = steps; i >= 0; i -= 1) {
    const x = Math.min(length, i * step)
    ctx.lineTo(x, edge(x, -1))
  }
  ctx.closePath()
}

function drawBeam(ctx, width, height, c, unit, dt) {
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

  const k = clamp(unit * 1.5, 0.8, 2)
  const recover = fighter.state === 'RECOVER'
  const p = recover ? clamp(1 - (fighter.beamAlpha ?? 0), 0, 1) : 0 // 0..1 over the recover window
  const elapsed = fighter.fireElapsed || 0
  const grow = recover ? 1 : easeOut(elapsed / 0.18)
  const startup = 1 + 0.32 * Math.max(0, 1 - elapsed / 0.35)
  const ssj = fighter.isSuperSaiyan ? 1.15 : 1
  const taper = recover ? lerp(1, 0.045, easeOut(p)) : 1 // shrinks to a thin filament
  const lengthMul = recover ? 1 - Math.pow(smooth(0.7, 1, p), 1.4) : grow
  const alpha = recover ? 1 - smooth(0.82, 1, p) : 1
  const turbMul = recover ? 0.2 + 0.8 * (1 - p) : 1
  const widthScale = taper * startup * ssj * k * (1 + 0.04 * Math.sin(t * 42))
  const length = Math.hypot(width, height) * 1.25 * lengthMul
  if (length < 4 || alpha <= 0.01) return

  ctx.save()
  ctx.translate(origin.x, origin.y)
  ctx.rotate(fx.beamAngle)

  const layer = (full, stops, turb, phase, flare, a) => {
    const half = (full * widthScale) / 2
    beamPath(ctx, length, half, t, phase, turb * turbMul, flare)
    const g = ctx.createLinearGradient(0, -half * 1.2, 0, half * 1.2)
    stops.forEach(([o, col]) => g.addColorStop(o, col))
    ctx.globalAlpha = a * alpha
    ctx.fillStyle = g
    ctx.fill()
  }
  // 95px royal-blue outer glow, 48px electric-cyan plasma body, 18px white-hot core
  layer(95, [[0, 'rgba(37,99,235,0)'], [0.28, 'rgba(37,99,235,0.45)'], [0.5, 'rgba(96,165,250,0.7)'], [0.72, 'rgba(37,99,235,0.45)'], [1, 'rgba(37,99,235,0)']], 0.12, 0, 230, 0.95)
  layer(48, [[0, 'rgba(34,211,238,0)'], [0.25, 'rgba(34,211,238,0.75)'], [0.5, 'rgba(190,245,255,0.95)'], [0.75, 'rgba(34,211,238,0.75)'], [1, 'rgba(34,211,238,0)']], 0.2, 2, 170, 1)
  layer(48, [[0, 'rgba(120,230,255,0)'], [0.5, 'rgba(200,250,255,0.55)'], [1, 'rgba(120,230,255,0)']], 0.26, 5, 170, 0.7) // 2nd turbulent band
  layer(18, [[0, 'rgba(255,255,255,0.4)'], [0.5, 'rgba(255,255,255,1)'], [1, 'rgba(255,255,255,0.4)']], 0.14, 4, 120, 1)

  // flowing energy streaks
  ctx.globalAlpha = 0.85 * alpha
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(255,255,255,0.75)'
  ctx.lineWidth = Math.max(1.2, 2.4 * k * Math.max(0.5, taper))
  ctx.setLineDash([70 * k, 46 * k, 22 * k, 110 * k])
  ;[-0.26, 0.04, 0.3].forEach((off, i) => {
    ctx.lineDashOffset = -t * 1200 * (1 + i * 0.35)
    const y = off * 48 * widthScale
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(length, y)
    ctx.stroke()
  })
  ctx.setLineDash([])

  if (!recover || p < 0.6) {
    const live = recover ? 1 - smooth(0.2, 0.6, p) : 1
    const rand = rng(Math.floor(t * 30) * 4099 + fx.id * 53)
    // origin flare + lens streak
    const flare = 78 * k * startup * live * (1 + 0.08 * Math.sin(t * 66))
    ctx.globalAlpha = 1
    blit(ctx, SPR.white, 0, 0, flare * 1.3, flare * 1.3, 0.95 * live)
    blit(ctx, SPR.cyan, 0, 0, flare * 3, flare * 3, 0.7 * live)
    ctx.globalAlpha = 0.9 * live
    blit(ctx, SPR.star, 0, 0, 380 * k * live, 70 * k * live, 0.8 * live)
    // branching tendrils off the hands
    for (let i = 0; i < 8; i += 1) {
      const ang = Math.PI + (rand() - 0.5) * 2.6 + (i % 3 === 0 ? Math.PI * 0.85 : 0)
      const len = (55 + rand() * 95) * k * live
      drawBolt(ctx, rand, 0, 0, Math.cos(ang) * len, Math.sin(ang) * len, 6, 12 * k, [5 * k, 1.6 * k], [`rgba(70,190,255,${0.6 * live})`, `rgba(255,255,255,${0.95 * live})`])
    }
    // sparks streaming along the beam
    if (!recover) {
      for (let i = 0; i < 3; i += 1) {
        const dist = Math.random() * length * 0.55
        const side = (Math.random() - 0.5) * 2
        const ca = Math.cos(fx.beamAngle)
        const sa = Math.sin(fx.beamAngle)
        const wx = origin.x + ca * dist - sa * side * 30 * k
        const wy = origin.y + sa * dist + ca * side * 30 * k
        spawn(fx.sparks, wx, wy, (ca * (180 + Math.random() * 520) - sa * side * 140) * unit, (sa * (180 + Math.random() * 520) + ca * side * 140) * unit, 0.25 + Math.random() * 0.3, (7 + Math.random() * 10) * unit, 0)
      }
    }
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
    blit(ctx, SPR.ring, ring.x, ring.y, r * 2.25, r * 2.25, 0.85 * a)
    ctx.globalAlpha = a
    ctx.strokeStyle = white ? 'rgba(255,255,255,0.95)' : warm ? 'rgba(255,225,110,0.95)' : 'rgba(170,230,255,0.95)'
    ctx.lineWidth = Math.max(1.5, ring.width * (1 - u))
    ctx.beginPath()
    ctx.arc(ring.x, ring.y, r, 0, TAU)
    ctx.stroke()
  }
}

/* ------------------------------------------------------------------ power-up cocoon (blue -> gold) */

function drawCocoon(ctx, c, width, height, mirror, dt, unit) {
  const { fighter, fx, box } = c
  const power = clamp(fighter.powerProgress || 0, 0, 1)
  const gold = smooth(0.25, 0.95, power)
  const t = fx.time
  const cy = (box.top + box.bottom) / 2
  const h = box.bottom - box.top
  const flick = 0.85 + 0.15 * Math.sin(t * 33)

  // translucent energy cocoon hugging the body: blue cross-fading to gold
  blit(ctx, SPR.blue, box.cx, cy, box.halfW * 3.1, h * 1.35, (1 - gold) * (0.35 + 0.5 * power) * flick)
  blit(ctx, SPR.gold, box.cx, cy, box.halfW * 3.1, h * 1.35, gold * (0.35 + 0.55 * power) * flick)
  blit(ctx, SPR.white, box.cx, cy, box.halfW * 1.6, h * 0.9, 0.18 * power)

  // rising energy bands wrapping the body
  ctx.lineWidth = Math.max(1.2, 3 * unit * 1.4)
  for (let i = 0; i < 4; i += 1) {
    const u = (t * 0.9 + i / 4) % 1
    const y = box.bottom - u * h * 1.05
    const widthMul = Math.sin(clamp(u, 0, 1) * Math.PI)
    ctx.globalAlpha = widthMul * (0.35 + 0.5 * power)
    ctx.strokeStyle = gold > 0.5 ? 'rgba(255,225,110,1)' : 'rgba(150,215,255,1)'
    ctx.beginPath()
    ctx.ellipse(box.cx, y, box.halfW * (0.95 + 0.25 * widthMul), box.sw * 0.2, 0, 0, TAU)
    ctx.stroke()
  }

  // energy pillars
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

  // crackle hugging the contour: short bolts between neighbouring skeleton points
  const pts = collectContour(fx, fighter.pose, box, width, height, mirror)
  const rand = rng(Math.floor(t * 30) * 977 + fx.id * 31)
  for (let i = 0; i < 3 + Math.round(power * 4) && pts.length > 4; i += 1) {
    const ia = Math.floor(rand() * (pts.length - 3))
    const a = pts[ia]
    const b = pts[ia + 1 + Math.floor(rand() * 2)]
    drawBolt(ctx, rand, a.x, a.y, b.x, b.y, 5, box.sw * 0.18, [4, 1.4], [gold > 0.5 ? 'rgba(255,215,70,0.55)' : 'rgba(70,170,255,0.6)', 'rgba(255,255,255,0.95)'])
  }
  void dt
}

/* ------------------------------------------------------------------ Super Saiyan aura */

function drawSaiyanAura(ctx, c, width, height, mirror, dt, unit) {
  const { fighter, fx, box } = c
  const t = fx.time
  const fade = clamp((fighter.auraTimer || 0) / 1.5, 0, 1)
  const I = fade
  if (I <= 0.01) return
  const pts = collectContour(fx, fighter.pose, box, width, height, mirror)
  const h = box.bottom - box.top
  const cy = (box.top + box.bottom) / 2

  // outer-contour points only, so the body itself stays clearly visible inside the aura
  const outer = []
  for (let i = 0; i < pts.length; i += 1) {
    if (Math.abs(pts[i].x - box.cx) >= box.sw * 0.38 || pts[i].y > box.bottom - box.sw * 0.5) outer.push(pts[i])
  }
  outer.forEach((p) => blit(ctx, SPR.gold, p.x, p.y, box.sw * 1.5, box.sw * 1.5, 0.2 * I))
  blit(ctx, SPR.gold, box.cx, cy, box.halfW * 3.2, h * 1.3, 0.1 * I)

  // 3 passes of jagged flame tongues rising off the contour (outer, mid, hot inner)
  const passes = [
    { scale: 1.2, alpha: 0.34 },
    { scale: 0.9, alpha: 0.5 },
    { scale: 0.55, alpha: 0.55 },
  ]
  const flame = SPR.flame
  passes.forEach((pass, pi) => {
    for (let i = 0; i < outer.length; i += 1) {
      const p = outer[i]
      const outward = Math.sign(p.x - box.cx) || (i % 2 ? 1 : -1)
      const wob = Math.sin(t * (9 + pi * 2.2) + i * 1.7)
      const len = box.sw * (0.7 + 0.4 * Math.abs(Math.sin(t * 6.3 + i * 2.1))) * pass.scale
      const flameW = box.sw * (0.46 + 0.1 * Math.sin(i + t * 4)) * pass.scale
      ctx.save()
      ctx.translate(p.x, p.y + box.sw * 0.1)
      ctx.rotate(outward * (0.26 + 0.12 * wob) + wob * 0.07)
      ctx.globalAlpha = pass.alpha * I
      ctx.drawImage(flame, -flameW / 2, -len, flameW, len)
      ctx.restore()
    }
  })

  // golden spiky hair + head glow
  const hx = box.head.x
  const hy = box.head.y
  blit(ctx, SPR.gold, hx, hy - box.sw * 0.1, box.sw * 1.7, box.sw * 1.7, 0.5 * I)
  for (let i = 0; i < 9; i += 1) {
    const k = (i - 4) / 4
    const ang = k * 0.82
    const len = box.sw * (0.5 + 0.28 * Math.abs(Math.sin(t * 7.1 + i * 2.3))) * (1 - Math.abs(k) * 0.22)
    const sw = box.sw * 0.24
    ctx.save()
    ctx.translate(hx + k * box.sw * 0.34, hy + box.sw * 0.12 - Math.abs(k) * box.sw * 0.08)
    ctx.rotate(ang + 0.06 * Math.sin(t * 11 + i))
    ctx.globalAlpha = 0.75 * I
    ctx.drawImage(flame, -sw / 2, -len, sw, len)
    ctx.restore()
  }

  // rising embers
  const rate = 70 * dt
  let n = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0)
  while (n-- > 0 && pts.length) {
    const p = pts[Math.floor(Math.random() * pts.length)]
    spawn(fx.embers, p.x + (Math.random() - 0.5) * box.sw * 0.6, p.y, (Math.random() - 0.5) * 50 * unit, -(60 + Math.random() * 170) * unit, 0.9 + Math.random() * 1.5, (7 + Math.random() * 11) * unit, 0)
  }
  for (let i = 0; i < fx.embers.n; i += 1) {
    if (fx.embers.life[i] > 0) fx.embers.vx[i] += Math.sin(t * 9 + i) * 40 * unit * dt
  }
  stepPool(fx.embers, dt, -20 * unit, 0.4)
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
