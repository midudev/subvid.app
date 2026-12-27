import { ADTS, AudioSampleSink, BlobSource, FLAC, Input, MP3, OGG, WAVE } from "mediabunny"
import { VIDEO_FORMATS } from "./mediabunny.ts"
import { SAMPLE_RATE } from "../asr/windows.ts"
import { SpeechPcm } from "./pcm.ts"

export type AudioResult =
  | { type: "done"; audio: Float32Array }
  | { type: "no-audio" }
  | { type: "silence" }
  | { type: "fallback"; duration?: number; offset?: number; reason: string }

export type AudioMessage = AudioResult | { type: "signal" } | { type: "progress"; ratio: number }

function post(message: AudioMessage) {
  self.postMessage(message, { transfer: message.type === "done" ? [message.audio.buffer] : [] })
}

// File and BlobSource let us read just the required ranges of the input.
// AudioSampleSink decodes PCM directly and uses WebCodecs for compressed audio.
self.onmessage = async ({ data: file }: MessageEvent<File>) => {
  let input: Input | undefined
  let duration: number | undefined
  let offset: number | undefined
  try {
    input = new Input({
      source: new BlobSource(file),
      formats: [...VIDEO_FORMATS, WAVE, OGG, FLAC, MP3, ADTS],
    })
    const track = await input.getPrimaryAudioTrack()
    if (!track) {
      if (await input.getPrimaryVideoTrack()) return post({ type: "no-audio" })
      throw new Error("Unrecognized input")
    }

    // Subtitles, the waveform and the player share the video's time origin.
    let origin = Math.max(0, await input.getFirstTimestamp())
    offset = Math.max(0, (await track.getFirstTimestamp()) - origin)
    duration = (await track.computeDuration()) - origin
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid track duration")
    // WebCodecs may decode only the base layer of HE-AAC (SBR/PS).
    if (
      (await track.getCodec()) === "aac" &&
      (await track.getCodecParameterString()) !== "mp4a.40.2"
    )
      throw new Error("Unsupported AAC profile")
    if (!(await track.canDecode())) throw new Error("No native decoder")

    const pcm = new SpeechPcm(duration)
    const sink = new AudioSampleSink(track)
    let first = true
    let hasSignal = false
    let last = performance.now()
    for await (const sample of sink.samples()) {
      try {
        // In audio-only files the first presented sample can follow an
        // encoder pre-roll (e.g. Opus). A video keeps its own time origin.
        if (first && sample.timestamp > origin && (await input.getTracks()).length === 1) {
          duration -= sample.timestamp - origin
          origin = sample.timestamp
        }
        first = false
        const time = sample.timestamp - origin
        if (time > duration + 0.5) throw new Error("Invalid audio timestamp")
        pcm.append(sample, time)
        if (!hasSignal && pcm.hasSignal()) {
          hasSignal = true
          post({ type: "signal" })
        }
        const now = performance.now()
        if (now - last >= 80) {
          post({ type: "progress", ratio: Math.min(1, (time + sample.duration) / duration) })
          last = now
        }
      } finally {
        sample.close()
      }
    }

    const audio = pcm.finish()
    if (
      !audio.length ||
      Math.abs(audio.length / SAMPLE_RATE - duration) > Math.max(0.5, duration * 0.02)
    )
      throw new Error("Decoded audio does not match the timeline")
    if (!hasSignal && !pcm.hasSignal()) return post({ type: "silence" })
    post({ type: "done", audio })
  } catch (error) {
    post({ type: "fallback", duration, offset, reason: String(error) })
  } finally {
    input?.dispose()
  }
}
