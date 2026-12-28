// Shared message types for communication between extension components.
// All messages include `app: "GPD"` to filter out unrelated messages.

export const APP_ID = "GPD" as const;

// ============================================================
// Base message type
// ============================================================

interface BaseMessage {
  app: typeof APP_ID;
}

// ============================================================
// Service worker <-> App tab messages
// ============================================================

export interface LaunchAppMessage extends BaseMessage {
  action: "launchApp";
}

export interface HealthCheckMessage extends BaseMessage {
  action: "healthCheck";
  /** Echoed in the result so late answers can be told apart. */
  requestId?: string;
}

/** Sent by the bridge when the Google Photos document is unloading. */
export interface GpPageGoneMessage extends BaseMessage {
  action: "gpPageGone";
}

export interface HealthCheckResultMessage extends BaseMessage {
  action: "healthCheck.result";
  requestId?: string;
  success: boolean;
  hasGptk: boolean;
  accountEmail?: string;
  /**
   * Why a failed check failed. "no_tab" means no photos.google.com tab is open
   * at all, so retrying cannot help and the app should show the error at once.
   * Absent when a tab exists but its bridge did not answer, which is often a
   * tab that is still loading and worth retrying.
   */
  reason?: "no_tab";
}

// ============================================================
// Scan workflow messages
// ============================================================

export interface ScanLibraryMessage extends BaseMessage {
  action: "scanLibrary";
  options: ScanOptions;
}

export type ScanMode = "smart" | "full"

export interface ScanOptions {
  similarityThreshold: number; // 0.90 - 1.00
  scanMode: ScanMode;
  dateRange?: {
    from?: string; // ISO date string
    to?: string;
  };
}

export interface ScanProgressMessage extends BaseMessage {
  action: "scanLibrary.progress";
  phase: ScanPhase;
  itemsProcessed: number;
  totalEstimate: number;
  message?: string;
}

export type ScanPhase =
  | "fetching"
  | "downloading_thumbnails"
  | "computing_embeddings"
  | "detecting_duplicates"
  | "complete";

export interface ScanResultMessage extends BaseMessage {
  action: "scanLibrary.result";
  success: boolean;
  error?: string;
  mediaItems?: GpdMediaItem[];
  groups?: DuplicateGroup[];
}

export interface CancelScanMessage extends BaseMessage {
  action: "cancelScan";
}

// ============================================================
// Trash workflow messages
// ============================================================

export interface TrashItemsMessage extends BaseMessage {
  action: "trashItems";
  dedupKeys: string[];
}

export interface TrashItemsResultMessage extends BaseMessage {
  action: "trashItems.result";
  success: boolean;
  trashedCount: number;
  error?: string;
}

// ============================================================
// GPTK command messages (service worker <-> GP tab via bridge)
// ============================================================

export interface GptkCommandMessage extends BaseMessage {
  action: "gptkCommand";
  command: string;
  args?: unknown;
  requestId: string;
}

export interface GptkResultMessage extends BaseMessage {
  action: "gptkResult";
  command: string;
  requestId: string;
  success: boolean;
  data?: unknown;
  error?: string;
  mediaFetchMetrics?: MediaFetchMetrics;
}

/**
 * One slice of a large command result.
 *
 * Chrome caps a single extension message at 64MiB. A full media-item array for
 * a large library blows past that (~190k items serializes to ~84MB), and the
 * oversize `chrome.runtime.sendMessage` throws synchronously, so the result is
 * dropped and the scan appears to hang forever. Large results are therefore
 * split into chunks and reassembled by the receiver, keyed on `requestId`.
 */
export interface GptkResultChunkMessage extends BaseMessage {
  action: "gptkResultChunk";
  command: string;
  requestId: string;
  /** 0-based index of this chunk; receivers assemble by index, not arrival order. */
  chunkIndex: number;
  totalChunks: number;
  data: unknown[];
}

/** Each API page is sent immediately; its final count is not known yet. */
export interface GptkMediaPageMessage extends BaseMessage {
  action: "gptkMediaPage";
  command: "getAllMediaItems";
  requestId: string;
  chunkIndex: number;
  data: GpdMediaItem[];
}

export interface MediaFetchMetrics {
  pages: number;
  itemsReceived: number;
  itemsEmitted: number;
  pageItems: number[];
  pageRequestMs: number[];
  requestMs: number;
  /** Null when an older toolkit cannot report retry attempts. */
  requestAttempts: number | null;
  retries: number | null;
  elapsedMs: number;
  reachedCache: boolean;
}

