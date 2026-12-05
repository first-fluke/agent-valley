import { join } from "node:path"
import type { ContinuousOperation } from "@agent-valley/core/chief/continuous-contract"
import { MissionStore } from "@agent-valley/core/chief/store"
import { appendOperatorNote } from "./chief-resume"

/**
 * An operation has no Actors of its own, so `av order --resume <operation> --note` records the note on the mission
 * the operation continues next: its current child, otherwise its pending goal decision. Both read
 * mission.operatorNotes in their prompts. It was previously accepted and silently dropped.
 */
export async function recordOperationNote(root: string, operation: ContinuousOperation, note: string): Promise<void> {
  const target = operation.currentMissionId
    ? { store: new MissionStore(join(root, ".agent-valley", "missions")), id: operation.currentMissionId }
    : operation.decisionId
      ? {
          store: new MissionStore(join(root, ".agent-valley", "operation-decisions", operation.id)),
          id: operation.decisionId,
        }
      : undefined
  if (!target)
    throw new Error(
      "--note applies to the operation's current child or goal decision, and this operation has neither. Use --charter-append <text> for guidance that applies to later cycles.",
    )
  const unlock = await target.store.lock(target.id)
  try {
    const mission = await target.store.load(target.id)
    appendOperatorNote(mission, note)
    await target.store.save(mission)
  } finally {
    await unlock()
  }
}
