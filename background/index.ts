import { APP_ID } from "../lib/types"
import type {
  AppMessage,
  GptkCommandMessage,
  GptkResultMessage,
  GptkResultChunkMessage,
  GptkProgressMessage,
  GptkMediaPageMessage,
  GptkMediaCompleteMessage,
} from "../lib/types"

// Service worker for Google Photos Deduper.
// Routes messages between the app tab and the Google Photos tab.

// Bidirectional tab mapping: appTabId <-> gpTabId
const tabMap: Record<number, number> = {}

// Pending GPTK command callbacks, keyed by requestId
const pendingCommands: Record<
  string,
  {
    resolve: (data: unknown) => void
    reject: (error: string) => void
    appTabId: number
    gpTabId: number
    command: string
    mediaPages?: Set<number>
    mediaTotal?: number
    timer?: ReturnType<typeof setTimeout>
  }
> = {}

// ============================================================
// Timeouts and persisted routing
// ============================================================

// Silence limits. Trash/restore is restarted by every progress message and is
// longer than the app's own limit, so the app normally decides first.
const COMMAND_TIMEOUT_MS: Record<string, number> = {
  healthCheck: 15_000,
  trashItems: 330_000,
  restoreItems: 330_000,
}

// Chrome may stop the worker mid-command; this lets results still find the app.
const ROUTING_KEY = "gpdRouting"

function persistRouting(): void {
  const pending = Object.fromEntries(
    Object.entries(pendingCommands)
      // Internal commands await a promise that cannot outlive the worker
      .filter(([, p]) => p.appTabId)
      .map(([id, p]) => [id, {
        appTabId: p.appTabId,
        gpTabId: p.gpTabId,
        command: p.command,
        mediaPages: p.mediaPages && [...p.mediaPages],
        mediaTotal: p.mediaTotal,
      }])
  )
  chrome.storage?.session
    ?.set({ [ROUTING_KEY]: { tabMap, pending } })
    .catch((error) => console.warn("[GPD] Could not save routing:", error))
}

async function restoreRouting(): Promise<void> {
  try {
    const stored = (await chrome.storage.session.get(ROUTING_KEY))[ROUTING_KEY]
    Object.assign(tabMap, stored?.tabMap)
    for (const [id, p] of Object.entries<any>(stored?.pending ?? {})) {
      pendingCommands[id] = {
        ...p,
        mediaPages: p.mediaPages && new Set(p.mediaPages),
        resolve: () => {},
        reject: () => {},
      }
      armTimeout(id)
    }
  } catch (error) {
    console.warn("[GPD] Could not restore routing:", error)
  }
}

let routingRestored = !chrome.storage?.session
const routingReady = routingRestored
  ? Promise.resolve()
  : restoreRouting().then(() => {
      routingRestored = true
    })

/** Runs immediately once routing is loaded, otherwise in arrival order after. */
function whenRouted(run: () => void): void {
  if (routingRestored) run()
  else void routingReady.then(run)
}

function removePending(requestId: string): void {
  clearTimeout(pendingCommands[requestId]?.timer)
  delete pendingCommands[requestId]
  persistRouting()
}

function failPending(requestId: string, error: string): void {
  const pending = pendingCommands[requestId]
  if (!pending) return
  removePending(requestId)
  if (pending.appTabId) {
    chrome.tabs
      .sendMessage(pending.appTabId, {
        app: APP_ID,
        action: "gptkResult",
        command: pending.command,
        requestId,
        success: false,
        error,
      } as GptkResultMessage)
      .catch(() => {})
  }
  pending.reject(error)
}

function failPendingForGpTab(gpTabId: number, error: string): void {
  for (const [requestId, pending] of Object.entries(pendingCommands)) {
    if (pending.gpTabId === gpTabId) failPending(requestId, error)
  }
}

function armTimeout(requestId: string): void {
  const pending = pendingCommands[requestId]
  const ms = pending && COMMAND_TIMEOUT_MS[pending.command]
  if (!ms) return
  clearTimeout(pending.timer)
  pending.timer = setTimeout(() => {
    cancelInPage(pending.gpTabId, requestId)
    failPending(requestId, "Google Photos stopped responding.")
  }, ms)
}

