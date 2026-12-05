import { execFile } from "node:child_process"
import { readdir, readlink } from "node:fs/promises"
import { join, sep } from "node:path"
import { promisify } from "node:util"
import type { Operation } from "./continuous-contract"
import { processEvidence } from "./continuous-retention"
import { ContinuousOperationStore } from "./continuous-store"
import { MissionStore } from "./store"
import type { Mission } from "./types"

const exec = promisify(execFile)

/** A live process holding a path as its cwd, executable, or an open file. */
export interface OpenPath {
  pid: number
  command: string
  path: string
}
export type OpenPathProbe = () => Promise<OpenPath[]>

/** Mission states that a worker resumes rather than finishes; their workspace is still live. */
const RESUMABLE_STATUSES = new Set(["pending", "planning", "executing", "reviewing", "verifying", "waiting"])

function parseLsof(output: string): OpenPath[] {
  const open: OpenPath[] = []
  let pid = 0
  let command = ""
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("c")) command = line.slice(1)
    else if (line.startsWith("n/") && pid) open.push({ pid, command, path: line.slice(1) })
  }
  return open
}

async function procOpenPaths(): Promise<OpenPath[]> {
  const open: OpenPath[] = []
  for (const name of await readdir("/proc")) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid <= 0) continue
    const links = [
      "cwd",
      "exe",
      ...(await readdir(join("/proc", name, "fd")).catch(() => [] as string[])).map((fd) => join("fd", fd)),
    ]
    for (const link of links) {
      const path = await readlink(join("/proc", name, link)).catch(() => undefined)
      if (path?.startsWith("/")) open.push({ pid, command: name, path })
    }
  }
  return open
}

/** Every path any live process holds open, via lsof (or /proc when lsof is not installed). */
export async function listOpenPaths(): Promise<OpenPath[]> {
  try {
    const { stdout } = await exec("lsof", ["-n", "-P", "-w", "-F", "pcn"], { maxBuffer: 512 * 1024 * 1024 })
    return parseLsof(stdout)
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string }
    // lsof exits 1 when some processes could not be inspected but still prints the rest.
    if (typeof failure.stdout === "string" && failure.stdout.length > 0) return parseLsof(failure.stdout)
    if (failure.code === "ENOENT") return procOpenPaths()
    throw error
  }
}

/**
 * Child missions a live operation still points at: its running or accepting child, its decision,
 * the checkpoint it will resume, and the child whose result it integrates into the source checkout.
 */
export function operationReferences(operations: readonly Operation[]): Map<string, string> {
  const references = new Map<string, string>()
  for (const operation of operations) {
    const refer = (id: string | undefined, role: string) => {
      if (id && !references.has(id)) references.set(id, `${role} of operation ${operation.id} (${operation.phase})`)
    }
    refer(operation.currentMissionId, "current child")
    refer(operation.recovery?.checkpointId, `${operation.recovery?.target} recovery checkpoint`)
    refer(operation.decisionId, "decision")
    refer(operation.sourceIntegration?.missionId, "source integration child")
  }
  return references
}

/** Why a saved mission can still be resumed in place, if it can. */
export function resumableReason(mission: Mission): string | undefined {
  if (RESUMABLE_STATUSES.has(mission.status)) return `mission is ${mission.status} and can be resumed`
  if (mission.tasks.some((task) => task.effectState === "unknown"))
    return "mission has a task whose effect is still unknown"
  if (mission.operations?.runs.some((run) => run.executionState && run.executionState !== "settled"))
    return "mission has an unsettled run"
  return undefined
}

/**
 * One view of what is in use. Preview and apply both decide through it, and apply takes a fresh view
 * right before each removal so use that started after the preview still protects the workspace.
 */
export class StorageUsage {
  private openPaths?: Promise<OpenPath[]>

  private constructor(
    private readonly references: Map<string, string>,
    private readonly probe: OpenPathProbe,
  ) {}

  static async capture(root: string, probe: OpenPathProbe = listOpenPaths): Promise<StorageUsage> {
    const operations = await new ContinuousOperationStore(join(root, ".agent-valley", "operations"))
      .list()
      .catch(() => [] as Operation[])
    return new StorageUsage(operationReferences(operations), probe)
  }

  /** Re-reads the mission record and its process markers; any doubt counts as in use. */
  async mission(directory: string, missionId: string): Promise<string | undefined> {
    const reference = this.references.get(missionId)
    if (reference) return `Still in use: ${reference}.`
    if (await processEvidence(directory, missionId).catch(() => true))
      return "Still in use: the mission holds a lock or an active run marker."
    let mission: Mission
    try {
      mission = await new MissionStore(directory).observe(missionId)
    } catch (error) {
      return `Mission record could not be re-read (${error instanceof Error ? error.message : String(error)}); keeping its storage.`
    }
    const resumable = resumableReason(mission)
    return resumable ? `Still in use: ${resumable}.` : undefined
  }

  /** A live process (other than this one) with its cwd or an open file at or below `path`. */
  async holder(path: string): Promise<string | undefined> {
    this.openPaths ??= this.probe()
    let open: OpenPath[]
    try {
      open = await this.openPaths
    } catch (error) {
      return `Open processes could not be inspected (${error instanceof Error ? error.message : String(error)}); install lsof or keep the workspace.`
    }
    const prefix = path.endsWith(sep) ? path : `${path}${sep}`
    const match = open.find(
      (entry) => entry.pid !== process.pid && (entry.path === path || entry.path.startsWith(prefix)),
    )
    return match ? `Still in use: process ${match.pid} (${match.command}) holds ${match.path}.` : undefined
  }

  /** The first reason the mission or any of `paths` is in use. */
  async check(directory: string, missionId: string, paths: readonly string[]): Promise<string | undefined> {
    const reason = await this.mission(directory, missionId)
    if (reason) return reason
    for (const path of paths) {
      const held = await this.holder(path)
      if (held) return held
    }
    return undefined
  }
}
