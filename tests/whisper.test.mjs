import assert from "node:assert/strict"
import test from "node:test"
import {
  AutomaticSpeechRecognitionPipeline,
  Tensor,
  WhisperForConditionalGeneration,
} from "@huggingface/transformers"
import { alignWords, packAttention, restoreAttention } from "../src/scripts/asr/alignment.ts"
import { windowFeatures } from "../src/scripts/asr/features.ts"
import { matchTermCase } from "../src/scripts/asr/vocabulary.ts"
import { isTokenLoop, planWindows, retryWindow, SAMPLE_RATE } from "../src/scripts/asr/windows.ts"
import { transcribeAudio } from "../src/scripts/asr/whisper.ts"
import { computeWaveform, PEAKS_PER_SECOND } from "../src/scripts/waveform.ts"
import { whisperFixture } from "./fixtures/whisper.mjs"

const peaksFor = (audio) => computeWaveform(audio, SAMPLE_RATE).peaks
const seconds = (n) => SAMPLE_RATE * n

test("window planning retains quiet voices and only cuts in padded silence", () => {
  const hour = new Float32Array(3600 * PEAKS_PER_SECOND)
  assert.deepEqual(planWindows(seconds(3600), hour), [])
  hour.fill(1e-10)
  const dense = planWindows(seconds(3600), hour)
  assert.equal(dense.length, 180)
  assert.deepEqual(dense[1], {
    start: seconds(20),
    end: seconds(50),
    left: seconds(5),
    right: seconds(5),
  })
  assert.equal(dense.at(-1).end, seconds(3600))
  assert.equal(dense.at(-1).right, 0)
  for (let i = 0; i < 3600; i += 30)
    hour.fill(0, (i + 29) * PEAKS_PER_SECOND, (i + 30) * PEAKS_PER_SECOND)
  const paused = planWindows(seconds(3600), hour)
  assert.equal(paused.length, 120)
  assert.equal(paused[0].end, seconds(29.5))
  assert.equal(paused[1].start, seconds(29.5))
  assert.equal(paused[1].left, 0)

  // A non-aligned final sample must survive planning.
  const input = new Float32Array(seconds(65) + 1)
  input[input.length - 1] = 0.00001
  assert.deepEqual(planWindows(input.length, peaksFor(input)), [
    { start: seconds(64.5), end: input.length, left: 0, right: 0 },
  ])
})

test("a retry can adjust overlap without clipping words or changing the covered interval", () => {
  const audio = new Float32Array(seconds(77)).fill(0.1)
  audio.fill(0, seconds(41), seconds(41.5))
  const windows = planWindows(audio.length, peaksFor(audio))
  for (const window of windows) {
    const retry = retryWindow(audio, window)
    assert.notDeepEqual(retry, window)
    assert.equal(retry.start + retry.left, window.start + window.left)
    assert.equal(retry.end - retry.right, window.end - window.right)
    assert.ok(retry.start >= 0 && retry.end <= audio.length)
    assert.ok(retry.end - retry.start <= seconds(30))
    if (window.start === seconds(40)) {
      assert.ok(retry.start >= seconds(41) && retry.start < seconds(41.5))
    }
  }
})

test("short repetitions and repeated sentences do not trigger the token loop guard", () => {
  const repeat = (size, n) => Array.from({ length: size * n }, (_, i) => i % size)
  assert.equal(isTokenLoop(repeat(4, 3)), false)
  assert.equal(isTokenLoop(repeat(28, 8)), false)
  assert.equal(isTokenLoop([9, 6, ...repeat(4, 8)]), true)
  assert.equal(isTokenLoop(repeat(10, 4)), false)
  assert.equal(isTokenLoop(repeat(10, 5)), true)
})

test("a looping decode retries only the affected window without duplicating output", async () => {
  const recognizer = whisperFixture({ loop: true })
  const pcm = new Float32Array(seconds(31)).fill(0.25)
  const progress = []
  const result = await transcribeAudio(recognizer, pcm, peaksFor(pcm), {
    onProgress(p) {
      if (p.fraction == null) progress.push(p.completed)
    },
  })
  assert.deepEqual(progress, [0, 1, 2])
  assert.equal(recognizer.events.filter((e) => e === "encode").length, 3)
  assert.equal(result.language, "es")
  assert.equal(result.text, " Hola mundo")
})

