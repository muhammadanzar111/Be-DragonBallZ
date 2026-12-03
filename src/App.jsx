import { useEffect, useRef, useState } from 'react'
import { Activity, Camera, CircleHelp, Crosshair, Expand, Hand, Heart, Maximize2, Pause, Play, RotateCcw, Settings2, ShieldCheck, Upload, Volume2, VolumeX, Zap } from 'lucide-react'
import { createTracker, disposeTrackerSingletons } from './vision/tracker.js'
import { LandmarkSmoother, analyzeBodyFraming, drawTrackingOverlay, getBodyStatus } from './utils/bodyMath.js'
import { FighterStateMachine } from './utils/dbzStateMachine.js'
import { renderDbzArena } from './renderers/dbzRenderer.js'
import { dbzAudio } from './audio/dbzAudio.js'
import './App.css'

const INITIAL_STATS = { fps: 0, pose: false, hands: 0, status: 'WAITING FOR CAMERA', joints: 0, inferenceMs: 0 }
const EMPTY_PLAYER_HUD = {
  playerLabel: 'PLAYER 1',
  stateLabel: 'READY',
  isSuperSaiyan: false,
  barProgress: 0,
  barTheme: 'blue',
  checks: { handsTogether: false, pullBackToHip: false, thrustForward: false, openPalms: false },
  formPercent: 0,
  promptCaption: 'Cup both hands together at your hip to charge — or bend low with fists at your hips to power up!',
}
const GESTURE_ROWS = [
  ['handsTogether', 'Hands together'],
  ['pullBackToHip', 'Pull back to hip'],
  ['thrustForward', 'Thrust forward'],
  ['openPalms', 'Open palms'],
]

function countVisibleWrists(pose) {
  if (!pose) return 0
  return [15, 16].filter((index) => pose[index] && (pose[index].visibility ?? pose[index].presence ?? 1) > 0.35).length
}

