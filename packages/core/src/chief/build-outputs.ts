import { lstat } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import { isActorConfigPath } from "../workspace/actor-config"
import { excludedParallelPath, parallelGit } from "./parallel-git"

/**
 * Top-level ignored build output of a repository (for example Cargo `target/` or `node_modules/`), relative
 * to it. Ignored output is excluded from fingerprints and snapshots, so it is disposable. AV receipts under
 * .agent-valley/, Actor configuration and nested repositories are never listed.
 */
export async function ignoredBuildOutputs(path: string): Promise<string[]> {
  // List ignored entries and filter them here: git clean pathspec exclusions do not protect whole ignored
  // directories, which would remove AV receipts under .agent-valley/.
  const listed = await parallelGit(path, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "--no-empty-directory",
  ])
  const removable: string[] = []
  for (const entry of listed.split("\0").filter(Boolean)) {
    const name = entry.replace(/\/$/, "")
    if (!name || excludedParallelPath(name) || isActorConfigPath(name)) continue
    const target = resolve(path, name)
    if (!target.startsWith(`${path}${sep}`)) continue
    if (await lstat(join(target, ".git")).catch(() => undefined)) continue
    removable.push(entry)
  }
  return removable
}
