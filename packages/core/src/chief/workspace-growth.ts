import { execFile } from "node:child_process"

const GIB = 1024 ** 3
export const INTEGRATION_CHECK_GROWTH_ENV = "AV_INTEGRATION_CHECK_GROWTH_GIB"
export const DEFAULT_INTEGRATION_CHECK_GROWTH_GIB = 1
export const STORAGE_NOTE_PREFIX = "Storage:"

/** Growth one check may leave behind before AV reports it. `AV_INTEGRATION_CHECK_GROWTH_GIB=0` disables the report. */
export function growthThresholdBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env[INTEGRATION_CHECK_GROWTH_ENV]?.trim()
  if (!raw) return DEFAULT_INTEGRATION_CHECK_GROWTH_GIB * GIB
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0)
    throw new Error(
      `${INTEGRATION_CHECK_GROWTH_ENV}=${raw} is invalid. Set it to a non-negative number of GiB (for example ${DEFAULT_INTEGRATION_CHECK_GROWTH_GIB}), or 0 to disable the storage report.`,
    )
  return value * GIB
}

/**
 * Bytes used by each directory of `path` down to three levels, keyed by its relative path ("" is the root).
 * Undefined where `du` is missing, fails or takes longer than the bound: the report is then skipped.
 */
export function directorySizes(path: string, timeoutMs = 60_000): Promise<Map<string, number> | undefined> {
  return new Promise((resolve) => {
    execFile("du", ["-k", "-d", "3", path], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      // du exits nonzero when one entry is unreadable; its other lines are still valid.
      if (error && !stdout) return resolve(undefined)
      const sizes = new Map<string, number>()
      for (const line of stdout.split("\n")) {
        const tab = line.indexOf("\t")
        const kib = Number(line.slice(0, tab))
        if (tab < 1 || !Number.isFinite(kib)) continue
        const entry = line.slice(tab + 1)
        if (entry !== path && !entry.startsWith(`${path}/`)) continue
        sizes.set(entry.slice(path.length + 1), kib * 1024)
      }
      resolve(sizes.has("") ? sizes : undefined)
    })
  })
}

const owned = (entry: string) =>
  [".git", ".agent-valley"].some((root) => entry === root || entry.startsWith(`${root}/`))

const CARGO_STANDARD_PROFILES = new Set(["debug", "release"])
const CARGO_PROFILE_SUBDIRS = new Set(["deps", "build", "incremental", ".fingerprint", "examples"])
const CARGO_TARGET_TRIPLE =
  /^(?:aarch64|arm|armv\d|avr|bpf|csky|hexagon|i[3-6]86|loongarch|m68k|mips|msp430|nvptx|powerpc|riscv|s390x|sparc|thumbv\d|wasm(?:32|64)|x86_64|xtensa)[a-z0-9_]*-[a-z0-9_]+(?:-[a-z0-9_]+)*$/
/** Dependency and build-cache directories AV already treats as reusable workspace caches (`workspace-cache.ts`). */
const REUSABLE_CACHE_SEGMENTS = new Set(["node_modules", ".venv", ".build", ".dart_tool", ".gradle"])

/**
 * Directories holding reusable compiler/dependency caches (Cargo profiles and target-triple outputs,
 * `node_modules`, `.venv`, `.build`, `.dart_tool`, `.gradle`). Recommending them for `AV_WORKSPACE_SCRATCH`
 * would discard incremental build caches between checks, whereas non-cache paths (such as `target/fixtures`,
 * `target/scratch`, `target/tmp`, or coverage builds) remain reportable.
 */
export function isReusableBuildOutput(entry: string): boolean {
  const segments = entry.replace(/\\/g, "/").split("/").filter(Boolean)
  if (!segments.length) return false
  if (segments.some((segment) => REUSABLE_CACHE_SEGMENTS.has(segment))) return true
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] !== "target") continue
    const profileOrTriple = segments[i + 1]
    if (!profileOrTriple) continue
    if (CARGO_STANDARD_PROFILES.has(profileOrTriple) || CARGO_TARGET_TRIPLE.test(profileOrTriple)) return true
    const subdir = segments[i + 2]
    if (subdir && CARGO_PROFILE_SUBDIRS.has(subdir)) return true
  }
  return false
}

const excluded = (entry: string) => owned(entry) || isReusableBuildOutput(entry)

/**
 * A check that leaves fixture or scratch output behind used to fill the disk unnoticed: one project's test run
 * left 2.6 GiB per execution and a day of checks added 48 GiB. The observed growth (excluding AV/Git storage and
 * reusable build-output caches) is handed to the reviewers of the delivery with the directories it went to, so
 * the delivery that leaks is repaired like any other defect.
 */
export function growthReport(
  before: ReadonlyMap<string, number> | undefined,
  after: ReadonlyMap<string, number> | undefined,
  thresholdBytes: number,
): string | undefined {
  if (!before || !after || thresholdBytes <= 0) return undefined
  const delta = (entry: string) => (after.get(entry) ?? 0) - (before.get(entry) ?? 0)
  const depth = (entry: string) => entry.split("/").length
  // Find maximal excluded roots across before/after so nested excluded subdirs are never subtracted twice.
  const allExcluded = [...new Set([...before.keys(), ...after.keys()])]
    .filter((entry) => entry && excluded(entry))
    .sort((a, b) => depth(a) - depth(b))
  const excludedRoots: string[] = []
  for (const entry of allExcluded) {
    if (!excludedRoots.some((parent) => entry.startsWith(`${parent}/`))) excludedRoots.push(entry)
  }
  const effectiveDelta = (entry: string) =>
    delta(entry) -
    excludedRoots.reduce((sum, root) => sum + (entry === "" || root.startsWith(`${entry}/`) ? delta(root) : 0), 0)
  // AV's own clones, Git objects, and reusable build-output caches are not leaked test files.
  const total = effectiveDelta("")
  if (total < thresholdBytes) return undefined
  const floor = Math.max(total / 10, 64 * 1024 ** 2)
  const grown = [...after.keys()]
    .filter((entry) => entry && !excluded(entry) && effectiveDelta(entry) >= floor)
    .sort((a, b) => depth(b) - depth(a) || effectiveDelta(b) - effectiveDelta(a))
  const picked: string[] = []
  for (const entry of grown) if (!picked.some((child) => child.startsWith(`${entry}/`))) picked.push(entry)
  const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`
  const where = picked
    .sort((a, b) => effectiveDelta(b) - effectiveDelta(a))
    .slice(0, 3)
    .map((entry) => `${entry} (+${gib(effectiveDelta(entry))})`)
  const size = (after.get("") ?? 0) - (after.get(".git") ?? 0) - (after.get(".agent-valley") ?? 0)
  return `${STORAGE_NOTE_PREFIX} this check left ${gib(total)} of new files in the workspace (${gib(size)} in total)${
    where.length ? `, mostly under ${where.join(", ")}` : ""
  }. Nothing removes them, so repeated checks fill the disk; the tests or scripts that create these files have to remove them. Until they do, name the directory in AV_WORKSPACE_SCRATCH and AV clears entries of earlier runs before each check.`
}