test("short-window mel features are byte-for-byte identical including the very last sample", async () => {
  const { processor } = whisperFixture()
  for (const n of [1, 161, 80429]) {
    const pcm = Float32Array.from({ length: n }, (_, i) => Math.sin(i / 17) * 0.1)
    pcm[n - 1] = 1
    const expected = (await processor(pcm)).input_features
    const actual = await windowFeatures(processor, pcm)
    assert.deepEqual(actual.dims, expected.dims)
    assert.deepEqual(actual.data, expected.data)
  }
})

test("optimized timestamps match Transformers.js across heads, cropped frames and prefix lengths", () => {
  let seed = 5
  const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const ref = WhisperForConditionalGeneration.prototype._extract_token_timestamps
  const config = { decoder_layers: 3, median_filter_width: 7 }
  for (let i = 0; i < 17; i++) {
    const prefix = 1 + (i % 6)
    const length = 3 + i
    const frames = 13 + i * 5
    const cross_attentions = Array.from({ length: length + 1 }, (_, j) => {
      const count = j === 0 ? prefix : 1
      return Array.from(
        { length: 3 },
        () =>
          new Tensor(
            "float32",
            Float32Array.from({ length: 4 * count * 100 }, () =>
              i % 3 === 0 ? Math.round(next() * 3) : next(),
            ),
            [1, 4, count, 100],
          ),
      )
    })
    const sequences = new Tensor("int64", new BigInt64Array(length + prefix + 1), [
      1,
      length + prefix + 1,
    ])
    const args = [
      { sequences, cross_attentions },
      [
        [1, 2],
        [0, 1],
        [1, 0],
        [2, 3],
      ],
      frames,
      0.02,
      prefix,
    ]
    const expected = ref.call({ config }, ...args).data
    assert.deepEqual(alignWords(...args).data, expected)
    assert.equal(alignWords(args[0], args[1], 101, 0.02, prefix), null)
    for (const [j, layers] of cross_attentions.entries()) {
      const step = Object.fromEntries(layers.map((tensor, l) => ["cross_attentions." + l, tensor]))
      packAttention(step, args[1])
      cross_attentions[j] = Object.values(step)
      assert.equal(cross_attentions[j].length, 1)
      assert.equal(cross_attentions[j][0].dims[1], args[1].length)
    }
    assert.deepEqual(alignWords(...args).data, expected)
    restoreAttention(cross_attentions, args[1])
    assert.deepEqual(ref.call({ config }, ...args).data, expected)
  }
})

test("word timestamps and overlap merging match the pinned pipeline, one encoder run per window", async () => {
  const recognizer = whisperFixture()
  const pcm = new Float32Array(seconds(31)).fill(0.25)
  const expected = await AutomaticSpeechRecognitionPipeline.prototype._call_whisper.call(
    whisperFixture(),
    pcm,
    { chunk_length_s: 30, stride_length_s: 5, return_timestamps: "word", language: "es" },
  )
  const progress = []
  const live = []
  const actual = await transcribeAudio(recognizer, pcm, peaksFor(pcm), {
    onProgress(p) {
      if (p.fraction == null) progress.push([p.completed, p.total, p.preview?.trim()])
      else live.push([p.completed, p.preview.trim()])
    },
  })
  assert.deepEqual(actual, { ...expected, language: "es" })
  assert.deepEqual(progress, [
    [0, 2, undefined],
    [1, 2, "Hola mundo"],
    [2, 2, undefined],
  ])
  assert.deepEqual(live[0], [0, "Hola mundo"])
  assert.deepEqual(
    recognizer.events.filter((x) => typeof x === "string"),
    ["mel", "encode", "mel", "encode"],
  )
  assert.deepEqual(
    recognizer.events.filter((x) => Array.isArray(x) && x[0] === 9),
    [[9], [9, 10, 12], [9, 10, 12]],
  )
})

