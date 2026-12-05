import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { coordinate } from "./coordinator"
import { finalReviewRepairScope, resetTaskApprovals } from "./coordinator-state"
import { brief, fixture, passed } from "./goal-supervision.fixture"
import { fallbackReport } from "./reports"
import { finalCriteria, validateMission } from "./schemas"
import type { ChiefTask, ChiefTaskState, Mission, Review } from "./types"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function task(id: string, dependencies: string[] = []): ChiefTask {
  return { id, title: id, personaId: "worker", instructions: `Do ${id}`, acceptance: [`${id} done`], dependencies }
}

function passingFinal(mission: Mission): string {
  return JSON.stringify({
    passed: true,
    summary: "Approved",
    findings: [],
    criteria: finalCriteria(mission).map((criterion) => ({ criterion, passed: true, evidence: "inspected" })),
  })
}

function failingFinal(mission: Mission, findings: string[]): string {
  return JSON.stringify({
    passed: false,
    summary: "Findings remain",
    findings,
    criteria: finalCriteria(mission).map((criterion) => ({ criterion, passed: false, evidence: "missing" })),
  })
}

/** Run the fixture to completion on a chosen plan, then return a reloadable finished mission. */
async function completeMission(value: ReturnType<typeof fixture>, tasks: ChiefTask[]): Promise<Mission> {
  value.mission.maxRepairs = 3
  const original = value.runAgent.getMockImplementation()
  value.runAgent.mockImplementation(async (...args) => {
    if (args[3] === "plan") return JSON.stringify({ tasks, goalBrief: brief })
    return (await original?.(...args)) ?? ""
  })
  await coordinate(value.mission, value.ports)
  if (value.mission.status !== "completed") throw new Error("Expected the fixture mission to complete")
  return validateMission(structuredClone(value.mission))
}

/** Resume a finished mission where the first final review fails with `findings`, then passes. */
function failThenPassFinal(value: ReturnType<typeof fixture>, findings: string[]): void {
  const original = value.runAgent.getMockImplementation()
  let finalCalls = 0
  value.runAgent.mockImplementation(async (actor, prompt, mission, stage, context) => {
    if (stage === "work") return `Repaired ${context?.taskId}`
    if (stage === "review") return passed
    if (stage === "final-review") return ++finalCalls === 1 ? failingFinal(mission, findings) : passingFinal(mission)
    if (stage === "report") return JSON.stringify(fallbackReport(mission))
    return (await original?.(actor, prompt, mission, stage, context)) ?? passed
  })
  value.verify.mockImplementation(async () => ({ ok: true, output: "verified" }))
}

function completed(id: string, index: number, paths: string[] = []): ChiefTaskState {
  return {
    id,
    reviewerId: "reviewer",
    status: "completed",
    attempts: 1,
    output: `output ${index}`,
    review: { passed: true, summary: "passed", findings: [] },
    fingerprint: `fingerprint-${index}`,
    ...(paths.length > 0
      ? {
          changeSet: {
            version: 1,
            inputTree: "a".repeat(40),
            deliveryTree: "b".repeat(40),
            files: paths.map((path) => ({ path, status: "modified" as const, size: 10, sha256: "c".repeat(64) })),
            diff: "",
            diffTruncated: false,
          },
        }
      : {}),
  }
}

