import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import type { AppMessage, DuplicateGroup, GpdMediaItem } from "../../lib/types"
import App from "../../tabs/app"

const detection = vi.hoisted(() => ({ smart: vi.fn() }))
vi.mock("../../lib/duplicate-detector", () => ({
  smartDetectDuplicates: detection.smart,
  fullDetectDuplicates: vi.fn(),
  selectDefaultKeep: (items: GpdMediaItem[]) => items[0].mediaKey
}))
vi.mock("../../components/ScanConfig", () => ({
  ScanConfig: ({ onStartScan }: any) => <button onClick={onStartScan}>Scan</button>
}))
vi.mock("../../components/ScanProgress", () => ({ ScanProgress: () => null }))
vi.mock("../../components/DuplicateGroups", () => ({
  DuplicateGroups: ({ groups, selectedGroupIds, keptByGroupId, onToggleGroup, onToggleKept }: any) => (
    <>
      {groups.map((g: DuplicateGroup) => (
        <div key={g.id}>
          <button onClick={() => onToggleGroup(g.id)}>toggle {g.id}</button>
          <span data-testid={g.id}>
            {selectedGroupIds.has(g.id) ? "on" : "off"}:{[...keptByGroupId.get(g.id)].sort().join(",")}
          </span>
          {g.mediaKeys.map((k) => (
            <button key={k} onClick={() => onToggleKept(g, k)}>keep {k}</button>
          ))}
        </div>
      ))}
    </>
  )
}))
vi.mock("../../components/ActionBar", () => ({
  ActionBar: ({ onTrash }: any) => <button onClick={onTrash}>Trash selected</button>
}))
vi.mock("canvas-confetti", () => ({ default: vi.fn() }))

const account = "a@example.com"
let store: Record<string, any>
let listeners: Set<(message: AppMessage, sender: object) => void>
let sent: any[]
let healthEmail: string

const item = (key: string, extra: Partial<GpdMediaItem> = {}): GpdMediaItem => ({
  mediaKey: key, dedupKey: `d-${key}`, thumb: "local", timestamp: 1, creationTimestamp: 1, ...extra
})
const group = (id: string, ...mediaKeys: string[]): DuplicateGroup => ({
  id, mediaKeys, originalMediaKey: mediaKeys[0], similarity: 0.99
})
function seed(groups: DuplicateGroup[], options: { favorites?: string[]; email?: string } = {}) {
  const mediaItems = Object.fromEntries(
    groups.flatMap((g) => g.mediaKeys).map((k) => [k, item(k, { isFavorite: options.favorites?.includes(k) })])
  )
  store.scanResults = {
    mediaItems, groups, scanDate: 1, totalItems: Object.keys(mediaItems).length, groupingVersion: 2,
    ...(options.email === "" ? {} : { accountEmail: options.email ?? account })
  }
}
function emit(message: unknown) {
  for (const listener of listeners) listener(message as AppMessage, {})
}
beforeEach(() => {
  store = {}
  listeners = new Set()
  sent = []
  healthEmail = account
  vi.clearAllMocks()
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: (keys: string | string[], callback?: (value: any) => void) => {
          const values = Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, store[k]]))
          if (callback) queueMicrotask(() => callback(values))
          return Promise.resolve(values)
        },
        set: async (values: any) => { Object.assign(store, values) },
        remove: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key]
        }
      }
    },
    runtime: {
      getURL: (path: string) => path,
      onMessage: {
        addListener: (fn: any) => listeners.add(fn),
        removeListener: (fn: any) => listeners.delete(fn)
      },
      sendMessage: async (message: any) => {
        sent.push(message)
        if (message.action === "healthCheck")
          queueMicrotask(() => emit({
            app: "GPD", action: "healthCheck.result", success: true, hasGptk: true, accountEmail: healthEmail
          }))
      }
    }
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const shows = (id: string) => screen.getByTestId(id).textContent
const commands = (name: string) => sent.filter((m) => m.command === name)