export interface GptkMediaCompleteMessage extends BaseMessage {
  action: "gptkMediaComplete";
  command: "getAllMediaItems";
  requestId: string;
  totalChunks: number;
  accountEmail?: string;
  sentAt: number;
  metrics: MediaFetchMetrics;
}

export interface GptkProgressMessage extends BaseMessage {
  action: "gptkProgress";
  requestId: string;
  itemsProcessed: number;
  message?: string;
  /** Set by batch operations (e.g. "trashItems") so the app can route progress correctly. */
  command?: string;
  /**
   * Taken date of the oldest item fetched so far. Pagination runs newest-first
   * by taken date, so this walks backwards monotonically and shows how far
   * through the library the fetch has reached.
   */
  oldestTakenAt?: number;
  /**
   * Trash/restore: every key confirmed done so far (media keys for trash,
   * dedup keys for restore). Cumulative, so a lost message costs nothing.
   */
  completedKeys?: string[];
}

export interface GptkLogMessage extends BaseMessage {
  action: "gptkLog";
  level: "info" | "error" | "success";
  message: string;
}

// ============================================================
// Union types
// ============================================================

export type AppMessage =
  | LaunchAppMessage
  | HealthCheckMessage
  | HealthCheckResultMessage
  | GpPageGoneMessage
  | ScanLibraryMessage
  | ScanProgressMessage
  | ScanResultMessage
  | CancelScanMessage
  | TrashItemsMessage
  | TrashItemsResultMessage
  | GptkCommandMessage
  | GptkResultMessage
  | GptkResultChunkMessage
  | GptkMediaPageMessage
  | GptkMediaCompleteMessage
  | GptkProgressMessage
  | GptkLogMessage;

// ============================================================
// Data types
// ============================================================

/** Simplified media item for our UI (derived from GPTK's MediaItem) */
export interface GpdMediaItem {
  mediaKey: string;
  dedupKey: string;
  thumb: string; // bare thumbnail URL; use buildThumbUrl() in lib/photo-url.ts to request a sized rendition
  productUrl?: string; // link to item in Google Photos web app
  timestamp: number; // taken date
  creationTimestamp: number; // upload date
  resWidth?: number;
  resHeight?: number;
  fileName?: string;
  size?: number;
  isOwned?: boolean;
  isOriginalQuality?: boolean | null;
  /**
   * Whether the user starred this item in Google Photos. Google omits the
   * underlying field rather than sending false, so absent means "not
   * favorited" — always test for `=== true`.
   */
  isFavorite?: boolean;
  duration?: number; // video duration (undefined for photos)
}

export interface DuplicateGroup {
  id: string;
  mediaKeys: string[]; // media keys of items in this group
  originalMediaKey: string; // user-selected "keep" item
  similarity: number; // average pairwise similarity in the group
}

// ============================================================
// Stored state (chrome.storage.local)
// ============================================================

export interface StoredState {
  scanResults?: {
    mediaItems?: Record<string, GpdMediaItem>;
    mediaSnapshotId?: string;
    groups: DuplicateGroup[];
    scanDate: number;
    totalItems: number;
    // Timestamp buckets split to bound comparison cost; > 0 means the scan
    // may have missed duplicates spanning a split. Absent on results saved
    // before this was recorded.
    bucketsSplit?: number;
    // Photos left out of comparison (thumbnail or embedding failed)
    skipped?: number;
    // Identifies these results; selections apply only to the matching id
    resultsId?: string;
    accountEmail?: string;
  };
  selections?: {
    resultsId?: string;
    selectedGroupIds: string[];
    keptOverrides: Record<string, string[]>;
  };
  settings: ScanSettings;
}

export interface ScanSettings {
  /** Legacy preference. Taken-date metadata fetching always reconciles the full library. */
  mediaRefreshMode?: "incremental" | "full";
  similarityThreshold: number;
  scanMode: ScanMode;
  /**
   * Smart-mode timestamp bucket window in seconds. Items with `taken` dates
   * within this window are compared against each other. Default is 1 second
   * (matches the legacy hardcoded value). Widen to catch re-saved videos /
   * photos whose EXIF timestamp was rewritten — at the cost of more pairs to
   * compare.
   */
  smartWindowSec?: number;
  dateRange?: {
    from?: string;
    to?: string;
  };
}

export const DEFAULT_SETTINGS: ScanSettings = {
  similarityThreshold: 0.99,
  scanMode: "smart",
  smartWindowSec: 1,
};
