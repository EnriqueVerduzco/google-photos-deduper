import type { MediaFetchMetrics } from "./types"

// Scan performance and error log — persisted incrementally to chrome.storage.local.
//
// chrome.storage.local is backed by LevelDB on disk and survives page reloads,
// extension reloads, and browser restarts. The active scan is written after each
// phase so that page reloads are captured even if the scan never completes.
//
// Reading logs from the extension console:
//   chrome.storage.local.get("scanLogs", console.log)
//
// Exporting to a file (run in the extension console):
//   chrome.storage.local.get("scanLogs", ({ scanLogs }) => {
//     const a = document.createElement("a")
//     a.href = URL.createObjectURL(new Blob([JSON.stringify(scanLogs, null, 2)], { type: "application/json" }))
//     a.download = "gpd-scan-logs.json"
//     a.click()
//   })

export interface StableEstimate {
  /** Phase name (matches DetectionProgress.phase). */
  phase: string
  /** Estimated total duration for this phase in ms. */
  estimatedMs: number
  /** Progress % through the phase when stability was first reached. */
  atPercent: number
}

export interface PhaseTimings {
  loadCachedEmbeddingsMs?: number
  fetchMediaItemsMs?: number
  fetchThumbnailsMs?: number
  computeEmbeddingsMs?: number
  communityDetectionMs?: number
}

export interface ThumbnailDownloadMetrics {
  /** Configured maximum number of simultaneous requests. */
  concurrency: number
  /** Total network attempts, including retries. */
  attempts: number
  /** Items downloaded successfully. */
  successes: number
  /** Items that still failed after retry handling. */
  failures: number
  /** Non-2xx HTTP responses observed across all attempts. */
  httpStatusFailures: number
  /** HTTP 429 responses, tracked separately to make throttling visible. */
  throttledResponses: number
  /** Per-attempt timeouts observed across all attempts. */
  timeouts: number
  /** Follow-up attempts made after a transient failure. */
  retries: number
  elapsedMs: number
  /** Successful thumbnail downloads divided by elapsed wall-clock seconds. */
  effectivePerSecond: number
}

export interface MediaFetchLog extends Partial<MediaFetchMetrics> {
  mode: "incremental" | "full"
  cacheLoadMs: number
  cachedItems: number
  mergedItems?: number
  mergeMs?: number
  cacheSaveMs?: number
  finalTransferMs?: number
  totalFetchMs: number
}

export type ScanStatus = "complete" | "cancelled" | "error" | "killed_by_reload"

export interface ScanLogEntry {
  timestamp: number
  status: ScanStatus
  totalItems: number
  /** Photos-only candidates (videos excluded). */
  candidates: number
  /** Candidates whose embedding was already in the IndexedDB cache. */
  cacheHits: number
  phaseTimings: PhaseTimings
  mediaFetch?: MediaFetchLog
  thumbnailDownloads?: ThumbnailDownloadMetrics
  /** Wall-clock ms from scan start to termination (success or otherwise). */
  totalMs: number
  groupsFound?: number
  error?: string
  stableEstimates: StableEstimate[]
}

// ============================================================
// Storage keys
// ============================================================

const ACTIVE_KEY = "scanLogActive"
const LOG_KEY = "scanLogs"
const MAX_ENTRIES = 50

interface ActiveScanEntry {
  startedAt: number
  totalItems: number
  candidates: number
  cacheHits: number
  phaseTimings: PhaseTimings
  mediaFetch?: MediaFetchLog
  thumbnailDownloads?: ThumbnailDownloadMetrics
  stableEstimates: StableEstimate[]
  /** Tab that owns the scan; used only where Web Locks are unavailable. */
  owner?: string
  updatedAt?: number
}

// ============================================================
// Cross-tab coordination
// ============================================================

const LOG_LOCK = "gpd-scan-log"
const SCAN_LOCK_PREFIX = "gpd-scan:"
// Without Web Locks, another tab's entry this old is considered abandoned
const ABANDONED_MS = 60 * 60 * 1000

let queue: Promise<unknown> = Promise.resolve()

/** Serializes every read-modify-write of the log keys, across tabs if possible. */
function withLogLock(task: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks
  if (locks) return locks.request(LOG_LOCK, task) as Promise<void>
  const result = queue.then(task)
  queue = result.catch(() => {})
  return result
}

/** Survives a reload of this tab, and differs between tabs. */
function tabId(): string {
  try {
    let id = sessionStorage.getItem("gpdTabId")
    if (!id) {
      id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      sessionStorage.setItem("gpdTabId", id)
    }
    return id
  } catch {
    return "unknown"
  }
}

