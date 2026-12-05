import { lstat, readdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { archiveContinuousChild } from "./continuous-archive"
import { pruneContinuousBaselines } from "./continuous-retention"
import { ContinuousOperationStore } from "./continuous-store"
import { readContinuousMissionWorkspace, releaseContinuousBuildOutputs } from "./continuous-workspace"
import { releaseAppliedTaskWorktrees } from "./parallel-workspace"
import { type OpenPathProbe, StorageUsage } from "./storage-gc-usage"
import { MissionStore } from "./store"
import type { Mission } from "./types"

/** Idle failed/paused missions and finished operation children keep their full clones this long. */
export const DEFAULT_STORAGE_STALE_DAYS = 7
const DAY_MS = 86_400_000

export type StorageGcKind = "workspace" | "actor-workspace" | "build-output" | "child-archive" | "baseline"
export interface StorageGcEntry {
  kind: StorageGcKind
  path: string
  /** `in-use`: skipped because a live operation, a resumable mission, or a live process still uses it. */
  outcome: "released" | "eligible" | "kept" | "in-use"
  reason: string
  missionId?: string
  operationId?: string
}
export interface StorageGcOptions {
  /** Remove eligible storage. Default false: report only. */
  apply?: boolean
  staleDays?: number
  now?: () => Date
  /** Lists paths live processes hold open. Default: lsof (or /proc). */
  openPaths?: OpenPathProbe
}

interface SavedMission {
  mission: Mission
  directory: string
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function savedMissions(root: string, operationIds: string[]): Promise<Map<string, SavedMission>> {
  const directories = [
    join(root, ".agent-valley", "missions"),
    ...operationIds.map((id) => join(root, ".agent-valley", "operation-decisions", id)),
  ]
  const saved = new Map<string, SavedMission>()
  for (const directory of directories) {
    const store = new MissionStore(directory)
    for (const name of (await readdir(directory).catch(() => [] as string[])).sort()) {
      if (!name.endsWith(".json")) continue
      const id = name.slice(0, -5)
      try {
        const mission = await store.observe(id)
        saved.set(id, { mission, directory })
      } catch {
        // An unreadable or newer-format record keeps all of its storage.
      }
    }
  }
  return saved
}

/**
 * Release storage AV created and no longer needs, without touching the operator's checkout:
 * - applied Actor repositories of completed missions, or of failed/paused/interrupted missions idle for `staleDays`
 *   (Actor repositories still referenced by an unfinished task, unapplied, or unrecorded are always kept);
 * - ignored build output in AV-owned operation child workspaces under the same rule;
 * - finished operation children idle for `staleDays`, archived into the operation's `archive.git`;
 * - obsolete accepted baselines that the existing baseline pruning proves recoverable.
 * Missions with a lock or active run marker, children a live operation still references (current, decision,
 * recovery checkpoint, source integration), resumable missions, and paths a live process holds as cwd or open
 * file are reported `in-use` and never touched. Apply re-checks this right before each removal.
 */
export async function collectStorageGarbage(
  repositoryRoot: string,
  options: StorageGcOptions = {},
): Promise<{ applied: boolean; entries: StorageGcEntry[] }> {
  const root = await realpath(repositoryRoot)
  const apply = options.apply === true
  const staleDays = options.staleDays ?? DEFAULT_STORAGE_STALE_DAYS
  if (!Number.isFinite(staleDays) || staleDays < 0)
    throw new Error(`staleDays=${staleDays} is invalid. Use a non-negative number of days (default 7).`)
  const now = (options.now ?? (() => new Date()))().getTime()
  const idleDays = (mission: Mission) => (now - Date.parse(mission.updatedAt)) / DAY_MS
  const outcome = apply ? "released" : "eligible"
  const entries: StorageGcEntry[] = []
  const operations = await new ContinuousOperationStore(join(root, ".agent-valley", "operations"))
    .list()
    .catch(() => [])
  const missions = await savedMissions(
    root,
    operations.map((operation) => operation.id),
  )
  // Preview and apply decide through the same view; apply takes a fresh one right before each removal.
  const usage = await StorageUsage.capture(root, options.openPaths)
  const fresh = () => StorageUsage.capture(root, options.openPaths)
  const reported = new Set<string>()
  const inUse = (entry: Omit<StorageGcEntry, "outcome">) => {
    if (entry.missionId) reported.add(entry.missionId)
    entries.push({ ...entry, outcome: "in-use" })
  }

  for (const [missionId, { mission, directory }] of missions) {
    const completed = mission.status === "completed"
    if (!completed && idleDays(mission) < staleDays) continue
    if (!(await exists(mission.workspace.path))) continue
    const busy = await usage.mission(directory, missionId)
    if (busy) {
      inUse({ kind: "workspace", missionId, path: mission.workspace.path, reason: busy })
      continue
    }
    const why = completed
      ? "completed mission"
      : `${mission.status} mission idle for ${Math.floor(idleDays(mission))} days`
    const keep = new Set(completed ? [] : mission.tasks.flatMap((task) => (task.parallel ? [task.parallel.path] : [])))
    try {
      const preview = await releaseAppliedTaskWorktrees(mission, { keep, apply: false })
      let targets: string[] = []
      for (const path of preview.released) {
        const held = await usage.holder(path)
        if (!held) targets.push(path)
        else {
          keep.add(path)
          inUse({ kind: "actor-workspace", missionId, path, reason: held })
        }
      }
      if (apply && targets.length) {
        const current = await fresh()
        const busyNow = await current.mission(directory, missionId)
        for (const path of targets) {
          const held = busyNow ?? (await current.holder(path))
          if (!held) continue
          keep.add(path)
          inUse({ kind: "actor-workspace", missionId, path, reason: held })
        }
        targets = targets.some((path) => !keep.has(path))
          ? (await releaseAppliedTaskWorktrees(mission, { keep, apply: true })).released
          : []
      }
      for (const path of targets)
        entries.push({
          kind: "actor-workspace",
          missionId,
          path,
          outcome,
          reason: `Applied Actor repository of a ${why}; its patch receipt and evidence refs remain.`,
        })
    } catch (error) {
      entries.push({
        kind: "actor-workspace",
        missionId,
        path: mission.workspace.path,
        outcome: "kept",
        reason: message(error),
      })
    }
    try {
      const path = mission.workspace.path
      let removed = await releaseContinuousBuildOutputs(path, { apply: false })
      if (removed !== false && removed.length > 0) {
        const held =
          (await usage.holder(path)) ?? (apply ? await (await fresh()).check(directory, missionId, [path]) : undefined)
        if (held) {
          inUse({ kind: "build-output", missionId, path, reason: held })
          removed = []
        } else if (apply) removed = await releaseContinuousBuildOutputs(path, { apply: true })
      }
      for (const relative of removed || [])
        entries.push({
          kind: "build-output",
          missionId,
          path: join(path, relative),
          outcome,
          reason: `Ignored build output in the AV-owned workspace of a ${why}.`,
        })
    } catch (error) {
      entries.push({
        kind: "build-output",
        missionId,
        path: mission.workspace.path,
        outcome: "kept",
        reason: message(error),
      })
    }
  }

  for (const operation of operations) {
    // The two most recent accepted children stay whole by retention policy, not because they are in use.
    const recent = new Set(operation.history.slice(-2).map((entry) => entry.missionId))
    const workspaces = join(root, ".agent-valley", "operations", operation.id, "workspaces")
    for (const missionId of (await readdir(workspaces).catch(() => [] as string[])).sort()) {
      const container = join(workspaces, missionId)
      const record = await readContinuousMissionWorkspace(container)
      if (!record || !(await exists(record.path)) || recent.has(missionId)) continue
      const saved = missions.get(missionId)
      if (!saved) continue
      const finished = ["completed", "failed"].includes(saved.mission.status)
      if (finished && idleDays(saved.mission) < staleDays) continue
      const child = { kind: "child-archive" as const, operationId: operation.id, missionId, path: record.path }
      const busy = await usage.check(saved.directory, missionId, [record.path])
      if (busy) {
        if (!reported.has(missionId)) inUse({ ...child, reason: busy })
        continue
      }
      if (!finished) continue
      try {
        let result = await archiveContinuousChild(container, { apply: false, now: options.now })
        if (apply) {
          const busyNow = await (await fresh()).check(saved.directory, missionId, [record.path])
          if (busyNow) {
            inUse({ ...child, reason: busyNow })
            continue
          }
          result = await archiveContinuousChild(container, { apply: true, now: options.now })
        }
        entries.push({
          ...child,
          outcome,
          reason: `${saved.mission.status} child idle for ${Math.floor(idleDays(saved.mission))} days; branches, evidence refs and product commit go to ${result.repository}, receipts to ${join(container, "archive")}.`,
        })
      } catch (error) {
        entries.push({ ...child, outcome: "kept", reason: message(error) })
      }
    }
    if (!operation.baseline) continue
    try {
      const pruned = await pruneContinuousBaselines(root, operation.id, { apply, now: options.now })
      for (const candidate of pruned.candidates) {
        if (candidate.status === "kept" || candidate.reason.startsWith("Previously pruned")) continue
        entries.push({
          kind: "baseline",
          operationId: operation.id,
          path: candidate.path,
          outcome: candidate.status === "pruned" ? "released" : "eligible",
          reason: candidate.reason,
        })
      }
    } catch (error) {
      entries.push({
        kind: "baseline",
        operationId: operation.id,
        path: join(root, ".agent-valley", "operations", operation.id, "baselines"),
        outcome: "kept",
        reason: message(error),
      })
    }
  }
  return { applied: apply, entries }
}
