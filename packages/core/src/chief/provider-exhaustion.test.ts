import { describe, expect, it } from "vitest"
import { EXHAUSTION_WINDOW_MS, recordExhaustion, seededExhaustion } from "./provider-exhaustion"

const at = (ms: number) => new Date(Date.parse("2026-10-05T00:00:00.000Z") + ms).toISOString()
const hour = 60 * 60 * 1_000
const child = (createdAt: string, exhaustedAgents: Array<"codex" | "qwen">) => ({
  createdAt,
  handoff: { exhaustedAgents, routes: {}, continuations: {} },
})

describe("provider exhaustion records", () => {
  it("records a provider the child found exhausted at the current time", () => {
    expect(recordExhaustion([], child(at(0), ["codex"]), at(hour))).toEqual([{ agentType: "codex", at: at(hour) }])
  })

  it("keeps the first time for a provider the child was started with", () => {
    const recorded = [{ agentType: "codex", at: at(0) }]

    // The child began two hours after the limit was met and ended nine hours after it.
    const next = recordExhaustion(recorded, child(at(2 * hour), ["codex"]), at(9 * hour))

    expect(next).toEqual(recorded)
    expect(Date.parse(at(9 * hour)) - Date.parse(next[0]?.at ?? "")).toBeGreaterThan(EXHAUSTION_WINDOW_MS)
  })

  it("keeps the first time when the same child reports its own finding again", () => {
    const first = recordExhaustion([], child(at(0), ["codex"]), at(hour))

    expect(recordExhaustion(first, child(at(0), ["codex"]), at(3 * hour))).toEqual(first)
  })

  it("renews a record that had lapsed before the child started", () => {
    const recorded = [
      { agentType: "codex", at: at(0) },
      { agentType: "qwen", at: at(0) },
    ]

    expect(recordExhaustion(recorded, child(at(7 * hour), ["codex"]), at(8 * hour))).toEqual([
      { agentType: "codex", at: at(8 * hour) },
      { agentType: "qwen", at: at(0) },
    ])
  })

  it("leaves the records alone for a child with no exhausted provider", () => {
    const recorded = [{ agentType: "codex", at: at(0) }]

    expect(recordExhaustion(recorded, { createdAt: at(hour) }, at(2 * hour))).toEqual(recorded)
  })
})

describe("seeded provider exhaustion", () => {
  it("seeds exhausted providers within the exhaustion window", () => {
    const operation = {
      exhaustedProviders: [
        { agentType: "codex", at: at(hour) },
        { agentType: "qwen", at: at(2 * hour) },
      ],
    }
    expect(seededExhaustion(operation, at(3 * hour))).toEqual({
      exhaustedAgents: ["codex", "qwen"],
      routes: {},
      continuations: {},
    })
  })

  it("omits providers past the exhaustion window", () => {
    const operation = {
      exhaustedProviders: [
        { agentType: "codex", at: at(0) },
        { agentType: "qwen", at: at(7 * hour) },
      ],
    }
    expect(seededExhaustion(operation, at(8 * hour))).toEqual({
      exhaustedAgents: ["qwen"],
      routes: {},
      continuations: {},
    })
  })

  it("returns undefined when all providers are expired or list is empty", () => {
    const expired = {
      exhaustedProviders: [{ agentType: "codex", at: at(0) }],
    }
    expect(seededExhaustion(expired, at(7 * hour))).toBeUndefined()
    expect(seededExhaustion({}, at(hour))).toBeUndefined()
    expect(seededExhaustion({ exhaustedProviders: [] }, at(hour))).toBeUndefined()
  })
})

describe("account-aware operation exhaustion", () => {
  const marked = (createdAt: string, account: string) => ({
    createdAt,
    handoff: {
      exhaustedAgents: ["claude" as const],
      exhaustion: { claude: { at: createdAt, account, resetAt: at(5 * hour) } },
      routes: {},
      continuations: {},
    },
  })

  it("carries the child's account and reset time, and starts a new entry when another account runs out", () => {
    const first = recordExhaustion([], marked(at(0), "account-a"), at(hour))
    expect(first).toEqual([{ agentType: "claude", at: at(hour), account: "account-a", resetAt: at(5 * hour) }])
    expect(recordExhaustion(first, marked(at(hour), "account-a"), at(2 * hour))).toEqual(first)
    expect(recordExhaustion(first, marked(at(hour), "account-b"), at(2 * hour))).toEqual([
      { agentType: "claude", at: at(2 * hour), account: "account-b", resetAt: at(5 * hour) },
    ])
  })

  it("seeds the account facts so the next child can release a switched account, and skips a past reset", () => {
    const operation = {
      exhaustedProviders: [
        { agentType: "claude", at: at(hour), account: "account-a" },
        { agentType: "codex", at: at(hour), resetAt: at(2 * hour) },
      ],
    }
    expect(seededExhaustion(operation, at(90 * 60_000))).toEqual({
      exhaustedAgents: ["claude", "codex"],
      exhaustion: {
        claude: { at: at(hour), account: "account-a" },
        codex: { at: at(hour), resetAt: at(2 * hour) },
      },
      routes: {},
      continuations: {},
    })
    expect(seededExhaustion(operation, at(3 * hour))).toEqual({
      exhaustedAgents: ["claude"],
      exhaustion: { claude: { at: at(hour), account: "account-a" } },
      routes: {},
      continuations: {},
    })
  })
})
