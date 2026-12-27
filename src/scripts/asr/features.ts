import { Tensor, type WhisperFeatureExtractor } from "@huggingface/transformers"

// Whisper always encodes 30 s. For shorter windows, stop computing FFTs once
// the centered 400-sample frame lies entirely inside the zero padding. The
// last frame then contains the exact normalized silence value for this clip.
export async function windowFeatures(extractor: WhisperFeatureExtractor, samples: Float32Array) {
  const frames = Math.ceil(samples.length / 160) + 4
  if (
    extractor.config.n_fft !== 400 ||
    extractor.config.hop_length !== 160 ||
    extractor.config.nb_max_frames !== 3000 ||
    frames >= 3000
  )
    return (await extractor(samples)).input_features

  const { input_features } = await extractor(samples, { max_length: frames * 160 })
  const [, bands, length] = input_features.dims
  const data = input_features.data as Float32Array
  const padded = new Float32Array(bands * 3000).fill(data[data.length - 1])
  for (let band = 0; band < bands; band++)
    padded.set(data.subarray(band * length, (band + 1) * length), band * 3000)
  input_features.dispose()
  return new Tensor("float32", padded, [1, bands, 3000])
}
