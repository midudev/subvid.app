import type { TranscriptionProgress } from "./asr/whisper.ts"

type WorkerTarget = "asr" | "translation"

type TranscriptionOptions = {
  onProgress?: (progress: TranscriptionProgress) => void
  signal?: AbortSignal
}

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  target: WorkerTarget
  type: string
  // Kept only when nothing was transferred, so the request can be re-sent.
  payload?: unknown
  resendable: boolean
  onProgress?: TranscriptionOptions["onProgress"]
}

type TransformersClientOptions = {
  onProgress?: (key: string, payload: unknown) => void
}

// Thrown for requests that failed on WebGPU and couldn't be re-sent (their
// buffers were transferred). The worker has already been restarted on WASM,
// so callers just need to send the request again.
export class RetryOnCpuError extends Error {
  readonly retryOnCpu = true
  audio?: Float32Array
}

// A WebGPU job that stops reporting progress for this long is treated as a
// stalled GPU and retried on WASM (chunks normally report every few seconds).
const GPU_STALL_MS = 60_000

const ENSURE_TYPES: Record<WorkerTarget, string> = {
  asr: "ensure-asr",
  translation: "ensure-translation",
}

function spawnWorker(target: WorkerTarget) {
  return target === "asr"
    ? new Worker(new URL("./transcriber.worker.ts", import.meta.url), {
        type: "module",
      })
    : new Worker(new URL("./translation.worker.ts", import.meta.url), {
        type: "module",
      })
}

export function createTransformersClient(options: TransformersClientOptions = {}) {
  // Workers are spawned on first use: each one loads ~550 KB of
  // transformers.js + ONNX Runtime that page visitors may never need.
  const workers: Partial<Record<WorkerTarget, Worker>> = {}
  // Once WebGPU fails inside ONNX Runtime, that worker can't fall back to
  // WASM anymore, so it's replaced by a fresh worker pinned to WASM.
  const forceWasm: Record<WorkerTarget, boolean> = {
    asr: false,
    translation: false,
  }
  const lastEnsure: Partial<Record<WorkerTarget, unknown>> = {}
  const devices: Partial<Record<WorkerTarget, string>> = {}
  const stallTimers: Partial<Record<WorkerTarget, ReturnType<typeof setTimeout>>> = {}
  const pending = new Map<number, PendingRequest>()
  let reqId = 0

  function targetFor(type: string): WorkerTarget {
    if (type === "ensure-asr" || type === "transcribe") return "asr"
    if (type === "ensure-translation" || type === "translate") return "translation"
    throw new Error(`Unknown transformers call type: ${type}`)
  }

  function getWorker(target: WorkerTarget, type: string) {
    let worker = workers[target]
    if (!worker) {
      worker = spawnWorker(target)
      wireWorker(worker, target)
      workers[target] = worker
      // Reload once, unless the request being retried is itself the load.
      if (type !== ENSURE_TYPES[target] && lastEnsure[target])
        send(ENSURE_TYPES[target], lastEnsure[target]).catch(() => {})
    }
    return worker
  }

  function hasPendingJob(target: WorkerTarget) {
    for (const request of pending.values())
      if (request.target === target && request.type !== ENSURE_TYPES[target]) return true
    return false
  }

  // (Re)starts the stall timer while a WebGPU job is in flight.
  function watchForStall(target: WorkerTarget) {
    clearTimeout(stallTimers[target])
    if (devices[target] !== "webgpu" || !hasPendingJob(target)) return
    stallTimers[target] = setTimeout(() => {
      if (!hasPendingJob(target)) return
      console.warn(`[transformers] ${target}: WebGPU stalled, using WASM`)
      restartOnCpu(target)
    }, GPU_STALL_MS)
  }

  function restartOnCpu(target: WorkerTarget, failedId?: number, audio?: Float32Array) {
    clearTimeout(stallTimers[target])
    delete devices[target]
    workers[target]?.terminate()
    delete workers[target]
    forceWasm[target] = true
    const inFlight = [...pending].filter(([, request]) => request.target === target)
    for (const [id, request] of inFlight) {
      pending.delete(id)
      if (request.resendable) {
        send(request.type, request.payload).then(request.resolve, request.reject)
      } else {
        const error = new RetryOnCpuError("WebGPU failed, retry on CPU")
        if (id === failedId) error.audio = audio
        request.reject(error)
      }
    }
  }

  function wireWorker(worker: Worker, target: WorkerTarget) {
    worker.onmessage = (event) => {
      const { id, type } = event.data || {}
      if (workers[target] !== worker) return
      watchForStall(target)
      if (type === "progress") {
        options.onProgress?.(event.data.key, event.data.payload)
        return
      }
      const request = pending.get(id)
      if (!request || request.target !== target) return
      if (type === "chunk") {
        request.onProgress?.(event.data.progress)
        return
      }
      if (type === "error" && event.data.gpuFailed && !forceWasm[target]) {
        console.warn(`[transformers] ${target}: WebGPU failed, using WASM`, event.data.error)
        restartOnCpu(target, id, event.data.audio)
        return
      }
      pending.delete(id)
      if (request.type === ENSURE_TYPES[target] && event.data.result?.device)
        devices[target] = event.data.result.device
      if (type === "error")
        request.reject(
          Object.assign(new Error(event.data.error), {
            audio: event.data.audio,
          }),
        )
      else request.resolve(event.data.result)
      watchForStall(target)
    }

    worker.onerror = (event) => {
      if (workers[target] !== worker) return
      clearTimeout(stallTimers[target])
      delete devices[target]
      for (const [id, request] of pending) {
        if (request.target !== target) continue
        pending.delete(id)
        request.reject(event.error || new Error(event.message))
      }
      delete workers[target]
    }
  }

  function send(
    type: string,
    payload?: unknown,
    transfer: Transferable[] = [],
    { onProgress, signal }: TranscriptionOptions = {},
  ) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const target = targetFor(type)
    if (type === ENSURE_TYPES[target]) lastEnsure[target] = payload
    const message = forceWasm[target] ? { ...(payload as object), forceWasm: true } : payload
    const worker = getWorker(target, type)
    const id = ++reqId
    const resendable = transfer.length === 0
    const cancel = () => {
      const request = pending.get(id)
      if (!request) return
      request.onProgress = undefined
      worker.postMessage({ id, type: "cancel" })
    }
    return new Promise((resolve, reject) => {
      pending.set(id, {
        resolve,
        reject,
        target,
        type,
        payload: resendable ? payload : undefined,
        resendable,
        onProgress,
      })
      try {
        worker.postMessage({ id, type, payload: message }, transfer)
        signal?.addEventListener("abort", cancel, { once: true })
        watchForStall(target)
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
    }).finally(() => signal?.removeEventListener("abort", cancel))
  }

  return { call: send }
}