function App() {
  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const modelsRef = useRef(null)
  const streamRef = useRef(null)
  const smootherRef = useRef(new LandmarkSmoother())
  const stateMachineRef = useRef(new FighterStateMachine())
  const fightersRef = useRef([null, null])
  const smoothedRef = useRef({ poses: [] })
  const lastDetectionMsRef = useRef(0)
  const audioStateRef = useRef({ state: 'READY', transformed: false })
  const detectionFrameRef = useRef(0)
  const fileInputRef = useRef(null)

  const [stats, setStats] = useState(INITIAL_STATS)
  const [sessionActive, setSessionActive] = useState(false)
  const [paused, setPaused] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [mirror, setMirror] = useState(true)
  const [showSkeleton, setShowSkeleton] = useState(true)
  const [elapsed, setElapsed] = useState(0)
  const [sourceType, setSourceType] = useState('camera')
  const [videoUrl, setVideoUrl] = useState(null)
  const [isMuted, setIsMuted] = useState(false)
  const [combat, setCombat] = useState({ state: 'IDLE', charge: 0, transformed: false })
  const [playerHud, setPlayerHud] = useState(EMPTY_PLAYER_HUD)
  const [playerCount, setPlayerCount] = useState(0)

  const playerHudBarRef = useRef(null)
  const displayOptionsRef = useRef({ mirror, showSkeleton, sourceType })
  const hudSnapshotRef = useRef({
    stats: INITIAL_STATS,
    playerCount: 0,
    combat: { state: 'READY', charge: 0, transformed: false },
    playerHud: EMPTY_PLAYER_HUD,
  })
  const renderFramesRef = useRef(0)
  const fpsDisplayRef = useRef(0)

  useEffect(() => {
    displayOptionsRef.current = { mirror, showSkeleton, sourceType }
  }, [mirror, showSkeleton, sourceType])

  useEffect(() => { dbzAudio.muted = isMuted }, [isMuted])

  // Spacebar = instant test trigger: 100% charge, FIRING, 3.0s beam (works alongside live hand tracking)
  useEffect(() => {
    if (!sessionActive || paused) return undefined
    const onKeyDown = (event) => {
      if (event.code !== 'Space' && event.key !== ' ') return
      if (event.repeat) return
      const tag = event.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) return
      event.preventDefault()
      const fighter = stateMachineRef.current.forceFire(0, 3.0)
      if (!fighter) return
      const previous = fightersRef.current[0]
      fightersRef.current = [
        { ...fighter, pose: previous?.pose ?? null, framing: previous?.framing ?? null },
        fightersRef.current[1],
      ]
      audioStateRef.current = { ...audioStateRef.current, state: 'FIRING' }
      dbzAudio.playKamehamehaBlast()
      hudSnapshotRef.current = {
        ...hudSnapshotRef.current,
        combat: { state: 'FIRING', charge: 100, transformed: Boolean(fighter.isSuperSaiyan) },
        playerHud: fighter.hud || hudSnapshotRef.current.playerHud,
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionActive, paused])

  // 60ms throttled HUD snapshot sync
  useEffect(() => {
    if (!sessionActive || paused) return undefined
    let fpsWindowStart = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const elapsedMs = now - fpsWindowStart
      if (elapsedMs >= 420) {
        fpsDisplayRef.current = Math.round((renderFramesRef.current * 1000) / Math.max(1, elapsedMs))
        renderFramesRef.current = 0
        fpsWindowStart = now
      }
      const snapshot = hudSnapshotRef.current
      if (playerHudBarRef.current) {
        playerHudBarRef.current.style.width = `${snapshot.playerHud.barProgress}%`
      }
      setStats({ ...snapshot.stats, fps: fpsDisplayRef.current })
      setPlayerCount(snapshot.playerCount)
      setCombat(snapshot.combat)
      setPlayerHud(snapshot.playerHud)
    }, 60)
    return () => window.clearInterval(timer)
  }, [sessionActive, paused])

  useEffect(() => {
    if (!sessionActive || paused) return undefined
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [sessionActive, paused])

  useEffect(() => () => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    if (videoUrl) URL.revokeObjectURL(videoUrl)
  }, [videoUrl])

  useEffect(() => () => {
    disposeTrackerSingletons()
  }, [])

  // Decoupled requestAnimationFrame inference loop (processes only fresh video frames)
  useEffect(() => {
    if (!sessionActive || paused) return undefined
    const video = videoRef.current
    if (!video || !modelsRef.current) return undefined
    let active = true
    let inferenceFrameId = null

    const processLatestFrame = (rafTime) => {
      if (!active) return
      if (video.readyState >= 2) {
        const result = modelsRef.current?.detect(video, rafTime)
        if (result) {
          const now = Number(rafTime) || performance.now()
          const dt = lastDetectionMsRef.current
            ? Math.min(0.12, Math.max(1 / 120, (now - lastDetectionMsRef.current) / 1000))
            : 1 / 30
          lastDetectionMsRef.current = now

          const isMirrored = displayOptionsRef.current.sourceType === 'camera' && displayOptionsRef.current.mirror
          const rawPoses = result.poseLandmarks || []
          const nextSmooth = smootherRef.current.update(rawPoses, dt)
          smoothedRef.current = nextSmooth

          const framings = nextSmooth.poses.map((pose) => analyzeBodyFraming(pose))
          fightersRef.current = stateMachineRef.current.update(nextSmooth.poses, framings, isMirrored, dt)

          const primary = fightersRef.current[0]
          detectionFrameRef.current += 1
          if (primary?.state === 'CHARGING' && detectionFrameRef.current % 6 === 0) dbzAudio.playChargeTick(primary.charge)
          if (primary?.state === 'FIRING' && audioStateRef.current.state !== 'FIRING') dbzAudio.playKamehamehaBlast()
          if (primary?.isSuperSaiyan && !audioStateRef.current.transformed) dbzAudio.playSuperSaiyanSurge()
          audioStateRef.current = { state: primary?.state || 'READY', transformed: Boolean(primary?.isSuperSaiyan) }

          const body = primary?.pose ? getBodyStatus(primary.pose) : null
          hudSnapshotRef.current = {
            stats: {
              ...INITIAL_STATS,
              pose: Boolean(body?.pose),
              hands: countVisibleWrists(primary?.pose),
              status: body?.label || 'NO BODY DETECTED',
              joints: body?.visibleJoints || 0,
              inferenceMs: Math.round(result.inferenceMs || 0),
            },
            playerCount: nextSmooth.poses.length,
            combat: {
              state: primary?.state || 'READY',
              charge: Math.round(primary?.charge || 0),
              transformed: Boolean(primary?.isSuperSaiyan),
            },
            playerHud: primary?.hud || EMPTY_PLAYER_HUD,
          }
        }
      }
      inferenceFrameId = requestAnimationFrame(processLatestFrame)
    }

    inferenceFrameId = requestAnimationFrame(processLatestFrame)
    return () => {
      active = false
      if (inferenceFrameId !== null) cancelAnimationFrame(inferenceFrameId)
    }
  }, [sessionActive, paused, sourceType])

  // Transparent canvas overlay loop: video renders natively via CSS transform: scaleX(-1); VFX & text stay un-flipped
  useEffect(() => {
    if (!sessionActive || paused) return undefined
    let frameId = null
    let previousRender = performance.now()

    const paint = (rafTime) => {
      const video = videoRef.current
      const canvas = canvasRef.current
      if (video && canvas && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          canvas.width = video.videoWidth
          canvas.height = video.videoHeight
        }
        const now = rafTime || performance.now()
        const context = canvas.getContext('2d')
        const renderMirror = displayOptionsRef.current.sourceType === 'camera' && displayOptionsRef.current.mirror
        const dt = Math.min(0.05, Math.max(0, (now - previousRender) / 1000))
        previousRender = now

        context.clearRect(0, 0, canvas.width, canvas.height)

        renderDbzArena(
          context,
          canvas.width,
          canvas.height,
          fightersRef.current,
          renderMirror,
          now / 16.667,
          dt,
        )

        if (displayOptionsRef.current.showSkeleton) {
          drawTrackingOverlay(
            context,
            canvas.width,
            canvas.height,
            smoothedRef.current.poses,
            renderMirror,
          )
        }
        renderFramesRef.current += 1
      }
      frameId = requestAnimationFrame(paint)
    }

    frameId = requestAnimationFrame(paint)
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId)
    }
  }, [sessionActive, paused])

  async function startSession() {
    setError('')
    setLoading(true)
    try {
      if (!modelsRef.current) {
        modelsRef.current = await createTracker()
      } else {
        modelsRef.current.reset?.()
      }

      if (sourceType === 'camera') {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30, max: 60 } },
          audio: false,
        })
        streamRef.current = stream
        videoRef.current.srcObject = stream
      } else if (videoUrl) {
        videoRef.current.srcObject = null
        videoRef.current.src = videoUrl
        videoRef.current.loop = true
      } else {
        throw new Error('Choose a video file to begin.')
      }

      await videoRef.current.play()
      smootherRef.current.reset()
      stateMachineRef.current.reset()
      fightersRef.current = [null, null]
      smoothedRef.current = { poses: [] }
      lastDetectionMsRef.current = 0
      renderFramesRef.current = 0
      fpsDisplayRef.current = 0
      detectionFrameRef.current = 0
      audioStateRef.current = { state: 'READY', transformed: false }
      hudSnapshotRef.current = {
        stats: { ...INITIAL_STATS, status: 'LOOKING FOR BODY' },
        playerCount: 0,
        combat: { state: 'READY', charge: 0, transformed: false },
        playerHud: EMPTY_PLAYER_HUD,
      }
      setElapsed(0)
      setPaused(false)
      setSessionActive(true)
      setStats({ ...INITIAL_STATS, status: 'LOOKING FOR BODY' })
      setPlayerHud(EMPTY_PLAYER_HUD)
    } catch (cause) {
      streamRef.current?.getTracks().forEach((track) => track.stop())
      streamRef.current = null
      setError(
        cause?.name === 'NotAllowedError'
          ? 'Camera permission is blocked. Allow camera access in your browser and try again.'
          : `Could not start tracking. ${cause?.message || 'Check your camera connection.'}`,
      )
    } finally {
      setLoading(false)
    }
  }

  function stopSession() {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    videoRef.current?.pause()
    if (videoRef.current) videoRef.current.srcObject = null
    modelsRef.current?.reset?.()
    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext('2d')
      ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height)
    }
    setSessionActive(false)
    setPaused(false)
    setStats(INITIAL_STATS)
    setCombat({ state: 'IDLE', charge: 0, transformed: false })
    setPlayerHud(EMPTY_PLAYER_HUD)
    setPlayerCount(0)
  }

  function handleUpload(event) {
    const file = event.target.files?.[0]
    if (!file) return
    if (videoUrl) URL.revokeObjectURL(videoUrl)
    setVideoUrl(URL.createObjectURL(file))
    setSourceType('video')
    setError('')
    if (sessionActive) stopSession()
  }

  function togglePause() {
    if (!videoRef.current) return
    if (videoRef.current.paused) {
      videoRef.current.play()
      setPaused(false)
    } else {
      videoRef.current.pause()
      setPaused(true)
    }
  }

  const time = `${String(Math.floor(elapsed / 60)).padStart(2, '0')}:${String(elapsed % 60).padStart(2, '0')}`
  const visiblePercent = Math.min(100, (stats.joints / 33) * 100)

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#home" aria-label="Become DragonBallZ home">
          <span className="brand-mark"><Zap size={19} fill="currentColor" /></span>
          <span className="brand-name">BECOME<span>DRAGONBALLZ</span></span>
        </a>
        <div className="top-center"><span className="live-dot" /> LIVE TRAINING <span className="top-divider">/</span> MOVEMENT LAB</div>
        <div className="header-tools">
          <button className="icon-button" onClick={() => setShowSkeleton((value) => !value)} title="Toggle tracking skeleton">
            <Expand size={16} /><span>{showSkeleton ? 'SKELETON ON' : 'SKELETON OFF'}</span>
          </button>
          <button className="icon-button" onClick={() => setIsMuted((value) => !value)} title={isMuted ? 'Unmute sound effects' : 'Mute sound effects'}>
            {isMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}<span>{isMuted ? 'SOUND OFF' : 'SOUND ON'}</span>
          </button>
          <button className="icon-button help-button" title="About this prototype">
            <CircleHelp size={18} /><span>HELP</span>
          </button>
        </div>
      </header>

      <section className="intro-row">
        <div>
          <div className="eyebrow"><span>01</span> YOUR TRAINING SPACE</div>
          <h1>OWN YOUR <span>POWER.</span></h1>
          <p className="intro-copy">Move with intent. Your body is the controller.</p>
        </div>
        <div className="session-chip">
          <span className="session-label">SESSION</span>
          <span className="session-time">{time}</span>
          <span className="session-mode"><span className="tiny-dot" /> {sourceType === 'camera' ? 'PERSONAL TRAINING' : 'VIDEO PLAYBACK'}</span>
        </div>
      </section>

      <section className="workbench">
        <div className="camera-panel">
          <div className="camera-toolbar">
            <div className="camera-heading">
              <span className="toolbar-icon"><Crosshair size={15} /></span>
              <span>{sourceType === 'camera' ? 'LIVE CAMERA FEED' : 'VIDEO PLAYBACK'}</span>
              <span className="feed-index">CAM_01</span>
            </div>
            <div className="feed-tools">
              <span className={`connection ${sessionActive ? 'connected' : ''}`}><span />{sessionActive ? 'CONNECTED' : 'STANDBY'}</span>
              <button className="icon-button small-tool" onClick={() => setMirror((value) => !value)} title="Toggle mirrored camera">
                <RotateCcw size={15} />
              </button>
              <button className="icon-button small-tool" onClick={() => document.querySelector('.camera-stage')?.requestFullscreen?.()} title="Fullscreen">
                <Maximize2 size={15} />
              </button>
            </div>
          </div>

          <div className="camera-stage relative overflow-hidden">
            <video
              ref={videoRef}
              className={`camera-video ${sourceType === 'camera' && mirror ? 'mirrored' : ''}`}
              playsInline
              muted
              aria-label="Camera or uploaded video"
            />
            <canvas ref={canvasRef} className="camera-overlay" aria-hidden="true" />

            {/* Top-Right PLAYER 1 Gaming HUD Card */}
            <section
              className="absolute top-3 right-3 z-20 w-56 max-w-[calc(100%-1.5rem)] box-border rounded-xl bg-slate-900/75 backdrop-blur-md border border-slate-700/60 p-3 shadow-xl text-slate-100"
              aria-label="Player 1 combat status"
            >
              <div className="text-base font-black italic tracking-wide text-sky-400" style={{ fontFamily: 'Barlow Condensed, Impact, sans-serif', textShadow: '0 0 10px rgba(56,189,248,0.32)' }}>
                {playerHud.playerLabel}
              </div>
              {playerHud.isSuperSaiyan && (
                <div className="mt-0.5 text-[11px] font-extrabold uppercase tracking-wider text-amber-400">
                  ★ SUPER SAIYAN
                </div>
              )}
              <div className="mt-0.5 text-xs font-extrabold uppercase tracking-widest text-white">
                {playerHud.stateLabel}
              </div>
              <div className="my-2 h-2 w-full overflow-hidden rounded-full bg-slate-800/90">
                <div
                  ref={playerHudBarRef}
                  className={`h-full rounded-full bg-gradient-to-r transition-[width] duration-75 ${
                    playerHud.barTheme === 'gold'
                      ? 'from-amber-500 via-yellow-300 to-white'
                      : 'from-blue-600 via-sky-400 to-white'
                  }`}
                  style={{ width: `${playerHud.barProgress}%` }}
                />
              </div>
              <ul className="space-y-1 text-xs">
                {GESTURE_ROWS.map(([key, label]) => {
                  const complete = playerHud.checks[key]
                  return (
                    <li key={key} className={`flex items-center gap-2 ${complete ? 'font-medium text-slate-100' : 'text-slate-400'}`}>
                      <span className={`w-3 text-center font-black ${complete ? 'text-emerald-400' : 'text-rose-500'}`} aria-hidden="true">
                        {complete ? '✓' : '✗'}
                      </span>
                      <span className="truncate">{label}</span>
                    </li>
                  )
                })}
              </ul>
              <div className="mt-2 text-xs font-extrabold tracking-wider text-sky-400">
                FORM {playerHud.formPercent}%
              </div>
            </section>

            <div className="scanline" />
            <div className="corner corner-tl" />
            <div className="corner corner-tr" />
            <div className="corner corner-bl" />
            <div className="corner corner-br" />

            <div className="stage-top stage-top-left">
              <span className="rec"><i />{sessionActive ? 'REC' : 'READY'}</span>
              <span>360P&nbsp; / &nbsp;{stats.fps > 0 ? `${stats.fps} FPS` : '60 FPS'}</span>
            </div>

            {!sessionActive && (
              <div className="camera-empty">
                <div className="camera-emblem"><Camera size={25} /></div>
                <span className="empty-overline">YOUR ARENA IS READY</span>
                <span className="empty-title">STEP INTO<br />THE <b>FRAME.</b></span>
                <span className="empty-subtitle">Enable your camera or choose a video to begin.</span>
                <button className="start-button" onClick={startSession} disabled={loading}>
                  <span>{loading ? 'INITIALIZING TRACKER' : sourceType === 'camera' ? 'ENABLE CAMERA' : 'START VIDEO SESSION'}</span>
                  <span className="button-arrow">{loading ? <Activity size={17} className="spin" /> : <Play size={16} fill="currentColor" />}</span>
                </button>
                <span className="privacy-note"><ShieldCheck size={13} /> YOUR VIDEO STAYS ON THIS DEVICE</span>
              </div>
            )}

            {paused && <div className="pause-mask">SESSION PAUSED</div>}
            {sessionActive && (
              <div className={`detection-badge ${stats.pose ? 'detected' : 'searching'}`}>
                <span className="badge-pulse" />
                {stats.pose ? stats.status : 'SEARCHING FOR BODY'}
              </div>
            )}
            {sessionActive && playerHud.promptCaption && (
              <div className="pointer-events-none absolute bottom-9 left-1/2 z-20 max-w-[90%] -translate-x-1/2 rounded-full border border-slate-700/60 bg-slate-950/80 px-4 py-1.5 text-center text-xs font-medium tracking-wide text-slate-100 shadow-lg backdrop-blur-md">
                {playerHud.promptCaption}
              </div>
            )}
            <div className="stage-bottom">
              <span>POSE MODEL&nbsp; <b>LITE GPU</b></span>
              <span>TRACKING&nbsp; <b>33 POINTS</b></span>
              <span>INFERENCE&nbsp; <b>{stats.inferenceMs ? `${stats.inferenceMs}MS` : 'REAL-TIME'}</b></span>
            </div>
          </div>

          <div className="camera-controls">
            <div className="control-group">
              <span className="control-label">SESSION</span>
              <button className={`control-button ${paused ? 'is-active' : ''}`} onClick={togglePause} disabled={!sessionActive}>
                {paused ? <Play size={15} /> : <Pause size={15} />}{paused ? 'RESUME' : 'PAUSE'}
              </button>
              <button className="control-button" onClick={stopSession} disabled={!sessionActive}>
                <span className="stop-square" />END SESSION
              </button>
              <button className="control-button" onClick={() => { setSourceType('camera'); if (sessionActive) stopSession() }}>
                <Camera size={14} />LIVE
              </button>
              <button className="control-button" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} />VIDEO
              </button>
              <input ref={fileInputRef} type="file" accept="video/*" onChange={handleUpload} className="hidden" />
            </div>
            <div className="control-group right-controls">
              <button className="icon-button" title="Camera settings"><Settings2 size={17} /></button>
            </div>
          </div>

          {error && <div className="camera-error" role="alert">{error}</div>}
        </div>

        <aside className="side-panel">
          <div className="side-heading"><span className="eyebrow"><span>02</span> YOUR READOUT</span><Activity size={16} /></div>
          <div className="detection-card">
            <div className="card-topline">
              <span>BODY DETECTION</span>
              <span className={`status-indicator ${stats.pose ? 'on' : ''}`}><i />{stats.pose ? 'ACTIVE' : sessionActive ? 'SCANNING' : 'IDLE'}</span>
            </div>
            <div className="detection-title">{stats.status}</div>
            <div className="detection-subtitle">
              {stats.pose ? 'Full body in view. You’re all set.' : sessionActive ? 'Position yourself in the frame and begin your movement.' : 'Start a session to detect your movement.'}
            </div>
            <div className="confidence-row"><span>VISIBLE LANDMARKS</span><span>{String(stats.joints).padStart(2, '0')}<i> / 33</i></span></div>
            <div className="meter"><span style={{ width: `${visiblePercent}%` }} /></div>
          </div>

          <div className="metrics">
            <div className="metric-card">
              <div className="metric-label"><Activity size={14} /> FRAME RATE</div>
              <div className="metric-value">{stats.fps}<small>FPS</small></div>
              <div className="metric-foot"><span className="metric-dot" />{sessionActive ? 'LIVE PERFORMANCE' : 'AWAITING CAMERA'}</div>
            </div>
            <div className="metric-card">
              <div className="metric-label"><Hand size={14} /> WRISTS TRACKED</div>
              <div className="metric-value">{stats.hands}<small> / 2</small></div>
              <div className="metric-foot"><span className="metric-dot" />{stats.hands === 2 ? 'GESTURE READY' : 'SHOW BOTH HANDS'}</div>
            </div>
          </div>

          <div className="combat-card">
            <div className="combat-heading"><Zap size={14} /> KI COMBAT STATE <span>{playerCount}P</span></div>
            <div className="combat-state">
              {combat.state === 'CHARGING'
                ? `CHARGING · ${combat.charge}%`
                : combat.state === 'FIRING'
                  ? 'KAMEHAMEHA!'
                  : combat.state === 'RECOVER'
                    ? 'RECOVERING'
                    : combat.transformed
                      ? 'SUPER SAIYAN'
                      : 'READY'}
            </div>
            <div className="ki-meter"><span style={{ width: `${combat.charge}%` }} /></div>
          </div>

          <div className="tip-card">
            <span className="tip-icon"><Zap size={15} /></span>
            <div>
              <span className="tip-heading">TRAINING TIP <span>01 / 03</span></span>
              <p>Cup hands at waist or lower chest to charge Ki, then thrust forward to fire. Raise and flex both arms above shoulder level to power up.</p>
            </div>
          </div>

          <div className="privacy-card">
            <Heart size={14} />
            <span>Built for your movement.<br /><b>Private by design.</b></span>
            <ShieldCheck size={16} className="privacy-shield" />
          </div>
        </aside>
      </section>

      <footer className="footer">
        <span>DBZ <i>·</i> MOVEMENT TRACKER</span>
        <span>POWER UP AT YOUR OWN PACE <Zap size={12} fill="currentColor" /></span>
        <span>MEDIAPIPE <i>·</i> ON-DEVICE AI</span>
      </footer>
    </main>
  )
}

export default App
