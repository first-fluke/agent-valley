import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { operation as operationFixture } from "./continuous-operation.fixture"
import { integrateContinuousSource, prepareSourceIntegration } from "./continuous-source-integration"
import { createContinuousMissionWorkspace, prepareContinuousBaseline } from "./continuous-workspace"
import { fingerprintWorkspace } from "./fingerprint"
import { captureParallelBaseline, parallelGit, parallelTreeImages } from "./parallel-git"

let directory: string
let root: string
async function repository(path: string) {
  await mkdir(path, { recursive: true })
  await parallelGit(path, ["init", "-q", "-b", "main"])
  await parallelGit(path, ["config", "user.name", "AV test"])
  await parallelGit(path, ["config", "user.email", "test@example.invalid"])
  await writeFile(join(path, "product.txt"), "Initial product\n")
  await parallelGit(path, ["add", "product.txt"])
  await parallelGit(path, ["-c", "commit.gpgsign=false", "commit", "-qm", "initial"])
}
const images = async (include?: string[]) =>
  parallelTreeImages(root, (await captureParallelBaseline(root, { include })).tree)

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "av-nested-worktrees-")))
  root = join(directory, "repository")
  await repository(root)
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe("parallel snapshots with nested Git worktrees", () => {
  it.each([false, true])("excludes a registered untracked worktree (source is linked: %s)", async (linked) => {
    if (linked) {
      const source = join(directory, "linked-source")
      await parallelGit(root, ["worktree", "add", "--quiet", "--detach", source, "HEAD"])
      root = source
    }
    // Spaces and glob characters must remain literal, including in the porcelain registry.
    const name = process.platform === "win32" ? "local [1] worktree" : "local [1]\nworktree"
    const nested = join(root, "tools", name)
    await parallelGit(root, ["worktree", "add", "--quiet", "--detach", nested, "HEAD"])
    await writeFile(join(nested, "notes.txt"), "Nested operator work\n")
    await writeFile(join(root, "tools", "ordinary.txt"), "Parent deliverable\n")
    const gitDirectory = (await parallelGit(root, ["rev-parse", "--absolute-git-dir"])).trim()
    const index = await readFile(join(gitDirectory, "index"))
    const refs = await parallelGit(root, ["show-ref"])
    const registry = await parallelGit(root, ["worktree", "list", "--porcelain", "-z"])

    expect([...(await images()).keys()].sort()).toEqual(["product.txt", "tools/ordinary.txt"])
    expect(await readFile(join(nested, "notes.txt"), "utf8")).toBe("Nested operator work\n")
    expect(await readFile(join(gitDirectory, "index"))).toEqual(index)
    expect(await parallelGit(root, ["show-ref"])).toBe(refs)
    expect(await parallelGit(root, ["worktree", "list", "--porcelain", "-z"])).toBe(registry)
    const baseline = await prepareContinuousBaseline(root, "operation", root)
    expect([...(await parallelTreeImages(baseline.path, baseline.baselineTree)).keys()].sort()).toEqual([
      "product.txt",
      "tools/ordinary.txt",
    ])
  })

  it("recognizes linked worktrees registered to another repository", async () => {
    const owner = join(directory, "other-repository")
    await repository(owner)
    await parallelGit(owner, ["worktree", "add", "--quiet", "--detach", join(root, "nested"), "HEAD"])

    expect([...(await images()).keys()]).toEqual(["product.txt"])
  })

  it("recognizes worktrees created with Git's relative-path metadata setting", async () => {
    await parallelGit(root, [
      "-c",
      "worktree.useRelativePaths=true",
      "worktree",
      "add",
      "--quiet",
      "--detach",
      join(root, "nested"),
      "HEAD",
    ])

    expect([...(await images()).keys()]).toEqual(["product.txt"])
  })

  it("still captures ordinary untracked directories", async () => {
    await mkdir(join(root, "nested"))
    await writeFile(join(root, "nested", "file.txt"), "Deliverable\n")

    expect((await images()).has("nested/file.txt")).toBe(true)
  })

  it.each(["nested", "nested/", "nested/product.txt", "."])(
    "does not hide a linked worktree explicitly requested by include: %s",
    async (path) => {
      await parallelGit(root, ["worktree", "add", "--quiet", "--detach", join(root, "nested"), "HEAD"])

      await expect(images([path])).rejects.toThrow()
    },
  )

  it.each([false, true])("retains a parent gitlink to a linked worktree (committed: %s)", async (committed) => {
    await parallelGit(root, ["worktree", "add", "--quiet", "--detach", join(root, "nested"), "HEAD"])
    await parallelGit(root, ["add", "--", "nested"])
    if (committed) await parallelGit(root, ["-c", "commit.gpgsign=false", "commit", "-qm", "gitlink"])

    await expect(images()).rejects.toThrow("unsupported submodules")
  })

  it.each([false, true])("retains a real submodule (committed: %s)", async (committed) => {
    const dependency = join(directory, "dependency")
    await repository(dependency)
    await parallelGit(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/module"])
    if (committed) await parallelGit(root, ["-c", "commit.gpgsign=false", "commit", "-qm", "submodule"])

    const snapshot = await captureParallelBaseline(root)
    expect(await parallelGit(root, ["ls-tree", snapshot.tree, "--", "vendor/module"])).toContain("160000 commit")
    await expect(parallelTreeImages(root, snapshot.tree)).rejects.toThrow("unsupported submodules")
  })

  it.each([false, true])("retains an unregistered embedded repository (gitfile: %s)", async (gitfile) => {
    const embedded = join(root, "embedded")
    await repository(embedded)
    if (gitfile) await parallelGit(embedded, ["init", "--quiet", "--separate-git-dir", join(directory, "embedded-git")])

    await expect(images()).rejects.toThrow("unsupported submodules")
  })

  it("keeps the current snapshot semantics when a nested worktree covers parent-tracked files", async () => {
    const nested = join(root, "nested")
    await mkdir(nested)
    await writeFile(join(nested, "product.txt"), "Tracked parent content\n")
    await parallelGit(root, ["add", "nested/product.txt"])
    await parallelGit(root, ["-c", "commit.gpgsign=false", "commit", "-qm", "tracked nested file"])
    await rm(nested, { recursive: true })
    await parallelGit(root, ["worktree", "add", "--quiet", "--detach", nested, "HEAD"])

    const snapshot = await images()
    expect(snapshot.has("nested/product.txt")).toBe(true)
    expect(snapshot.has("nested/nested/product.txt")).toBe(true)
  })

  it("does not mistake a copied worktree gitfile for a registered worktree", async () => {
    const registered = join(directory, "registered")
    await parallelGit(root, ["worktree", "add", "--quiet", "--detach", registered, "HEAD"])
    await mkdir(join(root, "copy"))
    await copyFile(join(registered, ".git"), join(root, "copy", ".git"))
    await copyFile(join(registered, "product.txt"), join(root, "copy", "product.txt"))

    await expect(images()).rejects.toThrow("unsupported submodules")
  })
})

describe("source acceptance with nested worktrees", () => {
  it("accepts a verified cycle while preserving a newly nested linked worktree and operator staging", async () => {
    const operation = operationFixture({
      repositoryRoot: root,
      sourceIntegrationPolicy: await prepareSourceIntegration(root, "operation"),
    })
    const previous = await prepareContinuousBaseline(root, operation.id, root)
    const child = await createContinuousMissionWorkspace(root, operation.id, previous.path, "child", "Improve")
    await writeFile(join(child.path, "product.txt"), "Verified product\n")
    const next = await prepareContinuousBaseline(
      root,
      operation.id,
      child.path,
      "child",
      await fingerprintWorkspace(child.path),
    )
    const nested = join(root, "local-worktree")
    await parallelGit(root, ["worktree", "add", "--quiet", "--detach", nested, "HEAD"])
    await writeFile(join(nested, "product.txt"), "Nested operator edit\n")
    await writeFile(join(root, "operator.txt"), "Staged operator work\n")
    await parallelGit(root, ["add", "operator.txt"])
    const index = await readFile(join(root, ".git", "index"))
    const refs = await parallelGit(root, ["show-ref"])
    const registry = await parallelGit(root, ["worktree", "list", "--porcelain", "-z"])

    const result = await integrateContinuousSource(operation, previous, next)

    expect(result).toMatchObject({ phase: "applied", paths: ["product.txt"] })
    expect(await readFile(join(root, "product.txt"), "utf8")).toBe("Verified product\n")
    expect(await readFile(join(nested, "product.txt"), "utf8")).toBe("Nested operator edit\n")
    expect(await readFile(join(root, "operator.txt"), "utf8")).toBe("Staged operator work\n")
    expect(await readFile(join(root, ".git", "index"))).toEqual(index)
    expect(await parallelGit(root, ["show-ref"])).toBe(refs)
    expect(await parallelGit(root, ["worktree", "list", "--porcelain", "-z"])).toBe(registry)
    expect(await integrateContinuousSource(operation, previous, next)).toEqual(result)
    await expect(lstat(join(previous.path, "local-worktree"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("still rejects a real submodule introduced into the source after child verification", async () => {
    const operation = operationFixture({
      repositoryRoot: root,
      sourceIntegrationPolicy: await prepareSourceIntegration(root, "operation"),
    })
    const previous = await prepareContinuousBaseline(root, operation.id, root)
    const child = await createContinuousMissionWorkspace(root, operation.id, previous.path, "child", "Improve")
    await writeFile(join(child.path, "product.txt"), "Verified product\n")
    const next = await prepareContinuousBaseline(
      root,
      operation.id,
      child.path,
      "child",
      await fingerprintWorkspace(child.path),
    )
    const dependency = join(directory, "dependency")
    await repository(dependency)
    await parallelGit(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/module"])
    const index = await readFile(join(root, ".git", "index"))

    await expect(integrateContinuousSource(operation, previous, next)).rejects.toThrow("unsupported submodules")

    expect(await readFile(join(root, "product.txt"), "utf8")).toBe("Initial product\n")
    expect(await readFile(join(root, ".git", "index"))).toEqual(index)
  })
})
