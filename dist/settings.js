// Persistence for pi-subagents operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — manual defaults, never written here
// - Project reads: nearest Git root through cwd; closer values override global/ancestors
// - Project writes: <cwd>/.pi/subagents.json — written by /agents → Settings
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NO_FALLBACK } from "./agent-types.js";
import { inheritedReadScopes } from "./project-scope.js";
const VALID_JOIN_MODES = new Set(["async", "group", "smart"]);
const VALID_TOOL_DESCRIPTION_MODES = new Set(["full", "compact", "custom"]);
const VALID_WIDGET_MODES = new Set(["all", "background", "off"]);
const VALID_VIEWER_MARKDOWN_MODES = new Set(["off", "assistant", "all"]);
const VALID_AGENT_MENTION_MODES = new Set(["model", "direct", "off"]);
const VALID_CACHE_RETENTIONS = new Set(["inherit", "none", "short", "long"]);
const VALID_SESSION_LAYOUTS = new Set(["per-parent", "flat"]);
// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const GRACE_TURNS_CEILING = 1_000;
const HEADLESS_WAIT_MINUTES_CEILING = 24 * 60;
const SUBAGENT_DEPTH_CEILING = 16;
/** 24h. Past this a "deadline" is indistinguishable from none, and reads as a typo. */
const DEADLINE_MS_CEILING = 24 * 60 * 60_000;
/** The accepted range of each number setting, inclusive. */
export const NUMERIC_SETTING_BOUNDS = {
    maxConcurrent: { min: 1, max: MAX_CONCURRENT_CEILING },
    maxConcurrentForeground: { min: 0, max: MAX_CONCURRENT_CEILING },
    defaultMaxTurns: { min: 0, max: MAX_TURNS_CEILING },
    graceTurns: { min: 1, max: GRACE_TURNS_CEILING },
    headlessWaitMinutes: { min: 0, max: HEADLESS_WAIT_MINUTES_CEILING },
    maxSubagentDepth: { min: 0, max: SUBAGENT_DEPTH_CEILING },
};
/** A typed `/agents` Settings row: its id is the setting it writes. */
export const isNumericSettingKey = (id) => Object.hasOwn(NUMERIC_SETTING_BOUNDS, id);
/**
 * The value each setting has when no settings file sets it. `undefined` marks
 * one that is unset by default. `runDeadlineMs` omitted means unlimited;
 * `waitCeilingMs` omitted means the five-minute code default.
 */
export const SETTING_DEFAULTS = {
    maxConcurrent: 10,
    maxConcurrentForeground: 0,
    defaultMaxTurns: 0,
    contextWarnPercent: undefined,
    contextStopPercent: undefined,
    graceTurns: 5,
    runDeadlineMs: undefined,
    waitCeilingMs: undefined,
    headlessWaitMinutes: 0,
    defaultJoinMode: "smart",
    backgroundByDefault: true,
    schedulingEnabled: true,
    scopeModels: false,
    strictAgentFiles: false,
    disableDefaultAgents: false,
    toolDescriptionMode: "full",
    fleetView: true,
    agentMentions: "model",
    rememberAgents: true,
    sessionLayout: "per-parent",
    cacheRetention: "inherit",
    widgetMode: "background",
    outputTranscript: true,
    worktreeIsolation: true,
    workflowsEnabled: undefined,
    maxSubagentDepth: 2,
    fallbackSubagent: undefined,
    reportUsage: false,
    showCost: false,
    showModel: false,
    viewerMarkdown: "assistant",
    packageAgents: undefined,
    packageWorkflows: undefined,
};
/**
 * Normalize a package gate: a boolean passes through, an array is trimmed to its
 * non-empty string entries, a bare string becomes a one-entry allowlist, and
 * anything else is dropped.
 *
 * The two coercions exist for the same reason: this setting's default is `true`,
 * so *dropping* a malformed value silently admits every package — the opposite
 * of what someone narrowing the gate meant. So an array that trims to empty is
 * kept as `[]` (matching nothing, like `false`) rather than dropped, and
 * `"my-package"` — the obvious typo for a one-entry list — is read as
 * `["my-package"]` rather than widened to everything.
 */
