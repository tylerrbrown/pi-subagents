/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * There are two independent concurrency pools, never one:
 *
 * - Background (`maxConcurrent`, default 10) bounds detached agents.
 * - Foreground (`maxConcurrentForeground`, default 0 = unlimited) bounds
 *   agents a caller is blocking on inline — `spawnAndWait`.
 *
 * Independent by design: a foreground agent blocks the parent anyway, so
 * charging it to the background pool would let a saturated pool starve the main
 * session of work it could have done itself. Excess agents in either pool are
 * queued and auto-started as slots free up. Nested children take no slot in
 * either — see `occupiesPoolSlot` / `occupiesForegroundSlot`.
 */

import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecordEntryData } from "./agent-record-entry.js";
import { resumeAgent, runAgent, type ToolActivity } from "./agent-runner.js";
import { getAgentConfig } from "./agent-types.js";
import { type ContextGuardState, resolveContextThresholds } from "./context-guard.js";
import { chooseUnpinnedHelper, UNPINNED_HELPER_REFUSAL } from "./helper-model-policy.js";
import { syncEffectiveInvocation } from "./invocation-truth.js";
import { assignHandle, handleBase, isReservedHandle } from "./mention.js";
import { describeModel, describeRequestedModel, resolveModel } from "./model-resolver.js";
import { foldWorkReconcileLedger, WORK_RECONCILE_CHECKPOINT_VERSION, workReconcileCheckpointKey } from "./notification-ledger.js";
import { classifyRunFailure } from "./status-note.js";
import type { AgentCapabilityAdditions, AgentInvocation, AgentRecord, AgentTombstone, EffectiveThinkingLevel, IsolationMode, MentionResolution, Pool, StopReason, SubagentType } from "./types.js";
import { addUsage, type LifetimeUsage } from "./usage.js";
import { assertWorkString, requestWork, requestWorkReply, retainedWorkSnapshots, validateWorkBinding, validateWorkRecovery, validateWorkReservation, validateWorkSkipped, type WorkBinding, type WorkRecovery, type WorkSnapshot, type WorkSnapshotV2, type WorkTerminalProof, workBindingDigest, workLaunchKey, workTerminalProofDigest } from "./work-lifecycle.js";
import type { CompiledSchema } from "./workflow/json-schema.js";
import { cleanupWorktree, createWorktree, isWorktreeIsolationEnabled, pruneWorktrees, type WorktreeCleanupResult, } from "./worktree.js";

type WorkRun = Readonly<{
  token: symbol;
  launch: NonNullable<AgentRecord["workLaunch"]>;
  controller: AbortController;
}>;

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
/**
 * Fired once per assistant `message_end`, for EVERY agent this manager owns —
 * top-level and nested alike, spawns and resumes. The one place where each
 * message is seen exactly once: `AgentRecord.lifetimeUsage` is deliberately
 * double-booked into ancestors (see `nested-tools.ts`) so a hidden child's spend
 * shows up on the record a human can see, which makes those records useless as
 * a basis for anything that must not count a message twice — parent-session
 * accounting above all.
 */
export type OnAgentUsage = (record: AgentRecord, usage: LifetimeUsage) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

/**
 * Default max concurrent background agents.
 *
 * Raised from 4 when top-level spawns started defaulting to background
 * (`backgroundByDefault`): foreground agents bypass this pool entirely, so
 * while foreground was the default a fan-out of six ran six. With background
 * as the default every top-level agent takes a slot, and a limit of 4 would
 * have silently queued the tail of exactly the parallel fan-outs the `Agent`
 * tool description tells the model to send.
 */
const DEFAULT_MAX_CONCURRENT = 10;
const AWS_MODEL_PROVIDERS = new Set(["amazon-bedrock", "bedrock-mantle"]);

/**
 * Default max concurrent foreground (blocking) agents — `0` = unlimited, the
 * extension's existing convention for "no ceiling" (`defaultMaxTurns`).
 *
 * Off by default because nothing here ever bounded foreground work, and pi
 * dispatches a message's tool calls through `Promise.all`, so an unqualified
 * fan-out of blocking `Agent` calls has always run all at once. Users who want
 * it bounded — chiefly local models, where parallel agents thrash the prompt
 * cache (#253) — opt in; everyone else keeps today's behaviour exactly.
 */
const DEFAULT_MAX_CONCURRENT_FOREGROUND = 0;

/**
 * How many evicted agents stay addressable by name. Only a bound on memory —
 * a session that spawns hundreds of agents shouldn't retain every one — and
 * far above the handful anyone keeps in their head.
 */
const MAX_TOMBSTONES = 100;

/**
 * Validate a caller-supplied SpawnOptions.cwd. `undefined`/`null` mean "unset"
 * (parent cwd). Anything else must be an absolute path to an existing
 * directory — curated errors instead of TypeErrors from path/fs internals
 * (RPC callers send arbitrary JSON: null, numbers, file paths).
 */
