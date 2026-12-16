const CORE_LANDMARKS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
const LOWER_LANDMARKS = [23, 24, 25, 26, 27, 28, 29, 30, 31, 32]


const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
export const isSolidJoint = (point, minVis = 0.6) =>
  Boolean(point) &&
  (point.visibility ?? point.presence ?? 1) >= minVis &&
  point.x > 0.01 && point.x < 0.99 && point.y > 0.01 && point.y < 0.99
const isVisible = (point, minVis = 0.35) => Boolean(point) && (point.visibility ?? point.presence ?? 1) > minVis

export function toScreen(point, width, height, mirror = false) {
  return {
    x: (mirror ? 1 - point.x : point.x) * width,
    y: point.y * height,
  }
}

export function jointAngle(a, joint, c) {
  if (!a || !joint || !c) return 0
  const ax = a.x - joint.x
  const ay = a.y - joint.y
  const cx = c.x - joint.x
  const cy = c.y - joint.y
  const denominator = Math.hypot(ax, ay) * Math.hypot(cx, cy)
  if (denominator < 1e-6) return 0
  return Math.acos(clamp((ax * cx + ay * cy) / denominator, -1, 1)) * 180 / Math.PI
}

/**
 * Computes gesture geometry from PoseLandmarker keypoints (shoulders 11/12, elbows 13/14,
 * wrists 15/16, hips 23/24) normalized by live shoulderWidth.
 */
export function calculateGestureGeometry(pose, wasHandsTogether = false, motion = {}) {
  const ls = pose?.[11]
  const rs = pose?.[12]
  const le = pose?.[13]
  const re = pose?.[14]
  const lw = pose?.[15]
  const rw = pose?.[16]
  const lh = pose?.[23]
  const rh = pose?.[24]

  if (!isVisible(ls, 0.3) || !isVisible(rs, 0.3) || !isVisible(le, 0.35) || !isVisible(re, 0.35)) return null
  // BOTH hands must be clearly seen inside the frame. A half-hidden or guessed second wrist
  // (the model "hallucinates" off-screen joints) must never count as a second hand.
  const wristMin = motion.sustain ? 0.4 : 0.6 // starting needs clear wrists; once active, small dips are tolerated
  if (!isSolidJoint(lw, wristMin) || !isSolidJoint(rw, wristMin)) return null

  const shoulderWidth = distance(ls, rs)
  if (shoulderWidth <= 0.03) return null
  // each wrist must sit at a believable distance from its own elbow
  const forearmL = distance(le, lw) / shoulderWidth
  const forearmR = distance(re, rw) / shoulderWidth
  if (forearmL < 0.2 || forearmL > 2.2 || forearmR < 0.2 || forearmR > 2.2) return null

  const shoulderMid = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 }
  const wristMid = { x: (lw.x + rw.x) / 2, y: (lw.y + rw.y) / 2 }
  const hipsVisible = isVisible(lh, 0.35) && isVisible(rh, 0.35)
  const hipMid = hipsVisible
    ? { x: (lh.x + rh.x) / 2, y: (lh.y + rh.y) / 2 }
    : { x: shoulderMid.x, y: shoulderMid.y + shoulderWidth * 1.4 }
  const torsoHeight = hipsVisible
    ? Math.max(shoulderWidth * 0.65, distance(shoulderMid, hipMid))
    : shoulderWidth * 1.4

  const wristDist = distance(lw, rw)
  const armsAtSides = wristDist >= shoulderWidth * 0.95 &&
    lw.y > shoulderMid.y + torsoHeight * 0.85 &&
    rw.y > shoulderMid.y + torsoHeight * 0.85
  const charging = Boolean(motion.chargeOrigin)
  const handsTogether = !armsAtSides &&
    (wristDist < shoulderWidth * 0.95 || (wasHandsTogether && wristDist <= shoulderWidth * (charging ? 1.35 : 1.15)))

  const leftElbowAngle = jointAngle(ls, le, lw)
  const rightElbowAngle = jointAngle(rs, re, rw)

  // Upper torso / chest zone (kept for HUD / debugging only: raising the cup is NOT a thrust any more)
  const inChestZone = wristMid.y >= shoulderMid.y - 0.35 * shoulderWidth &&
    wristMid.y <= shoulderMid.y + 0.65 * shoulderWidth

  const chargePercent = motion.chargePercent ?? 0
  const anchor = motion.chargeOrigin
  const wristZ = ((lw.z ?? 0) + (rw.z ?? 0)) * 0.5
  const shoulderZ = ((ls.z ?? 0) + (rs.z ?? 0)) * 0.5
  const relZ = wristZ - shoulderZ

  // A real release = a deliberate throw. Lifting / carrying the orb around is never a release.
  // (a) both arms straighten while the hands are raised above the hip line (side-on view)
  const armsStraight = leftElbowAngle > 140 && rightElbowAngle > 140
  const handsRaised = wristMid.y < hipMid.y - 0.12 * torsoHeight
  const extended = armsStraight && handsRaised
  // (b) hands push toward the camera, measured against the depth they had while charging
  const zPush = motion.chargeZBase != null && relZ < motion.chargeZBase - 0.14
  // (c) hands travel far from the charge spot AND are moving fast
  const farFromAnchor = anchor ? distance(wristMid, anchor) > 0.5 * shoulderWidth : false
  // moving up/out only: dropping the hands back down toward the hip is never a throw
  const notDropping = anchor ? wristMid.y < anchor.y + 0.15 * shoulderWidth : false
  const fastAway = farFromAnchor && notDropping && motion.forwardSurge === true

  const thrustForward = chargePercent >= 25 &&
    !armsAtSides &&
    wristDist <= 1.5 * shoulderWidth &&
    (extended || zPush || fastAway)

  // Orb stays alive from hip up to just under the chin; while already charging allow even a bit higher
  const pullBackToHip = handsTogether &&
    wristMid.y >= shoulderMid.y - (charging ? 0.45 : 0.15) * shoulderWidth &&
    !thrustForward

  return {
    sw: shoulderWidth,
    shoulderWidth,
    torsoHeight,
    shoulderMid,
    wristMid,
    hipMid,
    wristDist,
    leftElbowAngle,
    rightElbowAngle,
    handsTogether,
    pullBackToHip,
    thrustForward,
    chestHeight: inChestZone,
    forwardSurge: motion.forwardSurge === true,
    relZ,
  }
}

