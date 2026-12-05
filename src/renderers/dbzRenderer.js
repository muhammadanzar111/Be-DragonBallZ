import { toScreen } from '../utils/bodyMath.js'

const TAU = Math.PI * 2
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const damp = (current, target, rate, dt) => current + (target - current) * (1 - Math.exp(-rate * dt))
const smooth = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1)
  return t * t * (3 - 2 * t)
}
const mix = (a, b, t) => a + (b - a) * t

/** Small seeded RNG so lightning holds its shape for a couple of frames (flicker, not noise). */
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

function createFx(id) {
  return {
    id,
    ball: { x: 0, y: 0, r: 0, a: 0, ready: false, spin: 0 },
    origin: { x: 0, y: 0, ready: false },
    beamAngle: null,
    stars: Array.from({ length: 64 }, () => ({
      u: Math.random(),
      v: Math.random(),
      phase: Math.random() * TAU,
      speed: 0.9 + Math.random() * 2.2,
      size: 0.8 + Math.random() * 1.6,
    })),
    embers: Array.from({ length: 70 }, () => ({ u: Math.random(), v: Math.random(), life: Math.random(), speed: 0.25 + Math.random() * 0.5, sway: Math.random() * TAU })),
    inflow: Array.from({ length: 26 }, (_, index) => ({ angle: index * 2.399, radius: 0.4 + (index % 9) / 12, speed: 0.9 + (index % 5) * 0.2, length: 6 + (index % 7) * 1.3 })),
  }
}
const fxList = [createFx(0), createFx(1)]
let previousSsj = [false, false]
let burst = [0, 0]

export function renderDbzArena(ctx, width, height, fighters, mirror = false, tick = 0, deltaSeconds = 1 / 60) {
  const dt = clamp(deltaSeconds, 0, 0.05)
  ctx.save()

  fighters.forEach((fighter, index) => {
    const fx = fxList[fighter?.id ?? index] || fxList[0]
    if (!fighter) return

    // Super Saiyan activation burst
    const wasSsj = previousSsj[fx.id]
    if (fighter.isSuperSaiyan && !wasSsj) burst[fx.id] = 1
    previousSsj[fx.id] = Boolean(fighter.isSuperSaiyan)
    burst[fx.id] = Math.max(0, burst[fx.id] - dt * 1.6)

    const hasBody = fighter.pose && fighter.framing && fighter.framing.mode !== 'NO_BODY'
    const box = hasBody ? getBodyBox(fighter, width, height, mirror) : null

    if (box) {
      drawAmbientStars(ctx, box, fx, fighter, tick, dt)
      if (fighter.isSuperSaiyan || fighter.powerState === 'POWERING_UP') drawSaiyanAura(ctx, box, fx, fighter, tick, dt)
      if (burst[fx.id] > 0) drawActivationBurst(ctx, box, burst[fx.id])
    }

    if (fighter.transformationFlash > 0) {
      ctx.save()
      ctx.globalCompositeOperation = 'screen'
      ctx.fillStyle = `rgba(255,250,220,${clamp(fighter.transformationFlash, 0, 0.45)})`
      ctx.fillRect(0, 0, width, height)
      ctx.restore()
    }
  })

  fighters.forEach((fighter, index) => {
    if (!fighter) return
    const fx = fxList[fighter.id ?? index] || fxList[0]
    updateTracking(fx, fighter, width, height, mirror, dt)

    drawChargeOrb(ctx, width, height, fighter, fx, tick, dt, mirror)
    if (fighter.handCenter && (fighter.state === 'FIRING' || fighter.state === 'RECOVER')) {
      drawKamehamehaBeam(ctx, width, height, fighter, fx, tick, mirror)
    }
    if (fighter.state === 'FIRING') drawFiringScreenEdgeFlash(ctx, width, height, fighter, tick)

    if (fighter.splashTimer > 0 && fighter.isSuperSaiyan) {
      drawCenteredCallout(ctx, width, 'SUPER SAIYAN!', tick, {
        isSuperSaiyan: true,
        subtitle: `Player ${fighter.id + 1} broke the limit`,
      })
    } else if (fighter.state === 'FIRING') {
      drawCenteredCallout(ctx, width, 'HAAAA!', tick)
    } else if (fighter.state === 'CHARGING' && fighter.comicCallout) {
      drawCenteredCallout(ctx, width, fighter.comicCallout, tick)
    }
  })

  ctx.restore()
}

/* ------------------------------------------------------------------ tracking / smoothing */

