import {
  Tensor,
  WhisperForConditionalGeneration,
  WhisperFeatureExtractor,
  WhisperTokenizer,
  PretrainedConfig,
} from "@huggingface/transformers"

// Run the real Whisper tokenizer, feature extractor, seek loop and generation code
// offline. Only the two ONNX sessions are deterministic stand-ins for weights.
const specials = [
  "<|endoftext|>",
  "<|startoftranscript|>",
  "<|es|>",
  "<|en|>",
  "<|transcribe|>",
  "<|startofprev|>",
  "<|notimestamps|>",
]
const vocab = ["[UNK]", "ĠHola", "Ġmundo", "ĠReact", "ĠVite", "!", ",", "Ġtest", ...specials]
const tokenizerJSON = {
  post_processor: null,
  normalizer: null,
  model: {
    type: "WordLevel",
    vocab: Object.fromEntries(vocab.map((word, i) => [word, i])),
    unk_token: "[UNK]",
  },
  added_tokens: specials.map((content, i) => ({
    content,
    id: i + 8,
    special: true,
    normalized: false,
    lstrip: false,
    rstrip: false,
    single_word: false,
  })),
  pre_tokenizer: {
    type: "ByteLevel",
    add_prefix_space: false,
    trim_offsets: true,
    use_regex: true,
  },
  decoder: { type: "ByteLevel", add_prefix_space: false, trim_offsets: true, use_regex: true },
}
const tokenizerConfig = {
  tokenizer_class: "WhisperTokenizer",
  eos_token: specials[0],
  bos_token: specials[0],
  pad_token: specials[0],
  unk_token: "[UNK]",
}
const config = {
  model_type: "whisper",
  architectures: ["WhisperForConditionalGeneration"],
  is_encoder_decoder: true,
  d_model: 4,
  encoder_layers: 1,
  decoder_layers: 1,
  encoder_attention_heads: 1,
  decoder_attention_heads: 1,
  max_source_positions: 1500,
  max_target_positions: 448,
  vocab_size: 1516,
  median_filter_width: 7,
}
const generation_config = {
  decoder_start_token_id: 9,
  eos_token_id: 8,
  pad_token_id: 8,
  bos_token_id: 8,
  is_multilingual: true,
  lang_to_id: { "<|es|>": 10, "<|en|>": 11 },
  task_to_id: { transcribe: 12 },
  no_timestamps_token_id: 14,
  alignment_heads: [[0, 0]],
  max_length: 90,
}
const preprocessing = {
  feature_extractor_type: "WhisperFeatureExtractor",
  processor_class: "WhisperProcessor",
  n_fft: 400,
  feature_size: 80,
  hop_length: 160,
  n_samples: 480000,
  sampling_rate: 16000,
  nb_max_frames: 3000,
  chunk_length: 30,
}

export function whisperFixture({ seek = false, loop = false } = {}) {
  let encodes = 0
  let step = 0
  const events = []
  const tokenizer = new WhisperTokenizer(tokenizerJSON, tokenizerConfig)
  const extractor = new WhisperFeatureExtractor(preprocessing)
  const processor = Object.assign(extractor, { feature_extractor: extractor })
  const extract = extractor._call.bind(extractor)
  processor._call = (...args) => {
    events.push("mel")
    return extract(...args)
  }
  const model = new WhisperForConditionalGeneration(
    new PretrainedConfig(config),
    {
      model: {
        inputNames: ["input_features"],
        run({ input_features }) {
          encodes++
          events.push("encode")
          return { last_hidden_state: new Tensor("float32", [input_features.data[0]], [1, 1, 1]) }
        },
      },
      decoder_model_merged: {
        inputNames: ["input_ids", "encoder_hidden_states"],
        inputMetadata: [],
        run({ input_ids }) {
          const ids = Array.from(input_ids.data, Number)
          events.push(ids)
          // The first seek can end on an unfinished segment, forcing a
          // second pass over shifted mel data in the same window.
          const next =
            ids[0] === 9 && ids.length === 1
              ? 10
              : loop && encodes === 1 && ids.at(-1) === 1
                ? 1
                : seek && encodes === 1
                  ? [15, 1, 2, 115, 115, 1, 2, 8][step++]
                  : ({ 12: 15, 15: 1, 1: 2, 2: 115, 115: 8 }[ids.at(-1)] ?? 8)
          const logits = new Float32Array(1516).fill(-100)
          logits[next] = 100
          const attention = new Float32Array(1500 * ids.length)
          for (let i = 0; i < attention.length; i++)
            attention[i] = Math.exp(
              -(((i % 1500) - [15, 1, 2, 115, 8].indexOf(next) * 50) ** 2) / 2500,
            )
          return {
            logits: new Tensor("float32", logits, [1, 1, 1516]),
            "cross_attentions.0": new Tensor("float32", attention, [1, 1, ids.length, 1500]),
          }
        },
      },
    },
    { generation_config },
  )
  return { model, tokenizer, processor, events }
}