function cancelInPage(gpTabId: number, requestId: string): void {
  chrome.tabs
    .sendMessage(gpTabId, {
      app: APP_ID,
      action: "gptkCommand",
      command: "cancel",
      requestId,
    } as GptkCommandMessage)
    ?.catch(() => {})
}

// ============================================================
// Find tabs
// ============================================================

/**
 * Find a Google Photos tab that the bridge content script can actually reach.
 *
 * When the user has multiple photos.google.com tabs open (e.g. opened before
 * the extension was installed, or duplicated via the "Open Google Photos"
 * button), picking the first one returned by chrome.tabs.query is unreliable:
 * the bridge may not be loaded in it, and chrome.tabs.sendMessage rejects with
 * "Receiving end does not exist", surfacing as a spurious "Cannot connect to
 * Google Photos" error.
 *
 * Strategy: prefer the active tab, then sort by lastAccessed descending, and
 * ping each one until we find a reachable bridge. The bridge ignores
 * unrecognized actions, so a no-op ping resolves with undefined when reachable
 * and rejects when no content script is present.
 */
function queryGooglePhotosTabs(): Promise<chrome.tabs.Tab[]> {
  return chrome.tabs.query({ url: "https://photos.google.com/*" })
}

async function findGooglePhotosTab(
  tabs?: chrome.tabs.Tab[]
): Promise<chrome.tabs.Tab | null> {
  tabs ??= await queryGooglePhotosTabs()
  if (tabs.length === 0) return null

  // `lastAccessed` is available in Chrome 121+ but missing from this version
  // of @types/chrome.
  type TabWithLastAccessed = chrome.tabs.Tab & { lastAccessed?: number }
  const sorted = [...tabs].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    const aAccessed = (a as TabWithLastAccessed).lastAccessed ?? 0
    const bAccessed = (b as TabWithLastAccessed).lastAccessed ?? 0
    return bAccessed - aAccessed
  })

  for (const candidate of sorted) {
    if (!candidate.id) continue
    try {
      await chrome.tabs.sendMessage(candidate.id, {
        app: APP_ID,
        action: "ping",
      })
      return candidate
    } catch {
      // Bridge not loaded in this tab; try the next one.
    }
  }
  return null
}

/**
 * Get the sender's tab ID. For content scripts, sender.tab is set.
 * For extension pages (tabs/app.html), sender.tab is undefined —
 * we resolve it from sender.url via chrome.tabs.query.
 */
async function getSenderTabId(
  sender: chrome.runtime.MessageSender
): Promise<number | null> {
  if (sender.tab?.id) return sender.tab.id

  // Extension page: find tab by URL
  if (sender.url) {
    const tabs = await chrome.tabs.query({ url: sender.url })
    if (tabs.length > 0 && tabs[0].id) return tabs[0].id
  }
  return null
}

// ============================================================
// Send a GPTK command to the Google Photos tab and await result
// ============================================================

function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

async function sendGptkCommand(
  gpTabId: number,
  command: string,
  args?: unknown
): Promise<unknown> {
  const requestId = generateRequestId()

  const message: GptkCommandMessage = {
    app: APP_ID,
    action: "gptkCommand",
    command,
    requestId,
    args,
  }

  return new Promise((resolve, reject) => {
    pendingCommands[requestId] = { resolve, reject, appTabId: 0, gpTabId, command }
    armTimeout(requestId)
    chrome.tabs.sendMessage(gpTabId, message).catch(() => {
      removePending(requestId)
      reject(
        "Unable to connect to Google Photos tab. Please reload the tab and try again."
      )
    })
  })
}

// ============================================================
// Message handler
// ============================================================

chrome.runtime.onMessage.addListener(
  (message: AppMessage, sender: chrome.runtime.MessageSender) => {
    if (message?.app !== APP_ID) return

    whenRouted(() => routeMessage(message, sender))
  }
)

function routeMessage(
  message: AppMessage,
  sender: chrome.runtime.MessageSender
): void {
  switch (message.action) {
    case "launchApp":
      handleLaunchApp(sender)
      break
    case "healthCheck":
      handleHealthCheck(sender, message.requestId)
      break
    case "gptkCommand":
      handleGptkCommand(message as GptkCommandMessage, sender)
      break
    case "gptkResult":
      handleGptkResult(message as GptkResultMessage, sender)
      break
    case "gptkResultChunk":
      handleGptkResultChunk(message as GptkResultChunkMessage, sender)
      break
    case "gptkMediaPage":
    case "gptkMediaComplete":
      handleMediaStream(message)
      break
    case "gptkProgress":
      handleGptkProgress(message as GptkProgressMessage, sender)
      break
    case "gpPageGone":
      if (sender.tab?.id) {
        failPendingForGpTab(sender.tab.id, "The Google Photos tab was reloaded or navigated away.")
      }
      break
  }
}

