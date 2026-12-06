import { describe, expect, it, vi } from "vitest"
import { recordIntegrationCheck } from "./coordinator-integration"
import { fixture, plan } from "./goal-supervision.fixture"
import { excerptEnds } from "./output-excerpt"
import { operatorIntegrationResult } from "./runtime-integration-check"
import type { ChiefTaskState } from "./types"

const SUMMARY = "av-runner: INTEGRATION CHECK FAILED. Failed steps: bun-tests."

/** A long failing run as the verification gate retains it: passing lines first, the failure and summary last. */
function longFailingOutput(): string {
  const passing = Array.from(
    { length: 200 },
    (_, index) => `(pass) fixed desktop invoke boundary > case ${index} sends the one request and accepts it [0.4ms]`,
  )
  return [
    ...passing,
    "",
    "1 tests failed:",
    "(fail) native exports may omit hash-verified declarations without inventing executable lines [8.83ms]",
    "",
    " 528 pass",
    " 1 fail",
    "Ran 529 tests across 22 files. [238.19s]",
    SUMMARY,
  ]
    .join("\n")
    .slice(-10_240)
}

describe("integration check history message", () => {
  it("records the true end of a long failing operator command, where its failure summary is", async () => {
    const { mission, ports } = fixture()
    const worker = mission.personas.find((persona) => persona.id === "worker")
    if (!worker) throw new Error("Expected the fixture worker")
    worker.skills = ["oma-backend"]
    mission.plan = plan
    const state: ChiefTaskState = {
      id: "onboarding",
      reviewerId: "reviewer",
      status: "reviewing",
      attempts: 1,
      output: "done",
    }
    mission.tasks = [state]
    const command = "bun scripts/integration-runner.ts"
    const logPath = "/workspace/goal-mission/.agent-valley/integration-checks/2026-12-06T13-23-10-921Z.log"
    ports.integrationCheck = vi.fn(async () =>
      operatorIntegrationResult(command, { ok: false, timedOut: false, output: longFailingOutput() }, logPath),
    )
    const history: string[] = []

    await recordIntegrationCheck(mission, ports, [state], async (_stage, message) => {
      history.push(message)
    })

    const message = history.at(-1) ?? ""
    expect(message).toMatch(/^Contract command checks fail on the integrated tree before review of onboarding\. /)
    expect(message).toContain(command)
    expect(message).toContain(`Complete output of this check: ${logPath}`)
    expect(message).toContain("(fail) native exports may omit hash-verified declarations")
    expect(message.endsWith(SUMMARY)).toBe(true)
    expect(message).toMatch(/\[… \d+ characters omitted …\]/)
    expect(message.length).toBeLessThanOrEqual(3_200)
    expect(state.integrationCheck?.output.endsWith(SUMMARY)).toBe(true)
  })
})

describe("excerptEnds", () => {
  it("returns short text unchanged", () => {
    expect(excerptEnds("short output", 100)).toBe("short output")
  })

  it("keeps the start and the true end within the bound and marks the cut", () => {
    const text = `HEAD\n${"x".repeat(20_000)}\nLAST LINE`
    const excerpt = excerptEnds(text, 1_000, 100)
    expect(excerpt.length).toBeLessThanOrEqual(1_000)
    expect(excerpt.startsWith("HEAD\n")).toBe(true)
    expect(excerpt.endsWith("\nLAST LINE")).toBe(true)
    expect(excerpt).toMatch(/\[… \d+ characters omitted …\]/)
  })
})
