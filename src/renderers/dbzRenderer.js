import { toScreen } from '../utils/bodyMath.js'

const TAU = Math.PI * 2
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

function createGlowSprite(inner, middle, outer) {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 128
  const context = canvas.getContext('2d')
  const gradient = context.createRadialGradient(64, 64, 2, 64, 64, 64)
  gradient.addColorStop(0, inner)
  gradient.addColorStop(0.38, middle)
  gradient.addColorStop(1, outer)
  context.fillStyle = gradient
  context.fillRect(0, 0, 128, 128)
  return canvas
}

const glows = {
  cyan: createGlowSprite('rgba(255,255,255,0.96)', 'rgba(34,211,238,0.62)', 'rgba(34,211,238,0)'),
  blue: createGlowSprite('rgba(220,245,255,0.92)', 'rgba(37,99,235,0.66)', 'rgba(37,99,235,0)'),
  gold: createGlowSprite('rgba(255,255,235,0.9)', 'rgba(250,204,21,0.52)', 'rgba(250,204,21,0)'),
}

const chargeParticles = Array.from({ length: 2 }, (_, fighter) =>
  Array.from({ length: 24 }, (_, index) => ({
    angle: index * 2.399 + fighter * 0.5,
    radius: 0.35 + (index % 8) / 10,
    speed: 0.9 + (index % 5) * 0.18,
    length: 5 + (index % 7),
  })),
)