/** Active scans by scan id. */
async function readActive(): Promise<Record<string, ActiveScanEntry>> {
  const stored = await chrome.storage.local.get(ACTIVE_KEY)
  const value = stored[ACTIVE_KEY]
  if (!value) return {}
  // Earlier versions stored a single unscoped entry
  return "startedAt" in value ? { legacy: value } : { ...value }
}

async function writeActive(active: Record<string, ActiveScanEntry>): Promise<void> {
  if (Object.keys(active).length) {
    await chrome.storage.local.set({ [ACTIVE_KEY]: active })
  } else {
    await chrome.storage.local.remove(ACTIVE_KEY)
  }
}

async function appendLog(entry: ScanLogEntry): Promise<void> {
  const stored = await chrome.storage.local.get(LOG_KEY)
  const logs: ScanLogEntry[] = stored[LOG_KEY] ?? []
  logs.push(entry)
  if (logs.length > MAX_ENTRIES) logs.splice(0, logs.length - MAX_ENTRIES)
  await chrome.storage.local.set({ [LOG_KEY]: logs })
}

async function isScanLive(id: string, entry: ActiveScanEntry): Promise<boolean> {
  const locks = globalThis.navigator?.locks
  if (locks) {
    return locks.request(
      SCAN_LOCK_PREFIX + id,
      { ifAvailable: true },
      async (lock) => lock === null
    )
  }
  // Entries without an owner predate scoping
  return !!entry.owner && entry.owner !== tabId() &&
    Date.now() - (entry.updatedAt ?? entry.startedAt) < ABANDONED_MS
}

// ============================================================
// ScanLogger
// ============================================================

/**
 * Incrementally persists scan progress to chrome.storage.local.
 *
 * Lifecycle:
 *   scanLogger.recoverStale()        // on app mount — salvage any reload victim
 *   await scanLogger.start(0)        // before library metadata fetching
 *   // (detectDuplicates calls updateInfo / phaseComplete / recordStableEstimate)
 *   await scanLogger.finalize(...)   // on every exit path
 */
export class ScanLogger {
  private active: ActiveScanEntry | null = null
  private id = ""
  private releaseScanLock: (() => void) | null = null

  /**
   * Call on app mount. An active entry whose tab is no longer running it means
   * the page reloaded or closed during a scan — commit it as "killed_by_reload"
   * so the partial data is not lost. Scans live in other tabs are left alone.
   */
  async recoverStale(): Promise<void> {
    try {
      await withLogLock(async () => {
        const active = await readActive()
        let recovered = false
        for (const [id, stale] of Object.entries(active)) {
          if (await isScanLive(id, stale)) continue
          console.log(
            "[GPD] scan-log: stale active entry found — page reloaded during scan"
          )
          await appendLog({
            timestamp: Date.now(),
            status: "killed_by_reload",
            totalItems: stale.totalItems,
            candidates: stale.candidates,
            cacheHits: stale.cacheHits,
            phaseTimings: stale.phaseTimings,
            thumbnailDownloads: stale.thumbnailDownloads,
            mediaFetch: stale.mediaFetch,
            totalMs: Date.now() - stale.startedAt,
            stableEstimates: stale.stableEstimates
          })
          delete active[id]
          recovered = true
        }
        if (recovered) await writeActive(active)
      })
    } catch {
      /* non-critical */
    }
  }

  /** Start a new active entry before fetching library metadata. */
  async start(
    totalItems: number,
    startedAt = Date.now(),
    id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  ): Promise<void> {
    this.releaseScanLock?.()
    this.id = id
    this.active = {
      startedAt,
      totalItems,
      candidates: 0,
      cacheHits: 0,
      phaseTimings: {},
      stableEstimates: [],
      owner: tabId()
    }
    // Held until finalize (or page teardown) to mark the scan as live
    await this.holdScanLock(id)
    await this.persist()
  }

  private async holdScanLock(id: string): Promise<void> {
    const locks = globalThis.navigator?.locks
    if (!locks) return
    await new Promise<void>((granted) => {
      locks
        .request(SCAN_LOCK_PREFIX + id, () => new Promise<void>((release) => {
          this.releaseScanLock = release
          granted()
        }))
        .catch(() => granted())
    })
  }

  private persist(): Promise<void> {
    const entry = this.active
    const id = this.id
    if (!entry) return Promise.resolve()
    entry.updatedAt = Date.now()
    return withLogLock(async () => {
      const active = await readActive()
      active[id] = entry
      await writeActive(active)
    }).catch(() => {})
  }

  /**
   * Update candidates/cacheHits once detectDuplicates has computed them
   * (early in the scan, before thumbnail fetching). Fire-and-forget persist.
   */
  updateInfo(info: { candidates: number; cacheHits: number }): void {
    if (!this.active) return
    this.active.candidates = info.candidates
    this.active.cacheHits = info.cacheHits
    void this.persist()
  }

