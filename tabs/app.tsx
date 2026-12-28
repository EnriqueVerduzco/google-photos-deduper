import CloseIcon from "@mui/icons-material/Close"
import Alert from "@mui/material/Alert"
import AppBar from "@mui/material/AppBar"
import Box from "@mui/material/Box"
import Button from "@mui/material/Button"
import CircularProgress from "@mui/material/CircularProgress"
import LinearProgress from "@mui/material/LinearProgress"
import CssBaseline from "@mui/material/CssBaseline"
import Dialog from "@mui/material/Dialog"
import DialogActions from "@mui/material/DialogActions"
import DialogContent from "@mui/material/DialogContent"
import DialogContentText from "@mui/material/DialogContentText"
import DialogTitle from "@mui/material/DialogTitle"
import IconButton from "@mui/material/IconButton"
import Snackbar from "@mui/material/Snackbar"
import { ThemeProvider } from "@mui/material/styles"
import Toolbar from "@mui/material/Toolbar"
import Typography from "@mui/material/Typography"
import confetti from "canvas-confetti"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"

import { ActionBar } from "../components/ActionBar"
import { DuplicateGroups } from "../components/DuplicateGroups"
import { ScanConfig } from "../components/ScanConfig"
import { ScanProgress } from "../components/ScanProgress"
import { appReducer } from "../lib/app-reducer"
import type { AppAction, AppState } from "../lib/app-reducer"
import { debug } from "../lib/debug"
import {
  fullDetectDuplicates,
  smartDetectDuplicates
} from "../lib/duplicate-detector"
import type { DetectionProgress } from "../lib/duplicate-detector"
import { ScanLogger } from "../lib/scan-log"
import theme from "../lib/theme"
import { APP_ID, DEFAULT_SETTINGS } from "../lib/types"
import { mergeMediaItems, normalizeAccount, patchMediaIndex, saveMediaIndex } from "../lib/media-index"
import {
  countFullyTrashedGroups,
  defaultKeptSet,
  resolveKeptSet,
  toggleWholeGroupTrashed
} from "../lib/kept-overrides"
import { MediaStream } from "../lib/media-stream"
import { disposeEmbeddingWorkers } from "../lib/embedding-worker-pool"
import { clearSavedResults, hydrateSavedResults, persistSavedResults } from "../lib/saved-results"
import type { MediaFetchLog } from "../lib/scan-log"
import type {
  AppMessage,
  DuplicateGroup,
  GpdMediaItem,
  GptkProgressMessage,
  GptkResultChunkMessage,
  GptkResultMessage,
  HealthCheckResultMessage,
  GptkMediaCompleteMessage,
  MediaFetchMetrics,
  ScanSettings,
  StoredState
} from "../lib/types"

// ============================================================
// Helpers
// ============================================================

// Initial healthCheck retries. The first probe often fails on a freshly
// opened app tab because the bridge content script on photos.google.com has
// not finished loading yet, or because the MV3 service worker is still
// spinning up from idle. Backoff: 400ms, 800ms, 1600ms, 3200ms (5 attempts).
const HEALTH_CHECK_MAX_ATTEMPTS = 5

// How long the fetch phase may go without any sign of life before the app
// gives up. The page script allows 60s per network attempt and reports retry
// waits (up to 61s) as progress. Silence well past either interval means the
// result was lost in transit rather than merely slow (#147).
const FETCH_WATCHDOG_MS = 150_000

// Silence limit for trash and restore, restarted by every progress message.
// One chunk can spend over two minutes in the toolkit's rate-limit backoff.
const OPERATION_SILENCE_MS = 300_000
const HEALTH_CHECK_TIMEOUT_MS = 20_000

// Survives reloads: trash requests whose outcome is not (yet) known.
const TRASH_WARNING_KEY = "trashWarning"

interface TrashWarning {
  accountEmail?: string
  confirmedKeys: string[]
  unknownKeys: string[]
  message: string
}

const CHECK_TRASH_ADVICE = "Check the Google Photos trash, then rescan."
const INTERRUPTED_MESSAGE =
  `A trash operation was interrupted, so some outcomes are unknown. ${CHECK_TRASH_ADVICE}`

interface UndoData {
  dedupKeys: string[]
  count: number
  accountEmail?: string
  // No celebration when re-offered after a failure
  quiet?: boolean
  snapshot: {
    mediaItems: Record<string, GpdMediaItem>
    groups: DuplicateGroup[]
    totalItems: number
    skipped?: number
    resultsId?: string
  }
}

function saveTrashWarning(warning: TrashWarning | null): void {
  void (warning
    ? chrome.storage.local.set({ [TRASH_WARNING_KEY]: warning })
    : chrome.storage.local.remove(TRASH_WARNING_KEY))
}

// A later trash must not forget what an earlier one left unresolved.
function mergeTrashWarning(
  previous: TrashWarning | null,
  next: TrashWarning | null,
  accountEmail: string | undefined,
  done: Set<string>
): TrashWarning | null {
  if (!previous || normalizeAccount(previous.accountEmail) !== normalizeAccount(accountEmail))
    return next
  const unresolved = previous.unknownKeys.filter((key) => !done.has(key))
  if (next) {
    return { ...next, unknownKeys: [...new Set([...unresolved, ...next.unknownKeys])] }
  }
  return unresolved.length
    ? { ...previous, unknownKeys: unresolved, confirmedKeys: [...done] }
    : null
}

const UNKNOWN_ACCOUNT_MESSAGE =
  "Your Google account could not be identified, so nothing can be scanned, " +
  "trashed or restored. Reload the Google Photos tab, then reconnect."

function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function sendToServiceWorker(message: AppMessage): void {
  chrome.runtime.sendMessage(message)
}

// ============================================================
// App component
// ============================================================

