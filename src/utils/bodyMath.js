const CORE_LANDMARKS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
const LOWER_LANDMARKS = [23, 24, 25, 26, 27, 28, 29, 30, 31, 32]

// Ultra-clean core torso & legs wireframe (00:02–00:39): no lines across arms or face during idle
const TACTICAL_BODY_CONNECTIONS = [
  [11, 12], // leftShoulder - rightShoulder
  [12, 24], // rightShoulder - rightHip
  [24, 23], // rightHip - leftHip
  [23, 11], // leftHip - leftShoulder
  [23, 25], // leftHip - leftKnee
  [24, 26], // rightHip - rightKnee
]

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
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

  if (!isVisible(ls, 0.25) || !isVisible(rs, 0.25) || !isVisible(le, 0.2) || !isVisible(re, 0.2)) return null
  if (!isVisible(lw, 0.35) || !isVisible(rw, 0.35)) return null

  const shoulderWidth = distance(ls, rs)
  if (shoulderWidth <= 0.03) return null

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
export class LandmarkSmoother {
  constructor() {
    this.minAlpha = 0.35
    this.maxAlpha = 0.95
    this.filteredPoses = []
    this.poses = []
  }

  reset() {
    this.filteredPoses = []
    this.poses = []
  }

  update(poses = [], dt = 1 / 30) {
    const frameScale = Math.max(0.25, (dt || 1 / 30) * 30)
    const nextFilteredPoses = []

    this.poses = poses.map((landmarks, poseIndex) => {
      const oldLandmarks = this.filteredPoses[poseIndex]
      if (!oldLandmarks || oldLandmarks.length !== landmarks.length) {
        nextFilteredPoses[poseIndex] = landmarks
        return landmarks
      }

      const nextFiltered = new Array(landmarks.length)
      const nextPredicted = landmarks.map((point, index) => {
        const oldPoint = oldLandmarks[index]
        if (!oldPoint) {
          nextFiltered[index] = point
          return point
        }

        const dx = point.x - oldPoint.x
        const dy = point.y - oldPoint.y
        const normalizedSpeed = Math.hypot(dx, dy) / frameScale
        const alpha = clamp(this.minAlpha + normalizedSpeed * 18, this.minAlpha, this.maxAlpha)

        const filteredX = oldPoint.x + dx * alpha
        const filteredY = oldPoint.y + dy * alpha
        const previousZ = oldPoint.z ?? 0
        const currentZ = point.z ?? previousZ
        const filteredZ = previousZ + (currentZ - previousZ) * alpha

        nextFiltered[index] = {
          ...point,
          x: filteredX,
          y: filteredY,
          z: filteredZ,
        }

        return {
          ...point,
          x: clamp(filteredX + (filteredX - oldPoint.x) * 0.5, 0, 1),
          y: clamp(filteredY + (filteredY - oldPoint.y) * 0.5, 0, 1),
          z: filteredZ + (filteredZ - previousZ) * 0.5,
        }
      })

      nextFilteredPoses[poseIndex] = nextFiltered
      return nextPredicted
    })

    this.filteredPoses = nextFilteredPoses
    return { poses: this.poses }
  }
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
 * Draws only the ultra-faint 1px torso reference wireframe (rgba(180, 220, 255, 0.22)),
 * with zero dots, circles, or glowing lines cluttering the person.
 */
export function drawTrackingOverlay(ctx, width, height, poses, mirror = false) {
  ctx.save()
  ctx.lineWidth = 1
  ctx.strokeStyle = 'rgba(180, 220, 255, 0.22)'

  poses.forEach((pose) => {
    TACTICAL_BODY_CONNECTIONS.forEach(([start, end]) => {
      const a = pose[start]
      const b = pose[end]
      if (!isVisible(a, 0.22) || !isVisible(b, 0.22)) return
      const screenA = toScreen(a, width, height, mirror)
      const screenB = toScreen(b, width, height, mirror)
      ctx.beginPath()
      ctx.moveTo(screenA.x, screenA.y)
      ctx.lineTo(screenB.x, screenB.y)
      ctx.stroke()
    })
  })
  // Twinkling star dots on the main joints (constellation look)
  const t = (typeof performance !== 'undefined' ? performance.now() : 0) / 1000
  ctx.globalCompositeOperation = 'lighter'
  poses.forEach((pose, p) => {
    ;[11, 12, 13, 14, 23, 24, 25, 26].forEach((idx, k) => {
      const joint = pose[idx]
      if (!isVisible(joint, 0.3)) return
      const point = toScreen(joint, width, height, mirror)
      const twinkle = 0.45 + 0.55 * Math.pow(Math.max(0, Math.sin(t * 2.2 + k * 1.7 + p)), 2)
      ctx.fillStyle = `rgba(210,240,255,${0.35 + twinkle * 0.5})`
      ctx.beginPath()
      ctx.arc(point.x, point.y, 1.6 + twinkle * 1.4, 0, Math.PI * 2)
      ctx.fill()
    })
  })
  ctx.restore()
}
