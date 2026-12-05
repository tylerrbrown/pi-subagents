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
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { isModelInScope, readEnabledModels, resolveEnabledModels } from "./enabled-models.js";
import { isScopeModelsEnabled } from "./model-scope.js";
const USAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const USAGE_CAP = 95;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Unpinned spawn refusal. Explicit pins and resumes never hit this path. */
export const UNPINNED_HELPER_REFUSAL = "No safe subscription model for an unpinned helper. Refusing a paid, exhausted, or out-of-scope parent.";
/** Usage-file pool for each subscription provider. Paid providers are absent. */
const SUBSCRIPTION_POOL = {
    "pi-sub-anthropic": "claude",
    "openai-codex": "codex",
    xai: "grok",
};
function usagePath() {
    const home = process.env.CLAUDE_HOME;
    if (!home)
        return undefined;
    return join(home, "ops", "state", "sentinel-probe-llm-subscription-usage", "usage.json");
}
/** Read the usage snapshot. Missing, unreadable, or invalid JSON is no snapshot. */
export function loadSubscriptionUsage(read = (path) => readFileSync(path, "utf8")) {
    const path = usagePath();
    if (!path)
        return undefined;
    try {
        const text = read(path);
        const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
        return JSON.parse(body);
    }
    catch {
        return undefined;
    }
}
function parseTime(raw) {
    if (typeof raw === "number" && Number.isFinite(raw))
        return raw > 1e12 ? raw : raw * 1000;
    if (typeof raw !== "string" || !raw.trim())
        return undefined;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && /^[0-9]+(?:\.[0-9]+)?$/.test(raw.trim())) {
        return numeric > 1e12 ? numeric : numeric * 1000;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
}
function freshProvider(block, now) {
    if (!block || typeof block !== "object")
        return undefined;
    const row = block;
    if (row.status != null && row.status !== "ok")
        return undefined;
    const observed = parseTime(row.observed_at);
    if (observed === undefined)
        return undefined;
    if (observed - now > 5 * 60 * 1000)
        return undefined;
    if (now - observed > USAGE_MAX_AGE_MS)
        return undefined;
    return row;
}
function quotaWindow(limits, key, now) {
    if (!limits || typeof limits !== "object" || !(key in limits))
        return undefined;
    const window = limits[key];
    if (!window || typeof window !== "object")
        return undefined;
    const used = window.used_percent;
    if (typeof used !== "number" || !Number.isFinite(used))
        return undefined;
    const resetsAt = parseTime(window.resets_at);
    if (resetsAt === undefined || resetsAt <= now)
        return undefined;
    return { usedPercent: used, resetsAt };
}
function windowFor(row, model, now) {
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
export function pickHelperEffort(model, parent) {
    const requested = parent && THINKING_LEVELS.includes(parent)
        ? parent
        : "medium";
    // The SDK reads `reasoning` and `thinkingLevelMap` only. Those fields are the
    // whole of HelperModelSource that clampThinkingLevel consults.
    return clampThinkingLevel(model, requested);
}
function sameModel(a, b) {
    return a.provider === b.provider && a.id === b.id;
}
/**
 * Pick from models the caller has already limited to live subscription auth.
 * Returns undefined when no quota under 95% is fresh, including a stale snapshot.
 */
export function selectSubscriptionHelper(args) {
    const providers = args.usage && typeof args.usage === "object"
        ? args.usage.providers
        : undefined;
    if (!providers || typeof providers !== "object")
        return undefined;
    const indexed = [];
    args.models.forEach((model, index) => {
        const pool = SUBSCRIPTION_POOL[model.provider];
        if (!pool)
            return;
        const row = freshProvider(providers[pool], args.now);
        if (!row)
            return;
        const window = windowFor(row, model, args.now);
        if (!window || window.usedPercent >= USAGE_CAP)
            return;
        indexed.push({
            model,
            resetsAt: window.resetsAt,
            index,
            parent: args.parent ? sameModel(model, args.parent) : false,
        });
    });
    if (args.parent && !indexed.some((row) => row.parent)) {
        const pool = SUBSCRIPTION_POOL[args.parent.provider];
        const row = pool ? freshProvider(providers[pool], args.now) : undefined;
        const window = row ? windowFor(row, args.parent, args.now) : undefined;
        if (window && window.usedPercent < USAGE_CAP) {
            indexed.push({ model: args.parent, resetsAt: window.resetsAt, index: -1, parent: true });
        }
    }
    if (indexed.length === 0)
        return undefined;
    indexed.sort((a, b) => a.resetsAt - b.resetsAt || Number(b.parent) - Number(a.parent) || a.index - b.index);
    const model = indexed[0].model;
    return { model, thinking: pickHelperEffort(model, args.parentThinking) };
}
function subscriptionActive(registry, model) {
    const pool = SUBSCRIPTION_POOL[model.provider];
    if (!pool)
        return false;
    if (registry.getProvider?.(model.provider)?.auth?.oauth?.isSubscription !== true)
        return false;
    if (!registry.isUsingOAuth)
        return false;
    try {
        return registry.isUsingOAuth(model) === true;
    }
    catch {
        return false;
    }
}
/**
 * Registry wrapper for the quota pick. Undefined means no fresh subscription
 * quota under the cap; it does not authorize a paid parent.
 * `cwd` is the parent project's directory, never the destination working directory.
 */
export function selectHelperFromRegistry(args) {
    const usage = args.usage !== undefined ? args.usage : loadSubscriptionUsage();
    if (usage === undefined)
        return undefined;
    let available = [];
    try {
        available = args.registry.getAvailable?.() ?? [];
    }
    catch {
        return undefined;
    }
    let models = available.filter((model) => subscriptionActive(args.registry, model));
    const allowed = parentAllowlist(args.cwd, args.registry);
    if (allowed)
        models = models.filter((model) => isModelInScope(model, allowed));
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
function providerBlock(usage, pool) {
    if (!usage || typeof usage !== "object")
        return undefined;
    const providers = usage.providers;
    if (!providers || typeof providers !== "object")
        return undefined;
    return providers[pool];
}
/** True when a fresh snapshot shows this model at or past the cap, or with no open window. */
function knownExhausted(model, usage, now) {
    const pool = SUBSCRIPTION_POOL[model.provider];
    if (!pool || usage === undefined)
        return false;
    const row = freshProvider(providerBlock(usage, pool), now);
    if (!row)
        return false;
    const window = windowFor(row, model, now);
    if (!window)
        return true;
    return window.usedPercent >= USAGE_CAP;
}
/** OAuth evidence that this model is not on a subscription login. Missing methods are not a denial. */
function oauthRejects(registry, model) {
    const info = registry.getProvider?.(model.provider);
    if (info && info.auth?.oauth?.isSubscription !== true)
        return true;
    if (!registry.isUsingOAuth)
        return false;
    try {
        return registry.isUsingOAuth(model) !== true;
    }
    catch {
        return true;
    }
}
/**
 * Parent-project allowlist. Undefined means no allowlist. An empty set means
 * a nonempty list matched no available model and stays closed.
 */
function parentAllowlist(cwd, registry) {
    if (!isScopeModelsEnabled())
        return undefined;
    const patterns = readEnabledModels(cwd);
    if (!patterns || patterns.length === 0)
        return undefined;
    const resolved = resolveEnabledModels(patterns, registry, cwd);
    return resolved && resolved.size > 0 ? resolved : new Set();
}
function inParentAllowlist(model, allowed) {
    return allowed === undefined || isModelInScope(model, allowed);
}
function outsideParentScope(model, registry, cwd) {
    const allowed = parentAllowlist(cwd, registry);
    return allowed !== undefined && !isModelInScope(model, allowed);
}
/**
 * Unpinned helper choice. A quota pick wins. Otherwise a live subscription
 * parent is kept only when it is not known exhausted or outside the parent
 * project's allowlist. A paid parent is refused. No parent leaves the choice
 * unset so an explicit pin or resume can stay on its own path.
 */
export function chooseUnpinnedHelper(args) {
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
    if (!parent)
        return undefined;
    const subscription = SUBSCRIPTION_POOL[parent.provider] !== undefined
        && !oauthRejects(args.registry, parent)
        && !knownExhausted(parent, usage, args.now)
        && !outsideParentScope(parent, args.registry, args.cwd);
    if (subscription) {
        return { kind: "selected", model: parent, thinking: pickHelperEffort(parent, args.parentThinking) };
    }
    return { kind: "refused" };
}
