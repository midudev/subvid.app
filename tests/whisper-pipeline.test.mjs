import assert from "node:assert/strict"
import test from "node:test"
import { AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers"
import { SAMPLE_RATE } from "../src/scripts/asr/windows.ts"
import { transcribeAudio } from "../src/scripts/asr/whisper.ts"
import { computeWaveform } from "../src/scripts/waveform.ts"
import { whisperFixture } from "./fixtures/whisper.mjs"

const peaksFor = (audio) => computeWaveform(audio, SAMPLE_RATE).peaks
const seconds = (n) => SAMPLE_RATE * n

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
