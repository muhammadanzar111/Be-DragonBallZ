import { calculateGestureGeometry, computeHandRig, isSolidJoint, jointAngle } from './bodyMath.js'

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const RECOVER_SECONDS = 0.8
const CHARGE_SECONDS = 3.5
const MIN_FIRE_CHARGE = 25
const RELEASE_GRACE_SECONDS = 0.45
const HANDS_LOST_GRACE = 0.12 // seconds: tolerate a 1-3 frame detection dropout, then cut the ball/beam instantly
const CHARGE_ENTRY_FRAMES = 6 // the two-hand cup must be held ~0.2 s before a ball appears
const TRANSFORM_SECONDS = 2.75 // measured from the reference video (power bar fills in ~2.75 s)
const AURA_SECONDS = 16
const SPLASH_SECONDS = 1.5

function getChargeCallout(charge) {
  if (charge <= 33) return 'KA...'
  if (charge <= 66) return 'ME...'
  return 'HA...'
}

export class FighterStateMachine {
  constructor() {
    this.fighters = [this.createEmptyState(0), this.createEmptyState(1)]
  }

  createEmptyState(id) {
    return {
      id,
      state: 'READY',
      powerState: 'READY',
      charge: 0,
      fireTimer: 0,
      fireElapsed: 0,
      maxFireDuration: 3.1,
      recoverTimer: 0,
      releaseGraceTimer: 0,
      chargeOrigin: null,
      chargeZBase: null,
      handsLostTimer: 0,
      isSuperSaiyan: false,
      auraTimer: 0,
      splashTimer: 0,
      powerHoldSeconds: 0,
      powerProgress: 0,
      powerPoseLatched: false,
      transformationFlash: 0,
      shockwave: 0,
      beamAlpha: 0,
      beamDirection: { x: id === 0 ? -1 : 1, y: 0 },
      handCenter: null,
      previousWristMid: null,
      previousWristZ: null,
      thrustFrames: 0,
      chargePoseFrames: 0,
      checklist: { handsTogether: false, pullBackToHip: false, thrustForward: false, openPalms: false },
      comicCallout: '',
      hud: null,
    }
  }

  reset() {
    this.fighters = [this.createEmptyState(0), this.createEmptyState(1)]
  }

  /** Test hook (Spacebar): instantly puts a fighter into a full-power FIRING state. */
  forceFire(slot = 0, seconds = 3.0) {
    const fighter = this.fighters[slot]
    if (!fighter) return null
    fighter.state = 'FIRING'
    fighter.charge = 100
    fighter.maxFireDuration = seconds
    fighter.fireTimer = seconds
    fighter.fireElapsed = 0
    fighter.recoverTimer = 0
    fighter.releaseGraceTimer = 0
    fighter.chargeOrigin = null
    fighter.beamAlpha = 1
    fighter.comicCallout = 'HAAAA!'
    if (!fighter.handCenter) fighter.handCenter = { x: 0.5, y: 0.55 }
    this.syncHud(fighter, slot, { handsTogether: true, thrustForward: true, openPalms: true, formPercent: 100 })
    return fighter
  }

  /** Hands left the picture: the ball and the beam disappear immediately (no lingering charge or beam). */
  cutCombat(fighter) {
    fighter.state = 'READY'
    fighter.charge = 0
    fighter.fireTimer = 0
    fighter.fireElapsed = 0
    fighter.recoverTimer = 0
    fighter.releaseGraceTimer = 0
    fighter.beamAlpha = 0
    fighter.chargeOrigin = null
    fighter.chargeZBase = null
    fighter.chargePoseFrames = 0
    fighter.comicCallout = ''
  }