test("a second seek within one window re-encodes shifted audio", async () => {
  const recognizer = whisperFixture({ seek: true })
  const pcm = new Float32Array(seconds(6)).fill(0.25)
  const result = await transcribeAudio(recognizer, pcm, peaksFor(pcm))
  assert.equal(recognizer.events.filter((e) => e === "encode").length, 2)
  assert.equal(result.chunks.length, 4)
  assert.equal(result.chunks[2].timestamp[0] - result.chunks[0].timestamp[0], 2)
})

test("silence is skipped before language detection, and separated words keep global times", async () => {
  const recognizer = whisperFixture()
  const pcm = new Float32Array(seconds(114))
  const empty = await transcribeAudio(recognizer, pcm, peaksFor(pcm))
  assert.deepEqual(empty, { text: "", chunks: [], language: null })
  assert.deepEqual(recognizer.events, [])
  pcm.fill(0.2, seconds(20), seconds(25))
  pcm.fill(0.2, seconds(100), seconds(105))
  const output = await transcribeAudio(recognizer, pcm, peaksFor(pcm))
  assert.equal(output.language, "es")
  assert.equal(output.chunks.length, 4)
  assert.equal(output.chunks[0].timestamp[0], 21)
  assert.equal(output.chunks[2].timestamp[0], 101)
  assert.equal(recognizer.events.filter((e) => e === "encode").length, 2)
})

test("optional vocabulary is context only and control tokens cannot change the decoder", async () => {
  const recognizer = whisperFixture()
  const pcm = new Float32Array(seconds(4)).fill(0.25)
  const peaks = peaksFor(pcm)
  for (const [vocabulary, prefix] of [
    ["React Vite", [13, 3, 4, 7, 9, 11, 12]],
    ["React Vite.", [13, 3, 4, 7, 9, 11, 12]],
    ["React!", [13, 3, 5, 9, 11, 12]],
    ["React <|es|>", [9, 11, 12]],
    ["", [9, 11, 12]],
  ]) {
    recognizer.events.length = 0
    const result = await transcribeAudio(recognizer, pcm, peaks, { language: "en", vocabulary })
    assert.equal(result.text, " Hola mundo")
    assert.equal(result.language, "en")
    assert.deepEqual(recognizer.events[2], prefix)
  }
})

test("cancelling during detection skips decoding and leaves the shared model usable", async () => {
  const recognizer = whisperFixture()
  const controller = new AbortController()
  const audio = new Float32Array(seconds(4)).fill(0.1)
  const peaks = peaksFor(audio)
  await assert.rejects(
    transcribeAudio(recognizer, audio, peaks, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    { name: "AbortError" },
  )
  assert.deepEqual(recognizer.events, ["mel", "encode", [9]])
  const result = await transcribeAudio(recognizer, audio, peaks, { language: "en" })
  assert.equal(result.language, "en")
  assert.equal(result.text, " Hola mundo")
})

test("user spelling applies only to entire names without retiming or inserting words", () => {
  const parts = [
    " La",
    " estación",
    " espacial",
    " internacional.",
    " node",
    ".js",
    " y",
    " c++",
    ",",
    " reactivo",
    " y",
    " react.",
  ]
  const words = parts.map((text, i) => ({ text, timestamp: [i, i + 1] }))
  const vocabulary = "Estación, Estación Espacial Internacional, Node.js, C++, React, HTML"
  const result = matchTermCase(vocabulary, parts.join(""), words)
  assert.equal(result, " La Estación Espacial Internacional. Node.js y C++, reactivo y React.")
  assert.equal(words.map((w) => w.text).join(""), result)
  words.forEach((word, i) => {
    assert.equal(word.text.length, parts[i].length)
    assert.deepEqual(word.timestamp, [i, i + 1])
  })
  assert.equal(matchTermCase("Node.js", "nodeXjs", []), "nodeXjs")
  assert.equal(matchTermCase("AI", "said ai", []), "said AI")
  assert.equal(matchTermCase("react", "React.", []), "React.")
})
