/**
 * Subscription-only model and effort pick for an unpinned helper.
 *
 * Casting is not in Pi's path, so this reads the Sentinel usage snapshot
 * (`ops/state/sentinel-probe-llm-subscription-usage/usage.json`) the same way
 * keel crew does: a pool at or above 95% is out, and a stale or unreadable
 * snapshot is not treated as empty quota. Among remaining subscription quotas,
 * the one that resets soonest wins. An unpinned fallback never keeps a paid parent.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clampThinkingLevel, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isModelInScope, type ModelRegistryRef, readEnabledModels, resolveEnabledModels } from "./enabled-models.js";
import { isScopeModelsEnabled } from "./model-scope.js";

const USAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const USAGE_CAP = 95;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Unpinned spawn refusal. Explicit pins and resumes never hit this path. */
export const UNPINNED_HELPER_REFUSAL =
  "No safe subscription model for an unpinned helper. Refusing a paid, exhausted, or out-of-scope parent.";

/** Usage-file pool for each subscription provider. Paid providers are absent. */
const SUBSCRIPTION_POOL: Readonly<Record<string, string>> = {
  "pi-sub-anthropic": "claude",
  "openai-codex": "codex",
  xai: "grok",
};

export interface HelperModelSource {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null | undefined>>;
}

export interface HelperRegistry {
  getAvailable?: () => readonly HelperModelSource[];
  getAll?: () => readonly HelperModelSource[];
  getProvider?: (provider: string) => { auth?: { oauth?: { isSubscription?: boolean } } } | undefined;
  isUsingOAuth?: (model: HelperModelSource) => boolean;
}

export interface HelperPick<T extends HelperModelSource> {
  model: T;
  thinking?: ModelThinkingLevel;
}

export type UnpinnedHelperChoice<T extends HelperModelSource> =
  | { kind: "selected"; model: T; thinking: ModelThinkingLevel }
  | { kind: "refused" };

function usagePath(): string | undefined {
  const home = process.env.CLAUDE_HOME;
  if (!home) return undefined;
  return join(home, "ops", "state", "sentinel-probe-llm-subscription-usage", "usage.json");
}