export function assertValidSpawnCwd(cwd: unknown): asserts cwd is string | undefined | null {
  if (cwd == null) return;
  if (typeof cwd !== "string" || cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(cwd) || !isAbsolute(cwd)) {
    throw new Error(`SpawnOptions.cwd must be an absolute path: "${String(cwd)}"`);
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch {
    throw new Error(`SpawnOptions.cwd does not exist: "${cwd}"`);
  }
  if (!isDirectory) {
    throw new Error(`SpawnOptions.cwd is not a directory: "${cwd}"`);
  }
}

/** Fail closed unless a child working directory is inside its copy root. */
function isContainedWorkPath(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/**
 * Whether a record occupies one of the `maxConcurrent` background slots.
 * Nested children don't: their parent already holds a slot, so counting (and
 * therefore queueing) them would deadlock a parent that waits on its own child.
 *
 * Note this bounds nothing horizontally — the depth cap limits how DEEP nesting
 * goes, not how WIDE. A parent's only limit on concurrent children is that each
 * spawn costs it a turn, which is unbounded when max turns is unlimited.
 */
function occupiesPoolSlot(
  record: Pick<AgentRecord, "isBackground" | "parentAgentId" | "workflowId">,
): boolean {
  return !!record.isBackground && isTopLevelAgent(record);
}

/**
 * Whether a record is one of the session's own agents, rather than something
 * another agent or a workflow owns.
 *
 * The single definition behind every user-facing surface — the fleet list, the
 * widget, the `/agents` menus, `@handle` resolution, and the completion events
 * and session entries. An owned child reports through its owner, so surfacing
 * it separately would double-count the same work in the places a person reads.
 */
export function isTopLevelAgent(
  record: Pick<AgentRecord, "parentAgentId" | "workflowId">,
): boolean {
  return record.parentAgentId === undefined && record.workflowId === undefined;
}

/**
 * Whether a record occupies one of the `maxConcurrentForeground` slots.
 *
 * Keyed on `blocking` — a caller awaiting this record inline — rather than on
 * `isBackground === false`, because `spawn()` is also the funnel for DETACHED
 * starts (cross-extension RPC, `@handle` mentions, the registry) that may pass
 * `isBackground: false` and are documented to run immediately regardless. Those
 * block nobody, so bounding them buys nothing and would park a record with no
 * one waiting to release it.
 *
 * Nested children are excluded for the same reason as `occupiesPoolSlot`, and
 * more sharply: their parent is blocked *awaiting them*, so queueing a child
 * behind its own parent is a guaranteed deadlock rather than a possible one.
 * Enforced here rather than at the call site so no caller can reintroduce it.
 *
 * A workflow's children go out through `spawnAndWait` and so are `blocking`
 * too, and are excluded on the same `isTopLevelAgent` test as the background
 * pool: the run already caps how many of its agents run at once, and charging
 * them here as well would let one fan-out queue behind a limit meant for the
 * session's own work.
 *
 * Like the background pool this bounds width at the top level only — a parent's
 * own fan-out is limited by nothing but its turn budget.
 */
function occupiesForegroundSlot(
  record: Pick<AgentRecord, "blocking" | "parentAgentId" | "workflowId">,
): boolean {
  return !!record.blocking && isTopLevelAgent(record);
}

interface SpawnArgs {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
}

export interface SpawnOptions extends AgentCapabilityAdditions {
  work?: WorkBinding;
  /** Internal, ledger-derived authority for a fresh Work successor. */
  recovery?: WorkRecovery;
  /** Original caller identity; RPC uses requestId, Agent uses toolCallId. */
  invocationId?: string;
  toolCallId?: string;
  description: string;
  /**
   * Optional memorable name for this instance, becoming a second handle
   * (`@auth-audit`) alongside the type-derived one. Slugged, not validated —
   * anything unusable degrades via `handleBase` rather than failing the spawn.
   */
  name?: string;
  /**
   * Reopen this pi session file instead of starting a fresh conversation, so a
   * mention of an evicted agent continues where it left off. The agent's
   * definition is still resolved from its type, so the continuation runs under
   * the type's CURRENT config.
   */
  resumeSessionFile?: string;
  /**
   * Take an evicted agent's names back verbatim instead of allocating fresh
   * ones, so a resumed conversation keeps the handle the user just typed —
   * `handleBase(type)` cannot reproduce a numbered `explore-2`. Safe without an
   * `assignHandle` pass because tombstoned names are excluded from allocation
   * (`takenHandles`), so nothing live can be holding them.
   *
   * Internal capability, like `resumeSessionFile`: a forged handle would
   * duplicate a live agent's name and make `resolveMention` ambiguous, so
   * `spawnTopLevel` strips it from anything a caller sends.
   */
  reclaim?: { handle: string; alias?: string };
  model?: Model<any>;
  /** Raw model spelling retained by RPC before resolving its Model object. */
  requestedModel?: string;
  maxTurns?: number;
  /** Per-dispatch context guard thresholds. */
  contextWarnPercent?: number;
  contextStopPercent?: number;
  /** Internal persisted state when reopening an evicted session. */
  contextGuardState?: ContextGuardState;
  /** Wall-clock ceiling for this run, in ms. Omitted = project default. */
  runDeadlineMs?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: EffectiveThinkingLevel;
  isBackground?: boolean;
  /**
   * Skip whichever pool's queue check applies to this spawn — start immediately
   * even if the configured concurrency limit would otherwise queue it. The slot
   * is still COUNTED once the run starts, so a bypassing spawn transiently
   * exceeds the limit rather than being invisible to it.
   *
   * Used by the scheduler, so a fired job can't be deferred past its trigger
   * window, and by the `/agents` agent-file generator, which has no way to
   * cancel a wait (see its call site).
   */
  bypassQueue?: boolean;
  /**
   * A caller is awaiting this record inline (`spawnAndWait`) — what
   * `maxConcurrentForeground` bounds. Set only by `spawnAndWait`; stripped from
   * caller-supplied options by `spawnTopLevel`, since a forged `blocking` would
   * defer a detached start behind a queue its caller cannot see or release.
   */
  blocking?: boolean;
  /**
   * The workflow run this child belongs to, when a workflow spawned it.
   *
   * Ownership, not decoration. A workflow's children are the workflow's — they
   * report through its card, its notification and its dialog, so they are
   * filtered out of every top-level surface exactly as nested children are, and
   * they take no `maxConcurrent` slot: the run has its own concurrency cap, and
   * counting them twice would let one workflow starve the whole session.
   */
  workflowId?: string;
  /**
   * Make the child report through a `StructuredOutput` tool built from this
   * compiled schema. Set only by the workflow host, for `agent({ schema })`.
   */
  structuredOutput?: CompiledSchema;
  /** Isolation mode — "worktree" creates a temp git worktree for the agent. */
  isolation?: IsolationMode;
  /**
   * Working directory for the agent (absolute path). Default: parent session
   * cwd. The agent's tools operate here, but .pi config (extensions, skills,
   * settings, memory) still loads from the parent session's project — the
   * target directory's `.pi` extensions never execute. With isolation:
   * "worktree", the worktree is created FROM this directory and the result
   * branch lands in that repo.
   */
  cwd?: string;
  /**
   * Last chance to look at an isolated agent's worktree, awaited immediately
   * before it is committed to a branch and removed.
   *
   * Exists because that removal happens inside the settle path, before
   * `spawnAndWait` resolves: by the time a caller has the finished record, the
   * directory the child actually wrote in is gone. Anything that must inspect
   * or verify that tree — a workflow `gate` is the motivating case — has to run
   * here or it silently inspects the main tree instead.
   *
   * Fires only on the normal settle path, and only when a worktree was created.
   * Not on the error path and not on the stop-during-copy guard: those are
   * already failing, and delaying cleanup there would leak a copy for no gain.
   * A rejection is swallowed — the hook can never keep the worktree alive.
   */
  onBeforeWorktreeCleanup?: (worktreePath: string) => Promise<void>;
  /** Resolved invocation snapshot captured for UI display. */
  invocation?: AgentInvocation;
  /** Parent abort signal — when aborted, the subagent is also stopped. */
  signal?: AbortSignal;
  /**
   * Called synchronously once the record is in the map and its promise is set,
   * before `onSessionCreated` fires — where callers attach the output file.
   *
   * Carried on the options rather than parked on the manager for the duration
   * of a spawn: with a foreground queue, `startAgent` can run at drain time,
   * long after any such field would have been restored, and the callback would
   * silently never fire (or fire into an unrelated caller's closure).
   */
  onSpawned?: (id: string) => void;
  /**
   * Called synchronously when the spawn is queued instead of started, with how
   * many entries in its own pool are ahead of it. The foreground UI uses it to
   * say so while it waits; nothing else needs it.
   */
  onQueued?: (id: string, ahead: number) => void;
  /** Called on tool start/end with activity info (for streaming progress to UI). */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /** Called when the agent session is created (for accessing session stats). */
  onSessionCreated?: (session: AgentSession) => void | Promise<void>;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called once per assistant message_end with that message's usage delta. */
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  /** Called when the session successfully compacts. */
  onCompaction?: (info: CompactionInfo) => void;
  /** Nesting depth: top-level subagent = 1. */
  depth?: number;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /** Config-discovery root inherited by nested launches when it differs from the working directory. */
  configCwd?: string;
  /** Root session id, inherited by nested launches so transcripts stay grouped. */
  rootSessionId?: string;
}

export interface ResumeOptions {
  work?: WorkBinding;
  invocationId?: string;
  toolCallId?: string;
  cwd?: string;
  /**
   * Run the resumed turn detached in the background: return immediately with
   * the record still "running" (or "queued" at the concurrency limit) and
   * notify on completion via onComplete, exactly like a background spawn.
   * Default (false/undefined) runs the resume inline and returns the settled
   * record — the historical behavior.
   */
  isBackground?: boolean;
  /** Per-dispatch context guard thresholds. Omitted values retain this session's thresholds. */
  contextWarnPercent?: number;
  contextStopPercent?: number;
  /** Wall-clock ceiling for this resumed run, in ms. Omitted = project default. */
  runDeadlineMs?: number;
  /** Called on tool start/end with activity info (for streaming progress to UI). */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the resumed response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /** Called at the end of each resumed agentic turn. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called once per assistant message_end with that message's usage delta. */
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  /** Called when the session successfully compacts. */
  onCompaction?: (info: CompactionInfo) => void;
  /**
   * Background resume only: called synchronously when the run actually starts —
   * immediately, or later from drainQueue. Callers wire per-run side effects
   * (output-file streaming) here rather than at the call site, so a resume that
   * is stopped while still queued never leaves a subscription behind: `abort()`
   * drops a queued record without reaching `settle()`, which is what would have
   * torn that subscription down.
   */
  onStarted?: () => void;
}

/** Best-effort ceiling on one child's shutdown handlers, so teardown can't strand a quit. */
const CHILD_SHUTDOWN_TIMEOUT_MS = 3_000;

/** Stamp a terminal boundary that never precedes the run boundary. */
function completeRecord(record: AgentRecord): void {
  record.completedAt = Math.max(record.completedAt ?? Date.now(), record.startedAt);
}

/**
 * Close the extension lifecycle `runAgent` opened with `bindExtensions`, then dispose.
 *
 * `AgentSession.dispose()` only calls `ExtensionRunner.invalidate()` — pi emits the event
 * itself in `AgentSessionRuntime.dispose()` beforehand, and this is the one place that binds
 * extensions onto a session without going through that path. Without the emit, everything an
 * extension armed in `session_start` leaks once per spawn, and its next tick throws
 * `assertActive()` from a bare timer callback — an uncaughtException that kills pi (#242).
 */
async function shutdownChildSession(session: AgentSession | undefined): Promise<boolean> {
  if (!session?.dispose) return session === undefined;
  try {
    const runner = session?.extensionRunner;
    // Optional all the way down: on a pi without the getter, or a stubbed session from a
    // partial `onSessionCreated`, skip the emit — the same degrade as before this fix.
    if (runner?.hasHandlers?.("session_shutdown")) {
      // Raced, not awaited outright. `emit` runs every handler serially with no timeout of
      // its own, and dispose() is reached from pi's own `session_shutdown` with the TUI
      // already torn down — one hung handler would leave a dead terminal.
      await Promise.race([
        runner.emit({ type: "session_shutdown", reason: "quit" }),
        new Promise<void>(resolve => setTimeout(resolve, CHILD_SHUTDOWN_TIMEOUT_MS).unref()),
      ]);
    }
  } catch { /* a partial session must degrade, not take the teardown down with it */ }
  // Always, even on timeout: disposal is what this function ultimately exists to do.
  try {
    session.dispose();
    return true;
  } catch { return false; }
}

/** How long a record whose result has been read is kept, purely to bound memory. */
const CONSUMED_RETENTION_MS = 10 * 60_000;

/**
 * How long a completed-but-uncollected result is kept. Sized to outlast a long
 * review batch, not to be permanent — an abandoned result is still evicted.
 */
const UNCONSUMED_RETENTION_MS = 60 * 60_000;

export class AgentManager {
  private agents = new Map<string, AgentRecord>();
  private cleanupInterval: ReturnType<typeof setInterval>;
  private onComplete?: OnAgentComplete;
  private onStart?: OnAgentStart;
  /**
   * The record changed in a way a later session must see if this process dies
   * before the run settles: it entered the queue, left it by being stopped
   * (which sends no completion), or its session exists and `record.sessionFile`
   * is known — after session creation for a spawn, at start for a resume,
   * which reuses its session, and when a foreground run that has its session is
   * handed to the background.
   */
  private onCheckpoint?: OnAgentStart;
  private onCompact?: OnAgentCompact;
  private onUsage?: OnAgentUsage;
  private maxConcurrent: number;
  private maxConcurrentForeground = DEFAULT_MAX_CONCURRENT_FOREGROUND;
  /** Base repos worktrees were created from — so dispose() can prune them all,
   *  not just the parent repo (caller-supplied cwd can target other repos). */
  private worktreeRepos = new Set<string>();
  private pi?: ExtensionAPI;
  private workFinalizations = new Map<string, Promise<void>>();
  private workLaunches = new Set<string>();
  private queuedWorkSignals = new Map<string, () => void>();
  /** A stopped record is not resumable until its asynchronous continuation settles. */
  private workRuns = new Map<AgentRecord, WorkRun>();
  private pendingWorkStarts = new WeakSet<AgentRecord>();
  private workProofs = new WeakMap<AgentRecord, {
    promptDelivered: boolean;
    modelTurnCount: number;
    toolUseCount: number;
    resultProduced: boolean;
    startupEffectsAbsent: boolean;
    fenced: boolean;
    settled: boolean;
  }>();

  private resetWorkProof(record: AgentRecord): void {
    this.workProofs.set(record, {
      promptDelivered: false,
      modelTurnCount: 0,
      toolUseCount: 0,
      resultProduced: false,
      // Unknown is non-authorizing until the runner observes a clean boundary.
      startupEffectsAbsent: false,
      // No child has been observed yet, so there is nothing actionable to fence.
      fenced: true,
      settled: false,
    });
  }

  private settleWorkProof(record: AgentRecord): void {
    const proof = this.workProofs.get(record);
    if (proof) proof.settled = true;
  }

  /** Observation seam for every manager-owned prompt/steer delivery path. */
  observeWorkPromptDelivery(record: AgentRecord): void {
    const proof = this.workProofs.get(record);
    if (proof) proof.promptDelivered = true;
  }

  private workObservationCallbacks(record: AgentRecord) {
    return {
      onPromptDelivered: () => this.observeWorkPromptDelivery(record),
      onModelAttemptStart: () => { const proof = this.workProofs.get(record); if (proof) proof.modelTurnCount++; },
      onToolDispatch: () => { const proof = this.workProofs.get(record); if (proof) proof.toolUseCount++; },
      onResultProduced: () => { const proof = this.workProofs.get(record); if (proof) proof.resultProduced = true; },
      onStartupEffectsObserved: (absent: boolean) => { const proof = this.workProofs.get(record); if (proof) proof.startupEffectsAbsent = absent; },
      onSessionFenced: (fenced: boolean) => { const proof = this.workProofs.get(record); if (proof) proof.fenced = fenced; },
    };
  }

  private async fenceWorkSession(record: AgentRecord, session: AgentSession | undefined): Promise<void> {
    const proof = this.workProofs.get(record);
    if (proof) proof.fenced = await shutdownChildSession(session);
    if (proof?.fenced && record.session === session) record.session = undefined;
  }

  private ownsWorkRun(record: AgentRecord, run: WorkRun | undefined): boolean {
    return !run || (this.workRuns.get(record)?.token === run.token
      && record.workLaunch === run.launch && record.abortController === run.controller);
  }

  private assertWorkRun(record: AgentRecord, run: WorkRun | undefined, active = true): void {
    if (!this.ownsWorkRun(record, run) || (active && (record.status !== "running"
      || (run?.controller ?? record.abortController)?.signal.aborted))) {
      throw new Error("Work run no longer owns this launch or was cancelled.");
    }
  }

  private watchQueuedWork(record: AgentRecord, signal?: AbortSignal): void {
    if (!record.workLaunch || !signal) return;
    if (signal.aborted) { this.abort(record.id); return; }
    const abort = () => this.abort(record.id);
    signal.addEventListener("abort", abort, { once: true });
    this.queuedWorkSignals.set(record.id, () => signal.removeEventListener("abort", abort));
  }

  private finalizeQueuedWork(record: AgentRecord): void {
    this.settleWorkProof(record);
    const run = this.workRuns.get(record);
    void this.finalizeWork(record, run).finally(() => {
      if (run && this.ownsWorkRun(record, run)) this.workRuns.delete(record);
    });
  }

  private detachQueuedWork(id: string): void {
    this.queuedWorkSignals.get(id)?.();
    this.queuedWorkSignals.delete(id);
  }

  private workSnapshot(record: AgentRecord): WorkSnapshot {
    const launch = structuredClone(record.workLaunch!);
    const observation = this.workProofs.get(record);
    const terminal = ["completed", "steered", "aborted", "stopped", "timeout", "error"].includes(record.status);
    const requiresFence = ["error", "aborted", "stopped", "timeout"].includes(record.status);
    // In-progress/v1 receipts remain diagnostic only. Error-like outcomes stay
    // v1 until disposal/fencing confirms the predecessor cannot act.
    if (!terminal || !observation?.settled || (requiresFence && !observation.fenced) || !launch.reservation) {
      return { version: 1, launch, status: record.status };
    }
    const proof: WorkTerminalProof = {
      schemaVersion: 2,
      reservationId: launch.reservation.reservationId,
      launchKey: launch.launchKey,
      childSessionId: launch.childSessionId ?? null,
      bound: launch.bound === true,
      promptDelivered: observation.promptDelivered,
      modelTurnCount: observation.modelTurnCount,
      toolUseCount: observation.toolUseCount,
      resultProduced: observation.resultProduced,
      terminalStatus: record.status as WorkTerminalProof["terminalStatus"],
      startupEffectsAbsent: observation.startupEffectsAbsent,
    };
    const recovery = launch.recovery;
    delete launch.recovery;
    return { version: 2, launch, proof, ...(recovery && { recovery }) };
  }

  private persistWork(record: AgentRecord): void {
    if (record.workLaunch) this.pi!.appendEntry("subagents:work-record", this.workSnapshot(record));
  }

  private terminalEnvelope(snapshot: WorkSnapshot): WorkSnapshot | (WorkSnapshotV2 & { terminalSnapshotDigest: string }) {
    if (snapshot.version !== 2) return snapshot;
    return { ...snapshot, terminalSnapshotDigest: workTerminalProofDigest(snapshot.proof) };
  }

  private appendWorkAck(envelope: WorkSnapshotV2 & { terminalSnapshotDigest: string }, recovery?: WorkRecovery): void {
    this.pi!.appendEntry("subagents:work-reconcile-ack", {
      version: WORK_RECONCILE_CHECKPOINT_VERSION,
      protocolVersion: 2,
      launchKey: envelope.launch.launchKey,
      snapshotDigest: envelope.terminalSnapshotDigest,
      bindingDigest: workBindingDigest(envelope.launch.work),
      ...(recovery && { recovery }),
    });
  }

  /** Terminal transport preserves allowlisted typed refusals; the legacy helper intentionally does not. */
  private requestWorkTerminal(action: "finalize" | "reconcile", payload: WorkSnapshot | (WorkSnapshotV2 & { terminalSnapshotDigest: string })): Promise<{ success: true; data: unknown } | { success: false; error: unknown }> {
    return requestWorkReply(this.pi!.events, action, payload);
  }

  private durableWorkAck(reply: unknown, envelope: WorkSnapshotV2 & { terminalSnapshotDigest: string }): { recovery?: WorkRecovery } | undefined {
    if (!reply || typeof reply !== "object" || Array.isArray(reply)) return undefined;
    const value = reply as Record<string, unknown>;
    if (value.status === "already_applied" && value.terminalSnapshotDigest === envelope.terminalSnapshotDigest) return {};
    try {
      const recovery = validateWorkRecovery(reply);
      if (recovery.expectedTerminalSnapshotDigest !== envelope.terminalSnapshotDigest
        || recovery.predecessorLaunchKey !== envelope.launch.launchKey
        || recovery.predecessorAssignmentId !== envelope.proof.reservationId) return undefined;
      return { recovery };
    } catch { return undefined; }
  }

  private typedWorkRefusal(reply: unknown): { code: string; action: string; retryable: boolean } | undefined {
    if (!reply || typeof reply !== "object" || Array.isArray(reply)) return undefined;
    const value = reply as Record<string, unknown>;
    if (value.status !== undefined && value.status !== "pending" && value.status !== "quarantined" && value.status !== "refused") return undefined;
    if (typeof value.code !== "string" || !/^[a-z][a-z0-9_]{0,127}$/.test(value.code)
      || typeof value.action !== "string" || !/^[a-z][a-z0-9_]{0,127}$/.test(value.action)
      || typeof value.retryable !== "boolean") return undefined;
    return { code: value.code, action: value.action, retryable: value.retryable };
  }

  private finalizeWork(record: AgentRecord, run = this.workRuns.get(record)): Promise<void> {
    if (record.status === "skipped") return Promise.resolve();
    if (!this.ownsWorkRun(record, run)) return Promise.resolve();
    const launch = run?.launch ?? record.workLaunch;
    if (!launch || !this.pi) return Promise.resolve();
    // Preserve late child identity even when an abort already sent the receipt.
    // Persistence failure must not suppress the live receipt; reconcile retries on reconnect.
    try { this.persistWork(record); } catch { /* adapter still receives the receipt */ }
    const previous = this.workFinalizations.get(launch.launchKey);
    if (previous) return previous;
    const envelope = this.terminalEnvelope(this.workSnapshot(record));
    const receipt = this.requestWorkTerminal("finalize", envelope).then(response => {
      if (response.success && envelope.version === 2 && "terminalSnapshotDigest" in envelope) {
        const ack = this.durableWorkAck(response.data, envelope);
        if (ack) this.appendWorkAck(envelope, ack.recovery);
      }
    }, () => {});
    this.workFinalizations.set(launch.launchKey, receipt);
    return receipt;
  }

  private async reconcileSnapshot(snapshot: WorkSnapshot, ledger: ReturnType<typeof foldWorkReconcileLedger>): Promise<void> {
    if (snapshot.version === 1 && snapshot.status === "skipped") return;
    const envelope = this.terminalEnvelope(snapshot);
    if (envelope.version !== 2 || !("terminalSnapshotDigest" in envelope)) {
      // V1 remains visible to old adapters for migration diagnostics only. It can
      // never create a durable ACK or recovery authority.
      try { await this.requestWorkTerminal("reconcile", envelope); } catch { /* diagnostic-only */ }
      return;
    }
    const bindingDigest = workBindingDigest(envelope.launch.work);
    const key = workReconcileCheckpointKey(2, envelope.launch.launchKey, envelope.terminalSnapshotDigest, bindingDigest);
    // Old checkpoints lacked binding identity: one authoritative revalidation
    // upgrades them. Changing or removing a selector cannot reuse that proof.
    if (ledger.acknowledged.has(key) || ledger.quarantined.has(key)) return;

    for (let attempt = 0; attempt < 3; attempt++) {
      let response: { success: true; data: unknown } | { success: false; error: unknown };
      try { response = await this.requestWorkTerminal("reconcile", envelope); }
      catch { return; } // Timeout is unknown; retry only after a fresh exact read/restart.
      const ack = response.success ? this.durableWorkAck(response.data, envelope) : undefined;
      if (ack) {
        this.appendWorkAck(envelope, ack.recovery);
        ledger.acknowledged.add(key);
        return;
      }
      const refusal = this.typedWorkRefusal(response.success ? response.data : response.error);
      if (!refusal) return;
      // Transport refusal is not a semantic verdict on this proof. Keep the
      // retained snapshot pending for a fresh exact read, without immediate retry.
      if (!response.success && ["deadline_exceeded", "indeterminate", "upgrade_required"].includes(refusal.code)) return;
      if (refusal.retryable) {
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 25 * (2 ** attempt)));
        continue;
      }
      const failureDigest = createHash("sha256").update(JSON.stringify([
        2, envelope.launch.launchKey, envelope.terminalSnapshotDigest, bindingDigest, refusal.code, refusal.action,
      ])).digest("hex");
      if (!ledger.diagnostics.has(failureDigest)) {
        this.pi!.appendEntry("subagents:work-reconcile-diagnostic", {
          version: WORK_RECONCILE_CHECKPOINT_VERSION,
          protocolVersion: 2,
          launchKey: envelope.launch.launchKey,
          snapshotDigest: envelope.terminalSnapshotDigest,
          bindingDigest,
          failureDigest,
          code: refusal.code,
          action: refusal.action,
        });
        ledger.diagnostics.add(failureDigest);
      }
      ledger.quarantined.set(key, failureDigest);
      return;
    }
  }

  async reconcileWork(pi: ExtensionAPI, branch: readonly unknown[]): Promise<void> {
    this.pi = pi;
    const retained = new Map(retainedWorkSnapshots(branch).map(snapshot => [snapshot.launch.launchKey, snapshot]));
    for (const key of retained.keys()) this.workLaunches.add(key);
    for (const record of this.agents.values()) {
      if (record.workLaunch) retained.set(record.workLaunch.launchKey, this.workSnapshot(record));
    }
    const ledger = foldWorkReconcileLedger(branch);
    const pending = [...retained.values()];
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const snapshot = pending[cursor++];
        await this.reconcileSnapshot(snapshot, ledger);
      }
    };
    const workers = Array.from({ length: Math.min(DEFAULT_MAX_CONCURRENT, pending.length) }, worker);
    for (const task of workers) await task;
  }

  private async reserveWork(record: AgentRecord, run = this.workRuns.get(record)): Promise<boolean> {
    this.assertWorkRun(record, run);
    const launch = run?.launch ?? record.workLaunch;
    if (!launch) return true;
    this.persistWork(record);
    const reservation = await requestWork(this.pi!.events, "reserve", launch);
    this.assertWorkRun(record, run, false);
    if (reservation && typeof reservation === "object" && "status" in reservation && reservation.status === "skipped") {
      const skipped = validateWorkSkipped(reservation, launch);
      this.assertWorkRun(record, run);
      record.status = "skipped";
      record.result = JSON.stringify(skipped);
      completeRecord(record);
      try { this.persistWork(record); } catch { /* Work already durably recorded this no-run decision. */ }
      return false;
    }
    launch.reservation = validateWorkReservation(reservation);
    this.persistWork(record);
    this.assertWorkRun(record, run);
    return true;
  }

  private async bindWork(record: AgentRecord, session: AgentSession, run = this.workRuns.get(record)): Promise<void> {
    this.assertWorkRun(record, run);
    const launch = run?.launch ?? record.workLaunch;
    if (!launch) return;
    const childSessionId = session.sessionManager.getSessionId();
    assertWorkString(childSessionId, "childSessionId", 512);
    launch.childSessionId = childSessionId;
    this.persistWork(record);
    if (!launch.reservation) throw new Error("Work launch has no reservation.");
    // Adapter enforcement boundary: bind must authorize this exact reservation,
    // Work identity, cwd and child session before extensions or prompts can run.
    // A successful transport reply alone is not authorization; the adapter must enforce it.
    await requestWork(this.pi!.events, "bind", launch);
    this.assertWorkRun(record, run);
    launch.bound = true;
    session.sessionManager.appendCustomEntry("work-bound-session", {
      schemaVersion: 1, childSessionId, caseHandle: launch.work.case,
      executionId: launch.work.execution, assignmentId: launch.reservation.reservationId,
      launchKey: launch.launchKey,
    });
    this.persistWork(record);
    if (record.pendingSteers?.length) {
      for (const message of record.pendingSteers) {
        this.assertWorkRun(record, run);
        this.observeWorkPromptDelivery(record);
        await session.steer(message);
      }
      this.assertWorkRun(record, run);
      record.pendingSteers = undefined;
    }
  }
  /** Idempotent cleanup shared by settlement and shutdown. */
  private worktreeCleanups = new Map<string, () => Promise<WorktreeCleanupResult>>();

  /**
   * Startup phases, keyed by agent id. `spawn()` still returns synchronously,
   * but an agent using worktree isolation is not running yet when it does —
   * copying the repo is an awaited git call. This is what `awaitStartup` hands
   * callers that must fail their tool call on a startup failure, and what
   * `waitForAll` waits on while a record is "running" with no `promise` yet.
   * Entries are dropped once the run is underway, and kept (rejected) after a
   * startup failure so a late `awaitStartup` still sees it.
   */
  private startups = new Map<string, Promise<void>>();

  /**
   * Every `record.promise` that has not settled yet. A settled promise stays on
   * its record, so this is what tells `isSettling` and `waitForSettled` a run is
   * over.
   */
  private unsettled = new Set<Promise<unknown>>();

  /**
   * Evicted agents that can still be reached by name, keyed by handle. Outlives
   * the 10-minute record cleanup — that timer exists to bound memory, not to
   * expire a conversation the user might still want — and is cleared alongside
   * completed records on session start/switch.
   */
  private tombstones = new Map<string, AgentTombstone>();

  /**
   * Agents waiting to start, tagged with the pool they wait on. One queue for
   * both pools: `drainQueue` picks the earliest entry whose own pool has room,
   * so neither can head-of-line-block the other, and every removal path
   * (`abort`, `abortAll`, `dispose`) stays a single filter.
   *
   * `release` wakes a caller blocked in `spawnAndWait`, and is fired once the
   * entry's `start` has SETTLED rather than at drain time: startup is async
   * now, so releasing earlier would wake the caller before `record.promise`
   * exists and it would read a still-starting agent as one that never ran.
   * Removing an entry from this array MUST release it — a queued record has no
   * promise to await, and pi has no tool-execution timeout to bail the caller
   * out.
   */
  private queue: { id: string; pool: Pool; start: () => Promise<void>; release: () => void }[] = [];
  private backgroundSlots = new Set<string>();
  private foregroundSlots = new Set<string>();

  private acquireBackgroundSlot(record: AgentRecord): void {
    if (occupiesPoolSlot(record)) this.chargePool(record, "background");
  }

  private releasePoolSlot(record: AgentRecord): boolean {
    const background = this.backgroundSlots.delete(record.id);
    const foreground = this.foregroundSlots.delete(record.id);
    record.chargedPool = undefined;
    return background || foreground;
  }

  constructor(
    onComplete?: OnAgentComplete,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    onStart?: OnAgentStart,
    onCompact?: OnAgentCompact,
    onUsage?: OnAgentUsage,
    private getReservedTypeNames?: () => string[],
    pi?: ExtensionAPI,
    onCheckpoint?: OnAgentStart,
  ) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.onCheckpoint = onCheckpoint;
    this.onCompact = onCompact;
    this.onUsage = onUsage;
    this.maxConcurrent = maxConcurrent;
    this.pi = pi;
    // Cleanup completed agents after 10 minutes (but keep sessions for resume)
    this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
    this.cleanupInterval.unref();
  }

  /** Update the max concurrent background agents limit. */
  setMaxConcurrent(n: number) {
    this.maxConcurrent = Math.max(1, n);
    // Start queued agents if the new limit allows
    this.drainQueue();
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  /** Update the max concurrent foreground (blocking) agents limit. 0 = unlimited. */
  setMaxConcurrentForeground(n: number) {
    // Floor 0, not 1: unlimited is a meaningful value here and the default.
    this.maxConcurrentForeground = Math.max(0, n);
    // Start queued agents if the new limit allows — including everything, when
    // the limit is cleared back to unlimited mid-run.
    this.drainQueue();
  }

  getMaxConcurrentForeground(): number {
    return this.maxConcurrentForeground;
  }

  /**
   * Which pool a spawn is charged to, or undefined for one that is charged to
   * neither (nested children, detached non-background spawns).
   *
   * Nothing here queues when the limit is unset — `poolHasRoom` reports an
   * unlimited pool as always having room, so that alone is what keeps the
   * default path identical. The `> 0` guard is belt and braces on top: it also
   * keeps the counter from churning and the settle path from calling a drain
   * that would find nothing to do. Both are unobservable, which is why no test
   * pins them; the observable half — that the default start stays synchronous —
   * is pinned in `test/foreground-concurrency.test.ts`.
   */
  private poolFor(record: AgentRecord): Pool | undefined {
    if (occupiesPoolSlot(record)) return "background";
    if (this.maxConcurrentForeground > 0 && occupiesForegroundSlot(record)) return "foreground";
    return undefined;
  }

  private poolHasRoom(pool: Pool): boolean {
    return pool === "background"
      ? this.backgroundSlots.size < this.maxConcurrent
      : this.maxConcurrentForeground === 0 || this.foregroundSlots.size < this.maxConcurrentForeground;
  }

  /**
   * Spawn an agent and return its ID immediately (for background use).
   * If the concurrency limit is reached, the agent is queued. Worktree startup
   * is asynchronous; awaitStartup(id) surfaces startup failures to the caller.
   */
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
  ): string {
    // Validate before the queue branch — a queued spawn should fail at the
    // call, not minutes later at drain. Throw (not warn): programmatic callers
    // can fix and retry; the RPC layer converts throws into error envelopes.
    assertValidSpawnCwd(options.cwd);
    const work = validateWorkBinding(options.work);
    const recovery = options.recovery === undefined ? undefined : validateWorkRecovery(options.recovery);
    if (recovery && !work) throw new Error("Work recovery requires a Work binding.");
    if (work && (options.isolation === "worktree" || getAgentConfig(type)?.isolation === "worktree")) {
      throw new Error("Work binding cannot be combined with Agent worktree isolation.");
    }
    if (work) {
      assertWorkString(type, "agentType", 128);
      assertWorkString(options.description, "description", 1024);
      if (options.name !== undefined) assertWorkString(options.name, "agentName", 64);
    }
    // Snapshot caller-owned data before queued/asynchronous startup.
    options = { ...options, work, recovery };

    const id = randomUUID().slice(0, 17);
    const abortController = new AbortController();
    const taken = this.takenHandles();
    let handle: string | undefined;
    let alias: string | undefined;
    if (isTopLevelAgent(options)) {
      if (options.reclaim) {
        // Resuming reclaims the conversation's existing names exactly.
        handle = options.reclaim.handle;
        alias = options.reclaim.alias;
      } else {
        handle = assignHandle(handleBase(type), taken);
        if (options.name !== undefined) {
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(options.name)) {
            throw new Error("Agent name must use 1-64 letters, digits, underscores, or hyphens.");
          }
          const requested = handleBase(options.name);
          if (isReservedHandle(requested)) {
            throw new Error(`Agent name "${options.name}" is reserved.`);
          }
          const ownTypeHandle = handleBase(type);
          const reservedForOtherType = (this.getReservedTypeNames?.() ?? [])
            .some((name) => handleBase(name) === requested && handleBase(name) !== ownTypeHandle);
          if (reservedForOtherType) {
            throw new Error(`Agent name "${options.name}" is reserved for agent type "${requested}".`);
          }
          if (requested !== handle) {
            if (taken.has(requested)) {
              throw new Error(`Agent name "${options.name}" is already in use. Choose another name or resume that agent.`);
            }
            alias = requested;
          }
        }
      }
    }
    const startedAt = Date.now();
    const config = getAgentConfig(type);
    if (!options.model && !config?.model && !options.resumeSessionFile) {
      const choice = chooseUnpinnedHelper({
        registry: ctx.modelRegistry,
        parent: ctx.model,
        parentThinking: ctx.thinkingLevel,
        cwd: options.configCwd ?? ctx.cwd,
        now: Date.now(),
      });
      if (choice?.kind === "refused") throw new Error(UNPINNED_HELPER_REFUSAL);
      if (choice?.kind === "selected") {
        options = {
          ...options,
          model: choice.model,
          ...(options.thinkingLevel == null && !config?.thinking
            ? { thinkingLevel: choice.thinking }
            : {}),
        };
      }
    }
    const resolvedConfigModel = !options.model && config?.model && ctx.modelRegistry
      ? resolveModel(config.model, ctx.modelRegistry)
      : undefined;
    // An agent-file pin outranks the parent model when the session is created.
    // Resolve that pin for queued/pre-session display; if it cannot be resolved,
    // omit the prediction rather than briefly reporting a mismatch that may not
    // exist once Pi establishes the actual session.
    const predictedModel = options.model
      ?? (typeof resolvedConfigModel === "string" ? undefined : resolvedConfigModel)
      ?? (config?.model ? undefined : ctx.model);
    const requestedModel = options.requestedModel
      ?? (options.model ? describeModel(options.model).modelId : config?.model)
      ?? (ctx.model ? describeModel(ctx.model).modelId : undefined);
    const thinking = options.thinkingLevel ?? config?.thinking ?? ctx.thinkingLevel;
    const invocation: AgentInvocation = {
      ...options.invocation,
      ...(predictedModel ? describeModel(predictedModel) : {}),
      // A missing resolved level is not a level. Writing it here erased the
      // caller's request, so the session write-back then stored the clamp.
      ...(thinking !== undefined ? { thinking } : {}),
    };
    if (invocation.requestedModel === undefined && requestedModel) {
      Object.assign(invocation, ctx.modelRegistry
        ? describeRequestedModel(requestedModel, ctx.modelRegistry)
        : { requestedModel, requestedModelId: requestedModel });
    }
    invocation.requestedThinking ??= thinking;
    const contextThresholds = resolveContextThresholds(
      { warn: options.contextWarnPercent, stop: options.contextStopPercent },
      options.contextGuardState && { warn: options.contextGuardState.warnPercent, stop: options.contextGuardState.stopPercent },
      undefined,
    );
    const record: AgentRecord = {
      id,
      type,
      work,
      toolCallId: options.toolCallId,
      // Nested children are filtered out of every top-level surface, so no
      // handle: nothing can address them and they must not consume a name a
      // top-level sibling could otherwise take.
      handle,
      description: options.description,
      alias,
      status: options.isBackground ? "queued" : "running",
      toolUses: 0,
      startedAt,
      lastProgressAt: startedAt,
      abortController,
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      ownUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      compactionCount: 0,
      contextGuard: options.contextGuardState ?? { warnPercent: contextThresholds.warn, stopPercent: contextThresholds.stop, warned: false, peakPercent: null, stopped: false },
      // Raw tri-state (not coerced to a boolean): true = background, false =
      // foreground (has an inline tool-result surface), undefined = caller never
      // declared it (e.g. a cross-extension RPC spawn). The widget's background-
      // only filter excludes only explicit `false`, so undefined agents — which
      // have no inline surface — stay visible instead of vanishing.
      isBackground: options.isBackground,
      blocking: options.blocking,
      invocation,
      depth: options.depth ?? 1,
      parentAgentId: options.parentAgentId,
      workflowId: options.workflowId,
      maxSubagentDepth: options.maxSubagentDepth,
      rootSessionId: options.rootSessionId,
    };
    if (work) {
      const parentSessionId = ctx.sessionManager?.getSessionId?.();
      const invocationId = options.toolCallId ?? options.invocationId;
      assertWorkString(invocationId, "invocationId (required for work)", 512);
      assertWorkString(parentSessionId, "parentSessionId", 512);
      assertWorkString(options.cwd ?? ctx.cwd, "cwd", 4096);
      record.workLaunch = {
        launchKey: workLaunchKey(parentSessionId, invocationId), parentSessionId, invocationId,
        agentId: id, agentType: type, ...(options.name !== undefined && { agentName: options.name }), description: options.description,
        cwd: options.cwd ?? ctx.cwd, work, bound: false, ...(recovery !== undefined && { recovery }),
      };
      this.resetWorkProof(record);
      if (this.workLaunches.has(record.workLaunch.launchKey)) {
        throw new Error("Work invocation already launched; reconcile or retrieve its existing record.");
      }
    }
    this.agents.set(id, record);
    this.pi = pi;
    try { this.persistWork(record); } catch (err) { this.agents.delete(id); throw err; }
    if (record.workLaunch) this.workLaunches.add(record.workLaunch.launchKey);

    const args: SpawnArgs = { pi, ctx, type, prompt, options };

    // Warn on the EFFECTIVE model, not just an explicit override: a spawn that
    // omits `model` inherits the parent's, so an inherited AWS model must warn
    // too. Every AWS launch is visibly flagged before it runs.
    const effectiveModel = options.model ?? ctx.model;
    if (effectiveModel && AWS_MODEL_PROVIDERS.has(effectiveModel.provider?.toLowerCase())) {
      ctx.ui?.notify(
        `Using AWS model ${effectiveModel.provider}/${effectiveModel.id}; this may incur AWS charges.`,
        "warning",
      );
    }

    const pool = this.poolFor(record);
    if (pool !== undefined && !options.bypassQueue && !this.poolHasRoom(pool)) {
      // Queue it — started when a running agent in the same pool completes.
      // Idempotent for background (already "queued"); the flip that matters is
      // a blocking foreground spawn, optimistically marked "running" above.
      record.status = "queued";
      // A queued record never reaches startAgent's signal wiring, so arm the
      // parent abort here or Esc could not release the position.
      if (!this.armQueuedAbort(id, options.signal)) return id;
      let release!: () => void;
      record.startGate = new Promise<void>(resolve => { release = resolve; });
      this.queue.push({
        id,
        pool,
        start: () => this.launch(id, record, args, pool),
        release: () => release(),
      });
      this.onCheckpoint?.(record);
      options.onQueued?.(id, this.queue.filter(e => e.pool === pool).length - 1);
      return id;
    }

    this.launch(id, record, args, undefined);
    return id;
  }

  /**
   * Wire a parent abort signal for a record that is about to be QUEUED.
   * `startAgent` does this for running agents, and a queued record never gets
   * there, so without this Esc could not release a queue position.
   *
   * Returns false when the signal is ALREADY aborted, in which case the record
   * is stopped here and must not be enqueued: `addEventListener` never fires on
   * an aborted signal, so a `spawnAndWait` on it would wait forever — pi has no
   * tool-execution timeout to bail it out.
   *
   * The listener is removable (`record.detachParentAbort`): `startAgent`
   * replaces it with its own, and `sendToBackground` must be able to take it
   * off, or the caller that armed it could stop a run it no longer owns.
   */
  private armQueuedAbort(id: string, signal?: AbortSignal): boolean {
    if (signal === undefined) return true;
    if (signal.aborted) {
      const record = this.agents.get(id);
      if (record) {
        record.status = "stopped";
        completeRecord(record);
        this.finalizeQueuedWork(record);
      }
      return false;
    }
    const record = this.agents.get(id);
    if (record) this.armParentAbort(record, signal);
    return true;
  }

  /**
   * Stop `record` when its caller's `signal` aborts, replacing any listener an
   * earlier stage armed — at most one is live per record, so one call to
   * `detachParentAbort` cuts the run loose from its caller.
   */
  private armParentAbort(record: AgentRecord, signal: AbortSignal | undefined): void {
    this.detachParentAbort(record);
    if (signal === undefined) return;
    const onParentAbort = () => this.abort(record.id);
    signal.addEventListener("abort", onParentAbort, { once: true });
    record.detachParentAbort = () => signal.removeEventListener("abort", onParentAbort);
  }

  private detachParentAbort(record: AgentRecord): void {
    record.detachParentAbort?.();
    record.detachParentAbort = undefined;
  }

  /** Add `delta` to the running count of `pool`; no pool, no count. */
  private chargePool(record: AgentRecord, pool: Pool | undefined): void {
    this.releasePoolSlot(record);
    record.chargedPool = pool;
    if (pool === "background") this.backgroundSlots.add(record.id);
    else if (pool === "foreground") this.foregroundSlots.add(record.id);
  }
  /** Register startup before returning the ID; drain-time errors stay on the record. */
  private launch(id: string, record: AgentRecord, args: SpawnArgs, queued: Pool | undefined): Promise<void> {
    if (record.workLaunch) this.pendingWorkStarts.add(record);
    const startup = this.startAgent(id, record, args).then(
      () => { this.startups.delete(id); },
      async (err) => {
        this.startups.delete(id);
        this.releasePoolSlot(record);
        const message = err instanceof Error ? err.message : String(err);
        if (record.workLaunch && record.promise) {
          await record.promise;
          this.drainQueue();
          throw err;
        }
        if (record.status === "stopped") {
          // Cancellation during asynchronous startup is terminal too. Keep the
          // stopped record (and any retained worktree result) while rejecting
          // every waiter instead of reporting a successful spawn with no run.
          record.error = message;
          record.failureKind = classifyRunFailure(message);
          completeRecord(record);
          try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
        } else if (queued !== undefined || record.workLaunch) {
          if (queued === "foreground") record.resultConsumed = true;
          record.status = "error";
          record.error = message;
          record.failureKind = classifyRunFailure(record.error);
          completeRecord(record);
          try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
        } else {
          this.agents.delete(id);
        }
        this.settleWorkProof(record);
        await this.finalizeWork(record);
        this.pendingWorkStarts.delete(record);
        this.drainQueue();
        throw err;
      },
    );
    this.startups.set(id, startup);
    return startup.catch(() => {});
  }

  /** Await in the same tick as spawn: failures replace its former synchronous throw. */
  awaitStartup(id: string): Promise<void> {
    return this.startups.get(id) ?? Promise.resolve();
  }

  /** Actually start an agent (called immediately or from queue drain). */
  private async startAgent(id: string, record: AgentRecord, { pi, ctx, type, prompt, options }: SpawnArgs) {
    // Re-validate a caller-supplied cwd: queued spawns can start minutes after
    // spawn()'s check, and the directory may be gone by then (TOCTOU). Same
    // curated errors; drainQueue parks a throw on the record as an error.
    assertValidSpawnCwd(options.cwd);
    // Single resolution point for the caller-supplied cwd — the worktree base
    // repo and both cleanup calls below MUST agree on this value forever.
    const customCwd = options.cwd ?? undefined; // null (RPC "unset") → undefined
    const baseCwd = customCwd ?? ctx.cwd;

    record.status = "running";
    record.startedAt = Date.now();
    record.lastProgressAt = record.startedAt;
    record.startGate = undefined;
    this.chargePool(record, this.poolFor(record));
    this.detachQueuedWork(id);
    if (options.signal?.aborted) this.abort(id);
    else this.armParentAbort(record, options.signal);
    const detach = () => this.detachParentAbort(record);
    // The project switch is enforced here as well as at the tool boundary
    // because cross-extension RPC forwards its options unvalidated — a schema
    // that omits the field can't stop a caller that never saw the schema.
    // The agent file's `isolation:` is resolved here too, not by each caller:
    // mentions pass none, and RPC forwards only its caller's value. Workflow
    // children are the exception, as in Claude Code, whose workflow agent()
    // reads only the script's option and ignores the definition's.
    const isolation = options.workflowId !== undefined
      ? options.isolation
      : getAgentConfig(type)?.isolation ?? options.isolation;
    let worktreeCwd: string | undefined;
    let cleanupCopy: (() => Promise<WorktreeCleanupResult>) | undefined;
    let preservationFailure: string | undefined;
    try {
      if (record.workLaunch && !await this.reserveWork(record)) {
        detach();
        this.releasePoolSlot(record);
        record.promise = Promise.resolve(record.result ?? "");
        if (!options.isBackground) record.resultConsumed = true;
        try { this.onComplete?.(record); } catch { /* Skip reporting cannot block the queue. */ }
        this.pendingWorkStarts.delete(record);
        this.drainQueue();
        return;
      }
      if (record.status === "running" && isolation === "worktree" && isWorktreeIsolationEnabled()) {
        const wt = await createWorktree(pi, baseCwd, id);
        if (!wt) {
          throw new Error(
            'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
            'Initialize git and commit at least once, or omit `isolation`.',
          );
        }
        record.worktree = wt;
        record.invocation ??= {};
        record.invocation.isolation = "worktree";
        let cleanup: Promise<WorktreeCleanupResult> | undefined;
        cleanupCopy = () => {
          cleanup ??= cleanupWorktree(pi, baseCwd, wt, options.description)
            .finally(() => { this.worktreeCleanups.delete(id); });
          return cleanup;
        };
        this.worktreeCleanups.set(id, cleanupCopy);
        // Defense in depth: even a malformed or future createWorktree result
        // cannot steer the child outside the isolated copy.
        if (!isContainedWorkPath(wt.path, wt.workPath)) {
          throw new Error(`Worktree working directory escapes the isolated copy: ${wt.workPath}`);
        }
        // workPath preserves subdirectory scoping for caller-supplied cwds: a
        // cwd deep in a monorepo maps to the same subdir inside the copy, not
        // the copied repo's root. Plain worktree spawns keep the historical
        // behavior (agent at the copy's root) — moving them to workPath would
        // also move .pi config discovery when the parent session sits in a repo
        // subdirectory, silently dropping extensions/skills.
        worktreeCwd = customCwd !== undefined ? wt.workPath : wt.path;
        this.worktreeRepos.add(baseCwd);
      }

      // A stop may have landed while Git was copying. Never launch a child after
      // that stop; retain the slot until its new worktree is fully removed.
      if (record.status !== "running") {
        if (record.worktree) {
          record.worktreeResult = await cleanupCopy!();
        }
        detach();
        const retained = record.worktreeResult?.error
          ? ` Worktree output was not preserved: ${record.worktreeResult.error}. Recover it at \`${record.worktreeResult.path ?? record.worktree?.path}\`.`
          : "";
        throw new Error(`Agent startup cancelled before the child was launched.${retained}`);
      }

      this.onStart?.(record);

      let boundReady: (() => void) | undefined;
      let bindingFailed: ((error: unknown) => void) | undefined;
      const binding = record.workLaunch ? new Promise<void>((resolve, reject) => { boundReady = resolve; bindingFailed = reject; }) : undefined;
      const promise = runAgent(ctx, type, prompt, {
        bindBeforeExtensions: !!record.workLaunch,
        pi,
        agentId: id,
        model: options.model,
        maxTurns: options.maxTurns,
        contextWarnPercent: options.contextWarnPercent ?? record.contextGuard?.warnPercent,
        contextStopPercent: options.contextStopPercent ?? record.contextGuard?.stopPercent,
        contextGuardState: record.contextGuard,
        onContextGuardChange: (state) => { record.contextGuard = { ...state }; },
        runDeadlineMs: options.runDeadlineMs,
        isolated: options.isolated,
        inheritContext: options.inheritContext,
        thinkingLevel: options.thinkingLevel,
        tools: options.tools,
        skills: options.skills,
        extensions: options.extensions,
        structuredOutput: options.structuredOutput,
        workflow: options.workflowId !== undefined,
        resumeSessionFile: options.resumeSessionFile,
        nested: options.parentAgentId !== undefined,
        // Worktree wins for the working dir (the agent must run in the copy —
        // which, with a custom cwd, was created from that target). Config stays
        // with the parent project when a caller-supplied cwd is in play; it must
        // stay undefined otherwise so plain worktree runs keep resolving config
        // (incl. relative extension paths and memory) inside the worktree copy.
        cwd: worktreeCwd ?? customCwd,
        // Set iff a worktree was created (see above) — names the directory the
        // copy came from, so the prompt can tell the agent not to work there.
        worktreeBase: worktreeCwd ? baseCwd : undefined,
        configCwd: options.configCwd ?? (customCwd !== undefined ? ctx.cwd : undefined),
        signal: record.abortController!.signal,
        ...this.workObservationCallbacks(record),
        onToolActivity: (activity) => {
          record.lastProgressAt = Date.now();
          if (activity.type === "end") record.toolUses++;
          options.onToolActivity?.(activity);
        },
        onTurnEnd: (turnCount) => {
          record.lastProgressAt = Date.now();
          options.onTurnEnd?.(turnCount);
        },
        onTextDelta: (delta, fullText) => {
          record.lastProgressAt = Date.now();
          options.onTextDelta?.(delta, fullText);
        },
        onAssistantUsage: (usage) => {
          record.lastProgressAt = Date.now();
          addUsage(record.lifetimeUsage, usage);
          if (record.ownUsage) addUsage(record.ownUsage, usage);
          this.onUsage?.(record, usage);
          options.onAssistantUsage?.(usage);
        },
        onCompaction: (info) => {
          record.lastProgressAt = Date.now();
          record.compactionCount++;
          this.onCompact?.(record, info);
          options.onCompaction?.(info);
        },
        nestedRuntime: {
          manager: this,
          parentAgentId: id,
          depth: record.depth ?? 1,
          maxSubagentDepth: record.maxSubagentDepth,
        },
        onSessionCreated: async (session) => {
          const proof = this.workProofs.get(record);
          if (proof) proof.fenced = false;
          if (record.workLaunch) await this.bindWork(record, session);
          record.session = session;
          // Capture now, while the session object exists: after eviction this
          // path is the only thing that can reopen the conversation, and an
          // in-memory session reports undefined, which correctly means
          // "nothing to come back to".
          // Optional chaining, not defensiveness for its own sake: this is the
          // only field read off the session at creation, so an older pi or a
          // stubbed session must degrade to "not resumable" rather than throw
          // and take the whole spawn down with it.
          record.sessionFile = session.sessionManager?.getSessionFile?.();
          syncEffectiveInvocation(record, session);
          // Flush any steers that arrived before the session was ready
          if (record.pendingSteers?.length) {
            for (const msg of record.pendingSteers) {
              this.observeWorkPromptDelivery(record);
              session.steer(msg).catch(() => {});
            }
            record.pendingSteers = undefined;
          }
          await options.onSessionCreated?.(session);
          boundReady?.();
        },
      })
        .then(async ({ responseText, session, aborted, timedOut, contextAborted, contextSteered, steered, failure, structuredJson, structuredRetried }) => {
          syncEffectiveInvocation(record, session);
          record.result = responseText;
          record.structuredJson = structuredJson;
          record.structuredRetried = structuredRetried;
          record.session = session;
          if (timedOut) await this.fenceWorkSession(record, session);
          // Final flush of streaming output file
          if (record.outputCleanup) {
            try { record.outputCleanup(); } catch { /* ignore */ }
            record.outputCleanup = undefined;
          }

          // Clean up worktree if used
          if (record.worktree) {
            if (record.status !== "stopped" && !timedOut && !contextAborted && !aborted && !failure && options.onBeforeWorktreeCleanup) {
              record.status = steered || contextSteered ? "steered" : "completed";
              try { await options.onBeforeWorktreeCleanup(record.worktree.path); } catch {}
            }
            const wtResult = await cleanupCopy!();
            record.worktreeResult = wtResult;
            if (wtResult.error) {
              preservationFailure = `Worktree output was not preserved: ${wtResult.error}. Recover it at \`${wtResult.path ?? record.worktree.path}\`.`;
              record.result = (record.result ?? "") + `\n\n---\n${preservationFailure}`;
            } else if (wtResult.hasChanges && wtResult.branch) {
              // With a caller-supplied cwd the branch lives in THAT repo, not the
              // parent session's — say so, or the orchestrator merges in the wrong repo.
              const repoNote = customCwd !== undefined ? ` in \`${baseCwd}\`` : "";
              record.result = (record.result ?? "") +
                `\n\n---\nChanges saved to branch \`${wtResult.branch}\`${repoNote}. Merge with: \`git merge ${wtResult.branch}\`${customCwd !== undefined ? ` (run in \`${baseCwd}\`)` : ""}`;
            }
          }

          // Don't overwrite status if externally stopped via abort()
          if (record.status !== "stopped") {
            // Precedence: the wall clock outranks the turn budget — a deadline
            // abort can let graceTurns elapse on its way out, and "ran out of
            // time" is both the true cause and the actionable one. Then a hard
            // abort keeps "aborted"; then a failed final turn (provider error
            // that pi resolved instead of rejecting, #144) is an honest "error"
            // — not a completion with an empty or stale result.
            if (timedOut) {
              record.status = "timeout";
              record.stopReason = "timeout";
            } else if (contextAborted) {
              record.status = "aborted";
              record.contextAborted = true;
            } else if (aborted) {
              record.status = "aborted";
            } else if (failure) {
              record.status = "error";
              record.error = failure;
              record.failureKind = classifyRunFailure(failure);
            } else if (preservationFailure) {
              record.status = "error";
              record.error = preservationFailure;
              record.failureKind = classifyRunFailure(preservationFailure);
            } else {
              record.status = steered || contextSteered ? "steered" : "completed";
              record.contextSteered = contextSteered || undefined;
            }
          }
          if (!timedOut && record.status === "error") {
            await this.fenceWorkSession(record, session);
          } else if (["aborted", "stopped"].includes(record.status)) {
            await this.fenceWorkSession(record, session);
          }
          completeRecord(record);
          this.settleWorkProof(record);
          await this.finalizeWork(record);
          detach();

          this.abortOwnedChildren(id);

          // Fire onComplete for foreground agents too — lifecycle symmetry.
          // Mark resultConsumed so the callback skips notifications (result returned inline).
          this.settleRun(record, true);
          return responseText;
        })
        .catch(async (err) => {
          bindingFailed?.(err);
          if (record.session) syncEffectiveInvocation(record, record.session);
          // Final flush of streaming output file on error
          if (record.outputCleanup) {
            try { record.outputCleanup(); } catch { /* ignore */ }
            record.outputCleanup = undefined;
          }

          // Best-effort worktree cleanup on error
          if (record.worktree) {
            try {
              const wtResult = await cleanupCopy!();
              record.worktreeResult = wtResult;
              if (wtResult.error) {
                preservationFailure = `Worktree output was not preserved: ${wtResult.error}. Recover it at \`${wtResult.path ?? record.worktree.path}\`.`;
              }
            } catch { /* ignore cleanup errors */ }
          }

          // Don't overwrite status if externally stopped via abort()
          if (record.status !== "stopped") {
            record.status = "error";
          }
          const runError = err instanceof Error ? err.message : String(err);
          record.error = preservationFailure ? `${runError} ${preservationFailure}` : runError;
          record.failureKind = classifyRunFailure(record.error);
          if (record.session) await this.fenceWorkSession(record, record.session);
          completeRecord(record);
          this.settleWorkProof(record);
          await this.finalizeWork(record);

          detach();

          this.abortOwnedChildren(id);

          // Fire onComplete for foreground agents too — lifecycle symmetry.
          // Mark resultConsumed so the callback skips notifications (result returned inline).
          this.settleRun(record, false);
          return "";
        });

      // Tracked so `isSettling` / `waitForSettled` (stop settles, #443) can see the run.
      this.trackRun(record, promise.finally(() => this.pendingWorkStarts.delete(record)));

      // Notify caller that spawn is complete (record is in the map, promise is set).
      // Called synchronously — onSessionCreated fires asynchronously inside runAgent.
      // Used by spawnAndWait to let the caller set up output files before streaming starts.
      options.onSpawned?.(id);
      if (binding) await binding;
    } catch (err) {
      detach();
      // Synchronous runner/callback failures after creation still own a copy.
      if (record.worktree && !record.promise) {
        record.worktreeResult = await cleanupCopy!();
      }
      throw err;
    }
  }

  /**
   * The shared tail of both settle paths: release whatever pool slot the run
   * held, notify, and let the queue drain into the freed slot.
   *
   * The decrement lives HERE and nowhere else. `abort()` on a running record
   * only fires its controller and leaves the run to settle normally, so
   * decrementing there too would double-free — permanently lifting the limit.
   *
   * Foreground agents fire `onComplete` for lifecycle symmetry, with
   * `resultConsumed` set so the callback skips notifications the inline result
   * already delivered.
   *
   * @param guardCallback swallow a throwing `onComplete` (the success path does;
   *   the error path historically did not, and keeps not doing so).
   *
   * Releases `record.chargedPool` — the pool the run was charged to at start
   * (or moved to by `sendToBackground`), never a recomputed one, so a mid-run
   * change to `maxConcurrentForeground` can't make the release disagree with
   * the acquire.
   */
  private settleRun(record: AgentRecord, guardCallback: boolean): void {
    if (!record.isBackground) record.resultConsumed = true;
    // Nobody waits on a settled run; a later foreground resume must not look
    // like a spawn `sendToBackground` could hand off.
    record.blocking = false;
    const pool = record.chargedPool;
    this.releasePoolSlot(record);

    if (guardCallback) {
      try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
    } else {
      this.onComplete?.(record);
    }

    // The isBackground half reproduces the pre-pool condition exactly — a
    // background settle has always drained, even for a nested child that held
    // no slot — so that path is unchanged whether or not the foreground pool is
    // on. The `pool` half only adds the drain a freed FOREGROUND slot needs.
    // A drain with nothing freed is a no-op anyway, but "no-op" is a claim
    // about reachability, and matching the old condition needs no such claim.
    if (record.isBackground || pool !== undefined) this.drainQueue();
  }

  /**
   * Stop the nested children a settled parent owns. Only their owner can read
   * their results, so a child outliving its parent would burn tokens with no
   * way to reach it. A parent that finishes normally has already waited for its
   * children (the runner drains them), so this catches the paths that cut the
   * drain short: a stop, an error, the turn limit. Grandchildren are covered
   * transitively — each abort lands in that child's own settle path.
   */
  private abortOwnedChildren(parentId: string): void {
    for (const [id, record] of this.agents) {
      if (record.parentAgentId === parentId) this.abort(id, "parent");
    }
  }

  /**
   * What a child's run is still waiting on: its worktree startup, or the run
   * itself. Nested children hold no pool slot, so they never queue. A stopped
   * child stays pending until its run ends, so its result is final when it is
   * read. Empty once it has settled.
   */
  private pendingRun(record: AgentRecord): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    const startup = this.startups.get(record.id);
    if (startup) pending.push(startup);
    // A foreground resume's promise is not tracked in `unsettled`; its status is.
    if (record.promise && (record.status === "running" || this.unsettled.has(record.promise))) {
      pending.push(record.promise);
    }
    return pending;
  }

  /** The nested children `parentId` owns whose runs have settled. */
  settledChildren(parentId: string): AgentRecord[] {
    return [...this.agents.values()].filter(r => r.parentAgentId === parentId && this.pendingRun(r).length === 0);
  }

  /**
   * Wait until one of `parentId`'s still-running children settles, or finishes
   * starting up. False at once when none is pending, so a caller can loop on it
   * until its children are all done.
   */
  async waitForChild(parentId: string): Promise<boolean> {
    const pending = [...this.agents.values()]
      .filter(r => r.parentAgentId === parentId)
      .flatMap(r => this.pendingRun(r));
    if (pending.length === 0) return false;
    await Promise.race(pending.map(p => p.then(() => {}, () => {})));
    return true;
  }

  /**
   * Start queued agents up to each pool's concurrency limit.
   *
   * `findIndex` on the entry's OWN pool rather than `shift`: with one queue
   * serving two independent limits, a saturated foreground pool at the head
   * would otherwise stall every background agent behind it. Taking the earliest
   * eligible entry keeps FIFO within each pool, which is what callers see.
   */
  private drainQueue() {
    for (;;) {
      const i = this.queue.findIndex(e => this.poolHasRoom(e.pool));
      if (i === -1) return;
      const [next] = this.queue.splice(i, 1);
      this.detachQueuedWork(next.id);
      const record = this.agents.get(next.id);
      // Stale entries (aborted while queued) are not started — but are still
      // released, since nothing else will.
      if (!record || record.status !== "queued") { next.release(); continue; }
      // Detached, and never rejects: a late failure (e.g. strict worktree
      // isolation) lands on the record inside `launch`, exactly as the
      // synchronous throw did here before, and draining continues either way.
      //
      // The release waits for that startup to SETTLE rather than firing here.
      // Startup is async now, so a release at drain time would wake a blocked
      // `spawnAndWait` while `record.promise` was still undefined, and it would
      // read a perfectly healthy agent as one that never ran.
      void next.start().then(() => next.release(), () => next.release());
    }
  }

  /**
   * Remove queued entries and wake anyone blocked on them. The single point
   * that enforces "leaving the queue releases the waiter" — a missed release is
   * an unbounded hang, not a failed call.
   */
  private dequeue(pred: (entry: { id: string; pool: Pool }) => boolean): void {
    const kept: typeof this.queue = [];
    for (const entry of this.queue) {
      if (pred(entry)) entry.release();
      else kept.push(entry);
    }
    this.queue = kept;
  }

  /**
   * Spawn an agent and wait for completion (foreground use).
   * Charged to the foreground pool (`maxConcurrentForeground`), which is
   * unlimited by default; never to the background one.
   * Returns { id, record } so callers can access the agent ID.
   *
   * @param onSpawned - Called once the run promise is installed, before onSessionCreated.
   *   With isolation this follows the awaited copy. Use it to wire record.outputFile.
   */
  async spawnAndWait(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: Omit<SpawnOptions, "isBackground">,
    onSpawned?: (id: string) => void,
  ): Promise<{ id: string; record: AgentRecord }> {
    // `blocking` is what maxConcurrentForeground bounds, and this is its only
    // source. onSpawned rides on the options rather than on a field of this
    // manager: a queued spawn starts at drain time, long after any install/
    // restore pair around this call would have put the field back — and it now
    // fires after an await (worktree creation) even on the immediate path.
    const id = this.spawn(pi, ctx, type, prompt, {
      ...options,
      isBackground: false,
      blocking: true,
      onSpawned,
    });
    const record = this.agents.get(id)!;

    // Queued: nothing to await yet — the promise appears when the drain starts
    // it. The gate resolves (never rejects) on every path out of the queue,
    // start and abort alike, so a rejection can never escape into the caller's
    // tool `execute` and take down pi's whole Promise.all tool batch.
    if (record.status === "queued") await record.startGate;

    // The run promise only exists once startup is past its awaited repo copy —
    // without this the call would return before the agent had started at all.
    // A startup failure (strict worktree isolation) rejects here, which is what
    // the immediate path owes its caller: the Agent tool reports failure by
    // letting this throw out of `execute`. A queued spawn's failure landed on
    // the record instead (nobody was awaiting `startups` at drain time) and is
    // rethrown below, so the contract is the same either way.
    await this.awaitStartup(id);

    // undefined when it was aborted while queued, or stopped mid-copy, and so
    // never ran — the record is already terminal with a completedAt, which is
    // what the caller renders.
    if (record.promise) await record.promise;

    // A record that ended "error" without ever getting a promise never ran: the
    // same startup failure spawn() rethrows on the immediate path (#179). Keep
    // one contract rather than letting queue pressure decide whether a strict
    // worktree failure throws or returns as a result.
    if (record.promise === undefined && record.status === "error") {
      throw new Error(record.error ?? "Agent failed to start");
    }
    return { id, record };
  }

  /**
   * Hand a live run to the background without restarting it. The session,
   * promise, in-flight turn, transcript and worktree all continue under the
   * same id; what changes is who answers for it. The caller's parent-abort
   * listener comes off (its Esc no longer reaches the run — `abort()` and
   * `/agents` still do), the slot moves to the background pool, and the run
   * then settles through the ordinary background path, since `settleRun`
   * reads the live `isBackground` and `chargedPool`.
   *
   * Releasing the caller is the caller's job — the `Agent` tool races its own
   * wake-up against `spawnAndWait`. This only refuses what it can see: a run
   * nobody is blocking on (a background or detached spawn, one already handed
   * off, or a foreground RESUME — `blocking` is cleared when the spawned run
   * settles, and a resume never charged the slot this would move), and one
   * that reports through something other than the session (a nested child, a
   * workflow's agent).
   *
   * The background slot is taken even when the pool is full: suspending a
   * live run is not an option, so it runs over the limit and queued
   * background work waits for the count to drop, as with `bypassQueue`.
   */
  sendToBackground(id: string): boolean {
    const record = this.agents.get(id);
    if (!record?.blocking || !isTopLevelAgent(record) || record.status !== "running" || !record.promise) return false;

    this.detachParentAbort(record);
    this.chargePool(record, "background");
    record.blocking = false;
    record.isBackground = true;
    record.resultConsumed = false;
    // Now a background run, so it gets the record a background spawn writes at
    // session creation. Without a session yet, that creation still lies ahead.
    if (record.session) this.onCheckpoint?.(record);
    // A freed foreground slot may have unblocked a queued blocking spawn.
    this.drainQueue();
    return true;
  }

  /**
   * Resume an existing agent session with a new prompt.
   */
  async resume(
    id: string,
    prompt: string,
    signal?: AbortSignal,
    options?: ResumeOptions,
  ): Promise<AgentRecord | undefined> {
    const record = this.agents.get(id);
    if (!record?.session) return undefined;
    // Refuse active records before synchronizing posture or resetting either run
    // mode: direct manager callers must leave the live run untouched.
    if (record.status === "running" || record.status === "queued"
      || this.workRuns.has(record) || this.pendingWorkStarts.has(record)) return undefined;
    resolveContextThresholds(
      { warn: options?.contextWarnPercent, stop: options?.contextStopPercent },
      record.contextGuard && { warn: record.contextGuard.warnPercent, stop: record.contextGuard.stopPercent },
      undefined,
    );
    const requestedWork = validateWorkBinding(options?.work);
    if (requestedWork && !record.workLaunch) throw new Error("Cannot add Work binding to an unbound session; start a fresh agent.");
    const priorBackgroundState = record.workLaunch && options?.isBackground ? {
      workLaunch: record.workLaunch,
      abortController: record.abortController,
      stopReason: record.stopReason,
      invocation: record.invocation ? { ...record.invocation } : undefined,
      isBackground: record.isBackground,
      resultConsumed: record.resultConsumed,
      result: record.result,
      error: record.error,
      failureKind: record.failureKind,
      completedAt: record.completedAt,
      status: record.status,
    } : undefined;
    if (record.workLaunch) {
      if (requestedWork && JSON.stringify(requestedWork) !== JSON.stringify(record.workLaunch.work)) {
        throw new Error("Cannot change a resumed session's Work binding.");
      }
      if (options?.cwd !== undefined && options.cwd !== record.workLaunch.cwd) throw new Error("Cannot change a bound session's cwd on resume.");
      const invocationId = options?.toolCallId ?? options?.invocationId;
      assertWorkString(invocationId, "invocationId (required for bound resume)", 512);
      const launchKey = workLaunchKey(record.workLaunch.parentSessionId, invocationId);
      if (this.workLaunches.has(launchKey)) throw new Error("Work invocation already launched.");
      this.workLaunches.add(launchKey);
      record.workLaunch = { ...record.workLaunch, invocationId, launchKey, bound: false };
      delete record.workLaunch.reservation;
      this.resetWorkProof(record);
      // A resumed session has already run extension startup and is actionable.
      const proof = this.workProofs.get(record)!;
      proof.startupEffectsAbsent = false;
      proof.fenced = false;
      record.abortController = new AbortController();
      this.workRuns.set(record, Object.freeze({ token: Symbol("work-resume"), launch: record.workLaunch, controller: record.abortController }));
      record.stopReason = undefined;
    }
    const workRun = this.workRuns.get(record);
    syncEffectiveInvocation(record, record.session);

    // Background resume: settle asynchronously and notify on completion exactly
    // like a background spawn, returning immediately with the record still
    // "running" — or "queued" when at the concurrency limit. Previously
    // run_in_background was ignored on resume (the Agent tool's resume branch
    // returned before its background branch, and resume() only ever awaited
    // inline), so a resumed agent always blocked the caller until it finished.
    if (options?.isBackground) {
      record.isBackground = true;
      record.resultConsumed = false;
      record.result = undefined;
      record.error = undefined;
      record.failureKind = undefined;
      record.contextAborted = undefined;
      record.contextSteered = undefined;
      record.completedAt = undefined;
      record.status = "queued";
      try {
        this.persistWork(record);
      } catch (err) {
        if (priorBackgroundState && workRun) {
          // No queue entry, reservation, or child run exists yet. Undo this
          // launch locally rather than issuing a terminal Work receipt.
          this.workLaunches.delete(workRun.launch.launchKey);
          this.workRuns.delete(record);
          Object.assign(record, priorBackgroundState);
        }
        throw err;
      }

      const start = () => this.startResume(id, record, prompt, signal, options, workRun);
      if (occupiesPoolSlot(record) && !this.poolHasRoom("background")) {
        // At the concurrency limit — queue it, drains when a slot frees. A
        // detached resume has no inline caller, hence nothing to release. The
        // queue is shared with spawns, whose startup is async, so entries are
        // promise-shaped even though a resume starts synchronously; failures
        // land on the record here, since drainQueue no longer catches.
        this.queue.push({
          id,
          pool: "background",
          start: async () => {
            try {
              start();
            } catch (err) {
              record.status = "error";
              record.error = err instanceof Error ? err.message : String(err);
              completeRecord(record);
              this.releasePoolSlot(record);
              this.finalizeQueuedWork(record);
              this.onComplete?.(record);
            }
          },
          release: () => {},
        });
        this.watchQueuedWork(record, signal);
      } else {
        start();
      }
      return record;
    }

    // Foreground resume: establish the new run boundary before work begins.
    record.status = "running";
    record.startedAt = Math.max(Date.now(), record.startedAt + 1);
    record.lastProgressAt = record.startedAt;
    record.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    record.failureKind = undefined;
    record.contextAborted = undefined;
    record.contextSteered = undefined;

    const abortBoundResume = () => this.abort(id);
    if (record.workLaunch && signal) {
      if (signal.aborted) abortBoundResume();
      else signal.addEventListener("abort", abortBoundResume, { once: true });
    }
    let resumeStarted = false;
    try {
      if (workRun) {
        if (!await this.reserveWork(record, workRun)) {
          signal?.removeEventListener("abort", abortBoundResume);
          this.workRuns.delete(record);
          return record;
        }
        await this.bindWork(record, record.session, workRun);
        this.assertWorkRun(record, workRun);
      }
      resumeStarted = true;
      const { text, failure, timedOut, contextAborted, contextSteered } = await resumeAgent(record.session, prompt, {
        ...this.workObservationCallbacks(record),
        // The resumed turn waits for the background children it starts (#476).
        children: { manager: this, parentAgentId: id },
        contextWarnPercent: options?.contextWarnPercent,
        contextStopPercent: options?.contextStopPercent,
        contextGuardState: record.contextGuard,
        onContextGuardChange: (state) => { record.contextGuard = { ...state }; },
        onToolActivity: (activity) => {
          record.lastProgressAt = Date.now();
          if (activity.type === "end") record.toolUses++;
          options?.onToolActivity?.(activity);
        },
        onTextDelta: (delta, fullText) => {
          record.lastProgressAt = Date.now();
          options?.onTextDelta?.(delta, fullText);
        },
        onTurnEnd: (turnCount) => {
          record.lastProgressAt = Date.now();
          options?.onTurnEnd?.(turnCount);
        },
        onAssistantUsage: (usage) => {
          record.lastProgressAt = Date.now();
          addUsage(record.lifetimeUsage, usage);
          if (record.ownUsage) addUsage(record.ownUsage, usage);
          this.onUsage?.(record, usage);
          options?.onAssistantUsage?.(usage);
        },
        onCompaction: (info) => {
          record.lastProgressAt = Date.now();
          record.compactionCount++;
          this.onCompact?.(record, info);
          options?.onCompaction?.(info);
        },
        signal: workRun ? workRun.controller.signal : signal,
        runDeadlineMs: options?.runDeadlineMs,
      });
      if (!this.ownsWorkRun(record, workRun)) return record;
      syncEffectiveInvocation(record, record.session);
      // Same contract as the spawn path (#144): a failed final turn is an
      // error, not a completion — but the resumed text stays available.
      if (timedOut) {
        record.status = "timeout";
        record.stopReason = "timeout";
      } else if (contextAborted) {
        record.status = "aborted";
        record.contextAborted = true;
      } else {
        record.status = failure ? "error" : contextSteered ? "steered" : "completed";
        record.contextSteered = contextSteered || undefined;
        if (failure) {
          record.error = failure;
          record.failureKind = classifyRunFailure(failure);
        }
      }
      record.result = text;
      if (workRun && (timedOut || record.status === "error")) {
        await this.fenceWorkSession(record, record.session);
      } else if (timedOut) {
        await shutdownChildSession(record.session);
        record.session = undefined;
      }
      completeRecord(record);
    } catch (err) {
      if (!this.ownsWorkRun(record, workRun)) return record;
      // resumeAgent can reject after Pi has already changed the live session's
      // posture; persist that final truth before the record settles.
      if (record.session) syncEffectiveInvocation(record, record.session);
      const stopped = workRun?.controller.signal.aborted === true;
      if (stopped) record.status = "stopped";
      else {
        record.status = "error";
        record.error = err instanceof Error ? err.message : String(err);
        record.failureKind = classifyRunFailure(record.error);
      }
      if (workRun && (!stopped || resumeStarted)) await this.fenceWorkSession(record, record.session);
      completeRecord(record);
    }

    if (workRun) {
      signal?.removeEventListener("abort", abortBoundResume);
      if (workRun.controller.signal.aborted) {
        record.status = "stopped";
        if (resumeStarted) await this.fenceWorkSession(record, record.session);
      }
      this.settleWorkProof(record);
      await this.finalizeWork(record, workRun);
    }

    // Same contract as the spawn settle paths: children spawned during the
    // resumed turn must not outlive it — nothing else can see or reach them.
    this.abortOwnedChildren(id);
    if (workRun && this.ownsWorkRun(record, workRun)) this.workRuns.delete(record);

    return record;
  }

  /**
   * Start a background resume run: detached, settling and notifying like
   * startAgent's background path. Invoked immediately, or from drainQueue when
   * a concurrency slot frees. The session already exists (resume reuses it), so
   * there is no onSessionCreated to hang per-run wiring off — callers use
   * `options.onStarted`, which fires on both the immediate and the drained path.
   */
  private startResume(
    id: string,
    record: AgentRecord,
    prompt: string,
    parentSignal: AbortSignal | undefined,
    options: ResumeOptions,
    workRun = this.workRuns.get(record),
  ) {
    if (!this.ownsWorkRun(record, workRun)) return;
    if (!record.session) {
      if (workRun) this.workRuns.delete(record);
      return;
    }
    syncEffectiveInvocation(record, record.session);

    record.status = "running";
    // A queued resume retains the previous run's timestamp until this exact
    // start point; frozen/low-resolution clocks still produce a fresh boundary.
    record.startedAt = Math.max(Date.now(), record.startedAt + 1);
    record.lastProgressAt = record.startedAt;
    this.acquireBackgroundSlot(record);
    this.onStart?.(record);
    this.onCheckpoint?.(record);

    // Fresh abort controller so /agents stop and steering target THIS run rather
    // than the previous one's settled controller.
    const abortController = workRun?.controller ?? new AbortController();
    record.abortController = abortController;
    // Optional, and NOT what the Agent tool passes for a detached resume: a
    // parent signal aborts on the parent's own interrupt (user Esc), which is
    // right for a foreground run whose result the caller is awaiting, and wrong
    // for a detached one — background spawns omit it for exactly this reason.
    let detachParentSignal: (() => void) | undefined;
    if (parentSignal) {
      if (record.workLaunch && parentSignal.aborted) this.abort(id);
      const onParentAbort = () => this.abort(id);
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
      detachParentSignal = () => parentSignal.removeEventListener("abort", onParentAbort);
    }

    // Per-run side effects (output streaming) — see ResumeOptions.onStarted.
    // After the record is in its running shape, before the run is kicked off.
    try { options.onStarted?.(); } catch { /* ignore caller wiring errors */ }

    const settle = () => {
      if (!this.ownsWorkRun(record, workRun)) return;
      detachParentSignal?.();
      detachParentSignal = undefined;
      // Final flush of streaming output file
      if (record.outputCleanup) {
        try { record.outputCleanup(); } catch { /* ignore */ }
        record.outputCleanup = undefined;
      }
      // Children of a resumed turn cut short must not outlive it.
      this.abortOwnedChildren(id);
      this.releasePoolSlot(record);
      try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
      this.drainQueue();
    };

    const session = record.session;
    let resumeStarted = false;
    const run = () => {
      if (workRun) this.assertWorkRun(record, workRun);
      resumeStarted = true;
      return resumeAgent(session, prompt, {
      ...this.workObservationCallbacks(record),
      children: { manager: this, parentAgentId: id },
      contextWarnPercent: options.contextWarnPercent,
      contextStopPercent: options.contextStopPercent,
      contextGuardState: record.contextGuard,
      onContextGuardChange: (state) => { record.contextGuard = { ...state }; },
      onToolActivity: (activity) => {
        record.lastProgressAt = Date.now();
        if (activity.type === "end") record.toolUses++;
        options.onToolActivity?.(activity);
      },
      onTextDelta: (delta, fullText) => {
        record.lastProgressAt = Date.now();
        options.onTextDelta?.(delta, fullText);
      },
      onTurnEnd: (turnCount) => {
        record.lastProgressAt = Date.now();
        options.onTurnEnd?.(turnCount);
      },
      onAssistantUsage: (usage) => {
        record.lastProgressAt = Date.now();
        addUsage(record.lifetimeUsage, usage);
        if (record.ownUsage) addUsage(record.ownUsage, usage);
        this.onUsage?.(record, usage);
        options.onAssistantUsage?.(usage);
      },
      onCompaction: (info) => {
        record.lastProgressAt = Date.now();
        record.compactionCount++;
        this.onCompact?.(record, info);
        options.onCompaction?.(info);
      },
      signal: abortController.signal,
      runDeadlineMs: options.runDeadlineMs,
      });
    };
    const authorizedRun = workRun
      ? this.reserveWork(record, workRun).then(async admitted => {
        if (!admitted) return undefined;
        await this.bindWork(record, session, workRun);
        return run();
      })
      : run();
    const promise = authorizedRun
      .then(async result => {
        if (result === undefined && record.status === "skipped") { settle(); return record.result ?? ""; }
        const { text, failure, timedOut, contextAborted, contextSteered } = result!;
        if (!this.ownsWorkRun(record, workRun)) return "";
        syncEffectiveInvocation(record, session);
        // Don't overwrite status if externally stopped via abort().
        if (record.status !== "stopped") {
          // Same precedence as the spawn path: wall clock first, then a failed
          // final turn (#144) — an error, not a completion, though the resumed
          // text stays available.
          if (timedOut) {
            record.status = "timeout";
            record.stopReason = "timeout";
          } else if (contextAborted) {
            record.status = "aborted";
            record.contextAborted = true;
          } else {
            record.status = failure ? "error" : contextSteered ? "steered" : "completed";
            record.contextSteered = contextSteered || undefined;
            if (failure) {
              record.error = failure;
              record.failureKind = classifyRunFailure(failure);
            }
          }
        }
        record.result = text;
        if (workRun && ["error", "stopped", "timeout"].includes(record.status)) {
          await this.fenceWorkSession(record, session);
        } else if (timedOut) {
          await shutdownChildSession(session);
          record.session = undefined;
        }
        completeRecord(record);
        this.settleWorkProof(record);
        await this.finalizeWork(record, workRun);
        settle();
        return text;
      })
      .catch(async (err) => {
        if (!this.ownsWorkRun(record, workRun)) return "";
        syncEffectiveInvocation(record, session);
        if (record.status !== "stopped") {
          record.status = "error";
          record.error = err instanceof Error ? err.message : String(err);
          record.failureKind = classifyRunFailure(record.error);
        }
        if (workRun && (record.status !== "stopped" || resumeStarted)) await this.fenceWorkSession(record, session);
        completeRecord(record);
        this.settleWorkProof(record);
        await this.finalizeWork(record, workRun);
        settle();
        return "";
      })
      .finally(() => {
        if (workRun && this.ownsWorkRun(record, workRun)) this.workRuns.delete(record);
      });

    this.trackRun(record, promise);
  }

  /**
   * Send a steering message to an agent from the UI (mirrors the steer_subagent
   * tool). A live session delivers it now — it interrupts the agent after its
   * current tool execution and appears as a user message. If the session isn't
   * ready yet, the message is queued on `pendingSteers` and flushed when the
   * session is created. Returns false if the agent can't accept steering
   * (unknown id, or no longer running/queued).
   */
  steer(id: string, message: string): boolean {
    const record = this.agents.get(id);
    if (!record) return false;
    if (record.status !== "running" && record.status !== "queued") return false;
    if (record.session && (!record.workLaunch || record.workLaunch.bound)) {
      this.observeWorkPromptDelivery(record);
      record.session.steer(message).catch(() => {});
    } else {
      if (!record.pendingSteers) record.pendingSteers = [];
      record.pendingSteers.push(message);
    }
    return true;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  /** Handles already in use, so a fresh spawn can pick an unclaimed one. */
  private takenHandles(): Set<string> {
    const taken = new Set<string>();
    for (const record of this.agents.values()) {
      if (record.handle) taken.add(record.handle);
      if (record.alias) taken.add(record.alias);
    }
    // Tombstones hold their names too: an evicted `@explore` is still
    // resurrectable, so a later Explore must become `explore-2` rather than
    // shadowing a conversation the user can still reach.
    for (const entry of this.tombstones.values()) {
      taken.add(entry.handle);
      if (entry.alias) taken.add(entry.alias);
    }
    return taken;
  }

  /**
   * Resolve an `@name` from the prompt. Matches a top-level agent's handle
   * case-insensitively, preferring one that can still be steered and otherwise
   * the most recently started (which is the one a resume should continue), then
   * falls back to an exact agent id so `@<agentId>` works too.
   */
  resolveMention(name: string): MentionResolution | undefined {
    const wanted = name.toLowerCase();
    let fallback: AgentRecord | undefined;
    for (const record of this.agents.values()) {
      if (!isTopLevelAgent(record)) continue;
      // Handle and alias share one namespace, so at most one agent answers a
      // name and it makes no difference which of the two matched.
      if (record.handle?.toLowerCase() !== wanted && record.alias?.toLowerCase() !== wanted) continue;
      if (record.status === "running" || record.status === "queued") return { kind: "live", record };
      if (!fallback || record.startedAt > fallback.startedAt) fallback = record;
    }
    if (fallback) return { kind: "live", record: fallback };
    const byId = this.agents.get(name);
    if (byId !== undefined && isTopLevelAgent(byId)) return { kind: "live", record: byId };
    // Only once nothing live answers: a tombstone is a conversation to reopen,
    // and reopening one while its record still exists would fork the session.
    for (const entry of this.tombstones.values()) {
      if (entry.handle.toLowerCase() === wanted || entry.alias?.toLowerCase() === wanted || entry.id === name) {
        return { kind: "tombstone", entry };
      }
    }
    return undefined;
  }

  /**
   * Forget an evicted agent, by handle. For the case where its session file has
   * gone: the entry can then only ever fail, while still holding the name
   * against the type that would otherwise start a fresh agent under it.
   *
   * A *successful* resume does not drop its tombstone — the live record it
   * creates already wins in `resolveMention`, and overwrites the entry in place
   * when it is itself evicted.
   */
  dropTombstone(handle: string): void {
    this.tombstones.delete(handle);
  }

  /**
   * The remains of an evicted agent, by id, handle, or alias. What
   * `get_subagent_result` falls back to so a collection arriving after the
   * sweep returns the run's output instead of `Agent not found`.
   */
  getTombstone(ref: string): AgentTombstone | undefined {
    const raw = ref.trim();
    if (!raw) return undefined;
    const byName = this.tombstones.get(raw);
    if (byName) return byName;
    const lower = raw.toLowerCase();
    for (const entry of this.tombstones.values()) {
      if (entry.id === raw || entry.handle.toLowerCase() === lower || entry.alias?.toLowerCase() === lower) {
        return entry;
      }
    }
    return undefined;
  }

  /** Evicted agents whose conversation can still be reopened, newest first. */
  listTombstones(): AgentTombstone[] {
    return [...this.tombstones.values()].sort((a, b) => b.completedAt - a.completedAt);
  }

  listAgents(): AgentRecord[] {
    return [...this.agents.values()].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
  }

  /**
   * Stop an agent, recording WHO stopped it.
   *
   * Defaults to `"user"` because the two UI stop buttons (conversation viewer,
   * FleetView) are the only callers that pass nothing, and they are a human.
   * Every non-human path names itself — otherwise a shutdown or an extension
   * abort reads as "STOPPED BY THE USER" and the status lies about the cause.
   */
  abort(id: string, reason: StopReason = "user"): boolean {
    const record = this.agents.get(id);
    if (!record) return false;

    // Remove from queue if queued. No decrement — the slot was never taken —
    // and no onComplete, matching what a queued background abort has always
    // done; a blocking caller learns of the stop from its own tool result.
    // The checkpoint saves the stop instead, or the record saved when it was
    // queued would read as lost.
    if (record.status === "queued") {
      this.detachQueuedWork(id);
      this.detachParentAbort(record);
      this.dequeue(q => q.id === id);
      record.status = "stopped";
      record.stopReason = reason;
      completeRecord(record);
      this.finalizeQueuedWork(record);
      return true;
    }

    if (record.status !== "running") return false;
    record.abortController?.abort();
    record.status = "stopped";
    record.stopReason = reason;
    completeRecord(record);
    // The active run owns terminal proof; its settlement path finalizes after
    // callbacks are fenced. Pre-run failures have no run promise to await.
    if (!record.promise && !this.startups.has(id) && !this.workRuns.has(record)) {
      this.settleWorkProof(record);
      void this.finalizeWork(record);
    }
    return true;
  }

  /** Dispose a record's session and remove it from the map. */
  private removeRecord(id: string, record: AgentRecord): void {
    this.tombstone(record);
    const session = record.session;
    // Detached before the shutdown starts, so the record leaves the map at once and
    // nothing can observe a session that is half torn down.
    record.session = undefined;
    this.agents.delete(id);
    const released = this.releasePoolSlot(record);
    if (released) this.drainQueue();
    // A failed startup keeps its (rejected) entry so a late awaitStartup still
    // sees it; drop it with the record so the map can't grow unbounded.
    this.startups.delete(id);
    // Fire-and-forget is right here and only here: this runs from the 60s cleanup timer
    // and from `clearCompleted()` on session boundaries, with the process staying alive,
    // so handlers get their full window. The quit path awaits instead — see dispose().
    void shutdownChildSession(session);
  }

  /**
   * Preserve enough of a departing record for `@handle` to reopen its
   * conversation later. Nothing to keep unless it has both a handle to be
   * addressed by and a session file to reopen — an in-memory session leaves no
   * transcript, so the mention would have nothing to continue from.
   */
  private tombstone(record: AgentRecord): void {
    // ponytail: a record with no session file still leaves nothing behind, so a
    // non-persisted agent's result dies with its record (bounded now by the
    // 60-minute unconsumed retention above). Widening this would change what
    // `@handle` resolves to, which is a different contract — see the mention
    // tests. Revisit if `rememberAgents: false` projects start losing results.
    if (!record.handle || !record.sessionFile) return;
    this.tombstones.set(record.handle, {
      work: record.work,
      cwd: record.workLaunch?.cwd,
      handle: record.handle,
      alias: record.alias,
      id: record.id,
      type: record.type,
      description: record.description,
      sessionFile: record.sessionFile,
      completedAt: record.completedAt ?? Date.now(),
      // Carried so a LATE collection still returns the work. Eviction is a
      // memory bound, not an expiry of the answer.
      status: record.status,
      stopReason: record.stopReason,
      contextGuard: record.contextGuard && { ...record.contextGuard },
      contextAborted: record.contextAborted,
      contextSteered: record.contextSteered,
      result: record.result,
      error: record.error,
      toolUses: record.toolUses,
      startedAt: record.startedAt,
    });
    this.capTombstones();
  }

  /**
   * Re-learn the names this session's saved agents held, from their
   * `subagents:record` entries. Tombstones live in memory, so a reload or a
   * restart starts without them, and `clearCompleted` drops them at every
   * session boundary; this runs right after it, on the session now open. So
   * `@explore` reaches the agent this session called that, its names stay
   * reserved, and a reload changes neither. Claude Code likewise rebuilds its
   * agent-name registry from the transcript when a session is resumed.
   *
   * An agent live in this process keeps its record instead. One without a
   * handle or a session file has nothing to be reached by or to reopen. When
   * two agents held the same name, the newer one keeps it.
   */
  restoreTombstones(entries: readonly AgentRecordEntryData[]): void {
    const restorable = entries
      .filter((entry) => entry.handle !== undefined && entry.sessionFile !== undefined && !this.agents.has(entry.id))
      .map((entry) => ({ entry, at: entry.completedAt ?? entry.startedAt }))
      .sort((a, b) => a.at - b.at);
    for (const { entry, at } of restorable) {
      const handle = entry.handle as string;
      this.tombstones.set(handle, {
        handle,
        alias: entry.alias,
        id: entry.id,
        type: entry.type,
        description: entry.description,
        sessionFile: entry.sessionFile as string,
        completedAt: at,
        status: entry.status,
        stopReason: entry.stopReason,
        result: entry.result,
        error: entry.error,
        toolUses: 0,
        startedAt: entry.startedAt,
        worktreeLost: entry.worktreeLost,
      });
    }
    this.capTombstones();
  }

  /**
   * Bound the memory a long session can accumulate. Oldest first, since the
   * agent someone still wants to reach is the one they used most recently.
   */
  private capTombstones(): void {
    while (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = [...this.tombstones.values()].reduce((a, b) => (a.completedAt <= b.completedAt ? a : b));
      this.tombstones.delete(oldest.handle);
    }
  }

  /**
   * Eviction ages. The short one bounds memory for results the LLM has already
   * read; the long one exists because the short one was the whole reason a long
   * batch lost its early finishers.
   *
   * A blocking join on a slow specialist can hold the Lead's turn for hours. A
   * sibling that finished in five minutes was evicted at ten and answered
   * `Agent not found` when the turn finally came back — so the model re-ran or
   * re-resumed work that was already done. An unread result is the one thing
   * this timer must not throw away on that scale.
   */
  private cleanup() {
    const now = Date.now();
    const consumedCutoff = now - CONSUMED_RETENTION_MS;
    const unconsumedCutoff = now - UNCONSUMED_RETENTION_MS;
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      // `resultConsumed` is only ever set true by a read (or by the foreground
      // path, which returned the result inline), so falsy means "nobody has
      // seen this yet" for every spawn path.
      const cutoff = record.resultConsumed ? consumedCutoff : unconsumedCutoff;
      if ((record.completedAt ?? 0) >= cutoff) continue;
      // A nested child runs in memory, so eviction is final, and its parent is
      // its only reader: keep it while the parent stays. The map is in spawn
      // order, so the sweep that evicts the parent reaches its children after.
      if (record.parentAgentId !== undefined && this.agents.has(record.parentAgentId)) continue;
      this.removeRecord(id, record);
    }
  }

  /**
   * Remove all completed/stopped/errored records immediately.
   * Called on session start/switch so tasks from a prior session don't persist.
   * Pass skipUnconsumed=true to preserve records the LLM hasn't read yet
   * (resultConsumed=false) — they will be evicted by the 10-minute cleanup timer instead.
   */
  clearCompleted(skipUnconsumed = false): void {
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      if (skipUnconsumed && !record.resultConsumed) continue;
      this.removeRecord(id, record);
    }
    // Unconditional: both callers are session boundaries (`session_start` and
    // `session_before_switch`), and `skipUnconsumed` only spares records whose
    // results the LLM has yet to read — it does not make the sweep partial in
    // the sense that matters here. A new session means new handles, or
    // `@explore` would silently reach an agent the user never started. Claude
    // Code resets its registry on `/clear` for the same reason. The session
    // now open gets its own agents' names back from `restoreTombstones`.
    this.tombstones.clear();
  }

  /** Whether any agents are still running or queued. */
  hasRunning(): boolean {
    return [...this.agents.values()].some(
      r => r.status === "running" || r.status === "queued",
    );
  }

  /**
   * Abort all running and queued agents immediately. Its one production caller
   * is `session_shutdown`, so that is the default attribution — a session going
   * down must not be reported as a human pressing stop.
   */
  abortAll(reason: StopReason = "shutdown"): number {
    let count = 0;
    // Clear queued agents first
    for (const queued of this.queue) {
      this.detachQueuedWork(queued.id);
      const record = this.agents.get(queued.id);
      if (record) {
        record.status = "stopped";
        record.stopReason = reason;
        completeRecord(record);
        count++;
      }
    }
    for (const queued of this.queue) {
      const record = this.agents.get(queued.id);
      if (record) this.finalizeQueuedWork(record);
    }
    this.dequeue(() => true);
    // Abort running agents
    for (const record of this.agents.values()) {
      if (record.status === "running") {
        record.abortController?.abort();
        record.status = "stopped";
        record.stopReason = reason;
        completeRecord(record);
        if (!record.promise && !this.startups.has(record.id) && !this.workRuns.has(record)) {
          this.settleWorkProof(record);
          void this.finalizeWork(record);
        }
        count++;
      }
    }
    return count;
  }

  /**
   * Resolve once `id`'s run and the runs of every agent it owns, directly or
   * transitively, have settled — true then, or false if `timeoutMs` passes
   * first. Unlike `waitForAll`, it reads promises, not status: `abort()` marks
   * a record "stopped" at once, while a tool call that ignores the signal can
   * still be running, and only the promise says when it is not (#443).
   *
   * Loops until a pass finds nothing unsettled: a descendant can be spawned,
   * and a record resumed with a new promise, while the tree unwinds.
   */
  async waitForSettled(id: string, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const settled = (async () => {
      for (let pending = this.unsettledInTree(id); pending.length > 0; pending = this.unsettledInTree(id)) {
        await Promise.allSettled(pending);
      }
      return true;
    })();
    try {
      return await Promise.race([settled, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether anything in `id`'s tree — the agent itself or an agent it owns,
   * transitively — is still starting up or running, whatever its status says.
   * A stopped agent reads true until the tool call that ignored the abort ends.
   */
  isSettling(id: string): boolean {
    return this.unsettledInTree(id).length > 0;
  }

  /** The startups and runs in `id`'s tree that have not settled yet. */
  private unsettledInTree(id: string): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    for (const record of this.agents.values()) {
      if (!this.isInTree(record, id)) continue;
      const startup = this.startups.get(record.id);
      if (startup) pending.push(startup);
      if (record.promise && this.unsettled.has(record.promise)) pending.push(record.promise);
    }
    return pending;
  }

  /** Set `record.promise`, and track it in `unsettled` until it settles. */
  private trackRun(record: AgentRecord, promise: Promise<string>): void {
    record.promise = promise;
    this.unsettled.add(promise);
    const done = () => { this.unsettled.delete(promise); };
    promise.then(done, done);
  }

  /** Whether `record` is `rootId` itself or one of the agents it owns. */
  private isInTree(record: AgentRecord, rootId: string): boolean {
    for (let r: AgentRecord | undefined = record; r; r = r.parentAgentId ? this.agents.get(r.parentAgentId) : undefined) {
      if (r.id === rootId) return true;
    }
    return false;
  }

  /** Wait for all running and queued agents to complete (including queued ones). */
  async waitForAll(): Promise<void> {
    // Loop because drainQueue respects the concurrency limit — as running
    // agents finish they start queued ones, which need awaiting too.
    while (true) {
      this.drainQueue();
      // Startup has no run promise yet. Git has its own bounded timeouts; do
      // not apply the shorter child-shutdown ceiling to a copy/cleanup.
      if (this.startups.size > 0) {
        await Promise.allSettled(this.startups.values());
        continue;
      }
      const records = [...this.agents.values()];
      const pending = records
        .map(record => record.promise)
        .filter((promise): promise is Promise<string> => promise !== undefined);
      const active = records.some(record => record.status === "running" || record.status === "queued");
      if (pending.length === 0) break;

      if (!active) {
        // abortAll() marks records stopped synchronously, but their promises
        // still own the final result/persistence callback. Wait for that work;
        // if a child ignores abort, reuse the child-session shutdown ceiling so
        // a session switch cannot hang forever.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          Promise.allSettled(pending).then(() => false),
          new Promise<true>(resolve => {
            timeout = setTimeout(() => resolve(true), CHILD_SHUTDOWN_TIMEOUT_MS);
            timeout.unref();
          }),
        ]);
        if (timeout !== undefined) clearTimeout(timeout);
        if (timedOut) {
          await Promise.all(records.map(record => shutdownChildSession(record.session)));
          await Promise.allSettled([...this.worktreeCleanups.values()].map(cleanup => cleanup()));
        }
        break;
      }

      await Promise.allSettled(pending);
    }
  }

  /**
   * @param pi - Needed to run `git worktree prune`, which is async now and so
   *   cannot be reached through a stored spawn argument at shutdown. Omitting
   *   it (tests, teardown of a manager that never spawned) skips the prune.
   */
  async dispose(pi?: ExtensionAPI): Promise<void> {
    if (pi) this.pi = pi;
    clearInterval(this.cleanupInterval);
    this.abortAll();
    // A copy in progress must finish its stopped-startup cleanup before quit.
    await Promise.allSettled(this.startups.values());
    this.startups.clear();
    await Promise.allSettled(this.workFinalizations.values());
    // Clear queue
    this.queue = [];
    const records = [...this.agents.values()];
    const sessions = records.map(record => record.session);
    // Close child tools before removing their working directories.
    await Promise.all(sessions.map(session => shutdownChildSession(session)));
    await Promise.allSettled([...this.worktreeCleanups.values()].map(cleanup => cleanup()));
    for (const record of records) this.releasePoolSlot(record);
    this.agents.clear();
    // Prune any orphaned git worktrees (crash recovery)
    if (this.pi) await pruneWorktrees(this.pi, process.cwd());
    // Also prune repos that caller-supplied cwds created worktrees in — a clean
    // exit with in-flight agents would otherwise leave stale registrations there.
    for (const repo of this.worktreeRepos) {
      if (this.pi) await pruneWorktrees(this.pi, repo);
    }
  }
}
