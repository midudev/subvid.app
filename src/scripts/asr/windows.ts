import { PEAKS_PER_SECOND } from "../waveform.ts"

export const SAMPLE_RATE = 16_000
const WINDOW = 30 * SAMPLE_RATE
const STRIDE = 5 * SAMPLE_RATE
const STEP = WINDOW - 2 * STRIDE
const PAD = SAMPLE_RATE / 2
const BUCKET = SAMPLE_RATE / PEAKS_PER_SECOND

export type AudioWindow = {
  start: number
  end: number
  left: number
  right: number
}

// Work in samples on the original timeline. Use the peaks already computed
// for the editor. Only trust digital silence, never a relative speech/VAD
// threshold that could discard a quiet speaker or a trailing consonant.
export function planWindows(samples: number, peaks: Float32Array): AudioWindow[] {
  const gaps: { from: number; to: number }[] = []
  let start = 0
  let stop = samples
  let quiet = 0
  for (let i = 0; i <= peaks.length; i++) {
    if (i < peaks.length && peaks[i] === 0) continue
    const from = quiet * BUCKET
    const to = Math.min(i * BUCKET, samples)
    if (from === 0 && to === samples) return []
    if (to - from >= 2 * PAD) {
      // Keep at least half a second on each side, aligned to Whisper's 20 ms clock.
      const clock = SAMPLE_RATE / 50
      const end = Math.ceil((from + PAD) / clock) * clock
      const next = Math.floor((to - PAD) / clock) * clock
      if (from === 0) start = next
      else if (to === samples) stop = end
      else if (end <= next) gaps.push({ from: end, to: next })
    }
    quiet = i + 1
  }

  const windows: AudioWindow[] = []
  let left = 0
  let gap = 0
  while (start < stop) {
    const end = start + WINDOW
    if (end >= stop) {
      windows.push({ start, end: stop, left, right: 0 })
      break
    }

    // Prefer a clean break if it advances at least as far as the normal
    // overlapping window. Otherwise keep all 5 s of context on both sides.
    while (gap < gaps.length && gaps[gap].from <= end) gap++
    const pause = gaps[gap - 1]
    if (pause && pause.to >= start + STEP) {
      windows.push({ start, end: pause.from, left, right: 0 })
      start = pause.to
      left = 0
    } else {
      windows.push({ start, end, left, right: STRIDE })
      start += STEP
      left = STRIDE
    }
  }
  return windows
}

// Only retry a long, consecutive loop of a short pattern. Whisper can add
// timestamps throughout a hallucination, so compare just the text tokens.
export function isTokenLoop(tokens: number[]) {
  const end = tokens.length
  if (end < 32) return false
  for (let period = 1; period <= 10; period++) {
    const length = Math.max(32, period * 5)
    if (length > end) break
    let i = end - 1
    while (i >= end - length + period && tokens[i] === tokens[i - period]) i--
    if (i < end - length + period) return true
  }
  return false
}

// A retry can move the input edge within the overlap while preserving the
// exact interval owned by this window, [start + left, end - right].
export function retryWindow(audio: Float32Array, window: AudioWindow): AudioWindow {
  const { start, end, left, right } = window
  if (!left && !right) return window
  const clock = SAMPLE_RATE / 50
  const margin = 8 * clock
  const extra = Math.min(STRIDE, Math.floor((WINDOW - (end - start)) / clock) * clock)
  // Prefer more context on a short final window. Otherwise trim a little
  // of the overlap. Search for the quietest 320 ms centered on a mel frame.
  const from = !left
    ? end - STRIDE + 2 * SAMPLE_RATE
    : extra >= SAMPLE_RATE
      ? start - extra
      : start + PAD
  const to = !left
    ? end - PAD
    : extra >= SAMPLE_RATE
      ? Math.min(start - PAD, from + 2 * SAMPLE_RATE)
      : start + left - 2 * SAMPLE_RATE
  let best = Infinity
  let edge = from
  for (let center = from; center <= to; center += clock) {
    let energy = 0
    for (let i = center - margin; i < center + margin; i++) energy += audio[i] * audio[i]
    if (energy < best) {
      best = energy
      edge = center
    }
  }
  return left
    ? { start: edge, end, left: left + start - edge, right }
    : { start, end: edge, left, right: right + edge - end }
}
