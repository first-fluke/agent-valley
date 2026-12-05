import { type ChildProcess, spawn } from "node:child_process"
import { describe, expect, it } from "vitest"
import { findEscapedDescendants, parseProcessTable, signalProcessTree } from "./process-tree"

const started = "Sat Dec  5 21:00:00 2026"

describe("process table parsing", () => {
  it("reads pid, parent, group and start time from ps output", () => {
    const table = parseProcessTable(
      `  4100     1  4100 Sat Dec  5 21:00:00 2026\n  4101  4100  4101 Sat Dec  5 21:00:01 2026\n\n`,
    )
    expect(table).toEqual([
      { pid: 4100, ppid: 1, pgid: 4100, started: "Sat Dec 5 21:00:00 2026" },
      { pid: 4101, ppid: 4100, pgid: 4101, started: "Sat Dec 5 21:00:01 2026" },
    ])
  })
})

describe("escaped descendants", () => {
  const entry = (pid: number, ppid: number, pgid: number, at = started) => ({ pid, ppid, pgid, started: at })

  it("returns descendants outside the root's group and leaves group members to the group signal", () => {
    const table = [
      entry(500, 1, 500),
      // An Actor shell started with setsid, and the compiler it runs.
      entry(501, 500, 501),
      entry(502, 501, 501),
      // A plain child that stays in the root's group.
      entry(503, 500, 500),
      // Unrelated processes.
      entry(600, 1, 600),
      entry(601, 600, 600),
    ]
    expect(findEscapedDescendants(table, 500).map((found) => found.pid)).toEqual([501, 502])
  })

  it("still finds a recorded descendant after the root exited and it was re-parented", () => {
    const table = [entry(501, 1, 501), entry(502, 501, 501), entry(700, 1, 700)]
    expect(findEscapedDescendants(table, 500).map((found) => found.pid)).toEqual([])
    const remembered = new Map([[501, started]])
    expect(findEscapedDescendants(table, 500, remembered).map((found) => found.pid)).toEqual([501, 502])
  })

  it("ignores a recorded PID that now belongs to another process", () => {
    const table = [entry(501, 1, 501, "Sat Dec  5 22:00:00 2026")]
    expect(findEscapedDescendants(table, 500, new Map([[501, started]]))).toEqual([])
  })

  it("never returns the current process or its parent", () => {
    const table = [entry(process.pid, 500, process.pid), entry(process.ppid, 500, process.ppid)]
    expect(findEscapedDescendants(table, 500)).toEqual([])
  })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return condition()
}

describe.skipIf(process.platform === "win32")("process tree termination", () => {
  it("ends a descendant that started its own process group, also after the root has exited", async () => {
    // The descendant ignores SIGTERM and runs in its own session, like an Actor's shell tool or a test fixture.
    const descendant =
      "process.on('SIGTERM', () => {}); process.stdout.write('ready ' + process.pid + '\\n'); setInterval(() => {}, 1000)"
    const rootScript = `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { detached: true, stdio: ["ignore", "inherit", "ignore"] }); setInterval(() => {}, 1000)`
    const root: ChildProcess = spawn(process.execPath, ["-e", rootScript], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    let output = ""
    root.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    let pid: number | undefined
    try {
      expect(await waitFor(() => /ready (\d+)/.test(output))).toBe(true)
      pid = Number(/ready (\d+)/.exec(output)?.[1])
      signalProcessTree(root, "SIGTERM")
      expect(await waitFor(() => root.exitCode !== null || root.signalCode !== null)).toBe(true)
      // The root is gone and the descendant ignored SIGTERM; it is now parented by the OS, not by the root.
      expect(alive(pid)).toBe(true)
      signalProcessTree(root, "SIGKILL")
      const descendantPid = pid
      expect(await waitFor(() => !alive(descendantPid))).toBe(true)
    } finally {
      root.stdout?.destroy()
      for (const target of [pid, root.pid ? -root.pid : undefined])
        if (target)
          try {
            process.kill(target, "SIGKILL")
          } catch {
            // Already ended.
          }
    }
  })
})
