/**
 * Integration tests for background/index.ts message routing.
 *
 * Chrome APIs are mocked via globalThis.chrome so the service worker
 * module can be imported and its message handlers exercised directly.
 * Listeners are captured at import time and reused across tests.
 *
 * @vitest-environment happy-dom
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest"
import { APP_ID } from "../../lib/types"

// ============================================================
// Chrome API mock setup — must be done before the module import
// ============================================================

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (r?: unknown) => void
) => void
type TabRemovedListener = (tabId: number) => void

// Persistent listener arrays — the SW registers into these once at import
const messageListeners: MessageListener[] = []
const tabRemovedListeners: TabRemovedListener[] = []

const mockChrome = {
  action: {
    onClicked: {
      addListener: vi.fn(),
    },
  },
  tabs: {
    query: vi.fn(),
    sendMessage: vi.fn(),
    create: vi.fn(),
    onRemoved: {
      addListener: vi.fn((fn: TabRemovedListener) => tabRemovedListeners.push(fn)),
    },
  },
  runtime: {
    getURL: vi.fn((path: string) => `chrome-extension://test/${path}`),
    onMessage: {
      addListener: vi.fn((fn: MessageListener) => messageListeners.push(fn)),
    },
  },
}

vi.stubGlobal("chrome", mockChrome)

// ============================================================
// Import the service worker AFTER mocks are installed
// ============================================================

beforeAll(async () => {
  await import("../../background/index")
})

// ============================================================
// Helpers
// ============================================================

function dispatchMessage(
  message: unknown,
  sender: Partial<chrome.runtime.MessageSender> = {}
) {
  for (const fn of messageListeners) {
    fn(message, sender as chrome.runtime.MessageSender, () => {})
  }
}

/** App tab sender: no sender.tab (extension page). Resolved via tabs.query by URL. */
function appSender(): Partial<chrome.runtime.MessageSender> {
  return { url: "chrome-extension://test/tabs/app.html" }
}

/** Content script sender: has sender.tab set. */
function gpSender(tabId: number): Partial<chrome.runtime.MessageSender> {
  return { tab: { id: tabId } as chrome.tabs.Tab }
}

// Reset call history (not implementations) between tests
beforeEach(() => {
  vi.clearAllMocks()
})

// ============================================================
// healthCheck — GP tab not found
// ============================================================

describe("healthCheck", () => {
  it("sends healthCheck.result failure when no GP tab found", async () => {
    const appTabId = 20

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com")) return Promise.resolve([])
      // App tab lookup by URL
      return Promise.resolve([{ id: appTabId }])
    })

    dispatchMessage({ app: APP_ID, action: "healthCheck" }, appSender())
    await new Promise((r) => setTimeout(r, 20))

    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({
        action: "healthCheck.result",
        success: false,
        reason: "no_tab",
      })
    )
  })

  it("forwards healthCheck command to GP tab when GP tab exists", async () => {
    const gpTabId = 10
    const appTabId = 20

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com")) return Promise.resolve([{ id: gpTabId }])
      return Promise.resolve([{ id: appTabId }])
    })

    // GPTK result arrives from GP tab after command is forwarded
    mockChrome.tabs.sendMessage.mockImplementation((_tabId: number, msg: { command?: string; requestId?: string }) => {
      if (msg?.command === "healthCheck") {
        setTimeout(() => {
          dispatchMessage(
            {
              app: APP_ID,
              action: "gptkResult",
              command: "healthCheck",
              requestId: msg.requestId,
              success: true,
              data: { hasGptk: true, hasWizData: true },
            },
            gpSender(gpTabId)
          )
        }, 0)
      }
      return Promise.resolve()
    })

    dispatchMessage({ app: APP_ID, action: "healthCheck" }, appSender())
    await new Promise((r) => setTimeout(r, 30))

    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({ action: "healthCheck.result", success: true, hasGptk: true })
    )
  })
})

