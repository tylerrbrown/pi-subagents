/**
 * types.ts — Type definitions for the subagent system.
 */

import type { CacheRetention, ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ContextGuardState } from "./context-guard.js";
import type { LifetimeUsage } from "./usage.js";
import type { WorkBinding, WorkLaunch } from "./work-lifecycle.js";

export type { ThinkingLevel };
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

/**
 * Terminal (and in-flight) states of one agent run.
 *
 * `timeout` is its own state rather than a flavour of `aborted` or `stopped`:
 * the turn budget was never spent and nobody intervened — a wall clock ran out,
 * which is the only one of the three an operator can fix by raising a number.
 */
export type AgentStatus =
  | "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "timeout" | "error" | "skipped";

/** How a failed run failed, for the parent's benefit. */
export type RunFailureKind = "overload" | "other";

/** What ended a run that did not finish on its own. */
export type StopReason =
  /** A human pressed stop in the conversation viewer or FleetView. */
  | "user"
  /** Another extension asked for it over the cross-extension RPC. */
  | "rpc"
  /** `session_shutdown` — pi is going down and nothing is left to consume results. */
  | "shutdown"
  /** Its spawning agent settled; a hidden child must not outlive its only reader. */
  | "parent"
  /** The run's wall-clock deadline elapsed. */
  | "timeout"
  /** The session ended while it was still running. A saved record with this reason still counts as lost. */
  | "session_end";

/** Capabilities added to one agent run without changing its saved definition. */
export interface AgentCapabilityAdditions {
  tools?: string[];
  skills?: string[];
  extensions?: string[];
}

/** Names of the three embedded default agents. */
export const DEFAULT_AGENT_NAMES = ["general-purpose", "Explore", "Plan"] as const;

/** Memory scope for persistent agent memory. */
export type MemoryScope = "user" | "project" | "local";

/**
 * Isolation mode for agent execution.
 *
 * `"off"` exists for the caller's benefit, not the runtime's: models that fill
 * every optional parameter had no legal way to decline a single-value
 * `isolation` field and kept spawning worktrees they had just reasoned their
 * way out of (#231, #184). It is an input spelling only —
 * `resolveAgentInvocationConfig` collapses it to `undefined`, so nothing
 * downstream sees a value other than `"worktree"`. In an agent file it is a
 * genuine veto, since agent config outranks tool-call params.
 */
export type IsolationMode = "worktree" | "off";

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
  name: string;
  /** Silent input spellings accepted for dispatch; never shown as roster entries. */
  aliases?: string[];
  /** UI name. `display_name` wins; Claude Code's `name` is accepted as a fallback. */
  displayName?: string;
  /** Claude Code-compatible name color (named color or #RRGGBB). */
  color?: string;
  description: string;
  builtinToolNames?: string[];
  /** Raw `ext:` selector entries from the `tools:` CSV, e.g. ["ext:foo", "ext:bar/x"].
   * Presence of any entry flips extension tools to an explicit allowlist. */
  extSelectors?: string[];
  mcpToolPatterns?: string[];
  /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
  disallowedTools?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  extensions: true | string[] | false;
  /** Extension-name denylist applied after the `extensions:` include set. Exclude wins.
   * Plain canonical names only (case-insensitive); no paths, no wildcard. */
  excludeExtensions?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  skills: true | string[] | false;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  /** Persist this subagent as a normal pi session instead of keeping it in memory only. */
  persistSession?: boolean;
  /** Prompt-cache retention for this agent's model calls; overrides the `cacheRetention` setting. */
  cacheRetention?: CacheRetention;
  /** Write the subagent's .output transcript. Defaults to true; false suppresses only that transcript. */
  outputTranscript?: boolean;
  /** Optional session directory used when persistSession is true. Omitted = pi's normal session location. */
  sessionDir?: string;
  /**
   * Nested delegation, off by default: undefined = no nested tools;
   * "all" = any enabled agent; string[] = only those agent types.
   */
  allowedSubagents?: "all" | string[];
  systemPrompt: string;
  promptMode: "replace" | "append";
  /** Default for spawn: fork parent conversation. undefined = caller decides. */
  inheritContext?: boolean;
  /** Default for spawn: run in background. undefined = caller decides. */
  runInBackground?: boolean;
  /** Default for spawn: no extension tools. undefined = caller decides. */
  isolated?: boolean;
  /** Persistent memory scope — agents with memory get a persistent directory and MEMORY.md */
  memory?: MemoryScope;
  /**
   * Isolation mode — "worktree" runs the agent in a temporary git worktree,
   * "off" refuses one even when the caller asks (frontmatter outranks params).
   */
  isolation?: IsolationMode;
  /** true = this is an embedded default agent (informational) */
  isDefault?: boolean;
  /** false = agent is hidden from the registry */
  enabled?: boolean;
  /**
   * Where this agent was loaded from. `"package"` means an installed pi package
   * declared it (see package-resources.ts) — those files live under pi's install
   * root, so `/agents` treats them as read-only and offers Eject instead of Edit.
   */
  source?: "default" | "project" | "global" | "package";
  /** Path of the .md it was loaded from. Unset for embedded defaults. */
  sourcePath?: string;
}

