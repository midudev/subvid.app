// @ffmpeg/ffmpeg always spawns its worker with { type: "module" }, so the
// worker must use import() (not importScripts). We let Vite bundle the ESM
// worker — resolving its relative imports — and serve it same-origin.
import ffmpegWorkerURL from "@ffmpeg/ffmpeg/worker?worker&url"

import { SAMPLE_RATE } from "../asr/windows.ts"
import type { AudioMessage, AudioResult } from "./audio.worker.ts"

export class AudioInputError extends Error {}

type AudioServiceOptions = {
  tt: (path: string, vars?: Record<string, unknown>) => string
  fetchWithProgress: (
    url: string,
    key: string,
    mimeType: string,
    fallbackTotal?: number,
  ) => Promise<string>
  updateDownloadStatus: (key: string, state: string) => void
  setStatus: (message: string, kind?: string) => void
  setProgress: (percent: number) => void
  applyProgress: (percent: number) => void
  setIndeterminate: (on: boolean) => void
}

export function createAudioService(options: AudioServiceOptions) {
  let ffmpeg: Awaited<ReturnType<typeof loadFfmpeg>> | null = null
  let ffmpegLoading: ReturnType<typeof loadFfmpeg> | null = null

  async function ensureFfmpeg() {
    if (ffmpeg) return ffmpeg
    if (ffmpegLoading) return ffmpegLoading
    ffmpegLoading = loadFfmpeg()
    try {
      ffmpeg = await ffmpegLoading
      return ffmpeg
    } catch (error) {
      options.updateDownloadStatus("ffmpeg", "error")
      throw new AudioInputError(options.tt("audioDecodeError"), { cause: error })
    } finally {
      ffmpegLoading = null
    }
  }

  async function loadFfmpeg() {
    options.updateDownloadStatus("ffmpeg", "downloading")
    const { FFmpeg, FFFSType } = await import("@ffmpeg/ffmpeg")
    const base = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm"
    const worker = new FFmpeg()
    const wasmURL = await options.fetchWithProgress(
      base + "/ffmpeg-core.wasm",
      "ffmpeg",
      "application/wasm",
      32232419,
    )
    try {
      await worker.load({
        classWorkerURL: ffmpegWorkerURL,
        coreURL: base + "/ffmpeg-core.js",
        wasmURL,
      })
    } catch (error) {
      worker.terminate()
      throw error
    } finally {
      URL.revokeObjectURL(wasmURL)
    }
    options.updateDownloadStatus("ffmpeg", "ready")
    return { worker, fsType: FFFSType.WORKERFS }
  }

  async function extractNatively(
    file: File,
    signal: AbortSignal,
    onSignal?: () => void,
  ): Promise<AudioResult> {
    signal.throwIfAborted()
    let worker: Worker | undefined
    let cancel: (() => void) | undefined
    try {
      worker = new Worker(new URL("./audio.worker.ts", import.meta.url), { type: "module" })
      const decoder = worker
      return await new Promise<AudioResult>((resolve, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener("abort", cancel, { once: true })
        decoder.onmessage = ({ data }: MessageEvent<AudioMessage>) => {
          if (data.type === "signal") onSignal?.()
          else if (data.type === "progress") options.applyProgress(4 + 34 * data.ratio)
          else resolve(data)
        }
        decoder.onerror = (error) => reject(new Error(error.message))
        decoder.onmessageerror = () => reject(new Error("Cannot read decoded audio"))
        decoder.postMessage(file)
      })
    } catch (error) {
      signal.throwIfAborted()
      return { type: "fallback", reason: String(error) }
    } finally {
      if (cancel) signal.removeEventListener("abort", cancel)
      worker?.terminate()
    }
  }

  // Some browsers support more formats in Web Audio than in WebCodecs.
  // decodeAudioData needs the entire input, so use it only for short files.
  async function tryWebAudio(file: File, signal: AbortSignal, offset = 0, duration = 0) {
    // Web Audio loses the initial silence of videos whose audio starts late.
    // Only use it when the track's position is known or the input is audio-only.
    if (!duration && !file.type.startsWith("audio/")) return null
    if (
      typeof OfflineAudioContext === "undefined" ||
      file.size > 32 * 1024 * 1024 ||
      duration > 600
    )
      return null
    try {
      options.setStatus(options.tt("steps.decodingAudio"), "busy")
      const context = new OfflineAudioContext(1, 1, SAMPLE_RATE)
      const bytes = await file.arrayBuffer()
      signal.throwIfAborted()
      const decoded = await context.decodeAudioData(bytes)
      signal.throwIfAborted()
      if (!decoded.length || decoded.sampleRate !== SAMPLE_RATE) return null
      // Container decoders differ in whether they include the track offset.
      const delay =
        duration &&
        Math.abs(decoded.duration - duration) < Math.abs(decoded.duration + offset - duration)
          ? 0
          : offset
      if (
        duration &&
        Math.abs(decoded.duration + delay - duration) > Math.max(0.5, duration * 0.02)
      )
        return null
      const start = Math.round(delay * SAMPLE_RATE)
      const channels = decoded.numberOfChannels
      const mono = new Float32Array(start + decoded.length)
      for (let c = 0; c < channels; c++) {
        const samples = decoded.getChannelData(c)
        for (let i = 0; i < samples.length; i++) mono[start + i] += samples[i] / channels
      }
      return mono
    } catch {
      signal.throwIfAborted()
      return null
    }
  }

  async function extractAudioBuffer(file: File, signal: AbortSignal, onSignal?: () => void) {
    options.setStatus(options.tt("steps.extractingAudio"), "busy")
    options.setProgress(4)
    const result = await extractNatively(file, signal, onSignal)
    signal.throwIfAborted()
    if (result.type === "no-audio") throw new AudioInputError(options.tt("noAudio"))
    if (result.type === "silence") throw new AudioInputError(options.tt("noSpeech"))
    let audio
    if (result.type === "done") {
      audio = result.audio
    } else {
      console.info("[audio] Trying fallback decoder", result.reason)
      audio = await tryWebAudio(file, signal, result.offset, result.duration)
      signal.throwIfAborted()
      audio ??= await extractWithFfmpeg(file, signal)
      // Check the fallback output in bounded blocks so a long silent file
      // does not block the UI or trigger the speech model download.
      let first = 0
      while (first < audio.length && !audio[first]) {
        if (++first % 1_000_000 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0))
          signal.throwIfAborted()
        }
      }
      if (first === audio.length) throw new AudioInputError(options.tt("noSpeech"))
    }
    options.setProgress(38)
    return audio
  }

  // Mount the original File as a read-only input. WORKERFS reads on demand
  // without duplicating a potentially multi-GB video in the WASM heap.
  async function runFfmpeg(file: File, args: string[], output: string, signal?: AbortSignal) {
    const { worker, fsType } = await ensureFfmpeg()
    signal?.throwIfAborted()
    const onProgress = ({ progress }: { progress: number }) => {
      if (progress > 0 && progress <= 1) options.setProgress(4 + 33 * progress)
    }
    if (signal) {
      options.setStatus(options.tt("steps.extractingAudio"), "busy")
      worker.on("progress", onProgress)
    }
    const dir = "/source"
    const path = dir + "/input"
    let mounted = false
    const cancel = () => {
      worker.terminate()
      ffmpeg = null
    }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      await worker.createDir(dir)
      mounted = await worker
        .mount(fsType, { blobs: [{ name: "input", data: file }] }, dir)
        .catch(() => false)
      signal?.throwIfAborted()
      if (!mounted) {
        const bytes = new Uint8Array(await file.arrayBuffer())
        signal?.throwIfAborted()
        await worker.writeFile(path, bytes)
      }
      const code = await worker.exec(["-i", path, ...args, output])
      if (code !== 0) throw new AudioInputError(options.tt("audioDecodeError"))
      const data = await worker.readFile(output)
      if (!(data instanceof Uint8Array) || !data.byteLength)
        throw new AudioInputError(options.tt("audioDecodeError"))
      return data as Uint8Array<ArrayBuffer>
    } finally {
      signal?.removeEventListener("abort", cancel)
      if (signal) worker.off("progress", onProgress)
      if (worker.loaded) {
        if (mounted) await worker.unmount(dir).catch(() => {})
        else await worker.deleteFile(path).catch(() => {})
        await worker.deleteDir(dir).catch(() => {})
        await worker.deleteFile(output).catch(() => {})
      }
    }
  }

  async function extractWithFfmpeg(file: File, signal: AbortSignal) {
    options.setIndeterminate(true)
    options.setStatus(options.tt("steps.loadingFfmpeg"), "busy")
    const data = await runFfmpeg(
      file,
      [
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        "-af",
        "aresample=async=1:first_pts=0",
        "-f",
        "f32le",
      ],
      "speech.f32",
      signal,
    )
    return new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4)
  }

  async function remuxAudioToAacLc(file: File): Promise<Blob> {
    const data = await runFfmpeg(
      file,
      ["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "44100"],
      "export-aac.mp4",
    )
    return new Blob([data], { type: "video/mp4" })
  }

  return { extractAudioBuffer, remuxAudioToAacLc }
}
