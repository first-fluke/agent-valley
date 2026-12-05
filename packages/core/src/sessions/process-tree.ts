import { type ChildProcess, spawn, spawnSync } from "node:child_process"

/** One row of the POSIX process table: `started` tells a live process from a later one that reused its PID. */
export interface ProcessTableEntry {
  pid: number
  ppid: number
  pgid: number
  started: string
}

/**
 * Descendants that left the root's process group (a shell tool started with setsid, a test fixture that
 * daemonizes), recorded per root so a later signal still reaches them after the root has exited and the
 * OS re-parented them. Without this, killing the root's group left them running after a service stop.
 */
const escapedByRoot = new WeakMap<ChildProcess, Map<number, string>>()

/** Sessions and verification commands start in their own POSIX process group. */
export function signalProcessTree(proc: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (!proc.pid) return
  if (process.platform === "win32") {
    // taskkill /T walks the parent PID chain, so it ends every descendant whose parent is still running.
    const args = ["/pid", String(proc.pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])]
    const killer = spawn("taskkill", args, { stdio: "ignore" })
    killer.once("error", () => proc.kill(signal))
    return
  }
  // Read the tree before the group signal: once the root exits, its escaped descendants lose their parent link.
  const escaped = escapedDescendants(proc)
  try {
    signalProcessGroup(proc, signal)
  } finally {
    signalEscaped(escaped, signal)
  }
}

function signalProcessGroup(proc: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = proc.pid as number
  try {
    // The leader can exit while its children still own the group.
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      try {
        process.kill(-pid, 0)
      } catch (probeError) {
        // Natural exit can race the signal. Only absence of the full group
        // proves cleanup; a live or uninspectable group remains uncertain.
        if ((probeError as NodeJS.ErrnoException).code === "ESRCH") return
      }
      throw error
    }
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    if (proc.exitCode === null && proc.signalCode == null) {
      try {
        proc.kill(signal)
      } catch (handleError) {
        // A child handle can lag OS exit. Never suppress a permission failure
        // unless both the group and leader are independently proven absent.
        if ((handleError as NodeJS.ErrnoException).code === "EPERM" && rootAndGroupAbsent(pid)) return
        throw handleError
      }
    }
  }
}

/** Live descendants of `proc` outside its process group, including ones recorded by an earlier signal. */
function escapedDescendants(proc: ChildProcess): ProcessTableEntry[] {
  const table = readProcessTable()
  if (!table) return []
  const remembered = escapedByRoot.get(proc) ?? new Map<number, string>()
  const escaped = findEscapedDescendants(table, proc.pid as number, remembered)
  if (escaped.length) escapedByRoot.set(proc, new Map(escaped.map((entry) => [entry.pid, entry.started])))
  else escapedByRoot.delete(proc)
  return escaped
}

/**
 * Walks the parent links from `rootPid` and from previously recorded descendants that are still the same
 * process. Members of the root's own group are left to the group signal.
 */
export function findEscapedDescendants(
  table: readonly ProcessTableEntry[],
  rootPid: number,
  remembered: ReadonlyMap<number, string> = new Map(),
): ProcessTableEntry[] {
  const children = new Map<number, ProcessTableEntry[]>()
  for (const entry of table) {
    const siblings = children.get(entry.ppid)
    if (siblings) siblings.push(entry)
    else children.set(entry.ppid, [entry])
  }
  const found = new Map<number, ProcessTableEntry>()
  const queue = [rootPid]
  for (const entry of table) {
    if (remembered.get(entry.pid) === entry.started && isSignalable(entry.pid, rootPid)) {
      found.set(entry.pid, entry)
      queue.push(entry.pid)
    }
  }
  while (queue.length) {
    const parent = queue.shift() as number
    for (const child of children.get(parent) ?? []) {
      if (found.has(child.pid) || !isSignalable(child.pid, rootPid)) continue
      found.set(child.pid, child)
      queue.push(child.pid)
    }
  }
  return [...found.values()].filter((entry) => entry.pgid !== rootPid)
}

function isSignalable(pid: number, rootPid: number): boolean {
  return pid > 1 && pid !== rootPid && pid !== process.pid && pid !== process.ppid
}

function signalEscaped(escaped: readonly ProcessTableEntry[], signal: "SIGTERM" | "SIGKILL"): void {
  const groups = new Set<number>()
  for (const entry of escaped) {
    // A descendant that leads its own group takes that group's later members with it.
    const target = entry.pgid === entry.pid ? -entry.pid : entry.pid
    if (target < 0) {
      if (groups.has(target)) continue
      groups.add(target)
    }
    try {
      process.kill(target, signal)
    } catch {
      // Best effort: the descendant may already have exited, and the root group's outcome is what callers prove.
    }
  }
}

/** One `ps` snapshot of every process; undefined when the table cannot be read. */
export function readProcessTable(): ProcessTableEntry[] | undefined {
  if (process.platform === "win32") return undefined
  try {
    const result = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "lstart="], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
    if (result.status !== 0 || !result.stdout) return undefined
    return parseProcessTable(result.stdout)
  } catch {
    return undefined
  }
}

export function parseProcessTable(text: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = []
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line)
    if (!match) continue
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      started: (match[4] as string).replace(/\s+/g, " "),
    })
  }
  return entries
}

/** Absence of this root PID and its detached process group, not all descendants. */
export function rootAndGroupAbsent(pid: number): boolean {
  return absent(-pid) && absent(pid)
}

function absent(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}
