export type SpeechRun = { start: number; end: number }

function percentile(values: Float64Array, ratio: number) {
  if (!values.length) return 0
  const index = Math.max(
    0,
    Math.min(values.length - 1, Math.floor((values.length - 1) * ratio)),
  )
  return values[index]
}

export function speechRunsForAudio(audio: Float32Array, sampleRate: number) {
  if (!audio?.length || !Number.isFinite(sampleRate) || sampleRate <= 0) return []

  const frameSamples = Math.max(1, Math.round(sampleRate * 0.04))
  const hopSamples = Math.max(1, Math.round(sampleRate * 0.02))
  const frameCount = Math.max(1, Math.floor((audio.length - frameSamples) / hopSamples) + 1)
  const energies = new Float64Array(frameCount)

  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * hopSamples
    const end = Math.min(audio.length, start + frameSamples)
    let sum = 0
    for (let i = start; i < end; i += 1) sum += audio[i] * audio[i]
    energies[frame] = Math.sqrt(sum / Math.max(1, end - start))
  }

  const sorted = energies.slice().sort()
  const noiseFloor = percentile(sorted, 0.2)
  const speechLevel = percentile(sorted, 0.85)
  const threshold = Math.max(0.003, noiseFloor * 4, speechLevel * 0.12)
  const runs: SpeechRun[] = []
  let activeStart = -1

  energies.forEach((energy, frame) => {
    if (energy >= threshold) {
      if (activeStart < 0) activeStart = frame
      return
    }
    if (activeStart < 0) return
    const start = (activeStart * hopSamples) / sampleRate
    const end = (frame * hopSamples + frameSamples) / sampleRate
    if (end - start >= 0.06) runs.push({ start, end })
    activeStart = -1
  })

  if (activeStart >= 0) {
    const start = (activeStart * hopSamples) / sampleRate
    const end = audio.length / sampleRate
    if (end - start >= 0.06) runs.push({ start, end })
  }

  return runs.reduce<SpeechRun[]>((merged, run) => {
    const previous = merged[merged.length - 1]
    if (previous && run.start - previous.end <= 0.16) {
      previous.end = Math.max(previous.end, run.end)
    } else {
      merged.push({ ...run })
    }
    return merged
  }, [])
}
