import assert from "node:assert/strict"
import test from "node:test"
import { createCutTimeline, cutAt, segmentsThroughCuts } from "../src/scripts/cuts.ts"
import { speechRunsForAudio } from "../src/scripts/media/speech.ts"
import { normalizeSegments } from "../src/scripts/subtitles.ts"
import { computeWaveform, peakBetween } from "../src/scripts/waveform.ts"
import { createTransformersClient, RetryOnCpuError } from "../src/scripts/transformersClient.ts"

const cuts = [{ start: 1, end: 2 }, { start: 3, end: 4.5 }]

test("indexed cuts keep half-open boundaries and split audio across multiple cuts", () => {
  const timeline = createCutTimeline(cuts)
  assert.equal(timeline.duration, 2.5)
  assert.equal(cutAt(cuts, 1), cuts[0])
  assert.equal(cutAt(cuts, 2), undefined)
  assert.equal(cutAt(cuts, 4.5), undefined)
  assert.deepEqual([0, 1, 1.5, 2, 3, 4.5, 5].map(timeline.mapTime), [0, 1, 1, 1, 2, 2, 2.5])
  assert.deepEqual(timeline.keptParts(1, 2), [])
  assert.deepEqual(timeline.keptParts(0.5, 5), [
    { start: 0.5, end: 1, outputStart: 0.5 },
    { start: 2, end: 3, outputStart: 1 },
    { start: 4.5, end: 5, outputStart: 2 },
  ])
  assert.deepEqual(timeline.keptParts(1.5, 3.25), [{ start: 2, end: 3, outputStart: 1 }])
  assert.deepEqual(createCutTimeline([]).keptParts(1, 3), [{ start: 1, end: 3, outputStart: 1 }])
})

test("SRT timings follow the same cuts as the audio and video without mutating words", () => {
  const words = [{ start: 2, end: 3.25, text: "hello" }]
  const lines = [
    { start: 1, end: 2, text: "removed" },
    { start: 1.5, end: 5, text: "hello", words },
  ]
  assert.deepEqual(segmentsThroughCuts(lines, cuts), [
    { start: 1, end: 2.5, text: "hello", words: [{ start: 1, end: 2, text: "hello" }] },
  ])
  assert.equal(words[0].start, 2)
  assert.equal(words[0].end, 3.25)
})

test("worker speech intervals refine word timings after the PCM has been released", () => {
  const audio = new Float32Array(32000)
  audio.fill(-0.5, 8000, 16000)
  audio.fill(0.5, 25600)
  const runs = speechRunsForAudio(audio, 16000)
  const waveform = computeWaveform(audio, 16000)
  structuredClone(audio, { transfer: [audio.buffer] })
  assert.equal(audio.byteLength, 0)
  assert.deepEqual(runs, [{ start: 0.48, end: 1.04 }, { start: 1.58, end: 2 }])
  assert.equal(peakBetween(waveform, 0, 0.4), 0)
  assert.equal(peakBetween(waveform, 0.6, 0.7), 1)
  const output = { chunks: [
    { text: "hola", timestamp: [0.5, 0.9] },
    { text: "mundo", timestamp: [1.6, 1.9] },
  ] }
  const lines = normalizeSegments(output, { runs, duration: waveform.duration })
  assert.equal(lines.length, 2)
  assert.equal(lines[0].words[0].start, runs[0].start - 0.04)
  assert.equal(lines[1].words[0].end, 2)
  assert.deepEqual(speechRunsForAudio(new Float32Array(16000), 16000), [])
})

test("a failed WebGPU model load starts only one replacement load on CPU", async (t) => {
  const original = globalThis.Worker
  t.after(() => {
    if (original) globalThis.Worker = original
    else delete globalThis.Worker
  })
  const loads = []
  globalThis.Worker = class {
    terminate() {}
    postMessage({ id, type, payload }) {
      loads.push([type, !!payload.forceWasm])
      const data = payload.forceWasm
        ? { id, type: "done", result: { device: "wasm" } }
        : { id, type: "error", gpuFailed: true, error: "simulated GPU failure" }
      queueMicrotask(() => this.onmessage({ data }))
    }
  }
  const client = createTransformersClient()
  assert.deepEqual(await client.call("ensure-translation", { model: "test" }), { device: "wasm" })
  assert.deepEqual(loads, [["ensure-translation", false], ["ensure-translation", true]])
  const audio = new Float32Array(10)
  await assert.rejects(client.call("transcribe", { audio }, [audio.buffer]), RetryOnCpuError)
  assert.equal(loads.length, 3)
})
