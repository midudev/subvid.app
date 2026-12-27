import type { TranscriptionProgress, transcribeAudio } from "@/scripts/asr/whisper.ts"
import type { Downloads } from "@/scripts/downloads.ts"
import { prettifyBytes } from "@/scripts/file.ts"
import { langName } from "@/scripts/i18n.ts"
import { ASR_MODEL, LANGS } from "@/scripts/languages.ts"
import { AudioInputError, createAudioService } from "@/scripts/media/audio.ts"
import type { SpeechRun } from "@/scripts/media/speech.ts"
import type { Waveform } from "@/scripts/waveform.ts"
import type { Stage } from "@/scripts/stageManager.ts"
import type { createTransformersClient } from "@/scripts/transformersClient.ts"
import {
  type SubtitleSegment as Segment,
  normalizeLanguageCode,
  normalizeSegments,
} from "@/scripts/subtitles.ts"
import type { AppUi } from "@/scripts/ui.ts"

type SegmentsByLang = Record<string, Segment[]>

type GeneratedState = {
  detectedLang: string
  baseSegments: Segment[]
  segmentsByLang: SegmentsByLang
  orderedLangs: string[]
  activeLang: string
  dualTrackMode: boolean
  dualTrackLangs: string[]
}

type TranscriptionRequest = {
  file: File
  language: string
  vocabulary: string
}

type TranscriptionJobResult = {
  output: Awaited<ReturnType<typeof transcribeAudio>>
  runs: SpeechRun[]
  waveform: Waveform
  chunksDone: number
}

type TranscriptionJob = {
  key: string
  request: TranscriptionRequest
  promise: Promise<TranscriptionJobResult>
  result?: TranscriptionJobResult
  error?: unknown
  extraction?: AbortController
  attempt?: AbortController
  detectedLanguage?: string
}

type WorkerResult = { audio: Float32Array } & (
  | { cancelled: true }
  | ({ cancelled?: false } & Omit<TranscriptionJobResult, "chunksDone">)
)

export type TranscriptPreview = { text: string; lang: string }

type ConfigStageOptions = {
  ui: AppUi
  tt: (path: string, vars?: Record<string, unknown>) => string
  downloads: Downloads
  fetchWithProgress: (
    url: string,
    key: string,
    mimeType: string,
    fallbackTotal?: number,
  ) => Promise<string>
  updateDownloadStatus: (key: string, state: string) => void
  transformersClient: ReturnType<typeof createTransformersClient>
  translateSegments: (
    segments: Segment[],
    sourceLang: string,
    targetLang: string,
  ) => Promise<Segment[]>
  selectedVideoFile: () => File | null
  isExporting: () => boolean
  setGeneratedState: (state: GeneratedState) => void
  setWaveform: (waveform: Waveform) => void
  renderTabs: () => void
  renderSegments: () => void
  enableExports: (on: boolean) => void
  resetHistory: () => void
  updateCaption: () => void
  setStage: (stage: Stage) => void
  prepareEditor: () => Promise<unknown>
  // Receives the early (auto-language) transcript so the config preview can
  // show real words; `null` when the file changes.
  onTranscriptPreview?: (preview: TranscriptPreview | null) => void
}

const hasWebGPU = typeof navigator !== "undefined" && "gpu" in navigator