  /** Called after each phase completes. Persists so page reloads capture partial data. */
  async phaseComplete(phase: keyof PhaseTimings, ms: number): Promise<void> {
    if (!this.active) return
    this.active.phaseTimings[phase] = ms
    await this.persist()
  }

  /** Step 1 timing is independent of thumbnail downloading and detection. */
  async recordMediaFetch(metrics: MediaFetchLog, totalItems?: number): Promise<void> {
    if (!this.active) return
    this.active.mediaFetch = metrics
    this.active.phaseTimings.fetchMediaItemsMs = metrics.totalFetchMs
    if (totalItems !== undefined) this.active.totalItems = totalItems
    await this.persist()
  }

  /** Persist the completed thumbnail phase's reliability and throughput data. */
  async recordThumbnailDownloads(
    metrics: ThumbnailDownloadMetrics
  ): Promise<void> {
    if (!this.active) return
    this.active.thumbnailDownloads = metrics
    await this.persist()
  }

  /** Called by StabilityTracker when a stable estimate is reached for a phase. */
  recordStableEstimate(est: StableEstimate): void {
    if (!this.active) return
    this.active.stableEstimates.push(est)
    void this.persist()
  }

  /** Finalize the scan with a terminal status. Must be called on every exit path. */
  async finalize(
    status: ScanStatus,
    extra: { groupsFound?: number; error?: string } = {}
  ): Promise<void> {
    if (!this.active) return
    const active = this.active
    const id = this.id
    const release = this.releaseScanLock
    this.active = null
    this.releaseScanLock = null
    await this._commit(id, {
      timestamp: Date.now(),
      status,
      totalItems: active.totalItems,
      candidates: active.candidates,
      cacheHits: active.cacheHits,
      phaseTimings: active.phaseTimings,
      thumbnailDownloads: active.thumbnailDownloads,
      mediaFetch: active.mediaFetch,
      totalMs: Date.now() - active.startedAt,
      stableEstimates: active.stableEstimates,
      ...extra
    })
    release?.()
  }

  private async _commit(id: string, entry: ScanLogEntry): Promise<void> {
    try {
      await withLogLock(async () => {
        await appendLog(entry)
        const active = await readActive()
        delete active[id]
        await writeActive(active)
      })
    } catch {
      /* non-critical */
    }
  }
}

// ============================================================
// StabilityTracker
// ============================================================

/**
 * Wraps onProgress events and fires onStable once three consecutive
 * projected-total-duration estimates for a phase are within `tolerance`
 * of each other (default 5%). Requires ≥ `minProgress` completion (default 10%)
 * before the window starts, to avoid noise from early samples.
 *
 * Usage inside detectDuplicates:
 *   const tracker = new StabilityTracker((est) => logger?.recordStableEstimate(est))
 *   // then in the wrapped onProgress:
 *   tracker.update(progress.phase, progress.current, progress.total)
 */
export class StabilityTracker {
  private readonly window: number[] = []
  private phaseStart = 0
  private lastPhase = ""
  private readonly firedPhases = new Set<string>()

  constructor(
    private readonly onStable: (est: StableEstimate) => void,
    private readonly windowSize = 3,
    private readonly tolerance = 0.05,
    private readonly minProgress = 0.1
  ) {}

  update(phase: string, completed: number, total: number): void {
    if (total <= 0 || completed <= 0 || this.firedPhases.has(phase)) return

    // Reset window on phase transition
    if (phase !== this.lastPhase) {
      this.lastPhase = phase
      this.phaseStart = performance.now()
      this.window.length = 0
    }

    const progress = completed / total
    if (progress < this.minProgress) return

    const elapsedMs = performance.now() - this.phaseStart
    this.window.push(elapsedMs / progress)
    if (this.window.length > this.windowSize) this.window.shift()
    if (this.window.length < this.windowSize) return

    const min = Math.min(...this.window)
    const max = Math.max(...this.window)
    if (max / min > 1 + this.tolerance) return

    this.firedPhases.add(phase)
    const sorted = [...this.window].sort((a, b) => a - b)
    const median = sorted[Math.floor(this.windowSize / 2)]
    const est: StableEstimate = {
      phase,
      estimatedMs: Math.round(median),
      atPercent: Math.round(progress * 100)
    }
    console.log(
      `[GPD] stable estimate: ${phase} ~${Math.round(median)}ms (at ${Math.round(progress * 100)}%)`
    )
    this.onStable(est)
  }
}

// ============================================================
// Query
// ============================================================

/** Retrieve all stored log entries (oldest first). */
export async function getScanLogs(): Promise<ScanLogEntry[]> {
  try {
    const stored = await chrome.storage.local.get(LOG_KEY)
    return stored[LOG_KEY] ?? []
  } catch {
    return []
  }
}