export type JoinMode = 'async' | 'group' | 'smart';

/**
 * Display mode for the persistent above-editor agent widget.
 * - `all`: show every agent (foreground + background).
 * - `background`: hide foreground agents (they already render inline as the
 *   Agent tool result, #118); show background/queued/scheduled/RPC.
 * - `off`: hide the widget entirely.
 */
export type WidgetMode = 'all' | 'background' | 'off';

/**
 * Prompt-cache retention for subagent model calls: pi's own values, plus
 * `inherit` (the global setting only) to leave pi's default — including its
 * `PI_CACHE_RETENTION` environment variable — in charge.
 */
export type CacheRetentionSetting = CacheRetention | 'inherit';

/**
 * Where a persisted subagent's pi session is created:
 * - `per-parent`: in a folder named after the spawning session's id, beside
 *   that session's file. pi reads its sessions folder one level deep, so
 *   `--continue`, `/resume` and id lookup see only the user's own sessions.
 * - `flat`: pi's own session folder for the agent's cwd, as before: beside
 *   the spawning session's file unless the agent runs in a worktree or pi was
 *   started with `--session-dir`.
 */
export type SessionLayout = 'per-parent' | 'flat';

/**
 * How much of the conversation viewer's transcript is rendered as Markdown.
 * - `off`: every line wraps as literal text, as it did before the mode existed.
 * - `assistant`: assistant text renders as Markdown; tool results stay verbatim
 *   and dim. The default, because assistant text *is* Markdown by contract
 *   while a tool result is arbitrary bytes — a Markdown pass over a log or a
 *   diff eats `#` from shell comments, swallows a `---` line into a setext
 *   heading, re-fences indented output and redraws `| a | b |` as a table.
 *   (Ordered-list renumbering is the one such rewrite actively suppressed —
 *   see `MARKDOWN_OPTIONS` — because it silently changes data, not layout.)
 * - `all`: tool results render as Markdown too, for tools that genuinely emit
 *   it (#210's `ctx_execute`), accepting the rewrites above on ones that don't.
 */
export type ViewerMarkdownMode = 'off' | 'assistant' | 'all';

/**
 * How `@handle message` starts an agent that is not already running.
 * - `model`: inject Claude Code's `agent_mention` reminder and let the main
 *   model spawn it with the `Agent` tool, which is what Claude Code does.
 * - `direct`: spawn it here, immediately, with the typed message as its prompt
 *   and no main-model turn spent.
 * - `off`: `@` means only "attach a file" again.
 *
 * Messaging a running agent and resuming a finished one are direct in every
 * mode — Claude Code only differs from us on the *new* invocation.
 */
export type AgentMentionMode = 'model' | 'direct' | 'off';

/**
 * What survives a record's eviction so `@handle` keeps working. The live record
 * is discarded after ~10 minutes, but the pi session it wrote is still on disk,
 * and this is the little that is needed to find and describe it again.
 */
export interface AgentTombstone {
  work?: WorkBinding;
  cwd?: string;
  handle: string;
  alias?: string;
  id: string;
  type: SubagentType;
  description: string;
  /** Always set — a record with no session file is never tombstoned. */
  sessionFile: string;
  completedAt: number;
  /** Terminal status the record died with, so a late collection can be honest about it. */
  status: AgentStatus;
  /** Who or what ended it, when that wasn't a clean completion. */
  stopReason?: StopReason;
  /** The worktree this result lived in is gone, so it cannot be resumed. */
  worktreeLost?: boolean;
  contextGuard?: ContextGuardState;
  contextAborted?: boolean;
  /** This run received the context guard's wrap-up warning. */
  contextSteered?: boolean;
  /**
   * The run's final output. Kept so a result collected after eviction returns
   * the work instead of `Agent not found` — the failure that made every sibling
   * of a two-hour barrier unretrievable.
   */
  result?: string;
  error?: string;
  toolUses: number;
  startedAt: number;
}

/**
 * What `@handle` resolved to: an agent still in memory, or the remains of one
 * whose conversation can be reopened from disk.
 */
export type MentionResolution =
  | { kind: "live"; record: AgentRecord }
  | { kind: "tombstone"; entry: AgentTombstone };

/** Which concurrency pool a run is charged to. */
export type Pool = "background" | "foreground";