/**
 * Velocity-adaptive landmark filter (alpha 0.35 at rest -> 0.95 on fast thrusts)
 * with 0.5-frame velocity lead on the output while preserving clean filtered state.
 */
const TWO_PI = Math.PI * 2
const lowPassAlpha = (cutoffHz, dt) => 1 / (1 + 1 / (TWO_PI * cutoffHz) / dt)

/**
 * Velocity-adaptive landmark filter (One Euro filter).
 *
 * - Standing still: very low cutoff -> rock-steady joints, no jitter.
 * - Moving fast (a thrust / swing): the cutoff rises with speed, so the output tracks the raw
 *   landmark almost 1:1 -> no trailing delay.
 * - It also estimates a per-landmark velocity. The render loop uses it (see `predict`) to
 *   extrapolate to "now", so a 30 Hz tracker drives a smooth 60 Hz overlay with no stair-stepping.
 *
 * Drop-in replacement for the old smoother: same `update(poses, dt)` -> `{ poses }`, same `reset()`.
 */
export class LandmarkSmoother {
  constructor(options = {}) {
    this.minCutoff = options.minCutoff ?? 1.0 // Hz while still
    this.beta = options.beta ?? 80 // extra Hz per (normalized unit / second)
    this.dCutoff = options.dCutoff ?? 8 // Hz, low-pass for the velocity estimate
    this.leadGain = options.leadGain ?? 0.8
    this.maxLead = options.maxLead ?? 0.12 // seconds
    this.deadZone = options.deadZone ?? 0.3 // normalized units / second
    this.speedFloor = options.speedFloor ?? 0.2 // normalized units / second treated as noise
    this.tracks = []
    this.poses = []
    this.timestamp = 0
  }

