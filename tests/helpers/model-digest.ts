import { vi } from "vitest"

const MODEL_SHA256 =
  "11af3c560dfeed7737cb4c03c23bf52a8403020784192d4dea0b74862a12828d"

/** Lets fake model bytes pass the checksum. Undo with vi.restoreAllMocks(). */
export function acceptFakeModel(): void {
  const digest = Uint8Array.from(MODEL_SHA256.match(/../g)!, (h) =>
    parseInt(h, 16)
  )
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(digest.buffer)
}
