import {
  Tensor,
  type WhisperForConditionalGeneration,
  type WhisperFeatureExtractor,
  type WhisperTokenizer,
} from "@huggingface/transformers"
import { LANGS } from "../languages.ts"
import { alignWords, packAttention, restoreAttention } from "./alignment.ts"
import { matchTermCase } from "./vocabulary.ts"
import { windowFeatures } from "./features.ts"
import { type AudioWindow, isTokenLoop, planWindows, retryWindow, SAMPLE_RATE } from "./windows.ts"

export type Recognizer = {
  model: WhisperForConditionalGeneration
  processor: WhisperFeatureExtractor
  tokenizer: WhisperTokenizer
}

type Word = { text: string; timestamp: (number | null)[] }
type Tokens = Parameters<WhisperTokenizer["_decode_asr"]>[0][number]
type Generation = { sequences: Tensor; token_timestamps: Tensor }

export type TranscriptionProgress = {
  language: string
  completed: number
  total: number
  preview?: string
  fraction?: number
}

type Options = {
  language?: string
  vocabulary?: string
  onProgress?: (progress: TranscriptionProgress) => void
  signal?: AbortSignal
}

// A timestamp is evidence of audio covered, not a prediction based on a
// timer. Keep partial text separate from the final overlap-aware decoding.
function progressStream(
  tokenizer: WhisperTokenizer,
  duration: number,
  report: ((preview: string, fraction: number) => void) | undefined,
  detectLoop: boolean,
) {
  const timestamp = tokenizer.timestamp_begin
  const tokens: number[] = []
  let prompt = true
  let fraction = 0
  let last = -Infinity
  return {
    looping: false,
    put([ids]: bigint[][]) {
      // generate sends its full decoder prefix before the first sampled ID.
      if (prompt) {
        prompt = false
        return
      }
      const id = Number(ids[0])
      if (id >= timestamp) {
        fraction = Math.max(fraction, Math.min(0.99, ((id - timestamp) * 0.02) / duration))
      } else {
        tokens.push(id)
        if (detectLoop && isTokenLoop(tokens)) this.looping = true
      }
      const now = performance.now()
      if (!report || this.looping || tokens.length < 2 || now - last < 350) return
      last = now
      const preview = tokenizer.decode(tokens, { skip_special_tokens: true })
      report(preview.replace(/\uFFFD+$/, ""), fraction)
    },
    end() {
      prompt = true
      tokens.length = 0
    },
  }
}

// The seek loop copies the first spectrogram and can subsequently shift it.
// Never reuse the first encoding after a seek or for a different mel input.
function sameFeatures(a: Tensor, b: Tensor) {
  if (a === b) return true
  if (a.type !== b.type || a.dims.join() !== b.dims.join()) return false
  const x = a.data as Float32Array
  const y = b.data as Float32Array
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false
  return true
}

async function detectLanguage(model: Recognizer["model"], features: Tensor) {
  const config = model._prepare_generation_config(null, {})
  if (!config.lang_to_id) return { language: "en" }

  const { encoder_outputs } = (await model._prepare_encoder_decoder_kwargs_for_generation({
    inputs_tensor: features,
    model_inputs: { input_features: features },
    model_input_name: "input_features",
    generation_config: config,
  })) as { encoder_outputs: Tensor }

  // Whisper identifies the language with one decoder step. Restrict it to
  // languages the editor supports, just as for manual selection.
  const decoder_input_ids = new Tensor("int64", [BigInt(config.decoder_start_token_id!)], [1, 1])
  try {
    const outputs: Record<string, Tensor> = await model.forward({
      encoder_outputs,
      decoder_input_ids,
    })
    try {
      const scores = outputs.logits.to("float32").data as Float32Array
      let language = "en"
      let best = -Infinity
      for (const code of Object.keys(LANGS)) {
        const score = scores[config.lang_to_id[`<|${code}|>`]]
        if (score > best) {
          best = score
          language = code
        }
      }
      return { language, encoded: encoder_outputs }
    } finally {
      for (const tensor of Object.values(outputs)) tensor.dispose()
    }
  } catch (error) {
    encoder_outputs.dispose()
    throw error
  }
}

// Transformers.js 4.3 doesn't consume prompt_ids. Supply Whisper's short
// previous-text prompt before the normal language/task prefix. Never let
// control tokens or timestamps from a user-supplied term into the decoder.
function promptFor({ model, tokenizer }: Recognizer, language: string, vocabulary?: string) {
  if (!vocabulary?.trim()) return
  const start = tokenizer.convert_tokens_to_ids("<|startofprev|>")
  const config = model._prepare_generation_config(null, { language, return_timestamps: true })
  if (!Number.isInteger(start) || !config.eos_token_id) return
  const limit = Array.isArray(config.eos_token_id) ? config.eos_token_id[0] : config.eos_token_id
  // End the previous text as a sentence so decoding begins a fresh one.
  const terms = vocabulary.trim()
  const context = /[.!?…。！？؟]$/u.test(terms) ? terms : terms + "."
  const ids = tokenizer.encode(" " + context, { add_special_tokens: false })
  if (!ids.length || ids.some((id) => id >= limit)) return
  return [start, ...ids.slice(0, 48), ...model._retrieve_init_tokens(config)]
}

class RepetitionError extends Error {}

