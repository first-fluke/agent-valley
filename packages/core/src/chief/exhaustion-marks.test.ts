import { describe, expect, it, vi } from "vitest"
import { actorAccountIdentity } from "./actor-account"
import { createMissionRun } from "./coordinator-run"
import { createMissionContract } from "./coordinator-state"
import { executionPolicySchema } from "./execution"
import { markExhausted, releaseStaleExhaustion, staleExhaustion } from "./exhaustion-marks"
import { fixture } from "./goal-supervision.fixture"
import { type HandoffState, handoffStateSchema } from "./handoff-contract"
import type { Persona } from "./types"

const now = Date.parse("2026-12-05T03:29:00.000Z")

function setup(account: Record<string, string>) {
  const value = fixture()
  value.mission.executionPolicy = executionPolicySchema.parse({})
  value.ports.discoverReadyAgents = vi.fn(async () => ["codex", "claude"])
  value.ports.accountIdentity = vi.fn((agentType: string) => account[agentType])
  const chief = value.mission.personas[0] as Persona
  const contract = createMissionContract(value.mission)
  const run = createMissionRun(value.mission, value.ports, contract.assert, () => {})
  return { ...value, chief, run }
}

describe("account-aware usage exhaustion", () => {
  it("records the account and the stated reset time with a new exhaustion entry", () => {
    const state: HandoffState = { exhaustedAgents: ["claude"], routes: {}, continuations: {} }
    const reset = Math.floor(now / 1_000) + 3_600
    markExhausted(state, "claude", `Claude AI usage limit reached|${reset}`, () => "account-a", now)
    expect(state.exhaustion?.claude).toEqual({
      at: new Date(now).toISOString(),
      account: "account-a",
      resetAt: new Date(reset * 1_000).toISOString(),
    })
    expect(handoffStateSchema.parse(state)).toEqual(state)
  })

  it("treats an entry as stale after an account switch or its reset time, but keeps legacy entries", () => {
    const state: HandoffState = {
      exhaustedAgents: ["claude", "codex", "qwen"],
      exhaustion: {
        claude: { at: new Date(now).toISOString(), account: "account-a" },
        codex: { at: new Date(now).toISOString(), resetAt: new Date(now - 1).toISOString() },
      },
      routes: {},
      continuations: {},
    }
    expect(staleExhaustion(state, () => "account-a", now).map((entry) => entry.vendor)).toEqual(["codex"])
    expect(staleExhaustion(state, () => "account-b", now).map((entry) => entry.vendor)).toEqual(["claude", "codex"])
  })

  it("releases a stale vendor and the handoff route it forced, and records why", () => {
    const { mission } = fixture()
    mission.handoff = {
      exhaustedAgents: ["codex"],
      exhaustion: { codex: { at: new Date(now).toISOString(), account: "account-a" } },
      routes: { chief: { agentType: "claude" }, worker: { agentType: "qwen" } },
      continuations: {},
    }
    expect(releaseStaleExhaustion(mission, { accountIdentity: () => "account-b" }, now)).toEqual(["codex"])
    expect(mission.handoff).toEqual({
      exhaustedAgents: [],
      exhaustion: {},
      routes: { worker: { agentType: "qwen" } },
      continuations: {},
    })
    expect(mission.history.at(-1)).toMatchObject({ stage: "handoff-released" })
    expect(mission.history.at(-1)?.message).toContain("different account")
  })

  it("calls a vendor again after the operator switches to an account with headroom", async () => {
    const account = { codex: "account-a", claude: "claude-account" }
    const value = setup(account)
    value.runAgent.mockRejectedValueOnce(new Error("usage_limit_reached"))

    await value.run(value.chief, "Plan", "plan")
    expect(value.runAgent.mock.calls.map((call) => call[0].agentType)).toEqual(["codex", "claude"])
    expect(value.mission.handoff?.exhaustedAgents).toEqual(["codex"])
    expect(value.mission.handoff?.exhaustion?.codex?.account).toBe("account-a")

    // Same account: the exhaustion still redirects without calling codex.
    await value.run(value.chief, "Plan", "plan")
    expect(value.runAgent.mock.calls.at(-1)?.[0].agentType).toBe("claude")

    account.codex = "account-b"
    await value.run(value.chief, "Plan", "plan")
    expect(value.runAgent.mock.calls.at(-1)?.[0].agentType).toBe("codex")
    expect(value.mission.handoff?.exhaustedAgents).toEqual([])
    expect(value.mission.handoff?.routes.chief).toBeUndefined()
  })

  it("keeps redirecting on an entry saved before account tracking", async () => {
    const value = setup({ codex: "account-b" })
    value.mission.handoff = { exhaustedAgents: ["codex"], routes: {}, continuations: {} }

    await value.run(value.chief, "Plan", "plan")
    expect(value.runAgent.mock.calls.map((call) => call[0].agentType)).toEqual(["claude"])
  })
})

describe("actor account identity", () => {
  it("changes with the vendor profile directory and never contains the values", () => {
    const a = actorAccountIdentity("claude", { HOME: "/home/op", CLAUDE_CONFIG_DIR: "/profiles/a" })
    const b = actorAccountIdentity("claude", { HOME: "/home/op", CLAUDE_CONFIG_DIR: "/profiles/b" })
    expect(a).not.toBe(b)
    expect(a).toBe(actorAccountIdentity("claude", { HOME: "/home/op", CLAUDE_CONFIG_DIR: "/profiles/a" }))
    expect(a).not.toContain("profiles")
    expect(actorAccountIdentity("codex", { HOME: "/home/op", CODEX_HOME: "/codex/a" })).not.toBe(
      actorAccountIdentity("codex", { HOME: "/home/op", CODEX_HOME: "/codex/b" }),
    )
    // Another vendor's profile does not change this vendor's identity.
    expect(actorAccountIdentity("claude", { HOME: "/home/op", CODEX_HOME: "/codex/a" })).toBe(
      actorAccountIdentity("claude", { HOME: "/home/op", CODEX_HOME: "/codex/b" }),
    )
  })
})
