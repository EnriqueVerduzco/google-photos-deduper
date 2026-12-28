import type { PlasmoCSConfig } from "plasmo"
import { APP_ID } from "../lib/types"
import type {
  AppMessage,
  GptkCommandMessage,
  GptkResultChunkMessage,
  GptkResultMessage,
  GptkMediaPageMessage,
  GptkMediaCompleteMessage,
} from "../lib/types"

// Bridge content script (ISOLATED world) for Google Photos pages.
// Relays messages between:
//   - MAIN world scripts (via a private MessagePort) and
//   - The extension service worker (via chrome.runtime messaging)
//
// Handshake, safe in either load order: the command script announces
// "gptkReady" on load and in reply to our "gptkHello"; we answer with
// "gptkConnect" carrying a port, and it confirms over that port.

export const config: PlasmoCSConfig = {
  matches: ["https://photos.google.com/*"],
  run_at: "document_idle",
}

/**
 * Reports a failed relay back to the app so a lost message surfaces as an
 * error instead of an apparent hang.
 *
 * Only result messages can strand the app — it blocks waiting for them.
 * Progress and log messages are advisory, so a failure there is logged only.
 */
function reportRelayFailure(msg: AppMessage, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  console.error(
    `[GPD] Failed to relay ${msg.action} to the service worker:`,
    detail
  )

  if (msg.action !== "gptkResult" && msg.action !== "gptkResultChunk" &&
      msg.action !== "gptkMediaPage" && msg.action !== "gptkMediaComplete") return

  const { command, requestId } = msg as
    | GptkResultMessage
    | GptkResultChunkMessage
    | GptkMediaPageMessage
    | GptkMediaCompleteMessage

  try {
    // Deliberately tiny, so it cannot fail for the same reason the original did.
    chrome.runtime.sendMessage({
      app: APP_ID,
      action: "gptkResult",
      command,
      requestId,
      success: false,
      error: `Could not deliver the ${command} result: ${detail}`,
    } as GptkResultMessage)
  } catch (nested) {
    console.error("[GPD] Failed to report the relay failure:", nested)
  }
}

/**
 * Relays one message to the service worker, converting any delivery failure
 * into a visible error.
 *
 * chrome.runtime.sendMessage throws *synchronously* when a message exceeds
 * Chrome's 64MiB cap. That exception used to escape the listener below
 * uncaught, which silently destroyed scan results for large libraries and left
 * the app waiting forever (#147). Results are chunked now, but any future
 * oversize or undeliverable payload must fail loudly rather than vanish.
 */
function forwardToServiceWorker(msg: AppMessage): void {
  try {
    const pending = chrome.runtime.sendMessage(msg)
    // Delivery can also fail asynchronously, e.g. no receiving end.
    if (pending && typeof pending.catch === "function") {
      pending.catch((error: unknown) => reportRelayFailure(msg, error))
    }
  } catch (error) {
    reportRelayFailure(msg, error)
  }
}

// How long a command may wait for the handshake before it is failed.
const CONNECT_TIMEOUT_MS = 10_000

let port: MessagePort | null = null
let queued: {
  message: GptkCommandMessage
  timer: ReturnType<typeof setTimeout>
}[] = []

// MAIN world -> service worker
// Forward gptkResult, gptkResultChunk, gptkProgress, gptkLog messages.
function relayFromPage(msg: AppMessage): void {
  if (
    msg.action === "gptkResult" ||
    msg.action === "gptkResultChunk" ||
    msg.action === "gptkMediaPage" ||
    msg.action === "gptkMediaComplete" ||
    msg.action === "gptkProgress" ||
    msg.action === "gptkLog"
  ) {
    forwardToServiceWorker(msg)
  }
}

function offerPort(): void {
  const channel = new MessageChannel()
  channel.port1.onmessage = ({ data }) => {
    if (data?.app !== APP_ID) return
    if (data.action === "gptkConnected") {
      if (port) return
      port = channel.port1
      for (const { message, timer } of queued) {
        clearTimeout(timer)
        port.postMessage(message)
      }
      queued = []
    } else if (port === channel.port1) {
      relayFromPage(data as AppMessage)
    }
  }
  window.postMessage(
    { app: APP_ID, action: "gptkConnect" },
    window.location.origin,
    [channel.port2]
  )
}

window.addEventListener("message", (event) => {
  if (port || event.source !== window) return
  if (event.data?.app === APP_ID && event.data.action === "gptkReady") {
    offerPort()
  }
})

function sendToPage(message: GptkCommandMessage): void {
  if (port) {
    port.postMessage(message)
    return
  }
  const { command, requestId } = message
  // A cancelled command that never left is simply dropped.
  if (command === "cancel") {
    queued = queued.filter((entry) => {
      if (entry.message.requestId !== requestId) return true
      clearTimeout(entry.timer)
      return false
    })
    return
  }
  const timer = setTimeout(() => {
    queued = queued.filter((entry) => entry.timer !== timer)
    forwardToServiceWorker({
      app: APP_ID,
      action: "gptkResult",
      command,
      requestId,
      success: false,
      error:
        "The Google Photos page scripts did not respond. Reload the Google Photos tab.",
      // Nothing was sent, so no item has an unknown outcome.
      data: { trashedKeys: [], unknownKeys: [], restoredKeys: [] },
    } as GptkResultMessage)
  }, CONNECT_TIMEOUT_MS)
  queued.push({ message, timer })
}

// A reload or navigation kills any command running in this page.
window.addEventListener("pagehide", () => {
  forwardToServiceWorker({ app: APP_ID, action: "gpPageGone" })
})

// Service worker -> MAIN world
// Forward gptkCommand messages from the extension to the page.
chrome.runtime.onMessage.addListener((message: AppMessage) => {
  if (message?.app !== APP_ID) return
  if (message.action === "gptkCommand") {
    sendToPage(message as GptkCommandMessage)
  }
})

// Prompts a command script that loaded first to announce itself again.
window.postMessage({ app: APP_ID, action: "gptkHello" })

console.log("GPD: Bridge content script loaded")
