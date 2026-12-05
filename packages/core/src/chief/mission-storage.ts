import { createHash } from "node:crypto"
import { lstat, realpath, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { ignoredBuildOutputs } from "./build-outputs"
import { releaseContinuousBuildOutputs } from "./continuous-workspace"
import { assertParallelPath, parallelRoot } from "./parallel-git"
import { releaseAppliedTaskWorktrees } from "./parallel-workspace"
import { type OpenPathProbe, StorageUsage } from "./storage-gc-usage"
import type { Mission } from "./types"
import { operationCacheStore, retainWorkspaceCaches } from "./workspace-cache"

const missionPrefix = (missionId: string) => `${createHash("sha256").update(missionId).digest("hex").slice(0, 16)}-`

export interface RetainedBuildOutputRelease {
  /** Removed (or, with `apply: false`, removable) build output paths. */
  released: string[]
  /** Actor repositories whose build output stays, with the reason. */
  kept: Array<{ path: string; reason: string }>
  /** Repositories whose build output could not be inspected or removed. */
  errors: Array<{ path: string; message: string }>
}

/**
 * A completed mission keeps the Actor repositories it never applied (interrupted, superseded or failed attempts)
 * for audit and recovery, but their ignored build output is disposable: one ARC cycle left about 10 GB of lane
 * `target/` behind it. Only this mission's own repositories are touched, never one a live process still holds
 * (the same check storage GC uses), and their edits, Git metadata and AV receipts stay.
 */
export async function releaseRetainedTaskBuildOutputs(
  mission: Mission,
  retained: readonly string[],
  options: { apply?: boolean; probe?: OpenPathProbe } = {},
): Promise<RetainedBuildOutputRelease> {
  const result: RetainedBuildOutputRelease = { released: [], kept: [], errors: [] }
  if (!retained.length) return result
  if (mission.status !== "completed") {
    for (const path of retained) result.kept.push({ path, reason: `Mission is ${mission.status}, not completed.` })
    return result
  }
  const workspaces = join(await parallelRoot(await realpath(mission.workspace.path)), "workspaces")
  const prefix = missionPrefix(mission.id)
  const usage = await StorageUsage.capture(mission.repositoryRoot ?? mission.workspace.path, options.probe)
  for (const path of retained) {
    try {
      assertParallelPath(workspaces, path)
      if (dirname(path) !== workspaces || !basename(path).startsWith(prefix)) {
        result.kept.push({ path, reason: "Not an Actor repository of this mission." })
        continue
      }
      const entry = await lstat(path).catch(() => undefined)
      if (!entry?.isDirectory() || !(await lstat(join(path, ".git")).catch(() => undefined))) {
        result.kept.push({ path, reason: "Not a local Actor Git repository." })
        continue
      }
      const held = await usage.holder(path)
      if (held) {
        result.kept.push({ path, reason: held })
        continue
      }
      for (const output of await ignoredBuildOutputs(path)) {
        if (options.apply !== false) await rm(join(path, output), { recursive: true, force: true })
        result.released.push(join(path, output))
      }
    } catch (error) {
      result.errors.push({ path, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

/**
 * Storage a completed mission no longer needs: applied Actor repositories, the build output of the Actor
 * repositories it keeps, and its own build output once its caches are retained for the next operation child.
 */
export async function releaseMissionStorage(mission: Mission): Promise<void> {
  const { retained } = await releaseAppliedTaskWorktrees(mission)
  // The next operation child starts from this child's build cache instead of compiling from nothing.
  const store = await operationCacheStore(mission.workspace.path)
  if (store) await retainWorkspaceCaches(mission.workspace.path, store)
  await releaseContinuousBuildOutputs(mission.workspace.path)
  const { errors } = await releaseRetainedTaskBuildOutputs(mission, retained)
  if (errors.length)
    throw new Error(
      `Build output of unapplied Actor repositories was kept: ${errors.map((error) => `${error.path}: ${error.message}`).join("; ")}.`,
    )
}
