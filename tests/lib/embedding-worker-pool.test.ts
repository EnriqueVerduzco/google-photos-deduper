import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { acceptFakeModel } from "../helpers/model-digest"

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal("navigator", { hardwareConcurrency: 1 })
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => path } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const load = () => import("../../lib/embedding-worker-pool")

function stubWorker() {
  const terminate = vi.fn()
  vi.stubGlobal(
    "Worker",
    class {
      onmessage: any
      terminate = terminate
      postMessage(message: any) {
        if (message.type === "init")
          queueMicrotask(() => this.onmessage({ data: { type: "ready" } }))
      }
    }
  )
  return terminate
}

it("verifies the model checksum only when one is configured", async () => {
  const { verifyModel } = await load()
  const buffer = new TextEncoder().encode("abc").buffer as ArrayBuffer
  const sha =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  await expect(verifyModel(buffer, sha)).resolves.toBeUndefined()
  await expect(verifyModel(buffer, "0".repeat(64))).rejects.toThrow("mismatch")
  await expect(verifyModel(buffer, "")).resolves.toBeUndefined()
})

it("refuses to start with a model that does not match the pinned checksum", async () => {
  stubWorker()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(4)
    }))
  )
  const { EmbeddingWorkerPool } = await load()
  const pool = EmbeddingWorkerPool.acquire(1)
  await expect((pool as any).ready).rejects.toThrow("mismatch")
})

it("rejects and disposes the pool when an embed batch hangs", async () => {
  acceptFakeModel()
  vi.useFakeTimers()
  const terminate = stubWorker()
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(4)
    }))
  )
  const { EmbeddingWorkerPool } = await load()
  const result = expect(
    EmbeddingWorkerPool.acquire(1).embed([{ localIdx: 0, blob: new Blob() }])
  ).rejects.toThrow("timed out")
  await vi.advanceTimersByTimeAsync(120_000)
  await result
  expect(terminate).toHaveBeenCalled()
})

it("lets a slow but progressing model download finish, and fails a stalled one", async () => {
  acceptFakeModel()
  vi.useFakeTimers()
  stubWorker()
  let chunks = 4
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => ({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          init.signal!.addEventListener("abort", () =>
            controller.error(init.signal!.reason)
          )
          const send = () => {
            if (!chunks--) return controller.close()
            controller.enqueue(new Uint8Array(1))
            setTimeout(send, 20_000)
          }
          setTimeout(send, 20_000)
        }
      })
    }))
  )
  const { EmbeddingWorkerPool, disposeEmbeddingWorkers } = await load()
  const pool = EmbeddingWorkerPool.acquire(1)
  const ready = (pool as any).ready as Promise<void>
  await vi.advanceTimersByTimeAsync(100_000)
  await expect(ready).resolves.toBeUndefined()
  disposeEmbeddingWorkers()

  vi.resetModules()
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal!.addEventListener("abort", () =>
            reject(init.signal!.reason)
          )
        )
    )
  )
  const fresh = (await load()).EmbeddingWorkerPool.acquire(1)
  const stalled = expect((fresh as any).ready).rejects.toThrow("timed out")
  await vi.advanceTimersByTimeAsync(30_000)
  await stalled
})