// ============================================================
// findGooglePhotosTab — multi-tab selection (PR #120)
//
// When several photos.google.com tabs are open, picking tabs[0] was
// unreliable: the bridge may not be loaded in it, and sendMessage rejects
// with "Receiving end does not exist". The SW now pings each candidate —
// preferring the active tab, then most-recently-accessed — until one replies.
// ============================================================

describe("findGooglePhotosTab — multi-tab selection", () => {
  /** Filter recorded sendMessage calls down to ping probes. */
  function pingCalls() {
    return mockChrome.tabs.sendMessage.mock.calls.filter(
      (c: unknown[]) => (c[1] as { action?: string })?.action === "ping"
    )
  }

  it("skips an unreachable tab and forwards to the reachable one", async () => {
    const unreachableId = 31
    const reachableId = 32
    const appTabId = 33

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com"))
        return Promise.resolve([
          { id: unreachableId, active: false, lastAccessed: 200 },
          { id: reachableId, active: false, lastAccessed: 100 },
        ])
      return Promise.resolve([{ id: appTabId }])
    })

    mockChrome.tabs.sendMessage.mockImplementation(
      (
        tabId: number,
        msg: { action?: string; command?: string; requestId?: string }
      ) => {
        // The more-recently-accessed tab has no bridge loaded → ping rejects.
        if (msg?.action === "ping") {
          return tabId === unreachableId
            ? Promise.reject(new Error("Receiving end does not exist"))
            : Promise.resolve()
        }
        // healthCheck forwarded to the chosen tab → reply with success.
        if (msg?.command === "healthCheck") {
          setTimeout(() => {
            dispatchMessage(
              {
                app: APP_ID,
                action: "gptkResult",
                command: "healthCheck",
                requestId: msg.requestId,
                success: true,
                data: { hasGptk: true, hasWizData: true },
              },
              gpSender(reachableId)
            )
          }, 0)
        }
        return Promise.resolve()
      }
    )

    dispatchMessage({ app: APP_ID, action: "healthCheck" }, appSender())
    await new Promise((r) => setTimeout(r, 30))

    // Command went to the reachable tab, never to the unreachable one.
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      reachableId,
      expect.objectContaining({ command: "healthCheck" })
    )
    expect(mockChrome.tabs.sendMessage).not.toHaveBeenCalledWith(
      unreachableId,
      expect.objectContaining({ command: "healthCheck" })
    )
    // And the app tab sees a successful connection.
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({ action: "healthCheck.result", success: true })
    )
  })

  it("prefers the active tab over a more-recently-accessed inactive one", async () => {
    const activeId = 41
    const inactiveId = 42
    const appTabId = 43

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com"))
        return Promise.resolve([
          { id: inactiveId, active: false, lastAccessed: 999 },
          { id: activeId, active: true, lastAccessed: 1 },
        ])
      return Promise.resolve([{ id: appTabId }])
    })
    // Both tabs reachable — selection comes down purely to ordering.
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)

    dispatchMessage({ app: APP_ID, action: "healthCheck" }, appSender())
    await new Promise((r) => setTimeout(r, 20))

    // The first (and only) ping hits the active tab; the inactive one is
    // never probed because the active tab answers first.
    const pings = pingCalls()
    expect(pings[0][0]).toBe(activeId)
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      activeId,
      expect.objectContaining({ command: "healthCheck" })
    )
  })

  it("reports failure when no Google Photos tab has the bridge loaded", async () => {
    const tabA = 51
    const tabB = 52
    const appTabId = 53

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com"))
        return Promise.resolve([
          { id: tabA, active: false, lastAccessed: 2 },
          { id: tabB, active: false, lastAccessed: 1 },
        ])
      return Promise.resolve([{ id: appTabId }])
    })
    // Every ping rejects → no reachable bridge anywhere.
    mockChrome.tabs.sendMessage.mockImplementation(
      (_tabId: number, msg: { action?: string }) => {
        if (msg?.action === "ping")
          return Promise.reject(new Error("no bridge"))
        return Promise.resolve()
      }
    )

    dispatchMessage({ app: APP_ID, action: "healthCheck" }, appSender())
    await new Promise((r) => setTimeout(r, 30))

    // Both candidates were probed before giving up.
    const pingedIds = pingCalls().map((c: unknown[]) => c[0])
    expect(pingedIds).toContain(tabA)
    expect(pingedIds).toContain(tabB)
    // App tab is told it cannot connect.
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({ action: "healthCheck.result", success: false })
    )
    // A tab exists but is not answering (it may still be loading), so the
    // result must not say "no_tab" or the app would skip its retries.
    const result = mockChrome.tabs.sendMessage.mock.calls.find(
      (c: unknown[]) =>
        c[0] === appTabId &&
        (c[1] as { action?: string })?.action === "healthCheck.result"
    )
    expect(result?.[1]).not.toHaveProperty("reason")
  })
})

