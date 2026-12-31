/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  type InlineExtension,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "./agent-types.js";
import { getCacheRetention, installCacheRetention } from "./cache-retention.js";
import { runInChildSessionContext } from "./child-context.js";
import { buildParentContext, extractText } from "./context.js";
import { ContextGuard, type ContextGuardState, type ContextThresholds, getContextGuardDefaults, resolveContextThresholds, setContextGuardDefaults } from "./context-guard.js";
import { loadCustomAgents } from "./custom-agents.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { chooseUnpinnedHelper, UNPINNED_HELPER_REFUSAL } from "./helper-model-policy.js";
import { managedSessionName } from "./managed-session-name.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { createNestedSubagentTools, formatChildCompletions, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { projectReadScopes, samePath, sharedWorkspaceRoot } from "./project-scope.js";
import { buildAgentPrompt, inheritableParentPrompt, type PromptExtras } from "./prompts.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import type { AgentCapabilityAdditions, AgentConfig, EffectiveThinkingLevel, SessionLayout, SubagentType, } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  WORKFLOW: "SubagentWorkflow",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
} as const;

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest actually
 * lists this entry. That "declares this entry" check is deliberate: our own test
 * fixtures live under this repo, whose root manifest declares `./src/index.ts`
 * as `@tintinweb/pi-subagents`, so a looser rule would misattribute every
 * co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath: string): string | undefined {
  // `builtin:<name>` names no file; climbing from it would read the process cwd's manifest.
  if (extPath.startsWith("builtin:")) return undefined;
  const entry = resolve(extPath);
  let dir = dirname(extPath);
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") return undefined;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => typeof e === "string" && resolve(dir, e) === entry)
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      return short.toLowerCase();
    }
    return undefined;
  }
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
    if (!isPathEntry) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Resolve compiled extensions from the shared workspace root (`REPO_HOME` /
 * `CLAUDE_HOME`) that match the child's requested `extensions:` allowlist when
 * the child runs in an external repository, worktree, or subfolder that does
 * not carry `<configCwd>/.pi/extensions-dist`.
 */
function sharedWorkspaceExtensionPaths(
  configCwd: string,
  keepNames: ReadonlySet<string>,
  loadAll: boolean,
  excludeNames: ReadonlySet<string>,
  projectTrusted: boolean,
): string[] {
  if (!projectTrusted || (!loadAll && keepNames.size === 0)) return [];
  const shared = sharedWorkspaceRoot();
  if (!shared || samePath(resolve(configCwd), shared)) return [];
  const sharedPiDir = resolve(shared, ".pi");
  const settingsPath = join(sharedPiDir, "settings.json");
  if (!existsSync(settingsPath)) return [];
  let rawExtensions: unknown;
  try {
    rawExtensions = (JSON.parse(readFileSync(settingsPath, "utf8")) as { extensions?: unknown }).extensions;
  } catch {
    return [];
  }
  if (!Array.isArray(rawExtensions)) return [];
  const out: string[] = [];
  for (const entry of rawExtensions) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith("!") || trimmed.startsWith("-") || trimmed.startsWith("builtin:")) continue;
    const rel = trimmed.replace(/^\+/, "").replace(/^\.\//, "");
    const candidate = resolve(sharedPiDir, rel);
    const inside = relative(sharedPiDir, candidate);
    if (!inside || inside.startsWith("..") || isAbsolute(inside) || !existsSync(candidate)) continue;
    if (existsSync(resolve(configCwd, ".pi", rel))) continue;
    const canons = extensionCanonicalNames(candidate);
    if (canons.some((n) => excludeNames.has(n))) continue;
    if (loadAll || canons.some((n) => keepNames.has(n))) out.push(candidate);
  }
  return out;
}

/** Fixed security floor from Git's canonical checkout, never a model-supplied path. */
function boundWorkGuardPath(cwd: string): string {
  const root = projectReadScopes(cwd)[0];
  const gitEntry = join(root, ".git");
  const readPointer = (path: string): string => {
    if (statSync(path).size > 8192) throw new Error("Work Git identity pointer is oversized.");
    return readFileSync(path, "utf8").trim();
  };
  let commonGitDir = gitEntry;
  if (statSync(gitEntry).isFile()) {
    const pointer = /^gitdir: (.+)$/.exec(readPointer(gitEntry));
    if (!pointer) throw new Error("Work Git identity pointer is invalid.");
    const gitDir = resolve(root, pointer[1]);
    commonGitDir = resolve(gitDir, readPointer(join(gitDir, "commondir")));
  }
  commonGitDir = realpathSync(commonGitDir);
  if (basename(commonGitDir) !== ".git" || !statSync(commonGitDir).isDirectory()) throw new Error("Work canonical Git identity is invalid.");
  const expected = join(dirname(commonGitDir), ".pi", "extensions-dist", "work-agent-binding.js");
  const canonical = realpathSync(expected);
  if (canonical !== expected || !statSync(canonical).isFile()) throw new Error("Work guard must be the canonical compiled entry.");
  return canonical;
}

/** Refresh shared root definitions only after the manager admits this Work launch. */
export function workBoundAgentConfig(cwd: string, selected: AgentConfig | undefined, bound: boolean): AgentConfig | undefined {
  if (!bound || !selected?.sourcePath) return selected;
  const root = projectReadScopes(cwd)[0];
  const source = resolve(selected.sourcePath);
  if (dirname(source) !== resolve(root, ".claude", "agents")) return selected;
  const canonicalRoot = dirname(dirname(dirname(boundWorkGuardPath(cwd))));
  const expected = resolve(canonicalRoot, ".claude", "agents", basename(source));
  if (source === expected || !existsSync(expected)) return selected;
  if (realpathSync(expected) !== expected) throw new Error("Work shared agent definition must be canonical.");
  const replacement = loadCustomAgents(canonicalRoot, true).get(selected.name);
  if (!replacement || resolve(replacement.sourcePath ?? "") !== expected || replacement.enabled === false) {
    throw new Error("Work shared agent definition identity changed or is disabled.");
  }
  return replacement;
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
  session: AgentSession,
  ctx: {
    loader: DefaultResourceLoader;
    toolNames: string[];
    disallowedSet: Set<string> | undefined;
    extNames: Set<string>;
    narrowing: Map<string, Set<string>>;
    /**
     * Injected `customTools` to keep active regardless of the built-in list.
     *
     * Two kinds arrive here and they are blocked for different reasons: opt-in
     * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
     * StructuredOutput is simply not a built-in, so neither survives a `keep`
     * seeded from `toolNames`.
     */
    readmitToolNames: Set<string>;
    /** Receives the scope check the child's nested-call gate extension applies. */
    nestedCallGate: NestedCallGate;
  },
): void {
  const { loader, toolNames, disallowedSet, extNames, narrowing, readmitToolNames, nestedCallGate } = ctx;

  // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
  // selector is present, extension tools become an explicit allowlist — a loaded
  // extension not named by a selector contributes nothing (its handlers still ran),
  // and `ext:foo/bar` narrows `foo` to just `bar`.
  const inScope = (): Set<string> => {
    const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
    const optInActive = extNames.size > 0;
    for (const extension of loader.getExtensions().extensions) {
      const canons = extensionCanonicalNames(extension.path);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const name of extension.tools.keys()) {
        if (narrowed && !narrowed.has(name)) continue;
        if (disallowedSet?.has(name)) continue;
        keep.add(name);
      }
    }
    for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
    // Injected tools are legitimately active for this agent — re-admit them so
    // the renarrow keeps them in the active set and beforeToolCall doesn't
    // block them. Already vetted against `disallowed_tools` by the caller,
    // which is the only place that knows which kind may be taken back.
    for (const name of readmitToolNames) keep.add(name);
    return keep;
  };

  // Names this agent selects explicitly: its built-ins, injected tools, and
  // `ext:foo/bar` narrowings. pi activates a named tool even when it is
  // `defaultActive: false`, as `--tools` does.
  const named = new Set([...toolNames, ...readmitToolNames, ...[...narrowing.values()].flatMap((s) => [...s])]);

  // Activate what pi itself would: only tools declared to the model (`direct`/
  // `model-only` exposure), and of those only named ones or ones not opted out
  // with `defaultActive: false`. `codemode`/`deferred` tools (pi's MCP tools by
  // default) stay undeclared until their extension or `tool_search` activates
  // them — so an already-active tool is kept, or turn_end would undo that.
  const renarrow = () => {
    const allowed = inScope();
    const current = session.getActiveToolNames();
    const active = new Set(current);
    const next = session
      .getAllTools()
      .filter(({ name, exposure = "direct" }) => {
        if (!allowed.has(name)) return false;
        if (active.has(name)) return true;
        if (exposure !== "direct" && exposure !== "model-only") return false;
        return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
      })
      .map((t) => t.name);
    // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
    // the no-op that steady-state turns would otherwise pay for every turn.
    if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
      session.setActiveToolsByName(next);
    }
  };

  // Activate what registered during session_start (eager MCP servers); pi would
  // otherwise leave only its four default built-ins active at turn 1.
  renarrow();

  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") renarrow();
  });

  nestedCallGate.allows = (name) => inScope().has(name);

  const priorBeforeToolCall = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    if (!inScope().has(context.toolCall.name)) {
      return {
        block: true,
        reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
      };
    }
    return priorBeforeToolCall?.(context, signal);
  };
}