export interface AgentRecord {
  id: string;
  work?: WorkBinding;
  workLaunch?: WorkLaunch;
  type: SubagentType;
  /**
   * Typeable name for the `@handle message` prompt mention, derived from the
   * agent type and numbered when siblings collide (`explore`, `explore-2`).
   * Top-level agents only — nested children are hidden from every top-level
   * surface, so nothing can address them.
   */
  handle?: string;
  /**
   * A second, memorable handle from the spawner's `name` (`@auth-audit`), drawn
   * from the same namespace as `handle` so the two can never collide. Purely
   * additive: `handle` is assigned regardless, so a named agent stays reachable
   * by its type and `@explore` never comes to mean "start another one".
   */
  alias?: string;
  description: string;
  status: AgentStatus;
  /**
   * Why a non-completing run ended. `stopped` alone conflated a human pressing
   * stop, a cross-extension RPC abort, a settling parent aborting its children,
   * and `session_shutdown` — and rendered all four as "STOPPED BY THE USER",
   * so a shutdown could masquerade as human intervention.
   */
  stopReason?: StopReason;
  /** Set when `status === "error"`: whether the provider was overloaded or the run itself failed. */
  failureKind?: RunFailureKind;
  /** Context guard state retained through compaction and resume. */
  contextGuard?: ContextGuardState;
  /** A hard context ceiling ended this run; partial output remains available. */
  contextAborted?: boolean;
  /** This run received the context guard's wrap-up warning. */
  contextSteered?: boolean;
  result?: string;
  error?: string;
  toolUses: number;
  startedAt: number;
  /** Latest wall-clock evidence that this run made progress. */
  lastProgressAt?: number;
  completedAt?: number;
  session?: AgentSession;
  abortController?: AbortController;
  promise?: Promise<string>;
  /**
   * A caller is awaiting this agent inline (`spawnAndWait`) — what
   * `maxConcurrentForeground` bounds. Distinct from `isBackground === false`,
   * which says only that the agent has an inline result surface: a detached
   * cross-extension RPC spawn is foreground by that measure and yet blocks
   * nobody, so it takes no slot.
   *
   * Cleared when the inline caller stops waiting: by `sendToBackground`, or
   * when the run settles.
   */
  blocking?: boolean;
  /**
   * The concurrency pool this run's slot is charged to, set once when it
   * starts. `settleRun` releases exactly this; `sendToBackground` is the only
   * thing that moves it, together with the counters.
   */
  chargedPool?: Pool;
  /**
   * Removes the listener that stops this run when its caller's signal aborts.
   * At most one is armed at a time — queueing arms one, starting replaces it.
   */
  detachParentAbort?: () => void;
  /**
   * Present only while the record is "queued": resolves when it leaves the
   * queue, started or aborted. `spawnAndWait` waits on this because a queued
   * record has no `promise` yet. Always resolves, never rejects — a rejection
   * would escape into the caller's tool `execute` and take down pi's whole
   * Promise.all tool batch.
   */
  startGate?: Promise<void>;
  groupId?: string;
  joinMode?: JoinMode;
  /** Set when result was already consumed via get_subagent_result — suppresses completion notification. */
  resultConsumed?: boolean;
  /** Steering messages queued before the session was ready. */
  pendingSteers?: string[];
  /** Worktree info if the agent is running in an isolated worktree. */
  worktree?: { path: string; branch: string; baseSha: string; workPath: string };
  /** Worktree cleanup result after agent completion. */
  worktreeResult?: { hasChanges: boolean; branch?: string; path?: string; error?: string };
  /** The tool_use_id from the original Agent tool call. */
  toolCallId?: string;
  /** Path to the streaming output transcript file. */
  outputFile?: string;
  /**
   * The agent's pi session file, when it was persisted (`persist_session`, or
   * the `rememberAgents` default). Captured so a mention can reopen the
   * conversation after the record itself has been evicted; undefined for an
   * in-memory session, which leaves nothing to reopen.
   */
  sessionFile?: string;
  /** Cleanup function for the output file stream subscription. */
  outputCleanup?: () => void;
  /**
   * Lifetime usage breakdown, accumulated via `message_end` events. Survives
   * compaction. Total = input + output + cacheWrite (cacheRead deliberately
   * excluded — see issue #38). Initialized to zeros at spawn.
   */
  lifetimeUsage: LifetimeUsage;
  /**
   * This agent's own spend, descendants excluded: `lifetimeUsage` also carries
   * the spend nested children double-book into their ancestors. Published as
   * `ownUsage` on the lifecycle events (#442). Optional so records rebuilt from
   * persisted snapshots, which never carried it, stay valid.
   */
  ownUsage?: LifetimeUsage;
  /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
  compactionCount: number;
  /**
   * Whether this agent runs in the background. Tri-state, initialized at spawn
   * from `SpawnOptions.isBackground`, flipped `false` → `true` by
   * `sendToBackground`, and set for each resume of the agent: `true` for a
   * background resume, `false` for a foreground one. `true` = background, `false` =
   * foreground (has an inline Agent tool-result surface), `undefined` = the
   * caller never declared it (e.g. a cross-extension RPC spawn, which is detached
   * and has no inline surface). The widget's background-only filter keys off this
   * — and excludes only explicit `false`, so `undefined` agents stay visible.
   * Reliable across ALL spawn paths, unlike the UI-only `invocation` snapshot,
   * which only the Agent-tool path populates.
   */
  isBackground?: boolean;
  /** Requested params and effective session settings, shared by every UI surface. */
  invocation?: AgentInvocation;
  /** Nesting depth: top-level subagent = 1. */
  depth?: number;
  /**
   * The validated `StructuredOutput` payload, as canonical JSON.
   *
   * Set only when the spawn asked for a schema. Separate from `result` because
   * `result` is prose for a reader — previewed in the widget, written to the
   * transcript, and appended to with the worktree branch note — and JSON that
   * has been appended to no longer parses.
   */
  structuredJson?: string;
  /** Whether the child needed the extra structured-output prompt. */
  structuredRetried?: boolean;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /**
   * The workflow run that owns this child, when a workflow spawned it.
   *
   * Owned the same way a nested child is owned by its parent: filtered out of
   * every top-level surface, and outside the `maxConcurrent` pool. See
   * `isTopLevelAgent`.
   */
  workflowId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /**
   * Session id of the root (main) session this branch descends from. Nested
   * spawns inherit it so their transcripts file under the same session
   * directory as their ancestors' instead of the child session's own id.
   */
  rootSessionId?: string;
}

