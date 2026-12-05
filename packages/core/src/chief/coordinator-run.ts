import { classifyAgentExhaustion } from "../domain/agent-exhaustion"
import { ActorCooldown } from "./actor-availability"
import { actorRouteHealth } from "./actor-health"
import { createMissionCheckpoint } from "./coordinator-checkpoint"
import { assertNoUncertainExecution, classifyFailure, MissionPause, reserveExecutionRun } from "./execution"
import { releaseStaleExhaustion } from "./exhaustion-marks"
import {
  FreeModelRouteUnavailable,
  handoffActor,
  handoffPrompt,
  prepareHandoff,
  recordHandoffReview,
  refreshFreeModelRoute,
} from "./handoff"
import { withRoutedModel } from "./routing"
import type { ChiefPorts, ChiefStage, Mission, Persona } from "./types"

export class ReadOnlyViolation extends Error {}
export { CheckpointError } from "./coordinator-checkpoint"

export function createMissionRun(
  mission: Mission,
  ports: ChiefPorts,
  assertContract: () => void,
  checkAbort: () => void,
  persist = createMissionCheckpoint(mission, ports, assertContract).persist,
) {
  const validatedFreeRoutes = new Set<string>()
  /** Per provider route, the run currently probing it; siblings await and reuse its resulting handoff. */
  const probes = new Map<string, Promise<void>>()
  const runOnce = async (
    actor: Persona,
    prompt: string,
    stage: ChiefStage,
    taskId?: string,
    context?: { workspace?: Mission["workspace"]; signal?: AbortSignal; handoff?: string; parallelSlots?: number },
  ): Promise<string> => {
    assertNoUncertainExecution(mission)
    checkAbort()
    const task = stage === "work" ? mission.plan?.tasks.find((task) => task.id === taskId) : undefined
    const effect = task?.effectScope === "external" ? mission.tasks.find((state) => state.id === taskId) : undefined
    if (effect?.effectState === "unknown" || effect?.effectState === "running")
      throw new MissionPause(
        `External effect ${taskId} has no established outcome and will not be repeated.`,
        "unknown-effect",
      )
    if (effect?.effectState === "completed")
      throw new Error(`External effect ${taskId} already completed; review its evidence without repeating the Actor.`)
    const omaActor = stage === "work" ? await ports.prepareWork?.(actor, mission, context) : undefined
    if (context?.handoff) recordHandoffReview(mission, actor, stage, taskId)
    checkAbort()
    assertContract()
    const reserve = async (claim: () => void = () => {}) => {
      reserveExecutionRun(mission)
      // Admission claims the actual route before the first asynchronous checkpoint.
      claim()
      if (mission.executionPolicy)
        await persist("Actor budget reservation could not be saved. Restore writable mission storage before resuming.")
    }
    if (!ports.deferredDispatchAdmission) await reserve()
    const before = await ports.fingerprint(mission)
    checkAbort()
    assertContract()
    let dispatchAdmitted = false
    const beforeDispatch = async (claim: () => void = () => {}) => {
      checkAbort()
      assertContract()
      if (ports.deferredDispatchAdmission) await reserve(claim)
      if (effect) {
        const previous = effect.effectState ?? "not-started"
        effect.effectState = "running"
        try {
          await persist(
            "External dispatch checkpoint could not be saved. The Actor was not invoked and the effect remains not started.",
          )
        } catch (error) {
          effect.effectState = previous
          throw error
        }
        try {
          checkAbort()
        } catch (error) {
          effect.effectState = previous
          await persist(
            "The Actor was not invoked, but its cancelled dispatch checkpoint could not be saved. The effect remains not started in the retained coordinator state.",
          )
          throw error
        }
      }
      dispatchAdmitted = true
    }
    if (!ports.deferredDispatchAdmission) await beforeDispatch()
    let output: string
    try {
      output =
        taskId || context || omaActor || ports.deferredDispatchAdmission
          ? await ports.runAgent(actor, prompt, mission, stage, {
              ...context,
              ...(taskId ? { taskId } : {}),
              ...(omaActor ? { omaActor } : {}),
              ...(ports.deferredDispatchAdmission ? { beforeDispatch } : {}),
            })
          : await ports.runAgent(actor, prompt, mission, stage)
    } catch (error) {
      if (effect && dispatchAdmitted) effect.effectState = "unknown"
      assertNoUncertainExecution(mission)
      mission.fingerprint = await ports.fingerprint(mission)
      assertContract()
      if (stage !== "work" && before !== mission.fingerprint)
        throw new ReadOnlyViolation(
          `${stage} Actor changed the worktree during a read-only stage. Inspect those changes before resuming.`,
        )
      checkAbort()
      if (error instanceof MissionPause) throw error
      if (classifyAgentExhaustion(error instanceof Error ? error.message : String(error))) throw error
      if (actor.id === mission.chiefId && stage !== "work" && stage !== "report") {
        const kind = classifyFailure(error instanceof Error ? error.message : String(error))
        if (kind === "provider" || kind === "rate-limit") throw error
        throw new MissionPause(
          `The selected Chief Director could not complete ${stage}: ${error instanceof Error ? error.message : String(error)}. Its goal, model and spent limits were retained; the outcome remains unresolved.`,
          "chief-unavailable",
        )
      }
      throw error
    }
    assertNoUncertainExecution(mission)
    if (effect) {
      effect.effectState = "completed"
      effect.output = output.slice(-32_000)
      await persist(
        "The Actor returned from its external action, but its completion checkpoint could not be saved. The retained effect will not be replayed during this run.",
      )
    }
    mission.fingerprint = await ports.fingerprint(mission)
    assertContract()
    if (stage !== "work" && before !== mission.fingerprint)
      throw new ReadOnlyViolation(
        `${stage} Actor changed the worktree during a read-only stage. Inspect those changes before resuming.`,
      )
    checkAbort()
    return output
  }

  return async (
    actor: Persona,
    prompt: string,
    stage: ChiefStage,
    taskId?: string,
    context?: { workspace?: Mission["workspace"]; signal?: AbortSignal; parallelSlots?: number },
  ): Promise<string> => {
    checkAbort()
    ports.signal?.throwIfAborted()
    // An exhaustion entry from another account, or past its reset, must not keep redirecting this run.
    if (releaseStaleExhaustion(mission, ports).length)
      await persist(
        "Exhaustion release checkpoint could not be saved. Restore writable mission storage before resuming.",
      )
    let selected = handoffActor(mission, actor)
    let reason = selected === actor ? undefined : "Continue the saved authenticated handoff route."
    let currentPrompt = reason ? handoffPrompt(mission, prompt, stage, taskId) : prompt
    const workspace = context?.workspace?.path ?? mission.workspace.path
    const rememberFreeRoute = () => {
      if (selected.model && mission.handoff?.freeRoutes?.[selected.id] === selected.model)
        validatedFreeRoutes.add(`${workspace}\0${selected.model}`)
    }
    const redirect = async (error: unknown): Promise<boolean> => {
      checkAbort()
      let next: Awaited<ReturnType<typeof prepareHandoff>>
      try {
        next = await prepareHandoff(mission, ports, selected, stage, taskId, error)
      } catch (failure) {
        ports.signal?.throwIfAborted()
        checkAbort()
        // Exhausted providers and spent continuation allowances survive a stopped supervisor.
        await persist("Handoff checkpoint could not be saved. Restore writable mission storage before resuming.")
        throw failure
      }
      if (!next) return false
      selected = next.actor
      rememberFreeRoute()
      reason = next.reason
      currentPrompt = handoffPrompt(mission, prompt, stage, taskId)
      mission.history.push({
        at: new Date().toISOString(),
        stage: "handoff",
        message: reason,
        ...(taskId ? { taskId } : {}),
      })
      await persist("Handoff checkpoint could not be saved. Restore writable mission storage before resuming.")
      return true
    }
    try {
      const refreshed = await refreshFreeModelRoute(mission, ports, actor, selected, workspace, validatedFreeRoutes)
      if (refreshed) {
        selected = refreshed.actor
        reason = refreshed.reason
        currentPrompt = handoffPrompt(mission, prompt, stage, taskId)
        mission.history.push({
          at: new Date().toISOString(),
          stage: "handoff",
          message: reason,
          ...(taskId ? { taskId } : {}),
        })
        await persist(
          "Free model route checkpoint could not be saved. Restore writable mission storage before resuming.",
        )
      }
    } catch (error) {
      if (!(error instanceof FreeModelRouteUnavailable) || !(await redirect(error))) throw error
    }
    // A sibling that waited on an in-flight probe reuses the resulting handoff route.
    const shareProbe = async (probedType: string): Promise<boolean> => {
      const shared = handoffActor(mission, actor)
      if (shared.agentType === selected.agentType && shared.model === selected.model) return false
      selected = shared
      rememberFreeRoute()
      reason = `Reused the in-flight ${probedType} provider handoff; ${actor.id} continues on ${shared.agentType}.`
      currentPrompt = handoffPrompt(mission, prompt, stage, taskId)
      mission.history.push({
        at: new Date().toISOString(),
        stage: "handoff-shared",
        message: reason,
        ...(taskId ? { taskId } : {}),
      })
      await persist("Handoff-shared checkpoint could not be saved. Restore writable mission storage before resuming.")
      return true
    }
    for (;;) {
      const probedType = selected.agentType
      // The gate judges the route this run will request: an Actor without a model takes its CLI's routing model.
      const gate = withRoutedModel(mission, selected)
      const probeKey = JSON.stringify([gate.agentType, gate.model ?? null])
      const pending = probes.get(probeKey)
      if (pending) {
        await pending
        if (await shareProbe(probedType)) continue
      }
      const health = actorRouteHealth(mission, { actorType: gate.agentType, model: gate.model })
      const exhausted = mission.handoff?.exhaustedAgents?.some((vendor) => vendor === selected.agentType) ?? false
      // The first run to reach a probe route owns it; siblings await its terminal result above.
      const owner = (health.consecutiveFailures > 0 || exhausted) && !probes.has(probeKey)
      let release: (() => void) | undefined
      let owned: Promise<void> | undefined
      if (owner) {
        let resolve!: () => void
        const promise = new Promise<void>((done) => {
          resolve = done
        })
        owned = promise
        probes.set(probeKey, promise)
        release = () => {
          if (probes.get(probeKey) === promise) probes.delete(probeKey)
          resolve()
        }
      }
      try {
        if (
          actor.id !== mission.chiefId &&
          mission.handoff?.unavailableAgents?.some((vendor) => vendor === selected.agentType)
        ) {
          if (!(await redirect(new Error("Model is unavailable"))))
            throw new Error(`No handoff route remains for the unavailable model ${selected.agentType}.`)
          continue
        }
        // An exhausted provider never waits on its cooldown; use the handoff route immediately.
        if (mission.handoff?.exhaustedAgents.some((vendor) => vendor === selected.agentType)) {
          if (!(await redirect(new Error("usage_limit_reached"))))
            throw new Error(`No handoff route remains for the exhausted provider ${selected.agentType}.`)
          continue
        }
        return await runOnce(selected, currentPrompt, stage, taskId, reason ? { ...context, handoff: reason } : context)
      } catch (error) {
        if (error instanceof ActorCooldown) {
          const probe = probes.get(probeKey)
          // Only a sibling waits on another run's probe; the owner must never await its own promise.
          if (probe && probe !== owned) await probe
          if (await shareProbe(probedType)) continue
          if (mission.handoff?.exhaustedAgents?.some((vendor) => vendor === selected.agentType)) {
            if (!(await redirect(new Error("usage_limit_reached")))) throw error
            continue
          }
        }
        if (error instanceof ReadOnlyViolation || !(await redirect(error))) throw error
      } finally {
        release?.()
      }
    }
  }
}
