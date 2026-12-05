import { type HandoffState, handoffStateSchema } from "./handoff-contract"
import type { Mission } from "./types"

/** How long a usage-exhausted provider is assumed exhausted before a child tries it again. */
export const EXHAUSTION_WINDOW_MS = 6 * 60 * 60 * 1_000

/** `account` and `resetAt` carry the child's exhaustion facts, so a later child can tell a switched account. */
export type ExhaustedProvider = { agentType: string; at: string; account?: string; resetAt?: string }

/** Providers a recent child found usage-exhausted start the next child already handed off (6-hour window). */
export function seededExhaustion(
  operation: { exhaustedProviders?: ExhaustedProvider[] },
  now: string,
): Mission["handoff"] | undefined {
  const horizon = Date.parse(now) - EXHAUSTION_WINDOW_MS
  const recent = (operation.exhaustedProviders ?? []).filter(
    (entry) => Date.parse(entry.at) >= horizon && !(entry.resetAt && Date.parse(entry.resetAt) <= Date.parse(now)),
  )
  if (!recent.length) return undefined
  const exhaustion: NonNullable<HandoffState["exhaustion"]> = {}
  for (const { agentType, at, account, resetAt } of recent)
    if (account || resetAt)
      exhaustion[agentType] = { at, ...(account ? { account } : {}), ...(resetAt ? { resetAt } : {}) }
  const parsed = handoffStateSchema.safeParse({
    exhaustedAgents: recent.map((entry) => entry.agentType),
    ...(Object.keys(exhaustion).length ? { exhaustion } : {}),
    routes: {},
    continuations: {},
  })
  return parsed.success ? parsed.data : undefined
}

/**
 * Adds the providers a child holds as exhausted. A provider the child was started with, or one it
 * already reported, keeps the time it was first found: renewing it at every child would keep the
 * window open for good and the provider would never be tried again. A provider that ran out again on
 * another account starts a new entry with that account's facts.
 */
export function recordExhaustion(
  recorded: ExhaustedProvider[],
  child: Pick<Mission, "createdAt" | "handoff">,
  now: string,
): ExhaustedProvider[] {
  const known = Date.parse(child.createdAt) - EXHAUSTION_WINDOW_MS
  const next = [...recorded]
  for (const agentType of child.handoff?.exhaustedAgents ?? []) {
    const mark = child.handoff?.exhaustion?.[agentType]
    const entry: ExhaustedProvider = {
      agentType,
      at: now,
      ...(mark?.account ? { account: mark.account } : {}),
      ...(mark?.resetAt ? { resetAt: mark.resetAt } : {}),
    }
    const index = next.findIndex((existing) => existing.agentType === agentType)
    const previous = next[index]
    if (!previous) next.push(entry)
    else if (Date.parse(previous.at) < known || (mark?.account && mark.account !== previous.account))
      next[index] = entry
  }
  return next
}