// ============================================================
// Handlers
// ============================================================

async function handleLaunchApp(
  sender: chrome.runtime.MessageSender
): Promise<void> {
  const appTab = await chrome.tabs.create({
    url: chrome.runtime.getURL("tabs/app.html"),
  })
  if (sender.tab?.id && appTab.id) {
    tabMap[sender.tab.id] = appTab.id
    tabMap[appTab.id] = sender.tab.id
    persistRouting()
  }
}

async function handleHealthCheck(
  sender: chrome.runtime.MessageSender,
  appRequestId?: string
): Promise<void> {
  const echo = appRequestId ? { requestId: appRequestId } : {}
  const senderTabId = await getSenderTabId(sender)

  const gpTabs = await queryGooglePhotosTabs()
  const gpTab = await findGooglePhotosTab(gpTabs)
  if (!gpTab?.id) {
    if (senderTabId) {
      chrome.tabs.sendMessage(senderTabId, {
        app: APP_ID,
        action: "healthCheck.result",
        ...echo,
        success: false,
        hasGptk: false,
        // With no tab at all the app skips its retries and shows the error
        // at once. Tabs that exist but did not answer may still be loading.
        ...(gpTabs.length === 0 ? { reason: "no_tab" } : {}),
      })
    }
    return
  }

  // Map the app tab to the GP tab
  if (senderTabId && gpTab.id) {
    tabMap[senderTabId] = gpTab.id
    tabMap[gpTab.id] = senderTabId
    persistRouting()
  }

  try {
    const result = await sendGptkCommand(gpTab.id, "healthCheck")
    if (senderTabId) {
      const r = result as { hasGptk: boolean; accountEmail?: string }
      chrome.tabs.sendMessage(senderTabId, {
        app: APP_ID,
        action: "healthCheck.result",
        ...echo,
        success: true,
        hasGptk: r.hasGptk,
        accountEmail: r.accountEmail,
      })
    }
  } catch {
    if (senderTabId) {
      chrome.tabs.sendMessage(senderTabId, {
        app: APP_ID,
        action: "healthCheck.result",
        ...echo,
        success: false,
        hasGptk: false,
      })
    }
  }
}

async function handleGptkCommand(
  message: GptkCommandMessage,
  sender: chrome.runtime.MessageSender
): Promise<void> {
  const senderTabId = await getSenderTabId(sender)
  if (!senderTabId) return

  // Find the GP tab for this sender
  let gpTabId = tabMap[senderTabId]
  if (!gpTabId) {
    const gpTab = await findGooglePhotosTab()
    if (!gpTab?.id) {
      chrome.tabs.sendMessage(senderTabId, {
        app: APP_ID,
        action: "gptkResult",
        command: message.command,
        requestId: message.requestId,
        success: false,
        error: "Google Photos tab not found. Please open photos.google.com.",
      } as GptkResultMessage)
      return
    }
    gpTabId = gpTab.id
    tabMap[senderTabId] = gpTabId
    tabMap[gpTabId] = senderTabId
  }

  if (message.command === "cancel") {
    removePending(message.requestId)
    chrome.tabs.sendMessage(gpTabId, message).catch(() => {})
    return
  }

  // Store the sender so we can relay results back
  pendingCommands[message.requestId] = {
    resolve: () => {},
    reject: () => {},
    appTabId: senderTabId,
    gpTabId,
    command: message.command,
  }
  armTimeout(message.requestId)
  persistRouting()

  // Forward the command to the GP tab (bridge will relay to MAIN world)
  chrome.tabs.sendMessage(gpTabId, message).catch(() => {
    chrome.tabs.sendMessage(senderTabId, {
      app: APP_ID,
      action: "gptkResult",
      command: message.command,
      requestId: message.requestId,
      success: false,
      error:
        "Unable to connect to Google Photos tab. Please reload the tab and try again.",
    } as GptkResultMessage)
    removePending(message.requestId)
  })
}

