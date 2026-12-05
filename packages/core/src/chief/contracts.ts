/**
 * Chief leaf contracts.
 *
 * Types here MUST NOT import feature modules (capture, execution, reports,
 * review-gates, …). Feature modules import from this file, and `types.ts`
 * composes them into `Mission`; this keeps the dependency direction one-way
 * and removes the former `types.ts` import cycle.
 */
import { z } from "zod"
import type { TaskChangeSet, TaskWorktreeRecord } from "./parallel-contract"

// ── Roster / plan / review ───────────────────────────────────────────────────

export interface Actor {
  id: string
  name: string
  role: string
  agentType: string
  model?: string
  skills: string[]
}

/** Legacy persisted missions and native adapters keep their existing fields. */
export type Persona = Actor

export interface ChiefTask {
  id: string
  title: string
  personaId: string
  instructions: string
  acceptance: string[]
  dependencies: string[]
  effectScope?: "workspace" | "external"
}

export interface ChiefPlan {
  tasks: ChiefTask[]
}

export interface Review {
  passed: boolean
  summary: string
  findings: string[]
  /** Concerns that do not fail the review: recorded for the report, never a reason to repeat the task. */
  followUps?: string[]
  /** `waived` marks an unmet criterion the operator recorded as accepted for this mission. */
  criteria?: { criterion: string; passed: boolean; evidence: string; waived?: boolean }[]
}

/** The operator's recorded decision that a success criterion stays unmet in this mission. */
/**
 * One goal review before a final wave: `key` names the delivered and remaining tasks it was taken for. A key
 * that starts with `returned:` is the Chief's look at what a final wave returned, before its integrated check.
 */
export interface GoalGapReview {
  at: string
  key: string
  verdict: "covered" | "gaps" | "no-verdict"
  summary: string
  findings: string[]
}

export interface CriterionWaiver {
  at: string
  criterion: string
  reason: string
}

export interface ChiefTaskState {
  id: string
  reviewerId: string
  status: "pending" | "running" | "reviewing" | "completed"
  attempts: number
  repairRound?: number
  output?: string
  review?: Review
  /** Prior failed review preserved across a repair attempt so reviewPrompt and settleRepairReview enforce the repair boundary. */
  previousReview?: Review
  /** The later task that took over this task's open review findings once its local repairs were spent. */
  carriedTo?: string
  /**
   * Findings of a mission-level review (final review, the Chief's look at returned work, verification) that
   * reset this task for repair: the ones it owns, or the whole repair reason when ownership is unknown. They
   * reach the Actor and the task review until a review passes the task again.
   */
  missionRepairFindings?: string[]
  fingerprint?: string
  effectState?: "not-started" | "running" | "unknown" | "completed"
  parallel?: TaskWorktreeRecord
  changeSet?: TaskChangeSet
  /** AV-executed command checks on the integrated tree before this delivery's review. */
  integrationCheck?: { at: string; ok: boolean; output: string }
}

export interface MissionEvent {
  at: string
  stage: string
  message: string
  taskId?: string
}

/** Operator instruction recorded on resume: an environment or prerequisite change that outranks earlier evidence. */
export interface OperatorNote {
  at: string
  text: string
}

export interface Verification {
  ok: boolean
  output?: string
  fingerprint: string
}

export interface AdvisoryReview {
  planKey: string
  reviewerId: string
  fingerprint: string
  review: Review
}

export type MissionStatus =
  | "pending"
  | "planning"
  | "executing"
  | "reviewing"
  | "verifying"
  | "waiting"
  | "paused"
  | "completed"
  | "failed"

export type ChiefStage =
  | "plan"
  | "technical-review"
  | "design-review"
  | "marketing-review"
  | "work"
  | "review"
  | "gate-review"
  | "final-review"
  | "supervise"
  | "report"

export interface GoalBrief {
  interpretation: string
  assumptions: string[]
  successCriteria: string[]
}

export interface SupervisionDecision {
  round: number
  at: string
  action: "repair" | "reassign" | "replan" | "stop" | "wait"
  retryAfterSec?: number
  reason: string
  fingerprint: string
  taskId?: string
  personaId?: string
  instructions?: string
  previousTasks?: ChiefTaskState[]
  evidence?: { finalReview?: Review; verification?: Verification }
}

export interface MissionSupervision {
  maxRounds: number
  rounds: number
  stalledRounds: number
  lastFingerprint?: string
  decisions: SupervisionDecision[]
  originalAcceptance?: string[]
  operatorGoal?: string
  operatorVerifyCommand?: string
  pendingRecovery?: { reason: string; taskId?: string }
  /** Success criteria the last final review failed; a repeat after a repair stops for the operator. */
  finalReviewFailures?: string[]
  /** Verification failure signature from the last verifyMission failure; repeated identical failure escalates to recovery. */
  verificationFailureKey?: string
}

// ── Execution policy/state ───────────────────────────────────────────────────

export const executionPolicySchema = z.strictObject({
  maxParallel: z.number().int().min(1).max(8).default(3),
  maxDurationSec: z.number().int().min(1).max(604_800).default(86_400),
  maxRuns: z.number().int().min(1).max(2_000).default(200),
  maxEstimatedCostUsd: z.number().finite().positive().optional(),
  maxRetries: z.number().int().min(0).max(10).default(3),
  retryDelayMs: z.number().int().min(10).max(300_000).default(1_000),
  autoResume: z.boolean().default(true),
})
export type ExecutionPolicy = z.infer<typeof executionPolicySchema>

export const executionStateSchema = z.strictObject({
  startedAt: z.iso.datetime(),
  runsStarted: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  crashRestarts: z.number().int().nonnegative().optional(),
  nextRunAt: z.iso.datetime().optional(),
  pauseReason: z.string().max(32_000).optional(),
  failureKind: z
    .enum([
      "authentication",
      "rate-limit",
      "provider",
      "actor-cooldown",
      "environment",
      "implementation",
      "unknown-effect",
      "budget",
      "interrupted",
      "service-shutdown",
      "chief-wait",
      "chief-unavailable",
      "handoff-unavailable",
      "integrity",
    ])
    .optional(),
  progressKey: z.string().optional(),
  interventionAt: z.iso.datetime().optional(),
  costReconciliations: z
    .array(
      z.strictObject({
        runId: z.string().min(1).max(2_000),
        costUsd: z.number().finite().nonnegative(),
        at: z.iso.datetime(),
        authority: z.literal("operator-recorded"),
      }),
    )
    .max(2_000)
    .optional(),
})
export type ExecutionState = z.infer<typeof executionStateSchema>
export type FailureKind = NonNullable<ExecutionState["failureKind"]>

// ── Report / gate output ─────────────────────────────────────────────────────

export interface ChiefReport {
  summary: string
  eli5: string
  goalAssessment: string
  assumptions: string[]
  decisions: string[]
  deliverables: string[]
  checks: string[]
  remaining: string[]
}

/**
 * Structural mirror of `gateReviewSchema` in `review-gates.ts`. The schema
 * stays with its validation logic; this interface lets `Mission` depend on a
 * leaf type instead of the module that imports `Mission`.
 */
export interface GateReview {
  gateId: string
  taskId: string
  reviewerId: string
  fingerprint: string
  review: Review
}
