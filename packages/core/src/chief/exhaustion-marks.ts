import { usageResetAt } from "../domain/agent-exhaustion"
import { actorAccountIdentity } from "./actor-account"
import type { HandoffState } from "./handoff-contract"
import type { ChiefPorts, Mission } from "./types"

type AccountIdentity = ChiefPorts["accountIdentity"]

/** The port's account identity, or the one the local Actor environment selects (actor-account.ts). */
const identityOf = (account: AccountIdentity, vendor: string) => (account ?? actorAccountIdentity)(vendor)

/** Records the account and stated reset time behind a vendor that just reported usage exhaustion. */
export function markExhausted(
  state: HandoffState,
  vendor: string,
  failure: string,
  account: AccountIdentity,
  now = Date.now(),
): void {
  const identity = identityOf(account, vendor)
  const resetAt = usageResetAt(failure, now)
  state.exhaustion ??= {}
  state.exhaustion[vendor] = {
    at: new Date(now).toISOString(),
    ...(identity ? { account: identity } : {}),
    ...(resetAt && Date.parse(resetAt) > now ? { resetAt } : {}),
  }
}

/**
 * An exhaustion entry is stale once its stated reset time has passed, or when the vendor now signs in with a
 * different account than the one that ran out. Entries saved without these facts stay until an explicit --retry.
 */
export function staleExhaustion(
  state: HandoffState | undefined,
  account: AccountIdentity,
  now = Date.now(),
): Array<{ vendor: string; reason: string }> {
  return (state?.exhaustedAgents ?? []).flatMap((vendor) => {
    const mark = state?.exhaustion?.[vendor]
    if (!mark) return []
    if (mark.resetAt && Date.parse(mark.resetAt) <= now)
      return [{ vendor, reason: `its usage allowance reset at ${mark.resetAt}` }]
    const current = mark.account ? identityOf(account, vendor) : undefined
    return current && current !== mark.account ? [{ vendor, reason: "it now signs in with a different account" }] : []
  })
}

/** Drops stale exhaustion entries and the handoff routes they forced, so the original vendor is tried again. */
export function releaseStaleExhaustion(
  mission: Mission,
  ports: Pick<ChiefPorts, "accountIdentity">,
  now = Date.now(),
): string[] {
  const state = mission.handoff
  const stale = staleExhaustion(state, ports.accountIdentity, now)
  if (!state || !stale.length) return []
  const vendors = stale.map((entry) => entry.vendor)
  state.exhaustedAgents = state.exhaustedAgents.filter((vendor) => !vendors.includes(vendor))
  for (const vendor of vendors) delete state.exhaustion?.[vendor]
  for (const persona of mission.personas) {
    const route = state.routes[persona.id]
    if (route && vendors.includes(persona.agentType) && route.agentType !== persona.agentType)
      delete state.routes[persona.id]
  }
  const at = new Date(now).toISOString()
  for (const { vendor, reason } of stale)
    mission.history.push({
      at,
      stage: "handoff-released",
      message: `Usage exhaustion for ${vendor} no longer applies because ${reason}; ${vendor} is eligible again.`,
    })
  return vendors
}