  reset() {
    this.tracks = []
    this.poses = []
    this.timestamp = 0
  }

  update(poses = [], dt = 1 / 30, now = typeof performance !== 'undefined' ? performance.now() : 0) {
    const step = clamp(dt || 1 / 30, 1 / 240, 0.2)
    const dAlpha = lowPassAlpha(this.dCutoff, step)
    this.timestamp = now
    const nextTracks = []

    this.poses = poses.map((landmarks, poseIndex) => {
      const count = landmarks.length
      let track = this.tracks[poseIndex]
      if (!track || track.count !== count) {
        track = { count, f: new Float32Array(count * 3), v: new Float32Array(count * 3) }
        landmarks.forEach((point, i) => {
          track.f[i * 3] = point.x
          track.f[i * 3 + 1] = point.y
          track.f[i * 3 + 2] = point.z ?? 0
        })
        nextTracks[poseIndex] = track
        return landmarks
      }

      const out = new Array(count)
      for (let i = 0; i < count; i += 1) {
        const point = landmarks[i]
        const visibility = point.visibility ?? point.presence ?? 1
        const minCutoff = visibility > 0.5 ? this.minCutoff : this.minCutoff * 0.5
        const raw = [point.x, point.y, point.z ?? 0]
        const filtered = [0, 0, 0]
        for (let axis = 0; axis < 3; axis += 1) {
          const k = i * 3 + axis
          const previous = track.f[k]
          const rawVelocity = (raw[axis] - previous) / step
          const velocity = track.v[k] + dAlpha * (rawVelocity - track.v[k])
          // speedFloor: tracker noise looks like slow "motion"; ignore it so rest stays rock steady
          const alpha = lowPassAlpha(minCutoff + this.beta * Math.max(0, Math.abs(velocity) - this.speedFloor), step)
          const value = previous + alpha * (raw[axis] - previous)
          track.v[k] = velocity
          track.f[k] = value
          filtered[axis] = value
        }
        out[i] = { ...point, x: filtered[0], y: filtered[1], z: filtered[2] }
      }
      nextTracks[poseIndex] = track
      return out
    })

    this.tracks = nextTracks
    return { poses: this.poses }
  }

  /**
   * Poses extrapolated to `nowMs` (+ model latency). Called every animation frame, so a 30 Hz
   * tracker produces 60 Hz motion. Safe at rest: velocity is ~0 there, so nothing wobbles.
   */
  predict(nowMs, latencyMs = 0) {
    if (!this.poses.length) return this.poses
    const lead = clamp((nowMs - this.timestamp + latencyMs) / 1000, 0, this.maxLead) * this.leadGain
    if (lead <= 0) return this.poses
    return this.poses.map((landmarks, poseIndex) => {
      const track = this.tracks[poseIndex]
      if (!track || track.count !== landmarks.length) return landmarks
      return landmarks.map((point, i) => {
        if ((point.visibility ?? point.presence ?? 1) < 0.2) return point
        const vx = track.v[i * 3]
        const vy = track.v[i * 3 + 1]
        // Dead-zone: tiny velocities are tracker noise, only real motion is extrapolated
        const speed = Math.hypot(vx, vy)
        const gate = speed < this.deadZone ? 0 : Math.min(1, (speed - this.deadZone) / this.deadZone)
        if (gate <= 0) return point
        return {
          ...point,
          x: clamp(point.x + vx * lead * gate, -0.05, 1.05),
          y: clamp(point.y + vy * lead * gate, -0.05, 1.05),
          z: (point.z ?? 0) + track.v[i * 3 + 2] * lead * gate,
        }
      })
    })
  }
}