describe("final-review repair scope derivation", () => {
  const mission = (tasks: ChiefTask[], states: ChiefTaskState[] = []): Mission => ({
    ...fixture().mission,
    plan: { tasks },
    tasks: states,
  })
  const review = (findings: string[], summary = "findings"): Review => ({ passed: false, summary, findings })

  it("includes a named task and its transitive dependents", () => {
    const tasks = [task("task-1"), task("task-2"), task("task-3", ["task-2"]), task("task-4", ["task-3"])]
    const scope = finalReviewRepairScope(mission(tasks), review(["task-2 is missing evidence files"]))
    expect([...(scope ?? [])].sort()).toEqual(["task-2", "task-3", "task-4"])
  })

  it("matches whole task ids only", () => {
    const tasks = [task("task-6"), task("task-60")]
    const scope = finalReviewRepairScope(mission(tasks), review(["task-6 is missing evidence"]))
    expect([...(scope ?? [])]).toEqual(["task-6"])
  })

  it("matches delivered changeSet file ownership with normalized paths and includes transitive dependents", () => {
    const tasks = [task("implement"), task("independent-qa"), task("integration", ["independent-qa"])]
    const states = [
      completed("implement", 1, ["src/app.ts"]),
      completed("independent-qa", 2, ["docs/qa/report.md"]),
      completed("integration", 3, ["src/index.ts"]),
    ]
    for (const finding of [
      "Overstated assertion in docs/qa/report.md",
      "Overstated assertion in `./docs/qa/report.md:42`.",
      "Overstated assertion in (docs\\qa\\report.md#L10-L20)",
      "Overstated assertion in 'docs/qa/report.md:10:5': fix it.",
    ]) {
      const scope = finalReviewRepairScope(mission(tasks, states), review([finding]))
      expect([...(scope ?? [])].sort()).toEqual(["independent-qa", "integration"])
    }
  })

  it("matches multiple owning tasks when findings cite files from different tasks", () => {
    const tasks = [task("independent-qa"), task("docs-sync"), task("unrelated"), task("release", ["docs-sync"])]
    const states = [
      completed("independent-qa", 1, ["docs/qa/report.md"]),
      completed("docs-sync", 2, ["docs/architecture.md"]),
      completed("unrelated", 3, ["src/unrelated.ts"]),
      completed("release", 4, ["CHANGELOG.md"]),
    ]
    const scope = finalReviewRepairScope(
      mission(tasks, states),
      review(["`docs/qa/report.md:12` and `./docs/architecture.md#L5` both contain stale claims."]),
    )
    expect([...(scope ?? [])].sort()).toEqual(["docs-sync", "independent-qa", "release"])
  })

  it("does not false-positive on substring paths, unrelated prose, or review.summary", () => {
    const tasks = [task("independent-qa"), task("integration")]
    const states = [
      completed("independent-qa", 1, ["docs/qa/report.md"]),
      completed("integration", 2, ["src/index.ts"]),
    ]
    expect(
      finalReviewRepairScope(
        mission(tasks, states),
        review(
          [
            "The report is incomplete.",
            "See other/docs/qa/report.md and docs/qa/report.md.bak and report.md for details.",
          ],
          "src/index.ts passed all checks",
        ),
      ),
    ).toBeNull()
  })

  it("returns null when no task id or delivered file is named", () => {
    const tasks = [task("task-1"), task("task-2")]
    expect(finalReviewRepairScope(mission(tasks), review(["The configured-target obligation remains"]))).toBeNull()
  })
})

describe("scoped task approval reset", () => {
  it("re-reviews delivered tasks without re-executing them when only approvals are stale", () => {
    const { mission } = fixture()
    mission.tasks = [completed("task-1", 1), completed("task-2", 2)]
    const outputs = mission.tasks.map((state) => state.output)
    resetTaskApprovals(mission, { preserveUnfinished: true, reviewOnly: true })
    expect(mission.tasks.map((state) => state.status)).toEqual(["reviewing", "reviewing"])
    expect(mission.tasks.map((state) => state.output)).toEqual(outputs)
    expect(mission.tasks.every((state) => state.review === undefined && state.fingerprint === undefined)).toBe(true)
  })

  it("resets only the named tasks and preserves approved tasks with a recorded fingerprint", () => {
    const { mission } = fixture()
    mission.plan = { tasks: [task("task-1"), task("task-2")] }
    mission.tasks = [completed("task-1", 1), completed("task-2", 2)]
    resetTaskApprovals(mission, { keepReviews: true, resetTaskIds: new Set(["task-2"]) })
    expect(mission.tasks[0]).toMatchObject({
      status: "completed",
      output: "output 1",
      fingerprint: "fingerprint-1",
      review: { passed: true },
    })
    expect(mission.tasks[1]).toMatchObject({ status: "pending" })
    expect(mission.tasks[1]?.output).toBeUndefined()
    expect(mission.tasks[1]?.fingerprint).toBeUndefined()
    expect(mission.history.some((event) => event.stage === "task-preserved" && event.taskId === "task-1")).toBe(true)
    expect(mission.history.some((event) => event.stage === "task-preserved" && event.taskId === "task-2")).toBe(false)
  })

  it("re-executes the selected target and re-reviews delivered siblings when no scope is supplied", () => {
    const { mission } = fixture()
    mission.plan = { tasks: [task("task-1"), task("task-2")] }
    mission.tasks = [completed("task-1", 1), completed("task-2", 2)]
    resetTaskApprovals(mission, { keepReviews: true })
    expect(mission.tasks[0]).toMatchObject({ status: "reviewing", output: "output 1" })
    expect(mission.tasks[0]?.review).toBeUndefined()
    expect(mission.tasks[0]?.fingerprint).toBeUndefined()
    expect(mission.tasks[1]).toMatchObject({ status: "pending" })
    expect(mission.tasks[1]?.output).toBeUndefined()
    expect(mission.history.some((event) => event.stage === "task-preserved")).toBe(false)
  })

  it("re-executes every explicitly scoped task even when it is not the selected target", () => {
    const { mission } = fixture()
    mission.plan = { tasks: [task("task-1"), task("task-2"), task("task-3")] }
    mission.tasks = [completed("task-1", 1), completed("task-2", 2), completed("task-3", 3)]
    resetTaskApprovals(mission, {
      keepReviews: true,
      resetTaskIds: new Set(["task-1", "task-2"]),
      targetTaskId: "task-2",
    })
    expect(mission.tasks[0]).toMatchObject({ status: "pending" })
    expect(mission.tasks[0]?.output).toBeUndefined()
    expect(mission.tasks[1]).toMatchObject({ status: "pending" })
    expect(mission.tasks[1]?.output).toBeUndefined()
    expect(mission.tasks[2]).toMatchObject({ status: "completed", output: "output 3", review: { passed: true } })
  })
})