  update(poses = [], framingList = [], mirror = true, deltaSeconds = 1 / 30) {
    const dt = clamp(deltaSeconds || 1 / 30, 1 / 120, 0.12)
    const entries = poses.map((pose, index) => {
      const centerX = ((pose[11]?.x ?? 0.5) + (pose[12]?.x ?? 0.5)) / 2
      return { pose, framing: framingList[index], index, screenX: mirror ? 1 - centerX : centerX }
    }).sort((a, b) => a.screenX - b.screenX)

    return [0, 1].map((slot) => {
      const fighter = this.fighters[slot]
      const entry = entries[slot]
      this.advanceTimers(fighter, dt)

      if (!entry?.pose || !entry.framing || entry.framing.mode === 'NO_BODY') {
        fighter.previousWristMid = null
        fighter.previousWristZ = null
        fighter.thrustFrames = 0
        fighter.chargePoseFrames = 0
        fighter.checklist = { handsTogether: false, pullBackToHip: false, thrustForward: false, openPalms: false }
        fighter.handsLostTimer += dt
        if (fighter.handsLostTimer >= HANDS_LOST_GRACE && (fighter.state === 'CHARGING' || fighter.state === 'FIRING')) this.cutCombat(fighter)
        if (fighter.state === 'FIRING') {
          // within the short dropout grace only: keep last handCenter & beamDirection
          fighter.comicCallout = 'HAAAA!'
        } else if (fighter.state === 'CHARGING') {
          if (fighter.charge >= MIN_FIRE_CHARGE && fighter.releaseGraceTimer > 0) {
            fighter.releaseGraceTimer = Math.max(0, fighter.releaseGraceTimer - dt)
          } else {
            this.decayCharge(fighter, dt, true)
          }
        }
        this.syncHud(fighter, slot)
        return { ...fighter, pose: null, framing: null, poseIndex: -1 }
      }

      const { pose, framing } = entry
      const wristMid = pose[15] && pose[16]
        ? { x: (pose[15].x + pose[16].x) / 2, y: (pose[15].y + pose[16].y) / 2 }
        : null
      const wristZ = pose[15] && pose[16] ? ((pose[15].z ?? 0) + (pose[16].z ?? 0)) / 2 : 0
      const frameScale = Math.max(0.25, dt * 30)
      const wristVelocity = wristMid && fighter.previousWristMid
        ? Math.hypot(wristMid.x - fighter.previousWristMid.x, wristMid.y - fighter.previousWristMid.y) / frameScale
        : 0
      const depthSurge = fighter.previousWristZ !== null && (wristZ - fighter.previousWristZ) / frameScale < -0.015
      const canSurgeRelease = fighter.state === 'CHARGING' && fighter.charge >= MIN_FIRE_CHARGE

      const geometry = calculateGestureGeometry(pose, fighter.checklist.handsTogether, {
        forwardSurge: canSurgeRelease && (wristVelocity > 0.025 || depthSurge),
        chargeOrigin: fighter.state === 'CHARGING' ? fighter.chargeOrigin : null,
        chargePercent: fighter.state === 'CHARGING' ? fighter.charge : 0,
        chargeZBase: fighter.state === 'CHARGING' ? fighter.chargeZBase : null,
        sustain: fighter.state === 'CHARGING' || fighter.state === 'FIRING',
      })

      if (!geometry) {
        fighter.previousWristMid = wristMid
        fighter.previousWristZ = wristZ
        // both hands not clearly visible: no power-up progress, and no half-built charge pose carries over
        this.updatePowerState(fighter, false, dt)
        if (fighter.state !== 'CHARGING') fighter.chargePoseFrames = 0
        fighter.handsLostTimer += dt
        if (fighter.handsLostTimer >= HANDS_LOST_GRACE && (fighter.state === 'CHARGING' || fighter.state === 'FIRING')) this.cutCombat(fighter)
        if (fighter.state === 'FIRING') {
          // within the short dropout grace only
          if (wristMid) fighter.handCenter = wristMid
          fighter.beamAlpha = 1
          fighter.comicCallout = 'HAAAA!'
        } else if (fighter.state === 'CHARGING') {
          if (fighter.charge >= MIN_FIRE_CHARGE && fighter.releaseGraceTimer > 0) {
            fighter.releaseGraceTimer = Math.max(0, fighter.releaseGraceTimer - dt)
            fighter.comicCallout = getChargeCallout(fighter.charge)
          } else if (fighter.charge < MIN_FIRE_CHARGE) {
            this.decayCharge(fighter, dt, true)
          } else {
            fighter.charge = Math.max(0, fighter.charge - dt * 32)
            if (fighter.charge < MIN_FIRE_CHARGE) this.decayCharge(fighter, dt, true)
            else fighter.comicCallout = getChargeCallout(fighter.charge)
          }
        }
        const activeFiring = fighter.state === 'FIRING'
        fighter.checklist = {
          handsTogether: activeFiring,
          pullBackToHip: false,
          thrustForward: activeFiring,
          openPalms: activeFiring,
        }
        this.syncHud(fighter, slot, {
          ...fighter.checklist,
          formPercent: activeFiring ? 85 : 0,
        })
        return { ...fighter, pose, framing, poseIndex: entry.index }
      }
      fighter.handsLostTimer = 0

      const { handsTogether, pullBackToHip, thrustForward } = geometry
      fighter.thrustFrames = thrustForward ? fighter.thrustFrames + 1 : 0
      const openPalms = Boolean(thrustForward || fighter.state === 'FIRING')
      const chargePose = handsTogether && pullBackToHip
      const handCenter = geometry.wristMid

      // Live hand rig: palm centre + aim along the arms (chest -> palms blended with forearm direction).
      // The poses are already velocity-adaptive filtered, so the aim is applied directly: no extra lag stage.
      const rig = computeHandRig(pose)
      const handLength = rig ? rig.handLength : 0
      const handVector = rig?.aim ? rig.aim : { x: 0, y: 0 }
      if (rig?.aim) fighter.beamDirection = { x: rig.aim.x, y: rig.aim.y }

      // Super Saiyan needs the REAL pose, with every joint genuinely visible:
      //  - squat: full lower body in frame, both knees bent, both fists down at the hips
      //  - or both fists raised well above the shoulders with the elbows bent and wide apart
      const wristsSeparated = !handsTogether && geometry.wristDist > geometry.sw * 0.65
      const lowerBodySeen = [23, 24, 25, 26, 27, 28].every((idx) => isSolidJoint(pose[idx], 0.55))
      const hipMidY = lowerBodySeen ? (pose[23].y + pose[24].y) / 2 : 0
      const squatWithFistsAtHips = wristsSeparated && lowerBodySeen &&
        geometry.wristMid.y >= geometry.shoulderMid.y + geometry.torsoHeight * 0.4 &&
        Math.abs(geometry.wristMid.y - hipMidY) <= geometry.torsoHeight * 0.7 &&
        this.isSquatting(pose)
      const raisedFlexingArms = wristsSeparated &&
        isSolidJoint(pose[13], 0.55) && isSolidJoint(pose[14], 0.55) &&
        pose[15].y < pose[11].y - geometry.sw * 0.3 &&
        pose[16].y < pose[12].y - geometry.sw * 0.3 &&
        geometry.wristDist >= geometry.sw * 1.1 &&
        geometry.leftElbowAngle < 100 &&
        geometry.rightElbowAngle < 100
      const powerPose = squatWithFistsAtHips || raisedFlexingArms
      this.updatePowerState(fighter, powerPose, dt)

      fighter.handCenter = rig?.palmCenter ?? handCenter

      if (fighter.state === 'FIRING') {
        fighter.beamAlpha = 1
        fighter.comicCallout = 'HAAAA!'
      } else if (fighter.state === 'RECOVER') {
        fighter.comicCallout = ''
      } else if (fighter.state === 'CHARGING' && fighter.charge >= MIN_FIRE_CHARGE && thrustForward) {
        // Immediate 1-frame transition from CHARGING -> FIRING
        fighter.state = 'FIRING'
        // Beam duration matched to the reference video: ~6.2 s at full charge (3.1 s minimum, same 1:2 scaling as before)
        fighter.maxFireDuration = 3.1 + (fighter.charge / 100) * 3.1
        fighter.fireTimer = fighter.maxFireDuration
        fighter.fireElapsed = 0
        fighter.releaseGraceTimer = 0
        fighter.chargeOrigin = null
        fighter.beamAlpha = 1
        fighter.comicCallout = 'HAAAA!'
        if (handLength > 0.035 && rig?.aim) {
          fighter.beamDirection = { x: handVector.x, y: handVector.y }
        } else {
          // Dead-center on chest defaults forward/outward horizontally
          fighter.beamDirection = { x: fighter.id === 0 ? -1 : 1, y: 0 }
        }
      } else if (chargePose) {
        fighter.chargePoseFrames += 1
        if (!fighter.chargeOrigin) {
          fighter.chargeOrigin = { ...handCenter }
        } else {
          // Track average hip cup origin gently so slow shifts don't fake a thrust, while fast swings > 0.12*sw trigger immediately
          fighter.chargeOrigin = {
            x: fighter.chargeOrigin.x + (handCenter.x - fighter.chargeOrigin.x) * Math.min(1, dt * 1.5),
            y: fighter.chargeOrigin.y + (handCenter.y - fighter.chargeOrigin.y) * Math.min(1, dt * 1.5),
          }
        }
        // Depth baseline while cupped (slow follow) so a Z-push is measured against it
        fighter.chargeZBase = fighter.chargeZBase == null
          ? geometry.relZ
          : fighter.chargeZBase + (geometry.relZ - fighter.chargeZBase) * Math.min(1, dt * 2)
        if (fighter.state === 'CHARGING' || fighter.chargePoseFrames >= CHARGE_ENTRY_FRAMES) {
          fighter.state = 'CHARGING'
          fighter.charge = Math.min(100, fighter.charge + (100 / CHARGE_SECONDS) * dt)
          fighter.releaseGraceTimer = RELEASE_GRACE_SECONDS
          fighter.comicCallout = getChargeCallout(fighter.charge)
          fighter.beamAlpha = 0
        }
      } else if (fighter.state === 'CHARGING') {
        fighter.chargePoseFrames = 0
        if (fighter.charge >= MIN_FIRE_CHARGE && fighter.releaseGraceTimer > 0) {
          // 0.45s release grace window mid-swing so fast thrusts never cancel charge to 0 before reaching chest
          fighter.releaseGraceTimer = Math.max(0, fighter.releaseGraceTimer - dt)
          fighter.comicCallout = getChargeCallout(fighter.charge)
        } else if (fighter.charge < MIN_FIRE_CHARGE) {
          this.decayCharge(fighter, dt, true)
        } else {
          fighter.charge = Math.max(0, fighter.charge - dt * 36)
          if (fighter.charge < MIN_FIRE_CHARGE) {
            this.decayCharge(fighter, dt, true)
          } else {
            fighter.comicCallout = getChargeCallout(fighter.charge)
          }
        }
      } else {
        fighter.chargePoseFrames = 0
        fighter.chargeOrigin = null
        fighter.releaseGraceTimer = 0
        fighter.state = 'READY'
        fighter.charge = Math.max(0, fighter.charge - dt * 36)
        fighter.comicCallout = ''
      }

      if (fighter.state !== 'CHARGING') fighter.chargeZBase = null
      fighter.previousWristMid = wristMid
      fighter.previousWristZ = wristZ
      const effectiveThrust = thrustForward || fighter.state === 'FIRING'
      fighter.checklist = {
        handsTogether: handsTogether || fighter.state === 'FIRING',
        pullBackToHip: fighter.state === 'FIRING' ? false : pullBackToHip,
        thrustForward: effectiveThrust,
        openPalms: openPalms || effectiveThrust,
      }
      this.syncHud(fighter, slot, {
        ...fighter.checklist,
        formPercent: this.formPercent(geometry, fighter.state, chargePose, effectiveThrust, openPalms, powerPose, handsTogether),
      })
      return { ...fighter, pose, framing, poseIndex: entry.index }
    })
  }

