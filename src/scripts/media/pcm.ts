import type { AudioSample } from "mediabunny"
import { SAMPLE_RATE } from "../asr/windows.ts"

// A centered low-pass filter prevents sound above 8 kHz from folding into
// the speech band. Cache the fractional positions of the source clock.
// 48 kHz requires one filter and 44.1 kHz requires 160.
function filters(rate: number) {
  let a = rate,
    b = SAMPLE_RATE
  while (b) [a, b] = [b, a % b]
  const phases = Math.min(256, SAMPLE_RATE / a)
  const scale = Math.max(1, rate / SAMPLE_RATE)
  const radius = 4 * Math.ceil(2 * scale)
  const cutoff = 0.9 / scale
  const taps = 2 * radius
  const weights = new Float32Array(phases * taps)
  for (let p = 0; p < phases; p++) {
    let total = 0
    const base = p * taps
    for (let k = 0; k < taps; k++) {
      const t = k - radius + 1 - p / phases
      const x = Math.PI * t
      const sinc = t === 0 ? cutoff : Math.sin(cutoff * x) / x
      const window = 0.42 + 0.5 * Math.cos(x / radius) + 0.08 * Math.cos((2 * x) / radius)
      weights[base + k] = sinc * window
      total += weights[base + k]
    }
    for (let k = 0; k < taps; k++) weights[base + k] /= total
  }
  // Symmetric convolution pairs the center sample with itself.
  if (phases === 1) weights[radius - 1] *= 0.5
  return { radius, taps, phases, weights }
}

// The destination is the Float32Array transferred to the Whisper worker.
// Only keep a reusable packet and enough history to filter across packets.
export class SpeechPcm {
  private pcm: Float32Array
  private length = 0
  private checked = 0
  private rate = 0
  private offset = 0
  private consumed = 0
  private produced = 0
  private filter?: ReturnType<typeof filters>
  private interleaved = new Float32Array(0)
  private mono = new Float32Array(0)

  constructor(seconds: number) {
    // Limit speculative allocation if the file's metadata is inaccurate.
    const estimate = Number.isFinite(seconds) ? Math.min(3600, Math.max(0, seconds)) : 0
    this.pcm = new Float32Array(Math.ceil(estimate * SAMPLE_RATE) + 2048)
  }

  private reserve(end: number) {
    if (end > this.pcm.length) {
      const next = new Float32Array(Math.max(end + SAMPLE_RATE, Math.ceil(this.pcm.length * 1.5)))
      next.set(this.pcm)
      this.pcm = next
    }
    this.length = Math.max(this.length, end)
  }

  private mix(sample: AudioSample, history: number) {
    const { numberOfChannels: channels, numberOfFrames: frames } = sample
    const capacity = history + Math.max(frames, this.filter?.radius ?? 0)
    if (this.mono.length < capacity) {
      const next = new Float32Array(capacity)
      next.set(this.mono.subarray(0, history))
      this.mono = next
    }
    const mono = this.mono.subarray(history, history + frames)
    if (channels === 1) {
      sample.copyTo(mono, { planeIndex: 0, format: "f32" })
      return
    }

    if (this.interleaved.length < frames * channels)
      this.interleaved = new Float32Array(frames * channels)
    const data = this.interleaved
    sample.copyTo(data, { planeIndex: 0, format: "f32" })
    if (channels === 2) {
      for (let i = 0; i < frames; i++) mono[i] = (data[i * 2] + data[i * 2 + 1]) / 2
    } else {
      // Keep center dialogue and omit the LFE channel in 5.1 and 7.1.
      const surround = channels === 6 || channels === 8
      for (let i = 0; i < frames; i++) {
        let sum = 0
        for (let c = 0; c < channels; c++) if (!surround || c !== 3) sum += data[i * channels + c]
        mono[i] = sum / (channels - Number(surround))
      }
    }
  }

  append(sample: AudioSample, time = sample.timestamp) {
    const { sampleRate: rate, numberOfFrames: frames } = sample
    if (!Number.isInteger(rate) || rate <= 0 || rate > 768000 || !Number.isFinite(time))
      throw new RangeError("Invalid audio clock")
    // Container clocks (e.g. WebM) may round timestamps to milliseconds.
    // Count frames within a continuous run to avoid cumulative drift.
    if (time + frames / rate < 0.5 / rate) return
    const expected = this.offset / SAMPLE_RATE + (this.rate ? this.consumed / this.rate : 0)
    if (rate !== this.rate || Math.abs(time - expected) > 0.0011) {
      this.flush()
      if (rate !== this.rate) this.filter = rate === SAMPLE_RATE ? undefined : filters(rate)
      this.rate = rate
      this.offset = Math.round(time * SAMPLE_RATE)
      this.consumed = this.produced = 0
      this.mono.fill(0, 0, this.filter?.taps ?? 0)
    }
    const history = this.filter?.taps ?? 0
    this.mix(sample, history)
    if (!this.filter) {
      const start = this.offset + this.consumed
      this.reserve(start + frames)
      if (start + frames > 0)
        this.pcm.set(this.mono.subarray(Math.max(0, -start), frames), Math.max(0, start))
    } else {
      const end = Math.ceil(((this.consumed + frames - this.filter.radius) * SAMPLE_RATE) / rate)
      this.render(end)
      this.mono.copyWithin(0, frames, frames + history)
    }
    this.consumed += frames
  }

  private render(end: number) {
    const { radius, taps, phases, weights } = this.filter!
    this.reserve(this.offset + end)
    const mono = this.mono
    const start = Math.max(this.produced, -this.offset)
    this.produced = Math.max(this.produced, end)
    // The usual 48 kHz video clock has a single, symmetric filter.
    // Share each coefficient between the samples on either side.
    if (phases === 1) {
      const step = this.rate / SAMPLE_RATE
      let center = start * step - this.consumed + taps
      for (let i = start; i < end; i++, center += step) {
        let value = 0
        for (let k = 0; k < radius; k += 4) {
          const left = center - radius + 1 + k
          const right = center + radius - 1 - k
          value +=
            weights[k] * (mono[left] + mono[right]) +
            weights[k + 1] * (mono[left + 1] + mono[right - 1]) +
            weights[k + 2] * (mono[left + 2] + mono[right - 2]) +
            weights[k + 3] * (mono[left + 3] + mono[right - 3])
        }
        this.pcm[this.offset + i] = value
      }
      return
    }
    for (let i = start; i < end; i++) {
      const clock = i * this.rate
      const center = Math.floor(clock / SAMPLE_RATE)
      const phase = Math.floor(((clock - center * SAMPLE_RATE) * phases) / SAMPLE_RATE)
      const from = center - this.consumed + radius + 1
      const base = phase * taps
      let value = 0
      for (let k = 0; k < taps; k += 4) {
        value +=
          mono[from + k] * weights[base + k] +
          mono[from + k + 1] * weights[base + k + 1] +
          mono[from + k + 2] * weights[base + k + 2] +
          mono[from + k + 3] * weights[base + k + 3]
      }
      this.pcm[this.offset + i] = value
    }
  }

  private flush() {
    if (!this.filter) return
    this.mono.fill(0, this.filter.taps, this.filter.taps + this.filter.radius)
    this.render(Math.round((this.consumed * SAMPLE_RATE) / this.rate))
  }

  // Test each output sample at most once while waiting for the first sound.
  // Digital silence is safe to skip even for very quiet recordings.
  hasSignal() {
    while (this.checked < this.length) {
      if (this.pcm[this.checked]) return true
      this.checked++
    }
    return false
  }

  finish() {
    this.flush()
    return this.pcm.subarray(0, this.length)
  }
}