async function trash() {
  click("Trash selected")
  click("Move to Trash")
  const command = commands("trashItems").at(-1)
  await act(async () => emit({
    app: "GPD", action: "gptkResult", command: "trashItems", requestId: command.requestId,
    success: true, data: { trashedKeys: command.args.mediaKeysToTrash }
  }))
  return command
}

const threeGroups = [group("g1", "a", "b", "c"), group("g2", "d", "e"), group("g3", "f", "h")]

it("H1: keeps selections and keep choices across trash and undo", async () => {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  click("keep b")
  click("toggle g2")
  const command = await trash()
  expect(command.args.mediaKeysToTrash).toEqual(["c", "h"])
  expect(shows("g1")).toBe("on:a,b")
  expect(shows("g2")).toBe("off:d")
  fireEvent.click(screen.getByText("Undo"))
  expect(shows("g1")).toBe("on:a,b")
  expect(shows("g2")).toBe("off:d")
  expect(shows("g3")).toBe("on:f")
})

it("H1: restores saved selections and resets them for a new scan", async () => {
  seed(threeGroups)
  store.selections = { selectedGroupIds: ["g1"], keptOverrides: { g1: ["b"] } }
  render(<App />)
  await screen.findByTestId("g1")
  expect(shows("g1")).toBe("on:b")
  expect(shows("g2")).toBe("off:d")

  cleanup()
  delete store.scanResults
  detection.smart.mockResolvedValue({ groups: [group("g1", "a", "b")], bucketsSplit: 0 })
  render(<App />)
  fireEvent.click(await screen.findByRole("button", { name: "Scan" }))
  await waitFor(() => expect(commands("getAllMediaItems")).toHaveLength(1))
  await act(async () => emit({
    app: "GPD", action: "gptkResult", command: "getAllMediaItems",
    requestId: commands("getAllMediaItems")[0].requestId, success: true, data: [item("a"), item("b")]
  }))
  await screen.findByTestId("g1")
  expect(shows("g1")).toBe("on:a")
})

it("H3: sends the account with trash, and restores to the account trashed from", async () => {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  const command = await trash()
  expect(command.args.accountEmail).toBe(account)
  fireEvent.click(screen.getByText("Undo"))
  expect(commands("restoreItems")[0].args.accountEmail).toBe(account)
})

it("H3: reverts the view and offers Undo again when a restore is refused", async () => {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  await trash()
  fireEvent.click(screen.getByText("Undo"))
  expect(screen.getByTestId("g1")).toBeInTheDocument()
  await act(async () => emit({
    app: "GPD", action: "gptkResult", command: "restoreItems",
    requestId: commands("restoreItems")[0].requestId, success: false, error: "account changed"
  }))
  expect(screen.queryByTestId("g1")).not.toBeInTheDocument()
  expect(screen.getByText(/Restore failed: account changed/)).toBeInTheDocument()
  expect(screen.getByText("Undo")).toBeInTheDocument()
})

it("M6: blocks a scan when the account is unknown", async () => {
  healthEmail = ""
  render(<App />)
  fireEvent.click(await screen.findByRole("button", { name: "Scan" }))
  expect(screen.getAllByText(/could not be identified/).length).toBeGreaterThan(0)
  expect(commands("getAllMediaItems")).toHaveLength(0)
})

it("M6: never binds or trashes saved results with no account", async () => {
  seed(threeGroups, { email: "" })
  render(<App />)
  await screen.findByTestId("g1")
  await act(async () => emit({
    app: "GPD", action: "healthCheck.result", success: true, hasGptk: true, accountEmail: account
  }))
  click("Trash selected")
  expect(screen.queryByRole("button", { name: "Move to Trash" })).not.toBeInTheDocument()
  expect(screen.getByText(/could not be identified/)).toBeInTheDocument()
})

