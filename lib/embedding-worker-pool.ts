const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_large/float32/1/mobilenet_v3_large.tflite"
/** Part of the embedding cache key: change it whenever MODEL_URL changes. */
export const EMBEDDING_MODEL_ID = "mobilenet_v3_large-float32-1"
/** Hex SHA-256 of the file at MODEL_URL: change it whenever MODEL_URL changes. */
const EXPECTED_MODEL_SHA256: string =
  "11af3c560dfeed7737cb4c03c23bf52a8403020784192d4dea0b74862a12828d"
/** A download fails only after this long without receiving anything. */
const MODEL_STALL_TIMEOUT_MS = 30_000
const EMBED_BATCH_TIMEOUT_MS = 120_000

export async function verifyModel(
  buffer: ArrayBuffer,
  expected: string = EXPECTED_MODEL_SHA256
): Promise<void> {
  if (!expected) return
  const digest = await crypto.subtle.digest("SHA-256", buffer)
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
  if (actual !== expected.toLowerCase())
    throw new Error(`Model checksum mismatch: got ${actual}`)
}

export interface EmbeddingInput {
  localIdx: number
  blob: Blob
}
export interface EmbeddingOutput {
  localIdx: number
  embedding: ArrayBuffer
}
interface Slot {
  worker: Worker
  busy: boolean
}
interface Task {
  items: EmbeddingInput[]
  resolve: (rows: EmbeddingOutput[]) => void
  reject: (error: unknown) => void
  timeout?: ReturnType<typeof setTimeout>
}
let model: Promise<ArrayBuffer> | undefined
let warmPool: EmbeddingWorkerPool | undefined

export function disposeEmbeddingWorkers(): void {
  warmPool?.dispose()
}

async function downloadModel(): Promise<ArrayBuffer> {
  const controller = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined
  const restartStallTimer = () => {
    clearTimeout(timeout)
    timeout = setTimeout(
      () => controller.abort(new Error("Model download timed out")),
      MODEL_STALL_TIMEOUT_MS
    )
  }
  try {
    restartStallTimer()
    const response = await fetch(MODEL_URL, { signal: controller.signal })
    if (!response.ok)
      throw new Error(`Failed to download model: HTTP ${response.status}`)
    restartStallTimer()
    if (!response.body) return await response.arrayBuffer()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      restartStallTimer()
      chunks.push(value)
      length += value.byteLength
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes.buffer
  } finally {
    clearTimeout(timeout)
  }
}

function loadModel(): Promise<ArrayBuffer> {
  if (model) return model
  return (model = downloadModel()
    .then(async (buffer) => {
      await verifyModel(buffer)
      return buffer
    })
    .catch((error) => {
      model = undefined
      throw error
    }))
}

export class EmbeddingWorkerPool {
  private slots: Slot[] = []
  private queue: Task[] = []
  private active = new Set<Task>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private ready: Promise<void>
  private rejectClosed!: (error: unknown) => void
  private closed = new Promise<never>((_resolve, reject) => {
    this.rejectClosed = reject
  })
  private initializing = new Set<(error: unknown) => void>()
  private leased = true
  private initialized = false

  private constructor(count: number) {
    this.ready = this.initialize(count).then(() => {
      this.initialized = true
    })
    // A download can fail before the first batch ever awaits initialization.
    void this.ready.catch(() => {})
    void this.closed.catch(() => {})
  }

  static acquire(itemCount: number): EmbeddingWorkerPool {
    const count = Math.max(
      1,
      Math.min(Math.ceil(itemCount / 20), navigator.hardwareConcurrency || 4, 8)
    )
    if (
      warmPool &&
      !warmPool.disposed &&
      !warmPool.leased &&
      warmPool.initialized
    ) {
      clearTimeout(warmPool.idleTimer)
      warmPool.leased = true
      if (warmPool.slots.length > count)
        warmPool.slots.splice(count).forEach((slot) => slot.worker.terminate())
      if (warmPool.slots.length < count) {
        const pool = warmPool
        pool.initialized = false
        pool.ready = pool.initialize(count - pool.slots.length).then(() => {
          pool.initialized = true
        })
        void pool.ready.catch(() => {})
      }
      return warmPool
    }
    if (warmPool && !warmPool.leased) warmPool.dispose()
    return (warmPool = new EmbeddingWorkerPool(count))
  }