/** Read the usage snapshot. Missing, unreadable, or invalid JSON is no snapshot. */
export function loadSubscriptionUsage(read: (path: string) => string = (path) => readFileSync(path, "utf8")): unknown {
  const path = usagePath();
  if (!path) return undefined;
  try {
    const text = read(path);
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function parseTime(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && /^[0-9]+(?:\.[0-9]+)?$/.test(raw.trim())) {
    return numeric > 1e12 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function freshProvider(block: unknown, now: number): Record<string, unknown> | undefined {
  if (!block || typeof block !== "object") return undefined;
  const row = block as Record<string, unknown>;
  if (row.status != null && row.status !== "ok") return undefined;
  const observed = parseTime(row.observed_at);
  if (observed === undefined) return undefined;
  if (observed - now > 5 * 60 * 1000) return undefined;
  if (now - observed > USAGE_MAX_AGE_MS) return undefined;
  return row;
}

function quotaWindow(limits: unknown, key: string, now: number): { usedPercent: number; resetsAt: number } | undefined {
  if (!limits || typeof limits !== "object" || !(key in limits)) return undefined;
  const window = (limits as Record<string, unknown>)[key];
  if (!window || typeof window !== "object") return undefined;
  const used = (window as { used_percent?: unknown }).used_percent;
  if (typeof used !== "number" || !Number.isFinite(used)) return undefined;
  const resetsAt = parseTime((window as { resets_at?: unknown }).resets_at);
  if (resetsAt === undefined || resetsAt <= now) return undefined;
  return { usedPercent: used, resetsAt };
}

function windowFor(row: Record<string, unknown>, model: HelperModelSource, now: number): { usedPercent: number; resetsAt: number } | undefined {
  const fable = `${model.id} ${model.name ?? ""}`.toLowerCase().includes("fable");
  const key = fable && row.limits && typeof row.limits === "object" && "fable_weekly" in row.limits
    ? "fable_weekly"
    : "weekly";
  return quotaWindow(row.limits, key, now);
}

/**
 * Parent effort when the SDK says this model supports it.
 * `off` stays off. `xhigh` and `max` count only when the model maps them.
 */
export function pickHelperEffort(model: HelperModelSource, parent?: string): ModelThinkingLevel {
  const requested = parent && (THINKING_LEVELS as readonly string[]).includes(parent)
    ? parent as ModelThinkingLevel
    : "medium";
  // The SDK reads `reasoning` and `thinkingLevelMap` only. Those fields are the
  // whole of HelperModelSource that clampThinkingLevel consults.
  return clampThinkingLevel(model as Model<any>, requested);
}

function sameModel(a: HelperModelSource, b: HelperModelSource): boolean {
  return a.provider === b.provider && a.id === b.id;
}

/**
 * Pick from models the caller has already limited to live subscription auth.
 * Returns undefined when no quota under 95% is fresh, including a stale snapshot.
 */
export function selectSubscriptionHelper<T extends HelperModelSource>(args: {
  models: readonly T[];
  parent?: T;
  parentThinking?: string;
  usage: unknown;
  now: number;
}): HelperPick<T> | undefined {
  const providers = args.usage && typeof args.usage === "object"
    ? (args.usage as { providers?: unknown }).providers
    : undefined;
  if (!providers || typeof providers !== "object") return undefined;

  const indexed: { model: T; resetsAt: number; index: number; parent: boolean }[] = [];
  args.models.forEach((model, index) => {
    const pool = SUBSCRIPTION_POOL[model.provider];
    if (!pool) return;
    const row = freshProvider((providers as Record<string, unknown>)[pool], args.now);
    if (!row) return;
    const window = windowFor(row, model, args.now);
    if (!window || window.usedPercent >= USAGE_CAP) return;
    indexed.push({
      model,
      resetsAt: window.resetsAt,
      index,
      parent: args.parent ? sameModel(model, args.parent) : false,
    });
  });
  if (args.parent && !indexed.some((row) => row.parent)) {
    const pool = SUBSCRIPTION_POOL[args.parent.provider];
    const row = pool ? freshProvider((providers as Record<string, unknown>)[pool], args.now) : undefined;
    const window = row ? windowFor(row, args.parent, args.now) : undefined;
    if (window && window.usedPercent < USAGE_CAP) {
      indexed.push({ model: args.parent, resetsAt: window.resetsAt, index: -1, parent: true });
    }
  }
  if (indexed.length === 0) return undefined;
  indexed.sort((a, b) => a.resetsAt - b.resetsAt || Number(b.parent) - Number(a.parent) || a.index - b.index);
  const model = indexed[0].model;
  return { model, thinking: pickHelperEffort(model, args.parentThinking) };
}

function subscriptionActive<T extends HelperModelSource>(
  registry: { getProvider?: HelperRegistry["getProvider"]; isUsingOAuth?: (model: T) => boolean },
  model: T,
): boolean {
  const pool = SUBSCRIPTION_POOL[model.provider];
  if (!pool) return false;
  if (registry.getProvider?.(model.provider)?.auth?.oauth?.isSubscription !== true) return false;
  if (!registry.isUsingOAuth) return false;
  try {
    return registry.isUsingOAuth(model) === true;
  } catch {
    return false;
  }
}

/**
 * Registry wrapper for the quota pick. Undefined means no fresh subscription
 * quota under the cap; it does not authorize a paid parent.
 * `cwd` is the parent project's directory, never the destination working directory.
 */
export function selectHelperFromRegistry<T extends HelperModelSource>(args: {
  registry: {
    getAvailable?: () => readonly T[];
    getAll?: () => readonly unknown[];
    getProvider?: HelperRegistry["getProvider"];
    isUsingOAuth?: (model: T) => boolean;
  };
  parent?: T;
  parentThinking?: string;
  cwd: string;
  now: number;
  usage?: unknown;
}): HelperPick<T> | undefined {
  const usage = args.usage !== undefined ? args.usage : loadSubscriptionUsage();
  if (usage === undefined) return undefined;
  let available: readonly T[] = [];
  try {
    available = args.registry.getAvailable?.() ?? [];
  } catch {
    return undefined;
  }
  let models: T[] = available.filter((model) => subscriptionActive(args.registry, model));
  const allowed = parentAllowlist(args.cwd, args.registry as ModelRegistryRef);
  if (allowed) models = models.filter((model) => isModelInScope(model, allowed));
  const parent = args.parent && subscriptionActive(args.registry, args.parent) && inParentAllowlist(args.parent, allowed)
    ? args.parent
    : undefined;
  return selectSubscriptionHelper({
    models,
    parent,
    parentThinking: args.parentThinking,
    usage,
    now: args.now,
  });
}

function providerBlock(usage: unknown, pool: string): unknown {
  if (!usage || typeof usage !== "object") return undefined;
  const providers = (usage as { providers?: unknown }).providers;
  if (!providers || typeof providers !== "object") return undefined;
  return (providers as Record<string, unknown>)[pool];
}

/** True when a fresh snapshot shows this model at or past the cap, or with no open window. */
function knownExhausted(model: HelperModelSource, usage: unknown, now: number): boolean {
  const pool = SUBSCRIPTION_POOL[model.provider];
  if (!pool || usage === undefined) return false;
  const row = freshProvider(providerBlock(usage, pool), now);
  if (!row) return false;
  const window = windowFor(row, model, now);
  if (!window) return true;
  return window.usedPercent >= USAGE_CAP;
}

/** OAuth evidence that this model is not on a subscription login. Missing methods are not a denial. */
function oauthRejects<T extends HelperModelSource>(
  registry: { getProvider?: HelperRegistry["getProvider"]; isUsingOAuth?: (model: T) => boolean },
  model: T,
): boolean {
  const info = registry.getProvider?.(model.provider);
  if (info && info.auth?.oauth?.isSubscription !== true) return true;
  if (!registry.isUsingOAuth) return false;
  try {
    return registry.isUsingOAuth(model) !== true;
  } catch {
    return true;
  }
}

/**
 * Parent-project allowlist. Undefined means no allowlist. An empty set means
 * a nonempty list matched no available model and stays closed.
 */
function parentAllowlist(cwd: string, registry: ModelRegistryRef): Set<string> | undefined {
  if (!isScopeModelsEnabled()) return undefined;
  const patterns = readEnabledModels(cwd);
  if (!patterns || patterns.length === 0) return undefined;
  const resolved = resolveEnabledModels(patterns, registry, cwd);
  return resolved && resolved.size > 0 ? resolved : new Set();
}

function inParentAllowlist(model: HelperModelSource, allowed: Set<string> | undefined): boolean {
  return allowed === undefined || isModelInScope(model, allowed);
}

function outsideParentScope(
  model: HelperModelSource,
  registry: ModelRegistryRef,
  cwd: string,
): boolean {
  const allowed = parentAllowlist(cwd, registry);
  return allowed !== undefined && !isModelInScope(model, allowed);
}

/**
 * Unpinned helper choice. A quota pick wins. Otherwise a live subscription
 * parent is kept only when it is not known exhausted or outside the parent
 * project's allowlist. A paid parent is refused. No parent leaves the choice
 * unset so an explicit pin or resume can stay on its own path.
 */
export function chooseUnpinnedHelper<T extends HelperModelSource>(args: {
  registry: {
    getAvailable?: () => readonly T[];
    getAll?: () => readonly unknown[];
    getProvider?: HelperRegistry["getProvider"];
    isUsingOAuth?: (model: T) => boolean;
  };
  parent?: T;
  parentThinking?: string;
  cwd: string;
  now: number;
  usage?: unknown;
}): UnpinnedHelperChoice<T> | undefined {
  const usage = args.usage !== undefined ? args.usage : loadSubscriptionUsage();
  const picked = selectHelperFromRegistry({ ...args, usage });
  if (picked) {
    return {
      kind: "selected",
      model: picked.model,
      thinking: picked.thinking ?? pickHelperEffort(picked.model, args.parentThinking),
    };
  }
  const parent = args.parent;
  if (!parent) return undefined;
  const subscription = SUBSCRIPTION_POOL[parent.provider] !== undefined
    && !oauthRejects(args.registry, parent)
    && !knownExhausted(parent, usage, args.now)
    && !outsideParentScope(parent, args.registry as ModelRegistryRef, args.cwd);
  if (subscription) {
    return { kind: "selected", model: parent, thinking: pickHelperEffort(parent, args.parentThinking) };
  }
  return { kind: "refused" };
}
