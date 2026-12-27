import assert from "node:assert/strict"
import test from "node:test"
import { AudioSample } from "mediabunny"
import { canEncodeNativeAac } from "../src/scripts/media/aac.ts"
import { SpeechPcm } from "../src/scripts/media/pcm.ts"

function append(pcm, data, sampleRate, timestamp = 0, numberOfChannels = 1) {
  const sample = new AudioSample({ data, format: "f32", sampleRate, timestamp, numberOfChannels })
  try {
    pcm.append(sample)
  } finally {
    sample.close()
  }
}

function convert(data, rate) {
  const pcm = new SpeechPcm(0)
  append(pcm, data, rate)
  return pcm.finish()
}

test("the first nonzero packet can start Whisper without discarding quiet speech", () => {
  const pcm = new SpeechPcm(1)
  append(pcm, new Float32Array(48000), 48000)
  assert.equal(pcm.hasSignal(), false)
  append(pcm, new Float32Array(240).fill(1e-10), 48000, 1)
  assert.equal(pcm.hasSignal(), true)
  assert.equal(pcm.hasSignal(), true)
  assert.equal(pcm.finish().length, 16080)
  const empty = new SpeechPcm(0)
  append(empty, new Float32Array(2048), 44100)
  empty.finish()
  assert.equal(empty.hasSignal(), false)
})

test("speech PCM preserves late starts, gaps, negative pre-roll and sample-rate changes", () => {
  const pcm = new SpeechPcm(0)
  append(pcm, Float32Array.of(0.1, 0.2, 0.3), 16000, -2 / 16000)
  append(pcm, new Float32Array(4800).fill(0.5), 48000, 0.22)
  append(pcm, new Float32Array(1600).fill(-0.25), 16000, 1.5)
  const result = pcm.finish()
  assert.equal(result.length, 25600)
  assert.equal(result[0], Math.fround(0.3))
  assert.ok(result.subarray(1, 3520).every((v) => v === 0))
  assert.ok(Math.abs(result[3600] - 0.5) < 1e-6)
  assert.ok(result.subarray(5120, 24000).every((v) => v === 0))
  assert.ok(result.subarray(24000).every((v) => v === -0.25))
})

test("resampling matches a single pass across arbitrary packets and millisecond clocks", () => {
  for (const rate of [8000, 16000, 22050, 44100, 48000, 96000]) {
    const data = Float32Array.from({ length: rate + 5 }, (_, i) => Math.sin(i / 9))
    const pcm = new SpeechPcm(0)
    for (let i = 0, n = 1; i < data.length; n = ((n * 43) % 1024) + 1) {
      append(pcm, data.subarray(i, i + n), rate, Math.round((i * 1000) / rate) / 1000)
      i += n
    }
    const audio = pcm.finish()
    assert.equal(audio.length, Math.round((data.length * 16000) / rate))
    assert.ok(audio.every(Number.isFinite))
    assert.deepEqual(audio, convert(data, rate))
    assert.ok(convert(data.slice(0, 2), rate).every(Number.isFinite))
  }
})

test("the speech filter is centered, preserves voice frequencies and attenuates aliasing", () => {
  for (const rate of [44100, 48000]) {
    const impulse = new Float32Array(rate)
    impulse[rate / 4] = 1
    const filtered = convert(impulse, rate)
    assert.equal(filtered.indexOf(Math.max(...filtered)), 4000)
    const rms = (frequency) => {
      const data = Float32Array.from({ length: rate }, (_, i) =>
        Math.sin((2 * Math.PI * frequency * i) / rate),
      )
      const audio = convert(data, rate).subarray(64, -64)
      return Math.sqrt(audio.reduce((sum, v) => sum + v * v, 0) / audio.length)
    }
    assert.ok(Math.abs(rms(1000) - Math.SQRT1_2) < 0.001)
    assert.ok(rms(12000) < 0.001)
  }
})

test("mono downmix averages stereo, retains surround dialogue and excludes LFE", () => {
  const stereo = new SpeechPcm(1)
  append(stereo, Float32Array.of(0.25, 0.75, -1, 1), 16000, 0, 2)
  assert.deepEqual(stereo.finish(), Float32Array.of(0.5, 0))
  const surround = new SpeechPcm(1)
  append(surround, Float32Array.of(0, 0, 1, -1, 0, 0), 16000, 0, 6)
  assert.deepEqual(surround.finish(), Float32Array.of(0.2))
})

test("native AAC must encode a real frame, not just advertise support", async (t) => {
  const original = { AudioEncoder: globalThis.AudioEncoder, AudioData: globalThis.AudioData }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value) globalThis[key] = value
      else delete globalThis[key]
    }
  })
  let released = 0
  let working = false
  globalThis.AudioData = class {
    close() {
      released++
    }
  }
  globalThis.AudioEncoder = class {
    static isConfigSupported = async () => ({ supported: true })
    constructor({ output }) {
      this.output = output
    }
    configure() {}
    encode() {}
    async flush() {
      if (!working) throw new Error("Encoding failed")
      this.output({ byteLength: 10 })
    }
    close() {
      released++
    }
  }
  assert.equal(await canEncodeNativeAac(2, 48000), false)
  working = true
  assert.equal(await canEncodeNativeAac(2, 48000), true)
  assert.equal(released, 4)
})
