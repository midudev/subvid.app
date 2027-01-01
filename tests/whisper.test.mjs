import assert from "node:assert/strict"
import test from "node:test"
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
