import { describe, expect, it } from "vitest"
import { growthReport, growthThresholdBytes, isReusableBuildOutput, STORAGE_NOTE_PREFIX } from "./workspace-growth"

const GIB = 1024 ** 3
const sizes = (entries: Record<string, number>) => new Map(Object.entries(entries).map(([k, v]) => [k, v * GIB]))

describe("integration check storage growth", () => {
  it("reports the directories a check filled, deepest first, and ignores AV's own storage and build caches", () => {
    const before = sizes({ "": 20, target: 10, "target/debug": 9, ".agent-valley": 8, ".git": 1 })
    const after = sizes({
      "": 31,
      target: 12.7,
      "target/debug": 9.1,
      "target/fixtures": 2.6,
      "target/fixtures/native": 2.5,
      ".agent-valley": 16,
      ".git": 1.3,
    })
    const report = growthReport(before, after, GIB)
    expect(report?.startsWith(STORAGE_NOTE_PREFIX)).toBe(true)
    expect(report).toContain("left 2.6 GiB of new files in the workspace (13.7 GiB in total)")
    expect(report).toContain("mostly under target/fixtures/native (+2.5 GiB)")
    expect(report).toContain("AV_WORKSPACE_SCRATCH")
    expect(report).not.toContain(".agent-valley")
    expect(report).not.toContain("target/debug")
    expect(report).not.toContain("target (+")
  })

  it("ignores Cargo build-output growth under debug, release, custom profiles, and target triples", () => {
    // Debug profile growth (deps, build, incremental) like a Cargo workspace test run.
    const debugBefore = sizes({
      "": 20,
      target: 10,
      "target/debug": 9,
      "target/debug/deps": 6.5,
      "target/debug/build": 1.0,
      "target/debug/incremental": 1.2,
      ".agent-valley": 8,
      ".git": 1,
    })
    const debugAfter = sizes({
      "": 23.1,
      target: 13.1,
      "target/debug": 12.1,
      "target/debug/deps": 8.7,
      "target/debug/build": 1.4,
      "target/debug/incremental": 1.7,
      ".agent-valley": 8,
      ".git": 1,
    })
    expect(growthReport(debugBefore, debugAfter, GIB)).toBeUndefined()

    // Release profile growth.
    const releaseBefore = sizes({ "": 10, target: 5, "target/release": 4, "target/release/deps": 3.5 })
    const releaseAfter = sizes({
      "": 12.5,
      target: 7.5,
      "target/release": 6.5,
      "target/release/deps": 5.5,
      "target/release/build": 0.3,
      "target/release/incremental": 0.2,
    })
    expect(growthReport(releaseBefore, releaseAfter, GIB)).toBeUndefined()

    // Custom Cargo profile build subdirs (deps, build, incremental).
    const customBefore = sizes({ "": 10, target: 4, "target/ci": 2, "target/ci/deps": 1.5 })
    const customAfter = sizes({
      "": 12.4,
      target: 6.4,
      "target/ci": 4.4,
      "target/ci/deps": 3.1,
      "target/ci/build": 0.4,
      "target/ci/incremental": 0.4,
    })
    expect(growthReport(customBefore, customAfter, GIB)).toBeUndefined()

    // Target-triple variants (both depth-3 `du -d 3` shape and depth-4 paths).
    const tripleBefore = sizes({
      "": 15,
      target: 8,
      "target/aarch64-apple-darwin": 4,
      "target/aarch64-apple-darwin/debug": 4,
      "target/x86_64-unknown-linux-gnu": 2,
      "target/x86_64-unknown-linux-gnu/release": 2,
    })
    const tripleAfter = sizes({
      "": 19.6,
      target: 12.6,
      "target/aarch64-apple-darwin": 6.4,
      "target/aarch64-apple-darwin/debug": 6.4,
      "target/x86_64-unknown-linux-gnu": 4.2,
      "target/x86_64-unknown-linux-gnu/release": 4.2,
      "target/x86_64-unknown-linux-gnu/release/deps": 3.8,
    })
    expect(growthReport(tripleBefore, tripleAfter, GIB)).toBeUndefined()
  })

  it("ignores JS/Bun/Node node_modules and other standard reusable workspace caches", () => {
    const before = sizes({
      "": 10,
      node_modules: 2,
      apps: 2,
      "apps/web": 1.5,
      "apps/web/node_modules": 1,
      ".venv": 1,
      ".build": 0.5,
      ".dart_tool": 0.2,
      ".gradle": 0.3,
    })
    const after = sizes({
      "": 17.5,
      node_modules: 4.2,
      "node_modules/.bun": 3.8,
      apps: 3.6,
      "apps/web": 3.1,
      "apps/web/node_modules": 2.6,
      ".venv": 2.5,
      ".build": 2.0,
      ".dart_tool": 0.5,
      ".gradle": 0.7,
    })
    expect(growthReport(before, after, GIB)).toBeUndefined()
  })

  it("still reports genuine leaked directories alongside build-cache growth and preserves total workspace size", () => {
    const before = sizes({
      "": 20,
      target: 10,
      "target/debug": 9,
      "target/debug/deps": 7,
      node_modules: 2,
      ".git": 1,
      ".agent-valley": 3,
    })
    const after = sizes({
      "": 25.2,
      target: 13.7,
      "target/debug": 11.2,
      "target/debug/deps": 9.2,
      "target/scratch": 1.5,
      "target/scratch/run-42": 1.5,
      node_modules: 3.5,
      ".git": 1,
      ".agent-valley": 3,
    })
    const report = growthReport(before, after, GIB)
    expect(report?.startsWith(STORAGE_NOTE_PREFIX)).toBe(true)
    expect(report).toContain("left 1.5 GiB of new files in the workspace (21.2 GiB in total)")
    expect(report).toContain("mostly under target/scratch/run-42 (+1.5 GiB)")
    expect(report).toContain("AV_WORKSPACE_SCRATCH")
    expect(report).not.toContain("target/debug")
    expect(report).not.toContain("node_modules")

    // Genuine growth below threshold alongside large Cargo build growth stays silent.
    const smallLeakAfter = sizes({
      "": 22.6,
      target: 12.6,
      "target/debug": 11.2,
      "target/debug/deps": 9.2,
      "target/scratch": 0.4,
      node_modules: 2,
      ".git": 1,
      ".agent-valley": 3,
    })
    expect(growthReport(before, smallLeakAfter, GIB)).toBeUndefined()
  })

  it("still reports non-cache leaks under target (coverage, tmp) and outside target", () => {
    const before = sizes({ "": 10, target: 5, ".git": 1 })
    const after = sizes({
      "": 14.3,
      target: 7.5,
      "target/llvm-cov-target": 2.5,
      "target/llvm-cov-target/debug": 2.5,
      tmp: 1.8,
      "tmp/e2e-artifacts": 1.8,
      ".git": 1,
    })
    const report = growthReport(before, after, GIB)
    expect(report).toContain("left 4.3 GiB of new files in the workspace (13.3 GiB in total)")
    expect(report).toContain("target/llvm-cov-target/debug (+2.5 GiB)")
    expect(report).toContain("tmp/e2e-artifacts (+1.8 GiB)")
  })

  it("classifies reusable build-output directories accurately", () => {
    for (const path of [
      "target/debug",
      "target/debug/deps",
      "target/debug/build",
      "target/debug/incremental",
      "target/release",
      "target/release/deps",
      "target/aarch64-apple-darwin/debug",
      "target/aarch64-apple-darwin/debug/deps",
      "target/x86_64-unknown-linux-gnu/release/incremental",
      "target/x86_64-pc-windows-msvc/debug/build",
      "target/wasm32-unknown-unknown/release",
      "target/wasm32-wasip1/debug",
      "target/ci/deps",
      "src-tauri/target/debug/deps",
      "node_modules",
      "node_modules/.bun",
      "apps/web/node_modules",
      ".venv",
      ".build",
      ".dart_tool",
      ".gradle",
    ]) {
      expect(isReusableBuildOutput(path), path).toBe(true)
    }

    for (const path of [
      "",
      "target",
      "target/fixtures",
      "target/fixtures/native",
      "target/scratch",
      "target/tmp/test-1",
      "target/llvm-cov-target",
      "target/llvm-cov-target/debug",
      "tmp/recordings",
      "coverage/lcov",
      "my-target/debug",
    ]) {
      expect(isReusableBuildOutput(path), path).toBe(false)
    }
  })

  it("stays silent below the threshold, when sizes are unknown, or when the report is disabled", () => {
    const before = sizes({ "": 20, target: 10 })
    const after = sizes({ "": 20.5, target: 10.5 })
    expect(growthReport(before, after, GIB)).toBeUndefined()
    expect(growthReport(undefined, after, GIB)).toBeUndefined()
    expect(growthReport(before, sizes({ "": 30, target: 20 }), 0)).toBeUndefined()
  })

  it("reads the threshold from the environment and rejects an invalid value", () => {
    expect(growthThresholdBytes({})).toBe(GIB)
    expect(growthThresholdBytes({ AV_INTEGRATION_CHECK_GROWTH_GIB: "0" })).toBe(0)
    expect(growthThresholdBytes({ AV_INTEGRATION_CHECK_GROWTH_GIB: "2.5" })).toBe(2.5 * GIB)
    expect(() => growthThresholdBytes({ AV_INTEGRATION_CHECK_GROWTH_GIB: "many" })).toThrow("non-negative")
  })
})
