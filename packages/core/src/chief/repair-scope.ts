import { repairFindingOwners, selectRepairTaskId } from "./coordinator-state"
import type { Mission } from "./types"

const TEXT_LIMIT = 32_000
const FINDINGS_LIMIT = 50
/** A bare repair reason (verification output, a gate rejection) is also in the prompt elsewhere; keep a summary. */
const REASON_LIMIT = 4_000

export interface RepairScopePlan {
  /** The task the repair is recorded against; always one of `executeIds` when a scope was given. */
  targetTaskId: string | undefined
  /** Every task id the scope matched, in scope order. */
  scopedIds: string[]
  /** Tasks that re-execute: the scoped tasks owning a finding, or every scoped task when ownership is unknown. */
  resetTaskIds: ReadonlySet<string> | undefined
  /** Scoped tasks that own no finding: their delivered work is re-reviewed, not re-executed. */
  reviewTaskIds: ReadonlySet<string> | undefined
  /** The findings each re-executed task receives in its Actor prompt. */
  findingsFor(taskId: string): string[]
}

/**
 * Splits a repair scope by finding ownership. A scope used to reset every task it matched, including tasks
 * matched only as dependents, and saved the findings under the target task alone: the other Actors re-ran
 * with nothing to act on and each spent an attempt.
 */
export function planRepairScope(
  mission: Mission,
  reason: string,
  scope?: string | ReadonlySet<string> | null,
  findings?: readonly string[],
): RepairScopePlan {
  const selectedTargetId = typeof scope === "string" ? scope : selectRepairTaskId(mission, reason)
  const scopedIds = scope && typeof scope !== "string" ? [...scope] : []
  const owners = scopedIds.length && findings?.length ? repairFindingOwners(mission, findings) : undefined
  const ownerIds = owners ? scopedIds.filter((id) => owners.has(id)) : []
  const executeIds = ownerIds.length ? ownerIds : scopedIds
  const targetTaskId =
    executeIds.length > 0 ? (executeIds.find((id) => id === selectedTargetId) ?? executeIds[0]) : selectedTargetId
  // A review that names no task (null scope) repairs the selected target alone; approved siblings stay.
  const resetTaskIds =
    typeof scope === "string" || scope === null
      ? targetTaskId
        ? new Set([targetTaskId])
        : undefined
      : executeIds.length
        ? new Set(executeIds)
        : undefined
  const reviewIds = ownerIds.length ? scopedIds.filter((id) => !ownerIds.includes(id)) : []
  const fallback = bounded(
    findings?.length ? findings : [reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT)} [...]` : reason],
  )
  return {
    targetTaskId,
    scopedIds,
    resetTaskIds,
    reviewTaskIds: reviewIds.length ? new Set(reviewIds) : undefined,
    findingsFor: (taskId) => {
      const owned = owners?.get(taskId)
      return owned?.length ? bounded(owned) : fallback
    },
  }
}

/** Every task the repair sent back to an Actor carries the findings it has to resolve. */
export function assignRepairFindings(mission: Mission, plan: RepairScopePlan): void {
  for (const state of mission.tasks) {
    if (state.status !== "pending") continue
    if (plan.resetTaskIds ? !plan.resetTaskIds.has(state.id) : state.id !== plan.targetTaskId) continue
    const findings = plan.findingsFor(state.id)
    if (findings.length) state.missionRepairFindings = findings
    else delete state.missionRepairFindings
  }
}

function bounded(findings: readonly string[]): string[] {
  return findings
    .map((finding) => finding.trim().slice(0, TEXT_LIMIT))
    .filter((finding) => finding.length > 0)
    .slice(0, FINDINGS_LIMIT)
}

/** History text for a scoped repair, naming which tasks re-run and which are only re-reviewed. */
export function repairScopeMessage(plan: RepairScopePlan): string {
  const executed = plan.resetTaskIds ? [...plan.resetTaskIds] : []
  const reviewed = plan.reviewTaskIds ? [...plan.reviewTaskIds] : []
  return reviewed.length
    ? `Final review repair scope matched ${plan.scopedIds.join(", ")}; ${executed.join(", ")} own the findings and re-run, ${reviewed.join(", ")} own none and are re-reviewed without a new Actor attempt; other approved tasks keep their delivered work.`
    : `Final review repair scope matched ${plan.scopedIds.join(", ")}; other approved tasks keep their delivered work.`
}
