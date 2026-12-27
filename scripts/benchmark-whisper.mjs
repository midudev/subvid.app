// bun scripts/benchmark-whisper.mjs [local model directory] [--long]
// Native CPU comparison, excluding model download, audio conversion and warmup.
import { fileURLToPath } from "node:url"
import { pipeline, Tensor } from "@huggingface/transformers"
import { transcribeAudio } from "../src/scripts/asr/whisper.ts"
import { ASR_MODEL, LANGS } from "../src/scripts/languages.ts"
import { computeWaveform } from "../src/scripts/waveform.ts"

const samples = [
  [
    "iss",
    "es",
    "Saludos del espacio y la Estación Espacial Internacional. La tripulación sesenta y ocho le quería desear un feliz día de Acción de Gracias.",
  ],
  [
    "space",
    "en",
    "Thinking about our solar system, let's imagine you could get in a car and drive to Pluto at highway speeds. It would take you about six thousand years to get there.",
  ],
  [
    "orbit",
    "en",
    "The midday sky is as black as night. There is no up and no down. Dropped objects don't fall, and hot air doesn't rise.",
  ],
]
if (Bun.argv.includes("--long")) {
  // Deliberately repeat *real* speech across four overlapping windows. A
  // looping decoder must recover without removing the nine genuine greetings.
  samples.push([
    "long",
    "es",
    (samples[0][2] + " ").repeat(8) + "Saludos del espacio y la Estación Espacial",
  ])
}

function words(text) {
  return (
    text
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/\b6[,. ]?000\b/g, "six thousand")
      .replace(/\b68\b/g, "sesenta y ocho")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
}

function wordErrorRate(reference, text) {
  const expected = words(reference)
  let costs = Array.from({ length: expected.length + 1 }, (_, i) => i)
  for (const word of words(text)) {
    const row = [costs[0] + 1]
    expected.forEach((value, i) => {
      row.push(Math.min(row[i] + 1, costs[i + 1] + 1, costs[i] + Number(word !== value)))
    })
    costs = row
  }
  return ((100 * costs[expected.length]) / expected.length).toFixed(1) + "%"
}

function audioFor(name) {
  const loop = name === "long"
  const file = new URL(`../public/demos/${loop ? "iss" : name}.mp4`, import.meta.url)
  const { exitCode, stdout, stderr } = Bun.spawnSync([
    "ffmpeg",
    "-v",
    "error",
    ...(loop ? ["-stream_loop", "8"] : []),
    "-i",
    fileURLToPath(file),
    ...(loop ? ["-t", "77"] : []),
    "-ar",
    "16000",
    "-ac",
    "1",
    "-f",
    loop ? "s16le" : "f32le",
    "pipe:1",
  ])
  if (exitCode) throw new Error(stderr.toString())
  if (loop) {
    const pcm = new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2)
    return Float32Array.from(pcm, (sample) => sample / 32768)
  }
  return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4)
}

const local = Bun.argv.slice(2).find((arg) => arg !== "--long")
const dtype = Bun.env.WHISPER_DTYPE ?? "q8"
if (dtype !== "q8" && dtype !== "fp32") throw new Error("Use q8 or fp32")
const legacy = await pipeline("automatic-speech-recognition", local ?? ASR_MODEL, {
  dtype,
  device: "cpu",
  local_files_only: !!local,
})
const recognizer = {
  model: legacy.model,
  tokenizer: legacy.tokenizer,
  processor: legacy.processor.feature_extractor,
}
const { model, processor } = recognizer
const median = (ms) => Math.round(ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)])

// The original worker always computed language separately on the first 30 s.
async function baseline(pcm) {
  const config = model.generation_config
  const inputs = await processor(pcm.subarray(0, 30 * 16000))
  const prediction = await model.forward({
    ...inputs,
    decoder_input_ids: new Tensor("int64", [BigInt(config.decoder_start_token_id)], [1, 1]),
  })
  const scores = prediction.logits.to("float32").data
  const [language] = Object.entries(config.lang_to_id)
    .map(([token, id]) => [token.slice(2, -2), scores[id]])
    .filter(([code]) => code in LANGS)
    .sort((a, b) => b[1] - a[1])[0]
  for (const tensor of Object.values(prediction)) tensor.dispose()
  inputs.input_features.dispose()
  const result = await legacy(pcm, {
    language,
    return_timestamps: "word",
    chunk_length_s: 30,
    stride_length_s: 5,
  })
  return { ...result, language }
}

const results = []
try {
  const warmup = audioFor("iss")
  await baseline(warmup)
  await transcribeAudio(recognizer, warmup, computeWaveform(warmup, 16000).peaks)
  for (const [clip, expectedLanguage, reference] of samples) {
    const pcm = audioFor(clip)
    const peaks = computeWaveform(pcm, 16000).peaks
    const before = []
    const after = []
    let original
    let improved
    let matches = true
    const runs = clip === "long" ? 1 : 3
    for (let i = 0; i < runs; i++) {
      const start = performance.now()
      original = await baseline(pcm)
      const split = performance.now()
      improved = await transcribeAudio(recognizer, pcm, peaks)
      before.push(split - start)
      after.push(performance.now() - split)
      matches &&=
        original.language === improved.language &&
        original.text === improved.text &&
        JSON.stringify(original.chunks) === JSON.stringify(improved.chunks)
    }
    results.push({
      clip,
      dtype,
      runs,
      language: improved.language,
      detected: improved.language === expectedLanguage,
      beforeWER: wordErrorRate(reference, original.text),
      afterWER: wordErrorRate(reference, improved.text),
      identicalWordsAndTimes: matches,
      beforeMs: median(before),
      afterMs: median(after),
    })
  }
  console.table(results)
} finally {
  await legacy.dispose()
}
