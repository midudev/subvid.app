import {
  cutAt,
  createCutTimeline,
  type TimeRange,
} from "@/scripts/cuts.ts"
import { canEncodeNativeAac } from "@/scripts/media/aac.ts"
import { createSubtitleRenderer } from "@/scripts/export/subtitleRenderer.ts"

import type { AudioSample, VideoCodec } from "mediabunny"
import type { VisibleTrack } from "@/scripts/editor.ts"
import type { AppUi } from "@/scripts/ui.ts"
import type { createExportModal } from "./exportModal.ts"

type Mediabunny = typeof import("@/scripts/media/mediabunny.ts")

type VideoExportOptions = {
  ui: AppUi
  tt: (path: string, vars?: Record<string, unknown>) => string
  currentSegments: () => VisibleTrack[]
  /** Parts of the source removed in the transcript editor. */
  cutRanges: () => TimeRange[]
  selectedVideoFile: () => File | null
  activeLang: () => string
  baseFileName: () => string
  isExporting: () => boolean
  setExporting: (value: boolean) => void
  enableExports: (on: boolean) => void
  setStatus: (message: string, kind?: string) => void
  modal: ReturnType<typeof createExportModal>
  remuxAudioToAacLc?: (file: File) => Promise<Blob>
}

type WebCodecsExportResult =
  | { handled: true }
  | { handled: false; reason: string }

type ExportFormat = "mp4" | "webm"
type ExportQuality = "optimized" | "high" | "lossless"
type ExportSettings = {
  format: ExportFormat
  quality: ExportQuality
}

const RECORDER_MIME_TYPES: Record<ExportFormat, string[]> = {
  mp4: [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4;codecs=h264,aac",
    "video/mp4",
  ],
  webm: [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ],
}
const QUALITY_BITS_PER_PIXEL: Record<ExportQuality, number> = {
  optimized: 0.07,
  high: 0.13,
  lossless: 0.24,
}
const QUALITY_MIN_BITRATE: Record<ExportQuality, number> = {
  optimized: 350_000,
  high: 1_000_000,
  lossless: 8_000_000,
}
const QUALITY_MAX_BITRATE: Record<ExportQuality, number> = {
  optimized: 18_000_000,
  high: 36_000_000,
  lossless: 80_000_000,
}
const QUALITY_SOURCE_MULTIPLIER: Record<ExportQuality, number> = {
  optimized: 1.15,
  high: 2,
  lossless: Number.POSITIVE_INFINITY,
}