  private async initialize(count: number): Promise<void> {
    try {
      const buffer = await loadModel()
      if (this.disposed) throw new DOMException("Aborted", "AbortError")
      const workerUrl = chrome.runtime.getURL("scripts/embedder-worker.js")
      await Promise.all(
        Array.from({ length: count }, async () => {
          const slot: Slot = { worker: new Worker(workerUrl), busy: false }
          this.slots.push(slot)
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(
              () =>
                reject(new Error("Embedding worker initialization timed out")),
              30_000
            )
            const failed = (error: unknown) => {
              clearTimeout(timeout)
              this.initializing.delete(failed)
              reject(error)
            }
            this.initializing.add(failed)
            slot.worker.onmessage = (event) => {
              if (event.data.type === "ready") {
                clearTimeout(timeout)
                this.initializing.delete(failed)
                resolve()
              } else if (event.data.type === "initError")
                failed(new Error(event.data.message))
            }
            slot.worker.onerror = (event) =>
              failed(
                new Error(
                  event.message || "Embedding worker initialization failed"
                )
              )
            const copy = buffer.slice(0)
            slot.worker.postMessage(
              {
                type: "init",
                data: {
                  wasmLoaderUrl: chrome.runtime.getURL(
                    "scripts/vision_wasm_internal.js"
                  ),
                  wasmBinaryUrl: chrome.runtime.getURL(
                    "scripts/vision_wasm_internal.wasm"
                  ),
                  modelBuffer: copy
                }
              },
              [copy]
            )
          })
        })
      )
    } catch (error) {
      this.dispose(error)
      throw error
    }
  }

  async embed(items: EmbeddingInput[]): Promise<EmbeddingOutput[]> {
    await Promise.race([this.ready, this.closed])
    if (this.disposed) throw new DOMException("Aborted", "AbortError")
    return new Promise((resolve, reject) => {
      this.queue.push({ items, resolve, reject })
      this.dispatch()
    })
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (slot.busy || !this.queue.length || this.disposed) continue
      const task = this.queue.shift()!
      this.active.add(task)
      slot.busy = true
      slot.worker.onmessage = (event) => {
        if (event.data.type !== "results") return
        clearTimeout(task.timeout)
        this.active.delete(task)
        slot.busy = false
        task.resolve(event.data.results)
        this.dispatch()
      }
      slot.worker.onerror = (event) =>
        this.dispose(new Error(event.message || "Embedding worker failed"))
      task.timeout = setTimeout(
        () =>
          this.dispose(
            new Error(
              `Embedding a batch of ${task.items.length} images timed out`
            )
          ),
        EMBED_BATCH_TIMEOUT_MS
      )
      try {
        slot.worker.postMessage({ type: "embed", data: { items: task.items } })
      } catch (error) {
        this.dispose(error)
      }
    }
  }

  release(): void {
    this.leased = false
    if (!this.disposed) {
      // Retain only a small warm pool while large matching matrices are live.
      void this.ready
        .then(() => {
          if (!this.leased && !this.disposed)
            this.slots.splice(2).forEach((slot) => slot.worker.terminate())
        })
        .catch(() => {})
      this.idleTimer = setTimeout(() => this.dispose(), 60_000)
    }
  }

  dispose(error: unknown = new DOMException("Aborted", "AbortError")): void {
    if (this.disposed) return
    this.disposed = true
    this.rejectClosed(error)
    for (const reject of this.initializing) reject(error)
    this.initializing.clear()
    clearTimeout(this.idleTimer)
    this.slots.forEach((slot) => slot.worker.terminate())
    for (const task of [...this.queue, ...this.active]) {
      clearTimeout(task.timeout)
      task.reject(error)
    }
    this.queue = []
    this.active.clear()
    if (warmPool === this) warmPool = undefined
  }
}