function updateTracking(fx, fighter, width, height, mirror, dt) {
  const target = fighter.handCenter ? toScreen(fighter.handCenter, width, height, mirror) : null
  const unit = Math.min(width, height)
  const ball = fx.ball
  const charging = fighter.state === 'CHARGING' && target

  // Origin follows the hands with a very short lag (removes tracker jitter without feeling laggy)
  if (target) {
    if (!fx.origin.ready) {
      fx.origin.x = target.x
      fx.origin.y = target.y
      fx.origin.ready = true
    } else {
      const rate = fighter.state === 'FIRING' ? 26 : 20
      fx.origin.x = damp(fx.origin.x, target.x, rate, dt)
      fx.origin.y = damp(fx.origin.y, target.y, rate, dt)
    }
  }

  if (charging) {
    const charge01 = clamp(fighter.charge / 100, 0, 1)
    const targetRadius = unit * (0.05 + 0.115 * Math.pow(charge01, 0.8))
    if (!ball.ready || ball.a < 0.03) {
      ball.x = fx.origin.x
      ball.y = fx.origin.y
      ball.r = unit * 0.018
    }
    // The orb glides after the hands with a soft spring, it never snaps
    ball.x = damp(ball.x, fx.origin.x, 14, dt)
    ball.y = damp(ball.y, fx.origin.y, 14, dt)
    ball.r = damp(ball.r, targetRadius, 6, dt)
    ball.a = damp(ball.a, 1, 11, dt)
    ball.ready = true
  } else {
    // Fades out smoothly instead of popping (faster when it turns into the beam)
    ball.a = damp(ball.a, 0, fighter.state === 'FIRING' ? 20 : 8, dt)
    if (ball.a < 0.01) ball.ready = false
  }
  ball.spin += dt * (1.5 + (fighter.charge || 0) / 40)
}

/* ------------------------------------------------------------------ body helpers */

function getBodyBox(fighter, width, height, mirror) {
  const pose = fighter.pose
  const vis = (point, min = 0.3) => point && (point.visibility ?? point.presence ?? 1) > min
  const ls = pose[11]
  const rs = pose[12]
  const shoulder = toScreen({ x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 }, width, height, mirror)
  const sw = Math.max(40, Math.hypot((ls.x - rs.x) * width, (ls.y - rs.y) * height))
  const nose = vis(pose[0]) ? toScreen(pose[0], width, height, mirror) : { x: shoulder.x, y: shoulder.y - sw * 0.85 }
  const hips = vis(pose[23], 0.35) && vis(pose[24], 0.35)
    ? toScreen({ x: (pose[23].x + pose[24].x) / 2, y: (pose[23].y + pose[24].y) / 2 }, width, height, mirror)
    : { x: shoulder.x, y: shoulder.y + sw * 1.5 }
  const ankleYs = [27, 28].filter((i) => vis(pose[i], 0.35)).map((i) => toScreen(pose[i], width, height, mirror).y)
  const bottom = Math.min(height * 1.04, ankleYs.length ? Math.max(...ankleYs) + sw * 0.2 : hips.y + sw * 2.4)
  const top = nose.y - sw * 0.75
  return {
    cx: (shoulder.x + hips.x) / 2,
    top,
    bottom: Math.max(bottom, top + sw * 2),
    halfW: sw * 1.4,
    sw,
    head: { x: nose.x, y: nose.y - sw * 0.3 },
    shoulder,
    hips,
  }
}

function rgb(r, g, b, a) {
  return `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${a})`
}

/** Twinkling stars stuck to the body, cyan normally and gold as a Super Saiyan. */
function drawAmbientStars(ctx, box, fx, fighter, tick, dt) {
  const gold = fighter.isSuperSaiyan ? 1 : smooth(0.3, 1, fighter.powerProgress || 0)
  const time = tick / 60
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  fx.stars.forEach((star) => {
    if (fighter.isSuperSaiyan) star.v -= dt * 0.05 * star.speed
    if (star.v < 0) star.v += 1
    const spread = 0.35 + 0.65 * Math.sin(star.v * Math.PI)
    const x = box.cx + (star.u - 0.5) * 2 * box.halfW * 0.82 * spread
    const y = box.top + star.v * (box.bottom - box.top)
    const twinkle = Math.pow(Math.max(0, Math.sin(time * star.speed * 3 + star.phase)), 3)
    const alpha = 0.25 + twinkle * 0.75
    const size = star.size * (1 + twinkle * 0.9)
    ctx.fillStyle = gold > 0.5 ? rgb(255, 235, 140, alpha) : rgb(190, 235, 255, alpha)
    ctx.beginPath()
    ctx.arc(x, y, size, 0, TAU)
    ctx.fill()
    if (twinkle > 0.55) {
      ctx.strokeStyle = gold > 0.5 ? rgb(255, 240, 170, alpha * 0.6) : rgb(220, 245, 255, alpha * 0.6)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x - size * 3, y)
      ctx.lineTo(x + size * 3, y)
      ctx.moveTo(x, y - size * 3)
      ctx.lineTo(x, y + size * 3)
      ctx.stroke()
    }
  })
  ctx.restore()
}

