import { afterEach, describe, expect, it, vi } from "vitest"

import {
  fullDetectDuplicates,
  runCommunityDetectionInWorker,
  smartDetectDuplicates
} from "../../lib/duplicate-detector"
import { prepareEmbeddings } from "../../lib/embedding-pipeline"
import type { GpdMediaItem } from "../../lib/types"

vi.mock("../../lib/embedding-pipeline", () => ({
  prepareEmbeddings: vi.fn(async (items: unknown[]) => ({
    embeddings: [],
    validIndices: [],
    cacheHits: 0,
    fetchThumbnailsMs: 0,
    computeEmbeddingsMs: 0,
    skipped: items.length
  }))
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const item = (mediaKey: string, dedupKey: string, thumb?: string) =>
  ({
    mediaKey,
    dedupKey,
    thumb,
    timestamp: 1000,
    creationTimestamp: 1000
  }) as GpdMediaItem

const library = [
  item("thumbless", "x"),
  item("usable", "x", "https://local/a"),
  item("other", "y", "https://local/b")
]

describe.each([
  ["full", () => fullDetectDuplicates(library, 0.99)],
  ["smart", () => smartDetectDuplicates(library, 0.99)]
])("%s detection", (_, detect) => {
  it("keeps the usable twin of a thumbless item and reports skipped", async () => {
    const result = await detect()
    const passed = vi.mocked(prepareEmbeddings).mock.calls[0][0]
    expect(passed.map((x) => x.mediaKey)).toEqual(["usable", "other"])
    expect(result.skipped).toBe(2)
  })
})

it.each(["detectionError", "messageerror"])(
  "rejects and terminates the worker on %s",
  async (kind) => {
    const terminate = vi.fn()
    vi.stubGlobal(
      "Worker",
      class {
        onmessage: any
        onmessageerror: any
        terminate = terminate
        postMessage() {
          queueMicrotask(() =>
            kind === "messageerror"
              ? this.onmessageerror({})
              : this.onmessage({ data: { type: kind, message: "boom" } })
          )
        }
      }
    )
    await expect(
      runCommunityDetectionInWorker([new Float32Array(2)], 0.99, [0], "w.js")
    ).rejects.toThrow(kind === "messageerror" ? "Could not read" : "boom")
    expect(terminate).toHaveBeenCalled()
  }
)