function sanitizePackageGate(val) {
    if (typeof val === "boolean")
        return val;
    if (typeof val === "string")
        return val.trim() ? [val.trim()] : [];
    if (!Array.isArray(val))
        return undefined;
    return val.filter((e) => typeof e === "string").map(e => e.trim()).filter(Boolean);
}
/** Drop fields that don't match the expected shape. Silent — garbage becomes absent. */
function sanitize(raw) {
    if (!raw || typeof raw !== "object")
        return {};
    const r = raw;
    const out = {};
    if (Number.isInteger(r.maxConcurrent) &&
        r.maxConcurrent >= 1 &&
        r.maxConcurrent <= MAX_CONCURRENT_CEILING) {
        out.maxConcurrent = r.maxConcurrent;
    }
    // Floor 0, not 1 like maxConcurrent above: 0 is the documented "unlimited"
    // value and the default, so dropping it would silently be unrepresentable.
    if (Number.isInteger(r.maxConcurrentForeground) &&
        r.maxConcurrentForeground >= 0 &&
        r.maxConcurrentForeground <= MAX_CONCURRENT_CEILING) {
        out.maxConcurrentForeground = r.maxConcurrentForeground;
    }
    if (Number.isInteger(r.defaultMaxTurns) &&
        r.defaultMaxTurns >= 0 &&
        r.defaultMaxTurns <= MAX_TURNS_CEILING) {
        out.defaultMaxTurns = r.defaultMaxTurns;
    }
    if (Number.isFinite(r.contextWarnPercent) && r.contextWarnPercent > 0 && r.contextWarnPercent <= 100) {
        out.contextWarnPercent = r.contextWarnPercent;
    }
    if (Number.isFinite(r.contextStopPercent) && r.contextStopPercent > 0 && r.contextStopPercent <= 100) {
        out.contextStopPercent = r.contextStopPercent;
    }
    if (Number.isInteger(r.graceTurns) &&
        r.graceTurns >= 1 &&
        r.graceTurns <= GRACE_TURNS_CEILING) {
        out.graceTurns = r.graceTurns;
    }
    if (Number.isInteger(r.runDeadlineMs) &&
        r.runDeadlineMs >= 0 &&
        r.runDeadlineMs <= DEADLINE_MS_CEILING) {
        out.runDeadlineMs = r.runDeadlineMs;
    }
    if (Number.isInteger(r.waitCeilingMs) &&
        r.waitCeilingMs >= 0 &&
        r.waitCeilingMs <= DEADLINE_MS_CEILING) {
        out.waitCeilingMs = r.waitCeilingMs;
    }
    if (Number.isInteger(r.headlessWaitMinutes) &&
        r.headlessWaitMinutes >= 0 &&
        r.headlessWaitMinutes <= HEADLESS_WAIT_MINUTES_CEILING) {
        out.headlessWaitMinutes = r.headlessWaitMinutes;
    }
    if (Number.isInteger(r.maxSubagentDepth) &&
        r.maxSubagentDepth >= 0 &&
        r.maxSubagentDepth <= SUBAGENT_DEPTH_CEILING) {
        out.maxSubagentDepth = r.maxSubagentDepth;
    }
    if (typeof r.defaultJoinMode === "string" && VALID_JOIN_MODES.has(r.defaultJoinMode)) {
        out.defaultJoinMode = r.defaultJoinMode;
    }
    if (typeof r.backgroundByDefault === "boolean") {
        out.backgroundByDefault = r.backgroundByDefault;
    }
    if (typeof r.schedulingEnabled === "boolean") {
        out.schedulingEnabled = r.schedulingEnabled;
    }
    if (typeof r.scopeModels === "boolean") {
        out.scopeModels = r.scopeModels;
    }
    if (typeof r.strictAgentFiles === "boolean") {
        out.strictAgentFiles = r.strictAgentFiles;
    }
    if (typeof r.disableDefaultAgents === "boolean") {
        out.disableDefaultAgents = r.disableDefaultAgents;
    }
    if (typeof r.toolDescriptionMode === "string" && VALID_TOOL_DESCRIPTION_MODES.has(r.toolDescriptionMode)) {
        out.toolDescriptionMode = r.toolDescriptionMode;
    }
    if (typeof r.fleetView === "boolean") {
        out.fleetView = r.fleetView;
    }
    // Was a boolean before the `model` mode existed. A hand-written or
    // previously-written `true` means "on", which is now the default `model`.
    if (typeof r.agentMentions === "boolean") {
        out.agentMentions = r.agentMentions ? "model" : "off";
    }
    else if (typeof r.agentMentions === "string" && VALID_AGENT_MENTION_MODES.has(r.agentMentions)) {
        out.agentMentions = r.agentMentions;
    }
    if (typeof r.rememberAgents === "boolean") {
        out.rememberAgents = r.rememberAgents;
    }
    if (typeof r.sessionLayout === "string" && VALID_SESSION_LAYOUTS.has(r.sessionLayout)) {
        out.sessionLayout = r.sessionLayout;
    }
    if (typeof r.cacheRetention === "string" && VALID_CACHE_RETENTIONS.has(r.cacheRetention)) {
        out.cacheRetention = r.cacheRetention;
    }
    if (typeof r.widgetMode === "string" && VALID_WIDGET_MODES.has(r.widgetMode)) {
        out.widgetMode = r.widgetMode;
    }
    if (typeof r.outputTranscript === "boolean") {
        out.outputTranscript = r.outputTranscript;
    }
    if (typeof r.worktreeIsolation === "boolean") {
        out.worktreeIsolation = r.worktreeIsolation;
    }
    if (typeof r.reportUsage === "boolean") {
        out.reportUsage = r.reportUsage;
    }
    if (typeof r.showCost === "boolean") {
        out.showCost = r.showCost;
    }
    if (typeof r.showModel === "boolean") {
        out.showModel = r.showModel;
    }
    if (typeof r.viewerMarkdown === "string" && VALID_VIEWER_MARKDOWN_MODES.has(r.viewerMarkdown)) {
        out.viewerMarkdown = r.viewerMarkdown;
    }
    if (typeof r.workflowsEnabled === "boolean") {
        out.workflowsEnabled = r.workflowsEnabled;
    }
    const packageAgents = sanitizePackageGate(r.packageAgents);
    if (packageAgents !== undefined)
        out.packageAgents = packageAgents;
    const packageWorkflows = sanitizePackageGate(r.packageWorkflows);
    if (packageWorkflows !== undefined)
        out.packageWorkflows = packageWorkflows;
    if (r.fallbackSubagent === false) {
        // The only non-string spelling worth accepting: a boolean would otherwise be
        // dropped, silently leaving the PERMISSIVE default in place. Every string is
        // an agent name except the `none` sentinel, which the resolver recognizes —
        // so a mistaken "off" fails loudly at dispatch instead of meaning something
        // different here than it does there.
        out.fallbackSubagent = NO_FALLBACK;
    }
    else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
        out.fallbackSubagent = r.fallbackSubagent.trim();
    }
    return out;
}
function globalPath() {
    return join(getAgentDir(), "subagents.json");
}
function projectPath(cwd) {
    return join(cwd, ".pi", "subagents.json");
}
/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be parsed emits a warning to stderr so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(path) {
    if (!existsSync(path))
        return {};
    try {
        return sanitize(JSON.parse(readFileSync(path, "utf-8")));
    }
    catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${reason}`);
        return {};
    }
}
/** Load global defaults, then shared workspace and bounded project scopes from root to cwd. */
export function loadSettings(cwd = process.cwd()) {
    const settings = readSettingsFile(globalPath());
    for (const scope of inheritedReadScopes(cwd)) {
        Object.assign(settings, readSettingsFile(projectPath(scope)));
    }
    // Settings scopes merge field-wise, so validate the final pair only after
    // global/ancestor/project precedence is complete. Invalid hand edits fail
    // safe to built-ins instead of taking extension startup down.
    const warn = settings.contextWarnPercent ?? 30;
    const stop = settings.contextStopPercent ?? 50;
    if (warn >= stop) {
        delete settings.contextWarnPercent;
        delete settings.contextStopPercent;
    }
    return settings;
}
/**
 * Write project-local settings. Global is never touched from code.
 * Returns `true` on success, `false` if the write (or mkdir) failed so the
 * caller can surface a warning — persistence isn't fatal but isn't silent.
 */
export function saveSettings(s, cwd = process.cwd()) {
    const path = projectPath(cwd);
    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(s, null, 2), "utf-8");
        return true;
    }
    catch {
        return false;
    }
}
/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s, appliers) {
    if (typeof s.maxConcurrent === "number")
        appliers.setMaxConcurrent(s.maxConcurrent);
    if (typeof s.maxConcurrentForeground === "number") {
        appliers.setMaxConcurrentForeground(s.maxConcurrentForeground);
    }
    if (typeof s.defaultMaxTurns === "number")
        appliers.setDefaultMaxTurns(s.defaultMaxTurns);
    if (s.contextWarnPercent !== undefined || s.contextStopPercent !== undefined) {
        appliers.setContextThresholds?.(s.contextWarnPercent, s.contextStopPercent);
    }
    if (typeof s.graceTurns === "number")
        appliers.setGraceTurns(s.graceTurns);
    if (typeof s.runDeadlineMs === "number")
        appliers.setRunDeadlineMs(s.runDeadlineMs);
    if (typeof s.waitCeilingMs === "number")
        appliers.setWaitCeilingMs(s.waitCeilingMs);
    if (typeof s.headlessWaitMinutes === "number")
        appliers.setHeadlessWaitMinutes(s.headlessWaitMinutes);
    if (typeof s.maxSubagentDepth === "number")
        appliers.setMaxSubagentDepth(s.maxSubagentDepth);
    if (typeof s.fallbackSubagent === "string")
        appliers.setFallbackSubagent(s.fallbackSubagent);
    if (s.defaultJoinMode)
        appliers.setDefaultJoinMode(s.defaultJoinMode);
    if (typeof s.backgroundByDefault === "boolean")
        appliers.setBackgroundByDefault(s.backgroundByDefault);
    if (typeof s.schedulingEnabled === "boolean")
        appliers.setSchedulingEnabled(s.schedulingEnabled);
    if (typeof s.scopeModels === "boolean")
        appliers.setScopeModels(s.scopeModels);
    if (typeof s.strictAgentFiles === "boolean")
        appliers.setStrictAgentFiles(s.strictAgentFiles);
    if (typeof s.disableDefaultAgents === "boolean")
        appliers.setDisableDefaultAgents(s.disableDefaultAgents);
    if (s.toolDescriptionMode)
        appliers.setToolDescriptionMode(s.toolDescriptionMode);
    if (typeof s.fleetView === "boolean")
        appliers.setFleetView(s.fleetView);
    if (s.agentMentions)
        appliers.setAgentMentions(s.agentMentions);
    if (typeof s.rememberAgents === "boolean")
        appliers.setRememberAgents(s.rememberAgents);
    if (s.sessionLayout)
        appliers.setSessionLayout(s.sessionLayout);
    if (s.cacheRetention)
        appliers.setCacheRetention(s.cacheRetention);
    if (s.widgetMode)
        appliers.setWidgetMode(s.widgetMode);
    if (typeof s.outputTranscript === "boolean")
        appliers.setOutputTranscript(s.outputTranscript);
    if (typeof s.worktreeIsolation === "boolean")
        appliers.setWorktreeIsolation(s.worktreeIsolation);
    if (typeof s.reportUsage === "boolean")
        appliers.setReportUsage(s.reportUsage);
    if (typeof s.showCost === "boolean")
        appliers.setShowCost(s.showCost);
    if (typeof s.showModel === "boolean")
        appliers.setShowModel(s.showModel);
    if (s.viewerMarkdown)
        appliers.setViewerMarkdown(s.viewerMarkdown);
    if (typeof s.workflowsEnabled === "boolean")
        appliers.setWorkflowsEnabled(s.workflowsEnabled);
    if (s.packageAgents !== undefined)
        appliers.setPackageAgents(s.packageAgents);
    if (s.packageWorkflows !== undefined)
        appliers.setPackageWorkflows(s.packageWorkflows);
}
/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(successMsg, persisted) {
    return persisted
        ? { message: successMsg, level: "info" }
        : { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
}
/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(appliers, emit, cwd = process.cwd()) {
    const settings = loadSettings(cwd);
    applySettings(settings, appliers);
    emit("subagents:settings_loaded", { settings });
    return settings;
}
/**
 * Persist a settings snapshot, emit the `subagents:settings_changed` event
 * (regardless of persist outcome so listeners see the in-memory change), and
 * return the toast the UI should display. Event payload carries the `persisted`
 * flag so listeners can react to write failures.
 */
export function saveAndEmitChanged(snapshot, successMsg, emit, cwd = process.cwd()) {
    const persisted = saveSettings(snapshot, cwd);
    emit("subagents:settings_changed", { settings: snapshot, persisted });
    return persistToastFor(successMsg, persisted);
}