describe("final-review repair through the coordinator", () => {
  it("re-runs only the named task and keeps every other approved task completed", async () => {
    const value = fixture()
    const tasks = Array.from({ length: 9 }, (_, index) => task(`task-${index + 1}`))
    const finished = await completeMission(value, tasks)
    value.snapshots.length = 0
    failThenPassFinal(value, ["task-6 is missing evidence files", "The configured-target obligation remains"])
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    const byId = new Map(result.tasks.map((state) => [state.id, state]))
    for (let index = 1; index <= 9; index += 1) {
      const state = byId.get(`task-${index}`)
      expect(state?.status).toBe("completed")
      expect(state?.review?.passed).toBe(true)
      expect(state?.output).toBeTruthy()
      expect(state?.fingerprint).toBeTruthy()
      if (index === 6) expect(state).toMatchObject({ attempts: 2, output: "Repaired task-6" })
      else {
        expect(state).toMatchObject({ attempts: 1 })
        expect(state?.output).toContain("Changed onboarding.ts")
      }
    }
    const preserved = result.history.filter((event) => event.stage === "task-preserved").map((event) => event.taskId)
    expect(preserved.sort()).toEqual(["task-1", "task-2", "task-3", "task-4", "task-5", "task-7", "task-8", "task-9"])
    expect(result.finalReview?.passed).toBe(true)
    expect(result.verification?.ok).toBe(true)
  })

  it("repairs the selected task, keeps the others and records why when the final review names no task", async () => {
    const value = fixture()
    const tasks = Array.from({ length: 3 }, (_, index) => task(`task-${index + 1}`))
    const finished = await completeMission(value, tasks)
    value.snapshots.length = 0
    failThenPassFinal(value, ["The configured-target obligation remains unresolved"])
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    const byId = new Map(result.tasks.map((state) => [state.id, state]))
    for (const id of ["task-1", "task-2"]) {
      expect(byId.get(id)).toMatchObject({ status: "completed", attempts: 1, review: { passed: true } })
      expect(byId.get(id)?.output).toContain("Changed onboarding.ts")
    }
    expect(byId.get("task-3")).toMatchObject({ status: "completed", attempts: 2, output: "Repaired task-3" })
    const preserved = result.history.filter((event) => event.stage === "task-preserved").map((event) => event.taskId)
    expect(preserved.sort()).toEqual(["task-1", "task-2"])
    expect(
      result.history.some(
        (event) =>
          event.stage === "repair-scope" &&
          event.taskId === "task-3" &&
          event.message.includes("named no specific task") &&
          event.message.includes("task-3"),
      ),
    ).toBe(true)
  })

  it("re-reviews the dependent tasks of a named task without spending an Actor attempt on them", async () => {
    const value = fixture()
    const tasks = [task("task-1"), task("task-2"), task("task-3", ["task-2"])]
    const finished = await completeMission(value, tasks)
    value.snapshots.length = 0
    failThenPassFinal(value, ["task-2 is missing evidence files"])
    const before = value.runAgent.mock.calls.length
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    const byId = new Map(result.tasks.map((state) => [state.id, state]))
    expect(byId.get("task-1")).toMatchObject({ status: "completed", attempts: 1 })
    expect(byId.get("task-1")?.output).toContain("Changed onboarding.ts")
    expect(byId.get("task-2")).toMatchObject({ status: "completed", attempts: 2, output: "Repaired task-2" })
    // task-3 owns no finding: its delivered work is re-reviewed against the repaired files, not re-run.
    expect(byId.get("task-3")).toMatchObject({ status: "completed", attempts: 1, review: { passed: true } })
    expect(byId.get("task-3")?.output).toContain("Changed onboarding.ts")
    const calls = value.runAgent.mock.calls.slice(before)
    expect(calls.filter((call) => call[3] === "work" && call[4]?.taskId === "task-3")).toHaveLength(0)
    expect(calls.filter((call) => call[3] === "review" && call[4]?.taskId === "task-3")).toHaveLength(1)
    expect(result.history.some((event) => event.stage === "task-preserved" && event.taskId === "task-1")).toBe(true)
  })

  it("repairs the file-owning task instead of falling back when the final review cites its delivered path", async () => {
    const value = fixture()
    const tasks = [task("implement"), task("independent-qa"), task("integration")]
    const finished = await completeMission(value, tasks)
    const qaState = finished.tasks.find((state) => state.id === "independent-qa")
    if (!qaState) throw new Error("Expected independent-qa task state")
    qaState.changeSet = {
      version: 1,
      inputTree: "a".repeat(40),
      deliveryTree: "b".repeat(40),
      files: [{ path: "docs/qa/report.md", status: "modified", size: 42, sha256: "c".repeat(64) }],
      diff: "",
      diffTruncated: false,
    }
    value.snapshots.length = 0
    failThenPassFinal(value, ["Overstated assertion in `./docs/qa/report.md:42` must be corrected."])
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    const byId = new Map(result.tasks.map((state) => [state.id, state]))
    expect(byId.get("implement")).toMatchObject({ status: "completed", attempts: 1 })
    expect(byId.get("independent-qa")).toMatchObject({
      status: "completed",
      attempts: 2,
      output: "Repaired independent-qa",
    })
    expect(byId.get("integration")).toMatchObject({ status: "completed", attempts: 1 })
    const preserved = result.history.filter((event) => event.stage === "task-preserved").map((event) => event.taskId)
    expect(preserved.sort()).toEqual(["implement", "integration"])
    const scopeEvents = result.history.filter((event) => event.stage === "repair-scope")
    expect(scopeEvents).toHaveLength(1)
    expect(scopeEvents[0]).toMatchObject({ taskId: "independent-qa" })
    expect(scopeEvents[0]?.message).toContain("independent-qa")
    expect(scopeEvents[0]?.message).not.toContain("named no specific task")
  })

  it("matches files delivered by a direct-in-workspace task without manual changeSet injection", async () => {
    const root = await mkdtemp(join(tmpdir(), "av-direct-scope-"))
    roots.push(root)
    const { runCommand } = await import("../workspace/worktree-lifecycle")
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "AV Test"],
      ["config", "user.email", "av@example.invalid"],
    ]) {
      await runCommand("git", args, { cwd: root })
    }
    await writeFile(join(root, ".gitignore"), ".agent-valley/\n")
    await runCommand("git", ["add", "."], { cwd: root })
    await runCommand("git", ["commit", "-m", "initial"], { cwd: root })

    const value = fixture()
    value.mission.workspace.path = root
    const { captureWorkspaceTree, collectDirectChangeSet } = await import("./parallel-workspace")
    value.ports.captureWorkspaceTree = captureWorkspaceTree
    value.ports.collectDirectChangeSet = collectDirectChangeSet

    const tasks = [task("implement"), task("independent-qa")]
    value.mission.maxRepairs = 3
    const original = value.runAgent.getMockImplementation()
    value.runAgent.mockImplementation(async (actor, prompt, m, stage, context) => {
      if (stage === "plan") return JSON.stringify({ tasks, goalBrief: brief })
      if (stage === "work") {
        if (context?.taskId === "independent-qa") {
          await mkdir(join(root, "docs/qa"), { recursive: true })
          await writeFile(join(root, "docs/qa/report.md"), "# QA Report\n")
        } else {
          await writeFile(join(root, "app.ts"), "export const app = 1;\n")
        }
        await original?.(actor, prompt, m, stage, context)
        return "Work done"
      }
      return (await original?.(actor, prompt, m, stage, context)) ?? passed
    })

    await coordinate(value.mission, value.ports)
    expect(value.mission.status).toBe("completed")

    const qaState = value.mission.tasks.find((s) => s.id === "independent-qa")
    expect(qaState?.changeSet).toBeDefined()
    expect(qaState?.changeSet?.files.map((f) => f.path)).toContain("docs/qa/report.md")

    const scope = finalReviewRepairScope(value.mission, {
      passed: false,
      summary: "findings",
      findings: ["Overstated assertion in `./docs/qa/report.md:42` must be corrected."],
    })
    expect([...(scope ?? [])]).toEqual(["independent-qa"])
  })
})

