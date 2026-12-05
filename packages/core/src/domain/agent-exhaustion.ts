export type AgentExhaustion = "context" | "usage"

/** Recognizes terminal provider exhaustion, excluding transient throttling and local run limits. */
export function classifyAgentExhaustion(reason: string): AgentExhaustion | undefined {
  const normalized = reason.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ")
  if (
    /\bcontext (?:length|window) (?:is )?(?:exceeded|exhausted|full)|\bcontext (?:length|window) limit|\b(?:maximum|max) context length|\bprompt (?:is )?too long|\btoo many (?:input |prompt )tokens|\btoken budget (?:is )?exhausted\b/i.test(
      normalized,
    )
  )
    return "context"
  if (
    /\busage limit (?:is )?(?:reached|exceeded)|\binsufficient (?:quota|credits?)\b|\b(?:(?:credit|usage) balance|credits?) (?:is |are )?(?:too )?(?:low|exhausted|depleted)|\bout of credits\b|\b(?:hit|reached) (?:your |the )?(?:usage |subscription |weekly |monthly |daily )limit\b|\b(?:you(?:'|’)ve|you have) hit your (?!rate\b)(?:[\w.]+ ){0,3}limit\b|\bquota (?:is )?(?:exceeded|exhausted)|\b(?:usage|subscription) allowance (?:is )?(?:exhausted|depleted)\b/i.test(
      normalized,
    )
  )
    return "usage"
  return undefined
}

const resetUnitMs = (unit: string): number | undefined => {
  if (/^d(?:ays?)?$/i.test(unit)) return 86_400_000
  if (/^h(?:ours?|rs?)?$/i.test(unit)) return 3_600_000
  if (/^m(?:in(?:ute)?s?)?$/i.test(unit)) return 60_000
  if (/^s(?:ec(?:ond)?s?)?$/i.test(unit)) return 1_000
  return undefined
}

const resetTime = (ms: number): string | undefined =>
  Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined

/**
 * Reset time a native usage-limit message states unambiguously: an epoch suffix (`usage limit reached|1733400000`),
 * an ISO timestamp after "resets"/"try again", or a relative "try again in 4 days 3 hours". Wall-clock phrases
 * without a date or zone ("resets 3am") are not guessed.
 */
export function usageResetAt(reason: string, now = Date.now()): string | undefined {
  const epoch = /usage limit reached\|(\d{10,13})\b/i.exec(reason)?.[1]
  if (epoch) return resetTime(epoch.length > 10 ? Number(epoch) : Number(epoch) * 1_000)
  const stamp =
    /\b(?:resets?|try again|retry)\b[^\n\d]{0,24}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(
      reason,
    )?.[1]
  if (stamp) return resetTime(Date.parse(stamp))
  const relative = /\b(?:resets?|try again|retry)\s+in\s+(\d+\s*[a-z]+(?:[\s,]*(?:and\s+)?\d+\s*[a-z]+){0,3})/i.exec(
    reason,
  )?.[1]
  if (!relative) return undefined
  let total = 0
  for (const [, count, unit] of relative.matchAll(/(\d+)\s*([a-z]+)/gi)) {
    const scale = resetUnitMs(unit ?? "")
    if (scale === undefined) return undefined
    total += Number(count) * scale
  }
  return total > 0 ? resetTime(now + total) : undefined
}