/**
 * What a session reports as its level: pi's `ThinkingLevel` plus the `"off"` a
 * model with thinking disabled reports. Display-only — spawning still takes a
 * `ThinkingLevel`, so this widening cannot leak into an invocation.
 */
export type EffectiveThinkingLevel = ThinkingLevel | "off";

export interface AgentInvocation {
  /** Short display name, updated from the actual child session. */
  modelName?: string;
  /** Canonical effective provider/id. */
  modelId?: string;
  thinking?: ThinkingLevel | "off";
  /** Original request, retained even when an alias resolves or Pi clamps it. */
  requestedModel?: string;
  /** Resolved request identity, so honored aliases do not disclose a mismatch. */
  requestedModelId?: string;
  requestedThinking?: ThinkingLevel | "off";
  maxTurns?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  runInBackground?: boolean;
  isolation?: IsolationMode;
}

/** Details attached to custom notification messages for visual rendering. */
export interface NotificationDetails {
  id: string;
  description: string;
  status: string;
  toolUses: number;
  turnCount: number;
  maxTurns?: number;
  totalTokens: number;
  /**
   * Estimated cost in USD, from pi's per-message `usage.cost.total`. Always
   * populated (0 when the model has no pricing); the renderer decides whether
   * to show it, per the `showCost` setting.
   */
  totalCost?: number;
  durationMs: number;
  outputFile?: string;
  error?: string;
  resultPreview: string;
  /**
   * Set on the notice about work a previous session lost. Saved in the session,
   * it is what keeps a later session from reporting the same loss again.
   */
  lostWork?: true;
  /** Additional agents in a group notification. */
  others?: NotificationDetails[];
}

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}

/**
 * A subagent spawn registered to fire on a schedule.
 *
 * Stored at `<cwd>/.pi/subagent-schedules/<sessionId>.json`. Session-scoped:
 * survives `/resume` but resets on `/new`, mirroring pi-chonky-tasks.
 */
export interface ScheduledSubagent {
  id: string;
  /** Unique within store. Defaults to `description`. */
  name: string;
  description: string;
  /** Raw user input — cron expr | "+10m" | ISO | "5m". */
  schedule: string;
  scheduleType: "cron" | "once" | "interval";
  /** Computed at create time for interval/once. */
  intervalMs?: number;

  // spawn params (subset of Agent tool params; no inherit_context, no resume)
  cwd?: string;
  work?: WorkBinding;
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  context_warn_percent?: number;
  context_stop_percent?: number;
  isolated?: boolean;
  isolation?: IsolationMode;

  // state
  enabled: boolean;
  /** ISO timestamp. */
  createdAt: string;
  lastRun?: string;
  lastStatus?: "success" | "error" | "running" | "skipped";
  /** Refreshed on every fire and on store load. */
  nextRun?: string;
  runCount: number;
  /** Last allocated dispatch occurrence; persisted before spawn, not on settlement. */
  occurrenceCount?: number;
}

export interface ScheduleStoreData {
  /** For future migrations. */
  version: 1;
  jobs: ScheduledSubagent[];
}
