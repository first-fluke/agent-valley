import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { releaseRetainedTaskBuildOutputs } from "./mission-storage"
import { parallelGit } from "./parallel-git"
import { prepareTaskWorktree, releaseAppliedTaskWorktrees } from "./parallel-workspace"
import type { Mission } from "./types"

let directory: string
let mission: Mission
const git = (args: string[]) => parallelGit(mission.workspace.path, args)
const missing = (path: string) => expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" })
const noProcesses = async () => []
const trimmed = (paths: string[]) => paths.map((path) => path.replace(/\/$/, ""))

async function interruptedAttempt(taskId: string) {
  const attempt = await prepareTaskWorktree(mission, taskId, 1)
  await writeFile(join(attempt.path, "a.txt"), `Unapplied edit of ${taskId}\n`)
  await mkdir(join(attempt.path, "target", "debug", "deps"), { recursive: true })
  await writeFile(join(attempt.path, "target", "debug", "deps", "test-binary"), "heavy build output")
  return attempt
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "av-mission-storage-"))
  const root = join(directory, "mission")
  await mkdir(root)
  mission = {
    id: "storage-fixture",
    goal: "Release build output of retained Actor repositories",
    chiefId: "chief",
    personas: [],
    workspace: {
      issueId: "storage-fixture",
      key: "fixture",
      path: root,
      branch: "fixture",
      status: "idle",
      createdAt: "2026-12-05",
    },
    verifyCommand: "true",
    timeoutSec: 5,
    maxRepairs: 0,
    status: "completed",
    tasks: [],
    history: [],
    createdAt: "2026-12-05",
    updatedAt: "2026-12-05",
  }
  await git(["init", "-q", "-b", "fixture"])
  await writeFile(join(root, "a.txt"), "A baseline\n")
  await writeFile(join(root, ".gitignore"), "target/\n.agent-valley/\n")
  await git(["add", "."])
  await git([
    "-c",
    "user.name=AV storage test",
    "-c",
    "user.email=storage@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  ])
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe("build output of Actor repositories a completed mission keeps", () => {
  it("removes the ignored build output of an unapplied attempt and keeps its edits and Git metadata", async () => {
    const attempt = await interruptedAttempt("interrupted")
    const { retained } = await releaseAppliedTaskWorktrees(mission)
    expect(retained).toEqual([attempt.path])

    const result = await releaseRetainedTaskBuildOutputs(mission, retained, { probe: noProcesses })

    expect(trimmed(result.released)).toEqual([join(attempt.path, "target")])
    expect(result.kept).toEqual([])
    expect(result.errors).toEqual([])
    await missing(join(attempt.path, "target"))
    expect(await readFile(join(attempt.path, "a.txt"), "utf8")).toBe("Unapplied edit of interrupted\n")
    expect((await lstat(join(attempt.path, ".git"))).isDirectory()).toBe(true)
  })

  it("keeps the build output of a repository a live process still holds", async () => {
    const attempt = await interruptedAttempt("held")
    const held = join(attempt.path, "target", "debug", "deps", "test-binary")
    const probe = async () => [{ pid: process.pid + 100_000, command: "cargo", path: held }]

    const result = await releaseRetainedTaskBuildOutputs(mission, [attempt.path], { probe })

    expect(result.released).toEqual([])
    expect(result.kept).toHaveLength(1)
    expect(result.kept[0]?.reason).toContain("Still in use")
    expect(await readFile(held, "utf8")).toBe("heavy build output")
  })

  it("removes nothing before the mission is completed", async () => {
    const attempt = await interruptedAttempt("running")
    mission.status = "executing"

    const result = await releaseRetainedTaskBuildOutputs(mission, [attempt.path], { probe: noProcesses })

    expect(result.released).toEqual([])
    expect(result.kept).toEqual([{ path: attempt.path, reason: "Mission is executing, not completed." }])
    expect(await readFile(join(attempt.path, "target", "debug", "deps", "test-binary"), "utf8")).toBe(
      "heavy build output",
    )
  })

  it("leaves directories that are not this mission's Actor repositories untouched", async () => {
    const attempt = await interruptedAttempt("owned")
    const stray = join(dirname(attempt.path), "unrecorded")
    await mkdir(join(stray, "target"), { recursive: true })
    await writeFile(join(stray, "target", "keep.bin"), "unknown output")

    const result = await releaseRetainedTaskBuildOutputs(mission, [stray], { probe: noProcesses })

    expect(result.released).toEqual([])
    expect(result.kept).toEqual([{ path: stray, reason: "Not an Actor repository of this mission." }])
    expect(await readFile(join(stray, "target", "keep.bin"), "utf8")).toBe("unknown output")
  })

  it("dry run lists the removable build output without removing it", async () => {
    const attempt = await interruptedAttempt("preview")

    const result = await releaseRetainedTaskBuildOutputs(mission, [attempt.path], { probe: noProcesses, apply: false })

    expect(trimmed(result.released)).toEqual([join(attempt.path, "target")])
    expect(await readFile(join(attempt.path, "target", "debug", "deps", "test-binary"), "utf8")).toBe(
      "heavy build output",
    )
  })
})
