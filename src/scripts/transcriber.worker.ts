import {
  WhisperFeatureExtractor,
  WhisperForConditionalGeneration,
  WhisperTokenizer,
} from "@huggingface/transformers";
import { speechRunsForAudio } from "./media/speech.ts";
import { computeWaveform } from "./waveform.ts";
import { transcribeAudio, type Recognizer } from "./asr/whisper.ts";
import { SAMPLE_RATE } from "./asr/windows.ts";

import { workerDevice, modelProgress, type Device } from "./transformersRuntime.ts";

// Whisper Base weights: ~110 MB for WebGPU, ~77 MB for WASM.
// q4 is avoided on the CPU: its MatMulNBits weights trigger an ONNX Runtime
// WASM bug ("TransposeDQWeightsForMatMulNBits Missing required scale").
const DTYPES = {
  webgpu: { encoder_model: "fp16", decoder_model_merged: "q4f16" },
  wasm: "q8",
} as const;

let recognizer: Recognizer | null = null;
const jobs = new Map<number, AbortController>();
let recognizerDevice: Device = "wasm";
let loading: Promise<void> | null = null;

const post = (msg: unknown, transfer: Transferable[] = []) =>
  self.postMessage(msg, { transfer });

async function loadRecognizer(name: string, device: Device) {
  const [model, tokenizer, processor] = await Promise.all([
    WhisperForConditionalGeneration.from_pretrained(name, {
      device,
      dtype: DTYPES[device],
      progress_callback: modelProgress("asr"),
    }),
    WhisperTokenizer.from_pretrained(name),
    WhisperFeatureExtractor.from_pretrained(name),
  ]);
  recognizer = { model, tokenizer, processor } as Recognizer;
}

// Requests may arrive while the model is still loading (e.g. right after the
// client restarts this worker), so they all share the same load.
function ensureRecognizer(payload: { model: string; forceWasm?: boolean }) {
  loading ??= (async () => {
    recognizerDevice = await workerDevice(!payload.forceWasm);
    await loadRecognizer(payload.model, recognizerDevice);
  })().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data || {};
  try {
    if (type === "ensure-asr") {
      await ensureRecognizer(payload);
      post({ id, type: "done", result: { device: recognizerDevice } });
    } else if (type === "cancel") {
      jobs.get(id)?.abort();
    } else if (type === "transcribe") {
      const job = new AbortController();
      jobs.set(id, job);
      const { audio, language, vocabulary } = payload;
      try {
        await loading;
        if (!recognizer) throw new Error("Whisper model is not loaded");
        const waveform = computeWaveform(audio, SAMPLE_RATE);
        const output = await transcribeAudio(recognizer, audio, waveform.peaks, {
          language,
          vocabulary,
          signal: job.signal,
          onProgress: (progress) => post({ id, type: "chunk", progress }),
        });
        const runs = output.chunks.length ? speechRunsForAudio(audio, SAMPLE_RATE) : [];
        post({ id, type: "done", result: { output, audio, runs, waveform } }, [
          audio.buffer,
          waveform.peaks.buffer,
        ]);
      } catch (error) {
        // A new language/prompt can reuse the decoded PCM immediately.
        if (!job.signal.aborted) throw error;
        post({ id, type: "done", result: { audio, cancelled: true } }, [audio.buffer]);
      } finally {
        jobs.delete(id);
      }
    } else {
      post({ id, type: "error", error: `Unknown message type: ${type}` });
    }
  } catch (err) {
    // A failed WebGPU attempt leaves ONNX Runtime unable to start WASM in this
    // worker, so the client replaces it with a fresh one pinned to WASM.
    const audio = type === "transcribe" ? payload.audio : undefined;
    post(
      {
        id,
        type: "error",
        error: err instanceof Error ? err.message : String(err),
        gpuFailed: recognizerDevice === "webgpu",
        audio,
      },
      audio?.byteLength ? [audio.buffer] : [],
    );
  }
};
