import { createMissionCheckpoint } from "./coordinator-checkpoint"
import { runCoordinatorGraph } from "./coordinator-graph"
import { createChiefRecovery } from "./coordinator-recovery"
import { createMissionReporter } from "./coordinator-report"
import { CheckpointError, createMissionRun, ReadOnlyViolation } from "./coordinator-run"
import type { CoordinatorContext } from "./coordinator-stages"
import { ContractViolation, createMissionContract, resetTaskApprovals, selectRepairTaskId } from "./coordinator-state"
import { executionState, MissionPause, pauseForFailure, recordPause } from "./execution"
import { releaseStaleExhaustion } from "./exhaustion-marks"
import { fallbackReport } from "./reports"
import { validateMission } from "./schemas"
import type { ChiefPorts, Mission, Persona } from "./types"
import { buildVerificationBaseline } from "./verification-reuse"

const bounded = (value: string) => value.slice(-32_000)

/** Coordinator owns state; all child runs are joined before review, recovery or return. */
export async function coordinate(mission: Mission, ports: ChiefPorts): Promise<Mission> {
  Object.assign(mission, validateMission(mission))
  // Release before Actor selection, so a vendor with headroom on the current account is selected again.
  releaseStaleExhaustion(mission, ports)
  const operatorGoal = mission.goal
  const operatorVerify = mission.verifyCommand
  const contract = createMissionContract(mission)
  const assertContract = contract.assert
  const persona = (id: string): Persona => {
    const found = mission.personas.find((entry) => entry.id === id)
    if (!found) throw new Error(`Unknown Actor ${id}. Restore the configured Actor before resuming.`)
    return found
  }
  const checkAbort = () => {
    if (ports.signal?.aborted) {
      if (ports.signal.reason instanceof MissionPause) throw ports.signal.reason
      throw new Error("Mission interrupted. Resume the saved mission to continue.")
    }
  }
  const checkpoint = createMissionCheckpoint(mission, ports, assertContract)
  const save = checkpoint.record
  const fatal = (error: unknown) =>
    ports.signal?.aborted ||
    error instanceof ReadOnlyViolation ||
    error instanceof ContractViolation ||
    error instanceof CheckpointError
  const protectedFailure = (error: unknown) =>
    fatal(error) ||
    (error instanceof MissionPause &&
      (Boolean(error.nextRunAt) ||
        [
          "budget",
          "interrupted",
          "chief-unavailable",
          "handoff-unavailable",
          "unknown-effect",
          "service-shutdown",
          "integrity",
        ].includes(error.kind)))
  const invalidate = () => {
    delete context.reusableVerificationFingerprint
    resetTaskApprovals(mission, { preserveUnfinished: true })
    delete mission.finalReview
    delete mission.verification
    delete mission.verificationBaseline
    delete mission.supervision?.verificationFailureKey
  }
  const run = createMissionRun(mission, ports, assertContract, checkAbort, checkpoint.persist)
  const generateReport = createMissionReporter(mission, ports, run, persona, fatal)
  const baseRequestRecovery = createChiefRecovery(mission, ports, { run, persona, save, checkAbort })
  const requestRecovery: typeof baseRequestRecovery = async (reason, taskId) => {
    delete context.reusableVerificationFingerprint
    return baseRequestRecovery(reason, taskId)
  }
  const requestRepair = async (reason: string, scope?: string | ReadonlySet<string> | null) => {
    delete context.reusableVerificationFingerprint
    const selectedTargetId = typeof scope === "string" ? scope : selectRepairTaskId(mission, reason)
    const scopedIds = scope && typeof scope !== "string" ? [...scope] : []
    const targetTaskId =
      scopedIds.length > 0 ? (scopedIds.find((id) => id === selectedTargetId) ?? scopedIds[0]) : selectedTargetId
    // A final review that names no task (null scope) repairs the selected target alone; approved siblings stay.
    const resetTaskIds =
      typeof scope === "string" || scope === null ? (targetTaskId ? new Set([targetTaskId]) : undefined) : scope
    if ((mission.repairRound ?? 0) >= mission.maxRepairs) {
      if (mission.supervision) {
        await requestRecovery(reason, targetTaskId)
        return
      }
      throw new Error(
        `Mission failed after ${mission.maxRepairs} repair rounds: ${reason}. Inspect the evidence before resuming.`,
      )
    }
    mission.repairRound = (mission.repairRound ?? 0) + 1
    if (scope === null) {
      mission.history.push({
        at: new Date().toISOString(),
        stage: "repair-scope",
        ...(targetTaskId ? { taskId: targetTaskId } : {}),
        message: targetTaskId
          ? `The final review named no specific task; ${targetTaskId} is repaired and other approved tasks keep their delivered work.`
          : "The final review named no specific task; every task approval is reset for repair.",
      })
    } else if (scopedIds.length > 0) {
      mission.history.push({
        at: new Date().toISOString(),
        stage: "repair-scope",
        ...(scopedIds.length === 1 ? { taskId: scopedIds[0] } : {}),
        message: `Final review repair scope matched ${scopedIds.join(", ")}; other approved tasks keep their delivered work.`,
      })
    }
    // Preserve any doc-only command baseline before clearing pre-repair passing verification so a later
    // resume cannot mistake pre-repair verification for post-repair verification.
    if (mission.verification?.ok) {
      if (!mission.verificationBaseline && mission.goalVerification && mission.verification.fingerprint) {
        const baseline = buildVerificationBaseline(mission.goalVerification, mission.verification.fingerprint)
        if (baseline) mission.verificationBaseline = baseline
      }
      delete mission.verification
      delete mission.goalVerification
    }
    // Preserve rejection evidence in prompts; a scoped final-review repair resets only the named tasks and dependents.
    resetTaskApprovals(mission, { keepReviews: true, ...(resetTaskIds ? { resetTaskIds } : {}), targetTaskId })
    await save("repair", reason, targetTaskId)
  }

  const context: CoordinatorContext = {
    mission,
    ports,
    operatorGoal,
    operatorVerify,
    contract,
    checkpoint,
    run,
    generateReport,
    requestRecovery,
    requestRepair,
    persona,
    save,
    assertContract,
    checkAbort,
    protectedFailure,
    invalidate,
  }
  try {
    await runCoordinatorGraph(context)
    return mission
  } catch (error) {
    if (!(error instanceof MissionPause) && mission.executionPolicy && !fatal(error)) {
      try {
        pauseForFailure(mission, error instanceof Error ? error.message : String(error))
      } catch (pause) {
        if (!(pause instanceof MissionPause)) throw pause
        recordPause(mission, pause)
        mission.report = fallbackReport(mission)
        await save(mission.status, pause.message)
        return mission
      }
    }
    if (error instanceof MissionPause) {
      recordPause(mission, error)
      mission.report = fallbackReport(mission)
      await save(mission.status, error.message)
      return mission
    }
    if (ports.signal?.aborted && mission.executionPolicy) {
      recordPause(
        mission,
        new MissionPause(
          "Mission interrupted. Its checks, budget and child workspace records were retained for resume.",
          "interrupted",
        ),
      )
      mission.report = fallbackReport(mission)
      await save("paused", mission.error ?? "Mission interrupted.")
      return mission
    }
    mission.status = "failed"
    mission.error = bounded(error instanceof Error ? error.message : String(error))
    if (error instanceof ReadOnlyViolation || error instanceof ContractViolation || error instanceof CheckpointError)
      executionState(mission).failureKind = "integrity"
    if (error instanceof ReadOnlyViolation) invalidate()
    await save("failed", mission.error)
    if (mission.supervision) {
      if (fatal(error)) mission.report = fallbackReport(mission)
      else {
        try {
          await generateReport()
        } catch (reportError) {
          mission.report = fallbackReport(mission)
          if (reportError instanceof ReadOnlyViolation) {
            executionState(mission).failureKind = "integrity"
            invalidate()
            mission.error = bounded(`${mission.error}\n${reportError.message}`)
            mission.report = fallbackReport(mission)
          }
        }
      }
      await save("report", "Chief Director outcome report records the unresolved goal.")
    }
    throw error
  }
}
