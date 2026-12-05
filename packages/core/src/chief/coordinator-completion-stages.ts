import { createHash } from "node:crypto"
import { ensureCurrentMissionContainers, verifyMissionContainers } from "./coordinator-container"
import { applyVerificationResult } from "./coordinator-results"
import { assertCurrentReviewGates } from "./coordinator-review-gates"
import { ReadOnlyViolation } from "./coordinator-run"
import type { CoordinatorContext, StageTransition } from "./coordinator-stages"
import { finalReviewRepairScope, selectRepairTaskId, selectVerificationRepairScope } from "./coordinator-state"
import { MissionPause, pauseForFailure, recordPause } from "./execution"
import {
  blockingCriteria,
  finalCriteria,
  REPEATED_FINAL_REVIEW_ENV,
  recordRepeatedCriteriaUnmet,
  repeatedFinalReviewPolicy,
  validateFinalReview,
} from "./goal-evidence"
import { reviewPrompt } from "./prompts"
import { fallbackReport } from "./reports"
import { reviewGatesAreCurrent } from "./review-gate-check"
import { parseFinalReview } from "./schemas"
import { canReusePriorVerification } from "./verification-reuse"

export async function verifyMission(context: CoordinatorContext): Promise<StageTransition> {
  const {
    mission,
    ports,
    checkpoint,
    save,
    checkAbort,
    assertContract,
    protectedFailure,
    requestRecovery,
    requestRepair,
  } = context
  checkAbort()
  const reusableFingerprint = context.reusableVerificationFingerprint
  delete context.reusableVerificationFingerprint
  if (reusableFingerprint !== undefined) {
    const current = await ports.fingerprint(mission)
    if (current === reusableFingerprint && canReusePriorVerification(mission, current)) {
      mission.fingerprint = current
      await save(
        "verify-reused",
        `Reused passing verification for unchanged workspace fingerprint ${current}; proceeding directly to final review.`,
      )
      return { kind: "next", stage: "approval" }
    }
  }
  await checkpoint.transition("verifying", "verify", "Running the operator's verification command.")
  checkAbort()
  let result: { ok: boolean; output?: string }
  try {
    result = await ports.verify(mission)
    assertContract()
  } catch (error) {
    if (!mission.supervision || protectedFailure(error)) throw error
    const reason = `Verification process failed: ${error instanceof Error ? error.message : String(error)}`
    await requestRecovery(reason, selectRepairTaskId(mission, reason))
    return { kind: "next", stage: "tasks" }
  }
  checkAbort()
  applyVerificationResult(mission, result, await ports.fingerprint(mission))
  await save("verify", mission.verification.ok ? "Verification passed." : "Verification failed.")
  if (!mission.verification.ok) {
    const reason = mission.verification.output ?? "The operator's verification command failed"
    const repairScope = selectVerificationRepairScope(mission, reason)
    const targetTaskId =
      (typeof repairScope === "string"
        ? repairScope
        : repairScope instanceof Set && repairScope.size > 0
          ? selectRepairTaskId(mission, reason, [...repairScope].at(-1))
          : undefined) ?? selectRepairTaskId(mission, reason)

    let failureKey: string
    const failingCheckShas = mission.goalVerification?.evidence
      ? [
          ...new Set(
            mission.goalVerification.evidence
              .filter((entry) => !entry.waived)
              .flatMap((entry) => entry.checks)
              .filter((check) => !check.passed)
              .map((check) => check.checkSha256),
          ),
        ].sort()
      : []
    if (failingCheckShas.length > 0) {
      failureKey = `${targetTaskId ?? ""}:${failingCheckShas.join(",")}`.slice(0, 1_000)
    } else {
      const outputHash = createHash("sha256").update(reason.trim()).digest("hex")
      failureKey = `${targetTaskId ?? ""}:${outputHash}`.slice(0, 1_000)
    }

    if (mission.supervision) {
      const previousKey = mission.supervision.verificationFailureKey
      mission.supervision.verificationFailureKey = failureKey
      if (previousKey && previousKey === failureKey) {
        delete mission.supervision.verificationFailureKey
        await requestRecovery(reason, targetTaskId)
        return { kind: "next", stage: "tasks" }
      }
    }

    await requestRepair(reason, repairScope ?? selectRepairTaskId(mission, reason))
    return { kind: "next", stage: "tasks" }
  }
  if (mission.supervision?.verificationFailureKey) {
    delete mission.supervision.verificationFailureKey
  }
  if (!reviewGatesAreCurrent(mission, mission.verification.fingerprint)) {
    if ((mission.gateReviewRefreshes ?? 0) >= mission.maxRepairs + 1) {
      const reason =
        "Verification repeatedly changes files already inspected by review gates. Make verification stable before retrying; the saved gate refresh allowance is exhausted."
      await requestRecovery(reason, selectRepairTaskId(mission, reason))
      return { kind: "next", stage: "tasks" }
    }
    mission.gateReviewRefreshes = (mission.gateReviewRefreshes ?? 0) + 1
    await save("review-gates", "Verification changed the inspected files; refreshing configured review gates.")
    return { kind: "next", stage: "review-gates" }
  }
  return { kind: "next", stage: "approval" }
}