/**
 * Live "hand rig" from a pose: where the palms are and which way the arms point.
 * Used by the state machine (30 Hz) AND by the renderer every frame (60 Hz, on predicted poses),
 * so the beam origin and aim follow the hands with no extra smoothing stage.
 */
export function computeHandRig(pose) {
  const lw = pose?.[15]
  const rw = pose?.[16]
  const ls = pose?.[11]
  const rs = pose?.[12]
  if (!isVisible(lw, 0.2) || !isVisible(rw, 0.2) || !ls || !rs) return null

  const palmOf = (wrist, pinky, index) => {
    if (isVisible(pinky, 0.3) && isVisible(index, 0.3)) {
      const mx = (pinky.x + index.x) / 2
      const my = (pinky.y + index.y) / 2
      const ox = mx - wrist.x
      const oy = my - wrist.y
      const reach = Math.hypot(ox, oy)
      const limit = Math.hypot(ls.x - rs.x, ls.y - rs.y) * 0.45
      if (reach > 1e-5 && reach <= limit) return { x: wrist.x + ox * 0.45, y: wrist.y + oy * 0.45 }
    }
    return { x: wrist.x, y: wrist.y }
  }
  const leftPalm = palmOf(lw, pose[17], pose[19])
  const rightPalm = palmOf(rw, pose[18], pose[20])
  const palmCenter = { x: (leftPalm.x + rightPalm.x) / 2, y: (leftPalm.y + rightPalm.y) / 2 }

  const shoulderMid = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 }
  const lh = pose[23]
  const rh = pose[24]
  const hipMid = isVisible(lh, 0.3) && isVisible(rh, 0.3)
    ? { x: (lh.x + rh.x) / 2, y: (lh.y + rh.y) / 2 }
    : { x: shoulderMid.x, y: shoulderMid.y + Math.hypot(ls.x - rs.x, ls.y - rs.y) * 1.5 }
  const chest = { x: shoulderMid.x + (hipMid.x - shoulderMid.x) * 0.22, y: shoulderMid.y + (hipMid.y - shoulderMid.y) * 0.22 }

  const toPalm = { x: palmCenter.x - chest.x, y: palmCenter.y - chest.y }
  const handLength = Math.hypot(toPalm.x, toPalm.y)

  // Forearm direction (elbow -> wrist), averaged over both arms
  let fx = 0
  let fy = 0
  ;[[13, 15], [14, 16]].forEach(([elbowIndex, wristIndex]) => {
    const elbow = pose[elbowIndex]
    const wrist = pose[wristIndex]
    if (!isVisible(elbow, 0.3) || !isVisible(wrist, 0.3)) return
    const dx = wrist.x - elbow.x
    const dy = wrist.y - elbow.y
    const length = Math.hypot(dx, dy)
    if (length > 0.02) {
      fx += dx / length
      fy += dy / length
    }
  })
  const forearmLength = Math.hypot(fx, fy)

  let aim = null
  if (handLength > 0.035) {
    const chestDir = { x: toPalm.x / handLength, y: toPalm.y / handLength }
    if (forearmLength > 0.3) {
      const ax = chestDir.x * 0.5 + (fx / forearmLength) * 0.5
      const ay = chestDir.y * 0.5 + (fy / forearmLength) * 0.5
      const length = Math.hypot(ax, ay) || 1
      aim = { x: ax / length, y: ay / length }
    } else {
      aim = chestDir
    }
  }
  return { palmCenter, leftPalm, rightPalm, chest, aim, handLength, shoulderMid, hipMid }
}

