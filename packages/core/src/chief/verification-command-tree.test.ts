import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { executeVerificationCommand } from "./verification-command"

const roots: string[] = []
const leftovers: number[] = []
afterEach(async () => {
  for (const pid of leftovers.splice(0))
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // Already ended.
    }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return condition()
}

describe.skipIf(process.platform === "win32")("verification command process tree", () => {
  it("ends a test fixture that left the command's process group when the command times out", async () => {
    const root = await mkdtemp(join(tmpdir(), "av-verify-tree-"))
    roots.push(root)
    // A test that starts a fixture server in its own session and then hangs, like a killed cargo test attempt.
    await writeFile(
      join(root, "fixture.test.mjs"),
      [
        'import { spawn } from "node:child_process"',
        'import { writeFileSync } from "node:fs"',
        'const fixture = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })',
        'writeFileSync("fixture.pid", String(fixture.pid))',
        "setInterval(() => {}, 1000)",
      ].join("\n"),
    )
    const pidFile = join(root, "fixture.pid")
    const pending = executeVerificationCommand("node", ["--test", "fixture.test.mjs"], {
      cwd: root,
      timeoutMs: 5_000,
      maxOutputBytes: 100_000,
    })
    const outcome = pending.then(
      () => undefined,
      (error: unknown) => error,
    )
    const started = await waitFor(async () => (await readFile(pidFile, "utf8").catch(() => "")).length > 0, 4_500)
    const error = await outcome
    expect(started).toBe(true)
    const pid = Number(await readFile(pidFile, "utf8"))
    leftovers.push(pid)
    expect(String(error)).toContain("timed out")
    expect(await waitFor(() => !alive(pid))).toBe(true)
  })
})