// ============================================================
// gptkCommand routing
// ============================================================

describe("gptkCommand routing", () => {
  it("forwards command to GP tab", async () => {
    const gpTabId = 10
    const appTabId = 20
    const requestId = "test-req-1"

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com")) return Promise.resolve([{ id: gpTabId }])
      return Promise.resolve([{ id: appTabId }])
    })
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)

    dispatchMessage(
      { app: APP_ID, action: "gptkCommand", command: "getAllMediaItems", requestId, args: {} },
      appSender()
    )
    await new Promise((r) => setTimeout(r, 20))

    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      gpTabId,
      expect.objectContaining({ command: "getAllMediaItems", requestId })
    )
  })

  it("relays gptkResult from GP tab back to app tab", async () => {
    const gpTabId = 10
    const appTabId = 20
    const requestId = "test-req-2"

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com")) return Promise.resolve([{ id: gpTabId }])
      return Promise.resolve([{ id: appTabId }])
    })
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)

    // First send a command so the SW registers the pending requestId → appTabId mapping
    dispatchMessage(
      { app: APP_ID, action: "gptkCommand", command: "getAllMediaItems", requestId, args: {} },
      appSender()
    )
    await new Promise((r) => setTimeout(r, 20))

    // Now simulate result arriving from GP content script
    vi.clearAllMocks()
    dispatchMessage(
      {
        app: APP_ID,
        action: "gptkResult",
        command: "getAllMediaItems",
        requestId,
        success: true,
        data: [],
      },
      gpSender(gpTabId)
    )
    await new Promise((r) => setTimeout(r, 10))

    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({ action: "gptkResult", command: "getAllMediaItems", success: true })
    )
  })

  it("sends error result when GP tab not found", async () => {
    // Use unique IDs — tabMap is module-level and persists across tests
    const appTabId = 30

    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => {
      if (query?.url?.includes("photos.google.com")) return Promise.resolve([])
      return Promise.resolve([{ id: appTabId }])
    })

    dispatchMessage(
      { app: APP_ID, action: "gptkCommand", command: "trashItems", requestId: "req-err-2", args: {} },
      appSender()
    )
    await new Promise((r) => setTimeout(r, 20))

    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      appTabId,
      expect.objectContaining({ action: "gptkResult", success: false })
    )
  })
})

// ============================================================
// Message filter
// ============================================================

describe("message filtering", () => {
  it("ignores messages from other extensions", () => {
    dispatchMessage({ app: "other-extension", action: "healthCheck" }, {})
    expect(mockChrome.tabs.sendMessage).not.toHaveBeenCalled()
    expect(mockChrome.tabs.query).not.toHaveBeenCalled()
  })

  it("ignores messages without app field", () => {
    dispatchMessage({ action: "healthCheck" }, {})
    expect(mockChrome.tabs.sendMessage).not.toHaveBeenCalled()
  })
})