export function getBodyStatus(landmarks, threshold = 0.35) {
  if (!landmarks?.length) return { pose: false, label: 'NO BODY DETECTED', visibleJoints: 0, coverage: 0 }
  const visible = (index) => (landmarks[index]?.visibility ?? landmarks[index]?.presence ?? 1) >= threshold
  const visibleJoints = landmarks.filter((point) => (point.visibility ?? point.presence ?? 1) >= threshold).length
  const core = CORE_LANDMARKS.filter(visible).length
  const lower = LOWER_LANDMARKS.filter(visible).length
  const shouldersVisible = visible(11) && visible(12)
  const pose = core >= 4 && shouldersVisible
  const fullBody = pose && lower >= 6 && visible(11) && visible(12) && visible(23) && visible(24)
  return {
    pose,
    label: fullBody ? 'FULL BODY DETECTED' : pose ? 'HALF BODY DETECTED' : 'BODY PARTIALLY DETECTED',
    visibleJoints,
    coverage: visibleJoints / landmarks.length,
    fullBody,
  }
}

/** Derives normalized anchors and framing metadata from a pose. */
export function analyzeBodyFraming(landmarks) {
  const body = getBodyStatus(landmarks)
  const leftShoulder = landmarks?.[11]
  const rightShoulder = landmarks?.[12]
  const leftHip = landmarks?.[23]
  const rightHip = landmarks?.[24]
  const hasShoulders = Boolean(leftShoulder && rightShoulder)
  const hasHips = isVisible(leftHip, 0.35) && isVisible(rightHip, 0.35)
  const shoulderCenter = hasShoulders
    ? { x: (leftShoulder.x + rightShoulder.x) / 2, y: (leftShoulder.y + rightShoulder.y) / 2 }
    : { x: 0.5, y: 0.5 }
  const torsoScale = hasShoulders
    ? Math.max(0.08, Math.hypot(rightShoulder.x - leftShoulder.x, rightShoulder.y - leftShoulder.y))
    : 0.08
  const hipAnchor = hasHips
    ? { x: (leftHip.x + rightHip.x) / 2, y: (leftHip.y + rightHip.y) / 2 }
    : { x: shoulderCenter.x, y: shoulderCenter.y + torsoScale * 1.4 }

  return {
    mode: body.pose ? (body.fullBody ? 'FULL_BODY' : 'HALF_BODY') : 'NO_BODY',
    shoulderCenter,
    hipAnchor,
    torsoScale,
  }
}

/**
 * Cinematic 1px translucent wireframe mesh with pinpoint joint dots.
 * (No thick neon skeleton lines: just a faint torso/limb mesh and tiny bright dots.)
 */
const MESH_BONES = [
  [11, 12], [12, 24], [24, 23], [23, 11], // torso
  [11, 13], [13, 15], [12, 14], [14, 16], // arms
  [23, 25], [25, 27], [24, 26], [26, 28], // legs
]
const MESH_CROSS = [[11, 24], [12, 23]] // torso diagonals give the "mesh" feel
const MESH_DOTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]

export function drawTrackingOverlay(ctx, width, height, poses, mirror = false) {
  ctx.save()
  ctx.lineWidth = 1
  ctx.lineCap = 'round'
  poses.forEach((pose) => {
    const screen = (index, min) => {
      const point = pose[index]
      return isVisible(point, min) ? toScreen(point, width, height, mirror) : null
    }
    const stroke = (list, alpha, min) => {
      ctx.strokeStyle = `rgba(190, 228, 255, ${alpha})`
      ctx.beginPath()
      list.forEach(([a, b]) => {
        const from = screen(a, min)
        const to = screen(b, min)
        if (!from || !to) return
        ctx.moveTo(from.x, from.y)
        ctx.lineTo(to.x, to.y)
      })
      ctx.stroke()
    }
    stroke(MESH_CROSS, 0.1, 0.3)
    stroke(MESH_BONES, 0.26, 0.25)

    ctx.globalCompositeOperation = 'lighter'
    ctx.fillStyle = 'rgba(225, 245, 255, 0.85)'
    ctx.beginPath()
    MESH_DOTS.forEach((index) => {
      const point = screen(index, 0.3)
      if (!point) return
      ctx.moveTo(point.x + 1.4, point.y)
      ctx.arc(point.x, point.y, 1.4, 0, TWO_PI)
    })
    ctx.fill()
    ctx.globalCompositeOperation = 'source-over'
  })
  ctx.restore()
}
