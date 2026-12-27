import { Tensor, type WhisperForConditionalGeneration } from "@huggingface/transformers"

type Align = WhisperForConditionalGeneration["_extract_token_timestamps"]

// generate() keeps every cross-attention tensor until the window ends.
// Keep just the configured heads. Give the library an ordinary dense
// tensor again if it ever needs to run its generic alignment fallback.
class PackedAttention extends Tensor {
  layers: number
  count: number
  constructor(data: Float32Array, dims: number[], layers: number, count: number) {
    super("float32", data, dims)
    this.layers = layers
    this.count = count
  }
}

export function packAttention(outputs: Record<string, Tensor>, heads: number[][]) {
  const keys = Object.keys(outputs).filter((name) => name.startsWith("cross_attentions"))
  if (keys.length < 2) return
  const layers = keys.map((key) => outputs[key])
  const [batch, count, length, width] = layers[0].dims
  if (batch !== 1 || !width || heads.length >= count * layers.length) return
  const size = length * width
  const data = new Float32Array(heads.length * size)
  for (let i = 0; i < heads.length; i++) {
    const [layer, head] = heads[i]
    const tensor = layers[layer]
    if (
      tensor?.type !== "float32" ||
      tensor.location !== "cpu" ||
      head >= count ||
      tensor.dims[1] !== count ||
      tensor.dims[2] !== length ||
      tensor.dims[3] !== width
    )
      return
    const values = tensor.data as Float32Array
    data.set(values.subarray(head * size, (head + 1) * size), i * size)
  }
  outputs[keys[0]] = new PackedAttention(
    data,
    [1, heads.length, length, width],
    layers.length,
    count,
  )
  for (let i = 1; i < keys.length; i++) delete outputs[keys[i]]
}

export function restoreAttention(steps: Tensor[][], heads: number[][]) {
  for (const step of steps) {
    const packed = step[0]
    if (!(packed instanceof PackedAttention)) continue
    const [, , length, width] = packed.dims
    const size = length * width
    for (let layer = 0; layer < packed.layers; layer++) {
      step[layer] = new Tensor("float32", new Float32Array(packed.count * size), [
        1,
        packed.count,
        length,
        width,
      ])
    }
    const data = packed.data as Float32Array
    heads.forEach(([layer, head], i) => {
      const values = step[layer].data as Float32Array
      values.set(data.subarray(i * size, (i + 1) * size), head * size)
    })
  }
}

// Same DTW costs and tie breaking as Transformers.js. Traceback only needs
// one byte per cell. Keep a single row of costs, not two boxed JS matrices.
function jumpTimes(
  matrix: Float32Array,
  frames: number,
  heads: number,
  precision: number,
  prefix: number,
) {
  const tokens = matrix.length / frames
  const costs = new Float64Array(frames + 1).fill(Infinity)
  const trace = new Uint8Array(matrix.length)
  costs[0] = 0
  for (let i = 0; i < tokens; i++) {
    let diagonal = costs[0]
    costs[0] = Infinity
    for (let j = 0; j < frames; j++) {
      const up = costs[j + 1]
      const left = costs[j]
      const k = i * frames + j
      const step = diagonal < up && diagonal < left ? 0 : up < diagonal && up < left ? 1 : 2
      trace[k] = step
      costs[j + 1] =
        (step === 0 ? diagonal : step === 1 ? up : left) - Math.fround(matrix[k] / heads)
      diagonal = up
    }
  }

  const times = new Float32Array(prefix + tokens + 1)
  let frame = frames - 1
  for (let i = tokens - 1; i >= 0; i--) {
    while (frame >= 0 && trace[i * frames + frame] === 2) frame--
    times[prefix + i] = frame * precision
    if (frame >= 0 && trace[i * frames + frame] === 0) frame--
  }
  times[times.length - 1] = times[times.length - 2]
  return times
}

// Whisper Base, batch size 1. Read just the alignment heads, without first
// concatenating every decoder layer. Float32 accumulators are intentional:
// rounding after every addition matches the library's tensor reductions.
export function alignWords(
  { cross_attentions: steps, sequences }: Parameters<Align>[0],
  heads: number[][],
  frames = 0,
  precision = 0.02,
  prefix = 0,
) {
  const tokens = sequences.dims[1] - prefix - 1
  if (sequences.dims[0] !== 1 || !steps?.length || !heads.length || tokens <= 0 || frames < 4)
    return null

  const matrix = new Float32Array(tokens * frames)
  const mean = new Float32Array(frames)
  const variance = new Float32Array(frames)
  const row = new Float32Array(frames + 6)
  const buffer = new Float32Array(7)
  const rows: Float32Array[] = []

  for (const [index, [layer, selected]] of heads.entries()) {
    rows.length = 0
    mean.fill(0)
    variance.fill(0)
    for (const step of steps) {
      const packed = step[0] instanceof PackedAttention
      const head = packed ? index : selected
      const tensor = packed ? step[0] : step[layer]
      if (!tensor || tensor.type !== "float32" || tensor.location !== "cpu") return null
      const [batch, count, length, width] = tensor.dims
      if (batch !== 1 || head >= count || width < frames) return null
      const data = tensor.data as Float32Array
      for (let i = 0; i < length; i++) {
        const offset = (head * length + i) * width
        rows.push(data.subarray(offset, offset + frames))
      }
    }
    if (rows.length !== tokens + prefix) return null
    for (const values of rows) for (let j = 0; j < frames; j++) mean[j] += values[j]
    for (let j = 0; j < frames; j++) mean[j] /= rows.length
    for (const values of rows)
      for (let j = 0; j < frames; j++) variance[j] += (values[j] - mean[j]) ** 2
    for (let j = 0; j < frames; j++) variance[j] = Math.sqrt(variance[j] / rows.length)

    const flat = variance.includes(0)

    // Prefix tokens contribute to normalization but never to the DTW path.
    for (let i = 0; i < tokens; i++) {
      const values = rows[prefix + i]
      for (let j = 0; j < frames; j++) row[j + 3] = (values[j] - mean[j]) / variance[j]
      // Reflect the three samples at either edge for the 7-frame median.
      for (let j = 0; j < 3; j++) {
        row[j] = row[6 - j]
        row[frames + 3 + j] = row[frames + 1 - j]
      }
      for (let j = 0; j < frames; j++) {
        // Slide the sorted window by replacing just the outgoing sample.
        // Flat columns can produce NaN and need TypedArray's sort order.
        if (j === 0 || flat) {
          for (let k = 0; k < 7; k++) buffer[k] = row[j + k]
          buffer.sort()
        } else {
          const value = row[j + 6]
          let k = 0
          while (k < 6 && buffer[k] !== row[j - 1]) k++
          while (k > 0 && value < buffer[k - 1]) {
            buffer[k] = buffer[k - 1]
            k--
          }
          while (k < 6 && value > buffer[k + 1]) {
            buffer[k] = buffer[k + 1]
            k++
          }
          buffer[k] = value
        }
        matrix[i * frames + j] += buffer[3]
      }
    }
  }

  const times = jumpTimes(matrix, frames, heads.length, precision, prefix)
  return new Tensor("float32", times, sequences.dims)
}