export default function App() {
  const [state, dispatch] = useReducer(appReducer, { status: "connecting" })
  const [storageChecked, setStorageChecked] = useState(false)
  const [settings, setSettings] = useReducer(
    (prev: ScanSettings, next: Partial<ScanSettings>) => ({ ...prev, ...next }),
    DEFAULT_SETTINGS
  )

  // Selection state: which groups are selected for trash
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(
    new Set()
  )

  // Kept overrides: groupId -> Set of mediaKeys the user marked as "Keep"
  const [keptOverrides, setKeptOverrides] = useState<
    Record<string, Set<string>>
  >({})

  // Why the last scan, trash or restore was refused or failed
  const [accountNotice, setAccountNotice] = useState<string | null>(null)

  // Confirm dialog state
  const [trashConfirm, setTrashConfirm] = useState<{
    dedupKeys: string[]
    mediaKeysToTrash: string[]
    fullyTrashedGroups: number
  } | null>(null)

  // Undo trash state: stored once any items are confirmed trashed
  const [undoData, setUndoData] = useState<UndoData | null>(null)

  const [trashWarning, setTrashWarning] = useState<TrashWarning | null>(null)
  const trashWarningRef = useRef(trashWarning)
  trashWarningRef.current = trashWarning

  // The trash request in flight, with the pre-trash data needed for undo
  const pendingTrashRef = useRef<{
    requestId: string
    accountEmail?: string
    mediaKeys: string[]
    confirmed: Set<string>
    timer?: number
    snapshot: UndoData["snapshot"]
  } | null>(null)
  // Set when a trash was cut short, so a following "tab closed" notice does not
  // replace the results (and their Undo) with the disconnected screen.
  const keepResultsRef = useRef(false)
  const healthCheckRef = useRef<{ requestId: string; timer: number } | null>(null)

  // AbortController for the current scan (cancelled on user request or new scan)
  const scanAbortRef = useRef<AbortController | null>(null)

  // Persisted scan performance logger — survives page reloads via chrome.storage.local
  const scanLoggerRef = useRef(new ScanLogger())

  const mediaStreamRef = useRef<MediaStream | null>(null)
  const fetchContextRef = useRef<{
    requestId: string
    accountEmail?: string
    startedAt: number
    completing: boolean
    metrics: MediaFetchLog
    logger: ScanLogger
  } | null>(null)
  const pendingRestoresRef = useRef(new Map<string, {
    accountEmail?: string
    items: GpdMediaItem[]
    restoredGroups: DuplicateGroup[]
    confirmed: Set<string>
    timer?: number
    // State to return to, and the undo to offer again, if the restore fails
    previous?: UndoData["snapshot"]
    undo: UndoData
  }>())

  // Tracks the requestId of the active scan so stale results from previous
  // scans killed by reload can be dropped (they arrive late from the GP tab)
  const currentScanRequestIdRef = useRef<string | null>(null)

  // Reassembly buffer for chunked getAllMediaItems results, keyed by requestId.
  // Chunks are stored by index because relaying through the service worker does
  // not guarantee arrival order.
  const resultChunksRef = useRef<
    Record<string, { chunks: GpdMediaItem[][]; received: number; total: number }>
  >({})

  // Watchdog for the fetch phase — see FETCH_WATCHDOG_MS.
  const fetchWatchdogRef = useRef<number | null>(null)

  const clearFetchWatchdog = useCallback(() => {
    if (fetchWatchdogRef.current !== null) {
      window.clearTimeout(fetchWatchdogRef.current)
      fetchWatchdogRef.current = null
    }
  }, [])

  // (Re)starts the watchdog. Called on every sign of progress, so the timer
  // measures silence rather than total fetch duration — a slow scan of a huge
  // library keeps running as long as it keeps reporting.
  const armFetchWatchdog = useCallback(() => {
    clearFetchWatchdog()
    fetchWatchdogRef.current = window.setTimeout(() => {
      fetchWatchdogRef.current = null
      if (currentScanRequestIdRef.current === null) return
      console.error("[GPD] fetch watchdog fired — no progress from the Google Photos tab")
      currentScanRequestIdRef.current = null
      resultChunksRef.current = {}
      scanAbortRef.current?.abort()
      mediaStreamRef.current = null
      const context = fetchContextRef.current
      if (context) {
        void context.logger.recordMediaFetch({ ...context.metrics, totalFetchMs: performance.now() - context.startedAt })
          .then(() => context.logger.finalize("error", { error: "Media fetch watchdog timed out" }))
      }
      dispatch({
        type: "SCAN_ERROR",
        error:
          "Stopped hearing from the Google Photos tab while fetching your library. " +
          "Reload the Google Photos tab and try scanning again."
      })
    }, FETCH_WATCHDOG_MS)
  }, [clearFetchWatchdog])

  // Counts failed healthCheck attempts during initial connect so we can retry
  // silently before showing a disconnected error.
  const healthCheckAttemptsRef = useRef(0)

  // Selections and keep choices are reset only where new results arrive (scan
  // completion, saved-results load), never because the groups array changed:
  // trash and undo must preserve them. Entries for absent groups are inert.
  const stateGroups =
    state.status === "results" || state.status === "trashing"
      ? state.groups
      : null
  const groups = useMemo(() => stateGroups ?? [], [stateGroups])

  const handleToggleGroup = useCallback((groupId: string) => {
    setSelectedGroupIds((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }, [])

  const handleSelectAll = useCallback(() => {
    setSelectedGroupIds(new Set(groups.map((g) => g.id)))
  }, [groups])

  const handleDeselectAll = useCallback(() => {
    setSelectedGroupIds(new Set())
  }, [])

  const clearHealthCheck = useCallback(() => {
    window.clearTimeout(healthCheckRef.current?.timer)
    healthCheckRef.current = null
  }, [])

  const sendHealthCheck = useCallback(() => {
    clearHealthCheck()
    const requestId = generateRequestId()
    const timer = window.setTimeout(() => {
      healthCheckRef.current = null
      dispatch({
        type: "HEALTH_CHECK_RESULT",
        payload: { app: APP_ID, action: "healthCheck.result", success: false, hasGptk: false }
      })
    }, HEALTH_CHECK_TIMEOUT_MS)
    healthCheckRef.current = { requestId, timer }
    sendToServiceWorker({ app: APP_ID, action: "healthCheck", requestId })
  }, [clearHealthCheck])

  // Ends the trash in flight. `confirmed` items are known to be in the trash.
  // `unknown` omitted means every unconfirmed item may or may not be.
  const finishTrash = useCallback(
    (confirmed: string[], unknown?: string[], error?: string) => {
      const pending = pendingTrashRef.current
      if (!pending) return
      pendingTrashRef.current = null
      window.clearTimeout(pending.timer)

      const done = new Set([...pending.confirmed, ...confirmed])
      const doneKeys = [...done]
      const unknownKeys = error
        ? (unknown ?? pending.mediaKeys).filter((key) => !done.has(key))
        : []
      void patchMediaIndex(pending.accountEmail, doneKeys)
        .catch((e) => console.warn("[GPD] Could not update media index:", e))
      dispatch({ type: "TRASH_COMPLETE", trashedKeys: doneKeys })

      let warning: TrashWarning | null = null
      if (error) {
        keepResultsRef.current = true
        const summary = `${done.size} of ${pending.mediaKeys.length} confirmed moved to trash.`
        const rest = unknownKeys.length
          ? `The outcome of ${unknownKeys.length} is unknown. ${CHECK_TRASH_ADVICE}`
          : "The rest were not attempted."
        const message = `Trash interrupted: ${error.replace(/\.$/, "")}. ${summary} ${rest}`
        if (unknownKeys.length) {
          warning = {
            accountEmail: pending.accountEmail, confirmedKeys: doneKeys, unknownKeys, message
          }
          // Never leave unknown items queued for another trash
          const unsure = new Set(unknownKeys)
          const affected = pending.snapshot.groups
            .filter((g) => g.mediaKeys.some((key) => unsure.has(key)))
          setSelectedGroupIds((prev) => {
            const next = new Set(prev)
            for (const g of affected) next.delete(g.id)
            return next
          })
        } else {
          setAccountNotice(message)
        }
      }
      const merged = mergeTrashWarning(
        trashWarningRef.current, warning, pending.accountEmail, done
      )
      setTrashWarning(merged)
      saveTrashWarning(merged)

      if (done.size > 0) {
        const dedupKeys = doneKeys
          .map((key) => pending.snapshot.mediaItems[key]?.dedupKey)
          .filter((key): key is string => !!key)
        setUndoData({
          dedupKeys, count: dedupKeys.length, accountEmail: pending.accountEmail,
          quiet: !!error, snapshot: pending.snapshot
        })
      }
    },
    []
  )

  const finishRestore = useCallback(
    (requestId: string, confirmed: string[], error?: string) => {
      const restore = pendingRestoresRef.current.get(requestId)
      if (!restore) return
      pendingRestoresRef.current.delete(requestId)
      window.clearTimeout(restore.timer)

      const done = new Set([...restore.confirmed, ...confirmed])
      const restored = error
        ? restore.items.filter((item) => done.has(item.dedupKey))
        : restore.items
      if (restored.length) {
        void patchMediaIndex(restore.accountEmail, [], restored)
          .catch((e) => console.warn("[GPD] Could not update media index:", e))
      }
      if (!error) return

      // Optimistic restore already happened in UI; show a non-blocking alert
      console.error("GPD: Restore failed:", error)
      const remaining = restore.undo.dedupKeys.filter((key) => !done.has(key))
      setAccountNotice(
        `Restore failed: ${error.replace(/\.$/, "")}. ` +
        `${restore.undo.dedupKeys.length - remaining.length} of ${restore.undo.dedupKeys.length} confirmed restored; ` +
        "the outcome of the others may be unknown. Check the Google Photos trash."
      )
      // Don't keep showing photos that may still be in the trash as live.
      const current = stateRef.current
      if (!(current.status === "results" && current.groups === restore.restoredGroups)) return
      if (!restore.previous) {
        void clearSavedResults().catch((e) => console.warn("[GPD] Could not clear scan results:", e))
        dispatch({ type: "RESET" })
        sendHealthCheck()
        return
      }
      const mediaItems = { ...restore.previous.mediaItems }
      for (const item of restored) mediaItems[item.mediaKey] = item
      const groups = restored.length
        ? restore.restoredGroups
            .map((g) => ({ ...g, mediaKeys: g.mediaKeys.filter((key) => key in mediaItems) }))
            .filter((g) => g.mediaKeys.length >= 2)
        : restore.previous.groups
      dispatch({ type: "RESTORE_SNAPSHOT", ...restore.previous, mediaItems, groups })
      if (remaining.length) {
        setUndoData({ ...restore.undo, dedupKeys: remaining, count: remaining.length, quiet: true })
      }
    },
    [sendHealthCheck]
  )

  // Times out a silent trash or restore and tells the page to stop further chunks
  const armOperationTimer = useCallback(
    (command: "trashItems" | "restoreItems", requestId: string) =>
      window.setTimeout(() => {
        sendToServiceWorker({
          app: APP_ID, action: "gptkCommand", command: "cancel", requestId
        })
        const error = "Google Photos stopped responding"
        if (command === "restoreItems") finishRestore(requestId, [], error)
        else if (pendingTrashRef.current?.requestId === requestId) finishTrash([], undefined, error)
      }, OPERATION_SILENCE_MS),
    [finishRestore, finishTrash]
  )

  // Listen for messages from service worker
  useEffect(() => {
    // Shared tail of a completed getAllMediaItems fetch, however it arrived
    // (chunked, or as a single legacy gptkResult).
    const failMediaFetch = (error: string, metrics?: MediaFetchMetrics) => {
      clearFetchWatchdog()
      const context = fetchContextRef.current
      currentScanRequestIdRef.current = null
      mediaStreamRef.current = null
      resultChunksRef.current = {}
      scanAbortRef.current?.abort()
      if (context) {
        void context.logger.recordMediaFetch({
          ...context.metrics, ...metrics, totalFetchMs: performance.now() - context.startedAt
        }).then(() => context.logger.finalize("error", { error }))
      }
      dispatch({ type: "SCAN_ERROR", error })
    }

    const completeMediaFetch = async (
      fetched: GpdMediaItem[],
      completion?: GptkMediaCompleteMessage,
      finalTransferMs?: number
    ) => {
      const context = fetchContextRef.current
      if (!context || context.completing || context.requestId !== currentScanRequestIdRef.current) return
      context.completing = true
      clearFetchWatchdog()
      if (completion && context.accountEmail &&
          normalizeAccount(completion.accountEmail) !== normalizeAccount(context.accountEmail)) {
        failMediaFetch("The Google Photos account changed. Reconnect before scanning.")
        return
      }
      const mergeStart = performance.now()
      // A taken-date fetch is an authoritative snapshot. Keep our per-account
      // index and page deduplication without reviving deleted cached items.
      const items = mergeMediaItems(fetched)
      mediaStreamRef.current = null
      const mergeMs = performance.now() - mergeStart
      const saveStart = performance.now()
      // A complete fetch is reusable even if detection is cancelled or finds
      // no duplicates. Never persist a partial stream or a failed refresh.
      try {
        await saveMediaIndex(completion?.accountEmail ?? context.accountEmail, items)
      } catch (error) {
        console.warn("[GPD] Could not save media index:", error)
      }
      const metrics: MediaFetchLog = {
        ...context.metrics, ...completion?.metrics, mergedItems: items.length,
        mergeMs, cacheSaveMs: performance.now() - saveStart, finalTransferMs,
        totalFetchMs: performance.now() - context.startedAt
      }
      context.metrics = metrics
      await context.logger.recordMediaFetch(metrics, items.length)
      console.log("[GPD] media fetch:", metrics)
      if (context.requestId !== currentScanRequestIdRef.current || scanAbortRef.current?.signal.aborted) return
      dispatch({ type: "SCAN_MEDIA_FETCHED", mediaItems: items })
      void runDuplicateDetection(items, scanAbortRef.current!.signal)
    }

    const listener = (message: AppMessage, sender: chrome.runtime.MessageSender) => {
      if (message?.app !== APP_ID) return
      // The bridge content script sends GPTK results via chrome.runtime.sendMessage,
      // which broadcasts to ALL extension contexts — so this listener fires twice:
      // once directly from the bridge (sender.tab set) and once via the service
      // worker relay (no sender.tab). Ignore direct bridge deliveries to avoid
      // processing each result twice.
      if (sender.tab) return

      switch (message.action) {
        case "healthCheck.result": {
          const msg = message as HealthCheckResultMessage
          // Late answer to a superseded or timed-out check
          if (msg.requestId && msg.requestId !== healthCheckRef.current?.requestId) break
          clearHealthCheck()
          // Swallow early "failed" results and retry — when the app tab opens
          // before the bridge content script has fully loaded on a fresh
          // photos.google.com tab, or when the service worker has just woken
          // up from MV3 idle, the first probe often misses. Without this the
          // user sees a spurious "disconnected" flash and has to manually hit
          // Retry. We give up after a few attempts and let the reducer show
          // the error.
          if (
            !msg.success &&
            msg.reason !== "no_tab" &&
            healthCheckAttemptsRef.current < HEALTH_CHECK_MAX_ATTEMPTS - 1
          ) {
            healthCheckAttemptsRef.current++
            const delay = 400 * Math.pow(2, healthCheckAttemptsRef.current - 1)
            window.setTimeout(sendHealthCheck, delay)
            return
          }
          if (msg.success) healthCheckAttemptsRef.current = 0
          dispatch({
            type: "HEALTH_CHECK_RESULT",
            payload: msg
          })
          break
        }
        case "gptkMediaPage":
        case "gptkMediaComplete": {
          if (message.requestId !== currentScanRequestIdRef.current || fetchContextRef.current?.completing) break
          armFetchWatchdog()
          try {
            mediaStreamRef.current ??= new MediaStream()
            const result = mediaStreamRef.current.accept(message)
            if (result) void completeMediaFetch(result.items, result.completion, result.finalTransferMs)
          } catch (error) {
            failMediaFetch(String(error))
          }
          break
        }
        case "gptkResultChunk": {
          const chunk = message as GptkResultChunkMessage
          if (chunk.command !== "getAllMediaItems" || fetchContextRef.current?.completing) break
          // Drop stale chunks from scans that were killed/cancelled
          if (chunk.requestId !== currentScanRequestIdRef.current) {
            console.warn(
              `[GPD] Dropping stale result chunk for requestId ${chunk.requestId} (active: ${currentScanRequestIdRef.current})`
            )
            break
          }
          const buffers = resultChunksRef.current
          let buf = buffers[chunk.requestId]
          if (!buf) {
            buf = {
              chunks: new Array(chunk.totalChunks),
              received: 0,
              total: chunk.totalChunks
            }
            buffers[chunk.requestId] = buf
          }
          armFetchWatchdog()
          // Ignore a duplicate delivery of the same index
          if (buf.chunks[chunk.chunkIndex] !== undefined) break
          buf.chunks[chunk.chunkIndex] = chunk.data as GpdMediaItem[]
          buf.received++
          if (buf.received < buf.total) break

          delete buffers[chunk.requestId]
          const items = buf.chunks.flat()
          console.log(
            `[GPD] reassembled ${items.length} media items from ${buf.total} chunk(s)`
          )
          completeMediaFetch(items)
          break
        }
        case "gptkResult": {
          const result = message as GptkResultMessage
          if (result.command === "getAllMediaItems") {
            if (fetchContextRef.current?.completing) break
            // Drop stale results from scans that were killed/cancelled — their
            // GPTK request may have still been in-flight and arrives late
            if (result.requestId !== currentScanRequestIdRef.current) {
              console.warn(
                `[GPD] Dropping stale getAllMediaItems result for requestId ${result.requestId} (active: ${currentScanRequestIdRef.current})`
              )
              break
            }
            if (result.success) {
              completeMediaFetch(result.data as GpdMediaItem[])
            } else {
              failMediaFetch(result.error || "Scan failed", result.mediaFetchMetrics)
            }
          } else if (result.command === "trashItems") {
            // Results for timed-out or superseded requests are ignored
            if (result.requestId !== pendingTrashRef.current?.requestId) break
            const data = result.data as
              { trashedKeys?: string[]; unknownKeys?: string[] } | undefined
            finishTrash(
              data?.trashedKeys ?? [],
              data?.unknownKeys,
              result.success ? undefined : result.error || "Trash failed"
            )
          } else if (result.command === "restoreItems") {
            const data = result.data as { restoredKeys?: string[] } | undefined
            finishRestore(
              result.requestId,
              data?.restoredKeys ?? [],
              result.success ? undefined : result.error || "unknown error"
            )
          }
          break
        }
        case "gptkLog":
          if ((message as { level?: string }).level === "error") {
            const closed = "the Google Photos tab was closed"
            for (const requestId of [...pendingRestoresRef.current.keys()]) {
              finishRestore(requestId, [], closed)
            }
            if (pendingTrashRef.current) finishTrash([], undefined, closed)
            else if (!keepResultsRef.current) dispatch({ type: "GP_TAB_CLOSED" })
          }
          break
        case "gptkProgress": {
          const progress = message as GptkProgressMessage
          if (progress.command === undefined &&
              (progress.requestId !== currentScanRequestIdRef.current || fetchContextRef.current?.completing)) break
          // Any fetch progress means the GP tab is still alive — reset the
          // silence timer.
          if (
            progress.command === undefined &&
            currentScanRequestIdRef.current !== null
          ) {
            armFetchWatchdog()
          }
          if (progress.command === "trashItems") {
            const pending = pendingTrashRef.current
            if (progress.requestId !== pending?.requestId) break
            console.log(`[GPD] trash progress: ${progress.itemsProcessed}`)
            for (const key of progress.completedKeys ?? []) pending.confirmed.add(key)
            window.clearTimeout(pending.timer)
            pending.timer = armOperationTimer("trashItems", pending.requestId)
            saveTrashWarning(mergeTrashWarning(trashWarningRef.current, {
              accountEmail: pending.accountEmail,
              confirmedKeys: [...pending.confirmed],
              unknownKeys: pending.mediaKeys.filter((key) => !pending.confirmed.has(key)),
              message: INTERRUPTED_MESSAGE
            }, pending.accountEmail, pending.confirmed))
            dispatch({ type: "TRASH_PROGRESS", trashedSoFar: progress.itemsProcessed })
          } else if (progress.command === "restoreItems") {
            const restore = pendingRestoresRef.current.get(progress.requestId)
            if (!restore) break
            console.log(`[GPD] restore progress: ${progress.itemsProcessed}`)
            for (const key of progress.completedKeys ?? []) restore.confirmed.add(key)
            window.clearTimeout(restore.timer)
            restore.timer = armOperationTimer("restoreItems", progress.requestId)
          } else {
            dispatch({ type: "SCAN_PROGRESS", payload: progress })
          }
          break
        }
      }
    }

    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [armFetchWatchdog, clearFetchWatchdog, armOperationTimer, clearHealthCheck,
      finishRestore, finishTrash, sendHealthCheck])

  // Keep refs so async callbacks always see latest values
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const stateRef = useRef(state)
  stateRef.current = state

  // Run MediaPipe duplicate detection on fetched media items
  const runDuplicateDetection = useCallback(
    async (items: GpdMediaItem[], signal: AbortSignal) => {
      const logger = scanLoggerRef.current
      const requestId = currentScanRequestIdRef.current
      try {
        const onProgressCallback = (progress: DetectionProgress) => {
          dispatch({
            type: "SCAN_PROGRESS",
            phase: progress.phase,
            totalItems: progress.total,
            payload: {
              app: APP_ID,
              action: "gptkProgress",
              requestId: "",
              itemsProcessed: progress.current,
              message: `${progress.phase}: ${progress.current}/${progress.total}`
            }
          })
        }

        const { groups, bucketsSplit, skipped } =
          settingsRef.current.scanMode === "smart"
            ? await smartDetectDuplicates(
                items,
                settingsRef.current.similarityThreshold,
                (settingsRef.current.smartWindowSec ?? 1) * 1000,
                onProgressCallback,
                signal,
                logger
              )
            : await (async () => {
                const result = await fullDetectDuplicates(
                  items,
                  settingsRef.current.similarityThreshold,
                  onProgressCallback,
                  signal,
                  logger
                )
                return { groups: result.groups, bucketsSplit: 0, skipped: result.skipped }
              })()

        await logger.finalize("complete", { groupsFound: groups.length })
        if (requestId !== currentScanRequestIdRef.current || signal.aborted) return
        currentScanRequestIdRef.current = null

        const mediaItemMap: Record<string, GpdMediaItem> = {}
        for (const item of items) {
          mediaItemMap[item.mediaKey] = item
        }

        setSelectedGroupIds(new Set(groups.map((g) => g.id)))
        setKeptOverrides({})
        // An older undo belongs to the previous results
        setUndoData(null)
        // A full fetch reflects what is really in the library now
        setTrashWarning(null)
        saveTrashWarning(null)
        dispatch({
          type: "SCAN_COMPLETE",
          mediaItems: mediaItemMap,
          groups,
          bucketsSplit,
          skipped,
          resultsId: requestId ?? undefined
        })
        // Refresh account email after scan — the email in state may be stale
        // if the user switched accounts since the last health check.
        sendHealthCheck()
      } catch (error) {
        if (requestId !== currentScanRequestIdRef.current) return
        currentScanRequestIdRef.current = null
        if (error instanceof DOMException && error.name === "AbortError") {
          await logger.finalize("cancelled")
          dispatch({ type: "SCAN_CANCELLED" })
        } else {
          await logger.finalize("error", { error: String(error) })
          dispatch({
            type: "SCAN_ERROR",
            error: `Duplicate detection failed: ${error}`
          })
        }
      }
    },
    []
  )

  // Stop the fetch watchdog if the app tab goes away mid-scan
  useEffect(() => () => {
    clearFetchWatchdog()
    clearHealthCheck()
    window.clearTimeout(pendingTrashRef.current?.timer)
    for (const restore of pendingRestoresRef.current.values()) window.clearTimeout(restore.timer)
    scanAbortRef.current?.abort()
    disposeEmbeddingWorkers()
  }, [clearFetchWatchdog, clearHealthCheck])

  // Health check on mount + recover any scan log entry orphaned by a page reload
  useEffect(() => {
    sendHealthCheck()
    scanLoggerRef.current.recoverStale()
  }, [sendHealthCheck])

  // Load saved settings and results on mount
  useEffect(() => {
    let active = true
    chrome.storage.local.get(
      ["settings", "scanResults", "selections", TRASH_WARNING_KEY],
      async (result: Partial<StoredState> & { trashWarning?: TrashWarning }) => {
        if (!active) return
        if (result.settings) {
          setSettings(result.settings)
        }
        const warning = result.trashWarning
        if (warning) setTrashWarning(warning)
        if (result.scanResults?.totalItems && Array.isArray(result.scanResults.groups)) {
          const saved = await hydrateSavedResults(result.scanResults).catch(() => null)
          if (!active) return
          const current = stateRef.current
          const currentAccount = "accountEmail" in current ? normalizeAccount(current.accountEmail) : ""
          const savedAccount = normalizeAccount(saved?.accountEmail)
          const canRestore = currentScanRequestIdRef.current === null &&
            ["connecting", "connected", "disconnected"].includes(current.status) &&
            !(currentAccount && savedAccount && currentAccount !== savedAccount)
          if (saved && canRestore) {
            // The app may have closed mid-trash, before results were updated
            const sameAccount = normalizeAccount(warning?.accountEmail) === savedAccount
            const gone = new Set(sameAccount ? warning?.confirmedKeys : [])
            const unsure = new Set(sameAccount ? warning?.unknownKeys : [])
            const mediaItems = Object.fromEntries(
              Object.entries<GpdMediaItem>(saved.mediaItems)
                .filter(([key]) => !gone.has(key))
            )
            const savedGroups = gone.size
              ? saved.groups
                  .map((g) => ({ ...g, mediaKeys: g.mediaKeys.filter((key) => !gone.has(key)) }))
                  .filter((g) => g.mediaKeys.length >= 2)
              : saved.groups
            const validIds = new Set<string>(savedGroups.map((g) => g.id))
            const selections = result.selections
            // Group ids repeat between scans, so choices saved for other
            // results are ignored and nothing is preselected for trash.
            const matching = selections && selections.resultsId === saved.resultsId
              ? selections : undefined
            const selected = selections
              ? (matching?.selectedGroupIds ?? []).filter((id) => validIds.has(id))
              : [...validIds]
            const unsureIds = new Set(savedGroups
              .filter((g) => g.mediaKeys.some((key) => unsure.has(key)))
              .map((g) => g.id))
            setSelectedGroupIds(new Set<string>(selected.filter((id) => !unsureIds.has(id))))
            setKeptOverrides(Object.fromEntries(
              Object.entries(matching?.keptOverrides ?? {})
                .filter(([id]) => validIds.has(id))
                .map(([id, keys]) => [id, new Set(keys)])
            ))
            dispatch({
              type: "LOAD_SAVED_RESULTS", mediaItems,
              groups: savedGroups, totalItems: saved.totalItems,
              bucketsSplit: saved.bucketsSplit, accountEmail: saved.accountEmail,
              skipped: saved.skipped, resultsId: saved.resultsId
            })
          }
        }
        setStorageChecked(true)
      }
    )
    return () => { active = false }
  }, [])

  // Persist scan results when they change (after scan or trash)
  const mediaItems = state.status === "results" ? state.mediaItems : null

  // Stable default kept sets (one per group, only changes when groups or mediaItems change).
  // All favorites, else: original quality > resolution > oldest upload date.
  const defaultKeptSets = useMemo(
    () => new Map(groups.map((g) => [g.id, defaultKeptSet(g, mediaItems)])),
    [groups, mediaItems]
  )

  const getKept = useCallback(
    (group: DuplicateGroup): Set<string> =>
      resolveKeptSet(
        keptOverrides[group.id],
        group,
        defaultKeptSets.get(group.id) ?? new Set([group.originalMediaKey])
      ),
    [keptOverrides, defaultKeptSets]
  )

  // Per-group kept sets: overridden groups use the live override Set (changes only for
  // the toggled group); unoverridden groups reuse the stable default Set from above so
  // React.memo on DuplicateGroupRow skips re-renders for unaffected rows.
  const keptByGroupId = useMemo(
    () => new Map(groups.map((g) => [g.id, getKept(g)])),
    [groups, getKept]
  )

  const handleToggleKept = useCallback(
    (group: DuplicateGroup, mediaKey: string) => {
      setKeptOverrides((prev) => {
        const current = resolveKeptSet(
          prev[group.id],
          group,
          defaultKeptSets.get(group.id) ?? new Set([group.originalMediaKey])
        )
        // Prevent removing the last kept item
        if (current.has(mediaKey) && current.size === 1) return prev
        const next = new Set(current)
        if (next.has(mediaKey)) {
          next.delete(mediaKey)
        } else {
          next.add(mediaKey)
        }
        return { ...prev, [group.id]: next }
      })
    },
    [defaultKeptSets]
  )
  const totalItems = state.status === "results" ? state.totalItems : 0
  const bucketsSplit = state.status === "results" || state.status === "trashing"
    ? state.bucketsSplit : 0
  const skipped = state.status === "results" || state.status === "trashing"
    ? state.skipped ?? 0 : 0
  const resultsId = state.status === "results" || state.status === "trashing"
    ? state.resultsId : undefined
  const handleTrashWholeGroup = useCallback((group: DuplicateGroup) => {
    setKeptOverrides((prev) => toggleWholeGroupTrashed(prev, group.id))
  }, [])
  const accountEmailForStorage = state.status === "results" ? state.accountEmail : undefined
  useEffect(() => {
    if (!mediaItems) return
    // Keep an empty result that left photos uncompared, so the notice survives
    if (groups.length > 0 || skipped > 0) {
      void persistSavedResults({
        mediaItems, groups, scanDate: Date.now(), totalItems, bucketsSplit,
        skipped, resultsId,
        accountEmail: accountEmailForStorage,
      }).catch((error) => console.warn("[GPD] Could not save scan results:", error))
    } else {
      // All duplicates removed — clear saved results so next open starts fresh
      void clearSavedResults().catch((error) => console.warn("[GPD] Could not clear scan results:", error))
    }
  }, [groups, mediaItems, totalItems, bucketsSplit, skipped, resultsId, accountEmailForStorage])

  // Persist selections when they change (only while results are showing)
  useEffect(() => {
    if (state.status !== "results") return
    if (groups.length === 0) {
      chrome.storage.local.remove("selections")
      return
    }
    const validIds = new Set(groups.map((g) => g.id))
    chrome.storage.local.set({
      selections: {
        resultsId,
        selectedGroupIds: [...selectedGroupIds].filter((id) => validIds.has(id)),
        keptOverrides: Object.fromEntries(
          Object.entries(keptOverrides)
            .filter(([k]) => validIds.has(k))
            .map(([k, v]) => [k, [...v]])
        ),
      },
    })
  }, [selectedGroupIds, keptOverrides, state.status, groups, resultsId])

  // Save settings on change
  useEffect(() => {
    chrome.storage.local.set({ settings })
  }, [settings])

  const handleStartScan = useCallback(async () => {
    const before = stateRef.current
    if (!("accountEmail" in before && normalizeAccount(before.accountEmail))) {
      setAccountNotice(UNKNOWN_ACCOUNT_MESSAGE)
      return
    }
    setAccountNotice(null)
    setUndoData(null)
    keepResultsRef.current = false

    // Cancel any in-progress scan
    scanAbortRef.current?.abort()
    scanAbortRef.current = new AbortController()

    const requestId = generateRequestId()
    currentScanRequestIdRef.current = requestId
    // Drop any partially reassembled result from a previous scan
    resultChunksRef.current = {}
    const currentState = stateRef.current
    const hasGptk = currentState.status === "connected" ? currentState.hasGptk : true
    const accountEmail =
      currentState.status === "connected" || currentState.status === "results"
        ? currentState.accountEmail
        : undefined
    dispatch({ type: "SCAN_STARTED", requestId, hasGptk, accountEmail })

    console.log(
      `[GPD] starting scan: mode=${settings.scanMode}, threshold=${settings.similarityThreshold}, thumbnailConcurrency=16`
    )

    const startedAt = performance.now()
    const logger = new ScanLogger()
    scanLoggerRef.current = logger
    const context = {
      requestId, accountEmail, startedAt, completing: false, logger,
      metrics: { mode: "full", cacheLoadMs: 0, cachedItems: 0, totalFetchMs: 0 } as MediaFetchLog
    }
    fetchContextRef.current = context
    mediaStreamRef.current = null
    await logger.start(0, undefined, requestId)
    if (requestId !== currentScanRequestIdRef.current) return
    context.metrics.totalFetchMs = performance.now() - startedAt
    await logger.recordMediaFetch(context.metrics)
    if (requestId !== currentScanRequestIdRef.current) return
    console.log(`[GPD] media index: ${context.metrics.cachedItems} cached, ${context.metrics.mode} refresh`)

    armFetchWatchdog()
    sendToServiceWorker({
      app: APP_ID,
      action: "gptkCommand",
      command: "getAllMediaItems",
      requestId,
      args: {
        dateRange: settings.dateRange,
        accountEmail,
        streamResults: true
      }
    })
  }, [settings, armFetchWatchdog])

  const handleTrash = useCallback(() => {
    if (state.status !== "results") return
    if (!normalizeAccount(state.accountEmail)) {
      setAccountNotice(UNKNOWN_ACCOUNT_MESSAGE)
      return
    }

    const dedupKeys: string[] = []
    const mediaKeysToTrash: string[] = []
    for (const group of state.groups) {
      if (!selectedGroupIds.has(group.id)) continue
      const keptSet = getKept(group)
      for (const key of group.mediaKeys) {
        if (keptSet.has(key)) continue
        const item = state.mediaItems[key]
        if (item?.dedupKey) {
          dedupKeys.push(item.dedupKey)
          mediaKeysToTrash.push(key)
        }
      }
    }

    if (dedupKeys.length === 0) return
    const fullyTrashedGroups = countFullyTrashedGroups(state.groups, selectedGroupIds, getKept)
    setTrashConfirm({ dedupKeys, mediaKeysToTrash, fullyTrashedGroups })
  }, [state, selectedGroupIds, getKept])

  const handleTrashConfirmed = useCallback(() => {
    if (!trashConfirm || state.status !== "results") return
    const { dedupKeys, mediaKeysToTrash } = trashConfirm
    setTrashConfirm(null)

    const requestId = generateRequestId()

    keepResultsRef.current = false
    pendingTrashRef.current = {
      requestId,
      accountEmail: state.accountEmail,
      mediaKeys: mediaKeysToTrash,
      confirmed: new Set(),
      timer: armOperationTimer("trashItems", requestId),
      // Captured for undo
      snapshot: {
        mediaItems: state.mediaItems,
        groups: state.groups,
        totalItems: state.totalItems,
        skipped: state.skipped,
        resultsId: state.resultsId
      }
    }
    // Stored up front in case the app closes before the outcome arrives
    saveTrashWarning(mergeTrashWarning(trashWarningRef.current, {
      accountEmail: state.accountEmail,
      confirmedKeys: [],
      unknownKeys: mediaKeysToTrash,
      message: INTERRUPTED_MESSAGE
    }, state.accountEmail, new Set()))

    dispatch({
      type: "TRASH_STARTED",
      totalToTrash: dedupKeys.length,
      mediaItems: state.mediaItems,
      groups: state.groups,
      totalItems: state.totalItems
    })

    sendToServiceWorker({
      app: APP_ID,
      action: "gptkCommand",
      command: "trashItems",
      requestId,
      args: { dedupKeys, mediaKeysToTrash, accountEmail: state.accountEmail }
    })
  }, [trashConfirm, state, armOperationTimer])

  const handleCancelScan = useCallback(() => {
    scanAbortRef.current?.abort()
    clearFetchWatchdog()
    currentScanRequestIdRef.current = null
    resultChunksRef.current = {}
    mediaStreamRef.current = null
    const context = fetchContextRef.current
    if (context) {
      const log = !context.completing
        ? context.logger.recordMediaFetch({ ...context.metrics, totalFetchMs: performance.now() - context.startedAt })
        : Promise.resolve()
      void log.then(() => context.logger.finalize("cancelled"))
    }
    dispatch({ type: "SCAN_CANCELLED" })
  }, [clearFetchWatchdog])

  const handleReset = useCallback(() => {
    clearFetchWatchdog()
    currentScanRequestIdRef.current = null
    resultChunksRef.current = {}
    dispatch({ type: "RESET" })
    setAccountNotice(null)
    setUndoData(null)
    keepResultsRef.current = false
    healthCheckAttemptsRef.current = 0
    sendHealthCheck()
  }, [clearFetchWatchdog, sendHealthCheck])

  // Undo belongs to one account; drop it when another one signs in
  const signedInAccount = "accountEmail" in state ? normalizeAccount(state.accountEmail) : ""
  useEffect(() => {
    if (signedInAccount && undoData &&
        normalizeAccount(undoData.accountEmail) !== signedInAccount) {
      setUndoData(null)
    }
  }, [signedInAccount, undoData])

  const handleUndo = useCallback(() => {
    if (!undoData) return
    const current = stateRef.current
    const account = normalizeAccount(undoData.accountEmail)
    const signedIn = "accountEmail" in current ? normalizeAccount(current.accountEmail) : ""
    if (!account) {
      setAccountNotice(UNKNOWN_ACCOUNT_MESSAGE)
      return
    }
    if (signedIn && signedIn !== account) {
      setAccountNotice(`Switch back to ${undoData.accountEmail} to restore these items.`)
      return
    }
    if (current.status !== "results" && current.status !== "connected") {
      setAccountNotice("Reconnect to Google Photos, or restore from the Google Photos trash.")
      return
    }
    setAccountNotice(null)
    // Optimistically restore the UI to the pre-trash state
    dispatch({
      type: "RESTORE_SNAPSHOT",
      mediaItems: undoData.snapshot.mediaItems,
      groups: undoData.snapshot.groups,
      totalItems: undoData.snapshot.totalItems,
      skipped: undoData.snapshot.skipped,
      resultsId: undoData.snapshot.resultsId,
      accountEmail: undoData.accountEmail
    })
    // Only a successful restore updates the independent library index.
    const requestId = generateRequestId()
    const restoredDedupKeys = new Set(undoData.dedupKeys)
    pendingRestoresRef.current.set(requestId, {
      accountEmail: undoData.accountEmail,
      items: Object.values(undoData.snapshot.mediaItems).filter((item) => restoredDedupKeys.has(item.dedupKey)),
      restoredGroups: undoData.snapshot.groups,
      confirmed: new Set(),
      timer: armOperationTimer("restoreItems", requestId),
      previous: current.status === "results"
        ? { mediaItems: current.mediaItems, groups: current.groups, totalItems: current.totalItems }
        : undefined,
      undo: undoData
    })
    sendToServiceWorker({
      app: APP_ID,
      action: "gptkCommand",
      command: "restoreItems",
      requestId,
      args: { dedupKeys: undoData.dedupKeys, accountEmail: undoData.accountEmail }
    })
    setUndoData(null)
  }, [undoData, armOperationTimer])

  const handleUndoClose = useCallback(() => {
    setUndoData(null)
  }, [])

  // Fire confetti when trash completes
  useEffect(() => {
    if (!undoData || undoData.quiet) return
    confetti({
      particleCount: 200,
      spread: 100,
      origin: { y: 0.7 }
    })
  }, [undoData])

  // Compute duplicate count for ActionBar
  const duplicateCount =
    state.status === "results"
      ? groups.reduce((sum, group) => {
          if (!selectedGroupIds.has(group.id)) return sum
          const keptSet = keptByGroupId.get(group.id)!
          return sum + group.mediaKeys.filter((k) => !keptSet.has(k)).length
        }, 0)
      : 0

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />

      {/* Sticky header */}
      <AppBar position="sticky">
        <Toolbar>
          <Typography variant="h6" fontWeight={600} sx={{ flexGrow: 1 }}>
            Google Photos Deduper
          </Typography>
          {"accountEmail" in state && state.accountEmail && (
            <Typography variant="body2" sx={{ opacity: 0.8 }}>
              Signed in as {state.accountEmail}
            </Typography>
          )}
        </Toolbar>
      </AppBar>

      {/* Main content */}
      <Box
        component="main"
        sx={{ maxWidth: 1200, mx: "auto", px: 3, minHeight: "60vh" }}>
        {accountNotice && (
          <Alert severity="error" sx={{ mt: 2 }} onClose={() => setAccountNotice(null)}>
            {accountNotice}
          </Alert>
        )}
        {trashWarning &&
          (state.status === "connected" || state.status === "results" ||
            state.status === "disconnected") && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              {trashWarning.message}
            </Alert>
          )}
        {(state.status === "connected" || state.status === "results") &&
          !normalizeAccount(state.accountEmail) && (
            <Alert
              severity="warning"
              sx={{ mt: 2 }}
              action={
                <Button color="inherit" size="small" onClick={handleReset}>
                  Reconnect
                </Button>
              }>
              {state.status === "results"
                ? "These saved results are not linked to a Google account, so nothing can be trashed. Reconnect and scan again."
                : UNKNOWN_ACCOUNT_MESSAGE}
            </Alert>
          )}
        {state.status === "results" && skipped > 0 && storageChecked && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {skipped === 1
              ? "1 photo could not be processed and was not compared."
              : `${skipped.toLocaleString()} photos could not be processed and were not compared.`}{" "}
            A rescan may find more duplicates.
          </Alert>
        )}
        {state.status === "connecting" && (
          <Box sx={{ display: "flex", justifyContent: "center", pt: 10 }}>
            <CircularProgress disableShrink />
          </Box>
        )}

        {state.status === "disconnected" && (
          <Box
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              pt: 8,
              gap: 2
            }}>
            <Alert severity="error" sx={{ maxWidth: 480, width: "100%" }}>
              {state.error}
            </Alert>
            <Box sx={{ display: "flex", gap: 1 }}>
              <Button
                variant="contained"
                href="https://photos.google.com/login"
                target="_blank"
                rel="noopener noreferrer">
                Open Google Photos
              </Button>
              <Button variant="outlined" onClick={handleReset}>
                Retry Connection
              </Button>
            </Box>
            <Typography variant="caption" color="text.secondary">
              Return here once Google Photos is open and you're signed in.
            </Typography>
          </Box>
        )}

        {state.status === "connected" && (
          <ScanConfig
            settings={settings}
            onSettingsChange={setSettings}
            onStartScan={handleStartScan}
            hasGptk={state.hasGptk}
          />
        )}

        {state.status === "scanning" && (
          <ScanProgress
            phase={state.phase}
            itemsProcessed={state.itemsProcessed}
            totalEstimate={state.totalEstimate}
            countLabel={
              state.phase === "detecting_duplicates" && settings.scanMode === "full"
                ? "checks completed"
                : undefined
            }
            message={state.message}
            oldestTakenAt={state.oldestTakenAt}
            onCancel={handleCancelScan}
          />
        )}

        {state.status === "results" && groups.length === 0 && storageChecked && (
          <Box
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              pt: 8,
              gap: 2
            }}>
            <Typography variant="h6" color="text.secondary">
              No duplicates found in your library.
            </Typography>
            {!!bucketsSplit && (
              <Alert severity="info" sx={{ maxWidth: 480 }}>
                {bucketsSplit} large time groups were split to keep the scan fast.
                Duplicates spanning a split may be missed. Narrow the time window
                to compare fewer photos at once.
              </Alert>
            )}
            <Button variant="contained" onClick={handleReset}>
              Back to Scan
            </Button>
          </Box>
        )}

        {state.status === "results" && groups.length > 0 && (
          <>
            <ActionBar
              totalItems={state.totalItems}
              groupCount={groups.length}
              duplicateCount={duplicateCount}
              onSelectAll={handleSelectAll}
              onDeselectAll={handleDeselectAll}
              onTrash={handleTrash}
              onRescan={handleReset}
            />
            <DuplicateGroups
              groups={state.groups}
              mediaItems={state.mediaItems}
              selectedGroupIds={selectedGroupIds}
              onToggleGroup={handleToggleGroup}
              keptByGroupId={keptByGroupId}
              onToggleKept={handleToggleKept}
              onTrashWholeGroup={handleTrashWholeGroup}
              bucketsSplit={state.bucketsSplit}
            />
          </>
        )}

        {state.status === "trashing" && (
          <Box sx={{ maxWidth: 480, mx: "auto", p: 4 }}>
            <Typography variant="h5" fontWeight={600} gutterBottom>
              Moving to Trash
            </Typography>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 2 }}>
              <CircularProgress size={14} thickness={5} />
              <Typography variant="body2" color="text.secondary">
                {state.trashedSoFar > 0
                  ? `${state.trashedSoFar.toLocaleString()} of ${state.totalToTrash.toLocaleString()} moved`
                  : "Starting…"}
              </Typography>
            </Box>
            <LinearProgress
              variant={state.trashedSoFar > 0 ? "determinate" : "indeterminate"}
              value={Math.round((state.trashedSoFar / state.totalToTrash) * 100)}
            />
          </Box>
        )}
      </Box>

      {/* Trash confirm dialog */}
      <Dialog open={!!trashConfirm} onClose={() => setTrashConfirm(null)}>
        <DialogTitle>Move to Trash</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Move {trashConfirm?.dedupKeys.length} duplicate
            {trashConfirm?.dedupKeys.length !== 1 ? "s" : ""} to trash? You can
            restore them from the Google Photos trash.
          </DialogContentText>
          {trashConfirm?.mediaKeysToTrash.some((key) =>
            trashWarning?.unknownKeys.includes(key)) && (
            <DialogContentText sx={{ mt: 2 }} color="error">
              Some of these were part of an interrupted trash and their state is
              unknown. {CHECK_TRASH_ADVICE}
            </DialogContentText>
          )}
          {!!trashConfirm?.fullyTrashedGroups && (
            <DialogContentText sx={{ mt: 2 }} color="error">
              {trashConfirm.fullyTrashedGroups} group
              {trashConfirm.fullyTrashedGroups !== 1 ? "s" : ""} will be removed
              entirely — no copy will be kept.
            </DialogContentText>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTrashConfirm(null)}>Cancel</Button>
          <Button
            onClick={handleTrashConfirmed}
            variant="contained"
            color="error">
            Move to Trash
          </Button>
        </DialogActions>
      </Dialog>

      {/* Undo trash snackbar */}
      <Snackbar
        open={!!undoData}
        autoHideDuration={null}
        onClose={handleUndoClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
        message={
          undoData
            ? `${undoData.count} item${undoData.count !== 1 ? "s" : ""} moved to trash`
            : ""
        }
        action={
          <>
            <Button color="secondary" size="small" onClick={handleUndo}>
              Undo
            </Button>
            <IconButton size="small" color="inherit" onClick={handleUndoClose}>
              <CloseIcon fontSize="small" />
            </IconButton>
          </>
        }
      />
    </ThemeProvider>
  )
}