export function createVideoExporter(options: VideoExportOptions) {
  const {
    ui,
    tt,
    currentSegments,
    cutRanges,
    selectedVideoFile,
    activeLang,
    baseFileName,
    isExporting,
    setExporting,
    enableExports,
    setStatus,
    modal,
    remuxAudioToAacLc,
  } = options

  function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error || "unknown error")
  }

  function formatDiagnostic(value: unknown) {
    if (!value) return tt("exportErrors.diagnosticUnavailable")
    if (typeof value === "string") return value
    try {
      const serialized = JSON.stringify(value)
      return serialized || tt("exportErrors.diagnosticUnavailable")
    } catch {
      return String(value)
    }
  }

  function getWebCodecsSupportIssue() {
    const missingApis = [
      typeof VideoEncoder === "undefined" ? "VideoEncoder" : "",
      typeof VideoDecoder === "undefined" ? "VideoDecoder" : "",
      typeof OffscreenCanvas === "undefined" ? "OffscreenCanvas" : "",
    ].filter(Boolean)

    if (missingApis.length) {
      return tt("exportErrors.webcodecsMissingApis", {
        apis: missingApis.join(", "),
      })
    }

    if (!selectedVideoFile()) return tt("exportErrors.webcodecsMissingFile")
    return ""
  }

  function exportSettings(): ExportSettings {
    const rawFormat = ui.exportFormat?.value
    const rawQuality = ui.exportQuality?.value
    return {
      format: rawFormat === "webm" ? "webm" : "mp4",
      quality: rawQuality === "high" || rawQuality === "lossless" ? rawQuality : "optimized",
    }
  }

  function setExportControlsDisabled(disabled: boolean) {
    ui.downloadVideoBtn.disabled = disabled
    ui.downloadSrtBtn.disabled = disabled
    ui.exportFormat.disabled = disabled
    ui.exportQuality.disabled = disabled
  }

  function sourceBitrateFor(duration: number) {
    const file = selectedVideoFile()
    if (!file || !Number.isFinite(duration) || duration <= 0) return 0
    return Math.round((file.size * 8) / duration)
  }

  function videoBitrateFor(quality: ExportQuality, width: number, height: number) {
    const pixels = Math.max(640 * 360, (width || 1280) * (height || 720))
    const resolutionBitrate = Math.round(
      pixels * 30 * QUALITY_BITS_PER_PIXEL[quality],
    )
    const sourceBitrate = sourceBitrateFor(ui.video.duration)
    const sourceAwareMax = sourceBitrate
      ? Math.round(sourceBitrate * QUALITY_SOURCE_MULTIPLIER[quality])
      : Number.POSITIVE_INFINITY
    const bitrate = Math.min(resolutionBitrate, sourceAwareMax)
    const targetBitrate = Math.max(
      QUALITY_MIN_BITRATE[quality],
      Math.min(QUALITY_MAX_BITRATE[quality], bitrate),
    )
    console.info("[export] video bitrate target", {
      quality,
      sourceBitrate,
      targetBitrate,
      width,
      height,
    })
    return Math.max(
      QUALITY_MIN_BITRATE[quality],
      Math.min(QUALITY_MAX_BITRATE[quality], targetBitrate),
    )
  }

  function recorderMimeType(format: ExportFormat) {
    return RECORDER_MIME_TYPES[format].find((mimeType) =>
      MediaRecorder.isTypeSupported(mimeType),
    )
  }

  async function webCodecsVideoCodec(
    mediabunny: Mediabunny,
    settings: ExportSettings,
    bitrate: number,
  ) {
    const candidates: VideoCodec[] = settings.format === "mp4" ? ["avc"] : ["vp9", "vp8"]
    for (const codec of candidates) {
      try {
        const supported = await mediabunny.canEncodeVideo?.(codec, {
          width: ui.video.videoWidth || undefined,
          height: ui.video.videoHeight || undefined,
          bitrate,
        })
        if (supported) return codec
      } catch {
        // A codec probe can fail on this platform. Try the next candidate.
      }
    }
    return candidates[0]
  }

  function downloadBlob(blob: Blob, settings: ExportSettings) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = `${baseFileName()}.${activeLang()}.${settings.format}`
    link.click()
    URL.revokeObjectURL(url)
  }

  async function downloadVideo() {
    const segments = currentSegments()
    if (!segments.length || isExporting()) return

    const settings = exportSettings()
    setExporting(true)
    setExportControlsDisabled(true)
    ui.transcribeBtn.disabled = true
    ui.backBtn.disabled = true

    try {
      let fallbackReason = getWebCodecsSupportIssue()
      if (!fallbackReason) {
        const result = await exportWithWebCodecs(segments, settings)
        if (result.handled) return
        fallbackReason = result.reason
      }
      if (fallbackReason) {
        console.warn(
          "[export] WebCodecs unavailable; using recorder fallback:",
          fallbackReason,
        )
      }
      await exportWithRecorder(segments, settings, fallbackReason)
    } finally {
      setExporting(false)
      ui.backBtn.disabled = false
      ui.transcribeBtn.disabled = false
      enableExports(true)
    }
  }

  async function exportWithWebCodecs(
    segments: VisibleTrack[],
    settings: ExportSettings,
  ): Promise<WebCodecsExportResult> {
    let mediabunny: Mediabunny
    try {
      mediabunny = await import("@/scripts/media/mediabunny.ts")
    } catch (e) {
      console.warn("[export] mediabunny failed to load, falling back", e)
      return {
        handled: false,
        reason: tt("exportErrors.mediabunnyLoadFailed", {
          error: errorMessage(e),
        }),
      }
    }

    const {
      Input,
      Output,
      Conversion,
      BlobSource,
      VIDEO_FORMATS,
      Mp4OutputFormat,
      WebMOutputFormat,
      BufferTarget,
      VideoSample,
    } = mediabunny
    const cuts = cutRanges()
    const timeline = createCutTimeline(cuts)
    const drawSubtitlesAt = createSubtitleRenderer(segments)

    modal.openExportModal()
    modal.setExportStep("prepare", "active")
    modal.setExportStage(tt("exportStages.preparingEncoder"), "busy")
    ui.exportHint.textContent = tt("exportStages.renderingLocally")

    const file = selectedVideoFile()
    if (!file) {
      return {
        handled: false,
        reason: tt("exportErrors.webcodecsMissingFile"),
      }
    }

    let input = new Input({
      source: new BlobSource(file),
      formats: VIDEO_FORMATS,
    })
    const output = new Output({
      format:
        settings.format === "mp4"
          ? new Mp4OutputFormat()
          : new WebMOutputFormat(),
      target: new BufferTarget(),
    })
    const videoBitrate = videoBitrateFor(
      settings.quality,
      ui.video.videoWidth,
      ui.video.videoHeight,
    )
    const videoCodec = await webCodecsVideoCodec(
      mediabunny,
      settings,
      videoBitrate,
    )

    let ctx: OffscreenCanvasRenderingContext2D | null = null

    // Copy compatible AAC packets unchanged. For edits and other decodable
    // formats, encode AAC-LC during the video pass, without remuxing the input.
    if (settings.format === "mp4") {
      try {
        const track = await input.getPrimaryAudioTrack()
        if (track) {
          const isAac = (await track.getCodec()) === "aac"
          const isLc = isAac && (await track.getCodecParameterString()) === "mp4a.40.2"
          // HE-AAC/SBR is not decoded correctly by all WebCodecs implementations.
          const needsRemux = !isLc && (isAac || !(await track.canDecode()))
          if (needsRemux && remuxAudioToAacLc) {
            const remuxed = await remuxAudioToAacLc(file)
            const replacement = new Input({ source: new BlobSource(remuxed), formats: VIDEO_FORMATS })
            input.dispose()
            input = replacement
          }
          if (cuts.length || (!isLc && !needsRemux)) {
            const source = await input.getPrimaryAudioTrack()
            if (source && !(await canEncodeNativeAac(
              await source.getNumberOfChannels(),
              await source.getSampleRate(),
            ))) {
              const { registerAacEncoder } = await import("@mediabunny/aac-encoder")
              registerAacEncoder()
            }
          }
        }
      } catch (error) {
        console.warn("[export] AAC preparation failed", error)
      }
    }

    let conversion: import("mediabunny").Conversion
    try {
      conversion = await Conversion.init({
        input,
        output,
        video: {
          codec: videoCodec,
          bitrate: videoBitrate,
          keyFrameInterval: settings.quality === "optimized" ? 4 : 2,
          process: (sample) => {
            if (cuts.length && cutAt(cuts, sample.timestamp)) return null
            if (!ctx) {
              const canvas = new OffscreenCanvas(
                sample.displayWidth,
                sample.displayHeight,
              )
              ctx = canvas.getContext("2d")
              if (!ctx) throw new Error("Cannot create a 2D context for export")
            }
            const { canvas } = ctx
            sample.draw(ctx, 0, 0)
            drawSubtitlesAt(
              ctx,
              sample.timestamp,
              canvas.width,
              canvas.height,
            )
            if (!cuts.length) return canvas
            // Close the gaps left by the cuts.
            return new VideoSample(canvas, {
              timestamp: timeline.mapTime(sample.timestamp),
              duration: sample.duration,
            })
          },
        },
        audio: {
          codec: settings.format === "mp4" ? "aac" : "opus",
          process: cuts.length ? (sample) => audioThroughCuts(sample, timeline) : undefined,
        },
      })
    } catch (e) {
      input.dispose()
      console.warn("[export] WebCodecs init failed, falling back", e)
      return {
        handled: false,
        reason: tt("exportErrors.webcodecsInitFailed", {
          error: errorMessage(e),
        }),
      }
    }

    if (!conversion.isValid) {
      input.dispose()
      console.warn(
        "[export] WebCodecs conversion invalid, falling back",
        conversion.discardedTracks,
      )
      return {
        handled: false,
        reason: tt("exportErrors.webcodecsInvalid", {
          tracks: formatDiagnostic(conversion.discardedTracks),
        }),
      }
    }

    // Audio tracks can be silently dropped when the browser can't encode the required
    // codec (e.g. AAC for MP4). isValid stays true because MP4 doesn't require audio,
    // so we have to catch this separately and fall back to the recorder which captures
    // audio directly from the video element.
    const droppedAudio = conversion.discardedTracks.some(
      (t) => t.track?.type === "audio" && t.reason !== "discarded_by_user",
    )
    if (droppedAudio) {
      input.dispose()
      console.warn(
        "[export] Audio track dropped in WebCodecs path, falling back to recorder",
        conversion.discardedTracks,
      )
      return {
        handled: false,
        reason: tt("exportErrors.webcodecsInvalid", {
          tracks: "audio",
        }),
      }
    }

    conversion.onProgress = (p: number) => {
      modal.setExportProgress(Math.min(95, p * 95))
    }

    modal.setExportStep("prepare", "done")
    modal.setExportStep("render", "active")
    modal.setExportStage(tt("exportStages.renderingVideo"), "busy")

    try {
      await conversion.execute()
    } catch (e) {
      console.error(e)
      return {
        handled: false,
        reason: tt("exportErrors.webcodecsFailed", {
          error: errorMessage(e),
        }),
      }
    } finally {
      input.dispose()
    }

    modal.setExportStep("render", "done")
    modal.setExportStep("encode", "done")
    modal.setExportStep("done", "active")
    modal.setExportStage(tt("exportStages.saving"), "busy")

    if (!output.target.buffer?.byteLength) {
      return { handled: false, reason: tt("exportErrors.webcodecsInvalid", { tracks: "video" }) }
    }
    const blob = new Blob([output.target.buffer], {
      type: `video/${settings.format}`,
    })
    downloadBlob(blob, settings)

    modal.setExportStep("done", "done")
    modal.setExportProgress(100)
    modal.setExportStage(tt("exportStages.exported"), "ok")
    ui.exportTitle.textContent = tt("exportStages.complete")
    ui.exportHint.hidden = true
    ui.exportClose.hidden = false
    setStatus(tt("videoExported"), "ok")
    return { handled: true }
  }

  function audioThroughCuts(sample: AudioSample, timeline: ReturnType<typeof createCutTimeline>) {
    const start = sample.timestamp
    const parts = timeline.keptParts(start, start + sample.duration)
    const kept = parts.flatMap((part) => {
      const from = Math.max(0, Math.round((part.start - start) * sample.sampleRate))
      const to = Math.min(
        sample.numberOfFrames,
        Math.round((part.end - start) * sample.sampleRate),
      )
      if (to <= from) return []
      const piece =
        from === 0 && to === sample.numberOfFrames ? sample : sample.trim(from, to)
      piece.setTimestamp(part.outputStart)
      return [piece]
    })
    return kept.length ? kept : null
  }

  async function exportWithRecorder(
    segments: VisibleTrack[],
    settings: ExportSettings,
    fallbackReason = "",
  ) {
    const video = ui.video
    const cuts = cutRanges()
    const timeline = createCutTimeline(cuts)
    const drawSubtitlesAt = createSubtitleRenderer(segments)

    modal.openExportModal()
    if (fallbackReason) {
      modal.setExportNotice(tt("exportStages.webcodecsFallbackNotice"))
    }

    const { mozCaptureStream } = video as HTMLVideoElement & {
      mozCaptureStream?: () => MediaStream
    }
    const capture = (video.captureStream || mozCaptureStream)?.bind(video)
    if (!capture || typeof MediaRecorder === "undefined") {
      modal.failExport(
        fallbackReason
          ? tt("exportErrors.noSupportAfterFallback")
          : tt("exportErrors.noSupport"),
      )
      return
    }

    const w = video.videoWidth || 1280
    const h = video.videoHeight || 720
    const canvas = document.createElement("canvas")
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext("2d")

    const mimeType = recorderMimeType(settings.format)
    if (!mimeType) {
      modal.failExport(
        tt("exportErrors.formatNotSupported", {
          format: settings.format.toUpperCase(),
        }),
      )
      return
    }
    const canvasStream = canvas.captureStream(30)
    let elementStream: MediaStream | undefined
    const releaseTracks = () => {
      for (const track of canvasStream.getTracks()) track.stop()
      for (const track of elementStream?.getVideoTracks() ?? []) track.stop()
    }
    let recorder: MediaRecorder
    try {
      elementStream = capture()
      const audioTracks = elementStream.getAudioTracks()
      if (!audioTracks.length) {
        releaseTracks()
        modal.failExport(tt("exportErrors.recordFailed"))
        return
      }
      for (const track of audioTracks) canvasStream.addTrack(track)
      recorder = new MediaRecorder(canvasStream, {
        mimeType,
        videoBitsPerSecond: videoBitrateFor(settings.quality, w, h),
      })
    } catch (e) {
      console.error(e)
      releaseTracks()
      modal.failExport(tt("exportErrors.recordStart"))
      return
    }

    const chunks: Blob[] = []
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data)
    }

    // MediaRecorder also emits "stop" after an encoder error, sometimes with
    // just the first frame. Only save when we requested a normal stop.
    let stopped = false
    const finished = new Promise<boolean>((resolve) => {
      recorder.onerror = () => resolve(false)
      recorder.onstop = () => resolve(stopped && chunks.length > 0)
    })

    const previousTime = video.currentTime
    const previousVolume = video.volume
    const wasMuted = video.muted
    // Compatibility mode records in real time: it must play at normal speed.
    const previousRate = video.playbackRate
    video.playbackRate = 1
    video.muted = true
    video.volume = 0

    modal.setExportStage(tt("exportStages.preparingVideo"), "busy")
    video.pause()
    try {
      video.currentTime = cutAt(cuts, 0)?.end ?? 0
    } catch {
      // Some media elements reject a seek before metadata is ready.
    }
    await new Promise((r) => setTimeout(r, 150))

    modal.setExportStep("prepare", "done")
    modal.setExportStep("render", "active")
    modal.setExportStage(tt("exportStages.recordingAudio"), "busy")
    ui.exportHint.textContent = tt("exportStages.keepTabActive")

    let raf = 0
    const stopRecording = () => {
      if (stopped) return
      stopped = true
      cancelAnimationFrame(raf)
      video.removeEventListener("ended", onEnded)
      if (recorder.state !== "inactive") recorder.stop()
    }
    const onEnded = () => stopRecording()

    const tick = () => {
      const dur = video.duration
      // Compatibility mode records in real time, so cuts are skipped by seeking.
      const cut = cutAt(cuts, video.currentTime + 0.02)
      if (cut) {
        if (dur && cut.end >= dur - 0.05) {
          stopRecording()
          return
        }
        video.currentTime = cut.end
      }
      if (ctx) {
        ctx.drawImage(video, 0, 0, w, h)
        drawSubtitlesAt(ctx, video.currentTime, w, h)
      }
      if (dur && isFinite(dur)) {
        const keptDur = Math.max(0.001, dur - timeline.duration)
        const done = timeline.mapTime(video.currentTime) / keptDur
        modal.setExportProgress(Math.min(94, done * 94))
        if (video.currentTime >= dur - 0.05) {
          stopRecording()
          return
        }
      }
      raf = requestAnimationFrame(tick)
    }

    video.addEventListener("ended", onEnded)
    try {
      recorder.start(100)
      tick()
      await video.play()
      if (!(await finished)) {
        modal.failExport(tt("exportErrors.recordFailed"))
        return
      }
      modal.setExportStep("render", "done")
      modal.setExportStep("encode", "active")
      modal.setExportStage(tt("exportStages.generatingFile"), "busy")
      downloadBlob(new Blob(chunks, { type: mimeType }), settings)
    } catch (error) {
      console.error(error)
      modal.failExport(tt("exportErrors.playbackBlocked"))
      return
    } finally {
      stopRecording()
      releaseTracks()
      video.pause()
      video.muted = wasMuted
      video.volume = previousVolume
      video.playbackRate = previousRate
      video.currentTime = previousTime
    }

    modal.setExportStep("encode", "done")
    modal.setExportStep("done", "done")
    modal.setExportProgress(100)
    modal.setExportStage(tt("exportStages.exported"), "ok")
    ui.exportTitle.textContent = tt("exportStages.complete")
    ui.exportHint.hidden = true
    ui.exportClose.hidden = false
    setStatus(tt("videoExported"), "ok")
  }

  return {
    downloadVideo,
  }
}
