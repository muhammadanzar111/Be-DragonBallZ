import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'

const MODEL_BASE = 'https://storage.googleapis.com/mediapipe-models'
const WASM_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm'
const MAX_INFERENCE_WIDTH = 480
const MAX_INFERENCE_HEIGHT = 270

let singletonPosePromise = null
let singletonPose = null
let lastMonotonicTimestamp = 0

async function loadSingletonPoseLandmarker() {
  if (singletonPose) return singletonPose

  if (!singletonPosePromise) {
    singletonPosePromise = (async () => {
      const files = await FilesetResolver.forVisionTasks(WASM_BASE)
      const baseOptions = {
        modelAssetPath: `${MODEL_BASE}/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`,
      }
      const poseConfig = {
        baseOptions,
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      }

      let pose
      try {
        pose = await PoseLandmarker.createFromOptions(files, {
          ...poseConfig,
          baseOptions: { ...baseOptions, delegate: 'GPU' },
        })
      } catch {
        pose?.close()
        pose = await PoseLandmarker.createFromOptions(files, poseConfig)
      }

      singletonPose = pose
      return pose
    })().catch((error) => {
      singletonPosePromise = null
      throw error
    })
  }

  return singletonPosePromise
}

/**
 * Create (or reuse) a single-model PoseLandmarker GPU pipeline for zero-lag tracking.
 * Feeds the native lightweight video stream directly (downscaling only if > 640x360).
 */
export async function createTracker() {
  const pose = await loadSingletonPoseLandmarker()

  let inferenceCanvas = null
  let inferenceContext = null
  let lastProcessedTime = -1

  return {
    reset() {
      lastProcessedTime = -1
    },
    detect(video, timestamp) {
      if (!video || video.readyState < 2 || video.currentTime === lastProcessedTime) return null
      lastProcessedTime = video.currentTime

      const sourceWidth = video.videoWidth || MAX_INFERENCE_WIDTH
      const sourceHeight = video.videoHeight || MAX_INFERENCE_HEIGHT
      let inputSource = video

      if (sourceWidth > MAX_INFERENCE_WIDTH || sourceHeight > MAX_INFERENCE_HEIGHT) {
        const scale = Math.min(MAX_INFERENCE_WIDTH / sourceWidth, MAX_INFERENCE_HEIGHT / sourceHeight)
        const drawWidth = Math.max(1, Math.round(sourceWidth * scale))
        const drawHeight = Math.max(1, Math.round(sourceHeight * scale))
        if (!inferenceCanvas) {
          inferenceCanvas = document.createElement('canvas')
          inferenceContext = inferenceCanvas.getContext('2d', { alpha: false, desynchronized: true })
        }
        if (inferenceCanvas.width !== drawWidth || inferenceCanvas.height !== drawHeight) {
          inferenceCanvas.width = drawWidth
          inferenceCanvas.height = drawHeight
        }
        inferenceContext.drawImage(video, 0, 0, drawWidth, drawHeight)
        inputSource = inferenceCanvas
      }

      const startMs = performance.now()
      const monotonicTimestamp = Math.max(Math.round(Number(timestamp) || startMs), lastMonotonicTimestamp + 1)
      lastMonotonicTimestamp = monotonicTimestamp

      const poseResult = pose.detectForVideo(inputSource, monotonicTimestamp)
      return {
        poseLandmarks: poseResult.landmarks || [],
        inferenceMs: performance.now() - startMs,
      }
    },
    close() {
      this.reset()
    },
  }
}

export function disposeTrackerSingletons() {
  singletonPose?.close()
  singletonPose = null
  singletonPosePromise = null
}
