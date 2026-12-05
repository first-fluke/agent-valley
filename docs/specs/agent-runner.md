# Agent Runner

> Responsibility: Manage execution lifecycle via the `AgentRunnerPort` abstraction.
> SRP: Owns session creation, execution, and cleanup. Retry decisions are the Orchestrator's responsibility.

Domain models: see `domain-models.md` (RunAttempt, LiveSession).

---

## Domain Port (v0.2+)

The Application layer spawns agents through `AgentRunnerPort`
(`packages/core/src/domain/ports/agent-runner.ts`):

```typescript
interface AgentRunnerPort {
  spawn(input: SpawnInput): Promise<RunHandle>
  capabilities(agentType: string): InterventionCapability[]
}

interface RunHandle {
  readonly attemptId: string
  readonly issueKey: string
  readonly result: Promise<RunAttempt>
  readonly executionCapabilities: {
    cancellation: "confirmed" | "request-only" | "unsupported"
    forceStop: boolean
    reconnect: boolean
  }
  onEvent(handler: (event: AgentRunEvent) => void): Unsubscribe
  send(cmd: InterventionCommand): Promise<void>
  cancel(): Promise<void>
  kill(): Promise<void>
  isAlive(): boolean
}

type InterventionCommand =
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "append_prompt"; text: string }
  | { kind: "abort"; reason: string }

type InterventionCapability = "pause" | "resume" | "append_prompt" | "abort"
```

The default local adapter is `SpawnAgentRunnerAdapter`
(`packages/core/src/sessions/adapters/spawn-agent-runner.ts`) which wraps
the existing process-spawning `AgentRunnerService`. The orchestrator also
consumes the adapter's static capability table so the dashboard can
pre-disable unsupported intervention controls:

```
claude       → ["append_prompt", "abort"]               (live stdin on tracker runs; pause/resume absent)
codex        → ["pause", "resume", "append_prompt", "abort"]
qwen         → ["abort"]
dsh          → ["abort"]
zcode        → ["abort"]
antigravity  → ["append_prompt", "abort"]               (stream-json stdin on tracker runs)
cursor       → ["append_prompt", "abort"] conservatively (stateless)
grok         → ["append_prompt", "abort"] conservatively (stateless)
kimi         → ["append_prompt", "abort"] conservatively (stateless)
opencode     → ["append_prompt", "abort"]               (ACP session on tracker runs)
```

`send()` rejects with `InterventionUnsupportedError` when the command is
outside the advertised set. Codex and Claude take `append_prompt` in the
running session. Claude does so on tracker runs, which start it with
`--input-format stream-json` and keep stdin open (`RunOptions.liveInput`):
the message is read at the next tool boundary, or answered in a follow-up
turn when it arrives after the current turn ended, and the run completes
only after that turn. For the other one-shot agents, and whenever the
native path refuses the message, the upper-layer `InterventionBus` cancels
the session and re-queues the issue with the appended instruction.

### Antigravity live input

Antigravity tracker runs start `agy --print= --input-format stream-json
--output-format stream-json` and keep stdin open (`sessions/agy-live-run.ts`).
A message written while a turn runs is queued by agy and answered in a
follow-up turn of the same conversation, so the operator's message is read
when the current turn ends, not inside it; the issue thread says so. The run
completes after the last such turn. This mode is used instead of `agy acp`
because its `result` event waits for the turn's background commands, while the
ACP server can end a turn with a command still running. An agy that predates
stream-json input exits with a usage error and the run falls back to the
one-shot `agy -p`.

### ACP sessions

