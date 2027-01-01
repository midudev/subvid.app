import assert from "node:assert/strict"
import test from "node:test"
import { Tensor, WhisperForConditionalGeneration } from "@huggingface/transformers"
import { alignWords, packAttention, restoreAttention } from "../src/scripts/asr/alignment.ts"
import { windowFeatures } from "../src/scripts/asr/features.ts"
import { whisperFixture } from "./fixtures/whisper.mjs"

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