async function startTrash() {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  click("Trash selected")
  click("Move to Trash")
  return commands("trashItems")[0]
}
const reply = (command: any, extra: object) =>
  act(async () => emit({
    app: "GPD", action: "gptkResult", command: command.command, requestId: command.requestId, ...extra
  }))
const progress = (command: any, completedKeys: string[]) =>
  act(async () => emit({
    app: "GPD", action: "gptkProgress", command: command.command, requestId: command.requestId,
    itemsProcessed: completedKeys.length, completedKeys
  }))
const savedKeys = () => Object.keys(store.scanResults.mediaItems).sort().join("")

it("H4: removes finished items, offers Undo and flags the unknown ones", async () => {
  const command = await startTrash()
  await reply(command, {
    success: false, error: "HTTP 504",
    data: { trashedKeys: ["b", "c"], unknownKeys: ["e"] }
  })
  expect(screen.queryByTestId("g1")).not.toBeInTheDocument()
  expect(shows("g2")).toBe("off:d")
  expect(shows("g3")).toBe("on:f")
  expect(screen.getByText(/2 of 4 confirmed.*outcome of 1 is unknown/)).toBeInTheDocument()
  expect(screen.queryByText(/nothing/i)).not.toBeInTheDocument()
  await waitFor(() => expect(savedKeys()).toBe("adefh"))
  expect(store.trashWarning.unknownKeys).toEqual(["e"])
  expect(commands("trashItems")).toHaveLength(1)

  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  fireEvent.click(screen.getByText("Undo"))
  expect(commands("restoreItems")[0].args.dedupKeys).toEqual(["d-b", "d-c"])
  // Undo restores the view, unknown items still deselected
  click("toggle g2")
  click("Trash selected")
  expect(screen.getByText(/their state is\s+unknown/)).toBeInTheDocument()
  click("Cancel")
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
})

it("H4: a closed tab leaves every unconfirmed item unknown", async () => {
  const command = await startTrash()
  await progress(command, ["b"])
  await act(async () => emit({ app: "GPD", action: "gptkLog", level: "error" }))
  expect(shows("g1")).toBe("off:a")
  expect(screen.getByText(/1 of 4 confirmed.*outcome of 3 is unknown/)).toBeInTheDocument()
  expect(screen.getByText("Undo")).toBeInTheDocument()
})

it("H4: after the app closed mid-trash, drops confirmed items on reload", async () => {
  seed(threeGroups)
  store.trashWarning = {
    accountEmail: account, confirmedKeys: ["b"], unknownKeys: ["e"], message: "interrupted"
  }
  render(<App />)
  await screen.findByTestId("g1")
  expect(screen.queryByRole("button", { name: "keep b" })).not.toBeInTheDocument()
  expect(shows("g2")).toBe("off:d")
  expect(screen.getByText("interrupted")).toBeInTheDocument()
})

it("M2: drops Undo when another account signs in", async () => {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  await trash()
  await act(async () => emit({
    app: "GPD", action: "healthCheck.result", success: true, hasGptk: true,
    accountEmail: "other@example.com"
  }))
  await waitFor(() => expect(screen.queryByText("Undo")).not.toBeInTheDocument())
})

it("M2: keeps confirmed items after a partial restore and re-offers the rest", async () => {
  seed(threeGroups)
  render(<App />)
  await screen.findByTestId("g1")
  await trash()
  fireEvent.click(screen.getByText("Undo"))
  const restore = commands("restoreItems")[0]
  await reply(restore, { success: false, error: "HTTP 500", data: { restoredKeys: ["d-b"] } })
  expect(screen.getByText("keep b")).toBeInTheDocument()
  expect(screen.queryByText("keep c")).not.toBeInTheDocument()
  expect(screen.getByText(/Restore failed: HTTP 500. 1 of 4/)).toBeInTheDocument()
  fireEvent.click(screen.getByText("Undo"))
  expect(commands("restoreItems")[1].args.dedupKeys).toEqual(["d-c", "d-e", "d-h"])
})

