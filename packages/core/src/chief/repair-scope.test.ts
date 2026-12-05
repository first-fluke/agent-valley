import { describe, expect, it } from "vitest"
import { coordinate } from "./coordinator"
import { repairFindingOwners, resetTaskApprovals } from "./coordinator-state"
import { brief, fixture } from "./goal-supervision.fixture"
import { taskStateSchema } from "./mission-state-schema"
import { reviewPrompt, workPrompt } from "./prompts"
import { assignRepairFindings, planRepairScope } from "./repair-scope"
import { fallbackReport } from "./reports"
import { finalCriteria, validateMission } from "./schemas"
import type { ChiefTask, ChiefTaskState, Mission } from "./types"

function task(id: string, dependencies: string[] = []): ChiefTask {
  return { id, title: id, personaId: "worker", instructions: `Do ${id}`, acceptance: [`${id} done`], dependencies }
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
    ...(paths.length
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

/** The shape of the reported mission: one shared root, three lanes, and an integration task on top. */
const lanes = () => [
  task("task-1"),
  task("task-2a", ["task-1"]),
  task("task-2b", ["task-1"]),
  task("task-2c", ["task-1"]),
  task("task-4", ["task-2a", "task-2b", "task-2c"]),
]
const B1 = "B1: task-2a parses the empty header as a record; reject it in src/lane_a.rs."
const B2 = "B2: task-2b leaks the lock on the error path in src/lane_b.rs."
const B3 = "B3: task-2b never flushes the final batch in src/lane_b.rs."

function laneMission(): Mission {
  const { mission } = fixture()
  mission.plan = { tasks: lanes() }
  // task-1 delivered the shared module every lane edits as well.
  mission.tasks = [
    completed("task-1", 1, ["src/lib.rs"]),
    completed("task-2a", 2, ["src/lane_a.rs", "src/lib.rs"]),
    completed("task-2b", 3, ["src/lane_b.rs", "src/lib.rs"]),
    completed("task-2c", 4, ["src/lane_c.rs", "src/lib.rs"]),
    completed("task-4", 5, ["tests/integration.rs"]),
  ]
  return mission
}

describe("repair finding ownership", () => {
  it("gives a finding that names a task to that task only, even when it cites a file other tasks also edited", () => {
    const mission = laneMission()
    const owners = repairFindingOwners(mission, [`${B1} The helper in src/lib.rs is fine.`, B2, B3])
    expect([...owners.keys()].sort()).toEqual(["task-2a", "task-2b"])
    expect(owners.get("task-2b")).toEqual([B2, B3])
  })

  it("falls back to the tasks that delivered a cited file when a finding names no task", () => {
    const mission = laneMission()
    const owners = repairFindingOwners(mission, ["The lock in src/lane_b.rs leaks on error."])
    expect([...owners.keys()]).toEqual(["task-2b"])
  })
})

describe("repair scope plan", () => {
  it("re-runs the tasks that own findings, re-reviews scoped dependents and keeps the rest", () => {
    const mission = laneMission()
    const scope = new Set(["task-1", "task-2a", "task-2b", "task-2c", "task-4"])
    const plan = planRepairScope(mission, [B1, B2, B3].join("; "), scope, [B1, B2, B3])
    expect([...(plan.resetTaskIds ?? [])]).toEqual(["task-2a", "task-2b"])
    expect([...(plan.reviewTaskIds ?? [])]).toEqual(["task-1", "task-2c", "task-4"])
    expect(plan.targetTaskId && plan.resetTaskIds?.has(plan.targetTaskId)).toBe(true)

    resetTaskApprovals(mission, {
      keepReviews: true,
      resetTaskIds: plan.resetTaskIds,
      reviewTaskIds: plan.reviewTaskIds,
      targetTaskId: plan.targetTaskId,
    })
    assignRepairFindings(mission, plan)
    const byId = new Map(mission.tasks.map((state) => [state.id, state]))
    expect(byId.get("task-2a")).toMatchObject({ status: "pending", missionRepairFindings: [B1] })
    expect(byId.get("task-2b")).toMatchObject({ status: "pending", missionRepairFindings: [B2, B3] })
    for (const id of ["task-1", "task-2c", "task-4"]) {
      // Re-reviewed: the delivered output stays and no Actor attempt is spent.
      expect(byId.get(id)).toMatchObject({ status: "reviewing", attempts: 1 })
      expect(byId.get(id)?.output).toBeDefined()
      expect(byId.get(id)?.missionRepairFindings).toBeUndefined()
    }
  })

  it("re-runs a scoped dependent that was not approved yet, with every finding as context", () => {
    const mission = laneMission()
    const qa = mission.tasks.find((state) => state.id === "task-4") as ChiefTaskState
    qa.status = "reviewing"
    delete qa.review
    delete qa.fingerprint
    const plan = planRepairScope(mission, "returned", new Set(["task-2a", "task-4"]), [B1])
    expect([...(plan.resetTaskIds ?? [])]).toEqual(["task-2a", "task-4"])
    expect(plan.reviewTaskIds).toBeUndefined()
    expect(plan.targetTaskId).toBe("task-2a")
    expect(plan.findingsFor("task-4")).toEqual([B1])
  })

  it("hands every reset task the whole repair when ownership is unknown", () => {
    const mission = laneMission()
    const scope = new Set(["task-2c", "task-4"])
    const reason = "Verification failed: tests/integration.rs::lanes_agree"
    const plan = planRepairScope(mission, reason, scope)
    expect([...(plan.resetTaskIds ?? [])]).toEqual(["task-2c", "task-4"])
    expect(plan.reviewTaskIds).toBeUndefined()
    resetTaskApprovals(mission, { keepReviews: true, resetTaskIds: plan.resetTaskIds, targetTaskId: plan.targetTaskId })
    assignRepairFindings(mission, plan)
    for (const id of ["task-2c", "task-4"])
      expect(mission.tasks.find((state) => state.id === id)?.missionRepairFindings).toEqual([reason])
  })

  it("puts the owned findings in the Actor prompt and the task review prompt, and survives as saved task state", () => {
    const mission = laneMission()
    const plan = planRepairScope(mission, "findings", new Set(["task-2a", "task-2b"]), [B1, B2, B3])
    resetTaskApprovals(mission, { keepReviews: true, resetTaskIds: plan.resetTaskIds, targetTaskId: plan.targetTaskId })
    assignRepairFindings(mission, plan)
    const state = mission.tasks.find((entry) => entry.id === "task-2b") as ChiefTaskState
    const definition = mission.plan?.tasks.find((entry) => entry.id === "task-2b") as ChiefTask
    const persona = mission.personas.find((entry) => entry.id === "worker")
    if (!persona) throw new Error("Expected the worker persona")
    const work = workPrompt(mission, definition, state, persona)
    expect(work).toContain(`"missionRepairFindings":${JSON.stringify([B2, B3])}`)
    expect(work).not.toContain("parses the empty header")
    expect(reviewPrompt(mission, definition, state)).toContain("never flushes the final batch")
    // Saved mission state keeps the findings across a service restart.
    expect(taskStateSchema.parse(structuredClone(state)).missionRepairFindings).toEqual([B2, B3])
  })
})

describe("scoped repair through the coordinator", () => {
  it("sends each lane its own findings and does not re-run tasks that own none", async () => {
    const value = fixture()
    value.mission.maxRepairs = 3
    const original = value.runAgent.getMockImplementation()
    value.runAgent.mockImplementation(async (...args) => {
      if (args[3] === "plan") return JSON.stringify({ tasks: lanes(), goalBrief: brief })
      return (await original?.(...args)) ?? ""
    })
    await coordinate(value.mission, value.ports)
    expect(value.mission.status).toBe("completed")
    const finished = validateMission(structuredClone(value.mission))

    let finalReviews = 0
    value.runAgent.mockImplementation(async (actor, prompt, mission, stage, context) => {
      if (stage === "work") return `Repaired ${context?.taskId}`
      if (stage === "final-review")
        return JSON.stringify(
          ++finalReviews === 1
            ? {
                passed: false,
                summary: "Three blocking defects",
                findings: [B1, B2, B3],
                criteria: finalCriteria(mission).map((criterion) => ({ criterion, passed: false, evidence: "B1-B3" })),
              }
            : {
                passed: true,
                summary: "Approved",
                findings: [],
                criteria: finalCriteria(mission).map((criterion) => ({ criterion, passed: true, evidence: "fixed" })),
              },
        )
      if (stage === "report") return JSON.stringify(fallbackReport(mission))
      return (await original?.(actor, prompt, mission, stage, context)) ?? ""
    })
    const before = value.runAgent.mock.calls.length
    const result = await coordinate(finished, value.ports)

    expect(result.status).toBe("completed")
    const calls = value.runAgent.mock.calls.slice(before)
    const workFor = (id: string) => calls.filter((call) => call[3] === "work" && call[4]?.taskId === id)
    expect(workFor("task-2a")).toHaveLength(1)
    // Each lane is handed exactly the findings it owns, not only its own earlier passing review.
    expect(workFor("task-2a")[0]?.[1]).toContain(`"missionRepairFindings":${JSON.stringify([B1])}`)
    expect(workFor("task-2b")).toHaveLength(1)
    expect(workFor("task-2b")[0]?.[1]).toContain(`"missionRepairFindings":${JSON.stringify([B2, B3])}`)
    for (const id of ["task-1", "task-2c", "task-4"]) expect(workFor(id)).toHaveLength(0)

    const byId = new Map(result.tasks.map((state) => [state.id, state]))
    expect(byId.get("task-2a")).toMatchObject({ status: "completed", attempts: 2 })
    expect(byId.get("task-2b")).toMatchObject({ status: "completed", attempts: 2 })
    for (const id of ["task-1", "task-2c", "task-4"]) expect(byId.get(id)).toMatchObject({ attempts: 1 })
    for (const state of result.tasks) expect(state.missionRepairFindings).toBeUndefined()
    const preserved = result.history.filter((event) => event.stage === "task-preserved").map((event) => event.taskId)
    expect(preserved.sort()).toEqual(["task-1", "task-2c"])
  })
})
