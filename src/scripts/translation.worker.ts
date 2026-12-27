// Dedicated Web Worker that hosts local transformers.js translation pipelines.
// It is created lazily so Whisper can be ready at startup without also loading
// translation models into the same worker.
//
// Protocol (main -> worker):
//   -> { id, type: "ensure-translation", payload: { backend, model, webgpu, requireWebGPU, forceWasm?, dtype? } }
//   -> { id, type: "translate", payload: { backend, texts, src?, tgt? } }
//   <- { type: "progress", key, payload }   // streamed model-download progress
//   <- { id, type: "done", result? }         // request finished
//   <- { id, type: "error", error, gpuFailed } // request failed

import { pipeline } from "@huggingface/transformers"
import { workerDevice, modelProgress, type Device } from "./transformersRuntime.ts"

let translator: Awaited<ReturnType<typeof createTranslator>> | null = null
let translatorModel = ""
let translatorBackend: "marian" | "nllb" | "" = ""
let translatorDevice: Device = "wasm"
let loading: Promise<void> = Promise.resolve()

const post = (msg: unknown) => self.postMessage(msg)

// A failed WebGPU attempt leaves ONNX Runtime unable to start WASM in this
// worker, so WebGPU is only tried when an adapter exists, and a failure is
// reported as `gpuFailed` for the client to retry in a fresh WASM worker.
async function createTranslator(
  backend: "marian" | "nllb",
  model: string,
  preferWebGPU: boolean,
  requireWebGPU: boolean,
  dtypeOverride?: "fp16" | "fp32" | "q8",
) {
  translatorDevice = await workerDevice(preferWebGPU)
  const useWebGPU = translatorDevice === "webgpu"
  if (!useWebGPU && requireWebGPU) throw new Error(`WebGPU is required for ${backend} translation`)

  const dtype = dtypeOverride ?? (useWebGPU ? "fp16" : "q8")
  console.info(`[translate] loading ${backend} on ${useWebGPU ? "WebGPU" : "WASM"} (${dtype})`)
  return pipeline("translation", model, {
    progress_callback: modelProgress("translation"),
    device: translatorDevice,
    dtype,
  })
}

async function ensureTranslator(
  backend: "marian" | "nllb",
  model: string,
  preferWebGPU: boolean,
  requireWebGPU: boolean,
  dtypeOverride?: "fp16" | "fp32" | "q8",
) {
  if (translator && translatorBackend === backend && translatorModel === model) return
  // Release the previous pair before allocating another model.
  await translator?.dispose()
  translator = null
  translator = await createTranslator(backend, model, preferWebGPU, requireWebGPU, dtypeOverride)
  translatorBackend = backend
  translatorModel = model
}

async function runTranslation(payload: {
  texts: string[]
  src?: string
  tgt?: string
  generation?: Record<string, unknown>
}) {
  if (!translator) throw new Error("Translation model is not loaded")
  const options =
    payload.src && payload.tgt
      ? {
          src_lang: payload.src,
          tgt_lang: payload.tgt,
          ...(payload.generation || {}),
        }
      : payload.generation || undefined
  return options ? translator(payload.texts, options) : translator(payload.texts)
}

self.onmessage = async (event: MessageEvent) => {
  const { id, type, payload } = event.data || {}
  try {
    if (type === "ensure-translation") {
      loading = ensureTranslator(
        payload.backend || "nllb",
        payload.model,
        !!payload.webgpu && !payload.forceWasm,
        !!payload.requireWebGPU,
        payload.dtype,
      )
      await loading
      post({ id, type: "done", result: { device: translatorDevice } })
    } else if (type === "translate") {
      await loading
      post({ id, type: "done", result: await runTranslation(payload) })
    } else {
      post({ id, type: "error", error: `Unknown message type: ${type}` })
    }
  } catch (err) {
    post({
      id,
      type: "error",
      error: err instanceof Error ? err.message : String(err),
      gpuFailed: translatorDevice === "webgpu",
    })
  }
}