export function renderDbzArena(ctx, width, height, fighters, mirror = false, tick = 0, deltaSeconds = 1 / 60) {
  const dt = clamp(deltaSeconds, 0, 0.05)
  ctx.save()

  fighters.forEach((fighter) => {
    if (!fighter?.pose || !fighter.framing || fighter.framing.mode === 'NO_BODY') return

    // Soft, subtle golden outer ambient glow behind shoulders only (zero outline strokes, zero dots)
    if (fighter.isSuperSaiyan || fighter.powerState === 'POWERING_UP') {
      drawSubtleShoulderGlow(ctx, width, height, fighter, mirror)
    }

    if (fighter.transformationFlash > 0) {
      ctx.save()
      ctx.globalCompositeOperation = 'screen'
      ctx.fillStyle = `rgba(255,250,220,${clamp(fighter.transformationFlash, 0, 0.45)})`
      ctx.fillRect(0, 0, width, height)
      ctx.restore()
    }
  })

  fighters.forEach((fighter) => {
    if (!fighter?.handCenter) return
    if (fighter.state === 'CHARGING') drawChargeSphere(ctx, width, height, fighter, tick, dt, mirror)
    if (fighter.state === 'FIRING' || fighter.state === 'RECOVER') drawKamehamehaBeam(ctx, width, height, fighter, tick, mirror)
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

function drawSubtleShoulderGlow(ctx, width, height, fighter, mirror) {
  if (!glows.gold || !fighter.framing?.shoulderCenter) return
  const shoulder = toScreen(fighter.framing.shoulderCenter, width, height, mirror)
  const torso = Math.max(48, fighter.framing.torsoScale * width)
  const scale = fighter.isSuperSaiyan ? 1 : clamp(fighter.powerProgress || 0.4, 0.25, 1)

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.globalAlpha = 0.15 * scale
  ctx.drawImage(
    glows.gold,
    shoulder.x - torso * 1.4,
    shoulder.y - torso * 0.9,
    torso * 2.8,
    torso * 2.4,
  )
  ctx.restore()
}

function drawChargeSphere(ctx, width, height, fighter, tick, dt, mirror) {
  const lw = fighter.pose?.[15]
  const rw = fighter.pose?.[16]
  const origin = lw && rw
    ? { x: (lw.x + rw.x) / 2, y: (lw.y + rw.y) / 2 }
    : fighter.handCenter
  const center = toScreen(origin, width, height, mirror)
  const charge = clamp(fighter.charge / 100, 0, 1)
  const radius = 24 + charge * 61

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  if (glows.blue) {
    const outerSize = radius * 3.8
    ctx.globalAlpha = 0.55 + charge * 0.35
    ctx.drawImage(glows.blue, center.x - outerSize / 2, center.y - outerSize / 2, outerSize, outerSize)
  }
  if (glows.cyan) {
    const innerSize = radius * 2.8
    ctx.globalAlpha = 0.9
    ctx.drawImage(glows.cyan, center.x - innerSize / 2, center.y - innerSize / 2, innerSize, innerSize)
  }

  ctx.globalAlpha = 1
  const gradient = ctx.createRadialGradient(center.x - radius * 0.18, center.y - radius * 0.22, 1, center.x, center.y, radius)
  gradient.addColorStop(0, '#ffffff')
  gradient.addColorStop(0.32, 'rgba(224,255,255,0.98)')
  gradient.addColorStop(0.68, 'rgba(34,211,238,0.92)')
  gradient.addColorStop(1, 'rgba(37,99,235,0.06)')
  ctx.fillStyle = gradient
  ctx.beginPath()
  ctx.arc(center.x, center.y, radius, 0, TAU)
  ctx.fill()

  ctx.lineWidth = 2.4
  ctx.strokeStyle = 'rgba(236,254,255,0.95)'
  ctx.beginPath()
  ctx.ellipse(center.x, center.y, radius * 1.28, radius * 0.52, tick * 0.09, 0, TAU)
  ctx.stroke()

  ctx.lineWidth = 2
  ctx.strokeStyle = 'rgba(103,232,249,0.95)'
  ctx.beginPath()
  ctx.ellipse(center.x, center.y, radius * 0.62, radius * 1.18, -tick * 0.065, 0, TAU)
  ctx.stroke()

  // Inward-pulling particle streaks strictly around the hand orb
  const pool = chargeParticles[fighter.id] || chargeParticles[0]
  pool.forEach((particle) => {
    particle.angle += dt * (3.0 + particle.speed)
    particle.radius -= dt * 0.34
    if (particle.radius < 0.14) particle.radius = 1.05
    const r = radius * 1.25 * particle.radius
    const x = center.x + Math.cos(particle.angle) * r
    const y = center.y + Math.sin(particle.angle * 1.11) * r
    const inwardX = center.x - x
    const inwardY = center.y - y
    const len = Math.hypot(inwardX, inwardY) || 1
    ctx.strokeStyle = 'rgba(224,252,255,0.86)'
    ctx.lineWidth = 1.6
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x + (inwardX / len) * particle.length, y + (inwardY / len) * particle.length)
    ctx.stroke()
  })

  ctx.restore()
}

function drawKamehamehaBeam(ctx, width, height, fighter, tick, mirror) {
  const lw = fighter.pose?.[15]
  const rw = fighter.pose?.[16]
  const wristMid = lw && rw
    ? { x: (lw.x + rw.x) / 2, y: (lw.y + rw.y) / 2 }
    : fighter.handCenter
  const start = toScreen(wristMid, width, height, mirror)
  const aim = fighter.beamDirection || { x: -1, y: 0 }
  const direction = { x: mirror ? -aim.x : aim.x, y: aim.y }
  const magnitude = Math.hypot(direction.x, direction.y) || 1
  direction.x /= magnitude
  direction.y /= magnitude
  const perpendicular = { x: -direction.y, y: direction.x }
  const length = Math.max(width, height) * 1.5
  const end = { x: start.x + direction.x * length, y: start.y + direction.y * length }

  const isRecover = fighter.state === 'RECOVER'
  const taper = isRecover ? clamp(fighter.beamAlpha, 0, 1) : 1
  const ssjBoost = fighter.isSuperSaiyan ? 1.18 : 1
  const widthScale = (isRecover ? 0.06 + taper * 0.94 : 1) * ssjBoost
  const waveAmpScale = isRecover ? 0.12 + taper * 0.88 : 1

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  if (glows.blue) {
    const originGlow = 190 * ssjBoost * (isRecover ? taper : 1)
    ctx.globalAlpha = 0.78 * taper
    ctx.drawImage(glows.blue, start.x - originGlow / 2, start.y - originGlow / 2, originGlow, originGlow)
  }
  if (glows.cyan) {
    const coreGlow = 125 * ssjBoost * (isRecover ? 0.3 + taper * 0.7 : 1)
    ctx.globalAlpha = 0.92 * taper
    ctx.drawImage(glows.cyan, start.x - coreGlow / 2, start.y - coreGlow / 2, coreGlow, coreGlow)
  }

  ctx.globalAlpha = isRecover ? Math.pow(taper, 0.85) : 1
  strokeWave(ctx, start, end, direction, perpendicular, 95 * widthScale, 14 * waveAmpScale, tick, 'rgba(29,78,216,0.74)')
  strokeWave(ctx, start, end, direction, perpendicular, 48 * widthScale, 8 * waveAmpScale, tick, 'rgba(34,211,238,0.96)')
  if (!isRecover || taper > 0.2) {
    strokeWave(ctx, start, end, direction, perpendicular, Math.max(1.2, 18 * widthScale), 2.5 * waveAmpScale, tick, 'rgba(255,255,255,0.98)')
  }

  if (!isRecover) {
    drawShockwaves(ctx, start, direction, tick, fighter.fireElapsed || 0)
  }

  ctx.restore()
}

function strokeWave(ctx, start, end, direction, perpendicular, width, amplitude, tick, color) {
  ctx.strokeStyle = color
  ctx.lineWidth = Math.max(1, width)
  ctx.lineCap = 'round'
  ctx.beginPath()
  const length = Math.hypot(end.x - start.x, end.y - start.y)
  const segments = 52
  for (let index = 0; index <= segments; index += 1) {
    const t = index / segments
    const distance = t * length
    const wave = Math.sin(distance * 0.045 - tick * 0.45) * amplitude * (0.18 + t * 0.82)
    const x = start.x + direction.x * distance + perpendicular.x * wave
    const y = start.y + direction.y * distance + perpendicular.y * wave
    if (index === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.stroke()
}

function drawShockwaves(ctx, start, direction, tick, fireElapsed) {
  const angle = Math.atan2(direction.y, direction.x)
  ctx.globalAlpha = 0.84
  for (let index = 0; index < 3; index += 1) {
    const radius = 14 + ((tick * 3.4 + index * 34) % 82)
    const x = start.x + direction.x * (radius * 0.45)
    const y = start.y + direction.y * (radius * 0.45)
    ctx.strokeStyle = 'rgba(224,252,255,0.85)'
    ctx.lineWidth = 2.4
    ctx.beginPath()
    ctx.ellipse(x, y, radius * 0.44, radius, angle, 0, TAU)
    ctx.stroke()
  }

  const ringCycle = fireElapsed < 0.65 ? fireElapsed : (fireElapsed % 2.4)
  if (ringCycle < 0.65) {
    const ringProgress = ringCycle / 0.65
    const ringRadius = 26 + ringProgress * 195
    ctx.globalAlpha = (1 - ringProgress) * 0.92
    ctx.strokeStyle = 'rgba(186,230,253,0.96)'
    ctx.lineWidth = Math.max(1.8, 7 * (1 - ringProgress))
    ctx.beginPath()
    ctx.arc(start.x, start.y, ringRadius, 0, TAU)
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function drawFiringScreenEdgeFlash(ctx, width, height, fighter, tick) {
  const burst = clamp(1 - (fighter.fireElapsed || 0) / 0.4, 0, 1)
  const pulse = 0.14 + Math.sin(tick * 0.45) * 0.05 + burst * 0.3
  const edgeSize = Math.round(Math.min(width, height) * 0.13)

  ctx.save()
  ctx.globalCompositeOperation = 'lighter'

  const topGrad = ctx.createLinearGradient(0, 0, 0, edgeSize)
  topGrad.addColorStop(0, `rgba(56, 189, 248, ${pulse})`)
  topGrad.addColorStop(1, 'rgba(56, 189, 248, 0)')
  ctx.fillStyle = topGrad
  ctx.fillRect(0, 0, width, edgeSize)

  const bottomGrad = ctx.createLinearGradient(0, height, 0, height - edgeSize)
  bottomGrad.addColorStop(0, `rgba(37, 99, 235, ${pulse})`)
  bottomGrad.addColorStop(1, 'rgba(37, 99, 235, 0)')
  ctx.fillStyle = bottomGrad
  ctx.fillRect(0, height - edgeSize, width, edgeSize)

  const leftGrad = ctx.createLinearGradient(0, 0, edgeSize, 0)
  leftGrad.addColorStop(0, `rgba(34, 211, 238, ${pulse * 0.85})`)
  leftGrad.addColorStop(1, 'rgba(34, 211, 238, 0)')
  ctx.fillStyle = leftGrad
  ctx.fillRect(0, 0, edgeSize, height)

  const rightGrad = ctx.createLinearGradient(width, 0, width - edgeSize, 0)
  rightGrad.addColorStop(0, `rgba(34, 211, 238, ${pulse * 0.85})`)
  rightGrad.addColorStop(1, 'rgba(34, 211, 238, 0)')
  ctx.fillStyle = rightGrad
  ctx.fillRect(width - edgeSize, 0, edgeSize, height)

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
