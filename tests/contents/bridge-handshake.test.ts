/**
 * Handshake between contents/google-photos-bridge.ts and
 * scripts/google-photos-commands.js, loaded into one window in either order.
 *
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { APP_ID } from "../../lib/types"

const sendMessage = vi.fn()
let fromWorker: (message: unknown) => void
let listeners: Parameters<typeof window.addEventListener>[]

const loadBridge = () => import("../../contents/google-photos-bridge")
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
const loadCommands = () => import("../../scripts/google-photos-commands.js")

/** Lets window messages and port messages be delivered. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function dispatch(data: unknown, ports: MessagePort[] = []) {
  window.dispatchEvent(
    new MessageEvent("message", { source: window, data, ports })
  )
}

function command(name: string, requestId: string) {
  fromWorker({
    app: APP_ID, action: "gptkCommand", command: name, requestId,
    args: { accountEmail: "a@example.com", dedupKeys: ["d"] },
  })
}

const relayed = () => sendMessage.mock.calls.map((call) => call[0])

beforeEach(() => {
  vi.resetModules()
  sendMessage.mockReset()
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage,
      onMessage: { addListener: (fn: typeof fromWorker) => (fromWorker = fn) },
    },
  })
  listeners = []
  const add = window.addEventListener.bind(window)
  vi.spyOn(window, "addEventListener").mockImplementation((...args) => {
    listeners.push(args)
    add(...args)
  })
  // Asynchronous delivery with port transfer, as in the browser.
  vi.spyOn(window, "postMessage").mockImplementation(((
    data: unknown, _origin?: string, ports?: MessagePort[]
  ) => {
    setTimeout(() => dispatch(data, ports), 0)
  }) as typeof window.postMessage)
  vi.spyOn(console, "log").mockImplementation(() => {})
})

afterEach(() => {
  for (const [type, fn, options] of listeners) {
    window.removeEventListener(type, fn, options)
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each([
  ["bridge first", loadBridge, loadCommands],
  ["commands first", loadCommands, loadBridge],
])("handshake, %s", (_name, first, second) => {
  it.each([
    ["at once", false],
    ["after the first side's messages are lost", true],
  ])("connects when the second side loads %s", async (_when, late) => {
    await first()
    if (late) await settle()
    await second()
    await settle()
    command("healthCheck", "h1")

    // Delivery takes several hops, so wait for it rather than a fixed delay.
    await vi.waitFor(() => expect(relayed()).toEqual([
      expect.objectContaining({ command: "healthCheck", requestId: "h1", success: true }),
    ]))
  })
})

describe("handshake", () => {
  it("queues commands sent before it completes", async () => {
    await loadBridge()
    command("healthCheck", "early")
    await loadCommands()

    await vi.waitFor(() => expect(relayed()).toEqual([
      expect.objectContaining({ requestId: "early", success: true }),
    ]))
  })

  it("fails a queued command clearly and never runs it late", async () => {
    vi.useFakeTimers()
    await loadBridge()
    command("trashItems", "t1")
    await vi.advanceTimersByTimeAsync(10_000)

    expect(relayed()).toEqual([
      expect.objectContaining({
        requestId: "t1", success: false,
        data: { trashedKeys: [], unknownKeys: [], restoredKeys: [] },
      }),
    ])
    await loadCommands()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(relayed()).toHaveLength(1)
  })

  it("drops a queued command that is cancelled", async () => {
    vi.useFakeTimers()
    await loadBridge()
    command("trashItems", "t2")
    command("cancel", "t2")
    await loadCommands()
    await vi.advanceTimersByTimeAsync(20_000)

    expect(relayed()).toEqual([])
  })

  it("accepts only the first port and ignores commands on window", async () => {
    await loadBridge()
    await loadCommands()
    await settle()
    const intruder = { postMessage: vi.fn(), onmessage: null }
    const later = vi.fn()
    window.addEventListener("message", later)
    dispatch({ app: APP_ID, action: "gptkConnect" }, [intruder as never])
    dispatch({ app: APP_ID, action: "gptkCommand", command: "healthCheck", requestId: "forged" })
    await settle()

    expect(intruder.postMessage).not.toHaveBeenCalled()
    expect(intruder.onmessage).toBeNull()
    expect(later).toHaveBeenCalledTimes(1) // the handshake is not passed on
    expect(relayed()).toEqual([])
  })
})