function drawBolt(ctx, rand, x1, y1, x2, y2, segments, jitter, widths, colors) {
  const dx = x2 - x1
  const dy = y2 - y1
  const length = Math.hypot(dx, dy) || 1
  const nx = -dy / length
  const ny = dx / length
  const points = [[x1, y1]]
  for (let i = 1; i < segments; i += 1) {
    const t = i / segments
    const offset = (rand() - 0.5) * 2 * jitter * Math.sin(Math.PI * t)
    points.push([x1 + dx * t + nx * offset, y1 + dy * t + ny * offset])
  }
  points.push([x2, y2])
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  widths.forEach((w, k) => {
    ctx.strokeStyle = colors[k]
    ctx.lineWidth = w
    ctx.beginPath()
    points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)))
    ctx.stroke()
  })
}

/* ------------------------------------------------------------------ Super Saiyan aura */

function drawSaiyanAura(ctx, box, fx, fighter, tick, dt) {
  const ssj = fighter.isSuperSaiyan
  const power = ssj ? 1 : clamp(fighter.powerProgress || 0, 0, 1)
  const fade = ssj ? clamp((fighter.auraTimer || 0) / 1.5, 0, 1) : 1
  const intensity = (ssj ? 1 : 0.25 + power * 0.75) * fade
  if (intensity <= 0.01) return
  const gold = ssj ? 1 : smooth(0.25, 0.95, power) // blue-white lightning turns into gold
  const cx = box.cx
  const cy = (box.top + box.bottom) / 2
  const h = box.bottom - box.top
  const rx = box.halfW * 0.98
  const ry = h * 0.56
  const time = tick * 0.5

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  // soft volumetric glow
  ctx.save()
  ctx.translate(cx, cy)
  ctx.scale(1, ry / rx)
  const glow = ctx.createRadialGradient(0, 0, rx * 0.1, 0, 0, rx * 1.15)
  glow.addColorStop(0, rgb(255, 245, 170, 0))
  glow.addColorStop(0.55, rgb(mix(120, 255, gold), mix(190, 215, gold), mix(255, 70, gold), 0.2 * intensity))
  glow.addColorStop(0.85, rgb(mix(80, 255, gold), mix(170, 190, gold), mix(255, 30, gold), 0.45 * intensity))
  glow.addColorStop(1, rgb(255, 180, 0, 0))
  ctx.fillStyle = glow
  ctx.beginPath()
  ctx.arc(0, 0, rx * 1.15, 0, TAU)
  ctx.fill()
  ctx.restore()

  // rippling flame outline (3 passes: wide glow, body, hot edge)
  const passes = [
    { w: 22, a: 0.32, c: [255, 175, 20], b: [90, 170, 255], wob: 1 },
    { w: 10, a: 0.72, c: [255, 225, 80], b: [150, 210, 255], wob: 0.8 },
    { w: 2.6, a: 0.95, c: [255, 255, 235], b: [235, 250, 255], wob: 0.6 },
  ]
  passes.forEach((pass, k) => {
    ctx.strokeStyle = rgb(mix(pass.b[0], pass.c[0], gold), mix(pass.b[1], pass.c[1], gold), mix(pass.b[2], pass.c[2], gold), pass.a * intensity)
    ctx.lineWidth = pass.w
    ctx.beginPath()
    for (let i = 0; i <= 72; i += 1) {
      const theta = (i / 72) * TAU
      const wave = 1 + pass.wob * (0.014 * Math.sin(theta * 5 - time * 0.9 + k) + 0.008 * Math.sin(theta * 9 + time * 1.3))
      const x = cx + Math.cos(theta) * rx * wave
      const y = cy + Math.sin(theta) * ry * wave
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.closePath()
    ctx.stroke()
  })

  // flame tongues licking upward along both sides
  ctx.lineCap = 'round'
  for (let i = 0; i < 16; i += 1) {
    const side = i % 2 === 0 ? -1 : 1
    const seed = Math.floor(i / 2)
    const baseY = box.bottom - h * (0.05 + (seed / 8) * 0.55)
    const sway = Math.sin(time * 0.8 + i * 1.7) * 7
    const rise = h * (0.14 + 0.09 * Math.sin(time * 0.7 + i))
    const x0 = cx + side * rx * (0.88 + 0.1 * Math.sin(i))
    const gradient = ctx.createLinearGradient(0, baseY, 0, baseY - rise)
    gradient.addColorStop(0, rgb(255, 235, 120, 0.7 * intensity * gold + 0.3 * intensity))
    gradient.addColorStop(1, rgb(255, 190, 30, 0))
    ctx.strokeStyle = gradient
    ctx.lineWidth = 9 - seed * 0.5
    ctx.beginPath()
    ctx.moveTo(x0, baseY)
    ctx.quadraticCurveTo(x0 + sway, baseY - rise * 0.5, x0 + sway * 1.6 - side * 4, baseY - rise)
    ctx.stroke()
  }

  // energy pillars on both sides (wide glowing columns like the reference), blue-white -> gold
  const rand = rng(Math.floor(tick / 2) * 977 + fx.id * 31)
  const pillarAlpha = ssj ? 0.5 * intensity : intensity
  for (let side = -1; side <= 1; side += 2) {
    for (let n = 0; n < 2; n += 1) {
      const flicker = 0.75 + 0.25 * Math.sin(tick * 0.9 + side * 2 + n * 3)
      const x = cx + side * rx * (0.74 + n * 0.3) + Math.sin(time * 0.7 + n + side) * 6
      const widthPx = box.sw * (n === 0 ? 0.62 : 0.4) * (0.6 + power * 0.4)
      const top = box.top - h * 0.25
      const bottom = box.bottom + h * 0.05
      const col = ctx.createLinearGradient(x - widthPx, 0, x + widthPx, 0)
      const c1 = rgb(mix(90, 255, gold), mix(190, 215, gold), mix(255, 70, gold), 0)
      const c2 = rgb(mix(130, 255, gold), mix(210, 225, gold), mix(255, 100, gold), 0.55 * pillarAlpha * flicker)
      const c3 = rgb(255, 255, 255, 0.95 * pillarAlpha * flicker)
      col.addColorStop(0, c1)
      col.addColorStop(0.38, c2)
      col.addColorStop(0.5, c3)
      col.addColorStop(0.62, c2)
      col.addColorStop(1, c1)
      const fade = ctx.createLinearGradient(0, top, 0, bottom)
      ctx.fillStyle = col
      ctx.globalAlpha = 1
      ctx.fillRect(x - widthPx, top, widthPx * 2, bottom - top)
      void fade
      // crackling edge sparks
      if (rand() < (ssj ? 0.18 : 0.8)) {
        const y0 = top + rand() * (bottom - top) * 0.6
        drawBolt(ctx, rand, x, y0, x + (rand() - 0.5) * widthPx * 1.6, y0 + h * (0.12 + rand() * 0.18), 8, widthPx * 0.35,
          [5, 1.6], [gold > 0.5 ? rgb(255, 215, 70, 0.5 * intensity) : rgb(70, 170, 255, 0.55 * intensity), rgb(255, 255, 255, 0.95 * intensity)])
      }
    }
  }

  // hair glow + upward spikes
  const hairR = box.sw * (0.8 + 0.1 * Math.sin(time))
  const hairGlow = ctx.createRadialGradient(box.head.x, box.head.y - box.sw * 0.1, 2, box.head.x, box.head.y - box.sw * 0.1, hairR)
  hairGlow.addColorStop(0, rgb(255, 250, 200, 0.75 * intensity * gold))
  hairGlow.addColorStop(0.5, rgb(255, 215, 60, 0.35 * intensity * gold))
  hairGlow.addColorStop(1, rgb(255, 190, 0, 0))
  ctx.fillStyle = hairGlow
  ctx.beginPath()
  ctx.arc(box.head.x, box.head.y - box.sw * 0.1, hairR, 0, TAU)
  ctx.fill()
  if (gold > 0.5) {
    for (let i = 0; i < 7; i += 1) {
      const a = -Math.PI / 2 + (i - 3) * 0.2
      const len = box.sw * (0.45 + 0.35 * Math.abs(Math.sin(time * 0.9 + i * 2.1)))
      const bx = box.head.x + (i - 3) * box.sw * 0.07
      const by = box.head.y - box.sw * 0.1
      ctx.fillStyle = rgb(255, 225, 90, 0.5 * intensity)
      ctx.beginPath()
      ctx.moveTo(bx - 5, by)
      ctx.lineTo(bx + Math.cos(a) * len, by + Math.sin(a) * len)
      ctx.lineTo(bx + 5, by)
      ctx.closePath()
      ctx.fill()
    }
  }

  // rising embers
  fx.embers.forEach((ember) => {
    ember.life += dt * ember.speed
    if (ember.life > 1) {
      ember.life = 0
      ember.u = Math.random()
      ember.v = 0.55 + Math.random() * 0.45
    }
    const x = cx + (ember.u - 0.5) * 2 * rx * 0.95 + Math.sin(ember.life * 6 + ember.sway) * 8
    const y = box.top + ember.v * h - ember.life * h * 0.55
    const a = Math.sin(ember.life * Math.PI) * intensity
    ctx.fillStyle = gold > 0.5 ? rgb(255, 230, 110, a) : rgb(170, 225, 255, a)
    ctx.beginPath()
    ctx.arc(x, y, 1.2 + ember.speed * 2, 0, TAU)
    ctx.fill()
  })

  ctx.restore()
}

function drawActivationBurst(ctx, box, amount) {
  const progress = 1 - amount
  const cy = (box.top + box.bottom) / 2
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.strokeStyle = rgb(255, 235, 140, amount * 0.9)
  ctx.lineWidth = 3 + amount * 12
  ctx.beginPath()
  ctx.ellipse(box.cx, cy, box.halfW * (1 + progress * 3.5), (box.bottom - box.top) * (0.5 + progress * 1.2), 0, 0, TAU)
  ctx.stroke()
  ctx.restore()
}

/* ------------------------------------------------------------------ charge orb */

function drawChargeOrb(ctx, width, height, fighter, fx, tick, dt, mirror) {
  const ball = fx.ball
  if (ball.a < 0.015 || ball.r < 2) return
  const charge = clamp((fighter.charge || 0) / 100, 0, 1)
  const { x, y } = ball
  const r = ball.r * (1 + 0.03 * Math.sin(tick * 0.4) + charge * 0.02 * Math.sin(tick * 1.3))
  const alpha = ball.a
  const unit = Math.min(width, height)

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  // 1) wide atmospheric glow
  const halo = ctx.createRadialGradient(x, y, r * 0.6, x, y, r * 3.4)
  halo.addColorStop(0, rgb(150, 225, 255, 0.5 * alpha))
  halo.addColorStop(0.4, rgb(60, 150, 255, 0.22 * alpha))
  halo.addColorStop(1, rgb(30, 90, 255, 0))
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(x, y, r * 3.4, 0, TAU)
  ctx.fill()

  // 2) glass sphere body: clear centre, luminous rim
  const body = ctx.createRadialGradient(x, y, r * 0.05, x, y, r)
  body.addColorStop(0, rgb(255, 255, 255, 0.95 * alpha))
  body.addColorStop(0.3, rgb(205, 245, 255, 0.78 * alpha))
  body.addColorStop(0.68, rgb(70, 190, 255, 0.42 * alpha))
  body.addColorStop(0.9, rgb(130, 225, 255, 0.78 * alpha))
  body.addColorStop(1, rgb(240, 252, 255, 0.95 * alpha))
  ctx.fillStyle = body
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()

  // 3) swirling plasma inside the sphere
  ctx.save()
  ctx.beginPath()
  ctx.arc(x, y, r * 0.98, 0, TAU)
  ctx.clip()
  for (let i = 0; i < 4; i += 1) {
    const a = ball.spin * (i % 2 ? -1 : 1) * (0.8 + i * 0.25) + i * 1.9
    const bx = x + Math.cos(a) * r * 0.45
    const by = y + Math.sin(a * 1.2) * r * 0.45
    const blob = ctx.createRadialGradient(bx, by, 0, bx, by, r * 0.62)
    blob.addColorStop(0, rgb(255, 255, 255, 0.55 * alpha))
    blob.addColorStop(0.5, rgb(110, 210, 255, 0.28 * alpha))
    blob.addColorStop(1, rgb(60, 160, 255, 0))
    ctx.fillStyle = blob
    ctx.fillRect(x - r, y - r, r * 2, r * 2)
  }
  ctx.strokeStyle = rgb(255, 255, 255, 0.55 * alpha)
  ctx.lineWidth = Math.max(1, r * 0.035)
  for (let i = 0; i < 3; i += 1) {
    ctx.beginPath()
    ctx.ellipse(x, y, r * (0.8 - i * 0.18), r * (0.28 + i * 0.1), ball.spin * (1.4 + i) + i, 0, Math.PI * 1.35)
    ctx.stroke()
  }
  // white-hot core
  const core = ctx.createRadialGradient(x, y, 0, x, y, r * (0.42 + 0.06 * Math.sin(tick * 0.9)))
  core.addColorStop(0, rgb(255, 255, 255, 1 * alpha))
  core.addColorStop(1, rgb(200, 240, 255, 0))
  ctx.fillStyle = core
  ctx.fillRect(x - r, y - r, r * 2, r * 2)
  ctx.restore()

  // 4) bright rim + specular highlight
  ctx.strokeStyle = rgb(120, 220, 255, 0.55 * alpha)
  ctx.lineWidth = r * 0.14
  ctx.beginPath()
  ctx.arc(x, y, r * 1.02, 0, TAU)
  ctx.stroke()
  ctx.strokeStyle = rgb(255, 255, 255, 0.92 * alpha)
  ctx.lineWidth = Math.max(1.5, r * 0.045)
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.stroke()
  ctx.fillStyle = rgb(255, 255, 255, 0.5 * alpha)
  ctx.beginPath()
  ctx.ellipse(x - r * 0.33, y - r * 0.4, r * 0.2, r * 0.1, -0.7, 0, TAU)
  ctx.fill()

  // 5) electric arcs: from the sphere edge outwards and to both wrists
  const rand = rng(Math.floor(tick / 2) * 733 + fx.id * 17)
  const bolts = 4 + Math.round(charge * 5)
  for (let i = 0; i < bolts; i += 1) {
    const a = rand() * TAU
    const len = r * (0.5 + rand() * (0.5 + charge * 0.7))
    drawBolt(ctx, rand, x + Math.cos(a) * r * 0.96, y + Math.sin(a) * r * 0.96, x + Math.cos(a) * (r + len), y + Math.sin(a) * (r + len),
      6, r * 0.2, [Math.max(2, r * 0.09), Math.max(1, r * 0.03)], [rgb(80, 190, 255, 0.55 * alpha), rgb(255, 255, 255, 0.95 * alpha)])
  }
  ;[15, 16].forEach((index) => {
    const wrist = fighter.pose?.[index]
    if (!wrist || (wrist.visibility ?? 1) < 0.3) return
    const w = toScreen(wrist, width, height, mirror)
    const angle = Math.atan2(w.y - y, w.x - x)
    drawBolt(ctx, rand, x + Math.cos(angle) * r * 0.8, y + Math.sin(angle) * r * 0.8, w.x, w.y, 7, r * 0.22,
      [Math.max(2, r * 0.08), Math.max(1, r * 0.028)], [rgb(90, 195, 255, 0.5 * alpha), rgb(255, 255, 255, 0.9 * alpha)])
  })

  // 6) energy streaming into the sphere
  fx.inflow.forEach((particle) => {
    particle.angle += dt * (2.6 + particle.speed)
    particle.radius -= dt * 0.4
    if (particle.radius < 0.25) particle.radius = 1.15
    const dist = r * (1 + particle.radius * 1.2)
    const px = x + Math.cos(particle.angle) * dist
    const py = y + Math.sin(particle.angle * 1.07) * dist
    const dx = x - px
    const dy = y - py
    const len = Math.hypot(dx, dy) || 1
    ctx.strokeStyle = rgb(215, 245, 255, 0.8 * alpha * (particle.radius))
    ctx.lineWidth = Math.max(1.2, unit * 0.0028)
    ctx.beginPath()
    ctx.moveTo(px, py)
    ctx.lineTo(px + (dx / len) * particle.length * 1.8, py + (dy / len) * particle.length * 1.8)
    ctx.stroke()
  })

  ctx.restore()
}

/* ------------------------------------------------------------------ Kamehameha beam */

function beamPath(ctx, length, halfWidth, wobble, tick, phase, flare) {
  const step = 14
  const steps = Math.max(2, Math.ceil(length / step))
  const profile = (x) => mix(0.5, 1, smooth(0, flare, x))
  ctx.beginPath()
  for (let i = 0; i <= steps; i += 1) {
    const x = Math.min(length, i * step)
    const w = halfWidth * profile(x) * (1 + wobble * Math.sin(x * 0.028 - tick * 0.7 + phase))
    if (i === 0) ctx.moveTo(x, -w)
    else ctx.lineTo(x, -w)
  }
  for (let i = steps; i >= 0; i -= 1) {
    const x = Math.min(length, i * step)
    const w = halfWidth * profile(x) * (1 + wobble * Math.sin(x * 0.031 - tick * 0.62 + phase + 1.7))
    ctx.lineTo(x, w)
  }
  ctx.closePath()
}

function drawKamehamehaBeam(ctx, width, height, fighter, fx, tick, mirror) {
  const start = { x: fx.origin.x, y: fx.origin.y }
  const aim = fighter.beamDirection || { x: -1, y: 0 }
  const direction = { x: mirror ? -aim.x : aim.x, y: aim.y }
  const magnitude = Math.hypot(direction.x, direction.y) || 1
  direction.x /= magnitude
  direction.y /= magnitude

  // Smooth the aim angle a little more on-screen so the beam sweeps instead of snapping
  const targetAngle = Math.atan2(direction.y, direction.x)
  if (fx.beamAngle === null || fighter.fireElapsed < 0.05) fx.beamAngle = targetAngle
  else {
    let delta = targetAngle - fx.beamAngle
    while (delta > Math.PI) delta -= TAU
    while (delta < -Math.PI) delta += TAU
    fx.beamAngle += delta * 0.35
  }

  const k = clamp(height / 480, 0.8, 2)
  const isRecover = fighter.state === 'RECOVER'
  const taper = isRecover ? clamp(fighter.beamAlpha, 0, 1) : 1
  const elapsed = fighter.fireElapsed || 0
  const grow = clamp(elapsed / 0.2, 0, 1)
  const reach = isRecover ? 1 : 1 - Math.pow(1 - grow, 3)
  const ssj = fighter.isSuperSaiyan ? 1.18 : 1
  const startup = 1 + 0.3 * Math.max(0, 1 - elapsed / 0.35)
  const breathe = 1 + 0.04 * Math.sin(tick * 0.7)
  const widthScale = (isRecover ? 0.06 + taper * 0.94 : 1) * ssj * startup * breathe * k
  const length = Math.hypot(width, height) * 1.25 * reach
  const wobbleScale = isRecover ? 0.15 + taper * 0.85 : 1

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.translate(start.x, start.y)
  ctx.rotate(fx.beamAngle)

  const layer = (full, stops, wobble, phase, flare, alpha) => {
    const half = (full * widthScale) / 2
    beamPath(ctx, length, half, wobble * wobbleScale, tick, phase, flare)
    const gradient = ctx.createLinearGradient(0, -half * 1.2, 0, half * 1.2)
    stops.forEach(([o, c]) => gradient.addColorStop(o, c))
    ctx.globalAlpha = alpha * taper
    ctx.fillStyle = gradient
    ctx.fill()
  }

  // 95px royal-blue outer glow
  layer(95, [[0, 'rgba(37,99,235,0)'], [0.28, 'rgba(37,99,235,0.45)'], [0.5, 'rgba(96,165,250,0.7)'], [0.72, 'rgba(37,99,235,0.45)'], [1, 'rgba(37,99,235,0)']], 0.1, 0, 220, 0.95)
  // 48px electric-cyan plasma body (sinusoidal edges)
  layer(48, [[0, 'rgba(34,211,238,0)'], [0.25, 'rgba(34,211,238,0.75)'], [0.5, 'rgba(190,245,255,0.95)'], [0.75, 'rgba(34,211,238,0.75)'], [1, 'rgba(34,211,238,0)']], 0.16, 2, 160, 1)
  // 18px white-hot core
  layer(18, [[0, 'rgba(255,255,255,0.4)'], [0.5, 'rgba(255,255,255,1)'], [1, 'rgba(255,255,255,0.4)']], 0.12, 4, 120, 1)

  // energy flowing along the beam
  ctx.globalAlpha = 0.85 * taper
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(255,255,255,0.75)'
  ctx.lineWidth = Math.max(1.4, 2.4 * k)
  ctx.setLineDash([70 * k, 46 * k, 22 * k, 110 * k])
  ;[-0.26, 0.04, 0.3].forEach((offset, i) => {
    ctx.lineDashOffset = -tick * (20 + i * 7)
    const y = offset * 48 * widthScale
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(length, y)
    ctx.stroke()
  })
  ctx.setLineDash([])

  if (!isRecover) {
    ctx.globalAlpha = 1
    const rand = rng(Math.floor(tick / 2) * 4099 + fx.id * 53)

    // origin flare
    const flare = 135 * k * startup * (1 + 0.08 * Math.sin(tick * 1.1))
    const origin = ctx.createRadialGradient(0, 0, 0, 0, 0, flare)
    origin.addColorStop(0, 'rgba(255,255,255,1)')
    origin.addColorStop(0.25, 'rgba(190,245,255,0.85)')
    origin.addColorStop(0.6, 'rgba(37,140,255,0.4)')
    origin.addColorStop(1, 'rgba(37,99,235,0)')
    ctx.fillStyle = origin
    ctx.beginPath()
    ctx.arc(0, 0, flare, 0, TAU)
    ctx.fill()

    // anamorphic lens streaks
    const streak = ctx.createLinearGradient(-300 * k, 0, 300 * k, 0)
    streak.addColorStop(0, 'rgba(160,230,255,0)')
    streak.addColorStop(0.5, 'rgba(255,255,255,0.9)')
    streak.addColorStop(1, 'rgba(160,230,255,0)')
    ctx.fillStyle = streak
    ctx.fillRect(-300 * k, -2.5 * k, 600 * k, 5 * k)

    // crackling tendrils spraying from the hands
    for (let i = 0; i < 8; i += 1) {
      const a = Math.PI + (rand() - 0.5) * 2.6 + (i % 3 === 0 ? Math.PI * 0.85 : 0)
      const len = (55 + rand() * 90) * k
      drawBolt(ctx, rand, 0, 0, Math.cos(a) * len, Math.sin(a) * len, 6, 12 * k,
        [5 * k, 1.6 * k], ['rgba(70,190,255,0.6)', 'rgba(255,255,255,0.95)'])
    }

    // expanding shockwave rings + big sweeping arc
    for (let i = 0; i < 2; i += 1) {
      const t = ((elapsed * 1.25 + i * 0.5) % 1)
      const ringRadius = (36 + t * 330) * k
      ctx.globalAlpha = (1 - t) * 0.85
      ctx.strokeStyle = 'rgba(165,225,255,1)'
      ctx.lineWidth = Math.max(1.4, 7 * k * (1 - t))
      ctx.beginPath()
      ctx.arc(0, 0, ringRadius, 0, TAU)
      ctx.stroke()
      ctx.globalAlpha = (1 - t) * 0.6
      ctx.lineWidth = Math.max(1, 2.4 * k)
      ctx.beginPath()
      ctx.arc(0, 0, ringRadius * 1.35, tick * 0.02 + i, tick * 0.02 + i + Math.PI * 1.15)
      ctx.stroke()
    }
  }

  ctx.restore()
}

/* ------------------------------------------------------------------ screen / text */

function drawFiringScreenEdgeFlash(ctx, width, height, fighter, tick) {
  const burstAmount = clamp(1 - (fighter.fireElapsed || 0) / 0.4, 0, 1)
  const pulse = 0.12 + Math.sin(tick * 0.45) * 0.04 + burstAmount * 0.3
  const edgeSize = Math.round(Math.min(width, height) * 0.13)

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  const edges = [
    [0, 0, 0, edgeSize, 0, 0, width, edgeSize, 'rgba(56, 189, 248,'],
    [0, height, 0, height - edgeSize, 0, height - edgeSize, width, edgeSize, 'rgba(37, 99, 235,'],
    [0, 0, edgeSize, 0, 0, 0, edgeSize, height, 'rgba(34, 211, 238,'],
    [width, 0, width - edgeSize, 0, width - edgeSize, 0, edgeSize, height, 'rgba(34, 211, 238,'],
  ]
  edges.forEach(([x0, y0, x1, y1, rx, ry, rw, rh, color]) => {
    const gradient = ctx.createLinearGradient(x0, y0, x1, y1)
    gradient.addColorStop(0, `${color} ${pulse})`)
    gradient.addColorStop(1, `${color} 0)`)
    ctx.fillStyle = gradient
    ctx.fillRect(rx, ry, rw, rh)
  })
  ctx.restore()
}

function drawCenteredCallout(ctx, width, text, tick, { isSuperSaiyan = false, subtitle = '' } = {}) {
  ctx.save()
  const cx = width / 2
  const cy = (isSuperSaiyan ? 64 : 50) + Math.sin(tick * 0.55) * 1.5
  ctx.translate(cx, cy)
  ctx.rotate(-0.04)
  ctx.font = `italic 900 ${isSuperSaiyan ? 46 : 40}px "Barlow Condensed", Impact, "Arial Black", sans-serif`
  ctx.textAlign = 'center'
  ctx.lineJoin = 'round'

  ctx.lineWidth = 11
  ctx.strokeStyle = isSuperSaiyan ? 'rgba(250, 204, 21, 0.35)' : 'rgba(56, 189, 248, 0.35)'
  ctx.strokeText(text, 0, 0)

  ctx.lineWidth = 6
  ctx.strokeStyle = '#090d16'
  ctx.strokeText(text, 0, 0)
  ctx.fillStyle = '#ffffff'
  ctx.fillText(text, 0, 0)

  if (subtitle) {
    ctx.rotate(0.04)
    ctx.font = '700 16px Inter, system-ui, sans-serif'
    ctx.lineWidth = 4
    ctx.strokeStyle = 'rgba(9, 13, 22, 0.9)'
    ctx.strokeText(subtitle, 0, 28)
    ctx.fillStyle = '#fde047'
    ctx.fillText(subtitle, 0, 28)
  }

  ctx.restore()
}
