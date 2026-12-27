import { env, type ProgressInfo } from "@huggingface/transformers"

env.allowLocalModels = false
env.useBrowserCache = true

export type Device = "webgpu" | "wasm"
let device: Promise<Device> | undefined

// Firefox's GPU decoder has stalled on Whisper and is slower than WASM
// on Marian. Require half precision elsewhere to avoid multi-GB fp32 weights.
async function configureDevice(allowGPU: boolean): Promise<Device> {
  if (allowGPU && !/firefox/i.test(navigator.userAgent)) {
    const adapter = await navigator.gpu?.requestAdapter?.().catch(() => null)
    if (adapter?.features.has("shader-f16")) return "webgpu"
  }

  // Both workers can reuse the same cached, lighter WASM runtime.
  const onnx = env.backends.onnx
  const version = onnx?.versions?.web
  if (version && onnx.wasm) {
    const base = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${version}/dist/ort-wasm-simd-threaded`
    onnx.wasm.wasmPaths = { mjs: `${base}.mjs`, wasm: `${base}.wasm` }
  }
  return "wasm"
}

// ONNX initializes once per worker. The client starts a fresh worker on GPU failure.
export function workerDevice(allowGPU: boolean) {
  return (device ??= configureDevice(allowGPU))
}

// The downloads dock handles per-file totals. Skip aggregate metadata and
// avoid cloning a worker message and repainting for each network packet.
export function modelProgress(key: "asr" | "translation") {
  const last = new Map<string, number>()
  return (event: ProgressInfo) => {
    if (event.status !== "progress") return
    const now = performance.now()
    const { file, loaded, total, status } = event
    if (loaded < total && now - (last.get(file) ?? -Infinity) < 80) return
    last.set(file, now)
    self.postMessage({ type: "progress", key, payload: { file, loaded, total, status } })
  }
}