  advanceTimers(fighter, dt) {
    fighter.transformationFlash = Math.max(0, fighter.transformationFlash - dt * 2.2)
    fighter.splashTimer = Math.max(0, fighter.splashTimer - dt)

    if (fighter.isSuperSaiyan) {
      fighter.auraTimer = Math.max(0, fighter.auraTimer - dt)
      if (fighter.auraTimer <= 0) {
        fighter.isSuperSaiyan = false
        fighter.powerState = 'READY'
      }
    }

    if (fighter.state === 'FIRING') {
      fighter.fireElapsed += dt
      fighter.fireTimer = Math.max(0, fighter.fireTimer - dt)
      if (fighter.fireTimer <= 0) {
        fighter.state = 'RECOVER'
        fighter.recoverTimer = RECOVER_SECONDS
        fighter.comicCallout = ''
      }
    } else if (fighter.state === 'RECOVER') {
      fighter.recoverTimer = Math.max(0, fighter.recoverTimer - dt)
      fighter.beamAlpha = clamp(fighter.recoverTimer / RECOVER_SECONDS, 0, 1)
      if (fighter.recoverTimer <= 0) {
        fighter.state = 'READY'
        fighter.charge = 0
        fighter.beamAlpha = 0
        fighter.fireElapsed = 0
        fighter.chargeOrigin = null
        fighter.releaseGraceTimer = 0
        fighter.comicCallout = ''
      }
    }
  }

