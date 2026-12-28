/**
 * Tests for contents/google-photos-bridge.ts
 *
 * The bridge is an ISOLATED world content script that relays MessagePort
 * traffic from the MAIN world to the service worker. Tests complete the
 * handshake with a synchronous fake channel and inspect
 * chrome.runtime.sendMessage. Load orders are in bridge-handshake.test.ts.
 *
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
import { APP_ID } from "../../lib/types"

const mockSendMessage = vi.fn()

const mockChrome = {
  runtime: {
    sendMessage: mockSendMessage,
    getURL: vi.fn((p: string) => `chrome-extension://test/${p}`),
    getManifest: vi.fn(() => ({ version: "0.0.0" })),
    onMessage: { addListener: vi.fn() },
  },
}

vi.stubGlobal("chrome", mockChrome)

const port1 = {
  onmessage: null as null | ((event: { data: unknown }) => void),
  postMessage: vi.fn(),
}

beforeAll(async () => {
  vi.stubGlobal("MessageChannel", class { port1 = port1; port2 = {} })
  const post = vi.spyOn(window, "postMessage").mockImplementation(() => {})
  await import("../../contents/google-photos-bridge")
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window,
      data: { app: APP_ID, action: "gptkReady" },
    })
  )
  postFromPage({ app: APP_ID, action: "gptkConnected" })
  post.mockRestore()
})

beforeEach(() => {
  mockSendMessage.mockReset()
  mockSendMessage.mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
})

/** Deliver a message over the port, as the MAIN world script does. */
function postFromPage(data: unknown) {
  port1.onmessage!({ data })
}

/** Messages the bridge actually handed to chrome.runtime.sendMessage. */
function forwarded() {
  return mockSendMessage.mock.calls.map((c) => c[0])
}

describe("bridge — message forwarding", () => {
  it.each([
    "gptkResult",
    "gptkResultChunk",
    "gptkMediaPage",
    "gptkMediaComplete",
    "gptkProgress",
    "gptkLog",
  ])("forwards %s to the service worker", (action) => {
    postFromPage({ app: APP_ID, action, command: "getAllMediaItems", requestId: "r1" })
    expect(forwarded()).toHaveLength(1)
    expect(forwarded()[0].action).toBe(action)
  })

  it("tells the service worker when the page unloads", () => {
    window.dispatchEvent(new Event("pagehide"))
    expect(forwarded()).toEqual([{ app: APP_ID, action: "gpPageGone" }])
  })

  it("ignores results posted on window", () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        data: { app: APP_ID, action: "gptkResult", requestId: "forged" },
      })
    )
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it("ignores messages from other apps", () => {
    postFromPage({ app: "SOMETHING_ELSE", action: "gptkResult" })
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it("ignores actions it does not relay", () => {
    postFromPage({ app: APP_ID, action: "gptkCommand", command: "x", requestId: "r1" })
    expect(mockSendMessage).not.toHaveBeenCalled()
  })
})

describe("bridge — delivery failures surface as errors", () => {
  // Chrome throws this synchronously, which is what made #147 a silent hang.
  const OVERSIZE = "Message exceeded maximum allowed size of 64MiB."

  it("reports a synchronous send failure as a failed gptkResult", () => {
    mockSendMessage.mockImplementationOnce(() => {
      throw new Error(OVERSIZE)
    })

    postFromPage({
      app: APP_ID,
      action: "gptkResult",
      command: "getAllMediaItems",
      requestId: "req-1",
      success: true,
      data: [],
    })

    const reply = forwarded()[1]
    expect(reply).toMatchObject({
      app: APP_ID,
      action: "gptkResult",
      command: "getAllMediaItems",
      requestId: "req-1",
      success: false,
    })
    expect(reply.error).toContain(OVERSIZE)
    // The error reply must not carry the payload that failed to send
    expect(reply.data).toBeUndefined()
  })

  it("reports a failed chunk against the same requestId", () => {
    mockSendMessage.mockImplementationOnce(() => {
      throw new Error(OVERSIZE)
    })

    postFromPage({
      app: APP_ID,
      action: "gptkResultChunk",
      command: "getAllMediaItems",
      requestId: "req-2",
      chunkIndex: 0,
      totalChunks: 3,
      data: [],
    })

    expect(forwarded()[1]).toMatchObject({
      action: "gptkResult",
      command: "getAllMediaItems",
      requestId: "req-2",
      success: false,
    })
  })

  it("reports an asynchronous send rejection", async () => {
    mockSendMessage.mockRejectedValueOnce(
      new Error("Could not establish connection.")
    )

    postFromPage({
      app: APP_ID,
      action: "gptkResult",
      command: "getAllMediaItems",
      requestId: "req-3",
      success: true,
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(forwarded()[1]).toMatchObject({
      action: "gptkResult",
      requestId: "req-3",
      success: false,
    })
  })

  it("does not send an error reply for advisory progress messages", () => {
    mockSendMessage.mockImplementationOnce(() => {
      throw new Error(OVERSIZE)
    })

    postFromPage({
      app: APP_ID,
      action: "gptkProgress",
      requestId: "req-4",
      itemsProcessed: 10,
    })

    // Logged, but no follow-up message — progress is not what the app waits on
    expect(forwarded()).toHaveLength(1)
  })

  it("does not throw when reporting the failure also fails", () => {
    mockSendMessage.mockImplementation(() => {
      throw new Error(OVERSIZE)
    })

    expect(() =>
      postFromPage({
        app: APP_ID,
        action: "gptkResult",
        command: "getAllMediaItems",
        requestId: "req-5",
        success: true,
      })
    ).not.toThrow()
  })
})

 it.each(["gptkMediaPage", "gptkMediaComplete"])("reports relay failure for %s", (action) => {
   mockSendMessage.mockImplementationOnce(() => { throw new Error("delivery failed") })
   postFromPage({ app: APP_ID, action, command: "getAllMediaItems", requestId: "stream-fail" })
   expect(forwarded()[1]).toMatchObject({ action: "gptkResult", success: false, requestId: "stream-fail" })
 })
