import { createHash } from "node:crypto"
import { agentEnvKeys } from "../agent-registry"

/**
 * Opaque identity of the native account a vendor CLI signs in with: a hash of HOME and the vendor's forwarded
 * credential and profile variables (CLAUDE_CONFIG_DIR, CODEX_HOME, API keys). Selecting another profile
 * directory or key changes it; the values themselves are never stored.
 */
export function actorAccountIdentity(agentType: string, env: NodeJS.ProcessEnv = process.env): string {
  const material = ["HOME", ...agentEnvKeys(agentType)].map((key) => [key, env[key] ?? null])
  return createHash("sha256")
    .update(JSON.stringify([agentType, material]))
    .digest("hex")
    .slice(0, 16)
}