  updatePowerState(fighter, powerPose, dt) {
    if (!powerPose) {
      fighter.powerHoldSeconds = 0
      fighter.powerProgress = 0
      fighter.powerPoseLatched = false
      if (!fighter.isSuperSaiyan) fighter.powerState = 'READY'
      return
    }
    fighter.powerHoldSeconds += dt
    fighter.powerProgress = clamp(fighter.powerHoldSeconds / TRANSFORM_SECONDS, 0, 1)
    fighter.powerState = fighter.isSuperSaiyan ? 'SUPER_SAIYAN' : fighter.powerPoseLatched ? 'READY' : 'POWERING_UP'
    if (!fighter.isSuperSaiyan && !fighter.powerPoseLatched && fighter.powerHoldSeconds >= TRANSFORM_SECONDS) {
      fighter.isSuperSaiyan = true
      fighter.auraTimer = AURA_SECONDS
      fighter.splashTimer = SPLASH_SECONDS
      fighter.powerPoseLatched = true
      fighter.powerState = 'SUPER_SAIYAN'
      fighter.transformationFlash = 0.45
    }
  }

  isSquatting(pose) {
    // Only real, clearly visible joints count. Guessing the legs from a half-body view is not a squat.
    if (![23, 24, 25, 26, 27, 28].every((idx) => isSolidJoint(pose[idx], 0.55))) return false
    const left = jointAngle(pose[23], pose[25], pose[27])
    const right = jointAngle(pose[24], pose[26], pose[28])
    return left > 0 && right > 0 && left < 135 && right < 135
  }