describe("pending command failure (M3)", () => {
  async function send(command: string, requestId: string) {
    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => Promise.resolve([{ id: query?.url?.includes("photos.google.com") ? 70 : 71 }]))
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)
    dispatchMessage({ app: APP_ID, action: "gptkCommand", command, requestId, args: {} }, appSender())
    await vi.advanceTimersByTimeAsync(1)
  }
  const failure = (requestId: string) =>
    [71, expect.objectContaining({ action: "gptkResult", requestId, success: false })] as const

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("fails a silent trash, restarting the limit on progress", async () => {
    await send("trashItems", "slow")
    await vi.advanceTimersByTimeAsync(300_000)
    dispatchMessage({ app: APP_ID, action: "gptkProgress", requestId: "slow", itemsProcessed: 1 }, gpSender(70))
    await vi.advanceTimersByTimeAsync(300_000)
    expect(mockChrome.tabs.sendMessage).not.toHaveBeenCalledWith(...failure("slow"))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(...failure("slow"))
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(
      70, expect.objectContaining({ command: "cancel", requestId: "slow" }))
  })

  it("fails pending commands when the Photos page unloads", async () => {
    await send("restoreItems", "unload")
    dispatchMessage({ app: APP_ID, action: "gpPageGone" }, gpSender(70))
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(...failure("unload"))
  })

  it("fails pending commands when the Photos tab closes", async () => {
    await send("trashItems", "closed")
    for (const listener of tabRemovedListeners) listener(70)
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(...failure("closed"))
  })
})

describe("persisted routing (M4)", () => {
  it("delivers a result to the app after the worker restarts", async () => {
    const data: Record<string, unknown> = {}
    const session = {
      get: vi.fn(async (key: string) => ({ [key]: structuredClone(data[key]) })),
      set: vi.fn(async (values: object) => { Object.assign(data, structuredClone(values)) }),
    }
    vi.stubGlobal("chrome", { ...mockChrome, storage: { session } })
    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => Promise.resolve([{ id: query?.url?.includes("photos.google.com") ? 80 : 81 }]))
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)
    const restart = async () => {
      messageListeners.length = 0
      vi.resetModules()
      await import("../../background/index")
    }
    await restart()
    dispatchMessage({ app: APP_ID, action: "gptkCommand", command: "getAllMediaItems", requestId: "kept", args: {} }, appSender())
    await new Promise((resolve) => setTimeout(resolve, 20))

    await restart()
    mockChrome.tabs.sendMessage.mockClear()
    const result = { app: APP_ID, action: "gptkResult", command: "getAllMediaItems", requestId: "kept", success: true }
    dispatchMessage(result, gpSender(80))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mockChrome.tabs.sendMessage).toHaveBeenCalledWith(81, result)
    vi.stubGlobal("chrome", mockChrome)
  })
})

describe("media stream routing", () => {
  it("routes completion-before-pages, deduplicates deliveries, and cleans up only when complete", async () => {
    const requestId = "stream-out-of-order"
    mockChrome.tabs.query.mockImplementation((query: { url?: string }) => Promise.resolve([{ id: query?.url?.includes("photos.google.com") ? 10 : 20 }]))
    mockChrome.tabs.sendMessage.mockResolvedValue(undefined)
    dispatchMessage({ app: APP_ID, action: "gptkCommand", command: "getAllMediaItems", requestId, args: {} }, appSender())
    await new Promise((resolve) => setTimeout(resolve, 20))
    mockChrome.tabs.sendMessage.mockClear()
    const base = { app: APP_ID, command: "getAllMediaItems", requestId }
    const end = { ...base, action: "gptkMediaComplete", totalChunks: 2 }
    const page = (chunkIndex: number) => ({ ...base, action: "gptkMediaPage", chunkIndex, data: [] })
    dispatchMessage(end, gpSender(10))
    dispatchMessage(page(1), gpSender(10))
    dispatchMessage(page(1), gpSender(10))
    dispatchMessage(page(0), gpSender(10))
    dispatchMessage(end, gpSender(10))
    expect(mockChrome.tabs.sendMessage.mock.calls.map((call) => call[1])).toEqual([end, page(1), page(0)])
  })
})