OpenCode tracker runs start `opencode acp` and drive it over the
[Agent Client Protocol](https://agentclientprotocol.com) with
`@agentclientprotocol/sdk` (`sessions/acp-run.ts`, `sessions/acp-session.ts`).
The process is still spawned through the OS sandbox; the SDK only speaks
JSON-RPC on its stdio. Agent Valley declares no client file-system or terminal
capability, so the agent keeps using its own tools, and it approves permission
requests the way the one-shot `--auto` flag does.

ACP v1 is turn-based and OpenCode refuses a second prompt while one is active,
so `append_prompt` sends `session/cancel`, waits for the turn to end as
`cancelled`, and prompts again in the same session with the operator message
and an instruction to continue interrupted work. The run completes after the
last such turn. A CLI that does not answer the ACP handshake (an older build)
falls back to the one-shot `opencode run`; an agent that answers with an error
(credentials, model) fails the run instead. Any CLI with an ACP server can use
the same path by calling `executeOverAcp()` with its launch arguments.

### Issue thread

Tracker-driven runs mirror their activity into a per-issue thread
(`domain/issue-thread.ts`, `orchestrator/issue-thread-store.ts`) that the
dashboard drawer and `av attach` follow through `GET /api/thread?issue=<key>`.
`IssueLifecycle` publishes `agent.output` and `agent.tool` for each session
`output` / `toolUse` event; the Orchestrator facade records those, the
lifecycle events (`agent.start` / `done` / `failed`) and intervention results
as thread entries of kind `output`, `tool`, `operator` or `system`.

- The thread is keyed by issue, not attempt, so it survives a restart that
  delivers an operator message; the entry after the message states the restart.
- Output chunks from one attempt that arrive within one second extend the same
  entry (token streaming); a longer gap starts a new entry.
- The store is in-memory and bounded: 400 entries per issue, 8,000 characters
  per entry, 50 issues, least recently used first to go. Watched threads stay.
- The Orchestrator facade is the only writer. `agent.output` and `agent.tool`
  are not forwarded to the team ledger relay.

`SpawnInput` accepts a caller-owned `attempt`, `model`, explicitly allowed `env`,
`signal` and diagnostic `stage`. The caller persists the attempt before dispatch.
`RunHandle.result` returns the full attempt, including output and observed usage;
`AgentRunError` preserves that attempt on failure and marks uncertain outcomes.
The local adapter replays start and terminal lifecycle events to late subscribers.
Output events are live observations and are not replayed.

Codex progress deltas remain live output. The saved result prefers completed
`agentMessage` text marked `final_answer`, so progress narration cannot corrupt
a Chief stage's structured response. A completed message without a phase or a
legacy delta-only response remains supported. A turn containing only explicitly
nonfinal messages has no final answer. Notifications from another thread or
turn, including late messages while a new thread is opening, cannot supply the
new execution's result.

A local result settles only after that attempt's startup and disposal have joined.
Cancelling one attempt does not stop concurrent attempts on the same service.
`isAlive()` is an activity observation; callers still join `result` before reading
the workspace. Check execution capabilities before requesting force-stop or
assuming cancellation confirms termination. Request-only or unsupported
cancellation cannot authorize another writer or reviewer.

Chief uses this port too. Its default adapter binds local process guards in
`chief/local-runner.ts`; verification shell commands retain their local guards.
Mission state, budgets, retries and checkpoints stay in AV. Durable run records
separate execution state (`running`, `settled`, `unknown`) from review outcome.
Unknown injected executions require reconciliation before restart can dispatch
work. The independent A2A backend below uses separate AV execution records; see the
[runtime decision](../decisions/adr-runtime-execution-and-state-ownership.md) for
A2A adoption gates.

`reconcileExecution(mission, runId, evidence)` in `chief/execution.ts` records
explicit termination evidence and leaves the run failed, with task reviews,
external effects and unknown costs still independent. Operators can record this
evidence with `av missions reconcile MISSION_ID --run RUN_ID --evidence TEXT`.
The command acquires the mission lock, checks local process guards and saves the
record while leaving the mission paused. It records operator-provided evidence
without independently verifying remote termination. Resume remains an explicit
action after effects, reviews and costs have been inspected. Default local runs
can also be reconciled when
`MissionStore.recoverProcesses` clears their matching process marker and proves
termination. A missing marker cannot establish termination for an unknown run.

### Independent A2A backend

`A2aAgentRunnerAdapter` implements the same port for the
[A2A specification 1.0.1](https://a2a-protocol.org/v1.0.1/specification/), using
JSON-RPC methods `SendMessage`, `GetTask` and `CancelTask` with wire version
`A2A-Version: 1.0`. It supports `abort`, confirmed cancellation after a terminal
Task observation, and durable reconnect. It has no process ID or force-stop.
Unsupported interventions fail explicitly. An acknowledgement, timeout or
missing Task cannot establish termination.

`av a2a run/resume/status/reconcile` composes the adapter with an AV-owned
`A2aJobStore`, an inline file artifact gate and local verification. Its initial
record and request digest precede submission; the accepted Task ID precedes
polling. Accepted tasks resume through `GetTask`. A taskless uncertain
submission remains blocked and cannot be sent again. Operator reconciliation
records termination separately from successful delivery.

The endpoint is explicitly pinned in a strict JSON configuration. HTTPS,
same-origin Agent Card discovery, declared JSONRPC 1.0 interface/tenant,
supported authentication, redirect refusal, time limits and bounded payloads
are enforced by the transport adapter. Only an environment-variable name is
stored for the optional Bearer credential. HTTP requires an explicit literal
loopback development setting. Returned URLs and raw attachments are not fetched.

The operator fixes exact allowed paths and a local verification command before
submission. AV binds complete file bytes and SHA-256 values to the execution,
request, repository and base revision; rejects metadata, credentials,
symlinks and paths outside that allowlist; and journals application for restart.
It rechecks the Git revision, delivered file images and workspace fingerprint
after local verification and joins the verifier process group before completion.
Unconfirmed cleanup keeps the record unknown and blocks a subsequent writer.

Cancellation is checked again after the submission checkpoint is saved and
before transmission. A response's remote Task reference is persisted before
handling a concurrent cancellation. The local artifact and verification gate
also receives the handle's cancellation signal. Both new submissions and
resumes check for other unresolved executions in the same repository.

This backend does not automatically select remote actors for Chief stages.
Chief Mission transitions, approvals and budgets remain in the existing
coordinator. See [remote A2A execution](../guides/a2a-execution.md) for the command
and artifact contracts. Local HTTP protocol fixtures exercise recovery and
artifact checks; qualifying an external endpoint is a separate deployment check.

---

## AgentSession Abstraction

The Agent Runner does not communicate with agents directly. It uses the `AgentSession` interface, which each agent implements using its native protocol.

```
Orchestrator → AgentRunner → AgentSession interface
                                ├── CodexSession  → codex app-server (JSON-RPC over stdio)
                                ├── ClaudeSession → claude (NDJSON stream-json)
                                ├── QwenSession   → qwen (native stream-json)
                                ├── DshSession    → dsh --profile headless --json
                                ├── ZcodeSession  → zcode (native headless JSON)
                                ├── AgySession    → agy (Antigravity, one-shot print mode)
                                ├── CursorSession → cursor-agent (streaming NDJSON)
                                ├── GrokSession   → grok (Grok Build, streaming NDJSON)
                                ├── KimiSession   → kimi (Kimi Code, streaming NDJSON)
                                └── OpencodeSession → opencode (multi-provider, streaming NDJSON)
```

### Supported Agents

Select `actor.type` in project `av.yaml` or global
`~/.config/agent-valley/settings.yaml`. The project value takes precedence.
Local orders accept `--actor`; use `av setup` to save a selection.

| `actor.type`  | Session           | Native protocol                                                            | Per-session model selection                                  |
| ------------- | ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `claude`      | `ClaudeSession`   | `claude --print --output-format stream-json`; plain stdin                  | `--model` from `AgentConfig.model`                           |
| `codex`       | `CodexSession`    | `codex app-server`; JSON-RPC over stdio                                    | Native model field                                           |
| `qwen`        | `QwenSession`     | `qwen --output-format stream-json --yolo`; plain stdin                     | `--model` from `AgentConfig.model`                           |
| `dsh`         | `DshSession`      | `dsh --profile headless --json`; plain stdin                               | Native headless profile route; no per-invocation model flag  |
| `zcode`       | `ZcodeSession`    | `zcode --prompt <task> --mode yolo --output-format stream-json --no-color` | Native `defaultModelSelection`; no per-invocation model flag |
| `antigravity` | `AgySession`      | `agy` one-shot print mode                                                  | Native CLI model option                                      |
| `cursor`      | `CursorSession`   | `cursor-agent -p --output-format stream-json`                              | `AgentConfig.model`                                          |
| `grok`        | `GrokSession`     | `grok --single --output-format streaming-json`                             | No per-invocation model flag                                 |
| `kimi`        | `KimiSession`     | `kimi -p --output-format stream-json`                                      | `AgentConfig.model`                                          |
| `opencode`    | `OpencodeSession` | `opencode` streaming NDJSON                                                | `AgentConfig.model`                                          |

Qwen, DSH, and ZCode normalize their own native event envelopes. They do not
claim completion from exit zero alone. Each run must have the provider's
successful terminal event and a successful process exit. Their local adapter
capability is `abort`; it does not advertise pause, resume, or live prompt
appends. See [Actor sessions](../guides/actor-sessions.md) for the full invocation,
credential/profile rules, usage accounting, and external validation limits.

### SessionFactory

```typescript
import { createSession, registerSession } from "./sessions"

// Built-in sessions are registered at startup
const session = createSession("claude") // → ClaudeSession

// Community extensions
registerSession("aider", () => new AiderSession())
```

---

## AgentSession Interface

```typescript
interface AgentSession {
  start(config: AgentConfig): Promise<void>
  execute(prompt: string): Promise<void>
  cancel(): Promise<void>
  kill(): Promise<void>
  isAlive(): boolean
  on(event: AgentEventType, handler: (event: AgentEvent) => void): void
  off(event: AgentEventType, handler: (event: AgentEvent) => void): void
  dispose(): Promise<void>
}
```

### Events

| Event        | Description                                              |
| ------------ | -------------------------------------------------------- |
| `output`     | Streaming text chunk from agent                          |
| `toolUse`    | Agent invoked a tool (shell, file edit, etc.)            |
| `fileChange` | Agent created/modified/deleted a file                    |
| `heartbeat`  | Agent is alive (derived from protocol activity)          |
| `complete`   | Agent finished execution (includes RunResult)            |
| `error`      | Agent failed (includes AgentError with recoverable flag) |

### RunResult

```typescript
interface RunResult {
  exitCode: number
  output: string // max 10KB, truncated
  durationMs: number
  filesChanged: string[]
  tokenUsage?: { input: number; output: number }
}
```

---

## Session Lifecycle

```
1. session = createSession(config.agent.type)
2. session.on("complete", handleResult) // subscribe before execution
3. session.on("error", handleError)
4. await session.start(config)          // spawn agent process
5. await session.execute(prompt)        // send rendered prompt
6. // On timeout:
   await session.cancel()               // SIGTERM
   // wait 10 seconds
   if (session.isAlive()) await session.kill()  // SIGKILL
7. await session.dispose()              // cleanup
```

---

## Environment Security

Agent processes receive a **minimal allowlisted environment**, not the full host env.

```
Safe system vars: PATH, HOME, SHELL, LANG, TERM, TMPDIR, GIT_AUTHOR_*
Agent-specific:   codex → OPENAI_API_KEY, CODEX_HOME
                  claude → ANTHROPIC_API_KEY
                  qwen → native provider API keys/endpoints/model variables, QWEN_HOME
                  dsh → DEEPSEEK_API_KEY, DSH_HOME
                  zcode → native ZCode credentials/profile variables (see Actor sessions guide)
                  antigravity (and its "agy" CLI key) → GOOGLE_API_KEY, GEMINI_API_KEY
                  cursor → CURSOR_API_KEY
                  grok → XAI_API_KEY, GROK_API_KEY
                  kimi → KIMI_API_KEY, MOONSHOT_API_KEY (kimi primarily
                    authenticates via ~/.kimi-code/config.toml + `/login`
                    device-code; these env vars are forwarded for
                    parity/CI when present)
                  opencode → ANTHROPIC_API_KEY, OPENAI_API_KEY,
                    OPENROUTER_API_KEY (multi-provider, 75+ backends;
                    ~/.local/share/opencode/auth.json via `opencode auth`
                    is primary, these are convenience passthroughs)
Explicit extras:  config.env (passed through AgentConfig)
```

No other host environment variables are forwarded.

Sandbox planning receives the same allowlisted environment as the actual
subprocess. For Codex, a forwarded `CODEX_HOME` selects the active writable
profile, including account-manager profiles outside `~/.codex`. It must resolve
to an existing absolute directory distinct from the user's home and its
ancestors. Without an override, the native default remains `~/.codex`.
An unforwarded host value does not grant an additional sandbox path.
On macOS, Codex also receives read access to the `apple.cfprefs.` shared-memory
namespace used by its native configuration loader. This permits repeated
managed-preference reads without granting shared-memory writes or changing the
active account's settings.

When the trusted spawn plan confirms an enforced macOS sandbox, Codex turns
use the official `externalSandbox` policy with `networkAccess: "restricted"`
to avoid applying a second Seatbelt sandbox inside AV's existing one. Linux
and explicitly unsandboxed fallback plans retain the native `workspace-write`
policy. An unsupported policy or managed-policy rejection fails the run;
there is no retry with weaker containment. See the [official App Server
contract](https://developers.openai.com/codex/app-server/).

In this macOS mode the existing AV profile defines the effective filesystem
and network boundary, including the active CLI profile, shared caches and
temporary directory. The protocol's `restricted` declaration does not add
an OS network filter: AV's existing HTTP/HTTPS port rules still apply.
Protected project configuration is denied through both lexical and resolved
workspace paths, including `/var` aliases on macOS.

The macOS profile permits signals within the same sandbox so cancellation
can stop child and grandchild tools. Signals to unrelated host processes
remain denied. A stale child-handle permission error is accepted as an exit
race only after both the process group and leader are proven absent; live
or uninspectable processes retain the uncertain-outcome barrier.

`kill()` and `dispose()` share one bounded five-second root-exit join. Darwin
can return `EPERM` while a killed group still contains an unreaped zombie.
The runner joins root exit and retries the existing group checks; an
unconfirmed exit or permission failure retains the original error. This
root-process check does not prove termination of tools in separate groups.

Every signal to an Actor or verification command (cancel, attempt timeout,
service stop) first reads the POSIX process table and also signals the
descendants that left the root's process group, such as a shell tool started
with `setsid` or a test fixture that daemonizes; a descendant that leads its
own group is signalled as that group. The descendants found are remembered
with their start time, so the later `SIGKILL` still reaches them after the
root exited and the OS re-parented them. On Windows, `taskkill /T` ends the
tree by parent PID, and an automatic verification command that is stopped now
uses it too instead of ending the root process alone.

Codex cancellation waits up to five seconds for the matching thread/turn
terminal notification after `turn/interrupt`; its RPC reply alone is only an
acknowledgement. Codex shutdown closes the app-server's input and joins its
clean exit for up to five seconds so its command and thread managers can
stop their tools. A forced fallback retains cleanup uncertainty even if the
root process subsequently exits. Immediate app-server `SIGKILL` can leave
commands running in separate process groups. Once execution preparation has
begun, a root that exits before its graceful shutdown is joined also retains
uncertainty; its absence alone cannot certify cleanup of detached commands.
An initialization failure before any thread was requested can still reap the
root without claiming a task ever ran.

---

## Timeout Handling

```
When config.agent.timeout seconds elapse:
  1. Suppress completion/retry callbacks and install the 10-second stop watchdog
  2. await session.cancel()  → SIGTERM (or confirmed turn interruption for Codex)
  3. Once cancellation settles, await session.kill() and session.dispose()
     Codex first closes stdio; forced SIGKILL remains bounded and uncertain
  4. If cancellation stalls, the watchdog starts that same shutdown path
  5. Emit TIMEOUT only after the attempt's shutdown path has joined
```

---

## Heartbeat

Each session emits `heartbeat` events based on its native protocol activity:

- **CodexSession**: any JSON-RPC server notification counts as heartbeat
- **ClaudeSession**: any stream-json output activity counts as heartbeat
- **AgySession / CursorSession / GrokSession / KimiSession / OpencodeSession**: any stdout activity or process PID check

```
Orphan detection: 2 × agent.timeout without heartbeat → force kill + retry
```

---

## RunAttempt Recording

On `complete` event:

```
attempt.finishedAt  = now
attempt.exitCode    = result.exitCode
attempt.agentOutput = result.output (max 10KB, truncated)
attempt.filesChanged = result.filesChanged
```

---

## SPEC Section 17 Test Matrix

| #     | Scenario             | Input                         | Expected                       | Verification                          |
| ----- | -------------------- | ----------------------------- | ------------------------------ | ------------------------------------- |
| 17.1  | Normal execution     | Valid issue + workspace       | complete event, exitCode: 0    | RunAttempt.exitCode == 0              |
| 17.2  | Agent failure        | Unprocessable issue           | error event, recoverable: true | RetryEntry created                    |
| 17.3  | Timeout              | timeout=5s, long task         | cancel → kill                  | exitCode: -1, error.code == "TIMEOUT" |
| 17.4  | Process crash        | Agent abnormal exit           | error event, code: "CRASH"     | RunAttempt.exitCode != 0              |
| 17.5  | Concurrency limit    | maxParallel=2, 3 issues       | Only 2 sessions started        | 3rd waits                             |
| 17.6  | Retry queue          | Failure + nextRetryAt reached | Re-executed                    | attemptCount incremented              |
| 17.7  | Max retries exceeded | maxAttempts=3, 3 failures     | Halted                         | Workspace.status == "failed"          |
| 17.8  | Restart recovery     | Orchestrator restart          | Startup sync                   | Existing workspace reused             |
| 17.9  | av.yaml change       | File change detected          | Rolling restart                | Current sessions complete first       |
| 17.10 | Prompt injection     | Malicious issue body          | Sanitized                      | Sanitize before session.execute()     |
| 17.11 | Graceful shutdown    | SIGTERM                       | Complete current sessions      | No in-progress attempt lost           |
| 17.12 | Env isolation        | Agent process env             | Minimal allowlist              | No host secrets leaked                |

---

## Adding a New Agent

1. Implement the `AgentSession` interface in a new session file under `packages/core/src/sessions/`.
2. Register in `packages/core/src/sessions/session-factory.ts`:

   ```typescript
   registerSession("your-agent", () => new YourSession())
   ```
3. For a built-in Actor, add its canonical ID and metadata to the domain Actor list and `packages/core/src/agent-registry.ts`, then wire CLI discovery, installation/authentication guidance, and sandbox profile paths.
4. For a built-in Actor, set its supported `actor.type` in `av.yaml` or user `settings.yaml`. Embedded/custom callers can use `createSession("your-agent")` after registration; YAML accepts the canonical Actor IDs.
5. Add deterministic native-protocol and CLI/configuration tests. No Orchestrator-specific provider branch is required.