describe("a success criterion no repair reaches", () => {
  /** Every final review rejects the mission's criterion with a finding that names no task. */
  function alwaysFailFinal(value: ReturnType<typeof fixture>): void {
    const original = value.runAgent.getMockImplementation()
    value.runAgent.mockImplementation(async (actor, prompt, mission, stage, context) => {
      if (stage === "work") return `Repaired ${context?.taskId}`
      if (stage === "review") return passed
      if (stage === "final-review") return failingFinal(mission, ["The suite still takes longer than the stated limit"])
      if (stage === "report") return JSON.stringify(fallbackReport(mission))
      return (await original?.(actor, prompt, mission, stage, context)) ?? passed
    })
    value.verify.mockImplementation(async () => ({ ok: true, output: "verified" }))
  }
  const finalReviews = (value: ReturnType<typeof fixture>) =>
    value.runAgent.mock.calls.filter((call) => call[3] === "final-review").length

  it("records the repeated criterion unmet and delivers when the operator chose that policy", async () => {
    // Regression: a finished mission waited 22 hours for the decision the operator had already made twice.
    const value = fixture()
    const finished = await completeMission(value, [task("task-1"), task("task-2")])
    alwaysFailFinal(value)
    process.env.AV_REPEATED_FINAL_REVIEW = "record-unmet"
    try {
      const result = await coordinate(finished, value.ports)
      expect(result.status).toBe("completed")
      expect(result.criterionWaivers?.map((waiver) => waiver.criterion)).toEqual(finalCriteria(result))
      expect(result.criterionWaivers?.[0]?.reason).toContain("The suite still takes longer than the stated limit")
      expect(result.finalReview?.passed).toBe(true)
      expect(result.finalReview?.criteria?.every((entry) => !entry.passed && entry.waived)).toBe(true)
      expect(result.history.filter((event) => event.stage === "repair-scope")).toHaveLength(1)
    } finally {
      delete process.env.AV_REPEATED_FINAL_REVIEW
    }
  })

  it("repairs once, then stops for the operator when the same criterion fails again", async () => {
    const value = fixture()
    const finished = await completeMission(value, [task("task-1"), task("task-2")])
    const before = finalReviews(value)
    alwaysFailFinal(value)
    const result = await coordinate(finished, value.ports)

    expect(finalReviews(value) - before).toBe(2)
    expect(result.status).toBe("paused")
    expect(result.error).toContain("failed again on the same success criteria")
    expect(result.error).toContain("--waive-criterion")
    expect(result.error).toContain(`1. ${finalCriteria(result)[0]}`)
    expect(result.supervision?.finalReviewFailures).toEqual(finalCriteria(result))
    // One repair was attempted; the second failure starts none.
    expect(result.history.filter((event) => event.stage === "repair-scope")).toHaveLength(1)
    expect(result.tasks.map((state) => state.status)).toEqual(["completed", "completed"])
  })

  it("completes with the criterion reported as unmet once the operator waived it", async () => {
    const value = fixture()
    const finished = await completeMission(value, [task("task-1"), task("task-2")])
    const criterion = finalCriteria(finished)[0] as string
    finished.criterionWaivers = [
      { at: "2026-11-18T06:00:00.000Z", criterion, reason: "Scheduled as the goal of the next cycle." },
    ]
    alwaysFailFinal(value)
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    expect(result.finalReview).toMatchObject({ passed: true, findings: [] })
    expect(result.finalReview?.criteria).toEqual([{ criterion, passed: false, evidence: "missing", waived: true }])
    expect(result.history.some((event) => event.stage === "repair-scope")).toBe(false)
    expect(result.tasks.every((state) => state.attempts === 1)).toBe(true)
  })
})