/** Set once the child's tool scope is installed; until then the gate admits everything. */
type NestedCallGate = { allows?: (name: string) => boolean };

/**
 * Inline extension that applies the subagent's tool scope to calls a tool makes
 * through `ctx.executeTool()` — codemode scripts calling MCP tools. pi runs those
 * past extensions' `tool_call` handlers only, never `agent.beforeToolCall`, and
 * every registered `codemode`/`deferred` tool is callable there whether or not
 * it is in scope.
 */
const SCOPE_GATE_NAME = "pi-subagents-scope";

function scopeGateExtension(gate: NestedCallGate): InlineExtension {
  return {
    name: SCOPE_GATE_NAME,
    hidden: true,
    factory: (ext) => {
      ext.on("tool_call", (event) =>
        gate.allows?.(event.toolName) === false
          ? { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` }
          : undefined,
      );
    },
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;
/** Project defaults for context warning and hard-stop thresholds. */
export function setDefaultContextThresholds(warn: number | undefined, stop: number | undefined): void {
  setContextGuardDefaults(warn, stop);
}
export function getDefaultContextThresholds(): ContextThresholds {
  return getContextGuardDefaults();
}
export function resolveEffectiveContextThresholds(warn?: number, stop?: number): ContextThresholds {
  return resolveContextThresholds({ warn, stop }, undefined, undefined);
}

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
  return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/**
 * Wall-clock ceiling on one agent RUN, in ms. `undefined`/`0` = unlimited,
 * matching the `defaultMaxTurns` convention.
 *
 * The turn budget is not a time budget: a run stalled on an overloaded provider
 * burns no turns and so was bounded by nothing at all. Floored at a second so a
 * mistyped `50` can't end every run before its first tool call.
 */
export function normalizeRunDeadlineMs(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.min(MAX_RUN_DEADLINE_MS, Math.max(MIN_RUN_DEADLINE_MS, n));
}

const MIN_RUN_DEADLINE_MS = 1_000;
const MAX_RUN_DEADLINE_MS = 24 * 60 * 60_000;

let defaultRunDeadlineMs: number | undefined;

/** Project default run deadline. undefined = unlimited. */
export function getDefaultRunDeadlineMs(): number | undefined { return defaultRunDeadlineMs; }
/** Set the project default run deadline. undefined or 0 = unlimited. */
export function setDefaultRunDeadlineMs(n: number | undefined): void {
  defaultRunDeadlineMs = normalizeRunDeadlineMs(n);
}

/** The deadline a run will actually enforce: caller's value, else the project default. */
export function resolveEffectiveRunDeadlineMs(explicit?: number): number | undefined {
  return normalizeRunDeadlineMs(explicit ?? defaultRunDeadlineMs);
}

/** An armed run deadline: whether it fired, and how to stand it down. */
export interface RunDeadline {
  timedOut: () => boolean;
  expired: Promise<void>;
  cancel: () => void;
}

/**
 * Arm a wall-clock deadline that aborts the run when it elapses.
 *
 * `abort` is called at most once and its throw is swallowed: a session torn
 * down mid-abort is exactly the case where an exception here would leave the
 * run reported as a clean completion. The fact that the deadline fired is
 * recorded either way — that is the part the caller acts on.
 */
export function armRunDeadline(deadlineMs: number | undefined, abort: () => void): RunDeadline {
  if (deadlineMs == null) {
    return { timedOut: () => false, expired: new Promise(() => {}), cancel: () => {} };
  }
  let fired = false;
  let expire!: () => void;
  const expired = new Promise<void>((resolve) => { expire = resolve; });
  const timer = setTimeout(() => {
    fired = true;
    expire();
    try { abort(); } catch { /* a half-disposed session must not hide the timeout */ }
  }, deadlineMs);
  timer.unref?.();
  return {
    timedOut: () => fired,
    expired,
    cancel: () => clearTimeout(timer),
  };
}

/**
 * Where a persisted subagent session is created, from the `sessionLayout`
 * setting. `per-parent` by default: pi reads its sessions folder one level
 * deep, so a child saved in a folder of its own stays out of `--continue`,
 * `/resume` and id lookup, which then show only the user's conversations.
 */
let sessionLayout: SessionLayout = "per-parent";

/** Where persisted subagent sessions are created. */
export function getSessionLayout(): SessionLayout { return sessionLayout; }
/** Set where persisted subagent sessions are created. */
export function setSessionLayout(layout: SessionLayout): void { sessionLayout = layout; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel?: string,
): Model<any> | undefined {
  if (configModel) {
    const slashIdx = configModel.indexOf("/");
    if (slashIdx !== -1) {
      const provider = configModel.slice(0, slashIdx);
      const modelId = configModel.slice(slashIdx + 1);

      // Build a set of available model keys for fast lookup
      const available = registry.getAvailable?.();
      const availableKeys = available
        ? new Set(available.map((m: any) => `${m.provider}/${m.id}`))
        : undefined;
      const isAvailable = (p: string, id: string) =>
        !availableKeys || availableKeys.has(`${p}/${id}`);

      const found = registry.find(provider, modelId);
      if (found && isAvailable(provider, modelId)) return found;
    }
  }

  return parentModel;
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface RunOptions extends AgentCapabilityAdditions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
  agentId?: string;
  model?: Model<any>;
  maxTurns?: number;
  /** Per-dispatch context guard overrides; omitted values use project defaults. */
  contextWarnPercent?: number;
  contextStopPercent?: number;
  /** Persisted guard state from the owning record, retained across compaction/resume. */
  contextGuardState?: ContextGuardState;
  onContextGuardChange?: (state: ContextGuardState) => void;
  /** Wall-clock ceiling for this run, in ms. 0/undefined = fall back to the project default. */
  runDeadlineMs?: number;
  signal?: AbortSignal;
  /** Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. */
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: EffectiveThinkingLevel;
  /**
   * Reopen this pi session file rather than starting an empty conversation.
   * `createAgentSession` seeds itself from whatever its SessionManager holds,
   * so pointing it at an existing file rehydrates that agent's history and the
   * prompt continues it. Everything else — tools, model, system prompt, turn
   * caps — is still resolved from the agent type, so the continuation runs
   * under the type's *current* definition, not the one the original run used.
   */
  resumeSessionFile?: string;
  /**
   * True when another agent spawned this one. Only top-level agents get a
   * handle, so only they can be reopened by name — which is the whole reason
   * `rememberAgents` persists a session at all. A nested run's transcript would
   * be unreachable by anything, so it stays in memory unless its own
   * frontmatter asks otherwise.
   */
  nested?: boolean;
  /**
   * True when a workflow run spawned this agent. Its final text is the value
   * `agent()` resolves to rather than a report a person reads, and the prompt
   * says so — but only when `structuredOutput` is unset, since that child
   * already has a `StructuredOutput` tool to answer through and two competing
   * "this is how you return your answer" instructions is worse than one.
   */
  workflow?: boolean;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Directory the worktree copy was created from. Set only when `cwd` points
   * into a worktree — the prompt then tells the agent to stay in the copy
   * instead of following the inherited parent prompt back to the main tree.
   */
  worktreeBase?: string;
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. The manager sets
   * this to the parent session's cwd when `SpawnOptions.cwd` points the
   * working directory elsewhere — the agent works *there* but carries the
   * parent project's config (the target's `.pi` extensions never execute).
   *
   * WARNING for future callers: if you pass `cwd` pointing at a directory the
   * user didn't open, you almost certainly must pass `configCwd` too —
   * omitting it makes the target's `.pi` extensions execute in this process.
   * (Worktree isolation is the one intentional exception: its copy IS the
   * parent's repo, so config resolving inside it is correct.)
   */
  configCwd?: string;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void | Promise<void>;
  /** Bound launches authorize the child before extension session_start handlers. */
  bindBeforeExtensions?: boolean;
  /** Lifecycle observations are called before their corresponding side effect. */
  onPromptDelivered?: () => void;
  onModelAttemptStart?: () => void;
  onToolDispatch?: () => void;
  onResultProduced?: () => void;
  onStartupEffectsObserved?: (absent: boolean) => void;
  /** Reports whether a startup failure synchronously disposed the child. */
  onSessionFenced?: (fenced: boolean) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called once per assistant message_end with that message's usage delta.
   * Lets callers maintain a lifetime accumulator that survives compaction
   * (which replaces session.state.messages and resets stats-derived sums).
   *
   * `cost` is pi's own `usage.cost.total` for that message — priced from the
   * model's rates, so it is 0 (not missing) for a model pi has no pricing for.
   * We never price anything ourselves; every dollar figure this extension shows
   * or reports traces back to this field.
   */
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * Make this child report through a `StructuredOutput` tool built from this
   * schema, and put the validated payload on {@link RunResult.structuredJson}.
   *
   * Already compiled by the caller, so a schema this runtime cannot validate
   * fails at the call that wrote it rather than inside the child.
   */
  structuredOutput?: CompiledSchema;
  /** Runtime bridge for opt-in child-safe nested delegation. */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the run's wall-clock deadline elapsed and aborted it. */
  timedOut: boolean;
  /** True when the context hard ceiling stopped the run. */
  contextAborted: boolean;
  /** True when this run received the context guard's wrap-up warning. */
  contextSteered: boolean;
  contextGuardState: ContextGuardState;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON, when the caller
   * asked for a schema and the child produced one.
   *
   * Deliberately not folded into {@link responseText}: `record.result` picks up
   * a worktree branch note on the way out, which would leave the caller with
   * unparseable JSON, and merging the two would make "produced structured
   * output" indistinguishable from "happened to answer in JSON".
   */
  structuredJson?: string;
  /** Whether the extra structured-output prompt had to be sent. */
  structuredRetried?: boolean;
}

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // message_start also fires for user and toolResult messages — resetting on
    // those would wipe assistant text already collected. Reset only when a new
    // ASSISTANT message begins, so getText() is the last assistant message's text.
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
  });
  return { getText: () => text, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). Defaults to 0 (a
 * fresh spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Three failure shapes, all keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "aborted": the run was cut short, e.g. an extension inside the
 *     child called `ctx.abort()` (#494). Aborts this extension causes still
 *     settle as "stopped" (parent/user stop) or "aborted" (turn limit): the
 *     manager's `settleOutcome` ranks both above a failure.
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
function finalTurnError(session: AgentSession, startIndex = 0): string | undefined {
  const msg = finalAssistant(session, startIndex);
  if (msg?.stopReason === "error") return msg.errorMessage?.trim() || "provider error with no output";
  if (msg?.stopReason === "aborted") return msg.errorMessage?.trim() || "run was aborted";
  if (msg?.stopReason === "length" && !extractText(msg.content).trim()) {
    return "run hit the output token limit before producing any text";
  }
  return undefined;
}

/** The last assistant message at or after `startIndex`: how this invocation's final turn ended. */
function finalAssistant(session: AgentSession, startIndex: number): AssistantMessage | undefined {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role === "assistant") return msg;
  }
  return undefined;
}

/** The agent whose own nested children a run drains, and the manager that holds them. */
export interface ChildDrain {
  manager: NestedAgentManager;
  parentAgentId: string;
}

/**
 * The run's own bounds, as the drain sees them. The fork enforces the turn
 * limit, wall-clock deadline and context guard inline in `runAgent` /
 * `resumeAgent`, so the drain asks the run instead of observing it itself.
 */
interface DrainControl {
  /** True once the run must not take another turn: turn limit, deadline or context stop. */
  stopped(): boolean;
  /** One further turn, under the run's deadline race and prompt-delivery observation. */
  prompt(text: string, options?: { expandPromptTemplates?: boolean }): Promise<void>;
  /** Resolves when the run's wall-clock deadline passes. */
  expired: Promise<unknown>;
}

/**
 * Keep an agent's run open while background children it started are still
 * running, and hand it each batch of their results as a further turn — the
 * main session's headless drain, one level down. Without it the run ends
 * first, the manager stops the children, and their work is lost while the
 * agent's answer calls them "running".
 *
 * Results the agent already read (`get_subagent_result`, an inline resume)
 * are marked consumed and not sent again; neither are children started before
 * `since` — a resume's earlier, cut-short run owned those, and the agent can
 * still fetch them by id. Ends when nothing is pending, the run is stopped
 * (signal, turn limit, deadline, context guard), or its last turn failed; the
 * manager's `abortOwnedChildren` then stops whatever is left, as before.
 */
async function drainChildren(
  session: AgentSession,
  drain: ChildDrain | undefined,
  control: DrainControl,
  signal: AbortSignal | undefined,
  startIndex: number,
  since: number,
): Promise<void> {
  if (!drain) return;
  while (!control.stopped() && signal?.aborted !== true && finalTurnError(session, startIndex) === undefined) {
    const unread = drain.manager.settledChildren(drain.parentAgentId)
      .filter(r => !r.resultConsumed && r.startedAt >= since);
    if (unread.length > 0) {
      for (const r of unread) r.resultConsumed = true;
      await control.prompt(formatChildCompletions(unread));
      continue;
    }
    // No prompt is active while it waits, so pi only queues a steer (the
    // record still says "running", so steering is accepted). Run it as the next
    // turn rather than leave it until a child finishes. Already expanded when
    // it was queued, hence no second expansion.
    if (session.getSteeringMessages().length > 0) {
      await control.prompt(session.clearQueue().steering.join("\n\n"), { expandPromptTemplates: false });
      continue;
    }
    let unsubscribe = () => {};
    const steered = new Promise<void>(resolve => {
      unsubscribe = session.subscribe(event => {
        if (event.type === "queue_update" && event.steering.length > 0) resolve();
      });
    });
    try {
      const childPending = drain.manager.waitForChild(drain.parentAgentId);
      const woke = await abortable(
        Promise.race([childPending, steered.then(() => true), control.expired.then(() => false)]),
        signal,
      );
      if (!woke) return;
    } catch {
      return; // stopped while waiting: the settle path stops the children
    } finally {
      unsubscribe();
    }
  }
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

/** Observe extension startup as clean only after binding returns successfully. */
export async function bindExtensionsWithStartupObservation(
  session: AgentSession,
  noExtensions: boolean,
  observe: ((absent: boolean) => void) | undefined,
  onError: (error: { extensionPath: string }) => void,
): Promise<void> {
  observe?.(false);
  await session.bindExtensions({ onError });
  if (noExtensions) observe?.(true);
}

function reopenSession(file: string, parentSessionFile: string | undefined, sessionDir: string | undefined): SessionManager {
  const opened = SessionManager.open(file, sessionDir);
  const owner = opened.getHeader()?.parentSession;
  if (owner === undefined || owner === parentSessionFile) return opened;
  return SessionManager.forkFrom(file, opened.getCwd(), sessionDir, { parentSession: parentSessionFile });
}

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = options.cwd ?? ctx.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd.
  // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
  const configCwd = options.configCwd ?? effectiveCwd;
  const selected = getAgentConfig(type);
  const agentConfig = workBoundAgentConfig(configCwd, selected, !!options.bindBeforeExtensions);
  const config = agentConfig ?? getConfig(type);

  const env = await detectEnv(options.pi, effectiveCwd);

  // Get parent system prompt for append-mode agents
  const parentSystemPrompt = inheritableParentPrompt(ctx.getSystemPrompt(), ctx.cwd);

  // Build prompt extras (memory, skill preloading)
  const extras: PromptExtras = {};
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

  const isolated = agentConfig?.isolated ?? options.isolated;
  // Per-run additions are derived locally; the registered agent definition is
  // never mutated, so concurrent and later runs retain their original scope.
  const addedTools = options.tools ?? [];
  const addedBuiltinTools = addedTools.filter((name) => !name.startsWith("ext:"));
  const addedExtSelectors = addedTools.filter((name) => name.startsWith("ext:"));
  const unique = (values: string[]) => [...new Set(values)];

  // Resolve extensions/skills: isolated overrides all per-run additions.
  const extensions = isolated
    ? false
    : options.extensions?.length
      ? unique([...(config.extensions === true ? ["*"] : Array.isArray(config.extensions) ? config.extensions : []), ...options.extensions])
      : config.extensions;
  // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
  // isolation is an intentional override, not a misconfiguration.
  const excludeExtensions = isolated ? undefined : config.excludeExtensions;
  const skills = isolated
    ? false
    : options.skills?.length
      ? unique([...(Array.isArray(config.skills) ? config.skills : []), ...options.skills])
      : config.skills;

  // Named skills are preloaded; `skills: true` still leaves normal discovery on.
  if (Array.isArray(skills) && skills.length > 0) {
    const loaded = preloadSkills(skills, configCwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  let toolNames = unique([...(agentConfig?.builtinToolNames ?? getToolNamesForType(type)), ...addedBuiltinTools]);

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  if (agentConfig?.memory) {
    const existingNames = new Set(toolNames);
    const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
    const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = getMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = getReadOnlyMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    }
  }

  const disallowedSet = agentConfig?.disallowedTools
    ? new Set(agentConfig.disallowedTools)
    : undefined;

  // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
  // set `allowed_subagents` and a nestedRuntime was provided — and never when
  // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
  // scoping below re-admits them explicitly (registry deny + active-set narrow).
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // At (or past) the cap this agent can never spawn, so it can never own a child
  // to fetch from or steer either — inject nothing rather than three tools whose
  // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
  // "nesting off" instead of "nesting always fails".
  const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
    ? options.nestedRuntime
    : undefined;
  // A workflow agent running the built-in general-purpose (what an untyped
  // agent() gets) does not delegate: Claude Code's `workflow-subagent` drops the
  // Agent tool, and the workflow script is what fans out. A custom agent's own
  // `allowed_subagents` still applies.
  const builtinInWorkflow = options.workflow === true && agentConfig?.isDefault === true;
  const nestedTools = agentConfig?.allowedSubagents && nestedRuntime && !isolated && !builtinInWorkflow
    ? createNestedSubagentTools({
        manager: nestedRuntime.manager,
        pi: options.pi,
        parentAgentId: nestedRuntime.parentAgentId,
        depth: nestedRuntime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        allowedSubagents: agentConfig.allowedSubagents,
        configCwd,
      })
    : [];
  const nestedToolNames = new Set(nestedTools.map(tool => tool.name));
  // Only where the built-in general-purpose can actually spawn — not in a
  // workflow, at the depth cap, isolated, or with `Agent` disallowed.
  if (agentConfig?.isDefault && nestedToolNames.has("Agent") && !disallowedSet?.has("Agent")) {
    extras.delegationGuideline = true;
  }

  // Build system prompt from agent config
  let systemPrompt: string;
  if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras);
  } else {
    // Unknown type fallback: spread the canonical general-purpose config (defensive —
    // unreachable in practice since index.ts resolves unknown types before calling runAgent).
    const fallback = DEFAULT_AGENTS.get("general-purpose");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = isolated || config.skills !== true;

  const agentDir = getAgentDir();

  // Extension loading:
  // Local extensions are trusted executable code; these filters scope what the
  // model sees and are not an authenticity check or sandbox.
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
  // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
  // would defeat prompt_mode: replace and isolated: true. Parent context, if
  // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
  // is embedded in systemPromptOverride) or inherit_context (conversation).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload. `isolated` means no extension tools at all.
  const { extNames, narrowing } = parseExtSelectors(
    isolated ? [] : [...(agentConfig?.extSelectors ?? []), ...addedExtSelectors],
  );
  const noExtensions = extensions === false;
  const requiredWorkGuard = options.bindBeforeExtensions ? boundWorkGuardPath(configCwd) : undefined;

  const extensionsSpec = Array.isArray(extensions)
    ? parseExtensionsSpec(extensions, configCwd)
    : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
  // It's only needed when we're neither loading everything without excludes
  // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
  // The child inherits the parent's project-trust decision. pi's SettingsManager
  // defaults to trusted, so without this a subagent in a project the user declined
  // to trust would load its `.pi` extensions and settings, and pi's built-in MCP
  // would start the stdio servers in its `.pi/mcp.json`.
  const projectTrusted = ctx.isProjectTrusted();
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  const inheritedExtPaths = noExtensions
    ? []
    : sharedWorkspaceExtensionPaths(configCwd, keepNames, loadAll, excludeNames, projectTrusted);
  const mergedExtPaths = [
    ...new Set([
      ...(extensionsSpec?.paths ?? []),
      ...inheritedExtPaths,
      ...(requiredWorkGuard ? [requiredWorkGuard] : []),
    ]),
  ];
  const additionalExtensionPaths = mergedExtPaths.length > 0 ? mergedExtPaths : undefined;
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  let discoveredNames: Set<string> | undefined;
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    !requiredWorkGuard && noExtensions
      ? undefined
      : (base) => {
          discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
          return {
            ...base,
            extensions: base.extensions.filter((e) => {
              if (requiredWorkGuard && resolve(e.path) === requiredWorkGuard) return true;
              if (e.path === `<inline:${SCOPE_GATE_NAME}>`) return true; // ours, not the agent's
              const canons = extensionCanonicalNames(e.path);
              // The root namer can guess from input or copy the parent's startup title.
              if (canons.includes("title-session-namer")) return false;
              if (requiredWorkGuard && (noExtensions || canons.includes("work-agent-binding"))) return false;
              if (canons.some((n) => excludeNames.has(n))) return false; // exclude wins
              return loadAll || canons.some((n) => keepNames.has(n));
            }),
          };
        };

  const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
  // That trust covers the parent's project (`configCwd`), not a directory a spawn
  // was sent into. The session answers `ctx.isProjectTrusted()` for its own cwd,
  // which pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session
  // keeps the parent project's settings but reports its cwd as untrusted. The
  // loader keeps the trusted manager: it loads the parent project's extensions.
  const sessionSettingsManager =
    resolve(effectiveCwd) === resolve(configCwd)
      ? settingsManager
      : Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
          isProjectTrusted: () => false,
        });
  const nestedCallGate: NestedCallGate = {};

  const loader = new DefaultResourceLoader({
    settingsManager,
    // pi's CLI hands its built-in extensions to the loader it builds; this one starts
    // with none. Forwarded as `builtin:` resources they load as in the main session —
    // default-on, disabled by `-builtin:<name>` in settings — and the per-agent
    // allowlist filters them like any other extension. pi's `llama.cpp` built-in is
    // CLI-only (not exported). Fresh factories per spawn: MCP state lives in the closure.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
      { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      // Under `noExtensions` the static allowlist gates the registry itself.
      ...(noExtensions ? [] : [scopeGateExtension(nestedCallGate)]),
    ],
    // Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
    // keeps all the built-ins out. Discovered extensions still follow `extensions:`.
    disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
      ? ["codemode", "tool-search", "mcp"]
      : process.argv.includes("--no-mcp")
        ? ["mcp"]
        : undefined,
    cwd: configCwd,
    agentDir,
    noExtensions,
    additionalExtensionPaths,
    extensionsOverride,
    noSkills,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await runInChildSessionContext(() => loader.reload());
  if (requiredWorkGuard && loader.getExtensions().extensions.filter(e => resolve(e.path) === requiredWorkGuard).length !== 1) {
    throw new Error("Work bound-session guard did not load exactly once.");
  }

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  const requestedBuiltinTools = [...(agentConfig?.builtinToolNames ?? []), ...addedBuiltinTools];
  if (requestedBuiltinTools.length) {
    const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
    for (const name of requestedBuiltinTools) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  if (hasExcludes && discoveredNames) {
    for (const name of excludeNames) {
      if (!discoveredNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  if (keepNames.size > 0 || extNames.size > 0) {
    const survivingNames = new Set(
      loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
    );
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  // Resolve model: explicit option > config.model > subscription quota.
  // Unpinned selection never keeps a paid parent. Scope is the parent project.
  let model = options.model ?? resolveDefaultModel(
    ctx.model, ctx.modelRegistry, agentConfig?.model,
  );
  let thinkingLevel: EffectiveThinkingLevel | undefined = options.thinkingLevel ?? agentConfig?.thinking ?? ctx.thinkingLevel;
  if (!options.model && !agentConfig?.model && !options.resumeSessionFile) {
    const choice = chooseUnpinnedHelper({
      registry: ctx.modelRegistry,
      parent: ctx.model,
      parentThinking: ctx.thinkingLevel,
      cwd: options.configCwd ?? ctx.cwd,
      now: Date.now(),
    });
    if (choice?.kind === "refused") throw new Error(UNPINNED_HELPER_REFUSAL);
    if (choice?.kind === "selected") {
      model = choice.model;
      if (options.thinkingLevel == null && agentConfig?.thinking == null) thinkingLevel = choice.thinking;
    }
  }

  // The `agent({ schema })` contract: this child reports its answer by calling
  // StructuredOutput, and `structuredJson` below is what the caller reads. The
  // schema was already compiled by whoever asked for it, so a bad one failed
  // before any of this ran.
  const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
  const structuredTools = options.structuredOutput && structuredCapture
    ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
    : [];
  const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
  // Re-admitted together at every gate below. Kept as one set so a new injected
  // tool cannot be added to some of the three gates and forgotten at the rest.
  //
  // `disallowed_tools` is applied HERE rather than at the gates, because the two
  // kinds answer to it differently: a nested delegation tool is an opt-in the
  // agent's own frontmatter can take back, while StructuredOutput exists only
  // because this call asked for a schema — removing it would make the request
  // unsatisfiable by construction rather than merely restricted.
  const readmitToolNames = new Set([
    ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
    ...structuredToolNames,
  ]);

  // ─── Tool scoping ───────────────────────────────────────────────────────
  //
  // Some extensions register their tools ASYNCHRONOUSLY, long after the
  // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
  // (once its MCP servers connect), context-mode from `before_agent_start`.
  // That is deliberate on their part — eagerly spawning an MCP bridge during
  // extension discovery orphans child processes on pi's non-agent code paths
  // (--help, config, trust probing).
  //
  // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
  // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
  // the active set, and is frozen at construction — a name absent from the
  // snapshot is dropped forever, even once the tool actually registers (#125).
  //
  // Whenever extensions are in play we therefore:
  //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
  //     they register;
  //   - express the name-stable, permanent part of the scope (our own
  //     orchestration tools, built-ins the agent didn't ask for, and
  //     `disallowedTools`) as `excludeTools`, which pi re-applies on every
  //     registry refresh;
  //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
  //     predicate installed after bind — the active set is what the LLM sees,
  //     so a registry tool that is never activated is invisible and uncallable.
  //
  // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
  // async can appear there, and a hard registry gate is the correct boundary.
  const builtinToolNameSet = new Set(toolNames);

  let sessionTools: string[] | undefined;
  let sessionExcludeTools: string[] | undefined;
  if (noExtensions) {
    // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
    // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
    sessionTools = [
      ...toolNames.filter(
        (t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t),
      ),
      ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
      // Not filtered through `disallowedSet`, unlike the nested tools above:
      // the caller asked for a schema, and removing the only tool that can
      // satisfy it would make the request unsatisfiable by construction rather
      // than merely restricted.
      ...structuredToolNames,
    ];
  } else {
    // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
    // those are injected as customTools and must survive the registry gate.
    const denyTools = new Set<string>(
      EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)),
    );
    // Keep only the built-ins the agent asked for — deny the rest.
    for (const name of BUILTIN_TOOL_NAMES) {
      if (!builtinToolNameSet.has(name)) denyTools.add(name);
    }
    if (disallowedSet) {
      // disallowed_tools wins even over an opt-in nested tool of the same name.
      // Not over StructuredOutput, though — see the allowlist branch above.
      for (const name of disallowedSet) {
        if (!structuredToolNames.has(name)) denyTools.add(name);
      }
    }
    sessionExcludeTools = [...denyTools];
  }

  const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
  const defaultSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
  // Frontmatter wins when it says anything; otherwise the project default,
  // which `rememberAgents` supplies for top-level agents only. Same precedence
  // as `outputTranscript`.
  const persistSession = agentConfig?.persistSession ?? (options.nested ? false : rememberAgents);
  const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
  // `per-parent`: a folder named after the spawning session, beside its file.
  // A parent with no file (`--no-session`, a bare ctx) has nowhere to nest it,
  // so its children stay where pi would put them, as with `flat`.
  const parentSessionId = ctx.sessionManager?.getSessionId?.();
  const childSessionDir = configuredSessionDir
    ?? (sessionLayout === "per-parent" && parentSessionFile && parentSessionId
      ? join(dirname(parentSessionFile), parentSessionId)
      : defaultSessionDir);
  const sessionManager = options.resumeSessionFile
    // Reopening an existing conversation: the file already carries its own
    // header (cwd, parent) and history, so none of the create-time options
    // apply. `sessionDir` still matters where the copy goes when another
    // parent resumes it, and for a later /new or /branch off it.
    ? reopenSession(options.resumeSessionFile, parentSessionFile, childSessionDir)
    : persistSession
      ? SessionManager.create(effectiveCwd, childSessionDir, {
          // Optional metadata: `flat` children nest under their spawner in
          // `/resume`, and a resume compares it to tell whose child it is
          // (reopenSession). Until `rememberAgents` this ran solely for the rare
          // `persist_session: true` agent; now it runs for every spawn, so a
          // context without a session manager (a bare programmatic ctx) must
          // still persist rather than take the whole spawn down.
          parentSession: ctx.sessionManager?.getSessionFile?.(),
        })
      : SessionManager.inMemory(effectiveCwd);

  const savedName = sessionManager.getSessionName?.();
  // A failed naming lookup must not block startup or expose lookup/composer details.
  const name = savedName || await managedSessionName(
    ctx, options.pi, options.agentId, prompt, !!options.bindBeforeExtensions, options.signal,
  ).catch(() => undefined);
  if (!name) {
    const message = "Helper session name unresolved. Continuing without a title.";
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
    else console.warn(`[pi-subagents] ${message}`);
  }

  // Pi 0.80.8 replaced createAgentSession's modelRegistry option with
  // modelRuntime, but ExtensionContext still exposes only the registry facade.
  // Pass both so the full supported Pi range retains the parent's providers.
  const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
  const sessionOpts: Parameters<typeof createAgentSession>[0] & {
    modelRegistry: ExtensionContext["modelRegistry"];
    modelRuntime?: unknown;
  } = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager: sessionSettingsManager,
    modelRegistry: ctx.modelRegistry,
    // `as never` is what keeps this assignable across the supported Pi range:
    // pre-0.80.8 the field exists only via the `modelRuntime?: unknown` shim
    // above, while newer Pi types it as `ModelRuntime` — a shape an opaque
    // `unknown` read off the private facade field can never satisfy.
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime as never }),
    model,
    tools: sessionTools,
    customTools: [...nestedTools, ...structuredTools],
    resourceLoader: loader,
  };
  if (sessionExcludeTools) {
    sessionOpts.excludeTools = sessionExcludeTools;
  }
  if (thinkingLevel) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  const { session, modelFallbackMessage } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
  // Pi could not use the model the reopened conversation recorded and fell back
  // to its default. Warned the way pi warns at its own session start, and the
  // way an out-of-scope model is warned: to the user, not the model.
  if (modelFallbackMessage) ctx.ui.notify(modelFallbackMessage, "warning");
  // Before bindExtensions, so session_start handlers already see the wrapper.
  installCacheRetention(session, agentConfig?.cacheRetention ?? getCacheRetention());

  if (name && !savedName) session.setSessionName(name);

  if (options.bindBeforeExtensions) {
    try {
      await options.onSessionCreated?.(session);
      const sessionId = session.sessionManager.getSessionId();
      const markers = session.sessionManager.getBranch().filter(entry => entry.type === "custom"
        && entry.customType === "work-bound-session" && entry.data && typeof entry.data === "object"
        && "childSessionId" in entry.data && entry.data.childSessionId === sessionId);
      if (markers.length !== 1) throw new Error("Work bound-session identity marker is missing or ambiguous.");
      if (options.signal?.aborted) throw new Error("Agent startup cancelled before prompt.");
    } catch (error) {
      try {
        session.dispose();
        options.onSessionFenced?.(true);
      } catch { options.onSessionFenced?.(false); }
      throw error;
    }
  }

  // Bind extensions so that session_start fires and extensions can initialize.
  // Even with no configured extensions, clean startup is known only after this
  // awaited boundary returns successfully.
  await bindExtensionsWithStartupObservation(
    session,
    noExtensions && !requiredWorkGuard,
    options.onStartupEffectsObserved,
    (err) => {
      options.onToolActivity?.({
        type: "end",
        toolName: `extension-error:${err.extensionPath}`,
      });
    },
  );

  // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
  // the ACTIVE set still needs managing: pi activates only its four default
  // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
  // (we can't deny the name of a tool that hasn't registered yet). Both are
  // handled below by re-deriving scope from the loader's live extension maps —
  // `registerTool` writes into those same maps, so late arrivals are judged too.
  if (!noExtensions) {
    installExtensionToolScope(session, {
      loader,
      toolNames,
      disallowedSet,
      extNames,
      narrowing,
      readmitToolNames,
      nestedCallGate,
    });
  }

  if (!options.bindBeforeExtensions) await options.onSessionCreated?.(session);
  if (options.bindBeforeExtensions && options.signal?.aborted) throw new Error("Agent startup cancelled before prompt.");

  // Context is session-window utilization, never a lifetime-token substitute.
  // The guard state is copied back to the manager after every observation so a
  // compaction or a later resume cannot reset a warning or evade a hard stop.
  const contextGuard = new ContextGuard(
    resolveEffectiveContextThresholds(options.contextWarnPercent, options.contextStopPercent),
    options.contextGuardState,
  );
  let contextAborted = false;
  let contextSteered = false;
  let contextAbortIssued = false;
  const checkContext = (): boolean => {
    const action = contextGuard.observeSession(session);
    options.onContextGuardChange?.(contextGuard.state);
    if (action.action === "stop") {
      contextAborted = true;
      if (!contextAbortIssued) {
        contextAbortIssued = true;
        session.abort();
      }
      return true;
    }
    if (action.action === "warn") {
      // Deliberately one-shot. This is a warning, not a second turn-limit
      // instruction, and a jump to stop never reaches this branch.
      contextSteered = true;
      void session.steer(`Context utilization reached ${Math.round(action.percent)}%. Finish the current bounded operation safely; provide final findings, checks, and unfinished work; start no new work.`);
    }
    return false;
  };

  // Track turns for graceful max_turns enforcement
  let turnCount = 0;
  const maxTurns = resolveEffectiveMaxTurns(type, options.maxTurns);
  let softLimitReached = false;
  let aborted = false;

  let currentMessageText = "";
  const unsubTurns = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_start") {
      // Pi emits turn_start before the next model attempt; this is the last
      // supported boundary at which an existing hard state can prevent it.
      if (!checkContext()) options.onModelAttemptStart?.();
    }
    if (event.type === "turn_end") {
      const contextStopped = checkContext();
      turnCount++;
      options.onTurnEnd?.(turnCount);
      if (!contextStopped && maxTurns != null) {
        // Only a turn that ran tools leads to another one. A turn without them
        // was the agent's final answer: steering it then forces one more reply
        // that replaces that answer and marks a finished run as partial.
        if (!softLimitReached && turnCount >= maxTurns && event.toolResults.length > 0) {
          softLimitReached = true;
          options.onPromptDelivered?.();
          if (!contextGuard.state.warned) {
            session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
          }
        } else if (softLimitReached && turnCount >= maxTurns + graceTurns) {
          aborted = true;
          session.abort();
        }
      }
    }
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentMessageText += event.assistantMessageEvent.delta;
      if (event.assistantMessageEvent.delta.length > 0) options.onResultProduced?.();
      options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
    }
    if (event.type === "tool_execution_start") {
      options.onToolDispatch?.();
      options.onToolActivity?.({ type: "start", toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      options.onToolActivity?.({ type: "end", toolName: event.toolName });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      // message_end is the finalized assistant response boundary. Tool results
      // settle before turn_end, where the same guard checks again.
      checkContext();
      if (Array.isArray(event.message.content) && extractText(event.message.content).length > 0) options.onResultProduced?.();
      const u = (event.message as any).usage;
      if (u) options.onAssistantUsage?.({
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cost: u.cost?.total ?? 0,
      });
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });

  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);
  // Wall-clock ceiling, independent of the turn budget above: a run stalled on
  // an overloaded provider burns no turns, so `maxTurns` never fires for it.
  const deadline = armRunDeadline(
    resolveEffectiveRunDeadlineMs(options.runDeadlineMs),
    () => session.abort(),
  );

  // Build the effective prompt: optionally prepend parent context
  let effectivePrompt = prompt;
  if (options.inheritContext) {
    const parentContext = buildParentContext(ctx);
    if (parentContext) {
      effectivePrompt = parentContext + prompt;
    }
  }

  // Boundary for the history fallback: only assistant text produced from here
  // on counts as this run's output (a fresh session, so usually 0).
  const startLen = session.messages.length;
  let timedOut = false;
  let structuredRetried = false;
  try {
    // One prompt under the deadline race; sets `timedOut` when the wall clock wins.
    const promptBounded = async (text: string, promptOptions?: { expandPromptTemplates?: boolean }): Promise<void> => {
      options.onPromptDelivered?.();
      const promptRun = (promptOptions ? session.prompt(text, promptOptions) : session.prompt(text)).then(() => false);
      try {
        timedOut = await Promise.race([promptRun, deadline.expired.then(() => true)]);
      } catch (error) {
        if (!deadline.timedOut()) throw error;
        timedOut = true;
      }
      if (timedOut) void promptRun.catch(() => {});
    };
    const runStopped = () => aborted || timedOut || deadline.timedOut() || checkContext();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal?.aborted === true || runStopped()) break;
      if (attempt === 1) {
        if (structuredCapture === undefined || structuredCapture.json !== undefined) break;
        if (finalAssistant(session, startLen)?.stopReason === "aborted") break;
        structuredRetried = true;
      }
      await promptBounded(attempt === 0 ? effectivePrompt : structuredRetryPrompt(structuredCapture!));
      if (timedOut) break;
      if (attempt === 0) {
        // Background children this agent started report before it does — and
        // before the structured retry, so a structured agent still ends on its
        // capture. Only an agent with nested tools can own any.
        await drainChildren(
          session,
          nestedTools.length > 0 && nestedRuntime ? { manager: nestedRuntime.manager, parentAgentId: nestedRuntime.parentAgentId } : undefined,
          { stopped: runStopped, prompt: promptBounded, expired: deadline.expired },
          options.signal, startLen, 0, // a fresh agent: every child is this run's
        );
        if (timedOut) break;
      }
    }
  } finally {
    unsubTurns();
    collector.unsubscribe();
    cleanupAbort();
    deadline.cancel();
  }

  const responseText = collector.getText().trim() || getLastAssistantText(session, startLen);
  // A child asked for structured output that never gave any has failed, however
  // articulate its prose was. Reported through `failure` so it travels the same
  // path as a provider error rather than arriving as a successful empty answer.
  const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
    ? structuredCapture.lastError !== undefined
      ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
      : "The agent did not report its answer through StructuredOutput."
    : undefined;
  return {
    responseText,
    session,
    aborted,
    timedOut,
    contextAborted,
    contextSteered,
    contextGuardState: contextGuard.state,
    steered: softLimitReached || contextSteered,
    failure: finalTurnError(session, startLen) ?? structuredFailure,
    ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
    ...(structuredRetried ? { structuredRetried } : {}),
  };
}

/**
 * Send a new prompt to an existing session (resume).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: {
    onToolActivity?: (activity: ToolActivity) => void;
    onTextDelta?: (delta: string, fullText: string) => void;
    onTurnEnd?: (turnCount: number) => void;
    onAssistantUsage?: (usage: LifetimeUsage) => void;
    onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
    onPromptDelivered?: () => void;
    onModelAttemptStart?: () => void;
    onToolDispatch?: () => void;
    onResultProduced?: () => void;
    contextWarnPercent?: number;
    contextStopPercent?: number;
    contextGuardState?: ContextGuardState;
    onContextGuardChange?: (state: ContextGuardState) => void;
    signal?: AbortSignal;
    /** Wall-clock ceiling for this resume, in ms. 0/undefined = project default. */
    runDeadlineMs?: number;
    /** Drain the children this resumed turn starts, as `runAgent` does. */
    children?: ChildDrain;
  } = {},
): Promise<{ text: string; failure?: string; timedOut: boolean; contextAborted: boolean; contextSteered: boolean; steered: boolean; contextGuardState: ContextGuardState }> {
  // Boundary for the history fallback: the session already holds prior turns,
  // so only assistant text produced by THIS resume prompt counts as its output
  // — a failed resume must not surface the previous turn's answer (#144).
  const startLen = session.messages.length;
  const startedAt = Date.now();
  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);
  // A resume is a run: same wall-clock bound, same reason (#b1).
  const deadline = armRunDeadline(
    resolveEffectiveRunDeadlineMs(options.runDeadlineMs),
    () => session.abort(),
  );

  const contextGuard = new ContextGuard(resolveContextThresholds(
    { warn: options.contextWarnPercent, stop: options.contextStopPercent },
    options.contextGuardState && { warn: options.contextGuardState.warnPercent, stop: options.contextGuardState.stopPercent },
    undefined,
  ), options.contextGuardState);
  let contextAborted = false;
  let contextSteered = false;
  let contextAbortIssued = false;
  const checkContext = (): boolean => {
    const action = contextGuard.observeSession(session);
    options.onContextGuardChange?.(contextGuard.state);
    if (action.action === "stop") {
      contextAborted = true;
      if (!contextAbortIssued) {
        contextAbortIssued = true;
        session.abort();
      }
      return true;
    }
    if (action.action === "warn") {
      contextSteered = true;
      void session.steer(`Context utilization reached ${Math.round(action.percent)}%. Finish the current bounded operation safely; provide final findings, checks, and unfinished work; start no new work.`);
    }
    return false;
  };

  let currentMessageText = "";
  let turnCount = 0;
  // The context guard itself needs every turn boundary, even when this direct
  // caller requested no other observation callbacks.
  const unsubEvents = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "message_start" && event.message.role === "assistant") currentMessageText = "";
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
          currentMessageText += event.assistantMessageEvent.delta;
          if (event.assistantMessageEvent.delta.length > 0) options.onResultProduced?.();
          options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
        }
        if (event.type === "turn_start") {
          if (!checkContext()) options.onModelAttemptStart?.();
        }
        if (event.type === "turn_end") {
          checkContext();
          options.onTurnEnd?.(++turnCount);
        }
        if (event.type === "tool_execution_start") {
          options.onToolDispatch?.();
          options.onToolActivity?.({ type: "start", toolName: event.toolName });
        }
        if (event.type === "tool_execution_end") options.onToolActivity?.({ type: "end", toolName: event.toolName });
        if (event.type === "message_end" && event.message.role === "assistant") {
          checkContext();
          if (Array.isArray(event.message.content) && extractText(event.message.content).length > 0) options.onResultProduced?.();
          const u = (event.message as any).usage;
          if (u) options.onAssistantUsage?.({
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cost: u.cost?.total ?? 0,
          });
        }
        if (event.type === "compaction_end" && !event.aborted && event.result) {
          options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
        }
      });

  let timedOut = false;
  try {
    const promptBounded = async (text: string, promptOptions?: { expandPromptTemplates?: boolean }): Promise<void> => {
      options.onPromptDelivered?.();
      const promptRun = (promptOptions ? session.prompt(text, promptOptions) : session.prompt(text)).then(() => false);
      try {
        timedOut = await Promise.race([promptRun, deadline.expired.then(() => true)]);
      } catch (error) {
        if (!deadline.timedOut()) throw error;
        timedOut = true;
      }
      if (timedOut) void promptRun.catch(() => {});
    };
    if (options.signal?.aborted !== true && !checkContext()) {
      await promptBounded(prompt);
      if (!timedOut) {
        await drainChildren(
          session,
          options.children,
          { stopped: () => timedOut || deadline.timedOut() || checkContext(), prompt: promptBounded, expired: deadline.expired },
          options.signal, startLen, startedAt,
        );
      }
    }
  } finally {
    collector.unsubscribe();
    unsubEvents();
    cleanupAbort();
    deadline.cancel();
  }

  return {
    text: collector.getText().trim() || getLastAssistantText(session, startLen),
    failure: finalTurnError(session, startLen),
    timedOut,
    contextAborted,
    contextSteered,
    steered: contextSteered,
    contextGuardState: contextGuard.state,
  };
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(
  session: AgentSession,
  message: string,
): Promise<void> {
  await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 *
 * With a budget, formatting stops as soon as the bound is reached instead of
 * first materializing the whole transcript. The AgentRecord result remains
 * untouched; this bounds only the durable conversation fallback.
 */
export function getAgentConversation(session: AgentSession, maxChars?: number): string {
  if (maxChars === undefined) {
    const parts: string[] = [];
    for (const msg of session.messages) {
      if (msg.role === "user") {
        const text = typeof msg.content === "string" ? msg.content : extractText(msg.content);
        if (text.trim()) parts.push(`[User]: ${text.trim()}`);
      } else if (msg.role === "assistant") {
        const textParts: string[] = [];
        const toolCalls: string[] = [];
        for (const c of msg.content) {
          if (c.type === "text" && c.text) textParts.push(c.text);
          else if (c.type === "toolCall") {
            const call = c as typeof c & { name?: string; toolName?: string };
            toolCalls.push(`  Tool: ${call.name ?? call.toolName ?? "unknown"}`);
          }
        }
        if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
        if (toolCalls.length > 0) parts.push(`[Tool Calls]:\n${toolCalls.join("\n")}`);
      } else if (msg.role === "toolResult") {
        const text = extractText(msg.content);
        const truncated = text.length > 200 ? text.slice(0, 200) + "..." : text;
        parts.push(`[Tool Result (${msg.toolName})]: ${truncated}`);
      }
    }
    return parts.join("\n\n");
  }

  const budget = Math.max(0, Math.floor(maxChars));
  const marker = "[Conversation truncated; use the child session or output transcript for the full conversation.]";
  if (budget <= marker.length) return marker.slice(0, budget);
  const contentBudget = budget - marker.length - 2;
  const parts: string[] = [];
  let length = 0;
  let sectionCount = 0;
  let truncated = false;

  const append = (value: string, start = 0, end = value.length): boolean => {
    const available = contentBudget - length;
    const wanted = end - start;
    if (wanted <= available) {
      if (wanted > 0) parts.push(start === 0 && end === value.length ? value : value.slice(start, end));
      length += wanted;
      return true;
    }
    if (available > 0) parts.push(value.slice(start, start + available));
    length += Math.max(0, available);
    truncated = true;
    return false;
  };

  const beginSection = (prefix: string): boolean => {
    if (sectionCount > 0 && !append("\n\n")) return false;
    sectionCount++;
    return append(prefix);
  };

  const trimmedBounds = (value: string): [number, number] => {
    let start = 0;
    let end = value.length;
    while (start < end && /\s/u.test(value[start])) start++;
    while (end > start && /\s/u.test(value[end - 1])) end--;
    return [start, end];
  };

  outer: for (const msg of session.messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        const [start, end] = trimmedBounds(msg.content);
        if (start === end) continue;
        if (!beginSection("[User]: ") || !append(msg.content, start, end)) break;
      } else {
        let began = false;
        for (const content of msg.content) {
          if (content.type !== "text" || !content.text) continue;
          const [start, end] = trimmedBounds(content.text);
          if (start === end) continue;
          if (!began) {
            if (!beginSection("[User]: ")) break outer;
            began = true;
          } else if (!append("\n")) break outer;
          if (!append(content.text, start, end)) break outer;
        }
      }
    } else if (msg.role === "assistant") {
      let beganText = false;
      for (const content of msg.content) {
        if (content.type !== "text" || !content.text) continue;
        if (!beganText) {
          if (!beginSection("[Assistant]: ")) break outer;
          beganText = true;
        } else if (!append("\n")) break outer;
        if (!append(content.text)) break outer;
      }
      let beganTools = false;
      for (const content of msg.content) {
        if (content.type !== "toolCall") continue;
        const call = content as typeof content & { name?: string; toolName?: string };
        if (!beganTools) {
          if (!beginSection("[Tool Calls]:\n")) break outer;
          beganTools = true;
        } else if (!append("\n")) break outer;
        if (!append(`  Tool: ${call.name ?? call.toolName ?? "unknown"}`)) break outer;
      }
    } else if (msg.role === "toolResult") {
      let text = "";
      for (const content of msg.content) {
        if (content.type !== "text" || !content.text || text.length > 200) continue;
        if (text) text += "\n";
        text += content.text.slice(0, 201 - text.length);
      }
      const preview = text.length > 200 ? text.slice(0, 200) + "..." : text;
      if (!beginSection(`[Tool Result (${msg.toolName})]: `) || !append(preview)) break;
    }
  }

  return parts.join("") + (truncated ? `\n\n${marker}` : "");
}