export function createConfigStageController({
  ui,
  tt,
  downloads,
  fetchWithProgress,
  updateDownloadStatus,
  transformersClient,
  translateSegments,
  selectedVideoFile,
  isExporting,
  setGeneratedState,
  setWaveform,
  renderTabs,
  renderSegments,
  enableExports,
  resetHistory,
  updateCaption,
  setStage,
  prepareEditor,
  onTranscriptPreview,
}: ConfigStageOptions) {
  let asrReady = false
  let asrReadyPromise: Promise<void> | null = null
  let progressRaf = 0
  let progressIndeterminate = false
  let lastProgressRounded = -1
  let activeFile: File | null = null
  let configAudio: Float32Array | null = null
  let audioProgressJob: TranscriptionJob | null = null
  let progressOwner: TranscriptionJob | null = null
  let transcriptionQueue: Promise<void> = Promise.resolve()
  const transcriptionJobs = new Map<string, TranscriptionJob>()

  function setStatus(message: string, kind = "ok") {
    ui.configStatus.textContent = message
    ui.configStatus.dataset.kind = kind
  }

  function setProgress(percent: number) {
    setIndeterminate(false)
    applyProgress(percent)
  }

  function setIndeterminate(on: boolean) {
    if (on) {
      stopProgressCreep()
      lastProgressRounded = -1
    }
    progressIndeterminate = on
    ui.configProgressFill.classList.toggle("is-indeterminate", on)
    if (ui.configProgressTrack) {
      ui.configProgressTrack.setAttribute("aria-busy", on ? "true" : "false")
      if (on) ui.configProgressTrack.removeAttribute("aria-valuenow")
    }
    if (on) ui.configProgressPct.textContent = ""
  }

  function applyProgress(percent: number) {
    if (progressIndeterminate) return
    const clamped = Math.max(0, Math.min(100, percent))
    const rounded = Math.round(clamped)
    ui.configProgressFill.style.transform = `scaleX(${clamped / 100})`
    if (rounded !== lastProgressRounded) {
      lastProgressRounded = rounded
      ui.configProgressPct.textContent = `${rounded}%`
      ui.configProgressTrack?.setAttribute("aria-valuenow", String(rounded))
    }
  }

  function stopProgressCreep() {
    if (progressRaf) {
      cancelAnimationFrame(progressRaf)
      progressRaf = 0
    }
  }

  function startProgressCreep(from: number, ceiling: number, expected: number) {
    stopProgressCreep()
    const start = performance.now()
    const span = ceiling - from
    const tick = (now: number) => {
      const t = (now - start) / Math.max(1, expected)
      const eased = 1 - Math.exp(-1.6 * t)
      applyProgress(from + span * eased)
      if (eased < 0.999) progressRaf = requestAnimationFrame(tick)
      else progressRaf = 0
    }
    progressRaf = requestAnimationFrame(tick)
  }

  function transcriptionKey(request: TranscriptionRequest) {
    const language = request.language || "auto"
    return `${language}:${request.vocabulary}`
  }

  function canUpdateJobProgress(job: TranscriptionJob | null) {
    return !!job && job === progressOwner && isCurrentJob(job)
  }

  async function extractJobAudio(job: TranscriptionJob, onSignal?: () => void) {
    audioProgressJob = job
    job.extraction = new AbortController()
    try {
      return await extractAudioBuffer(job.request.file, job.extraction.signal, onSignal)
    } finally {
      job.extraction = undefined
      if (audioProgressJob === job) audioProgressJob = null
    }
  }

  const { extractAudioBuffer, remuxAudioToAacLc } = createAudioService({
    tt,
    fetchWithProgress,
    updateDownloadStatus,
    setStatus: (message, kind) => {
      if (canUpdateJobProgress(audioProgressJob)) setStatus(message, kind)
    },
    setProgress: (percent) => {
      if (canUpdateJobProgress(audioProgressJob)) setProgress(percent)
    },
    applyProgress: (percent) => {
      if (canUpdateJobProgress(audioProgressJob)) applyProgress(percent)
    },
    setIndeterminate: (on) => {
      if (canUpdateJobProgress(audioProgressJob)) setIndeterminate(on)
    },
  })

  function logGeneration(event: string, details: Record<string, unknown> = {}) {
    console.info(`[generate] ${event}`, details)
  }

  function outputTarget(sourceLang: string) {
    const value = ui.outputLang.value
    if (!value || value === "same") return sourceLang
    return value in LANGS ? value : sourceLang
  }

  function canEnableDualTrackOption() {
    const target = ui.outputLang.value
    return !ui.inputLang.value && !!target && target !== "same"
  }

  function syncDualTrackOption() {
    const available = canEnableDualTrackOption()
    ui.dualTrackField.hidden = !available
    ui.dualTrack.disabled = !available
    if (!available) ui.dualTrack.checked = false
  }

  async function ensureRecognizer() {
    if (asrReady) return
    if (!asrReadyPromise) {
      asrReadyPromise = (async () => {
        updateDownloadStatus("asr", "downloading")
        try {
          await transformersClient.call("ensure-asr", {
            model: ASR_MODEL,
            webgpu: hasWebGPU,
          })
        } catch (cause) {
          updateDownloadStatus("asr", "error")
          throw new Error(tt("speechLoadError"), { cause })
        }
        asrReady = true
        updateDownloadStatus("asr", "ready")
      })().finally(() => {
        asrReadyPromise = null
      })
    }
    await asrReadyPromise
  }

  function requestFromCurrentOptions(file: File): TranscriptionRequest {
    return {
      file,
      language: ui.inputLang.value || "",
      vocabulary: ui.vocabulary.value.trim().replace(/\s+/g, " "),
    }
  }

  function takeProgressOwnership(job: TranscriptionJob) {
    progressOwner = job
    ui.configProgress.hidden = false
    setIndeterminate(false)
  }

  function isCurrentJob(job: TranscriptionJob) {
    return transcriptionJobs.get(job.key) === job && selectedVideoFile() === job.request.file
  }

  async function runTranscriptionJob(
    job: TranscriptionJob,
  ): Promise<TranscriptionJobResult> {
    if (!isCurrentJob(job)) throw new Error("File changed")

    // Start the model on the first nonzero audio packet, in parallel with
    // the rest of the decoding. Silent and video-only files need no model.
    const recognizerStartedAt = performance.now()
    const cached = asrReady
    let recognizerReady: Promise<void> | undefined
    const onSignal = () => {
      if (!isCurrentJob(job)) return
      recognizerReady = ensureRecognizer()
      recognizerReady.catch(() => {}) // Extraction may fail before we await it.
    }
    const reusedAudio = configAudio !== null
    const audio = configAudio ?? (await extractJobAudio(job, onSignal))
    if (!isCurrentJob(job)) throw new Error("File changed")
    // Retain the same buffer for a retry if model loading fails. Ownership
    // passes to the worker below, or resetTranscriptionCache releases it.
    configAudio = audio
    const audioSeconds = audio.length / 16000
    logGeneration("audio:ready", {
      audioSeconds: Math.round(audioSeconds),
      samples: audio.length,
      reusedAudio,
      elapsedMs: Math.round(performance.now() - recognizerStartedAt),
    })

    if (canUpdateJobProgress(job)) {
      setStatus(tt("steps.loadingSpeech"), "busy")
      startProgressCreep(38, 48, 8000)
    }

    const asrMonitor = setInterval(() => {
      if (!canUpdateJobProgress(job)) return
      const download = downloads.asr
      if (download.state === "downloading" && download.total) {
        stopProgressCreep()
        const ratio = Math.min(1, download.progress / 100)
        applyProgress(38 + ratio * 10)
        // Non-breaking spaces keep "216.1 MB / 280.2 MB" together on one line.
        const meta = `${prettifyBytes(download.loaded)} / ${prettifyBytes(
          download.total,
        )}`.replace(/ /g, "\u00A0")
        setStatus(tt("steps.downloadingSpeech", { meta }), "busy")
      }
    }, 200)

    try {
      await (recognizerReady ?? ensureRecognizer())
      if (!isCurrentJob(job)) throw new Error("File changed")
      logGeneration("recognizer:ready", {
        cached,
        elapsedMs: Math.round(performance.now() - recognizerStartedAt),
      })
    } finally {
      clearInterval(asrMonitor)
      if (canUpdateJobProgress(job)) {
        stopProgressCreep()
        setProgress(48)
      }
    }

    // The automatic preview can become a manual request while the model
    // loads, or during decoding. Keep one owner for the PCM in either case.
    configAudio = null
    let pcm = audio
    while (true) {
      const request = job.request
      const { language, vocabulary } = request
      const attempt = new AbortController()
      job.attempt = attempt
      let chunksDone = 0
      let completedRatio = 0
      const transcribeStartedAt = performance.now()
      logGeneration("transcription:start", {
        audioSeconds: Math.round(audioSeconds),
        language: language || "auto",
        hasVocabulary: !!vocabulary,
      })
      if (canUpdateJobProgress(job)) {
        ui.configPartial.textContent = ""
        setStatus(tt("steps.transcribing"), "busy")
        setProgress(48)
      }

      const onProgress = (progress: TranscriptionProgress) => {
        if (!canUpdateJobProgress(job) || attempt.signal.aborted) return
        const { completed, total, language, preview } = progress
        job.detectedLanguage = language
        if (job.request.language && job.request.language !== language) {
          attempt.abort()
          return
        }
        const newBlock = progress.fraction == null
        chunksDone = completed
        // A retry can revisit an earlier timestamp in this same window.
        completedRatio = Math.max(completedRatio, (completed + (progress.fraction ?? 0)) / total)
        applyProgress(48 + 42 * completedRatio)
        if (newBlock && total > 1 && completed < total)
          setStatus(tt("steps.transcribingBlock", { current: completed + 1, total }), "busy")
        if (preview) {
          const recent = preview.trim().slice(-100)
          ui.configPartial.textContent = preview.trim().length > 100
            ? "…" + recent.replace(/^\S{1,20}\s/, "")
            : recent
          if (newBlock) onTranscriptPreview?.({ text: preview, lang: language })
        }
      }

      const run = (audio: Float32Array): Promise<WorkerResult> => {
        if (attempt.signal.aborted) return Promise.resolve({ cancelled: true, audio })
        return transformersClient.call(
          "transcribe",
          { audio, language, vocabulary },
          [audio.buffer],
          { signal: attempt.signal, onProgress },
        ) as Promise<WorkerResult>
      }

      let result
      try {
        result = await run(pcm).catch(async (error: { retryOnCpu?: boolean; audio?: Float32Array }) => {
          if (!isCurrentJob(job) || !error.retryOnCpu) throw error
          logGeneration("transcription:retry-on-cpu")
          if (canUpdateJobProgress(job)) setStatus(tt("steps.retryingSpeech"), "busy")
          const retryAudio = error.audio ?? (await extractJobAudio(job))
          if (!isCurrentJob(job)) throw new Error("File changed")
          return run(retryAudio)
        })
      } catch (error) {
        if (isCurrentJob(job)) configAudio = (error as { audio?: Float32Array }).audio ?? null
        throw error
      } finally {
        job.attempt = undefined
      }
      if (!isCurrentJob(job)) throw new Error("File changed")
      pcm = result.audio
      if (result.cancelled) continue
      if (request !== job.request && (
        vocabulary !== job.request.vocabulary ||
        (job.request.language && job.request.language !== result.output.language)
      )) continue

      configAudio = pcm
      const { output, waveform, runs } = result
      logGeneration("transcription:done", {
        chunks: chunksDone,
        elapsedMs: Math.round(performance.now() - transcribeStartedAt),
      })
      if (canUpdateJobProgress(job)) setProgress(90)
      return { output, waveform, runs, chunksDone }
    }
  }

  function getOrCreateTranscriptionJob(request: TranscriptionRequest) {
    if (activeFile !== request.file) {
      resetTranscriptionCache()
      activeFile = request.file
    }
    const key = transcriptionKey(request)
    const existing = transcriptionJobs.get(key)
    if (existing && !existing.error) return existing
    const auto = transcriptionJobs.get(transcriptionKey({ ...request, language: "", vocabulary: "" }))
    if (auto && !auto.error) {
      if (!request.vocabulary && auto.result?.output.language === request.language) return auto
      if (!auto.result) {
        // Promote the pending preview. If detection is still in flight, its
        // first progress event decides whether the current pass can continue.
        transcriptionJobs.delete(auto.key)
        auto.key = key
        auto.request = request
        transcriptionJobs.set(key, auto)
        if (request.vocabulary || (auto.detectedLanguage && auto.detectedLanguage !== request.language))
          auto.attempt?.abort()
        return auto
      }
    }

    const job = {
      key,
      request,
    } as TranscriptionJob

    job.promise = transcriptionQueue
      .then(() => runTranscriptionJob(job))
      .then(
        (result) => {
          job.result = result
          return result
        },
        (error) => {
          job.error = error
          throw error
        },
      )

    transcriptionQueue = job.promise.then(() => {}, () => {})
    transcriptionJobs.set(key, job)
    return job
  }

  function resetTranscriptionCache() {
    ui.transcribeBtn.disabled = false
    onTranscriptPreview?.(null)
    activeFile = null
    configAudio = null
    audioProgressJob = null
    progressOwner = null
    for (const job of transcriptionJobs.values()) {
      job.extraction?.abort()
      job.attempt?.abort()
    }
    transcriptionJobs.clear()
    ui.configPartial.textContent = ""
    stopProgressCreep()
    setIndeterminate(false)
  }

  function startEarlyTranscription(file = selectedVideoFile()) {
    if (!file || file !== selectedVideoFile() || isExporting()) return
    const job = getOrCreateTranscriptionJob({
      file,
      language: "",
      vocabulary: "",
    })
    takeProgressOwnership(job)
    if (!job.result) {
      setStatus(tt("steps.preparing"), "busy")
      setProgress(2)
    }
    job.promise
      .then(({ output }) => {
        if (!canUpdateJobProgress(job) || ui.transcribeBtn.disabled) return
        if (!output.chunks?.length) {
          ui.configProgress.hidden = true
          ui.configError.textContent = tt("noSpeech")
          ui.configError.hidden = false
          return
        }
        onTranscriptPreview?.({
          text: String(output?.text ?? ""),
          lang: normalizeLanguageCode(output.language ?? "") || "",
        })
        setStatus(tt("transcriptionReady"), "ok")
        ui.configProgress.hidden = true
      })
      .catch((error) => {
        if (!isCurrentJob(job)) return
        if (!canUpdateJobProgress(job)) return
        if (!(error instanceof AudioInputError)) console.warn("[generate] early transcription failed", error)
        if (error instanceof AudioInputError || downloads.asr.state === "error") {
          ui.configError.textContent = error instanceof AudioInputError ? error.message : tt("speechLoadError")
          ui.configError.hidden = false
        }
        setProgress(0)
        ui.configProgress.hidden = true
      })
  }

  async function generate() {
    const file = selectedVideoFile()
    if (!file || isExporting()) return

    ui.downloadVideoBtn.disabled = true
    ui.downloadSrtBtn.disabled = true
    ui.configError.hidden = true
    ui.configError.textContent = ""
    const request = requestFromCurrentOptions(file)
    const job = getOrCreateTranscriptionJob(request)
    ui.transcribeBtn.disabled = true
    // The editor ships in its own chunk; a load failure surfaces below.
    const editorReady = prepareEditor()
    editorReady.catch(() => {})
    const hadVisibleProgress =
      progressOwner === job && !ui.configProgress.hidden
    takeProgressOwnership(job)
    if (!job.result && !hadVisibleProgress) {
      setStatus(tt("steps.preparing"), "busy")
      setProgress(2)
    }
    const generationStartedAt = performance.now()
    logGeneration("start", {
      fileSize: file.size,
      fileType: file.type || "unknown",
      inputLang: ui.inputLang.value || "auto",
      outputLang: ui.outputLang.value || "same",
      wordAnimation: ui.wordAnimation.checked,
      webgpu: hasWebGPU,
    })

    try {
      const reusedTranscription = !!job.result
      if (reusedTranscription) {
        logGeneration("transcription:cache-hit", {
          language: request.language || "auto",
          hasVocabulary: !!request.vocabulary,
        })
      }
      const { output, waveform, runs, chunksDone } = await job.promise
      if (!isCurrentJob(job)) return
      // Release the PCM before a translation model can add to peak memory.
      configAudio = null
      logGeneration("transcription:available", {
        cached: reusedTranscription,
        chunks: chunksDone,
        totalElapsedMs: Math.round(performance.now() - generationStartedAt),
      })

      stopProgressCreep()
      setProgress(90)
      ui.configPartial.textContent = ""
      setStatus(tt("steps.buildingLines"), "busy")
      applyProgress(92)

      const normalizeStartedAt = performance.now()
      const detectedLang =
        normalizeLanguageCode(output.language ?? "") ||
        normalizeLanguageCode(ui.inputLang.value) ||
        "en"
      const vw = ui.configVideo?.videoWidth || ui.video?.videoWidth || 0
      const vh = ui.configVideo?.videoHeight || ui.video?.videoHeight || 0
      const aspectRatio = vw && vh ? vw / vh : 16 / 9
      const baseSegments = normalizeSegments(output, {
        runs,
        duration: waveform.duration,
        aspectRatio,
      })
      logGeneration("segments:ready", {
        detectedLang,
        segments: baseSegments.length,
        elapsedMs: Math.round(performance.now() - normalizeStartedAt),
        totalElapsedMs: Math.round(performance.now() - generationStartedAt),
      })

      if (!baseSegments.length) throw new Error(tt("noSpeech"))

      const target = outputTarget(detectedLang)
      const targets = [detectedLang]
      if (target !== detectedLang && !targets.includes(target))
        targets.push(target)
      const dualTrackMode =
        ui.dualTrack.checked &&
        !ui.inputLang.value &&
        target !== detectedLang &&
        targets.includes(target)

      const TX_START = 92
      const TX_SPAN = 99 - TX_START
      const segmentsByLang: SegmentsByLang = {}
      let done = 0

      for (const lang of targets) {
        if (lang === detectedLang) {
          segmentsByLang[lang] = baseSegments.map((segment) => ({ ...segment }))
        } else {
          const translationStartedAt = performance.now()
          logGeneration("translation:start", {
            sourceLang: detectedLang,
            targetLang: lang,
            segments: baseSegments.length,
          })
          startProgressCreep(
            TX_START + (done / targets.length) * TX_SPAN,
            Math.min(99, TX_START + ((done + 1) / targets.length) * TX_SPAN),
            6000,
          )
          segmentsByLang[lang] = await translateSegments(
            baseSegments,
            detectedLang,
            lang,
          )
          if (!isCurrentJob(job)) return
          stopProgressCreep()
          logGeneration("translation:done", {
            sourceLang: detectedLang,
            targetLang: lang,
            elapsedMs: Math.round(performance.now() - translationStartedAt),
            totalElapsedMs: Math.round(performance.now() - generationStartedAt),
          })
        }
        done += 1
        setProgress(TX_START + (done / targets.length) * TX_SPAN)
      }

      await editorReady
      if (!isCurrentJob(job)) return
      setGeneratedState({
        detectedLang,
        baseSegments,
        segmentsByLang,
        orderedLangs: targets,
        activeLang: target,
        dualTrackMode,
        dualTrackLangs: dualTrackMode ? [detectedLang, target] : [],
      })
      setWaveform(waveform)
      renderTabs()
      renderSegments()
      enableExports(true)
      resetHistory()
      const totalElapsedMs = Math.round(performance.now() - generationStartedAt)
      setProgress(100)
      setStatus(
        tt("ready", { n: baseSegments.length, count: targets.length }),
        "ok",
      )
      setStage("editor")
      updateCaption()
      ui.configProgress.hidden = true
      logGeneration("done", {
        totalElapsedMs,
        segments: baseSegments.length,
        tracks: targets.length,
      })
    } catch (error) {
      if (!isCurrentJob(job)) return
      stopProgressCreep()
      if (!(error instanceof AudioInputError)) {
        console.error("[generate] failed", {
          elapsedMs: Math.round(performance.now() - generationStartedAt),
          error,
        })
      }
      const message = error instanceof Error && error.message ? error.message : tt("genError")
      setStatus(message, "error")
      setProgress(0)
      ui.configError.textContent = message
      ui.configError.hidden = false
      ui.configProgress.hidden = true
    } finally {
      if (isCurrentJob(job)) ui.transcribeBtn.disabled = false
    }
  }

  function buildLangSelects() {
    ui.inputLang.innerHTML = `<option value="">${tt("detectAuto")}</option>`
    ui.outputLang.innerHTML = `<option value="same">${tt("sameAsAudio")}</option>`
    Object.keys(LANGS).forEach((code) => {
      ui.inputLang.add(new Option(langName(code), code))
      ui.outputLang.add(new Option(langName(code), code))
    })
  }

  function wireConfigStage() {
    buildLangSelects()
    ui.transcribeBtn.addEventListener("click", generate)
    ui.inputLang.addEventListener("change", syncDualTrackOption)
    ui.outputLang.addEventListener("change", syncDualTrackOption)
    syncDualTrackOption()
  }

  return {
    setStatus,
    setProgress,
    applyProgress,
    setIndeterminate,
    startProgressCreep,
    stopProgressCreep,
    ensureRecognizer,
    startEarlyTranscription,
    resetTranscriptionCache,
    generate,
    wireConfigStage,
    remuxAudioToAacLc,
  }
}