export async function approveMission(context: CoordinatorContext): Promise<StageTransition> {
  const { mission, ports, run, persona, save, checkAbort, protectedFailure, requestRecovery, requestRepair } = context
  mission.status = "reviewing"
  assertCurrentReviewGates(mission)
  const recovery = await verifyMissionContainers(mission, ports, save, checkAbort)
  if (!recovery.healthy) {
    const reason = `Configured service recovery remains unresolved after code checks: ${recovery.reason}`
    await requestRecovery(reason, selectRepairTaskId(mission, reason))
    return { kind: "next", stage: "tasks" }
  }
  if (ports.refreshOrganization) {
    mission.organizationContext = await ports.refreshOrganization(mission)
    await save("organization", "Loaded current operator-recorded metrics and organization evidence for final review.")
  }
  if (ports.observeMetrics && mission.metricSourcePolicy && mission.operatingPolicy?.metricTargets?.length) {
    mission.observationStartedAt ??= new Date().toISOString()
    await save("observation", "Observing fresh business measurements against the original metric targets.")
    const observation = await ports.observeMetrics(mission)
    checkAbort()
    if (observation.status === "waiting") {
      recordPause(mission, new MissionPause(observation.reason, "provider", observation.nextPollAt))
      await save("waiting", observation.reason)
      mission.report = fallbackReport(mission)
      await context.checkpoint.persist()
      return { kind: "return" }
    }
    if (observation.status === "failed") {
      delete mission.observationStartedAt
      const reason = `Business measurement did not meet the original target: ${observation.reason}`
      await requestRecovery(reason, selectRepairTaskId(mission, reason))
      return { kind: "next", stage: "tasks" }
    }
  }
  await save("final-review", "Chief Director is reviewing the completed mission and verification evidence.")
  try {
    mission.finalReview = parseFinalReview(
      await run(persona(mission.chiefId), reviewPrompt(mission), "final-review"),
      mission,
    )
  } catch (error) {
    if (!mission.supervision || protectedFailure(error)) throw error
    pauseForFailure(mission, error instanceof Error ? error.message : String(error))
    const reason = `Final review could not complete: ${error instanceof Error ? error.message : String(error)}`
    await requestRecovery(reason, selectRepairTaskId(mission, reason))
    return { kind: "next", stage: "tasks" }
  }
  await save("final-review", mission.finalReview.summary)
  if (!mission.finalReview.passed) {
    // A criterion no task can reach used to send an arbitrary task into repair after every final review.
    // When the same criteria fail again after a repair, the decision belongs to the operator.
    const failing = blockingCriteria(mission.finalReview)
    const previous = mission.supervision?.finalReviewFailures ?? []
    if (mission.supervision) mission.supervision.finalReviewFailures = failing
    if (failing.length && failing.every((criterion) => previous.includes(criterion))) {
      const numbered = finalCriteria(mission)
        .map((criterion, index) => (failing.includes(criterion) ? `${index + 1}. ${criterion.slice(0, 200)}` : ""))
        .filter(Boolean)
      if (repeatedFinalReviewPolicy() !== "record-unmet")
        throw new MissionPause(
          `The final review failed again on the same success criteria after a repair: ${numbered.join(" | ")}. No further repair is started automatically. Resume with --retry to repair once more, or record that a criterion stays unmet in this mission with --waive-criterion <number> --waive-reason <text>.`,
          "budget",
        )
      // A paused mission waited for the operator; one waited 22 hours for the decision the operator had
      // already made twice. Under this policy the criteria are recorded unmet with the findings as reason.
      recordRepeatedCriteriaUnmet(mission, failing, mission.finalReview.findings)
      mission.finalReview = validateFinalReview(mission.finalReview, mission)
      await save(
        "criterion-waived",
        `The final review failed again on the same success criteria after a repair: ${numbered.join(" | ")}. Under the operator's ${REPEATED_FINAL_REVIEW_ENV}=record-unmet policy they are recorded as unmet in this mission and its verified work is delivered; the findings are kept as the reason.`,
      )
    }
  }
  if (!mission.finalReview.passed) {
    const reason = mission.finalReview.findings.join("; ")
    await requestRepair(reason, finalReviewRepairScope(mission, mission.finalReview), mission.finalReview.findings)
    return { kind: "next", stage: "tasks" }
  }
  if ((await ports.fingerprint(mission)) !== mission.verification?.fingerprint) {
    throw new Error("Worktree changed after verification. Resume to rerun task reviews and verification.")
  }
  assertCurrentReviewGates(mission)
  if (!(await ensureCurrentMissionContainers(mission, ports, save, checkAbort, requestRecovery)))
    return { kind: "next", stage: "tasks" }
  return { kind: "next", stage: "report" }
}

export async function reportMission(context: CoordinatorContext): Promise<StageTransition> {
  const { mission, ports, checkpoint, save, checkAbort, generateReport, requestRecovery } = context
  await generateReport()
  if ((await ports.fingerprint(mission)) !== mission.verification?.fingerprint)
    throw new ReadOnlyViolation(
      "Worktree changed after the Chief Director report. Resume to refresh verification and approvals.",
    )
  assertCurrentReviewGates(mission)
  if (!(await ensureCurrentMissionContainers(mission, ports, save, checkAbort, requestRecovery)))
    return { kind: "next", stage: "tasks" }
  await checkpoint.transition(
    "completed",
    "completed",
    "Every task passed independent review, verification passed, and the Chief Director approved the mission.",
  )
  await ports
    .releaseStorage?.(mission)
    .catch((error: unknown) =>
      checkpoint
        .record(
          "storage-retained",
          `Mission completed, but disposable Actor workspaces or build output were retained: ${error instanceof Error ? error.message : String(error)}. Applied Actor repositories under ${mission.workspace.path}/.agent-valley/parallel/workspaces and ignored build output in operation child workspaces are safe to delete once their delivery.json status is "applied".`,
        )
        .catch(() => {}),
    )
  return { kind: "return" }
}