function handleGptkResult(
  message: GptkResultMessage,
  _sender: chrome.runtime.MessageSender
): void {
  const pending = pendingCommands[message.requestId]
  if (!pending) return

  // Relay result to the app tab
  if (pending.appTabId) {
    chrome.tabs.sendMessage(pending.appTabId, message).catch((error) => {
      // Nothing to relay an error to — the app tab *is* the destination — so
      // log it and let the app's own watchdog surface the stall.
      console.error("[GPD] Failed to relay result to the app tab:", error)
    })
  }

  // Resolve/reject the promise if anyone is awaiting
  if (message.success) {
    pending.resolve(message.data)
  } else {
    pending.reject(message.error || "Unknown error")
  }

  removePending(message.requestId)
}

/**
 * Relays one chunk of a chunked result to the app tab.
 *
 * The pending command stays registered until the final chunk arrives, so a
 * multi-chunk result is not torn down halfway through.
 */
function handleGptkResultChunk(
  message: GptkResultChunkMessage,
  _sender: chrome.runtime.MessageSender
): void {
  const pending = pendingCommands[message.requestId]
  if (!pending) return

  if (pending.appTabId) {
    chrome.tabs.sendMessage(pending.appTabId, message).catch((error) => {
      console.error(
        `[GPD] Failed to relay result chunk ${message.chunkIndex + 1}/${message.totalChunks} to the app tab:`,
        error
      )
    })
  }

  if (message.chunkIndex >= message.totalChunks - 1) {
    pending.resolve(undefined)
    removePending(message.requestId)
  }
}

/** Keep routing alive until the terminal marker AND every distinct page arrive. */
function handleMediaStream(message: GptkMediaPageMessage | GptkMediaCompleteMessage): void {
  const pending = pendingCommands[message.requestId]
  if (!pending) return
  pending.mediaPages ??= new Set()
  if (message.action === "gptkMediaPage") {
    if (pending.mediaPages.has(message.chunkIndex)) return
    pending.mediaPages.add(message.chunkIndex)
  } else {
    pending.mediaTotal = message.totalChunks
  }
  if (pending.appTabId) {
    chrome.tabs.sendMessage(pending.appTabId, message).catch((error) => {
      console.error("[GPD] Failed to relay media stream:", error)
    })
  }
  if (pending.mediaTotal !== undefined && pending.mediaPages.size === pending.mediaTotal &&
      [...pending.mediaPages].every((index) => index >= 0 && index < pending.mediaTotal!)) {
    pending.resolve(undefined)
    removePending(message.requestId)
  } else persistRouting()
}

function handleGptkProgress(
  message: GptkProgressMessage,
  _sender: chrome.runtime.MessageSender
): void {
  const pending = pendingCommands[message.requestId]
  if (!pending?.appTabId) return

  armTimeout(message.requestId)

  // Relay progress to the app tab. Progress is advisory — a dropped update
  // must not produce an unhandled rejection.
  chrome.tabs.sendMessage(pending.appTabId, message).catch(() => {})
}

// ============================================================
// Tab cleanup
// ============================================================

chrome.tabs.onRemoved.addListener((tabId) => {
  whenRouted(() => handleTabRemoved(tabId))
})

function handleTabRemoved(tabId: number): void {
  // Sent before the "tab closed" notice so the app settles each request first
  failPendingForGpTab(tabId, "The Google Photos tab was closed.")

  const mappedTabId = tabMap[tabId]
  if (mappedTabId) {
    delete tabMap[mappedTabId]

    // If a GP tab closed, notify the app tab
    chrome.tabs
      .sendMessage(mappedTabId, {
        app: APP_ID,
        action: "gptkLog",
        level: "error",
        message: "Google Photos tab was closed.",
      })
      .catch(() => {
        // App tab may also be gone
      })
  }
  delete tabMap[tabId]

  // Clean up any pending commands from this tab
  for (const [reqId, cmd] of Object.entries(pendingCommands)) {
    if (cmd.appTabId === tabId) {
      removePending(reqId)
    }
  }
  persistRouting()
}

// Open the app tab when the extension icon is clicked
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("tabs/app.html") })
})

console.log("GPD: Service worker loaded")