it("M3: a silent trash times out as unknown; progress resets it; late results are ignored", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    const command = await startTrash()
    await act(async () => { await vi.advanceTimersByTimeAsync(200_000) })
    await progress(command, ["b"])
    await act(async () => { await vi.advanceTimersByTimeAsync(200_000) })
    expect(screen.getByText("Moving to Trash")).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(100_000) })
    expect(screen.getByText(/stopped responding.*outcome of 3 is unknown/)).toBeInTheDocument()
    expect(commands("cancel")[0].requestId).toBe(command.requestId)
    await reply(command, { success: true, data: { trashedKeys: ["b", "c", "e", "h"] } })
    expect(shows("g2")).toBe("off:d")
    expect(commands("trashItems")).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

it("M3: an unanswered connection check ends in an error", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    chrome.runtime.sendMessage = (async () => {}) as any
    render(<App />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(screen.getByText(/Cannot connect to Google Photos/)).toBeInTheDocument()
    await act(async () => emit({
      app: "GPD", action: "healthCheck.result", requestId: "stale", success: true, hasGptk: true
    }))
    expect(screen.getByText(/Cannot connect to Google Photos/)).toBeInTheDocument()
  } finally {
    vi.useRealTimers()
  }
})

it("M1: keeps every favorite by default", async () => {
  seed([group("g1", "a", "b", "c")], { favorites: ["b", "c"] })
  render(<App />)
  await screen.findByTestId("g1")
  expect(shows("g1")).toBe("on:b,c")
  const command = await trash()
  expect(command.args.mediaKeysToTrash).toEqual(["a"])
})

async function scan(result: object) {
  detection.smart.mockResolvedValue(result)
  render(<App />)
  fireEvent.click(await screen.findByRole("button", { name: "Scan" }))
  await waitFor(() => expect(commands("getAllMediaItems")).toHaveLength(1))
  await reply(commands("getAllMediaItems")[0], { success: true, data: [item("a"), item("b")] })
}
const NOT_COMPARED = /3 photos could not be processed and were not compared/

it.each([
  ["with groups", [group("g1", "a", "b")]],
  ["with no groups", []],
])("M7: shows the skipped count %s, also after a reload", async (_, groups) => {
  await scan({ groups, bucketsSplit: 0, skipped: 3 })
  expect(await screen.findByText(NOT_COMPARED)).toBeInTheDocument()
  await waitFor(() => expect(store.scanResults?.skipped).toBe(3))
  cleanup()
  render(<App />)
  expect(await screen.findByText(NOT_COMPARED)).toBeInTheDocument()
})

it.each([["another scan's", "old"], ["unidentified", undefined]])(
  "L6: ignores %s selections and preselects nothing",
  async (_, resultsId) => {
    seed(threeGroups)
    store.scanResults.resultsId = "new"
    store.selections = { resultsId, selectedGroupIds: ["g1"], keptOverrides: { g1: ["b"] } }
    render(<App />)
    await screen.findByTestId("g1")
    expect(["g1", "g2", "g3"].map(shows)).toEqual(["off:a", "off:d", "off:f"])
  }
)

it("L6: keeps the results id and choices through trash, undo and reload", async () => {
  seed(threeGroups)
  store.scanResults.resultsId = "scan-1"
  render(<App />)
  await screen.findByTestId("g1")
  click("keep b")
  click("toggle g2")
  await trash()
  fireEvent.click(screen.getByText("Undo"))
  await waitFor(() => expect(savedKeys()).toBe("abcdefh"))
  expect(store.scanResults.resultsId).toBe("scan-1")
  expect(store.selections.resultsId).toBe("scan-1")
  cleanup()
  render(<App />)
  await screen.findByTestId("g1")
  expect(shows("g1")).toBe("on:a,b")
  expect(shows("g2")).toBe("off:d")
})