  decayCharge(fighter, dt, rapid) {
    fighter.state = 'READY'
    fighter.charge = Math.max(0, fighter.charge - dt * (rapid ? 90 : 32))
    fighter.chargeOrigin = null
    fighter.releaseGraceTimer = 0
    fighter.comicCallout = ''
    fighter.beamAlpha = 0
  }

  formPercent(geometry, state, chargePose, thrustForward, openPalms, powerPose, handsTogether) {
    if (state === 'READY' && !powerPose && !chargePose && !thrustForward && !handsTogether) return 0
    if (state === 'FIRING' || thrustForward) {
      const avgElbow = (geometry.leftElbowAngle + geometry.rightElbowAngle) / 2
      const extScore = clamp((avgElbow - 80) / 90, 0.35, 1)
      const palmBonus = openPalms ? 16 : 6
      return Math.round(clamp(44 + extScore * 40 + palmBonus, 40, 100))
    }
    if (state === 'RECOVER') return 65
    if (powerPose) {
      return Math.round(clamp(35 + Math.max(0.2, 1 - Math.abs(geometry.wristDist - geometry.sw * 1.1) / geometry.sw) * 55, 40, 100))
    }
    if (chargePose || state === 'CHARGING') {
      const cup = clamp(1 - geometry.wristDist / (geometry.sw * 0.95), 0, 1)
      const hip = clamp(1 - Math.abs(geometry.wristMid.y - geometry.hipMid.y) / (geometry.torsoHeight * 0.6), 0, 1)
      return Math.round(clamp(45 + (cup * 0.65 + hip * 0.35) * 55, 40, 100))
    }
    if (handsTogether) {
      const cup = clamp(1 - geometry.wristDist / (geometry.sw * 0.95), 0, 1)
      return Math.round(clamp(40 + cup * 25, 40, 65))
    }
    return 0
  }

