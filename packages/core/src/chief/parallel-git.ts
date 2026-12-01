import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { writeJsonAtomic } from "../util/atomic-json"
import { clearedGitEnvironment } from "../util/git-environment"
import type { ParallelBaseline } from "./parallel-contract"

const exec = promisify(execFile)
export const productPaths = ["--", ".", ":(exclude,glob).agent-valley/**", ":(exclude,glob).agents/**"]
export const excludedParallelPath = (path: string) => /^(?:\.agent-valley|\.agents)(?:\/|$)/.test(path)
export { clearedGitEnvironment } from "../util/git-environment"

/**
 * A verified cycle can carry hundreds of megabytes of evidence (coverage runs, profiles); its diff
 * must fit in memory or source integration pauses with "stdout maxBuffer length exceeded".
 */
const PARALLEL_GIT_MAX_BUFFER = 1024 * 1024 * 1024

export async function parallelGit(
  cwd: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<string> {
  try {
    const result = await exec(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fileMode=true", "-c", "core.autocrlf=false", ...args],
      {
        cwd,
        env: { ...process.env, ...clearedGitEnvironment, ...env },
        maxBuffer: PARALLEL_GIT_MAX_BUFFER,
        encoding: "utf8",
      },
    )
    return result.stdout
  } catch (error) {
    const failure = error as { stderr?: string; message?: string }
    throw new Error(
      `Parallel Git operation failed: ${failure.stderr?.trim() || failure.message}. Preserve task worktrees and repair Git before resuming.`,
    )
  }
}
/** Read a blob's original bytes so binary content keeps an authoritative size and SHA-256. */
export async function parallelBlob(workspace: string, oid: string): Promise<Buffer> {
  try {
    const result = await exec(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fileMode=true", "cat-file", "blob", oid],
      {
        cwd: workspace,
        env: { ...process.env, ...clearedGitEnvironment },
        maxBuffer: PARALLEL_GIT_MAX_BUFFER,
        encoding: "buffer",
      },
    )
    return result.stdout
  } catch (error) {
    // With encoding "buffer" the captured stderr is a Buffer, not a string.
    const failure = error as { stderr?: string | Buffer; message?: string }
    throw new Error(
      `Parallel Git operation failed: ${String(failure.stderr ?? "").trim() || failure.message}. Preserve task worktrees and repair Git before resuming.`,
    )
  }
}
export async function parallelRoot(workspace: string): Promise<string> {
  const root = await realpath(workspace)
  const directory = join(root, ".agent-valley", "parallel")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const actual = await realpath(directory)
  if (actual !== directory)
    throw new Error("Parallel task storage escapes the mission worktree. Restore .agent-valley as a local directory.")
  return actual
}
export function assertParallelPath(root: string, path: string): void {
  const local = relative(root, resolve(path))
  if (!local || local === ".." || local.startsWith(`..${sep}`) || resolve(root, local) !== resolve(path))
    throw new Error("Parallel task artifacts must remain within the mission's private parallel directory.")
}
export async function writeParallelJson(path: string, value: unknown): Promise<void> {
  await writeJsonAtomic(path, value, { pretty: false })
}
/** A gitfile alone is insufficient: copied/stale metadata and embedded repositories stay deliverables. */
async function isRegisteredLinkedWorktree(path: string): Promise<boolean> {
  const gitfile = await lstat(join(path, ".git")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!gitfile?.isFile()) return false
  const root = await realpath(path)
  const gitDirectory = await realpath((await parallelGit(path, ["rev-parse", "--absolute-git-dir"])).trim())
  const commonDirectory = await realpath(
    resolve(path, (await parallelGit(path, ["rev-parse", "--git-common-dir"])).trim()),
  )
  if (gitDirectory === commonDirectory) return false
  const backlink = (await readFile(join(gitDirectory, "gitdir"), "utf8")).trim()
  if ((await realpath(resolve(gitDirectory, backlink))) !== join(root, ".git")) return false
  // NUL porcelain preserves spaces, newlines and Git's otherwise quoted path names.
  const registry = await parallelGit(path, ["worktree", "list", "--porcelain", "-z"])
  for (const field of registry.split("\0")) {
    if (!field.startsWith("worktree ")) continue
    const registered = await realpath(field.slice("worktree ".length)).catch(() => undefined)
    if (registered === root) return true
  }
  return false
}

/** A private index includes product changes, excluding proven untracked nested linked worktrees. */
export async function captureParallelBaseline(
  workspace: string,
  options: {
    /**
     * Delivered paths to capture even when the target's ignore rules hide them. An integration whose
     * delivery lands in an ignored directory (a new `coverage/` folder under a `coverage/` rule) was
     * otherwise applied correctly and then reported as not matching its post images.
     */
    include?: readonly string[]
  } = {},
): Promise<ParallelBaseline> {
  const directory = await parallelRoot(workspace)
  const index = join(directory, `index-${randomUUID()}`)
  const pathsFile = `${index}.paths`
  const env = { GIT_INDEX_FILE: index }
  try {
    const head = (await parallelGit(workspace, ["rev-parse", "HEAD"])).trim()
    const tracked = await parallelGit(workspace, ["ls-tree", "-r", "--name-only", "-z", head])
    const cached = await parallelGit(workspace, ["ls-files", "--cached", "-z"])
    const visible = await parallelGit(workspace, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
    const indexed = new Set(cached.split("\0").filter(Boolean))
    const headTracked = new Set(tracked.split("\0").filter(Boolean))
    // A file tracked at HEAD but removed from the mission index (`git rm --cached`) is an intentional
    // untrack even when it still exists on disk; force-adding it back silently resurrected ignored
    // evidence in every accepted snapshot.
    const untracked = [...headTracked].filter((path) => !indexed.has(path) && !excludedParallelPath(path))
    const untrackedSet = new Set(untracked)
    // A path staged as new and then deleted from disk (status AD) exists only in the mission index. The
    // temporary index starts from HEAD, so an explicit `add -A` pathspec for it matches nothing and fails.
    const deleted = await parallelGit(workspace, ["ls-files", "--deleted", "-z"])
    const vanished = new Set(deleted.split("\0").filter((path) => path && !headTracked.has(path)))
    const listed = new Set(`${cached}${visible}`.split("\0"))
    for (const path of options.include ?? []) {
      if (!path || listed.has(path) || excludedParallelPath(path)) continue
      // Only files that exist can be force-added; a delivered deletion is already absent from the tree.
      if (headTracked.has(path) || (await lstat(join(workspace, path)).catch(() => undefined))) listed.add(path)
    }
    // Git adds an untracked nested worktree as a gitlink. Exclude only registered linked
    // worktrees, never parent-tracked paths or an explicit delivery (including its ancestors).
    const parentTracked = [...new Set([...indexed, ...headTracked])]
    const included = (options.include ?? []).map((path) =>
      relative(resolve(workspace), resolve(workspace, path)).split(sep).join("/"),
    )
    for (const path of listed) {
      // ls-files emits a trailing slash only for untracked embedded repositories.
      if (!path.endsWith("/")) continue
      const name = path.slice(0, -1)
      if (!name || excludedParallelPath(name)) continue
      if (parentTracked.some((tracked) => tracked === name || tracked.startsWith(`${name}/`))) continue
      if (included.some((item) => !item || item === name || item.startsWith(`${name}/`) || name.startsWith(`${item}/`)))
        continue
      const file = join(workspace, name)
      if ((await lstat(file).catch(() => undefined))?.isDirectory() && (await isRegisteredLinkedWorktree(file)))
        listed.delete(path)
    }
    // An untracked link that points outside the workspace is a local convenience, not a deliverable: an
    // Actor linked node_modules to the mission's copy to run its tests, a `node_modules/` ignore rule does
    // not match a link, and the captured link then collided with the real directory during integration.
    const roots = [resolve(workspace), await realpath(workspace)]
    for (const path of listed) {
      if (!path || indexed.has(path) || headTracked.has(path)) continue
      const file = join(workspace, path)
      const stat = await lstat(file).catch(() => undefined)
      if (!stat?.isSymbolicLink()) continue
      const target = resolve(dirname(file), await readlink(file))
      if (!roots.some((root) => target === root || target.startsWith(`${root}${sep}`))) listed.delete(path)
    }
    const paths = [...listed].filter(
      (path) => path && !untrackedSet.has(path) && !vanished.has(path) && !excludedParallelPath(path),
    )
    await parallelGit(workspace, ["read-tree", head], env)
    if (untracked.length) {
      await writeFile(`${pathsFile}.rm`, `${untracked.join("\0")}\0`, { flag: "wx", mode: 0o600 })
      await parallelGit(
        workspace,
        [
          "rm",
          "--cached",
          "-r",
          "-q",
          "--ignore-unmatch",
          `--pathspec-from-file=${pathsFile}.rm`,
          "--pathspec-file-nul",
        ],
        { ...env, GIT_LITERAL_PATHSPECS: "1" },
      )
    }
    if (paths.length) {
      await writeFile(pathsFile, `${paths.join("\0")}\0`, { flag: "wx", mode: 0o600 })
      // Force applies only to enumerated indexed/nonignored files, including files tracked despite ignore rules.
      await parallelGit(workspace, ["add", "-A", "-f", `--pathspec-from-file=${pathsFile}`, "--pathspec-file-nul"], {
        ...env,
        GIT_LITERAL_PATHSPECS: "1",
      })
    }
    const tree = (await parallelGit(workspace, ["write-tree"], env)).trim()
    if ((await parallelGit(workspace, ["rev-parse", "HEAD"])).trim() !== head)
      throw new Error("Mission HEAD changed during its parallel snapshot. Retry after the worktree settles.")
    return { head, tree }
  } finally {
    await rm(pathsFile, { force: true })
    await rm(`${pathsFile}.rm`, { force: true })
    await rm(index, { force: true })
    await rm(`${index}.lock`, { force: true })
  }
}
export async function parallelTreeImages(workspace: string, tree: string) {
  const entries = new Map<string, { mode: "100644" | "100755" | "120000"; oid: string }>()
  for (const line of (await parallelGit(workspace, ["ls-tree", "-r", "-z", tree])).split("\0")) {
    if (!line) continue
    const tab = line.indexOf("\t")
    const [mode, type, oid] = line.slice(0, tab).split(" ")
    const path = line.slice(tab + 1)
    if (excludedParallelPath(path)) continue
    if (type !== "blob" || !oid || !["100644", "100755", "120000"].includes(mode ?? ""))
      throw new Error(
        `Parallel task path ${path} is not a regular file or symlink. Remove unsupported submodules before running parallel Actors.`,
      )
    entries.set(path, { mode: mode as "100644" | "100755" | "120000", oid })
  }
  return entries
}