// Scope the hooks to this request. A cached model must never retain the
// previous file's audio, prompt, encoder output or cancellation signal.
function decodingModel(
  model: Recognizer["model"],
  stream: ReturnType<typeof progressStream>,
  signal?: AbortSignal,
) {
  const decoder: typeof model = Object.create(model)
  const { median_filter_width = 7 } = model.config as { median_filter_width?: number }
  const heads = model._prepare_generation_config(null, {}).alignment_heads
  decoder._extract_token_timestamps = (...args) => {
    const [outputs] = args
    // The seek loop returns tokens only, discarding the final GPU cache.
    const cache = (outputs as { past_key_values?: { dispose(): Promise<void> } }).past_key_values
    void cache?.dispose()
    const times = median_filter_width === 7 ? alignWords(...args) : null
    if (times) return times
    if (outputs.cross_attentions) restoreAttention(outputs.cross_attentions, args[1])
    return model._extract_token_timestamps(...args)
  }

  // WASM can keep the worker's microtask queue busy for an entire file.
  // Yield occasionally so a cancelled upload doesn't finish decoding first.
  let lastYield = performance.now()
  decoder.forward = async (inputs) => {
    if (signal && performance.now() - lastYield > 200) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      lastYield = performance.now()
    }
    if (signal?.aborted || stream.looping) {
      await inputs.past_key_values?.dispose()
      signal?.throwIfAborted()
      throw new RepetitionError()
    }
    const outputs = await model.forward(inputs)
    if (median_filter_width === 7 && heads?.length) packAttention(outputs, heads)
    return outputs
  }
  return decoder
}

// Follow the pipeline's token/word merging, but prepare only the current
// spectrogram. Keep compact token IDs and times until each clean break.
export async function transcribeAudio(
  recognizer: Recognizer,
  audio: Float32Array,
  peaks: Float32Array,
  { language, vocabulary, onProgress, signal }: Options = {},
) {
  const { model, processor, tokenizer } = recognizer
  const windows = planWindows(audio.length, peaks)
  const chunks: Word[] = []
  const text: string[] = []
  const group: Tokens[] = []
  let offset = 0
  let prompt: number[] | undefined

  let retry: AudioWindow | undefined
  for (let index = 0; index < windows.length;) {
    const window = retry ?? windows[index]
    signal?.throwIfAborted()
    const { start, end, left, right } = window
    const input_features = await windowFeatures(processor, audio.subarray(start, end))
    const streamer = progressStream(
      tokenizer,
      (end - start) / SAMPLE_RATE,
      onProgress &&
        ((preview, fraction) =>
          onProgress({
            language: language!,
            completed: index,
            total: windows.length,
            preview,
            fraction,
          })),
      !retry && !!(left || right || vocabulary),
    )
    const decoder = decodingModel(model, streamer, signal)
    let encoded: Tensor | undefined
    try {
      if (!language) {
        const first = await detectLanguage(model, input_features)
        language = first.language
        encoded = first.encoded
        let firstPass = true
        decoder._prepare_encoder_decoder_kwargs_for_generation = async (args) => {
          const reuse = firstPass && encoded && sameFeatures(input_features, args.inputs_tensor)
          firstPass = false
          if (reuse) return { ...args.model_inputs, encoder_outputs: encoded }
          return model._prepare_encoder_decoder_kwargs_for_generation(args)
        }
      }

      if (index === 0 && !retry) {
        prompt = promptFor(recognizer, language, vocabulary)
        onProgress?.({ language, completed: 0, total: windows.length })
      }
      const result = (await decoder.generate({
        inputs: input_features,
        language,
        streamer,
        return_timestamps: true,
        return_token_timestamps: true,
        num_frames: Math.floor((end - start) / 160),
        ...(!retry && prompt && { decoder_input_ids: prompt }),
      } as unknown as Parameters<typeof model.generate>[0])) as unknown as Generation
      signal?.throwIfAborted()
      const ids = result.sequences.data as BigInt64Array
      const times = result.token_timestamps.data as Float32Array
      const timestamp = tokenizer.timestamp_begin
      const skip = Math.max(
        retry ? 0 : (prompt?.length ?? 0),
        ids.findIndex((id) => Number(id) >= timestamp),
      )
      const tokens = Array.from(ids.subarray(skip))
      if (!left) offset = start / SAMPLE_RATE
      group.push({
        tokens,
        token_timestamps: Array.from(times.subarray(skip), (t) => Math.round(t * 100) / 100),
        stride: [(end - start) / SAMPLE_RATE, left / SAMPLE_RATE, right / SAMPLE_RATE],
      })

      if (!right) {
        const [fullText, words] = tokenizer._decode_asr(group, {
          time_precision: 0.02,
          return_timestamps: "word",
          force_full_sequences: false,
        }) as [string, { chunks: Word[] }]
        text.push(fullText)
        for (const word of words.chunks) {
          if (offset)
            word.timestamp = word.timestamp.map((t) =>
              t == null ? t : Math.round((t + offset) * 100) / 100,
            )
          chunks.push(word)
        }
        group.length = 0
      }

      const preview =
        index < windows.length - 1 && onProgress
          ? tokenizer.decode(
              tokens.filter((t) => Number(t) < timestamp),
              { skip_special_tokens: true },
            )
          : undefined
      onProgress?.({ language, completed: index + 1, total: windows.length, preview })
      retry = undefined
      index++
    } catch (error) {
      if (!(error instanceof RepetitionError) || retry) throw error
      retry = retryWindow(audio, window)
    } finally {
      encoded?.dispose()
      input_features.dispose()
    }
  }
  const transcript = text.join("")
  return {
    text: prompt && vocabulary ? matchTermCase(vocabulary, transcript, chunks) : transcript,
    chunks,
    language: language ?? null,
  }
}