  getPromptCaption(fighter) {
    if (fighter.state === 'FIRING') {
      return 'HAAAA! Hold the thrust to keep the beam going.'
    }
    if (fighter.state === 'CHARGING') {
      return fighter.charge < 25 ? 'Keep charging...' : 'Now THRUST both palms forward — HA!'
    }
    if (fighter.powerState === 'POWERING_UP') {
      return 'AAAAHHH! Stay low with your fists at your hips to go Super Saiyan!'
    }
    if (fighter.isSuperSaiyan && fighter.splashTimer > 0) {
      return 'SUPER SAIYAN! Now cup your hands at your hip for a stronger Kamehameha.'
    }
    return 'Cup both hands together at your hip to charge — or bend low with fists at your hips to power up!'
  }

  syncHud(fighter, slot, checks = {}) {
    const stateLabel = fighter.state === 'FIRING'
      ? 'FIRING'
      : fighter.state === 'RECOVER'
        ? 'RECOVER'
        : fighter.state === 'CHARGING'
          ? 'CHARGING'
          : fighter.powerState === 'POWERING_UP'
            ? 'POWERING UP...'
            : 'READY'

    const progress = fighter.state === 'CHARGING'
      ? fighter.charge
      : fighter.state === 'FIRING'
        ? Math.max(0, (fighter.fireTimer / Math.max(0.1, fighter.maxFireDuration)) * 100)
        : fighter.state === 'RECOVER'
          ? 0
          : fighter.powerState === 'POWERING_UP'
            ? (fighter.powerHoldSeconds / TRANSFORM_SECONDS) * 100
            : fighter.isSuperSaiyan
              ? (fighter.auraTimer / AURA_SECONDS) * 100
              : 0

    fighter.hud = {
      playerLabel: `PLAYER ${slot + 1}`,
      stateLabel,
      isSuperSaiyan: Boolean(fighter.isSuperSaiyan),
      barProgress: Math.round(clamp(progress, 0, 100)),
      barTheme: (fighter.powerState === 'POWERING_UP' || fighter.isSuperSaiyan) ? 'gold' : 'blue',
      checks: {
        handsTogether: Boolean(checks.handsTogether),
        pullBackToHip: Boolean(checks.pullBackToHip),
        thrustForward: Boolean(checks.thrustForward),
        openPalms: Boolean(checks.openPalms),
      },
      formPercent: checks.formPercent ?? 0,
      promptCaption: this.getPromptCaption(fighter),
    }
  }
}
