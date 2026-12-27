import assert from "node:assert/strict"
import test from "node:test"
import { createCutTimeline, cutAt, segmentsThroughCuts } from "../src/scripts/cuts.ts"
import { speechRunsForAudio } from "../src/scripts/media/speech.ts"
import { formatClock, formatSrtTime, normalizeSegments } from "../src/scripts/subtitles.ts"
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

test("the clock and SRT round once and carry across minute and hour boundaries", () => {
  assert.equal(formatSrtTime(7.38), "00:00:07,380")
  assert.equal(formatSrtTime(3599.9999), "01:00:00,000")
  assert.equal(formatClock(59.999), "1:00.00")
  assert.equal(formatSrtTime(NaN), "00:00:00,000")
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

test("cancellation stops only the matching preview, including its late worker events", async (t) => {
  const original = globalThis.Worker
  t.after(() => {
    if (original) globalThis.Worker = original
    else delete globalThis.Worker
  })
  const sent = []
  let worker
  globalThis.Worker = class {
    postMessage(message) {
      worker = this
      sent.push(message)
    }
  }
  const client = createTransformersClient()
  const previews = []
  const report = (progress) => previews.push(progress)
  const controller = new AbortController()
  const first = client.call("transcribe", {}, [], { signal: controller.signal, onProgress: report })
  const second = client.call("transcribe", {}, [], { onProgress: report })
  const [a, b] = sent.map(request => request.id)
  const receive = (id, type, progress) => worker.onmessage({ data: { id, type, progress } })
  receive(a, "chunk", "first")
  controller.abort()
  assert.deepEqual(sent.at(-1), { id: a, type: "cancel" })
  receive(a, "chunk", "cancelled")
  receive(a, "done")
  receive(a, "chunk", "stale")
  receive(b, "chunk", "second")
  receive(b, "done")
  await Promise.all([first, second])
  assert.deepEqual(previews, ["first", "second"])
})

test("a GPU decoding failure returns the same PCM for a single CPU reload and retry", async (t) => {
  const original = globalThis.Worker
  t.after(() => {
    if (original) globalThis.Worker = original
    else delete globalThis.Worker
  })
  const sent = []
  globalThis.Worker = class {
    terminate() {}
    postMessage(message, transfer) {
      const { id, type, payload } = structuredClone(message, { transfer })
      const { forceWasm, audio } = payload
      sent.push([type, !!forceWasm])
      const data = type === "ensure-asr"
        ? { id, type: "done", result: { device: forceWasm ? "wasm" : "webgpu" } }
        : forceWasm
          ? { id, type: "done", result: Array.from(audio) }
          : { id, type: "error", error: "lost device", gpuFailed: true, audio }
      queueMicrotask(() => this.onmessage({ data }))
    }
  }
  const client = createTransformersClient()
  await client.call("ensure-asr", { model: "test" })
  const pcm = new Float32Array([0.25, 0.5])
  const run = audio => client.call("transcribe", { audio }, [audio.buffer])
  const result = await run(pcm).catch(error => {
    assert.ok(error instanceof RetryOnCpuError)
    assert.equal(pcm.byteLength, 0)
    return run(error.audio)
  })
  assert.deepEqual(result, [0.25, 0.5])
  assert.deepEqual(sent, [
    ["ensure-asr", false], ["transcribe", false],
    ["ensure-asr", true], ["transcribe", true],
  ])
})

test("speech boundaries never eat a quiet word or extend SRT lines beyond the media", () => {
  const chunks = [
    { text: "Hola", timestamp: [0, 0.2] },
    { text: "mundo", timestamp: [0.3, 1.1] },
    { text: "fin", timestamp: [1.99, 2.4] },
  ]
  const input = structuredClone(chunks)
  const runs = [{ start: 0.5, end: 1.2 }, { start: 1.9, end: 2 }]
  for (const speech of [runs, []]) {
    const lines = normalizeSegments({ chunks }, { duration: 2, runs: speech })
    assert.deepEqual(lines.map(line => line.text), ["Hola mundo", "fin"])
    assert.equal(lines[0].start, 0)
    assert.equal(lines.at(-1).end, 2)
    for (const line of lines) {
      assert.equal(line.words[0].start, line.start)
      assert.equal(line.words.at(-1).end, line.end)
      for (const word of line.words) {
        assert.ok(line.start <= word.start && word.start < word.end && word.end <= line.end)
      }
    }
  }
  assert.deepEqual(input, chunks)
})

test("short adjacent cues respect the media bounds even when minimum durations cannot fit", () => {
  const chunks = [
    { text: "First short cue", timestamp: [0, 0.1] },
    { text: "Last short cue", timestamp: [0.12, 0.3] },
  ]
  const [first, last] = normalizeSegments({ chunks }, { duration: 0.25 })
  assert.ok(first.start < first.end && first.end <= last.start)
  assert.ok(last.start < last.end && last.end === 0.25)
})

test("numbers split by Whisper stay together for captions, highlights and cuts", () => {
  const chunks = ["about", "6", ",000", "years", "3", ".14"].map((text, i) => ({
    text, timestamp: [i * 0.25, (i + 1) * 0.25],
  }))
  const [line] = normalizeSegments({ chunks })
  assert.equal(line.text, "about 6,000 years 3.14")
  assert.deepEqual(line.words[1], { text: "6,000", start: 0.25, end: 0.75 })
  assert.deepEqual(line.words.at(-1), { text: "3.14", start: 1, end: 1.5 })
})

test("captions balance phrases without moving their boundary to a distant speech edge", () => {
  const text = "Dropped objects do not fall and hot air does not rise."
  const chunks = text.split(" ").map((word, i) => ({
    text: word, timestamp: [i * 0.4, (i + 1) * 0.4],
  }))
  const lines = normalizeSegments({ chunks }, { runs: [{ start: 0, end: 4.4 }] })
  assert.deepEqual(lines.map(line => line.text), [
    "Dropped objects do not fall", "and hot air does not rise.",
  ])
  assert.equal(lines[0].end, 2)
  assert.equal(lines[1].start, 2)
  assert.equal(lines.map(line => line.text).join(" "), text)
})

test("portrait and landscape captions keep whole sentences and fit the narrower width", () => {
  const text = "Saludos del espacio y la estación espacial internacional. La tripulación 68 les quería desear un feliz día de acción de gracias."
  const chunks = text.split(" ").map((word, i) => ({
    text: word, timestamp: [i * 0.4, (i + 1) * 0.4],
  }))
  for (const [aspectRatio, limit] of [[16 / 9, 46], [9 / 16, 31]]) {
    const lines = normalizeSegments({ chunks }, { aspectRatio })
    assert.equal(lines.map(line => line.text).join(" "), text)
    assert.ok(lines.every(line => line.text.length <= limit && line.words.length > 1))
    assert.ok(lines.some(line => line.text.endsWith("internacional.")))
    assert.ok(lines.some(line => line.text.startsWith("La tripulación")))
  }
})
