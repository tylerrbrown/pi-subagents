/**
 * pi-agents — A pi extension providing Claude Code-style autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   get_subagent_result  — LLM-callable: check background agent status/result
 *   steer_subagent       — LLM-callable: send a steering message to a running agent
 *
 * Commands:
 *   /agents                 — Interactive agent management menu
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { defineTool, getAgentDir, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, isKeyRelease, Key, matchesKey, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { abortable } from "./abortable.js";
import { hasAgentBadge, renderAgentName } from "./agent-color.js";
import { AgentManager, isTopLevelAgent } from "./agent-manager.js";
import { getAgentConversation, getDefaultContextThresholds, getDefaultMaxTurns, getDefaultRunDeadlineMs, getGraceTurns, getRememberAgents, getSessionLayout, normalizeMaxTurns, resolveEffectiveContextThresholds, resolveEffectiveMaxTurns, SUBAGENT_TOOL_NAMES, setDefaultContextThresholds, setDefaultMaxTurns, setDefaultRunDeadlineMs, setGraceTurns, setRememberAgents, setSessionLayout, steerAgent } from "./agent-runner.js";
import { rowDescription, sourceIndicator, sourceLegend } from "./agent-source-badge.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getAllTypes, getAvailableTypes, getConfig, getFallbackSubagent, isDefaultsDisabled, NO_FALLBACK, registerAgents, resolveEnabledType, resolveSpawnType, resolveType, setDefaultsDisabled, setFallbackSubagent } from "./agent-types.js";
import { getCacheRetention, setCacheRetention } from "./cache-retention.js";
import { inChildSessionContext } from "./child-context.js";
import { CompletionOutbox } from "./completion-outbox.js";
import { resolveContextThresholds } from "./context-guard.js";
import { registerRpcHandlers } from "./cross-extension-rpc.js";
import { loadCustomAgents } from "./custom-agents.js";
import { GroupJoinManager } from "./group-join.js";
import { isolationParam, resolveAgentInvocationConfig, resolveJoinMode, validateCapabilityAdditions } from "./invocation-config.js";
import { describeMention, handleBase, isReservedHandle, parseMention, resolveHandleToType, stripAgentPrefix } from "./mention.js";
import { runMentionClone } from "./mention-clone.js";
import { describeModel, describeRequestedModel, resolveModel } from "./model-resolver.js";
import { checkModelScope, isScopeModelsEnabled, setScopeModelsEnabled } from "./model-scope.js";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "./nested-tools.js";
import { foldNotificationLedger, isPersistedAgentSnapshot, MAX_CAPTURE_CHARS, SUBAGENT_NOTIFICATION_VERSION, SUBAGENT_RECORD_VERSION, workRecoveryDescriptor } from "./notification-ledger.js";
import { createOutputFilePath, ensureOutputFile, getOutputTranscriptDefault, sessionTaskDir, setOutputTranscriptDefault, streamToOutputFile, writeInitialEntry } from "./output-file.js";
import { getPackageAgentsGate, getPackageWorkflowsGate, invalidatePackageCache, packageNameForPath, seedProjectTrust, setPackageAgentsGate, setPackageWorkflowsGate, setProjectTrusted } from "./package-resources.js";
import { samePath } from "./project-scope.js";
import { RELATIVE_PATH_GUIDANCE } from "./prompts.js";
import { SubagentScheduler } from "./schedule.js";
import { resolveStorePath, ScheduleStore } from "./schedule-store.js";
import { applyAndEmitLoaded, applySettings, loadSettings, SETTING_DEFAULTS, saveAndEmitChanged } from "./settings.js";
import { getFailureNote, getForegroundOutcomeNote, getStatusNote, partialOutputSuffix } from "./status-note.js";
import { toPublicAgentInfo, } from "./subagent-info.js";
import { createMentionProvider, mentionRoster } from "./ui/agent-mention.js";
import { AgentWidget, buildInvocationTags, describeActivity, fgPreservingNestedStyles, formatCost, formatDuration, formatMs, formatTokens, formatTurns, getDisplayName, getPromptModeLabel, SPINNER, } from "./ui/agent-widget.js";
import { ConversationViewer, getConversationOverlayOptions } from "./ui/conversation-viewer.js";
import { FleetList } from "./ui/fleet-list.js";
import { showSchedulesMenu } from "./ui/schedule-menu.js";
import { selectItem } from "./ui/select-item.js";
import { renderWorkflowCard, renderWorkflowEntryCard } from "./ui/workflow-card.js";
import { openWorkflowFromFleet, showWorkflowsMenu } from "./ui/workflow-menu.js";
import { getLifetimeCost, getLifetimeTotal, getSessionContextPercent, PendingUsagePool } from "./usage.js";
import { beginBlockingWait, endBlockingWait, getWaitCeilingMs, noteWaitOutcome, PARALLEL_JOIN_REFUSAL, resetBlockingWaits, setWaitCeilingMs, shouldRefuseRepeatJoin, waitWithCeiling } from "./wait-ceiling.js";
import { retainedWorkSnapshots, validateWorkBinding, WorkBindingSchema } from "./work-lifecycle.js";
import { decideWorkflowCollision, FOREIGN_WORKFLOW_TOOL_NAMES } from "./workflow/collisions.js";
import { findLostWorkflowRuns, latestWorkflowRunEntries, WORKFLOW_ENTRY_TYPE, WORKFLOW_RUN_ENTRY_TYPE, workflowEntryData, workflowRunEntryData } from "./workflow/entry.js";
import { createWorkflowHost } from "./workflow/host.js";
import { appendJournal, readJournal } from "./workflow/journal.js";
import { extractMeta, workflowCallName } from "./workflow/meta.js";
import { elapsedMs, formatElapsed } from "./workflow/progress.js";
import { runWorkflow } from "./workflow/runtime.js";
import { resolveWorkflowScript } from "./workflow/saved.js";
import { completeWorkflowTask, createWorkflowTask, failWorkflowTask, formatWorkflowNotification, resolveResumeTarget, savedRunResumable, updateWorkflowProgressBatch, workflowResultText, workflowRunId } from "./workflow/task.js";
import { fullWorkflowToolDescription } from "./workflow/tool-description.js";
import { savedWorkflowDetail, toWorkflowDetail, toWorkflowInfo, workflowArgs, workflowResult } from "./workflow-info.js";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "./worktree.js";
import { escapeXml } from "./xml.js";
// ---- Shared helpers ----
/**
 * Payload for the announce events (`created`, `started`, `compacted`). A
 * Work-launched agent keeps the type and description these events always
 * carried for it, beside its launch identity; terminal and steered events use
 * `toPublicAgentInfo` alone and stay redacted.
 */
function announceInfo(record) {
    const info = toPublicAgentInfo(record);
    return record.workLaunch ? { ...info, type: record.type, description: record.description } : info;
}
/** Tool execute return value for a text response. */
function textResult(msg, details) {
    return { content: [{ type: "text", text: msg }], details: details };
}
export function renderRunningAgentStatus(frame, statsText, activity, theme) {
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", frame) + (statsText ? " " + statsText : ""), 0, 0));
    container.addChild(new Text(theme.fg("dim", `  ⎿  ${activity}`), 0, 0));
    return container;
}
/** How long a foreground `Agent` call runs before its row offers ctrl+b. */
const BACKGROUND_HINT_DELAY_MS = 2000;
/** Above this many lost workflow runs, one summary replaces the per-run notices (Claude Code's cap). */
const LOST_WORKFLOW_NOTICE_LIMIT = 20;
/** Format an agent's lifetime token total, or "" when zero. */
function formatLifetimeTokens(o) {
    const t = getLifetimeTotal(o.lifetimeUsage);
    return t > 0 ? formatTokens(t) : "";
}
/**
 * Create an AgentActivity state and spawn callbacks for tracking tool usage.
 * Used by both foreground and background paths to avoid duplication.
 */
function createActivityTracker(maxTurns, onStreamUpdate) {
    const state = {
        activeTools: new Map(),
        toolUses: 0,
        turnCount: 1,
        maxTurns,
        responseText: "",
        session: undefined,
    };
    const callbacks = {
        onToolActivity: (activity) => {
            if (activity.type === "start") {
                state.activeTools.set(activity.toolName + "_" + Date.now(), activity.toolName);
            }
            else {
                for (const [key, name] of state.activeTools) {
                    if (name === activity.toolName) {
                        state.activeTools.delete(key);
                        break;
                    }
                }
                state.toolUses++;
            }
            onStreamUpdate?.();
        },
        onTextDelta: (_delta, fullText) => {
            state.responseText = fullText;
            onStreamUpdate?.();
        },
        onTurnEnd: (turnCount) => {
            state.turnCount = turnCount;
            onStreamUpdate?.();
        },
        onSessionCreated: (session) => {
            state.session = session;
        },
        // Spend is accumulated on the AgentRecord (agent-manager), which is what
        // every surface reads; this callback exists here only to repaint on it.
        onAssistantUsage: (_usage) => {
            onStreamUpdate?.();
        },
    };
    return { state, callbacks };
}
/**
 * Advertised thinking levels, ordered to mirror pi-ai's EXTENDED_THINKING_LEVELS
 * (`off` + every `ThinkingLevel`). Single source for the Agent tool description,
 * the generated-agent template, and the `/agents` wizard so these lists can't
 * drift behind pi again (#147). Availability of any level still depends on the
 * host pi version and the selected model — pi clamps unsupported levels down.
 */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Human-readable status label for agent completion. */
function getStatusLabel(status, error, contextAborted = false, contextSteered = false) {
    switch (status) {
        case "skipped": return "Skipped (no child run; lead may continue)";
        case "error": return `Error: ${error ?? "unknown"}`;
        case "aborted": return contextAborted ? "Aborted (context ceiling)" : "Aborted (max turns exceeded)";
        case "steered": return contextSteered ? "Wrapped up (context warning)" : "Wrapped up (turn limit)";
        case "stopped": return "Stopped";
        case "timeout": return "Timed out (wall-clock deadline)";
        default: return "Done";
    }
}
function boundedText(value, maxChars) {
    return value.length <= maxChars ? value : value.slice(0, Math.max(0, maxChars - 1)) + "…";
}
/** Escape valid XML 1.0 text within a final-size budget. */
function boundedXmlText(value, maxChars) {
    let escaped = "";
    for (const char of value) {
        const codePoint = char.codePointAt(0);
        const valid = codePoint === 0x9
            || codePoint === 0xa
            || codePoint === 0xd
            || (codePoint >= 0x20 && codePoint <= 0xd7ff)
            || (codePoint >= 0xe000 && codePoint <= 0xfffd)
            || (codePoint >= 0x10000 && codePoint <= 0x10ffff);
        const next = escapeXml(valid ? char : "\ufffd");
        if (escaped.length + next.length > maxChars - 1)
            return escaped + "…";
        escaped += next;
    }
    return escaped;
}
function isPersistedRecord(record) {
    return "version" in record;
}
/**
 * A record's stop provenance, when there is one to read.
 *
 * ponytail: the durable ledger snapshot does not carry `stopReason`, so a
 * `stopped` record restored after a session restart renders the generic note
 * rather than naming its cause. That is lossy but honest — the alternative is
 * asserting a cause we no longer know. Widen `PersistedAgentSnapshot` if
 * provenance needs to survive a restart.
 */
function stopReasonOf(record) {
    return isPersistedRecord(record) ? undefined : record.stopReason;
}
function getRecordOutputFile(record) {
    return isPersistedRecord(record) ? record.output.file : record.outputFile;
}
/** Format one complete, bounded Claude Code-style task notification. */
function formatTaskNotification(record, showCost = false) {
    const status = getStatusLabel(record.status, record.error ? boundedText(record.error, 160) : undefined, record.contextAborted === true, record.contextSteered === true);
    const durationMs = record.completedAt ? record.completedAt - record.startedAt : 0;
    const totalTokens = getLifetimeTotal(record.lifetimeUsage);
    const contextPercent = isPersistedRecord(record) ? record.contextPercent : getSessionContextPercent(record.session);
    const ctxXml = contextPercent !== null ? `<context_percent>${Math.round(contextPercent)}</context_percent>` : "";
    const compactXml = record.compactionCount ? `<compactions>${record.compactionCount}</compactions>` : "";
    // Only under `showCost`: this is LLM context, and a figure the orchestrator
    // did not ask for is a figure it may start reporting unprompted.
    const cost = showCost ? getLifetimeCost(record.lifetimeUsage) : 0;
    const costXml = cost > 0 ? `<estimated_cost_usd>${cost.toFixed(4)}</estimated_cost_usd>` : "";
    const resultPreview = record.result
        ? boundedText(record.result, 500) + (record.result.length > 500 ? "\n(truncated; retrieve by agent ID for full output)" : "")
        : "No output.";
    return [
        `<task-notification>`,
        `<task-id>${boundedXmlText(record.id, 100)}</task-id>`,
        record.toolCallId ? `<tool-use-id>${boundedXmlText(record.toolCallId, 300)}</tool-use-id>` : null,
        getRecordOutputFile(record) ? `<output-file>${boundedXmlText(getRecordOutputFile(record), 500)}</output-file>` : null,
        `<status>${boundedXmlText(status, 400)}</status>`,
        `<summary>Agent "${boundedXmlText(record.description, 400)}" ${record.status}${getStatusNote(record.status, stopReasonOf(record), record.contextAborted === true, record.contextSteered === true)}</summary>`,
        `<result>${boundedXmlText(resultPreview, 1_200)}</result>`,
        `<usage><total_tokens>${totalTokens}</total_tokens><tool_uses>${record.toolUses}</tool_uses>${ctxXml}${compactXml}${costXml}<duration_ms>${durationMs}</duration_ms></usage>`,
        `</task-notification>`,
    ].filter(Boolean).join('\n');
}
/** Build AgentDetails from a base + record-specific fields. */
function buildDetails(base, record, activity, overrides) {
    return {
        ...base,
        toolUses: record.toolUses,
        tokens: formatLifetimeTokens(record),
        // Raw, and unconditional: `tokens` is preformatted because it is one stat,
        // but a cost is joined by "·" in one surface, "," in another and "|" in a
        // third — so it travels as a number and each renderer punctuates its own.
        cost: getLifetimeCost(record.lifetimeUsage),
        turnCount: activity?.turnCount,
        maxTurns: activity?.maxTurns,
        durationMs: (record.completedAt ?? Date.now()) - record.startedAt,
        status: record.status,
        agentId: record.id,
        error: record.error,
        contextAborted: record.contextAborted,
        contextSteered: record.contextSteered,
        ...overrides,
    };
}
/** Build notification details for the custom message renderer. */
function buildNotificationDetails(record, activity) {
    const totalTokens = getLifetimeTotal(record.lifetimeUsage);
    return {
        id: record.id,
        description: boundedText(record.description, 200),
        status: record.status,
        toolUses: record.toolUses,
        turnCount: activity?.turnCount ?? 0,
        maxTurns: activity?.maxTurns,
        totalTokens,
        // Carried unconditionally; the renderer gates on the setting. Details are
        // data, and a notification rendered before a mid-session toggle should not
        // be stuck with the old answer.
        totalCost: getLifetimeCost(record.lifetimeUsage),
        durationMs: record.completedAt ? record.completedAt - record.startedAt : 0,
        outputFile: getRecordOutputFile(record) ? boundedText(getRecordOutputFile(record), 500) : undefined,
        error: record.error ? boundedText(record.error, 200) : undefined,
        resultPreview: record.result ? boundedText(record.result, 500) : "No output.",
    };
}
/**
 * Format an agent's tool scope for the Agent tool description.
 *
 * This suffix describes BUILT-IN scope only — extension tools are resolved when
 * the agent runs (extensions can register asynchronously), so they cannot be
 * enumerated while the description is being built. That is why an agent with
 * `tools: "*, ext:mcp/search"` renders "*" and always has.
 *
 * Two distinctions matter, both of them capability claims the orchestrator acts on:
 *
 * - absent vs empty. `builtinToolNames: undefined` means the agent never narrowed
 *   its tools (the shipped defaults); `[]` is what `tools: none` and an `ext:`-only
 *   `tools:` parse to, and the runtime really does hand those agents no built-ins.
 *   Rendering both "*" tells the orchestrator a tool-less agent can run `bash`.
 * - empty-with-extensions vs empty-without. Zero built-ins does NOT imply zero
 *   tools: `tools: none` alongside `extensions:` still surfaces every extension
 *   tool (see test/fixtures/.claude/agents/tools-none.md, which expects three). Calling
 *   that "none" understates the agent instead of overstating it — better, but still
 *   wrong, and it would route work away from the only agent able to do it. "none"
 *   is therefore reserved for agents that genuinely can call nothing: `isolated`
 *   agents and those with `extensions: false`.
 */
export function formatToolsSuffix(cfg) {
    const tools = cfg?.builtinToolNames;
    if (!tools)
        return "*";
    if (tools.length === 0) {
        // `isolated` overrides extensions to false in the runner, so both mean the
        // agent has no extension tools either — and then it truly has nothing.
        const noExtensionTools = cfg?.isolated === true || cfg?.extensions === false;
        return noExtensionTools ? "none" : "no built-ins, extension tools only";
    }
    const isFullSet = tools.length === BUILTIN_TOOL_NAMES.length
        && BUILTIN_TOOL_NAMES.every((t) => tools.includes(t));
    return isFullSet ? "*" : tools.join(", ");
}
/** CLI flag that runs a workflow script at session start. */
export const WORKFLOW_FILE_FLAG = "subagents-workflow-file";
/**
 * Re-exported from where they now live, because this is where they were
 * defined and a consumer (or a test) that matched a session entry on
 * {@link WORKFLOW_ENTRY_TYPE} imports it from here.
 */
export { FOREIGN_WORKFLOW_TOOL_NAMES, WORKFLOW_ENTRY_TYPE, workflowEntryData };
export default function (pi) {
    // Child AgentSessions load normal extensions. Re-entering this extension there
    // would create another manager and leak handlers. Nested orchestration is
    // injected as scoped custom tools by the existing manager instead.
    if (inChildSessionContext())
        return;
    // ---- Register custom notification renderer ----
    pi.registerMessageRenderer("subagent-notification", (message, { expanded }, theme) => {
        const d = message.details;
        if (!d)
            return undefined;
        function renderOne(d) {
            const isError = d.status === "error" || d.status === "stopped" || d.status === "aborted" || d.status === "timeout";
            const icon = d.status === "skipped" ? theme.fg("dim", "-") : isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
            const statusText = isError ? d.status
                : d.status === "skipped" ? "skipped (no child run)"
                    : d.status === "steered" ? "completed (steered)"
                        : "completed";
            // Line 1: icon + agent description + status
            let line = `${icon} ${theme.bold(d.description)} ${theme.fg("dim", statusText)}`;
            // Line 2: stats
            const parts = [];
            if (d.turnCount > 0)
                parts.push(formatTurns(d.turnCount, d.maxTurns));
            if (d.toolUses > 0)
                parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
            if (d.totalTokens > 0)
                parts.push(formatTokens(d.totalTokens));
            if (showCost) {
                const costText = formatCost(d.totalCost ?? 0);
                if (costText)
                    parts.push(costText);
            }
            if (d.durationMs > 0)
                parts.push(formatElapsed(d.durationMs));
            if (parts.length) {
                line += "\n  " + parts.map(p => theme.fg("dim", p)).join(" " + theme.fg("dim", "·") + " ");
            }
            // Line 3: result preview (collapsed) or full (expanded)
            if (expanded) {
                const lines = d.resultPreview.split("\n").slice(0, 30);
                for (const l of lines)
                    line += "\n" + theme.fg("dim", `  ${l}`);
            }
            else {
                const preview = d.resultPreview.split("\n")[0]?.slice(0, 80) ?? "";
                line += "\n  " + theme.fg("dim", `⎿  ${preview}`);
            }
            // Line 4: output file link (if present)
            if (d.outputFile) {
                line += "\n  " + theme.fg("muted", `transcript: ${d.outputFile}`);
            }
            return line;
        }
        const all = [d, ...(d.others ?? [])];
        const rendered = all.map(renderOne);
        // A group of agents lands as one notification, and the number a user wants
        // from it is what the batch cost — not four figures to add up by hand.
        // Derived from the per-agent details rather than carried alongside them:
        // one source, so the total can never disagree with the rows above it.
        if (showCost && all.length > 1) {
            const total = formatCost(all.reduce((sum, a) => sum + (a.totalCost ?? 0), 0));
            if (total) {
                const tokens = all.reduce((sum, a) => sum + a.totalTokens, 0);
                rendered.unshift(theme.fg("dim", `${all.length} agents · ${formatTokens(tokens)} · ${total}`));
            }
        }
        return new Text(rendered.join("\n"), 0, 0);
    });
    // ---- Workflow run rendered as a session entry ----
    // A workflow launched from the CLI flag has no tool call to hang its result
    // card on, so it renders here instead — through the SAME layout the tool
    // result uses, not a second one. Custom entries with no registered renderer
    // are silently dropped by the host, which is why this is registered at
    // activation rather than lazily.
    pi.registerEntryRenderer(WORKFLOW_ENTRY_TYPE, (entry, _options, theme) => renderWorkflowEntryCard(entry.data, theme));
    // Registered at activation; READ from session_start. The host applies CLI
    // values after every extension factory has run, so `getFlag` here would only
    // ever hand back the registered default (see the read site below).
    pi.registerFlag(WORKFLOW_FILE_FLAG, {
        type: "string",
        description: `Run a workflow script at startup: --${WORKFLOW_FILE_FLAG}=<path>. ` +
            "Use the `=` form — the space form consumes the next argument, which would swallow a following prompt.",
    });
    // Read directly rather than waiting for applyAndEmitLoaded below: this decides
    // the initial load, which happens hundreds of lines before settings are applied.
    const startupSettings = loadSettings(process.cwd());
    let strictAgentFiles = startupSettings.strictAgentFiles === true;
    // Same reason: the initial load builds the registry (and warns about alias
    // conflicts) before settings apply, so a default the settings disable must
    // already be absent, or aliases naming it warn falsely at every launch.
    if (typeof startupSettings.disableDefaultAgents === "boolean") {
        setDefaultsDisabled(startupSettings.disableDefaultAgents);
    }
    setPackageAgentsGate(startupSettings.packageAgents ?? false);
    setPackageWorkflowsGate(startupSettings.packageWorkflows);
    seedProjectTrust(process.cwd());
    let currentCtx;
    let loadedSettingsCwd = resolve(process.cwd());
    let settingsAppliersRef;
    const activeCwd = () => currentCtx?.cwd ?? process.cwd();
    /** Reload shared .claude/agents definitions and explicitly admitted packages. */
    const reloadCustomAgents = (strict = false, cwd = activeCwd()) => {
        const userAgents = loadCustomAgents(cwd, strict);
        registerAgents(userAgents);
    };
    // Initial load — the only strict one. A bad edit mid-session must not kill the
    // session on the next unrelated spawn, so every later reload keeps warning.
    reloadCustomAgents(strictAgentFiles);
    // ---- Agent activity tracking + widget ----
    const agentActivity = new Map();
    // ---- Usage reporting (both off by default; see SubagentsSettings) ----
    /** Attach subagent spend to tool results, so the parent session counts it. */
    let reportUsage = false;
    function isReportUsageEnabled() { return reportUsage; }
    function setReportUsage(b) {
        reportUsage = b;
        // Whatever accumulated while it was on is stale the moment it goes off:
        // draining it later would bill the parent for a window the user opted out
        // of, in one lump, on some unrelated later tool call.
        if (!b)
            pendingUsage.drain();
    }
    /** Show `~$X` next to token counts in the subagent surfaces. */
    let showCost = false;
    function isShowCostEnabled() { return showCost; }
    function setShowCost(b) { showCost = b; widget.update(); fleet.update(); }
    /** Name the model and thinking level on the widget's running rows. */
    let showModel = false;
    function isShowModelEnabled() { return showModel; }
    function setShowModel(b) { showModel = b; widget.update(); }
    let viewerMarkdown = "assistant";
    function getViewerMarkdown() { return viewerMarkdown; }
    function setViewerMarkdown(mode) { viewerMarkdown = mode; }
    function chooseViewerMarkdown(mode, ctx) {
        setViewerMarkdown(mode);
        notifyApplied(ctx, `Viewer markdown set to ${mode}`);
    }
    const pendingUsage = new PendingUsagePool();
    // ---- Durable completion notification ledger ----
    const NUDGE_HOLD_MS = 200;
    const MAX_NOTIFICATION_CHARS = 12_000;
    const MAX_NOTIFICATION_RECORDS = 3;
    const MAX_NOTIFICATION_RETRIES = 3;
    const MAX_SNAPSHOT_RETRY_RECORDS = 100;
    const NOTIFICATION_RETRY_BASE_MS = 50;
    // A queued result wait must observe completion before the held idle fast-path
    // can fire, so successful waits can still suppress that redundant wake.
    const QUEUE_WAIT_POLL_MS = Math.floor(NUDGE_HOLD_MS / 4);
    let notificationTimer;
    let notificationFlushActive = false;
    let persistedRecords = new Map();
    /** One durable predecessor can allocate at most one fresh successor per activation. */
    const recoveredWorkAssignments = new Map();
    let pendingNotificationIds = new Set();
    let claimedNotificationIds = new Set();
    let consumedNotificationIds = new Set();
    const snapshotRetries = new Map();
    let wakeRetryAttempts = 0;
    function cancelNotificationTimer() {
        if (notificationTimer !== undefined)
            clearTimeout(notificationTimer);
        notificationTimer = undefined;
    }
    function invalidateNotificationTimer() {
        cancelNotificationTimer();
        snapshotRetries.clear();
        wakeRetryAttempts = 0;
    }
    function appendNotificationTransition(action, agentIds) {
        if (agentIds.length === 0)
            return;
        pi.appendEntry("subagents:notification", {
            version: SUBAGENT_NOTIFICATION_VERSION,
            action,
            agentIds,
        });
    }
    function applyNotificationTransition(action, agentIds) {
        for (const id of agentIds) {
            pendingNotificationIds.delete(id);
            if (action === "wake_claimed")
                claimedNotificationIds.add(id);
            else
                consumedNotificationIds.add(id);
        }
    }
    function snapshotRecord(record, notificationPending) {
        if (record.status === "queued" || record.status === "running" || record.completedAt === undefined)
            return undefined;
        const messages = record.session?.messages;
        // Deliberately copy a bounded fallback into the parent session: the child
        // runtime may be gone after restart. Full result text is not truncated, and
        // the child/output paths below retain the underlying transcript location.
        const conversation = messages ? getAgentConversation(record.session, MAX_CAPTURE_CHARS) : undefined;
        const snapshot = {
            version: SUBAGENT_RECORD_VERSION,
            id: record.id,
            handles: { handle: record.handle, alias: record.alias },
            type: record.type,
            description: record.description,
            status: record.status,
            result: record.result,
            error: record.error,
            toolUses: record.toolUses,
            startedAt: record.startedAt,
            completedAt: record.completedAt,
            lifetimeUsage: { ...record.lifetimeUsage },
            compactionCount: record.compactionCount,
            contextPercent: getSessionContextPercent(record.session),
            contextGuard: record.contextGuard && { ...record.contextGuard },
            contextAborted: record.contextAborted,
            contextSteered: record.contextSteered,
            toolCallId: record.toolCallId,
            work: record.work,
            workLaunch: record.workLaunch && structuredClone(record.workLaunch),
            invocation: record.invocation && { ...record.invocation },
            isBackground: record.isBackground,
            output: { file: record.outputFile, sessionFile: record.sessionFile },
            conversation,
            notificationPending,
        };
        return isPersistedAgentSnapshot(snapshot) ? snapshot : undefined;
    }
    function appendCompletedRecord(record, notificationPending, force = false) {
        const snapshot = snapshotRecord(record, notificationPending);
        if (!snapshot)
            return false;
        const previous = persistedRecords.get(record.id);
        const duplicate = previous?.version === SUBAGENT_RECORD_VERSION
            && previous.startedAt === snapshot.startedAt
            && previous.completedAt === snapshot.completedAt
            && previous.result === snapshot.result
            && previous.notificationPending === snapshot.notificationPending;
        if (!duplicate || force)
            pi.appendEntry("subagents:record", snapshot);
        persistedRecords.set(record.id, snapshot);
        snapshotRetries.delete(record.id);
        if (!notificationPending)
            pendingNotificationIds.delete(record.id);
        if (!duplicate) {
            claimedNotificationIds.delete(record.id);
            consumedNotificationIds.delete(record.id);
        }
        return true;
    }
    function queueSnapshotRetry(record) {
        if (!snapshotRetries.has(record.id)) {
            if (snapshotRetries.size >= MAX_SNAPSHOT_RETRY_RECORDS)
                return;
            snapshotRetries.set(record.id, { record, attempts: 0 });
        }
        scheduleIdleNotificationFlush(NOTIFICATION_RETRY_BASE_MS);
    }
    function retrySnapshotPersistence() {
        const exhausted = [];
        for (const [id, retry] of snapshotRetries) {
            if (manager.getRecord(id) !== retry.record) {
                snapshotRetries.delete(id);
                continue;
            }
            retry.attempts++;
            try {
                const pending = !retry.record.resultConsumed && retry.record.isBackground !== false;
                if (appendCompletedRecord(retry.record, pending)) {
                    finishPersistedCompletion(retry.record);
                    continue;
                }
            }
            catch { /* count the failed append below */ }
            if (retry.attempts >= MAX_NOTIFICATION_RETRIES) {
                snapshotRetries.delete(id);
                exhausted.push(id);
            }
        }
        return exhausted;
    }
    function drainSnapshotPersistenceRetries() {
        const exhausted = [];
        while (snapshotRetries.size > 0)
            exhausted.push(...retrySnapshotPersistence());
        return exhausted;
    }
    function canFlushNotifications() {
        if (!currentCtx || headlessDraining)
            return false;
        return (currentCtx.isIdle?.() ?? true) && !(currentCtx.hasPendingMessages?.() ?? false);
    }
    /** The bounded wake message for every pending, unclaimed completion, or undefined. */
    function buildPendingNotification() {
        const records = [...pendingNotificationIds]
            .filter(id => !consumedNotificationIds.has(id) && !claimedNotificationIds.has(id))
            .map(id => persistedRecords.get(id))
            .filter((record) => record !== undefined);
        if (records.length === 0)
            return undefined;
        const selected = records.slice(0, MAX_NOTIFICATION_RECORDS);
        const notifications = selected.map(record => formatTaskNotification(record, showCost)).join("\n\n");
        const [first, ...rest] = selected;
        const details = buildNotificationDetails(first);
        if (rest.length > 0)
            details.others = rest.map(record => buildNotificationDetails(record));
        const ids = records.map(record => record.id);
        const omitted = records.length - selected.length;
        const omission = omitted > 0
            ? ` ${omitted} omitted from this bounded wake; retrieve every result with the agent IDs returned by Agent.`
            : "";
        const content = `Background agent completion${records.length === 1 ? "" : "s"}: ${records.length} finished.${omission}\n\n${notifications}\n\nUse get_subagent_result for full output.`;
        if (content.length > MAX_NOTIFICATION_CHARS)
            return undefined;
        return { ids, content, details };
    }
    /**
     * Claim the pending wake for a caller that delivers it itself — the headless
     * drain returning it as an entry. Same append-before-deliver ledger
     * transition as the idle wake; undefined when nothing is pending or the
     * claim could not be recorded (the completions then stay pending).
     */
    function claimPendingNotification() {
        const wake = buildPendingNotification();
        if (!wake)
            return undefined;
        try {
            appendNotificationTransition("wake_claimed", wake.ids);
        }
        catch {
            return undefined;
        }
        applyNotificationTransition("wake_claimed", wake.ids);
        return { content: wake.content, details: wake.details };
    }
    function flushPendingNotifications() {
        if (notificationFlushActive || pendingNotificationIds.size === 0 || !canFlushNotifications())
            return;
        notificationFlushActive = true;
        try {
            const wake = buildPendingNotification();
            if (!wake)
                return;
            // Ponytail: append-before-send provides at-most-once wake attempts, not a
            // receipt; Pi-core idempotency keys/receipts are the exactly-once upgrade.
            try {
                appendNotificationTransition("wake_claimed", wake.ids);
            }
            catch {
                wakeRetryAttempts++;
                if (wakeRetryAttempts < MAX_NOTIFICATION_RETRIES) {
                    scheduleIdleNotificationFlush(NOTIFICATION_RETRY_BASE_MS * 2 ** (wakeRetryAttempts - 1));
                }
                return;
            }
            wakeRetryAttempts = 0;
            applyNotificationTransition("wake_claimed", wake.ids);
            try {
                pi.sendMessage({
                    customType: "subagent-notification",
                    content: wake.content,
                    display: true,
                    details: wake.details,
                }, { triggerTurn: true });
            }
            catch { /* the durable wake claim prevents an unsafe duplicate attempt */ }
        }
        finally {
            notificationFlushActive = false;
        }
    }
    function scheduleIdleNotificationFlush(delay = NUDGE_HOLD_MS) {
        if (notificationTimer !== undefined)
            clearTimeout(notificationTimer);
        notificationTimer = setTimeout(() => {
            notificationTimer = undefined;
            retrySnapshotPersistence();
            flushPendingNotifications();
            const retryAttempts = [...snapshotRetries.values()].map(retry => retry.attempts);
            if (retryAttempts.length > 0) {
                const nextAttempt = Math.min(...retryAttempts);
                scheduleIdleNotificationFlush(NOTIFICATION_RETRY_BASE_MS * 2 ** nextAttempt);
            }
        }, delay);
    }
    function makeNotificationEligible(records) {
        if (wakeRetryAttempts >= MAX_NOTIFICATION_RETRIES)
            wakeRetryAttempts = 0;
        for (const record of records) {
            if (record.resultConsumed || consumedNotificationIds.has(record.id) || claimedNotificationIds.has(record.id))
                continue;
            pendingNotificationIds.add(record.id);
        }
        if (pendingNotificationIds.size > 0)
            scheduleIdleNotificationFlush();
    }
    function consumeNotification(id) {
        if (!consumedNotificationIds.has(id)) {
            appendNotificationTransition("consumed", [id]);
            applyNotificationTransition("consumed", [id]);
        }
        if (pendingNotificationIds.size === 0 && notificationTimer !== undefined) {
            clearTimeout(notificationTimer);
            notificationTimer = undefined;
        }
    }
    // ---- Individual nudge helper (async join mode) ----
    const outbox = new CompletionOutbox((message) => pi.sendMessage({
        customType: "subagent-notification",
        content: message.content,
        display: true,
        details: message.details,
    }, { deliverAs: "steer", triggerTurn: true }), () => currentCtx?.signal !== undefined);
    function sendIndividualNudge(record) {
        agentActivity.delete(record.id);
        widget.markFinished(record.id);
        fleet.onAgentFinished(record.id);
        makeNotificationEligible([record]);
        widget.update();
    }
    // ---- Group join manager (`group` join mode only) ----
    const groupJoin = new GroupJoinManager((records, _partial) => {
        for (const record of records) {
            agentActivity.delete(record.id);
            widget.markFinished(record.id);
            fleet.onAgentFinished(record.id);
        }
        makeNotificationEligible(records);
        widget.update();
    }, 30_000);
    function finishPersistedCompletion(record) {
        if (record.resultConsumed) {
            agentActivity.delete(record.id);
            widget.markFinished(record.id);
            fleet.onAgentFinished(record.id);
            widget.update();
            return;
        }
        // Batch finalization will route it after all parallel calls are known.
        if (currentBatchAgents.some(agent => agent.id === record.id)) {
            widget.update();
            return;
        }
        if (groupJoin.onAgentComplete(record) === "pass")
            sendIndividualNudge(record);
        widget.update();
    }
    // Background completion: route through group join or send individual nudge
    const manager = new AgentManager((record) => {
        // A timed-out switch may detach a non-cooperative child record; ignore its
        // eventual late callback rather than emitting or appending it into the next
        // session.
        if (manager.getRecord(record.id) !== record)
            return;
        // The lifecycle events cover every agent, owned ones included: they carry
        // `parentAgentId` / `workflowId`, so a listener that wants only the
        // session's own agents filters on those (#442). Work-launched agents carry
        // only their launch identity (toPublicAgentInfo).
        const isError = record.status === "error" || record.status === "stopped" || record.status === "aborted" || record.status === "timeout";
        const eventData = toPublicAgentInfo(record);
        if (record.status === "skipped") {
            pi.events.emit("subagents:skipped", eventData);
        }
        else {
            pi.events.emit(isError ? "subagents:failed" : "subagents:completed", eventData);
        }
        // Everything below is for the session's own agents only. Owned children —
        // nested, or a workflow's — report to the model through their owner: the
        // parent's scoped tools, or the workflow's card, notification and dialog.
        // Keep them out of the transcript, notification, and UI channels.
        if (!isTopLevelAgent(record))
            return;
        noteWaitOutcome("settled");
        // Persistence is the eligibility boundary. A failed append must not escape
        // the manager completion callback and must never wake from uncommitted data.
        let persisted = false;
        try {
            persisted = appendCompletedRecord(record, !record.resultConsumed && record.isBackground !== false);
        }
        catch { /* completion still settles locally; retry remains timer-owned */ }
        if (!persisted) {
            queueSnapshotRetry(record);
            agentActivity.delete(record.id);
            widget.markFinished(record.id);
            fleet.onAgentFinished(record.id);
            widget.update();
            return;
        }
        finishPersistedCompletion(record);
    }, undefined, (record) => {
        if (!isTopLevelAgent(record)) {
            // An owned agent never queues (it takes no pool slot) and has no
            // `subagents:created` emit site of its own, so it is announced here, the
            // moment it starts: a startup that fails first leaves no record and so
            // announces nothing. A resume re-announces the id, as a detached
            // top-level resume does.
            const info = announceInfo(record);
            pi.events.emit("subagents:created", info);
            pi.events.emit("subagents:started", info);
            return;
        }
        // Agent-tool spawns refresh these surfaces in their tool handler, but RPC
        // and scheduler spawns enter through the manager directly.
        if (currentCtx?.hasUI) {
            widget.ensureTimer();
            widget.update();
            fleet.ensureTimer();
            fleet.update();
        }
        // Emit started event when agent transitions to running (including from queue)
        pi.events.emit("subagents:started", announceInfo(record));
    }, (record, info) => {
        // Emit compacted event when agent's session compacts (preserves count on record).
        pi.events.emit("subagents:compacted", {
            ...announceInfo(record),
            reason: info.reason,
            tokensBefore: info.tokensBefore,
            compactionCount: record.compactionCount,
        });
    }, (_record, usage) => {
        // Every assistant message from every agent — nested included, exactly once.
        // Parked here until a tool result can carry it back to the parent session;
        // see `PendingUsagePool`. Skipped entirely when the feature is off, so no
        // pool grows in a session that will never drain it.
        if (reportUsage)
            pendingUsage.add(usage);
    }, () => getAvailableTypes(), pi);
    // Expose manager via Symbol.for() global registry for cross-package access.
    // Standard Node.js pattern for cross-package singletons (used by OpenTelemetry, etc.).
    // Documented for callers in docs/rpc.md ("The manager registry").
    //
    // Claim the slot only if it's free: subagent sessions re-activate this
    // extension in the same process (session.bindExtensions in agent-runner.ts),
    // and unconditionally overwriting would point the registry at a short-lived
    // child manager — and the child's shutdown would then delete the root
    // session's entry. The first activation (the root session) wins; child
    // activations leave it alone.
    const MANAGER_KEY = Symbol.for("pi-subagents:manager");
    // Process-external callers may supply arbitrary options. Nested ownership and
    // config-root metadata are internal capabilities issued only by scoped tools.
    /**
     * Resolve the agent type and spawn. Trusts its options — every caller must
     * either be in-process or have gone through `spawnTopLevel` first.
     */
    const spawnResolved = (piRef, ctxRef, type, prompt, options) => {
        // Cross-extension callers get the same dispatch contract as the LLM (#183).
        // The RPC layer already throws for an unresolvable model rather than falling
        // back silently; a bad agent type should not be quieter. Throws become error
        // envelopes at the RPC boundary. Reload first so an agent file added mid
        // session is spawnable here too, not only through the Agent tool.
        reloadCustomAgents();
        const dispatch = resolveSpawnType(type);
        if (!dispatch.ok)
            throw new Error(dispatch.message);
        // Every programmatic spawn lands here — cross-extension RPC, both `@handle`
        // mention paths, and the `Symbol.for("pi-subagents:manager")` registry — and
        // none came through the Agent tool, which is where the UI activity tracker is
        // otherwise created. Without one the widget and FleetView have no tool name
        // and no turn count, so the row reads `thinking…` for the agent's whole life
        // while the header's tool-use count climbs beside it (#181). Double-tracking
        // is not possible: the Agent tool calls `manager.spawn` directly. The tracker
        // callbacks are the funnel's own — a caller's are not honoured, since a
        // half-wired tracker renders worse than none.
        //
        // The turn limit is resolved rather than read off `options`, which a mention
        // spawn deliberately omits so the agent's own config can decide: a tracker
        // built with `undefined` renders `↻3` where the Agent tool renders `↻3≤20`.
        // Like the tool's own, it is a prediction — editing the agent file mid-run
        // leaves the displayed ceiling stale.
        const { state, callbacks } = createActivityTracker(resolveEffectiveMaxTurns(dispatch.type, options?.maxTurns));
        // Repaints are left to the manager's `onStart` callback, which already starts
        // the widget/fleet timers for agents that enter this way.
        const id = manager.spawn(piRef, ctxRef, dispatch.type, prompt, { ...options, ...callbacks });
        agentActivity.set(id, state);
        return id;
    };
    const spawnTopLevel = (piRef, ctxRef, type, prompt, options) => {
        const safeOptions = { ...(options ?? {}) };
        delete safeOptions.parentAgentId;
        // Internal too: a forged value would hide an RPC-spawned agent inside
        // someone else's workflow, and take it out of the concurrency pool with it.
        delete safeOptions.workflowId;
        delete safeOptions.depth;
        delete safeOptions.maxSubagentDepth;
        delete safeOptions.configCwd;
        // Also internal: it names a transcript directory, so a forged value would
        // be a path-traversal primitive.
        delete safeOptions.rootSessionId;
        // Worse than rootSessionId: this one names a file to OPEN and replay as a
        // conversation. Only the mention dispatcher may set it, and only from a
        // path this extension itself recorded — never from anything a caller sent.
        delete safeOptions.resumeSessionFile;
        // Bypasses handle allocation, so a forged value would duplicate a live
        // agent's name and make `@handle` ambiguous. Same rule: dispatcher only.
        delete safeOptions.reclaim;
        // Retained guard state is issued only by a tombstone this extension wrote.
        delete safeOptions.contextGuardState;
        // Work recovery authority is minted only from this session's normalized
        // durable ledger. RPC/registry callers cannot forge predecessor proof.
        delete safeOptions.recovery;
        // Every spawn through here is DETACHED — the caller gets an id back and
        // awaits nothing. A forged `blocking` would charge it to the foreground
        // pool and could defer it behind a queue whose gate nobody is holding.
        delete safeOptions.blocking;
        return spawnResolved(piRef, ctxRef, type, prompt, safeOptions);
    };
    /**
     * Resolve a tool's `agent_id` as an id OR a handle, so the model addresses
     * agents by the same names the user types. Ids are tried first, keeping the
     * existing behaviour exact — a handle is only consulted when the string is
     * not an id at all. Only live records: a tombstone has nothing to steer and
     * no result to read. Callers still enforce the nested-ownership rejection.
     */
    /**
     * What a result collection gets once the record itself has been swept.
     * Deliberately says the run is over and where the output came from: an
     * evicted agent has no live session, so `verbose` and `steer` are off the
     * table and pretending otherwise would send the model hunting.
     */
    const renderTombstone = (entry) => {
        const head = `Agent: ${entry.id}\n` +
            `Type: ${getDisplayName(entry.type)} | Status: ${entry.status}` +
            `${getStatusNote(entry.status, entry.stopReason, entry.contextAborted === true, entry.contextSteered === true)} | Tool uses: ${entry.toolUses} | ` +
            `Duration: ${formatDuration(entry.startedAt, entry.completedAt)}\n` +
            `Description: ${entry.description}\n` +
            "(This agent's record was swept from memory; its final result is below. " +
            "The live session is gone, so verbose output and steering are unavailable.)\n\n";
        if (entry.status === "error")
            return head + `Error: ${entry.error ?? "unknown"}`;
        return head + (entry.result?.trim() || "No output.");
    };
    const resolveAgentRef = (ref) => {
        const byId = manager.getRecord(ref);
        if (byId)
            return byId;
        const resolved = manager.resolveMention(ref);
        return resolved?.kind === "live" ? resolved.record : undefined;
    };
    const resolvePersistedAgentRef = (ref) => {
        const byId = persistedRecords.get(ref);
        if (byId)
            return byId;
        const normalized = ref.replace(/^@/, "").toLowerCase();
        const matches = [...persistedRecords.values()].filter(record => record.handles.handle?.toLowerCase() === normalized || record.handles.alias?.toLowerCase() === normalized);
        return matches.length === 1 ? matches[0] : undefined;
    };
    const registryEntry = {
        waitForAll: () => manager.waitForAll(),
        hasRunning: () => manager.hasRunning(),
        spawn: spawnTopLevel,
        awaitStartup: (id) => manager.awaitStartup(id),
        getRecord: (id) => {
            const record = manager.getRecord(id);
            return record !== undefined && isTopLevelAgent(record) ? record : undefined;
        },
    };
    const ownsManagerRegistry = globalThis[MANAGER_KEY] === undefined;
    if (ownsManagerRegistry) {
        globalThis[MANAGER_KEY] = registryEntry;
    }
    // --- Cross-extension RPC via pi.events ---
    // RPC handlers + the `subagents:ready` broadcast are wired on `session_start`
    // (a bound lifecycle event), not at factory time. pi runs every extension
    // factory before the `extensions:` filter and only fires lifecycle events for
    // survivors, so a child session that filtered pi-subagents out never reaches
    // session_start — and must not advertise or answer RPC it can't service
    // (currentCtx would stay undefined → spawn always "No active session"). Gating
    // here makes a filtered session behave like an absent one (#142).
    let rpcHandle;
    let sessionSwitchPromise;
    let shutdownPromise;
    /** Whether the `@handle` autocomplete wrapper has been stacked on pi's provider. */
    let mentionProviderRegistered = false;
    // ---- Subagent scheduler ----
    // Session-scoped: store is constructed inside session_start once sessionId
    // is available. Mirrors pi-chonky-tasks's session-scoped task store —
    // schedules reset on /new, restore on /resume.
    const scheduler = new SubagentScheduler();
    function startScheduler(ctx) {
        try {
            const sessionId = ctx.sessionManager?.getSessionId?.();
            if (!sessionId)
                return; // sessionId not yet available — try again on next event
            const path = resolveStorePath(ctx.cwd, sessionId);
            const store = new ScheduleStore(path);
            scheduler.start(pi, ctx, manager, store);
            pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
        }
        catch (err) {
            // Scheduling is non-essential — log and move on so the rest of the
            // extension keeps working if e.g. .pi/ is unwritable.
            console.warn("[pi-subagents] Failed to start scheduler:", err);
        }
    }
    // Capture ctx from session_start for RPC spawn handler + start the scheduler.
    // This also wires the RPC handlers and broadcasts readiness — on the first
    // bound session_start, so a filtered-out activation never advertises (#142).
    pi.on("session_start", async (_event, ctx) => {
        invalidateNotificationTimer();
        currentCtx = ctx;
        const branch = ctx.sessionManager.getBranch();
        await manager.reconcileWork(pi, branch);
        recoveredWorkAssignments.clear();
        for (const snapshot of retainedWorkSnapshots(branch)) {
            const predecessor = snapshot.launch.recovery?.predecessorAssignmentId;
            if (predecessor && !recoveredWorkAssignments.has(predecessor)) {
                recoveredWorkAssignments.set(predecessor, snapshot.launch.agentId);
            }
        }
        const ledger = foldNotificationLedger(branch);
        persistedRecords = ledger.records;
        pendingNotificationIds = ledger.pending;
        claimedNotificationIds = ledger.claimed;
        consumedNotificationIds = ledger.consumed;
        if (pendingNotificationIds.size > 0)
            scheduleIdleNotificationFlush();
        // Pi resolves project trust before the first session starts, so this is the
        // earliest honest answer. The activation-time load defaulted to untrusted,
        // so a trusted project's `packages[]` only becomes visible now.
        setProjectTrusted(ctx.isProjectTrusted?.() === true);
        // Unconditional, and not folded into the call above: `/reload` and a new or
        // resumed session all land here, and any of them may follow a `pi install`
        // that added a package the cached root list predates.
        invalidatePackageCache();
        if (settingsAppliersRef && !samePath(ctx.cwd, loadedSettingsCwd)) {
            loadedSettingsCwd = resolve(ctx.cwd);
            setDefaultRunDeadlineMs(undefined);
            setWaitCeilingMs(undefined);
            setFallbackSubagent(undefined);
            setDefaultContextThresholds(undefined, undefined);
            applySettings({ ...SETTING_DEFAULTS, ...loadSettings(ctx.cwd) }, settingsAppliersRef);
        }
        reloadCustomAgents(false, ctx.cwd);
        if (ctx.hasUI) {
            widget.setUICtx(ctx.ui);
            fleet.setUICtx(ctx.ui);
            watchHandoffKey(ctx.ui);
        }
        manager.clearCompleted();
        // A join in flight when the session ended cannot be in flight now; a
        // stuck counter would refuse every legitimate wait for the rest of the process.
        if (ownsManagerRegistry)
            resetBlockingWaits();
        // Guard mirrors the `!scheduler.isActive()` pattern below: session_start
        // fires once per activation, but a double-bind must not leak listeners.
        if (!rpcHandle) {
            rpcHandle = registerRpcHandlers({
                events: pi.events,
                pi,
                getCtx: () => currentCtx,
                manager: {
                    spawn: spawnTopLevel,
                    awaitStartup: (id) => manager.awaitStartup(id),
                    getRecord: (id) => manager.getRecord(id),
                    listAgents: () => manager.listAgents(),
                    isNotificationPending: (id) => {
                        const record = manager.getRecord(id);
                        // Owned agents are never notified, and a read result never will be.
                        if (!record || !isTopLevelAgent(record) || record.resultConsumed || record.isBackground === false)
                            return false;
                        if (record.status === "running" || record.status === "queued")
                            return false;
                        // Already woken or read through the durable notification ledger.
                        if (claimedNotificationIds.has(id) || consumedNotificationIds.has(id))
                            return false;
                        // The places a settled agent's completion waits in this fork: the
                        // durable pending set an idle wake drains, a `group` holding it for
                        // its siblings, a parallel batch not finalized yet, and a snapshot
                        // append still being retried.
                        return pendingNotificationIds.has(id) || groupJoin.isHolding(id)
                            || currentBatchAgents.some(agent => agent.id === id) || snapshotRetries.has(id);
                    },
                    abort: (id) => manager.abort(id, "rpc"),
                    waitForSettled: (id, timeoutMs) => manager.waitForSettled(id, timeoutMs),
                    isSettling: (id) => manager.isSettling(id),
                    consumeResult: (id) => {
                        const record = resolveAgentRef(id);
                        if (!record || !isTopLevelAgent(record))
                            return false;
                        if (record.status === "running" || record.status === "queued")
                            return false;
                        if (!appendCompletedRecord(record, !record.resultConsumed && record.isBackground !== false, true)) {
                            throw new Error(`Could not persist completed agent "${record.id}".`);
                        }
                        consumeNotification(record.id);
                        record.resultConsumed = true;
                        return true;
                    },
                },
                // Read-only snapshots of workflow runs, for `workflow_get` / `workflow_list`.
                // A run is top-level, so there is no ownership to guard. `get` carries the
                // live per-agent detail; `list` is summaries only.
                workflows: {
                    get: (id) => {
                        const task = workflowTasks.get(id);
                        if (task)
                            return toWorkflowDetail(task);
                        const entry = currentCtx && latestWorkflowRunEntries(currentCtx.sessionManager.getBranch()).find((e) => e.runId === id);
                        return entry ? savedWorkflowDetail(entry) : undefined;
                    },
                    list: () => [...workflowTasks.values()].map(task => toWorkflowInfo(task)),
                },
            });
            // Broadcast readiness so extensions loaded alongside us can discover us.
            // Emitting after all factories have run (rather than at factory time)
            // also avoids the race where a consumer loaded after us misses the event.
            pi.events.emit("subagents:ready", {});
        }
        if (isSchedulingEnabled() && !scheduler.isActive())
            startScheduler(ctx);
        // Stack `@handle` suggestions on pi's built-in autocomplete. Registered at
        // most once per activation: pi appends wrappers to a list it never prunes,
        // so a second call would layer a duplicate provider on the first. TUI only
        // — print mode has no such method, and RPC mode's is a no-op.
        if (ctx.mode === "tui" && !mentionProviderRegistered) {
            mentionProviderRegistered = true;
            ctx.ui.addAutocompleteProvider(current => createMentionProvider(current, 
            // Plain text, not renderAgentName: the same label FleetView and the
            // widget show, but the autocomplete description cannot carry ANSI.
            () => mentionRoster(manager, mentionTypes(), type => getConfig(type).displayName), isAgentMentionsEnabled));
        }
        // Last, and only here: CLI flag values are applied by the host AFTER every
        // extension factory has run, so this is the earliest point the real value
        // exists. Detached inside — a workflow must not hold up session startup.
        resolveWorkflowCollisions(ctx);
        runWorkflowFlag(ctx);
    });
    pi.on("agent_settled", (_event, ctx) => {
        currentCtx = ctx;
        flushPendingNotifications();
        outbox.onAgentEnd();
    });
    /** Agent types `@` can start, in the shape the roster wants. */
    const mentionTypes = () => getAvailableTypes().map(name => ({ name, description: getAgentConfig(name)?.description ?? name }));
    /**
     * `@handle message` typed at the prompt addresses that agent instead of the
     * main model — Claude Code's prompt mention, same grammar (see mention.ts).
     *
     * The handle names the *agent*, not one process, so one syntax covers its
     * whole lifecycle: message it while it runs, resume it once it has finished,
     * start it if it never ran. Everything that isn't an agent mention falls
     * through untouched, which is what keeps `@src/foo.ts summarize this`, a bare
     * `@handle`, and ordinary prose working. A delivered mention costs no
     * main-model turn; the answer arrives through the ordinary completion
     * notification either way.
     */
    pi.on("input", async (event, ctx) => {
        currentCtx = ctx;
        // Never hijack text the extension layer itself submitted (pi.sendMessage,
        // scheduled prompts) — only something a person typed can be a mention.
        if (event.source === "extension" || !isAgentMentionsEnabled())
            return { action: "continue" };
        // Claiming the turn is TUI only, matching the `@` completion that teaches
        // the syntax. Pi defaults `session.prompt()` to source "interactive", so a
        // headless `pi -p "@explore …"` reaches here too — and claiming it would
        // answer with silence, which the background hold cannot fix: `handled`
        // returns from prompt() before any turn starts, so the loop that patch wraps
        // never runs (it holds subagents spawned by the Agent tool MID-turn, a
        // different path). The agent would detach, `ctx.ui.notify` is a no-op
        // outside the TUI, and print mode would exit having printed nothing.
        //
        // `model` mode has none of that problem: it queues a reminder and lets the
        // turn run, so the answer is the model's own, printed as usual. It is the
        // only branch allowed to act headlessly; everything else falls through to
        // the main model exactly as it did before mentions existed.
        const canDispatchDirectly = ctx.mode === "tui";
        if (!canDispatchDirectly && getAgentMentionMode() !== "model")
            return { action: "continue" };
        const mention = parseMention(event.text);
        if (!mention)
            return { action: "continue" };
        // `@main` addresses the main conversation, never a subagent — the one name
        // `assignHandle` refuses to allocate. An explicit escape hatch for text
        // that would otherwise read as a mention, so the prefix is dropped and the
        // rest goes to the model with its attachments intact.
        if (isReservedHandle(mention.handle)) {
            return { action: "transform", text: mention.message, ...(event.images && { images: event.images }) };
        }
        // As typed first, so an agent actually called `agent-foo` wins over Claude
        // Code's `@agent-` + `foo` spelling rather than being shadowed by it.
        const alias = stripAgentPrefix(mention.handle);
        const resolved = manager.resolveMention(mention.handle)
            ?? (alias ? manager.resolveMention(alias) : undefined);
        // Steering and resuming are direct in every mode, so headless they are not
        // available at all. Falling through here rather than dropping to the start
        // path below matters: the handle names an agent that already exists, and
        // asking the model to start another one is not what was typed.
        if (resolved && !canDispatchDirectly)
            return { action: "continue" };
        if (resolved?.kind === "live") {
            const record = resolved.record;
            const target = `@${record.alias ?? record.handle ?? mention.handle}`;
            if (record.status === "running" || record.status === "queued") {
                // Steering interrupts after the current tool call, exactly like the
                // steer_subagent tool. Un-consume the result so the agent's reply to
                // this message is still relayed even if the LLM read its last answer.
                record.resultConsumed = false;
                manager.steer(record.id, mention.message);
                pi.events.emit("subagents:steered", { ...toPublicAgentInfo(record), ...(!record.workLaunch && { message: mention.message }) });
                ctx.ui.notify(`Sent to ${target}`, "info");
                return { action: "handled" };
            }
            if (record.session) {
                // Both derived from the record's OWN type: a mention names an existing
                // agent, so its frontmatter is what governs — `output_transcript: false`
                // must keep holding, since record.outputFile is the sole gate every
                // downstream consumer keys off and a resume must not re-open it.
                const config = getAgentConfig(record.type);
                const resumedRecord = await startBackgroundResume(ctx, record, mention.message, {
                    outputTranscript: config?.outputTranscript ?? getOutputTranscriptDefault(),
                    maxTurns: normalizeMaxTurns(config?.maxTurns ?? getDefaultMaxTurns()),
                });
                ctx.ui.notify(resumedRecord ? `Resuming ${target}` : `Could not resume ${target} — it is still running.`, resumedRecord ? "info" : "warning");
                return { action: "handled" };
            }
            // A live record with no session never got far enough to continue, so it
            // falls through to the start-fresh path below, like Claude's
            // `no_transcript`.
        }
        // Evicted, but its conversation is still on disk: reopen it. This is an
        // ordinary spawn carrying a session file, so the new record picks up the
        // widget, fleet row, transcript and completion notification unchanged —
        // and `reclaim` hands it back the names the tombstone was holding.
        if (resolved?.kind === "tombstone") {
            const entry = resolved.entry;
            const target = `@${entry.alias ?? entry.handle}`;
            // Checked here rather than left to SessionManager.open: that runs inside
            // runAgent, whose rejection lands on the record as an agent error, not in
            // the catch below. A `/new` in another pi window or a manual delete makes
            // the conversation unrecoverable (Claude Code's `not_reachable`), so drop
            // the entry — a row that can only ever fail is worse than none — and say
            // so rather than quietly sending this message to an unrelated agent.
            if (!existsSync(entry.sessionFile)) {
                manager.dropTombstone(entry.handle);
                ctx.ui.notify(`Could not resume ${target} — its session is gone.`, "warning");
                return { action: "handled" };
            }
            // The Agent tool deliberately falls back to general-purpose for a type it
            // cannot resolve (#183), which covers a deleted file AND a merely
            // disabled one. A resume must not inherit that: reopening this
            // conversation under a different agent's prompt and tools is not
            // continuing it, and the new record would re-tombstone under the
            // substitute, so the handle would never find its way back.
            reloadCustomAgents();
            const dispatch = resolveSpawnType(entry.type);
            if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
                // The tombstone stays: re-enabling the agent makes the handle work
                // again, which a drop would foreclose.
                ctx.ui.notify(`Could not resume ${target} — the ${entry.type} agent is no longer available.`, "warning");
                return { action: "handled" };
            }
            try {
                // spawnResolved, not spawnTopLevel: the latter strips
                // `resumeSessionFile` and `reclaim` as untrusted. This path is the
                // exception — both come from a tombstone this extension wrote.
                const id = spawnResolved(pi, ctx, dispatch.type, mention.message, {
                    description: entry.description,
                    work: entry.work,
                    cwd: entry.cwd,
                    invocationId: randomUUID(),
                    // The same id, as `Agent({ resume })` keeps it: one conversation, one id.
                    reclaim: { id: entry.id, handle: entry.handle, alias: entry.alias },
                    resumeSessionFile: entry.sessionFile,
                    contextGuardState: entry.contextGuard,
                    isBackground: true,
                });
                // The agent may still be starting — wait, so a startup failure lands in
                // the catch below instead of being announced as a resume.
                await manager.awaitStartup(id);
                // The tombstone deliberately stays. `resolveMention` prefers the live
                // record holding these same names, so it cannot shadow the resume — and
                // if this run dies before establishing its own session, the original
                // transcript is still the right thing for the next mention to reopen.
                // Once the resumed record is evicted it overwrites this entry in place,
                // keyed by the same handle, so nothing accumulates.
                ctx.ui.notify(`Resuming ${target}`, "info");
            }
            catch (err) {
                // The type is already settled above, so what is left is a spawn-time
                // failure: a strict worktree-isolation error, an unusable cwd.
                ctx.ui.notify(`Could not resume ${target}: ${err instanceof Error ? err.message : String(err)}`, "warning");
            }
            return { action: "handled" };
        }
        // No agent under that handle — but the name may still be an agent type, in
        // which case the mention starts one.
        const typeHandle = mention.handle;
        const type = resolveHandleToType(typeHandle, getAvailableTypes())
            ?? (alias ? resolveHandleToType(alias, getAvailableTypes()) : undefined)
            ?? resolveEnabledType(typeHandle)
            ?? (alias ? resolveEnabledType(alias) : undefined);
        if (!type)
            return { action: "continue" };
        // Claude Code never starts the agent itself: `@agent-<type>` becomes an
        // attachment asking the main model to do it, and the model writes the
        // agent's prompt from the conversation rather than forwarding the typed
        // text. That buys a real `Agent` tool call — transcript, per-tool widget
        // detail, tool-use-id correlation, join grouping — and a prompt with the
        // context a cold spawn lacks.
        //
        // It also costs a visible turn, spent narrating a decision the user already
        // made by typing the handle. So the turn is taken by a clone of this
        // conversation instead (mention-clone.ts): same messages, same system
        // prompt, off-screen, holding only the `Agent` tool. Nothing reaches the
        // chat, and what it starts is an ordinary top-level agent.
        if (getAgentMentionMode() === "model") {
            const label = `@${handleBase(type)}`;
            // "Prompting", not "Starting": in this mode nothing starts until the
            // off-screen clone has taken a whole model turn writing the agent's
            // prompt, and that wait is the one thing the chat cannot show. `direct`
            // says "Started" because by then it has. The distinction tells the user
            // which of the two they are waiting on.
            ctx.ui.notify(`Prompting ${label}…`, "info");
            // Not awaited: the clone runs a full model turn, and prompt() is blocked
            // until this hook returns. The user gets their prompt back immediately
            // and the agent appears in the widget when it starts.
            void runMentionClone({ ctx, type, message: mention.message, agentTool: registeredAgentTool })
                .then(async (result) => {
                if (result.spawned)
                    return;
                // A clone that could not run must not swallow the mention: start the
                // agent the direct way rather than leaving the user with a toast and
                // nothing running.
                try {
                    const id = spawnTopLevel(pi, ctx, type, mention.message, {
                        description: describeMention(mention.message),
                        isBackground: true,
                    });
                    // Same reason as the direct path below: the agent may still be
                    // starting, and a failure there must reach this catch.
                    await manager.awaitStartup(id);
                    ctx.ui.notify(`Started ${label} directly — ${result.error}`, "warning");
                }
                catch (err) {
                    ctx.ui.notify(`Could not start ${label}: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
            });
            return { action: "handled" };
        }
        try {
            // Nothing else to pass: runAgent resolves model, thinking, max turns and
            // `isolated` from the agent's own config when the spawn omits them, and the
            // manager's onStart/onComplete callbacks own the widget, the fleet list
            // and the completion notification — the same contract the scheduler and
            // cross-extension RPC spawns run under.
            const id = spawnTopLevel(pi, ctx, type, mention.message, {
                description: describeMention(mention.message),
                isBackground: true,
            });
            // The agent may still be starting (a worktree copy is an awaited git
            // call) — report a failure that lands there as a failed start, not as a
            // "Started" toast for an agent that never ran.
            await manager.awaitStartup(id);
            ctx.ui.notify(`Started @${handleBase(type)}`, "info");
        }
        catch (err) {
            ctx.ui.notify(`Could not start @${handleBase(type)}: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return { action: "handled" };
    });
    pi.on("session_before_switch", async () => {
        if (sessionSwitchPromise)
            return sessionSwitchPromise;
        sessionSwitchPromise = (async () => {
            // Stop timer-owned delivery without discarding A's pending snapshots.
            // They are drained synchronously below while appendEntry still targets A.
            cancelNotificationTimer();
            manager.abortAll();
            // Keep A active until every cooperative completion callback has appended
            // to A. AgentManager bounds the stopped-run wait through child disposal.
            await manager.waitForAll();
            // A completion may have armed a retry while settling. Exhaust its existing
            // bounded attempts synchronously while appendEntry still targets A; no
            // retry may survive long enough to attach the record to B.
            cancelNotificationTimer();
            const exhaustedSnapshots = drainSnapshotPersistenceRetries();
            if (exhaustedSnapshots.length > 0) {
                console.warn(`[pi-subagents] Failed to persist ${exhaustedSnapshots.length} agent completion record(s) `
                    + `after ${MAX_NOTIFICATION_RETRIES} retries during session switch; records were not attached to the next session: `
                    + exhaustedSnapshots.join(", "));
            }
            invalidateNotificationTimer();
            currentCtx = undefined;
            persistedRecords.clear();
            recoveredWorkAssignments.clear();
            pendingNotificationIds.clear();
            claimedNotificationIds.clear();
            consumedNotificationIds.clear();
            if (batchFinalizeTimer)
                clearTimeout(batchFinalizeTimer);
            batchFinalizeTimer = undefined;
            currentBatchAgents = [];
            groupJoin.dispose();
            agentActivity.clear();
            manager.clearCompleted();
            scheduler.stop();
            for (const task of workflowTasks.values())
                task.abortController.abort();
            workflowTasks.clear();
            outbox.dispose();
        })();
        try {
            await sessionSwitchPromise;
        }
        finally {
            sessionSwitchPromise = undefined;
        }
    });
    // On shutdown, abort all agents immediately and clean up. Idempotent because
    // hosts may deliver shutdown after a completed session switch.
    pi.on("session_shutdown", (event, ctx) => {
        if (shutdownPromise)
            return shutdownPromise;
        // `pi -p` with no prompt never starts a run, so a flag workflow has no turn
        // to report into and is stopped below. Claude Code's `-p` refuses to run
        // without input; say so rather than stop it silently.
        if (workflowRuns.size > 0 && !runStarted && event.reason === "quit" && isHeadless(ctx)) {
            process.stderr.write(`[pi-subagents] --${WORKFLOW_FILE_FLAG} under -p needs a prompt; workflow stopped. ` +
                `Example: pi -p --${WORKFLOW_FILE_FLAG}=x.js "Report the result."
`);
        }
        sessionEnded = true;
        shutdownPromise = (async () => {
            if (sessionSwitchPromise)
                await sessionSwitchPromise;
            invalidateNotificationTimer();
            rpcHandle?.unsubSpawn();
            rpcHandle?.unsubStop();
            rpcHandle?.unsubPing();
            rpcHandle?.unsubConsume();
            rpcHandle?.unsubGet();
            rpcHandle?.unsubList();
            rpcHandle?.unsubWorkflowGet();
            rpcHandle?.unsubWorkflowList();
            rpcHandle = undefined;
            currentCtx = undefined;
            // Only release the global slot if this activation claimed it — a child
            // session's shutdown must not delete the root session's registry entry.
            if (ownsManagerRegistry && globalThis[MANAGER_KEY] === registryEntry) {
                delete globalThis[MANAGER_KEY];
            }
            scheduler.stop();
            for (const task of workflowTasks.values()) {
                // Marked so a run's settle record that does reach the session reads as
                // lost, not as a user's kill: the next session reports it.
                task.stopReason = "session_end";
                task.abortController.abort();
            }
            workflowTasks.clear();
            workflowRuns.clear();
            manager.abortAll("shutdown");
            if (ownsManagerRegistry)
                resetBlockingWaits();
            groupJoin.dispose();
            widget.dispose();
            outbox.dispose();
            if (batchFinalizeTimer)
                clearTimeout(batchFinalizeTimer);
            batchFinalizeTimer = undefined;
            currentBatchAgents = [];
            fleet.dispose();
            unsubHandoffKey?.();
            unsubHandoffKey = undefined;
            handoffKeyUi = undefined;
            // Awaited and internally bounded so child extension shutdown cannot strand quit.
            await manager.dispose();
        })();
        return shutdownPromise;
    });
    // Live widget: show running agents above editor.
    // widgetMode (default "background") selects what the widget shows: "all" =
    // every agent; "background" = hide foreground (they already render inline as
    // the Agent tool result, so showing them here too is a duplicate, #118), keep
    // everything else; "off" = hide the widget entirely. Read live at render time.
    let widgetMode = "background";
    function getWidgetMode() { return widgetMode; }
    const widget = new AgentWidget(manager, agentActivity, getWidgetMode, isShowCostEnabled, isShowModelEnabled);
    function setWidgetMode(m) { widgetMode = m; widget.update(); }
    /**
     * Foreground `Agent` calls whose run can be handed to the background, by
     * agent id. Each entry wakes its blocked tool call, which then returns as a
     * background spawn would. Only the Agent tool registers here, so a spawn with
     * no tool call to return — the agent generator, a workflow's agents — never
     * offers the handoff.
     */
    const foregroundHandoffs = new Map();
    /** Hand these runs to the background and wake their tool calls; returns how many took. */
    function sendForegroundToBackground(ids) {
        let sent = 0;
        for (const id of [...ids]) {
            const wake = foregroundHandoffs.get(id);
            if (!wake || !manager.sendToBackground(id))
                continue;
            foregroundHandoffs.delete(id);
            wake();
            sent++;
            // It is a background agent from here on, so announce it as one — as a
            // detached resume re-announces an existing id.
            const record = manager.getRecord(id);
            if (record) {
                pi.events.emit("subagents:created", { ...announceInfo(record), isBackground: true });
            }
        }
        if (sent > 0) {
            widget.ensureTimer();
            widget.update();
            fleet.ensureTimer();
            fleet.update();
        }
        return sent;
    }
    /** The conversation viewer's `b`: hand just this run to the background. */
    function backgroundActionFor(record, notify) {
        return {
            // Registered while the run is live, removed the moment its call returns.
            available: () => foregroundHandoffs.has(record.id),
            send: () => {
                if (sendForegroundToBackground([record.id]) > 0)
                    notify(`Sent "${record.description}" to the background.`);
            },
        };
    }
    // Claude Code's ctrl+b (`task:background`): hand every running foreground
    // `Agent` call to the background. Claimed only while one is pending, so the
    // rest of the time — and whenever the prompt editor is not focused — the key
    // is still pi's cursor-left.
    let handoffKeyUi;
    let unsubHandoffKey;
    function watchHandoffKey(ui) {
        if (ui === handoffKeyUi)
            return;
        unsubHandoffKey?.();
        handoffKeyUi = ui;
        unsubHandoffKey = ui.onTerminalInput(data => {
            // Kitty reports a release too, and matchesKey matches it — act on the
            // press only, or a refused handoff would be retried by its own release.
            if (isKeyRelease(data) || foregroundHandoffs.size === 0 || !matchesKey(data, "ctrl+b"))
                return undefined;
            // Listeners run before the focused component, so a dialog or the
            // viewer's composer would lose its ctrl+b (cursor-left). The viewer has
            // its own `b`.
            if (!fleet.editorHasFocus())
                return undefined;
            const sent = sendForegroundToBackground(foregroundHandoffs.keys());
            if (sent > 0)
                ui.notify(`Sent ${sent === 1 ? "1 agent" : `${sent} agents`} to the background.`, "info");
            return { consume: true };
        });
    }
    /**
     * pi's fullscreen scrollbar preference, read from the main session's live,
     * trust-aware settings and normalized as pi's own `getFullscreenScrollbar()` does.
     */
    function getFullscreenScrollbar() {
        const mode = pi.getSettings().fullscreenScrollbar;
        return mode === "always" || mode === "hidden" ? mode : "auto";
    }
    // Claude Code-style FleetView: navigable list of main + subagents below the editor.
    const fleet = new FleetList(manager, agentActivity, isShowCostEnabled, getViewerMarkdown, (mode) => chooseViewerMarkdown(mode, currentCtx), getFullscreenScrollbar, backgroundActionFor);
    let fleetViewEnabled = true;
    function isFleetViewEnabled() { return fleetViewEnabled; }
    function setFleetViewEnabled(b) { fleetViewEnabled = b; fleet.setEnabled(b); }
    // Claude Code-style `@handle message` prompt mentions. Read live by both the
    // `input` hook and the stacked autocomplete provider, so the toggle applies
    // immediately — the provider itself can never be unregistered (pi's wrapper
    // list is append-only), it just delegates everything when this is off.
    let agentMentionMode = "model";
    function getAgentMentionMode() { return agentMentionMode; }
    function setAgentMentionMode(mode) { agentMentionMode = mode; }
    // `model` and `direct` differ only in who starts a not-yet-running agent, so
    // everything that just asks "are mentions live at all" — the suggestion list,
    // the steer and resume branches — reads this instead of the mode.
    function isAgentMentionsEnabled() { return agentMentionMode !== "off"; }
    // Project/global default for writing the subagent .output transcript lives in
    // output-file.ts (both spawn paths read it). A custom agent's
    // `output_transcript` frontmatter overrides it per spawn; when the frontmatter
    // is silent, this default applies. Read live at spawn time.
    // ---- Join mode configuration ----
    let defaultJoinMode = 'smart';
    function getDefaultJoinMode() { return defaultJoinMode; }
    function setDefaultJoinMode(mode) { defaultJoinMode = mode; }
    // What an unqualified top-level spawn means. Defaults to background,
    // following Claude Code; `backgroundByDefault: false` restores the previous
    // foreground default. Nested spawns ignore this — see nested-tools.ts.
    let backgroundByDefault = true;
    function getBackgroundByDefault() { return backgroundByDefault; }
    function setBackgroundByDefault(b) { backgroundByDefault = b; }
    // Master switch for the schedule subagent feature. Defaults to enabled.
    // Read once at extension init (before tool registration) so the Agent tool's
    // param schema reflects the persisted setting. Runtime toggles via /agents
    // → Settings short-circuit the menu entry + the execute-time addJob path
    // immediately, but the schema-level removal only takes effect on next
    // extension load (next pi session). Documented in CHANGELOG/README.
    let schedulingEnabled = true;
    function isSchedulingEnabled() { return schedulingEnabled; }
    function setSchedulingEnabled(b) { schedulingEnabled = b; }
    // Master switch for scripted workflows. Defaults to OFF. Off means the
    // `SubagentWorkflow` tool is never registered: the model is not told the
    // feature exists (zero context cost) and has nothing to call. The
    // `/agents → Workflows` view and `--subagents-workflow-file` are refused too, so
    // there is no second door into the same machinery.
    //
    // `workflowsPinned` records that the answer came from the user — a boolean in
    // subagents.json, or the settings toggle — rather than from this default. It
    // is what `resolveWorkflowCollisions` checks before yielding to another
    // extension's workflow tool: a default may be overridden by what else is
    // loaded, an explicit choice may not.
    let workflowsEnabled = false;
    let workflowsPinned = false;
    function isWorkflowsEnabled() { return workflowsEnabled; }
    function isWorkflowsPinned() { return workflowsPinned; }
    function setWorkflowsEnabled(b) {
        workflowsEnabled = b;
        workflowsPinned = true;
    }
    // ---- Disable default agents configuration ----
    // When enabled, the three hardcoded default agents (general-purpose, Explore,
    // Plan) are not registered. Shared .claude/agents definitions
    // agent dirs are completely unaffected — only DEFAULT_AGENTS are suppressed.
    // Defaults to false; opt-in via `/agents → Settings` or subagents.json.
    // State lives in agent-types.ts (isDefaultsDisabled) because registerAgents
    // needs it; this wrapper just re-registers after flipping it.
    function setDisableDefaultAgents(b) {
        setDefaultsDisabled(b);
        reloadCustomAgents(); // re-register with new setting
    }
    // ---- Agent tool description mode ----
    // "full" (default) keeps the rich Claude Code-style description; "compact"
    // swaps in a ~75% smaller one for small/local models (#91). Read once at
    // tool registration — flipping it applies on the next pi session.
    let toolDescriptionMode = "full";
    function getToolDescriptionMode() { return toolDescriptionMode; }
    function setToolDescriptionMode(mode) { toolDescriptionMode = mode; }
    let currentBatchAgents = [];
    let batchFinalizeTimer;
    let batchCounter = 0;
    /** Finalize the current batch: if 2+ smart-mode agents, register as a group. */
    function finalizeBatch() {
        batchFinalizeTimer = undefined;
        const batchAgents = [...currentBatchAgents];
        currentBatchAgents = [];
        const smartAgents = batchAgents.filter(a => a.joinMode === 'smart' || a.joinMode === 'group');
        if (smartAgents.length >= 2) {
            const groupId = `batch-${++batchCounter}`;
            const ids = smartAgents.map(a => a.id);
            groupJoin.registerGroup(groupId, ids);
            // Retroactively process agents that already completed during the debounce window.
            // Their onComplete fired but was deferred (agent was in currentBatchAgents),
            // so we feed them into the group now.
            for (const id of ids) {
                const record = manager.getRecord(id);
                if (!record)
                    continue;
                record.groupId = groupId;
                if (record.completedAt != null && !record.resultConsumed) {
                    groupJoin.onAgentComplete(record);
                }
            }
        }
        else {
            // No group formed — send individual nudges for any agents that completed
            // during the debounce window and had their notification deferred.
            for (const { id } of batchAgents) {
                const record = manager.getRecord(id);
                if (record?.completedAt != null && !record.resultConsumed) {
                    sendIndividualNudge(record);
                }
            }
        }
    }
    /**
     * Launch a detached resume of an existing agent and wire everything a
     * re-running agent needs: transcript anchoring, activity tracking, join-mode
     * batching, the widget/fleet refresh, and the `subagents:created` event.
     *
     * Shared by the Agent tool's `resume` + `run_in_background` branch and the
     * `@handle message` prompt mention — they differ only in how they report the
     * outcome. Returns the record, or undefined when the manager refused because
     * the agent is still running (see AgentManager.resume).
     *
     * Callers must have already established that the record has a session.
     */
    async function startBackgroundResume(ctx, existing, prompt, opts) {
        const id = existing.id;
        const joinMode = resolveJoinMode(defaultJoinMode, true);
        // Assigned unconditionally: the completion notification carries this as
        // `<tool-use-id>`, so a mention-resume (which passes none) has to CLEAR the
        // id left by the spawn that created the record. Keeping it would point the
        // orchestrator's new result at a tool call that was answered runs ago.
        existing.toolCallId = opts.toolCallId;
        if (joinMode)
            existing.joinMode = joinMode;
        // Reuse the agent's transcript rather than starting a fresh one: the
        // path is deterministic per agent+session, so writing an initial entry
        // would truncate the previous run's turns (see ensureOutputFile).
        if (opts.outputTranscript) {
            existing.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
            ensureOutputFile(existing.outputFile);
        }
        // Anchor streaming past the turns already on disk, captured BEFORE the
        // run starts. The resumed prompt lands as an ordinary user message at
        // this index, so it is written exactly once.
        const transcriptAnchor = existing.session?.messages.length ?? 0;
        const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(opts.maxTurns);
        // resumeAgent has no onSessionCreated — the session predates this run —
        // so seed it directly, or the widget shows no context % for the agent.
        bgState.session = existing.session;
        // No `signal`: a background spawn deliberately omits it, and a detached
        // resume must behave the same. Passing it would abort this agent when
        // the parent turn is interrupted (user Esc), while agents started with
        // run_in_background in that same turn keep going.
        const record = await manager.resume(id, prompt, undefined, {
            isBackground: true,
            work: opts.work,
            cwd: opts.cwd,
            invocationId: opts.toolCallId ?? randomUUID(),
            toolCallId: opts.toolCallId,
            runDeadlineMs: opts.runDeadlineMs,
            contextWarnPercent: opts.contextWarnPercent,
            contextStopPercent: opts.contextStopPercent,
            onToolActivity: bgCallbacks.onToolActivity,
            onTextDelta: bgCallbacks.onTextDelta,
            onTurnEnd: bgCallbacks.onTurnEnd,
            onAssistantUsage: bgCallbacks.onAssistantUsage,
            // Fires when the run actually starts — immediately, or on queue
            // drain. Wiring it here (rather than after resume() returns) means a
            // resume stopped while still queued never started streaming, so
            // there is no subscription left behind for a later run to trip over.
            onStarted: () => {
                const rec = manager.getRecord(id);
                if (rec?.session && rec.outputFile) {
                    rec.outputCleanup = streamToOutputFile(rec.session, rec.outputFile, id, ctx.cwd, transcriptAnchor);
                }
            },
        });
        if (!record)
            return undefined;
        if (joinMode != null && joinMode !== "async") {
            currentBatchAgents.push({ id, joinMode });
            if (batchFinalizeTimer)
                clearTimeout(batchFinalizeTimer);
            batchFinalizeTimer = setTimeout(finalizeBatch, 100);
        }
        agentActivity.set(id, bgState);
        // This agent already finished once, so the widget holds a finished-age
        // for it that is past the linger limit — without clearing it, the
        // resumed run's ✓/✗ line never renders and the agent just vanishes.
        widget.markRunning(id);
        widget.ensureTimer();
        widget.update();
        fleet.ensureTimer();
        fleet.update();
        // Resume ignores subagent_type (the record keeps the type it was
        // spawned with), so report the record's own identity — a "created"
        // event carrying the caller's type would re-register the agent under
        // the wrong one in cross-extension mirrors keyed by id.
        pi.events.emit("subagents:created", { ...announceInfo(existing), isBackground: true });
        return record;
    }
    // Grab UI context from first tool execution + clear lingering widget on new turn
    pi.on("tool_execution_start", async (_event, ctx) => {
        widget.setUICtx(ctx.ui);
        fleet.setUICtx(ctx.ui);
        watchHandoffKey(ctx.ui);
        widget.onTurnStart();
    });
    // The parent's tool batch is done and its next model call not yet made: the
    // boundary where completions are delivered, as in Claude Code.
    pi.on("turn_end", (event) => {
        if (currentBatchAgents.length > 0) {
            if (batchFinalizeTimer)
                clearTimeout(batchFinalizeTimer);
            finalizeBatch();
        }
        outbox.onTurnEnd(event.message.role === "assistant" ? event.message.stopReason : undefined);
    });
    pi.on("agent_end", () => outbox.onAgentEnd());
    // ---- Headless drain (print / JSON mode) ----
    // Nothing follows a headless parent's run: pi prints its last message and
    // disposes the session, and `session_shutdown` stops whatever is still
    // running. So the run's last boundary waits for background work and returns
    // the completions as entries that continue the run — the model reacts in a
    // turn of its own, as with Claude Code's `-p`. TUI and RPC keep the session
    // open, so their completions start a turn through the durable notification
    // ledger (agents) and the outbox (workflows) as usual.
    //
    // Fork: agent completions do not travel through the outbox here. They wait
    // in the persisted ledger (`pendingNotificationIds`), so the drain claims
    // them with the same `wake_claimed` transition an idle wake records, and the
    // idle wake stays off while the drain owns delivery.
    let headlessWaitMinutes = 0;
    /** A `-p` with no prompt never starts a run, so nothing can drain into one. */
    let runStarted = false;
    /** Set by `session_shutdown`, which stops every workflow; one settling afterwards has no session to report to. */
    let sessionEnded = false;
    /** True while `agent_before_settle` is waiting: the drain, not the idle wake, delivers completions. */
    let headlessDraining = false;
    const isHeadless = (ctx) => ctx.mode === "print" || ctx.mode === "json";
    const hasBackgroundWork = () => manager.hasRunning() || workflowRuns.size > 0;
    const allBackgroundWorkSettled = () => Promise.allSettled([manager.waitForAll(), ...workflowRuns]);
    function describeBackgroundWork() {
        const agents = manager.listAgents()
            .filter(r => isTopLevelAgent(r) && (r.status === "running" || r.status === "queued")).length;
        return [
            agents > 0 ? `${agents} agent${agents === 1 ? "" : "s"}` : "",
            workflowRuns.size > 0 ? `${workflowRuns.size} workflow${workflowRuns.size === 1 ? "" : "s"}` : "",
        ].filter(Boolean).join(", ");
    }
    pi.on("agent_start", () => { runStarted = true; });
    pi.on("agent_before_settle", async (event, ctx) => {
        if (!isHeadless(ctx) || !hasBackgroundWork())
            return;
        // A failed or aborted final turn ends the run; forcing a continuation into
        // it would reopen a run pi is tearing down (mirrors CompletionOutbox.onTurnEnd,
        // which suppresses on "aborted"/"error"). pi already short-circuits the abort
        // case before this boundary; guarding it too is harmless and symmetric.
        if (event.outcome !== "completed")
            return;
        process.stderr.write(`[pi-subagents] Waiting for background work to finish (${describeBackgroundWork()}). Press Ctrl+C to exit now.\n`);
        headlessDraining = true;
        // Per drain, as Claude Code measures from when the session last went idle.
        let timer;
        const ceiling = headlessWaitMinutes > 0
            ? new Promise(resolve => { timer = setTimeout(() => resolve("ceiling"), headlessWaitMinutes * 60_000); })
            : undefined;
        try {
            // Loops: a workflow starts agents, and a finished agent starts a queued one.
            while (hasBackgroundWork()) {
                const settled = allBackgroundWorkSettled();
                if ((await (ceiling ? Promise.race([settled, ceiling]) : settled)) !== "ceiling")
                    continue;
                process.stderr.write(`[pi-subagents] Background work still running after ${headlessWaitMinutes} min (${describeBackgroundWork()}); ` +
                    "stopping it. Set headlessWaitMinutes to 0 to wait indefinitely.\n");
                for (const task of workflowTasks.values())
                    task.abortController.abort();
                manager.abortAll("shutdown");
                // The stderr line is the report: do not spend a turn on the "stopped"
                // notifications. Workflow notices are dropped; agent completions stay
                // pending in the durable ledger for a reopened session, unclaimed.
                await allBackgroundWorkSettled();
                cancelNotificationTimer();
                outbox.take();
                return;
            }
            // Completions settled during the wait may still be inside a parallel
            // batch the last turn_end has not routed yet.
            if (currentBatchAgents.length > 0) {
                if (batchFinalizeTimer)
                    clearTimeout(batchFinalizeTimer);
                finalizeBatch();
            }
            cancelNotificationTimer();
            drainSnapshotPersistenceRetries();
        }
        finally {
            clearTimeout(timer);
            headlessDraining = false;
        }
        const entries = [...event.entries];
        const agents = claimPendingNotification();
        if (agents) {
            entries.push({
                type: "custom_message",
                customType: "subagent-notification",
                content: agents.content,
                display: true,
                details: agents.details,
            });
        }
        const workflows = outbox.take();
        if (workflows) {
            entries.push({
                type: "custom_message",
                customType: "subagent-notification",
                content: workflows.content,
                display: true,
                details: workflows.details,
            });
        }
        if (entries.length === event.entries.length)
            return;
        return { entries, continue: true };
    });
    /** Build the full type list text dynamically from available agents only. */
    const buildTypeListText = () => {
        const available = getAvailableTypes();
        return available.map((name) => {
            const cfg = getAgentConfig(name);
            const modelSuffix = cfg?.model ? ` (${getModelLabelFromConfig(cfg.model)})` : "";
            const toolsSuffix = ` (Tools: ${formatToolsSuffix(cfg)})`;
            return `- ${name}: ${cfg?.description ?? name}${modelSuffix}${toolsSuffix}`;
        }).join("\n");
    };
    /** First sentence of an agent description — for the compact type list. */
    const firstSentence = (text) => {
        const match = text.match(/^.*?[.!?](?=\s|$)/s);
        return (match ? match[0] : text).replace(/\s+/g, " ").trim();
    };
    /** Compact type list: one line per agent, first sentence only. */
    const buildCompactTypeListText = () => getAvailableTypes().map((name) => {
        const cfg = getAgentConfig(name);
        return `- ${name}: ${firstSentence(cfg?.description ?? name)} (Tools: ${formatToolsSuffix(cfg)})`;
    }).join("\n");
    /** Derive a short model label from a model string. */
    function getModelLabelFromConfig(model) {
        // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
        const name = model.includes("/") ? model.split("/").pop() : model;
        // Strip trailing date suffix (e.g. "claude-haiku-4-5-20251001" → "claude-haiku-4-5")
        return name.replace(/-\d{8}$/, "");
    }
    // Apply persisted settings on startup and emit `subagents:settings_loaded`.
    // Global + project merged; missing → defaults; corrupt file emits a warning
    // to stderr and falls back to defaults.
    const settingsAppliers = {
        setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
        setMaxConcurrentForeground: (n) => manager.setMaxConcurrentForeground(n),
        setDefaultMaxTurns,
        setContextThresholds: setDefaultContextThresholds,
        setGraceTurns,
        setRunDeadlineMs: setDefaultRunDeadlineMs,
        setWaitCeilingMs,
        setHeadlessWaitMinutes: (n) => { headlessWaitMinutes = Math.max(0, n); },
        setDefaultJoinMode,
        setBackgroundByDefault,
        setSchedulingEnabled,
        setScopeModels: setScopeModelsEnabled,
        setStrictAgentFiles: (b) => { strictAgentFiles = b; },
        setDisableDefaultAgents: setDisableDefaultAgents,
        setToolDescriptionMode: setToolDescriptionMode,
        setFleetView: setFleetViewEnabled,
        setAgentMentions: setAgentMentionMode,
        setRememberAgents,
        setSessionLayout,
        setCacheRetention,
        setWidgetMode: setWidgetMode,
        setOutputTranscript: setOutputTranscriptDefault,
        setWorktreeIsolation: setWorktreeIsolationEnabled,
        setWorkflowsEnabled: setWorkflowsEnabled,
        setMaxSubagentDepth: setMaxSubagentDepth,
        setFallbackSubagent: setFallbackSubagent,
        setReportUsage,
        setShowCost,
        setShowModel,
        setViewerMarkdown,
        setPackageAgents: setPackageAgentsGate,
        setPackageWorkflows: setPackageWorkflowsGate,
    };
    settingsAppliersRef = settingsAppliers;
    applyAndEmitLoaded(settingsAppliers, (event, payload) => pi.events.emit(event, payload));
    // ---- Agent tool ----
    // Schedule param + its guideline are gated on `schedulingEnabled` (read once
    // at registration; flipping the setting later requires next pi session for
    // the schema to update). Defining the shape once and spreading it via Partial
    // preserves Type.Object's inference when present and produces a
    // `schedule`-free schema when absent — zero LLM-context cost in disabled mode.
    const scheduleParamShape = {
        schedule: Type.Optional(Type.String({
            description: 'Opt-in only — fire later instead of now. Omit to run immediately (the default, almost always correct). ' +
                'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
                'Forces run_in_background; incompatible with inherit_context and resume. Returns job ID.',
        })),
    };
    const scheduleParam = isSchedulingEnabled() ? scheduleParamShape : {};
    const scheduleGuideline = isSchedulingEnabled()
        ? `\n- Use \`schedule\` only when the user explicitly asked for scheduled / recurring / delayed execution (e.g. "every Monday", "in an hour"). Don't auto-schedule from vague intent like "monitor X" — run once now or ask.`
        : "";
    // Same trade as scheduleParam/scheduleGuideline above: `isolationParam` drops
    // the field from the schema when the project set `worktreeIsolation: false`,
    // so the prose has to go with it. Left in, it would teach the model to pass a
    // parameter that isn't declared — accepted (TypeBox sets no
    // `additionalProperties: false`) and then silently dropped by the resolver.
    // With no per-result note by design, the model would have every reason to go
    // on reporting a `pi-agent-*` branch that was never created.
    const isolationGuideline = isWorktreeIsolationEnabled()
        ? `\n- Use isolation: "worktree" to give the agent its own git worktree (safe parallel file modifications); leave it unset, or pass "off", for none. The worktree is removed when the agent finishes; if it made changes, they are committed to a branch and the branch is named in the result.`
        : "";
    const isolationCompactGuideline = isWorktreeIsolationEnabled()
        ? `\n- isolation: "worktree" gives the agent its own git worktree (removed on completion); changes land on a branch named in the result.`
        : "";
    // Compact Agent tool description (#91, `toolDescriptionMode: "compact"`) —
    // the same load-bearing facts as the full version at ~75% fewer tokens, for
    // small/local models. Per-option details live in the param descriptions.
    const compactAgentToolDescription = `Launch an autonomous agent for complex, multi-step tasks. Agent types:
${buildCompactTypeListText()}

Custom agents: .claude/agents/<name>.md (shared, read-only in /agents).

Notes:
- description: 3-5 words (shown in UI). Prompts must be self-contained — the agent has not seen this conversation.
- Parallel work: one message, multiple Agent calls — they run concurrently.
- Subagents run in the background by default; you'll be notified when one completes. Pass run_in_background: false only when your very next action depends on the result and nothing else could usefully happen while it runs. Never fabricate or predict a pending agent's results — if the user asks before the notification arrives, say it's still running.
- The result is not shown to the user — summarize it for them. Verify an agent's claimed code changes before reporting work done.
- resume continues a previous agent by ID; steer_subagent messages a running one.${isolationCompactGuideline}`;
    const fullAgentToolDescription = `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${buildTypeListText()}

Custom agents are defined in .claude/agents/<name>.md and picked up automatically. Definitions are read-only in /agents.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — \`read\` for a known path, \`grep\`/\`find\` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently. If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks.
- When the agent is done, it returns a single message back to you. The result is not visible to the user — to show the user, send a text message with a concise summary.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.
- Agents run in the background by default. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- **Foreground vs background**: Pass \`run_in_background: false\` only when your very next action depends on the agent's result and nothing else could usefully happen while it runs — e.g., a research agent whose finding gates the edit you're about to make. Otherwise let it run in the background (the default) — this includes fire-and-forget work, independent investigations, and anything where the user might hand you something else in the meantime. Wanting the result "next" is not enough on its own.
- **Don't race**: after launching a background agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.
- Use resume with an agent ID to continue a previous agent's work. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use steer_subagent to send mid-run messages to a running background agent.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- If an agent's description says it should be used proactively, try to use it without the user having to ask for it first.
- Use model to specify a different model (as "provider/modelId", or fuzzy e.g. "haiku", "sonnet").
- Use thinking to control extended thinking level.
- Use inherit_context if the agent needs the parent conversation history.${isolationGuideline}${scheduleGuideline}

## Writing the prompt

Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.`;
    // `toolDescriptionMode: "custom"` — user-authored description with live
    // dynamic parts. Project file wins over global; missing/empty falls back to
    // "full" (a stale fallback beats a blank tool description). Only the prose
    // is customizable — the parameter schema stays code-owned.
    const renderToolDescriptionTemplate = (template) => {
        const vars = {
            typeList: buildTypeListText,
            compactTypeList: buildCompactTypeListText,
            agentDir: getAgentDir,
            isolationGuideline: () => isolationGuideline,
            scheduleGuideline: () => scheduleGuideline,
        };
        // Replacement callback (not a string) — agent descriptions may contain `$&` etc.
        return template.replace(/\{\{(\w+)\}\}/g, (raw, name) => {
            if (vars[name])
                return vars[name]();
            console.warn(`[pi-subagents] agent-tool-description.md: unknown placeholder ${raw} left as-is`);
            return raw;
        });
    };
    const loadCustomToolDescription = () => {
        for (const path of [
            join(activeCwd(), ".pi", "agent-tool-description.md"),
            join(getAgentDir(), "agent-tool-description.md"),
        ]) {
            try {
                if (!existsSync(path))
                    continue;
                const text = readFileSync(path, "utf-8").trim();
                if (text)
                    return renderToolDescriptionTemplate(text);
                console.warn(`[pi-subagents] ${path} is empty — ignoring`);
            }
            catch (err) {
                console.warn(`[pi-subagents] failed to read ${path}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return undefined;
    };
    const agentToolDescription = (() => {
        const mode = getToolDescriptionMode();
        if (mode === "compact")
            return compactAgentToolDescription;
        if (mode === "custom") {
            const custom = loadCustomToolDescription();
            if (custom)
                return custom;
            console.warn('[pi-subagents] toolDescriptionMode is "custom" but no agent-tool-description.md found — using "full"');
        }
        return fullAgentToolDescription;
    })();
    // Held rather than registered inline: the mention clone reuses this exact
    // definition, so the agent it starts is an ordinary top-level spawn instead
    // of a second implementation that has to be kept in step with this one.
    const agentTool = defineTool({
        name: SUBAGENT_TOOL_NAMES.AGENT,
        label: "Agent",
        description: agentToolDescription,
        promptSnippet: "Launch autonomous sub-agents for complex multi-step tasks",
        promptGuidelines: [
            "Use Agent with specialized agents when the task matches an agent type's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
            "For broad codebase exploration or research, spawn Agent with an appropriate subagent_type (e.g. Explore). Otherwise use direct tools (read, grep, find) when the target is already known.",
            "When an agent runs in the background, you will be notified on completion — do not poll or sleep waiting for it. Continue with other work instead.",
            "Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
            RELATIVE_PATH_GUIDANCE,
        ],
        parameters: Type.Object({
            prompt: Type.String({
                description: `The task for the agent to perform. ${RELATIVE_PATH_GUIDANCE}`,
            }),
            description: Type.String({
                description: "A short (3-5 word) description of the task (shown in UI).",
            }),
            name: Type.Optional(Type.String({
                description: 'Optional memorable name for this agent, e.g. "auth-audit", so it can be addressed as `@name` at the prompt and by steer_subagent / get_subagent_result. Letters, digits, `_` and `-`. Worth setting when several agents of the same type run at once; omit for one-off work. The agent stays reachable by its type either way.',
            })),
            subagent_type: Type.String({
                description: `The type of specialized agent to use. Available types: ${getAvailableTypes().join(", ")}. Definitions load only from .claude/agents/*.md.`,
            }),
            model: Type.Optional(Type.String({
                description: 'Optional model override. Accepts "provider/modelId" or fuzzy name (e.g. "haiku", "sonnet"). Omit to use the agent type\'s default.',
            })),
            thinking: Type.Optional(Type.String({
                description: `Thinking level: ${THINKING_LEVELS.join(", ")}. Overrides agent default.`,
            })),
            max_turns: Type.Optional(Type.Number({
                description: "Maximum number of agentic turns before stopping. Omit for unlimited (default).",
                minimum: 1,
            })),
            context_warn_percent: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100, description: "Context wrap-up threshold; default 30%. Omission enables automatic protection. Must be below context_stop_percent; resumes retain prior thresholds unless explicitly overridden." })),
            context_stop_percent: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 100, description: "Context abort threshold; default 50%. Preserves available partial output, not task completion. Must exceed context_warn_percent; cannot reset a prior hard stop." })),
            deadline_ms: Type.Optional(Type.Number({
                description: "Wall-clock ceiling for this run, in milliseconds. The run ends in a `timeout` status with its " +
                    "partial output kept. Use it for work that can stall on a provider rather than on turns. " +
                    "Omit for the project default; use 0 to make this run unlimited.",
                minimum: 0,
            })),
            tools: Type.Optional(Type.Array(Type.String(), {
                description: "Built-in tool names or ext: selectors to add for this run only. The agent's disallowed_tools still wins.",
            })),
            skills: Type.Optional(Type.Array(Type.String(), {
                description: "Named skills to add for this run only. Ignored when isolated is true.",
            })),
            extensions: Type.Optional(Type.Array(Type.String(), {
                description: "Extension names or paths to add for this run only. Ignored when isolated is true.",
            })),
            run_in_background: Type.Optional(Type.Boolean({
                description: "Defaults to true — the agent runs detached, returning its ID immediately, and you are notified on completion. Set false only when your very next action depends on the result; the call then blocks and returns the agent's full output inline.",
            })),
            resume: Type.Optional(Type.String({
                description: "Optional agent ID to resume from. Continues from previous context. Resumes detached like any other spawn; pass run_in_background: false to block and get the result inline. An agent can only be resumed once its current run has finished — use steer_subagent to reach one mid-run.",
            })),
            isolated: Type.Optional(Type.Boolean({
                description: "If true, agent gets no extension/MCP tools — only built-in tools.",
            })),
            inherit_context: Type.Optional(Type.Boolean({
                description: "If true, fork parent conversation into the agent. Default: false (fresh context).",
            })),
            cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Absolute working directory for the child. Configuration remains inherited from the parent project." })),
            work: Type.Optional(WorkBindingSchema),
            ...isolationParam(isWorktreeIsolationEnabled()),
            ...scheduleParam,
        }),
        // ---- Custom rendering: Claude Code style ----
        renderCall(args, theme, context) {
            // A badge closes its own background, which would clear the tool block's row tint
            // for the rest of the line, so the badge restores it. The tint is opened here too:
            // the TUI's Box paints it, but HTML export takes it from CSS, and restoring a
            // background the line never opened is what banded the export before. The line is
            // deliberately left open — Box.applyBackgroundToLine pads to width and *then*
            // wraps, so closing here would leave that padding untinted, and HTML export closes
            // any open span per line anyway. No badge means no tint, so an uncolored agent
            // renders exactly the line it always did.
            const rowBackground = hasAgentBadge(args.subagent_type)
                ? theme.getBgAnsi(context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg")
                : "";
            const desc = args.description ?? "";
            const name = renderAgentName(args.subagent_type, theme, {
                fallbackColor: "toolTitle",
                restoreBackground: rowBackground,
                bold: true,
            });
            return new Text(rowBackground + "▸ " + name + (desc ? "  " + theme.fg("muted", desc) : ""), 0, 0);
        },
        renderResult(result, { expanded, isPartial }, theme, renderContext) {
            const details = result.details;
            const text = result.content[0]?.type === "text" ? result.content[0].text : "";
            // Pi reports pre-execution failures (extension block, abort, argument
            // validation) as `{ content: [reason], details: {} }` with isError set —
            // no status to render, so show the reason instead of inventing one (#199).
            if (renderContext.isError || !details?.status) {
                return new Text(text, 0, 0);
            }
            // Helper: build "haiku · thinking: high · ↻5≤30 · 3 tool uses · 33.8k tokens" stats string
            const stats = (d) => {
                const parts = [];
                if (d.modelName)
                    parts.push(d.modelName);
                if (d.tags)
                    parts.push(...d.tags);
                if (d.turnCount != null && d.turnCount > 0) {
                    parts.push(formatTurns(d.turnCount, d.maxTurns));
                }
                if (d.toolUses > 0)
                    parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
                if (d.tokens)
                    parts.push(d.tokens);
                if (showCost) {
                    const costText = formatCost(d.cost ?? 0);
                    if (costText)
                        parts.push(costText);
                }
                return parts.map(p => fgPreservingNestedStyles(theme, "dim", p)).join(" " + theme.fg("dim", "·") + " ");
            };
            // ---- While running (streaming) ----
            if (isPartial || details.status === "running") {
                const frame = SPINNER[details.spinnerFrame ?? 0];
                const s = stats(details);
                const status = renderRunningAgentStatus(frame, s, details.activity ?? "thinking…", theme);
                // Claude Code's hint, after the same 2s: a call that finishes quickly
                // never flashes it.
                if (details.backgroundHint && details.durationMs >= BACKGROUND_HINT_DELAY_MS) {
                    status.addChild(new Text(theme.fg("dim", "     (ctrl+b to run in background)"), 0, 0));
                }
                return status;
            }
            // ---- Background agent launched ----
            if (details.status === "skipped")
                return new Text(text, 0, 0);
            if (details.status === "background") {
                return new Text(theme.fg("dim", `  ⎿  Running in background (ID: ${details.agentId})`), 0, 0);
            }
            // ---- Completed / Steered ----
            if (details.status === "completed" || details.status === "steered") {
                const isSteered = details.status === "steered";
                const icon = isSteered ? theme.fg("warning", "✓") : theme.fg("success", "✓");
                const s = stats(details);
                let line = icon + (s ? " " + s : "");
                // A run under a second is effectively instant: show no duration.
                if (details.durationMs >= 1000) {
                    line += " " + theme.fg("dim", "·") + " " + theme.fg("dim", formatElapsed(details.durationMs));
                }
                if (expanded) {
                    const resultText = result.content[0]?.type === "text" ? result.content[0].text : "";
                    if (resultText) {
                        const lines = resultText.split("\n").slice(0, 50);
                        for (const l of lines) {
                            line += "\n" + theme.fg("dim", `  ${l}`);
                        }
                        if (resultText.split("\n").length > 50) {
                            line += "\n" + theme.fg("muted", "  ... (use get_subagent_result with verbose for full output)");
                        }
                    }
                }
                else {
                    const doneText = isSteered ? (details.contextSteered ? "Wrapped up (context warning)" : "Wrapped up (turn limit)") : "Done";
                    line += "\n" + theme.fg("dim", `  ⎿  ${doneText}`);
                }
                return new Text(line, 0, 0);
            }
            // ---- Stopped (user-initiated abort) ----
            if (details.status === "stopped") {
                const s = stats(details);
                let line = theme.fg("dim", "■") + (s ? " " + s : "");
                line += "\n" + theme.fg("dim", "  ⎿  Stopped");
                return new Text(line, 0, 0);
            }
            // Anything left ("queued", or a status added later) has no rendering of
            // its own — the turn-limit wording below must not be the catch-all.
            if (details.status !== "error" && details.status !== "aborted" && details.status !== "timeout") {
                return new Text(text, 0, 0);
            }
            // ---- Error / Aborted (hard max_turns) ----
            const s = stats(details);
            let line = theme.fg("error", "✗") + (s ? " " + s : "");
            if (details.status === "error") {
                line += "\n" + theme.fg("error", `  ⎿  Error: ${details.error ?? "unknown"}`);
            }
            else if (details.status === "timeout") {
                line += "\n" + theme.fg("error", "  ⎿  Timed out (wall-clock deadline; partial output may be incomplete)");
            }
            else {
                line += "\n" + theme.fg("warning", details.contextAborted ? "  ⎿  Aborted (context ceiling)" : "  ⎿  Aborted (max turns exceeded)");
            }
            return new Text(line, 0, 0);
        },
        // ---- Execute ----
        execute: async (toolCallId, params, signal, onUpdate, ctx) => {
            currentCtx = ctx;
            // Ensure we have UI context for widget rendering
            widget.setUICtx(ctx.ui);
            // Reload custom agents so new project/global .md files are picked up without restart
            reloadCustomAgents(false, ctx.cwd);
            const rawType = params.subagent_type;
            // Single decision point for dispatch (#183): unknown, disabled and
            // case-ambiguous types are refused here, BEFORE anything spawns, so a
            // background or scheduled call can't start running the wrong agent while
            // the caller is still unaware. `fallbackSubagent` decides whether an
            // unresolvable type falls back or fails closed.
            const dispatch = resolveSpawnType(rawType);
            // `resume` replays a stored session and ignores `subagent_type` entirely,
            // but the parameter is required by the schema — so gating it here would
            // make a live agent unresumable the moment its type is deleted, disabled,
            // or gains a case-clashing sibling. Only a real spawn is gated.
            if (!dispatch.ok && !params.resume)
                return textResult(dispatch.message);
            const subagentType = dispatch.ok ? dispatch.type : rawType;
            // What the caller actually asked for, named once: `fellBackFrom` is "" for
            // a blank request, so reading it inline invites the `??`-vs-`||` slip that
            // once persisted an empty type into a scheduled job.
            const requestedType = (dispatch.ok && dispatch.fellBackFrom) || subagentType;
            // Computed at resolution rather than after the run, so the background and
            // schedule branches carry it too — previously it existed only on the
            // foreground path. Resume deliberately doesn't: it replays the stored
            // session and ignores `subagent_type` entirely, so a note about type
            // substitution would be describing something that didn't happen.
            const fallbackNote = dispatch.ok && dispatch.fellBackFrom !== undefined
                ? `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${resolveType(subagentType) ? subagentType : "the fallback agent config"}.\n\n`
                : "";
            const displayName = getDisplayName(subagentType);
            // Get agent config (if any)
            const customConfig = getAgentConfig(subagentType);
            const resolvedConfig = resolveAgentInvocationConfig(customConfig, params, {
                worktreeAllowed: isWorktreeIsolationEnabled(),
                defaultRunInBackground: getBackgroundByDefault(),
            });
            // Resolve model from agent config first; tool-call params only fill gaps.
            // Any explicit model input — caller param OR agent frontmatter — must
            // resolve. A pin that can't run is a loud failure, not a silent drop to
            // the parent model. Leave the inherited parent unset so a pin and a
            // default stay distinct for the unpinned selector.
            let explicitModel;
            if (resolvedConfig.modelInput) {
                const resolved = resolveModel(resolvedConfig.modelInput, ctx.modelRegistry);
                if (typeof resolved === "string")
                    return textResult(resolved);
                explicitModel = resolved;
            }
            // Scope validation for an explicit pin. An unpinned helper is filtered
            // against the parent project's allowlist inside the selector.
            if (explicitModel) {
                const scopeVerdict = checkModelScope({
                    model: explicitModel,
                    cwd: ctx.cwd,
                    modelRegistry: ctx.modelRegistry,
                    callerSupplied: resolvedConfig.modelFromParams,
                    agentLabel: customConfig?.displayName ?? subagentType,
                    modelInput: resolvedConfig.modelInput,
                });
                if (scopeVerdict.kind === "error")
                    return textResult(scopeVerdict.message);
                if (scopeVerdict.kind === "warn")
                    ctx.ui.notify(scopeVerdict.message, "warning");
            }
            const thinking = resolvedConfig.thinking;
            const inheritContext = resolvedConfig.inheritContext;
            const runInBackground = resolvedConfig.runInBackground;
            const isolated = resolvedConfig.isolated;
            const isolation = resolvedConfig.isolation;
            const work = validateWorkBinding(params.work);
            if (work && (params.isolation === "worktree" || customConfig?.isolation === "worktree")) {
                throw new Error("Work binding cannot be combined with Agent worktree isolation.");
            }
            let capabilityAdditions;
            try {
                capabilityAdditions = validateCapabilityAdditions({
                    tools: resolvedConfig.tools,
                    skills: resolvedConfig.skills,
                    extensions: resolvedConfig.extensions,
                });
            }
            catch (err) {
                return textResult(err instanceof Error ? err.message : String(err));
            }
            const hasCapabilityAdditions = Object.values(capabilityAdditions).some((value) => value?.length);
            // Whether this spawn writes its .output transcript. Per-agent
            // frontmatter (`output_transcript`) wins; otherwise the project/global
            // default applies. `attachTranscript` below is the SOLE gate — every
            // downstream consumer keys off record.outputFile being set, so no spawn
            // path can re-enable the transcript by accident.
            const outputTranscript = customConfig?.outputTranscript ?? getOutputTranscriptDefault();
            const attachTranscript = (rec, agentId) => {
                if (!rec || !outputTranscript)
                    return;
                rec.outputFile = createOutputFilePath(ctx.cwd, agentId, ctx.sessionManager.getSessionId());
                writeInitialEntry(rec.outputFile, agentId, params.prompt, ctx.cwd);
            };
            const modelDescription = explicitModel ? describeModel(explicitModel) : {};
            const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns());
            try {
                if (!params.resume)
                    resolveEffectiveContextThresholds(resolvedConfig.contextWarnPercent, resolvedConfig.contextStopPercent);
            }
            catch (err) {
                return textResult(err instanceof Error ? err.message : String(err));
            }
            const agentInvocation = {
                ...modelDescription,
                ...describeRequestedModel(params.model ?? resolvedConfig.modelInput, ctx.modelRegistry),
                thinking: thinking ?? ctx.thinkingLevel,
                requestedThinking: (params.thinking ?? thinking ?? ctx.thinkingLevel),
                // Explicit value only — the default fallback would just add noise.
                // Normalize so `0` (unlimited) doesn't surface as a misleading "max turns: 0".
                maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
                isolated,
                inheritContext,
                runInBackground,
                isolation,
            };
            // Tool-result render shows the mode label too; viewer's header already does.
            const modeLabel = getPromptModeLabel(subagentType);
            const { modelName, tags: invocationTags } = buildInvocationTags(agentInvocation);
            const agentTags = modeLabel ? [modeLabel, ...invocationTags] : invocationTags;
            const detailBase = {
                displayName,
                description: params.description,
                subagentType,
                modelName,
                tags: agentTags.length > 0 ? agentTags : undefined,
            };
            // Once a record exists its actual session outranks the call's prediction.
            const detailBaseFor = (record) => {
                if (!record?.invocation)
                    return detailBase;
                const { modelName, tags } = buildInvocationTags(record.invocation);
                const mode = getPromptModeLabel(record.type);
                return {
                    displayName: getDisplayName(record.type),
                    description: record.description,
                    subagentType: record.type,
                    modelName,
                    tags: mode ? [mode, ...tags] : tags,
                };
            };
            // ---- Schedule: register a job, don't spawn now ----
            if (params.schedule) {
                if (hasCapabilityAdditions) {
                    return textResult("Per-run tools, skills, and extensions cannot be scheduled; define them on the agent or launch it now.");
                }
                if (!isSchedulingEnabled()) {
                    return textResult("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
                }
                if (params.resume) {
                    return textResult("Cannot combine `schedule` with `resume` — schedules create fresh agents.");
                }
                if (params.inherit_context) {
                    return textResult("Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.");
                }
                if (params.run_in_background === false) {
                    return textResult("Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.");
                }
                if (!scheduler.isActive()) {
                    return textResult("Scheduler is not active in this session yet. Try again after the session has fully started.");
                }
                try {
                    const job = scheduler.addJob({
                        name: params.description,
                        description: params.description,
                        schedule: params.schedule,
                        // The caller's own name, not the substitute — the scheduler re-resolves
                        // at fire time, and the original is what a user edits.
                        subagent_type: requestedType,
                        prompt: params.prompt,
                        model: params.model,
                        thinking: thinking,
                        max_turns: effectiveMaxTurns,
                        context_warn_percent: resolvedConfig.contextWarnPercent,
                        context_stop_percent: resolvedConfig.contextStopPercent,
                        isolated: isolated,
                        isolation: isolation,
                        cwd: params.cwd,
                        work,
                    });
                    const next = scheduler.getNextRun(job.id);
                    return textResult(`${fallbackNote}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
                        `Next run: ${next ?? "(unknown)"}. ` +
                        `Manage via /agents → Scheduled jobs.`);
                }
                catch (err) {
                    return textResult(err instanceof Error ? err.message : String(err));
                }
            }
            // Resume existing agent
            if (params.resume) {
                if (hasCapabilityAdditions) {
                    return textResult("Per-run tools, skills, and extensions cannot be added while resuming an existing session; start a fresh agent.");
                }
                const existing = manager.getRecord(params.resume);
                if (!existing || !isTopLevelAgent(existing)) {
                    const predecessor = resolvePersistedAgentRef(params.resume);
                    const recovery = predecessor && workRecoveryDescriptor(predecessor);
                    if (!predecessor || !recovery) {
                        return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
                    }
                    // Recovery is keyed by the authoritative predecessor id, not the
                    // caller's spelling (id, handle, or @handle). Set immediately after
                    // spawn returns, before the first await, so concurrent exact resumes
                    // can only observe and reuse one successor.
                    const priorSuccessor = recoveredWorkAssignments.get(recovery.predecessorAssignmentId);
                    if (priorSuccessor) {
                        const successor = manager.getRecord(priorSuccessor) ?? persistedRecords.get(priorSuccessor);
                        return textResult(`Work recovery already started.\nAgent ID: ${priorSuccessor}\n` +
                            `Type: ${predecessor.type}\nStatus: ${successor?.status ?? "recorded"}`);
                    }
                    // Caller-supplied identity and counters never authorize recovery.
                    // Optional work/cwd inputs may only restate the durable predecessor.
                    if ((work && JSON.stringify(work) !== JSON.stringify(predecessor.work))
                        || (params.cwd !== undefined && params.cwd !== predecessor.workLaunch.cwd)) {
                        return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
                    }
                    const recoveryDispatch = resolveSpawnType(predecessor.type);
                    if (!recoveryDispatch.ok || recoveryDispatch.fellBackFrom !== undefined) {
                        return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
                    }
                    const posture = predecessor.invocation;
                    const modelRef = posture.modelId ?? posture.requestedModelId ?? posture.requestedModel;
                    let recoveryModel;
                    if (modelRef) {
                        const resolved = resolveModel(modelRef, ctx.modelRegistry);
                        if (typeof resolved === "string")
                            return textResult(`Cannot recover agent "${params.resume}": ${resolved}`);
                        recoveryModel = resolved;
                    }
                    const recoveryThresholds = resolveContextThresholds({ warn: resolvedConfig.contextWarnPercent, stop: resolvedConfig.contextStopPercent }, predecessor.contextGuard && { warn: predecessor.contextGuard.warnPercent, stop: predecessor.contextGuard.stopPercent }, undefined);
                    const recoveryGuardOptions = {
                        contextWarnPercent: recoveryThresholds.warn,
                        contextStopPercent: recoveryThresholds.stop,
                        contextGuardState: predecessor.contextGuard,
                    };
                    const recoveryInvocation = { ...posture, runInBackground: runInBackground };
                    const recoveryOutputTranscript = getAgentConfig(predecessor.type)?.outputTranscript ?? getOutputTranscriptDefault();
                    const { state: recoveryState, callbacks: recoveryCallbacks } = createActivityTracker(posture.maxTurns);
                    const recoveryReclaim = predecessor.handles.handle
                        && !manager.resolveMention(predecessor.handles.handle)
                        && (!predecessor.handles.alias || !manager.resolveMention(predecessor.handles.alias))
                        ? { handle: predecessor.handles.handle, alias: predecessor.handles.alias }
                        : undefined;
                    let successorId;
                    if (runInBackground) {
                        successorId = manager.spawn(pi, ctx, predecessor.type, params.prompt, {
                            cwd: predecessor.workLaunch.cwd,
                            work: predecessor.work,
                            recovery,
                            ...recoveryGuardOptions,
                            toolCallId,
                            description: predecessor.description,
                            model: recoveryModel,
                            requestedModel: posture.requestedModel,
                            maxTurns: posture.maxTurns,
                            runDeadlineMs: params.deadline_ms,
                            isolated: posture.isolated,
                            inheritContext: posture.inheritContext,
                            thinkingLevel: posture.thinking,
                            isBackground: true,
                            isolation: posture.isolation,
                            invocation: recoveryInvocation,
                            reclaim: recoveryReclaim,
                            rootSessionId: ctx.sessionManager.getSessionId(),
                            ...recoveryCallbacks,
                        });
                        recoveredWorkAssignments.set(recovery.predecessorAssignmentId, successorId);
                        const successor = manager.getRecord(successorId);
                        if (successor && recoveryOutputTranscript)
                            attachTranscript(successor, successorId);
                        await manager.awaitStartup(successorId);
                        if (successor?.status === "skipped")
                            return textResult(successor.result ?? "Check skipped; no child ran.", buildDetails(detailBaseFor(successor), successor));
                        agentActivity.set(successorId, recoveryState);
                        widget.ensureTimer();
                        widget.update();
                        fleet.ensureTimer();
                        fleet.update();
                        pi.events.emit("subagents:created", {
                            id: successorId, type: predecessor.type, description: predecessor.description, isBackground: true,
                        });
                        return textResult(`Work recovery started in background.\nAgent ID: ${successorId}\nType: ${predecessor.type}\n` +
                            `Description: ${predecessor.description}\n\nYou will be notified when this agent completes.`, { ...detailBaseFor(successor), toolUses: 0, tokens: "", durationMs: 0, status: "background", agentId: successorId });
                    }
                    successorId = manager.spawn(pi, ctx, predecessor.type, params.prompt, {
                        cwd: predecessor.workLaunch.cwd,
                        work: predecessor.work,
                        recovery,
                        ...recoveryGuardOptions,
                        toolCallId,
                        description: predecessor.description,
                        model: recoveryModel,
                        requestedModel: posture.requestedModel,
                        maxTurns: posture.maxTurns,
                        runDeadlineMs: params.deadline_ms,
                        isolated: posture.isolated,
                        inheritContext: posture.inheritContext,
                        thinkingLevel: posture.thinking,
                        isBackground: false,
                        isolation: posture.isolation,
                        invocation: recoveryInvocation,
                        signal,
                        reclaim: recoveryReclaim,
                        rootSessionId: ctx.sessionManager.getSessionId(),
                        ...recoveryCallbacks,
                    });
                    // Spawn returns the identity before asynchronous reserve/bind work.
                    // Fence the ticket synchronously so a parallel foreground retry can
                    // only observe this successor, even when startup later fails.
                    recoveredWorkAssignments.set(recovery.predecessorAssignmentId, successorId);
                    const recovered = manager.getRecord(successorId);
                    if (recoveryOutputTranscript)
                        attachTranscript(recovered, successorId);
                    await manager.awaitStartup(successorId);
                    await recovered.promise;
                    if (!appendCompletedRecord(recovered, false, true))
                        throw new Error(`Could not persist recovered agent "${successorId}".`);
                    recovered.resultConsumed = true;
                    if (recovered.status === "error") {
                        return textResult(`Agent failed: ${recovered.error}${getFailureNote(recovered.failureKind)}${partialOutputSuffix(recovered)}`);
                    }
                    if (recovered.status === "timeout")
                        return textResult(`Agent timed out (wall-clock deadline).${partialOutputSuffix(recovered)}`);
                    return textResult(`Agent ${recovered.status}${getForegroundOutcomeNote(recovered.status, recovered.stopReason, recovered.contextAborted === true, recovered.contextSteered === true)}.\n\n${recovered.result?.trim() || "No output."}`);
                }
                // A detached resume hands control back while the record stays
                // "running", so nothing stops the model from resuming the same agent
                // again mid-run. Reject before retaining this call's requested posture:
                // a call that never executes must leave the visible record untouched.
                // Foreground resumes must be rejected as well: manager.resume resets the
                // live record and would otherwise send a second prompt to its session.
                if (existing.status === "running" || existing.status === "queued") {
                    return textResult(`Agent "${params.resume}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
                        `Use steer_subagent to send it a message mid-run, or get_subagent_result to wait for it.`);
                }
                if (!existing.session) {
                    return textResult(`Agent "${params.resume}" has no active session to resume.`);
                }
                // Validate against the retained pair before any requested-posture or
                // transcript mutation. A partial override must not use fresh defaults.
                try {
                    resolveContextThresholds({ warn: resolvedConfig.contextWarnPercent, stop: resolvedConfig.contextStopPercent }, existing.contextGuard && { warn: existing.contextGuard.warnPercent, stop: existing.contextGuard.stopPercent }, undefined);
                }
                catch (err) {
                    return textResult(err instanceof Error ? err.message : String(err));
                }
                // A resume cannot change session settings, but retain what an accepted
                // call asked so any effective/requested difference remains visible.
                existing.invocation ??= {};
                if (params.model)
                    Object.assign(existing.invocation, describeRequestedModel(params.model, ctx.modelRegistry));
                if (params.thinking)
                    existing.invocation.requestedThinking = params.thinking;
                // Background resume: detached run that notifies on completion, mirroring
                // a background spawn. Previously run_in_background was silently ignored
                // on resume (this branch returned before the background branch below),
                // so a resumed agent always blocked the main loop until it finished.
                if (runInBackground) {
                    const id = existing.id;
                    const record = await startBackgroundResume(ctx, existing, params.prompt, {
                        outputTranscript,
                        maxTurns: effectiveMaxTurns,
                        contextWarnPercent: resolvedConfig.contextWarnPercent,
                        contextStopPercent: resolvedConfig.contextStopPercent,
                        runDeadlineMs: params.deadline_ms,
                        toolCallId,
                        work,
                        cwd: params.cwd,
                    });
                    if (!record) {
                        return textResult(`Failed to resume agent "${params.resume}".`);
                    }
                    const isQueued = record.status === "queued";
                    return textResult(`Agent ${isQueued ? "queued" : "resumed"} in background.\n` +
                        `Agent ID: ${id}\n` +
                        `Type: ${existing.type}\n` +
                        (record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
                        (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
                        `\nYou will be notified when this agent completes.\n` +
                        `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.`, { ...detailBaseFor(record), toolUses: record.toolUses, tokens: "", durationMs: 0, status: "background", agentId: id });
                }
                const record = await manager.resume(params.resume, params.prompt, signal, {
                    work,
                    cwd: params.cwd,
                    toolCallId,
                    runDeadlineMs: params.deadline_ms,
                    contextWarnPercent: resolvedConfig.contextWarnPercent,
                    contextStopPercent: resolvedConfig.contextStopPercent,
                });
                if (!record) {
                    return textResult(`Failed to resume agent "${params.resume}".`);
                }
                // Foreground resume bypasses AgentManager.onComplete. Persist its fresh
                // terminal answer as inline-consumed before any return can expose it.
                if (!appendCompletedRecord(record, false, true)) {
                    throw new Error(`Could not persist resumed agent "${params.resume}".`);
                }
                record.resultConsumed = true;
                // A failed resume surfaces the error, plus any partial output THIS
                // resume produced (never the previous turn's answer, #144).
                if (record.status === "error") {
                    return textResult(`Agent failed: ${record.error}${getFailureNote(record.failureKind)}${partialOutputSuffix(record)}`, buildDetails(detailBaseFor(record), record));
                }
                if (record.status === "timeout") {
                    return textResult(`Agent timed out (wall-clock deadline).${partialOutputSuffix(record)}`, buildDetails(detailBaseFor(record), record));
                }
                return textResult(`Agent ${record.status}${getForegroundOutcomeNote(record.status, record.stopReason, record.contextAborted === true, record.contextSteered === true)}.\n\n${record.result?.trim() || "No output."}`, buildDetails(detailBaseFor(record), record));
            }
            // What the model sees for a run it no longer waits on — spawned in the
            // background, or handed there mid-run (ctrl+b / viewer `b`). One text for
            // both, as in Claude Code: from here on they are the same kind of agent.
            const backgroundResult = (id, record) => {
                const isQueued = record?.status === "queued";
                return textResult(`${fallbackNote}Agent ${isQueued ? "queued" : "started"} in background.\n` +
                    `Agent ID: ${id}\n` +
                    `Type: ${displayName}\n` +
                    `Description: ${params.description}\n` +
                    (record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
                    (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
                    `\nYou will be notified when this agent completes.\n` +
                    `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n` +
                    `Do not duplicate this agent's work.`, { ...detailBaseFor(record), toolUses: 0, tokens: "", durationMs: 0, status: "background", agentId: id });
            };
            // Background execution
            if (runInBackground) {
                const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns);
                // Wrap onSessionCreated to wire output file streaming.
                // The callback lazily reads record.outputFile (set right after spawn)
                // rather than closing over a value that doesn't exist yet.
                let id;
                const origBgOnSession = bgCallbacks.onSessionCreated;
                bgCallbacks.onSessionCreated = (session) => {
                    origBgOnSession(session);
                    const rec = manager.getRecord(id);
                    if (rec?.outputFile) {
                        rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
                    }
                };
                // A throw here means the agent never started. Let it out: pi marks the
                // tool call failed, whereas a returned message reads to the model as a
                // subagent that ran and reported this (#179).
                id = manager.spawn(pi, ctx, subagentType, params.prompt, {
                    cwd: params.cwd,
                    work,
                    toolCallId,
                    description: params.description,
                    name: params.name,
                    ...(explicitModel ? { model: explicitModel } : {}),
                    maxTurns: effectiveMaxTurns,
                    contextWarnPercent: resolvedConfig.contextWarnPercent,
                    contextStopPercent: resolvedConfig.contextStopPercent,
                    runDeadlineMs: params.deadline_ms,
                    isolated,
                    inheritContext,
                    thinkingLevel: thinking,
                    isBackground: true,
                    isolation,
                    ...capabilityAdditions,
                    invocation: agentInvocation,
                    rootSessionId: ctx.sessionManager.getSessionId(),
                    ...bgCallbacks,
                });
                // Set output file + join mode synchronously after spawn, before the
                // event loop yields — onSessionCreated is async so this is safe.
                const joinMode = resolveJoinMode(defaultJoinMode, true);
                const record = manager.getRecord(id);
                if (record && joinMode) {
                    record.joinMode = joinMode;
                    record.toolCallId = toolCallId;
                    attachTranscript(record, id);
                }
                // The copy is asynchronous; preserve the tool-error contract on failure.
                await manager.awaitStartup(id);
                if (record?.status === "skipped") {
                    record.resultConsumed = true;
                    return textResult(record.result ?? "Check skipped; no child ran.", buildDetails(detailBaseFor(record), record));
                }
                if (joinMode == null || joinMode === 'async') {
                    // Foreground/no join mode or explicit async — not part of any batch
                }
                else {
                    // smart or group — add to current batch
                    currentBatchAgents.push({ id, joinMode });
                    // Debounce: reset timer on each new agent so parallel tool calls
                    // dispatched across multiple event loop ticks are captured together
                    if (batchFinalizeTimer)
                        clearTimeout(batchFinalizeTimer);
                    batchFinalizeTimer = setTimeout(finalizeBatch, 100);
                }
                agentActivity.set(id, bgState);
                widget.ensureTimer();
                widget.update();
                fleet.ensureTimer();
                fleet.update();
                if (record)
                    pi.events.emit("subagents:created", { ...announceInfo(record), isBackground: true });
                return backgroundResult(id, record);
            }
            // Foreground (synchronous) execution — stream progress via onUpdate
            let spinnerFrame = 0;
            const startedAt = Date.now();
            let fgId;
            // Set once the run is live and can be handed to the background — see
            // `foregroundHandoffs`. Unset while queued: there is no run to hand over.
            let handoffId;
            // Set by the handoff. From then on `onUpdate` is a dead handle (pi drops
            // updates once `execute` has returned), so `streamUpdate` stops building
            // them; the tracker keeps `fgState` live for the widget and FleetView.
            let backgrounded = false;
            // Set only while the spawn is parked on a foreground concurrency slot
            // (maxConcurrentForeground); undefined the rest of the time, including
            // always when the limit is unset.
            let queuedAhead;
            const streamUpdate = () => {
                if (backgrounded)
                    return;
                // Spend from the record, everything else from the live tracker. `fgId`
                // is set in onSessionCreated below, which fires before the first
                // assistant message — so nothing is spent while this reads zero.
                const fgRecord = fgId ? manager.getRecord(fgId) : undefined;
                const details = {
                    ...detailBaseFor(fgRecord),
                    toolUses: fgState.toolUses,
                    tokens: fgRecord ? formatLifetimeTokens(fgRecord) : "",
                    cost: fgRecord ? getLifetimeCost(fgRecord.lifetimeUsage) : 0,
                    turnCount: fgState.turnCount,
                    maxTurns: fgState.maxTurns,
                    durationMs: Date.now() - startedAt,
                    // Deliberately still "running" while queued: the renderer routes any
                    // status it doesn't know to raw text (see the catch-all below), which
                    // would drop the spinner and read as hung. Only the activity line
                    // changes — "thinking…" would be a lie for an agent that has not
                    // started and may not for minutes.
                    status: "running",
                    activity: queuedAhead === undefined
                        ? describeActivity(fgState.activeTools, fgState.responseText)
                        : `queued — waiting for a foreground slot${queuedAhead > 0 ? ` (${queuedAhead} ahead)` : ""}`,
                    spinnerFrame: spinnerFrame % SPINNER.length,
                    // One hint per batch, as in Claude Code: on the earliest call still
                    // pending (a Map iterates in insertion order). ctrl+b takes them all.
                    backgroundHint: handoffId !== undefined && foregroundHandoffs.keys().next().value === handoffId,
                };
                onUpdate?.({
                    content: [{ type: "text", text: `${fgState.toolUses} tool uses...` }],
                    details: details,
                });
            };
            const { state: fgState, callbacks: fgCallbacks } = createActivityTracker(effectiveMaxTurns, streamUpdate);
            // Wire session creation: register in widget + stream to output file.
            // The output file path is set synchronously after spawn (below),
            // before onSessionCreated fires — same pattern as background agents.
            const origOnSession = fgCallbacks.onSessionCreated;
            fgCallbacks.onSessionCreated = (session) => {
                origOnSession(session);
                // It really started — stop reporting it as queued, and repaint now
                // rather than leaving the stale line up for the next spinner tick.
                // Guarded, so a spawn that never queued emits no extra update.
                if (queuedAhead !== undefined) {
                    queuedAhead = undefined;
                    streamUpdate();
                }
                for (const a of manager.listAgents()) {
                    if (a.session === session) {
                        fgId = a.id;
                        agentActivity.set(a.id, fgState);
                        widget.ensureTimer();
                        fleet.ensureTimer();
                        fleet.update();
                        break;
                    }
                }
                // Stream conversation to output file (foreground agent logging)
                if (fgId) {
                    const rec = manager.getRecord(fgId);
                    if (rec?.outputFile) {
                        rec.outputCleanup = streamToOutputFile(session, rec.outputFile, fgId, ctx.cwd);
                    }
                }
            };
            // Animate spinner at ~80ms (smooth rotation through 10 braille frames)
            const spinnerInterval = setInterval(() => {
                spinnerFrame++;
                streamUpdate();
            }, 80);
            streamUpdate();
            // ctrl+b or the viewer's `b` wakes this with the run already handed over
            // (`sendForegroundToBackground`), raced against the run below. The
            // manager only accepts a handoff of a run that has not settled, and the
            // wake-up resolves synchronously with it, so whichever promise wins is
            // the truth: the result is never also delivered as a notification.
            let wakeBackgrounded;
            const handedOff = new Promise(resolve => { wakeBackgrounded = () => resolve(undefined); });
            let fgResult;
            try {
                fgResult = await Promise.race([manager.spawnAndWait(pi, ctx, subagentType, params.prompt, {
                        cwd: params.cwd,
                        work,
                        toolCallId,
                        description: params.description,
                        name: params.name,
                        ...(explicitModel ? { model: explicitModel } : {}),
                        maxTurns: effectiveMaxTurns,
                        contextWarnPercent: resolvedConfig.contextWarnPercent,
                        contextStopPercent: resolvedConfig.contextStopPercent,
                        runDeadlineMs: params.deadline_ms,
                        isolated,
                        inheritContext,
                        thinkingLevel: thinking,
                        isolation,
                        ...capabilityAdditions,
                        invocation: agentInvocation,
                        signal,
                        rootSessionId: ctx.sessionManager.getSessionId(),
                        // Deliberately does NOT set fgId: that drives agentActivity, the
                        // widget and the `finally` cleanup below, none of which should see an
                        // agent that has no session and may never get one.
                        onQueued: (_id, ahead) => { queuedAhead = ahead; streamUpdate(); },
                        ...fgCallbacks,
                    }, (fgAgentId) => {
                        // onSpawned: called synchronously after spawn, before onSessionCreated fires.
                        // Set up the output file so streamToOutputFile can pick it up.
                        const fgRec = manager.getRecord(fgAgentId);
                        attachTranscript(fgRec, fgAgentId);
                        // Fires once the run promise exists, i.e. the agent is running. From
                        // here until this call returns, the run can be handed off.
                        handoffId = fgAgentId;
                        foregroundHandoffs.set(fgAgentId, () => {
                            // What a background spawn sets up front: the notification names
                            // this tool call, and it reports alone — its spawn batch is long
                            // closed.
                            if (fgRec) {
                                fgRec.toolCallId = toolCallId;
                                fgRec.joinMode = "async";
                            }
                            backgrounded = true;
                            wakeBackgrounded();
                        });
                    }), handedOff]);
            }
            finally {
                // Runs on both paths, so a startup throw — which now propagates, see
                // the background spawn above (#179) — no longer leaves the spinner
                // ticking or a finished agent on the widget.
                clearInterval(spinnerInterval);
                if (handoffId !== undefined)
                    foregroundHandoffs.delete(handoffId);
                // A handed-off run is still working: its row stays, and the
                // background settle in `onComplete` tears it down when it really ends.
                if (fgId && !backgrounded) {
                    agentActivity.delete(fgId);
                    widget.markFinished(fgId);
                    fleet.onAgentFinished(fgId);
                }
            }
            if (fgResult === undefined)
                return backgroundResult(handoffId, manager.getRecord(handoffId));
            const record = fgResult.record;
            // Get final token count — from the record, like the cost below it, so the
            // two describe the same work when the agent delegated to nested children.
            const tokenText = formatLifetimeTokens(record);
            const details = buildDetails(detailBaseFor(record), record, fgState, { tokens: tokenText });
            if (record.status === "skipped")
                return textResult(record.result ?? "Check skipped; no child ran.", details);
            if (record.status === "error") {
                // Error headline + any partial output the run produced before failing.
                return textResult(`${fallbackNote}Agent failed: ${record.error}${getFailureNote(record.failureKind)}${partialOutputSuffix(record)}`, details);
            }
            if (record.status === "timeout") {
                return textResult(`${fallbackNote}Agent timed out (wall-clock deadline).${partialOutputSuffix(record)}`, details);
            }
            const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
            const statsParts = [`${record.toolUses} tool uses`];
            if (tokenText)
                statsParts.push(tokenText);
            if (showCost) {
                const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
                if (costText)
                    statsParts.push(costText);
            }
            return textResult(`${fallbackNote}Agent ${record.status} in ${formatMs(durationMs)} (${statsParts.join(", ")})${getForegroundOutcomeNote(record.status, record.stopReason, record.contextAborted === true, record.contextSteered === true)}.\n\n` +
                (record.result?.trim() || "No output."), details);
        },
    });
    /**
     * Wrap a tool so its results carry back whatever subagent spend the parent
     * session has not been told about yet (see `PendingUsagePool`).
     *
     * Pi copies `AgentToolResult.usage` onto the persisted tool-result message and
     * folds it into `getSessionStats()`, which is what the footer, the statusline
     * and `/cost` read — so this is the whole of "report usage to the parent".
     *
     * Nothing is attached to a call with no tool-call id. That is the `@handle`
     * mention path (`mention-clone.ts`), which invokes this tool from a fork of the
     * conversation that is discarded moments later: the result never becomes a
     * message in the real session, so usage hung on it would be spend the user paid
     * for and nobody counted. Skipping leaves it pending for the next real result.
     */
    function withUsageReporting(tool) {
        return {
            ...tool,
            execute: async (toolCallId, ...rest) => {
                const result = await tool.execute(toolCallId, ...rest);
                if (!reportUsage || !toolCallId)
                    return result;
                const usage = pendingUsage.drain();
                return usage ? { ...result, usage } : result;
            },
        };
    }
    function registerToolReportingUsage(tool) {
        pi.registerTool(withUsageReporting(tool));
    }
    // The mention path is handed THIS object, not the bare `agentTool` — see the
    // mention-clone header on why the clone must call the registered tool.
    const registeredAgentTool = withUsageReporting(agentTool);
    pi.registerTool(registeredAgentTool);
    // ---- Workflow tool ----
    /**
     * Live runs, by task id. The tool returns before the run finishes, so its
     * result card looks the task up here on every render rather than freezing a
     * snapshot into `details` — that is what makes the inline card follow a
     * background run.
     */
    const workflowTasks = new Map();
    /**
     * Detached runs until each has settled AND handed its result to the outbox —
     * what a headless parent's drain waits on. `workflowTasks` keeps finished
     * runs for their cards, and between stages a run has no agent in the
     * manager, so neither can say whether a run is still going.
     */
    const workflowRuns = new Set();
    function trackWorkflowRun(run) {
        workflowRuns.add(run);
        // `.catch` backstop: runWorkflowTask and notifyWorkflowFinished are both
        // non-throwing by contract, but this guarantees a detached run can never
        // surface as an unhandled rejection even if a future throw slips in.
        void run.finally(() => workflowRuns.delete(run)).catch(() => { });
    }
    /**
     * Workflow runs as the fleet list wants them.
     *
     * Mapped here rather than handing `WorkflowTask` over the seam: the list is
     * deliberately ignorant of the workflow engine, and a run's counters live in
     * the progress log rather than on the record, so they are derived per call
     * the same way the card derives them.
     */
    function fleetWorkflows() {
        // Cached counters only, no derivation: the fleet list calls this on a
        // 200ms tick and reads the roster several times per update, so walking a
        // run's progress log here would put O(log) work in the render loop.
        return [...workflowTasks.values()].map(task => ({
            id: task.id,
            name: task.meta?.name ?? task.workflowName ?? task.id,
            status: task.status,
            doneCount: task.doneCount,
            totalCount: task.agentCount,
            startedAt: task.startTime,
            ...(task.endTime !== undefined ? { completedAt: task.endTime } : {}),
            tokens: task.totalTokens,
        }));
    }
    /**
     * Run a task to completion against the real manager, settling the record
     * either way. Never rejects: a run that cannot start (bad `meta`, oversized
     * source, non-JSON `args`) is a failed workflow, and both callers here are
     * detached — a rejection would surface as an unhandled one, and would end a
     * headless drain's wait early.
     */
    async function runWorkflowTask(ctx, task) {
        // This function must never reject (both callers are detached). The payload
        // is built inside the guard as well as emitted there: a stale `pi` throws
        // on emit after a session replacement, and either throw would otherwise
        // surface as an unhandled rejection.
        const announce = (event, build) => {
            try {
                pi.events.emit(event, build());
            }
            catch {
                /* stale `pi`, or a payload that could not be built */
            }
        };
        // Bracket the run on the bus. The per-agent detail between these is pulled
        // on demand via `subagents:rpc:workflow_get`, not pushed — `onProgress`
        // fires per tool call and message per agent, too hot for the bus.
        announce("subagents:workflow_started", () => ({ ...toWorkflowInfo(task), ...workflowArgs(task) }));
        try {
            // Pick up agent files edited mid-session, as the Agent tool and RPC spawns do
            // (#483). Once per run rather than per child, so a fan-out costs one sweep.
            reloadCustomAgents();
            const result = await runWorkflow({
                script: task.script,
                args: task.args,
                signal: task.abortController.signal,
                host: createWorkflowHost({
                    pi,
                    ctx,
                    manager,
                    signal: task.abortController.signal,
                    rootSessionId: ctx.sessionManager.getSessionId(),
                    workflowId: task.id,
                }),
                onProgress: entries => updateWorkflowProgressBatch(task, entries),
                // The dialog's pause / skip / retry keys run through this; it is dropped
                // again when the task settles.
                onControl: control => { task.control = control; },
                journal: {
                    ...(task.replay !== undefined ? { entries: task.replay } : {}),
                    ...(task.journalPath !== undefined
                        ? { append: (entry) => appendJournal(task.journalPath, entry) }
                        : {}),
                },
            });
            completeWorkflowTask(task, result);
        }
        catch (err) {
            failWorkflowTask(task, err instanceof Error ? err.message : String(err));
        }
        announce("subagents:workflow_settled", () => ({ ...toWorkflowInfo(task), ...workflowResult(task) }));
    }
    /**
     * Repaint the widget and fleet list after a run settles. These
     * touch the captured pi UI context, which throws once the session that owned
     * it is replaced (/new, /reload — #309); the caller's delivery still proceeds.
     */
    function redrawWorkflowSurfaces() {
        try {
            widget.update();
            fleet.update();
        }
        catch { /* stale pi: the session these would redraw is gone */ }
    }
    /**
     * Hand a finished run back to the model through the SAME channel a background
     * agent uses — the completion outbox, which delivers at the parent's next
     * boundary — rendered by the existing `subagent-notification` renderer.
     */
    /**
     * Save a `SubagentWorkflow` run's record: `running` when it starts, final
     * when it settles. What `resumeFromRunId` and the lost-run notice read once
     * the in-memory run is gone (see {@link WORKFLOW_RUN_ENTRY_TYPE}).
     */
    function saveWorkflowRun(task) {
        try {
            pi.appendEntry(WORKFLOW_RUN_ENTRY_TYPE, workflowRunEntryData(task));
        }
        catch { /* stale `pi` after a session replacement */ }
    }
    /**
     * The notice telling the model about workflow runs the previous session lost,
     * as Claude Code does when a session is resumed: one `stopped` task
     * notification each, or one summary above {@link LOST_WORKFLOW_NOTICE_LIMIT}.
     * `before_agent_start` sends it with the next user turn rather than waking the
     * session. Once in the session, the notice itself keeps a later session quiet
     * (`unnotifiedLatestEntries`). Nothing is resumed here: the notice says how.
     *
     * Workflow runs only. The fork's `subagents:record` entries use its own
     * versioned ledger shape, not upstream's, so this notice does not read them
     * and lost background agents are not reported.
     */
    const lostWorkflowNotice = (ctx) => {
        // With workflows off there is no SubagentWorkflow to resume with. The runs
        // get no notice, so they are reported once workflows are back on.
        if (!isWorkflowsEnabled())
            return undefined;
        const lostRuns = findLostWorkflowRuns(ctx.sessionManager.getBranch(), (runId) => workflowTasks.has(runId));
        if (lostRuns.length === 0)
            return undefined;
        const stopped = getStatusLabel("stopped");
        const items = lostRuns.map((entry) => {
            const resumable = savedRunResumable(entry);
            const summary = `Background workflow "${entry.name}" (run ${entry.runId}) didn't finish before the previous session ended`;
            const note = !resumable.ok
                ? `It was running when the previous session ended and did not complete. It cannot be resumed — ${resumable.reason}.`
                : resumable.replayable
                    ? "No completion record was found for it in the previous session. It may have been stopped, or it may have been running when the previous session ended. To pick up where it left off, call SubagentWorkflow with `resumeFromRunId` set to its run id and the same args, if it had any; agent() calls return cached results up to the first one that failed, no longer matches or never started."
                    : "It was running when the previous session ended and did not complete. Nothing of it can be replayed — no agent() call had finished, or its journal is gone — so running it again starts over.";
            const headline = !resumable.ok
                ? `lost when the previous session ended — cannot be resumed: ${resumable.reason}`
                : resumable.replayable
                    ? "lost when the previous session ended — resume with resumeFromRunId"
                    : "lost when the previous session ended — nothing to replay";
            const details = {
                id: entry.runId,
                description: `Workflow ${entry.name}`,
                status: "stopped",
                toolUses: 0,
                turnCount: 0,
                totalTokens: 0,
                durationMs: 0,
                // The row's collapsed preview is its first line, so that line says what
                // the user needs at a glance: can it be resumed.
                resultPreview: `${headline}\n${summary}. ${note}`,
                lostWork: true,
            };
            const xml = [
                "<task-notification>",
                `<task-id>${entry.runId}</task-id>`,
                `<status>${stopped}</status>`,
                `<summary>${escapeXml(summary)}</summary>`,
                `<note>${escapeXml(note)}</note>`,
                "</task-notification>",
            ].join("\n");
            return { id: entry.runId, name: entry.name, xml, details };
        });
        const content = items.length <= LOST_WORKFLOW_NOTICE_LIMIT
            ? items.map((item) => item.xml).join("\n\n")
            : [
                "<task-notification>",
                `<status>${stopped}</status>`,
                `<summary>${items.length} background workflows didn't finish before the previous session ended</summary>`,
                "<note>No completion record was found for them in the previous session. They may have been stopped, or they may have been running when the previous session ended. To resume one, call SubagentWorkflow with `resumeFromRunId` set to its run id and the same args, if it had any.</note>",
                "<workflows>",
                ...items.map((item) => `${item.id}: ${escapeXml(item.name)}`),
                "</workflows>",
                "</task-notification>",
            ].join("\n");
        // `others` names every further id, so the notice in the session accounts
        // for all of them, the summary above the cap included.
        const [first, ...others] = items.map((item) => item.details);
        const details = { ...first, ...(others.length > 0 && { others }) };
        return { message: { customType: "subagent-notification", content, display: true, details } };
    };
    // Built at each user prompt, not at session_start: a notice waiting in pi's
    // queue would outlive a reload yet be dropped by a quit. Once it is in the
    // session the next prompt finds nothing left to report.
    pi.on("before_agent_start", (_event, ctx) => lostWorkflowNotice(ctx));
    function notifyWorkflowFinished(task) {
        redrawWorkflowSurfaces();
        const result = workflowResultText(task);
        const message = {
            content: formatWorkflowNotification(task),
            details: {
                id: task.id,
                description: `Workflow ${task.workflowName ?? task.id}`,
                status: task.status === "completed" ? "completed" : task.status === "killed" ? "stopped" : "error",
                toolUses: task.totalToolCalls,
                // A workflow has agents, not turns; rendering "↻0" would be noise.
                turnCount: 0,
                totalTokens: task.totalTokens,
                durationMs: elapsedMs(task, Date.now()),
                error: task.error,
                resultPreview: result.length > 500 ? `${result.slice(0, 500)}…` : result,
            },
        };
        outbox.add({ ids: [task.id], build: () => message });
    }
    // Defined unconditionally, registered only when the feature is on — the same
    // shape the Agent tool uses. Keeping the definition out of the `if` means the
    // switch changes exactly one thing: whether pi is ever told about the tool.
    const workflowTool = defineTool({
        name: SUBAGENT_TOOL_NAMES.WORKFLOW,
        label: "SubagentWorkflow",
        description: renderToolDescriptionTemplate(fullWorkflowToolDescription),
        promptSnippet: "Run a deterministic script that orchestrates many subagents",
        promptGuidelines: [
            "Use SubagentWorkflow when the number of agents depends on something discovered at runtime, when work flows through stages, or when findings should be independently verified. Use Agent for one delegated task or a handful you can name up front.",
            "Prefer `pipeline` over `parallel` — a barrier costs wall-clock whenever the stages are unevenly sized.",
            "A workflow runs in the background and notifies you when it finishes — do not poll or sleep waiting for it.",
        ],
        parameters: Type.Object({
            script: Type.Optional(Type.String({
                maxLength: 524288,
                description: "Inline workflow source. Must begin with `export const meta = { name, description }`.",
            })),
            scriptPath: Type.Optional(Type.String({
                description: "Path to a workflow script file, absolute or relative to the project. Takes precedence over `script` — this is how you re-run an edited workflow.",
            })),
            name: Type.Optional(Type.String({
                description: "Name of a saved workflow — `<name>.js` in .pi/workflows/, .agents/workflows/ or the user's agent dir. Lowest precedence: `scriptPath` and `script` both win over it.",
            })),
            args: Type.Optional(Type.Any({
                description: "Exposed to the script as the global `args`, verbatim. Must be JSON-shaped.",
            })),
            resumeFromRunId: Type.Optional(Type.String({
                pattern: "^wf_[a-z0-9-]{6,}$",
                description: "Run id of an earlier workflow in this session. Its unchanged leading agent() calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live. Same script and args means nothing re-runs.",
            })),
            // Accepted and ignored, as in Claude Code. Models reach for them because
            // every other tool has them, and a hard schema rejection would cost a
            // whole turn to re-emit a script that was already correct. The `meta`
            // block is the one place a workflow is named.
            title: Type.Optional(Type.String({ description: "Ignored — set the workflow title in the script's `meta` block." })),
            description: Type.Optional(Type.String({ description: "Ignored — set the workflow description in the script's `meta` block." })),
        }),
        renderCall(args, theme) {
            return new Text(`${theme.fg("toolTitle", "▸ ")}${theme.bold(theme.fg("toolTitle", "SubagentWorkflow"))}  ${theme.fg("muted", workflowCallName(args))}`, 0, 0);
        },
        renderResult(result, _options, theme, renderContext) {
            const text = result.content[0]?.type === "text" ? result.content[0].text : "";
            const taskId = result.details?.taskId;
            const task = taskId !== undefined ? workflowTasks.get(taskId) : undefined;
            // No task means the run predates this session (a reloaded transcript) or
            // the call never started one — show what `execute` said instead.
            if (renderContext.isError || !task)
                return new Text(text, 0, 0);
            return renderWorkflowCard({
                progress: task.workflowProgress,
                task: {
                    status: task.status,
                    workflowName: task.workflowName,
                    startTime: task.startTime,
                    endTime: task.endTime,
                    totalPausedMs: task.totalPausedMs,
                },
                meta: task.meta,
                agentCount: task.agentCount,
                totalTokens: task.totalTokens,
            }, theme);
        },
        execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
            // The session's saved records too: a run from before a reload or a
            // restart is no longer in memory, but its journal still is on disk.
            const resumeFrom = resolveResumeTarget(params.resumeFromRunId, workflowTasks, latestWorkflowRunEntries(ctx.sessionManager.getBranch()));
            if (resumeFrom !== undefined && !resumeFrom.ok)
                return textResult(resumeFrom.message);
            // A resume with no source of its own re-runs what that run ran. The
            // common case is an edited script, but "run that again, cheaply" should
            // not require repeating a path the run already knows.
            const resolved = resolveWorkflowScript(params.script === undefined && params.scriptPath === undefined && params.name === undefined
                && resumeFrom !== undefined
                ? { scriptPath: resumeFrom.scriptPath }
                : params, ctx.cwd);
            if (!resolved.ok)
                return textResult(resolved.message);
            // Parsed before anything is scheduled: a bad `meta` is an authoring error
            // the model can fix immediately, and reporting it as a background run
            // that failed a second later would just cost a turn.
            let meta;
            try {
                meta = extractMeta(resolved.script).meta;
            }
            catch (err) {
                return textResult(err instanceof Error ? err.message : String(err));
            }
            const runId = workflowRunId();
            // Every invocation lands on disk next to the agent transcripts, so
            // iterating is edit-the-file-then-rerun-with-scriptPath rather than
            // re-emitting the whole source. The journal sits beside it under the same
            // id, which is what makes a run id enough to resume from.
            let savedPath;
            let journalPath;
            try {
                const dir = sessionTaskDir(ctx.cwd, ctx.sessionManager.getSessionId());
                savedPath = join(dir, `${runId}.workflow.js`);
                writeFileSync(savedPath, resolved.script, "utf-8");
                journalPath = join(dir, `${runId}.workflow.jsonl`);
            }
            catch (err) {
                savedPath = undefined;
                journalPath = undefined;
                console.warn(`[pi-subagents] could not persist workflow script: ${err instanceof Error ? err.message : String(err)}`);
            }
            const replay = resumeFrom !== undefined ? readJournal(resumeFrom.journalPath) : undefined;
            const task = createWorkflowTask({
                id: runId,
                script: resolved.script,
                scriptPath: resolved.scriptPath ?? savedPath,
                args: params.args,
                meta,
                toolCallId,
                ...(journalPath !== undefined ? { journalPath } : {}),
                ...(replay !== undefined && replay.length > 0 ? { replay, resumedFrom: resumeFrom.runId } : {}),
            });
            workflowTasks.set(runId, task);
            saveWorkflowRun(task);
            // The run's own row has to appear now, not when it settles. Its agents
            // are owned by it, so their lifecycle callbacks no longer refresh these
            // surfaces — nothing else would register the widget for a run whose
            // first agent has not started yet.
            widget.update();
            fleet.update();
            // Background, like Claude Code: the id comes back now and the run keeps
            // going without the tool call.
            trackWorkflowRun(runWorkflowTask(ctx, task).then(() => {
                saveWorkflowRun(task);
                notifyWorkflowFinished(task);
            }));
            return {
                content: [{
                        type: "text",
                        text: `Workflow "${meta.name}" started in the background.\n` +
                            `Task ID: ${runId}\n` +
                            (task.scriptPath ? `Script: ${task.scriptPath}\n` : "") +
                            (task.resumedFrom !== undefined
                                ? `Resuming ${task.resumedFrom}: ${task.replay?.length ?? 0} recorded call(s) available to replay.\n`
                                : params.resumeFromRunId !== undefined
                                    ? `Nothing to replay from ${params.resumeFromRunId} — every agent runs live.\n`
                                    : "") +
                            `\nYou will be notified when it finishes — do NOT poll or sleep waiting for it.\n` +
                            `To iterate, edit the script file and call SubagentWorkflow again with scriptPath.`,
                    }],
                details: { taskId: runId },
            };
        },
    });
    if (isWorkflowsEnabled())
        pi.registerTool(workflowTool);
    /**
     * Act on {@link decideWorkflowCollision} — the half that needs the host.
     *
     * The policy (what counts as a conflict, what a pin changes, whether there is
     * anything left to withdraw) lives in `workflow/collisions.ts`; this is the
     * host-facing shell around it: read the registry, warn, and take our tool out
     * of the active set.
     *
     * ## Why this can only happen at session_start
     *
     * `getAllTools` throws during extension loading ("Action methods cannot be
     * called during extension loading"), and load order means a check at
     * registration time could not see an extension that has not loaded yet. So
     * the decision cannot gate `registerTool`; it has to undo it. `setActiveTools`
     * is what makes that real rather than cosmetic — pi rebuilds the system
     * prompt from the new set, and `session_start` runs before any turn, so the
     * model never sees a spec we withdrew. A later `_refreshToolRegistry` keeps
     * the active set it had and only adds names new to the registry, so ours does
     * not creep back.
     *
     * Best-effort and swallowed. A diagnostic that took the session down would be
     * worse than the collision it reports.
     */
    let collisionsChecked = false;
    function resolveWorkflowCollisions(ctx) {
        if (collisionsChecked)
            return;
        collisionsChecked = true;
        const warn = (message) => {
            if (ctx.hasUI)
                ctx.ui.notify(message, "warning");
            else
                console.warn(`[pi-subagents] ${message}`);
        };
        try {
            if (!isWorkflowsEnabled())
                return;
            const verdict = decideWorkflowCollision({
                tools: pi.getAllTools(),
                // Identifies our own registration: this extension does not know its
                // install path, and the description is the one field certainly ours.
                ownDescription: workflowTool.description,
                pinned: isWorkflowsPinned(),
            });
            if (verdict.kind === "none")
                return;
            if (verdict.kind === "report") {
                warn(verdict.message);
                return;
            }
            workflowsEnabled = false; // not setWorkflowsEnabled: this is not the user pinning it
            widget.update();
            fleet.update();
            warn(verdict.message);
            if (!verdict.withdraw)
                return;
            const active = pi.getActiveTools();
            if (active.includes(SUBAGENT_TOOL_NAMES.WORKFLOW)) {
                pi.setActiveTools(active.filter(name => name !== SUBAGENT_TOOL_NAMES.WORKFLOW));
            }
        }
        catch {
            // getAllTools/setActiveTools are unavailable in some hosts (print mode,
            // RPC). Not being able to check is not a reason to fail the session.
        }
    }
    /**
     * `--subagents-workflow-file=<path>` — run a script at startup, with no LLM
     * round-trip deciding whether to call the tool.
     *
     * Read here rather than at activation because that is the only place the real
     * value exists: the host activates extensions first and applies collected CLI
     * flags second, so `getFlag` during activation returns the registered default
     * and nothing else. `examples/extensions/ssh.ts` reads its flag from
     * session_start for exactly this reason.
     */
    let workflowFlagHandled = false;
    function runWorkflowFlag(ctx) {
        if (workflowFlagHandled)
            return;
        const flag = pi.getFlag(WORKFLOW_FILE_FLAG);
        if (flag === undefined || flag === false)
            return;
        workflowFlagHandled = true;
        const report = (message, level) => {
            if (ctx.hasUI)
                ctx.ui.notify(message, level);
            else
                console.warn(`[pi-subagents] ${message}`);
        };
        // The flag is the same machinery by another door, so the master switch has
        // to close it too — silently ignoring a flag the user typed would be worse
        // than saying why nothing ran.
        if (!isWorkflowsEnabled()) {
            report(`--${WORKFLOW_FILE_FLAG} ignored: workflows are off. Turn them on in /agents → Settings → Workflows, ` +
                'or set `"workflowsEnabled": true` in .pi/subagents.json.', "warning");
            return;
        }
        // A bare `--subagents-workflow-file` parses to boolean `true`. Say what was
        // missing rather than reading a file called "true".
        if (typeof flag !== "string" || flag.trim() === "") {
            report(`--${WORKFLOW_FILE_FLAG} needs a path: --${WORKFLOW_FILE_FLAG}=<path>`, "warning");
            return;
        }
        const path = isAbsolute(flag.trim()) ? flag.trim() : join(ctx.cwd, flag.trim());
        let script;
        try {
            script = readFileSync(path, "utf-8");
        }
        catch (err) {
            report(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`, "warning");
            return;
        }
        let meta;
        try {
            meta = extractMeta(script).meta;
        }
        catch (err) {
            report(err instanceof Error ? err.message : String(err), "warning");
            return;
        }
        const task = createWorkflowTask({ id: workflowRunId(), script, scriptPath: path, meta });
        workflowTasks.set(task.id, task);
        widget.update();
        fleet.update();
        report(`Running workflow ${meta.name}…`, "info");
        // Detached, alongside the session like a user's own turns: session_start is
        // awaited by the host, and a workflow can run for minutes. When it finishes
        // it notifies the model through the same outbox a background SubagentWorkflow
        // uses, so the model can react — under `-p` the headless drain keeps the run
        // open until then.
        trackWorkflowRun(runWorkflowTask(ctx, task).then(() => {
            // Stopped by session_shutdown: the session is gone, so there is no card
            // to save and no model to tell.
            if (sessionEnded)
                return;
            // No tool call to attach a result card to, so the card becomes a session
            // entry (same layout). A run that settles after /new or /reload holds a
            // stale `pi`, which throws on append (#309); each delivery below is
            // guarded too, so the whole settle is stale-safe.
            try {
                pi.appendEntry(WORKFLOW_ENTRY_TYPE, workflowEntryData(task));
            }
            catch (err) {
                console.warn(`[pi-subagents] Workflow ${meta.name} finished, but its result card could not be saved: ` +
                    (err instanceof Error ? err.message : String(err)));
            }
            if (isHeadless(ctx)) {
                // -p / JSON: no user turn follows, so the drain delivers this — route it
                // through the outbox the drain consumes.
                notifyWorkflowFinished(task);
            }
            else {
                // Interactive: a user-launched startup workflow is not a reply to
                // anything. Hand its result to the model as context for the next user
                // turn rather than waking an idle session (#341 needs the outbox only
                // under -p; the SubagentWorkflow tool, being model-initiated, still does).
                redrawWorkflowSurfaces();
                try {
                    pi.sendMessage({ customType: "workflow-result", content: formatWorkflowNotification(task), display: false }, { deliverAs: "nextTurn" });
                }
                catch { /* stale pi */ }
            }
        }));
    }
    // ---- get_subagent_result tool ----
    registerToolReportingUsage(defineTool({
        name: SUBAGENT_TOOL_NAMES.GET_RESULT,
        label: "Get Agent Result",
        description: "Check status and retrieve a background agent's full result — its completion notification carries only a preview. Use the agent ID returned by Agent.",
        promptSnippet: "Check status and retrieve results from a background agent",
        parameters: Type.Object({
            agent_id: Type.String({
                description: "The agent ID to check. The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
            }),
            wait: Type.Optional(Type.Boolean({
                description: "If true, wait for the agent to complete before returning. Default: false.",
            })),
            verbose: Type.Optional(Type.Boolean({
                description: "If true, include the agent's full conversation (messages + tool calls). Default: false.",
            })),
        }),
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
            currentCtx = ctx;
            const liveRecord = resolveAgentRef(params.agent_id);
            if (liveRecord && !isTopLevelAgent(liveRecord)) {
                return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
            }
            // Three tiers, narrowing: the live record, then the durable ledger
            // snapshot, then the in-memory tombstone of a record the sweep took.
            // Evicted is not lost — the sweep bounds memory, it does not expire the
            // answer, and a collection arriving after a long batch is exactly the one
            // that used to come back empty.
            const record = liveRecord ?? resolvePersistedAgentRef(params.agent_id);
            if (!record) {
                const remains = manager.getTombstone(params.agent_id);
                if (remains)
                    return textResult(renderTombstone(remains));
                return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
            }
            // Wait for completion if requested. Persisted records are terminal
            // snapshots; queued/running waiting semantics remain live-manager owned.
            //
            // Two bounds, both of which leave the agent running and unconsumed so its
            // completion notification still arrives: a wall-clock ceiling on this
            // wait, and refusal of a repeat join once one has already hit the ceiling.
            // A blocking join per specialist makes the turn a barrier on the slowest,
            // hiding every sibling that already finished. Cancellation still stops
            // only this tool call.
            // Queued agents have no promise yet (it's created when the queue starts
            // them), so poll until they leave the queue, then await like a running one.
            let waitTimedOut = false;
            if (liveRecord && params.wait && (liveRecord.status === "running" || liveRecord.status === "queued")) {
                if (shouldRefuseRepeatJoin())
                    return textResult(PARALLEL_JOIN_REFUSAL);
                if (!beginBlockingWait())
                    return textResult(PARALLEL_JOIN_REFUSAL);
                const ceilingMs = getWaitCeilingMs();
                const startedWaitingAt = Date.now();
                const remainingMs = () => ceilingMs == null ? undefined : Math.max(0, ceilingMs - (Date.now() - startedWaitingAt));
                try {
                    while (liveRecord.status === "queued" && (remainingMs() ?? 1) > 0) {
                        await abortable(new Promise((resolve) => setTimeout(resolve, QUEUE_WAIT_POLL_MS)), signal);
                    }
                    if (liveRecord.status === "queued") {
                        waitTimedOut = true;
                    }
                    else {
                        const completion = manager.awaitStartup(liveRecord.id).then(() => liveRecord.promise);
                        waitTimedOut = (await waitWithCeiling(completion, remainingMs(), signal)) === "timeout";
                    }
                    noteWaitOutcome(waitTimedOut ? "timeout" : "settled");
                }
                finally {
                    endBlockingWait();
                }
            }
            const terminal = record.status !== "running" && record.status !== "queued";
            const needsConsumption = terminal && !consumedNotificationIds.has(record.id);
            const displayName = getDisplayName(record.type);
            const duration = formatDuration(record.startedAt, record.completedAt);
            const tokens = formatLifetimeTokens(record);
            const contextPercent = isPersistedRecord(record) ? record.contextPercent : getSessionContextPercent(record.session);
            const statsParts = [`Tool uses: ${record.toolUses}`];
            if (tokens)
                statsParts.push(tokens);
            if (showCost) {
                const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
                if (costText)
                    statsParts.push(`Cost: ${costText}`);
            }
            if (contextPercent !== null)
                statsParts.push(`Context: ${Math.round(contextPercent)}%`);
            if (record.compactionCount)
                statsParts.push(`Compactions: ${record.compactionCount}`);
            statsParts.push(`Duration: ${duration}`);
            let output = `Agent: ${record.id}\n` +
                `Type: ${displayName} | Status: ${record.status}${getStatusNote(record.status, stopReasonOf(record), record.contextAborted === true, record.contextSteered === true)} | ${statsParts.join(" | ")}\n` +
                `Description: ${record.description}\n\n`;
            if (record.status === "running" || record.status === "queued") {
                output += waitTimedOut
                    ? `Agent is still running — the wait ceiling (${formatMs(getWaitCeilingMs() ?? 0)}) was reached, ` +
                        "so this wait returned instead of holding your turn. The agent was NOT stopped and its result " +
                        "was NOT consumed: you will be notified when it completes. Do other work in the meantime."
                    : "Agent is still running. Use wait: true or check back later.";
            }
            else if (record.status === "error") {
                output += `Error: ${record.error}` +
                    `${getFailureNote(isPersistedRecord(record) ? undefined : record.failureKind)}` +
                    `${partialOutputSuffix(record)}`;
            }
            else {
                output += record.result?.trim() || "No output.";
            }
            if (params.verbose) {
                const conversation = isPersistedRecord(record)
                    ? record.conversation
                    : record.session ? getAgentConversation(record.session) : undefined;
                if (conversation)
                    output += `\n\n--- Agent Conversation ---\n${conversation}`;
                output += `\n\n--- Delivery Audit ---\nWake claimed: ${claimedNotificationIds.has(record.id) ? "yes" : "no"}\nConsumed: ${terminal ? "yes" : "no"}`;
            }
            // `details` carries the id and status for hosts that track agents from tool
            // results: reading the result cancels the completion notification, which
            // was otherwise their only sign that the agent finished.
            const result = textResult(output, buildDetails({ displayName, description: record.description, subagentType: record.type }, record));
            // Build the complete result first. The synchronous appends are the final
            // operations before return, so failures reject without acknowledging data
            // the caller never received.
            if (needsConsumption) {
                if (liveRecord) {
                    const pending = !liveRecord.resultConsumed && liveRecord.isBackground !== false;
                    if (!appendCompletedRecord(liveRecord, pending, true)) {
                        throw new Error(`Could not persist completed agent "${record.id}".`);
                    }
                }
                consumeNotification(record.id);
                if (liveRecord)
                    liveRecord.resultConsumed = true;
            }
            return result;
        },
    }));
    // ---- steer_subagent tool ----
    registerToolReportingUsage(defineTool({
        name: SUBAGENT_TOOL_NAMES.STEER,
        label: "Steer Agent",
        description: "Send a steering message to a running agent. The message will interrupt the agent after its current tool execution " +
            "and be injected into its conversation, allowing you to redirect its work mid-run. Only works on running agents.",
        promptSnippet: "Send a steering message to redirect a running background agent",
        parameters: Type.Object({
            agent_id: Type.String({
                description: "The agent ID to steer (must be currently running). The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
            }),
            message: Type.String({
                description: "The steering message to send. This will appear as a user message in the agent's conversation.",
            }),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
            const record = resolveAgentRef(params.agent_id);
            if (!record || !isTopLevelAgent(record)) {
                return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
            }
            if (record.status !== "running") {
                return textResult(`Agent "${params.agent_id}" is not running (status: ${record.status}). Cannot steer a non-running agent.`);
            }
            if (!record.session || (record.workLaunch && !record.workLaunch.bound)) {
                // Session not ready yet — queue the steer for delivery once initialized
                if (!record.pendingSteers)
                    record.pendingSteers = [];
                record.pendingSteers.push(params.message);
                pi.events.emit("subagents:steered", { ...toPublicAgentInfo(record), ...(!record.workLaunch && { message: params.message }) });
                return textResult(`Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`);
            }
            try {
                manager.observeWorkPromptDelivery(record);
                await steerAgent(record.session, params.message);
                pi.events.emit("subagents:steered", { ...toPublicAgentInfo(record), ...(!record.workLaunch && { message: params.message }) });
                const tokens = formatLifetimeTokens(record);
                const contextPercent = getSessionContextPercent(record.session);
                const stateParts = [];
                if (tokens)
                    stateParts.push(tokens);
                if (showCost) {
                    const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
                    if (costText)
                        stateParts.push(costText);
                }
                stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
                if (contextPercent !== null)
                    stateParts.push(`context ${Math.round(contextPercent)}% full`);
                if (record.compactionCount)
                    stateParts.push(`${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`);
                return textResult(`Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
                    `Current state: ${stateParts.join(" · ")}`);
            }
            catch (err) {
                return textResult(`Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`);
            }
        },
    }));
    // ---- /agents interactive menu ----
    function getModelLabel(type, registry) {
        const cfg = getAgentConfig(type);
        if (!cfg?.model)
            return "inherit"; // no model configured → really inherits parent
        const label = getModelLabelFromConfig(cfg.model);
        if (!registry)
            return label;
        const resolved = resolveModel(cfg.model, registry);
        // Configured but unresolvable: a spawn with this pin now fails loudly rather
        // than silently inheriting, so flag it as unrunnable instead of a fallback.
        if (typeof resolved === "string")
            return `${label} (unavailable, spawn fails)`;
        // Surface what it actually resolved to when that differs from the config —
        // e.g. a looser version pin. Cosmetic separator/date differences are
        // normalized away so an effectively-identical match stays quiet.
        const resolvedFull = `${resolved.provider}/${resolved.id}`;
        const norm = (s) => s.toLowerCase().replace(/\./g, "-").replace(/-\d{8}$/, "");
        if (norm(cfg.model) === norm(resolvedFull))
            return label;
        return `${label} (→ ${resolvedFull.replace(/-\d{8}$/, "")})`;
    }
    async function showAgentsMenu(ctx) {
        reloadCustomAgents();
        const allNames = getAllTypes();
        // Build select options
        const options = [];
        // Running agents entry (only if there are active agents)
        const agents = manager.listAgents().filter(isTopLevelAgent);
        if (agents.length > 0) {
            const running = agents.filter(a => a.status === "running" || a.status === "queued").length;
            const done = agents.filter(a => a.status === "completed" || a.status === "steered").length;
            options.push(`Running agents (${agents.length}) — ${running} running, ${done} done`);
        }
        // Agent types list
        if (allNames.length > 0) {
            options.push(`Agent types (${allNames.length})`);
        }
        // Scheduled jobs entry (always present when scheduler is active)
        if (scheduler.isActive()) {
            const jobCount = scheduler.list().length;
            options.push(`Scheduled jobs (${jobCount})`);
        }
        // Workflow runs, on the same terms as scheduled jobs: shown only when the
        // feature is on, so the menu never advertises something switched off.
        if (isWorkflowsEnabled()) {
            options.push(`Workflows (${workflowTasks.size})`);
        }
        options.push("Settings");
        const noAgentsMsg = allNames.length === 0 && agents.length === 0
            ? "No agents found. Create specialized subagents that can be delegated to.\n\n" +
                "Each subagent has its own context window, custom system prompt, and specific tools.\n\n" +
                "Try creating: Code Reviewer, Security Auditor, Test Writer, or Documentation Writer.\n\n"
            : "";
        if (noAgentsMsg) {
            ctx.ui.notify(noAgentsMsg, "info");
        }
        const choice = await ctx.ui.select("Agents", options);
        if (!choice)
            return;
        if (choice.startsWith("Running agents (")) {
            await showRunningAgents(ctx);
            await showAgentsMenu(ctx);
        }
        else if (choice.startsWith("Agent types (")) {
            await showAllAgentsList(ctx);
            await showAgentsMenu(ctx);
        }
        else if (choice.startsWith("Scheduled jobs (")) {
            await showSchedulesMenu(ctx, scheduler);
            await showAgentsMenu(ctx);
        }
        else if (choice.startsWith("Workflows (")) {
            await showWorkflowsMenu(ctx, workflowMenuDeps);
            await showAgentsMenu(ctx);
        }
        else if (choice === "Settings") {
            await showSettings(ctx);
            await showAgentsMenu(ctx);
        }
    }
    /**
     * The package that provided an agent, for display only. Undefined for every
     * other source, and for a package path no currently-admitted package owns —
     * which is what a stale `sourcePath` looks like after the gate narrows.
     */
    function packageNameOf(cfg) {
        if (cfg?.source !== "package" || !cfg.sourcePath)
            return undefined;
        return packageNameForPath(cfg.sourcePath, activeCwd());
    }
    async function showAllAgentsList(ctx) {
        const allNames = getAllTypes();
        if (allNames.length === 0) {
            ctx.ui.notify("No agents.", "info");
            return;
        }
        const configs = allNames.map(name => getAgentConfig(name));
        // One row per agent (name in the left column, model on the right); the
        // full description renders below the highlighted row via SettingsList,
        // exactly like the Settings menu — so long descriptions never wrap the list.
        // A package agent's description is prefixed with the package that provided
        // it: the `▪` badge says a package won, not which one.
        const items = allNames.map((name, i) => {
            const cfg = configs[i];
            const model = getModelLabel(name, ctx.modelRegistry);
            return {
                id: name,
                label: `${sourceIndicator(cfg)}${name}`,
                currentValue: model,
                description: rowDescription(name, cfg, packageNameOf(cfg)),
                // Single-value list so Enter "activates" the row (fires onChange with the
                // agent's id) without offering anything to actually cycle.
                values: [model],
            };
        });
        const legend = sourceLegend(configs);
        const selected = await ctx.ui.custom((_tui, _theme, _kb, done) => {
            const slTheme = getSettingsListTheme();
            const list = new SettingsList(items, Math.min(items.length, 12), slTheme, id => done(id), // Enter/Space on a row → return that agent's name
            () => done(undefined));
            const container = new Container();
            container.addChild(new Text("Agent types", 0, 0));
            if (legend)
                container.addChild(new Text(slTheme.hint(legend), 0, 0));
            container.addChild(new Spacer(1));
            container.addChild(list);
            return {
                render: (w) => container.render(w),
                invalidate: () => container.invalidate(),
                handleInput: (data) => list.handleInput?.(data),
            };
        });
        if (selected && getAgentConfig(selected)) {
            await showAgentDetail(ctx, selected);
            await showAllAgentsList(ctx);
        }
    }
    async function showRunningAgents(ctx) {
        const agents = manager.listAgents().filter(isTopLevelAgent);
        if (agents.length === 0) {
            ctx.ui.notify("No agents.", "info");
            return;
        }
        // Numbered + item-paired. Two same-type agents spawned together with the
        // same description render identically here, and resolving the choice by
        // string match would open whichever came first.
        const record = await selectItem(ctx.ui, "Running agents", agents, a => {
            const dn = getDisplayName(a.type);
            // No "(running)" suffix: the row already names the status.
            const dur = formatElapsed((a.completedAt ?? Date.now()) - a.startedAt);
            return `${dn} (${a.description}) · ${a.toolUses} tools · ${a.status} · ${dur}`;
        });
        if (!record)
            return;
        await viewAgentConversation(ctx, record);
        // Back-navigation: re-show the list
        await showRunningAgents(ctx);
    }
    async function viewAgentConversation(ctx, record) {
        if (!record.session) {
            if (record.status === "skipped") {
                ctx.ui.notify("Check skipped. No child ran or verification passed; the lead may continue other work.", "info");
                return;
            }
            ctx.ui.notify(`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`, "info");
            return;
        }
        const session = record.session;
        const activity = agentActivity.get(record.id);
        let overlayOptions = getConversationOverlayOptions({ mode: "regular" });
        await ctx.ui.custom((tui, theme, keybindings, done) => {
            overlayOptions = getConversationOverlayOptions(tui);
            return new ConversationViewer(tui, session, record, activity, theme, done, () => {
                if (manager.abort(record.id)) {
                    ctx.ui.notify(`Stopped "${record.description}".`, "info");
                }
            }, keybindings, (message) => manager.steer(record.id, message), showCost, getViewerMarkdown, (mode) => chooseViewerMarkdown(mode, ctx), getFullscreenScrollbar(), backgroundActionFor(record, message => ctx.ui.notify(message, "info")));
        }, {
            overlay: true,
            overlayOptions: () => overlayOptions,
        });
    }
    async function showAgentDetail(ctx, name) {
        const cfg = getAgentConfig(name);
        if (!cfg) {
            ctx.ui.notify(`Agent config not found for "${name}".`, "warning");
            return;
        }
        ctx.ui.notify(`${cfg.description}
Model: ${getModelLabel(name, ctx.modelRegistry)}
Tools: ${formatToolsSuffix(cfg)}
Source: ${cfg.sourcePath ?? "embedded"}

Definitions are read-only in /agents.`, "info");
    }
    /**
     * Every settings mutation writes this WHOLE object back to disk, so a field
     * missing here is erased from the user's subagents.json the next time they
     * toggle something unrelated. `SubagentsSettings` has every field optional,
     * so a `: SubagentsSettings` return annotation would let a newly-added setting
     * be forgotten here and still type-check. `satisfies` instead: it still checks
     * each value's type and rejects a mistyped key, but leaves the return type
     * inferred so `_NoMissingSettingsKeys` below can check completeness.
     */
    function snapshotSettings() {
        return {
            maxConcurrent: manager.getMaxConcurrent(),
            // 0 = unlimited, and the default — see SubagentsSettings.
            maxConcurrentForeground: manager.getMaxConcurrentForeground(),
            // 0 = unlimited — per SubagentsSettings.defaultMaxTurns docstring and
            // normalizeMaxTurns() in agent-runner.ts (which maps 0 → undefined).
            defaultMaxTurns: getDefaultMaxTurns() ?? 0,
            contextWarnPercent: getDefaultContextThresholds().warn,
            contextStopPercent: getDefaultContextThresholds().stop,
            graceTurns: getGraceTurns(),
            // 0 = unlimited, same convention as defaultMaxTurns above.
            runDeadlineMs: getDefaultRunDeadlineMs() ?? 0,
            waitCeilingMs: getWaitCeilingMs() ?? 0,
            // 0 = no limit, the default — see SubagentsSettings.
            headlessWaitMinutes,
            defaultJoinMode: getDefaultJoinMode(),
            backgroundByDefault: getBackgroundByDefault(),
            schedulingEnabled: isSchedulingEnabled(),
            scopeModels: isScopeModelsEnabled(),
            strictAgentFiles,
            disableDefaultAgents: isDefaultsDisabled(),
            toolDescriptionMode: getToolDescriptionMode(),
            fleetView: isFleetViewEnabled(),
            agentMentions: getAgentMentionMode(),
            rememberAgents: getRememberAgents(),
            sessionLayout: getSessionLayout(),
            cacheRetention: getCacheRetention(),
            widgetMode: getWidgetMode(),
            outputTranscript: getOutputTranscriptDefault(),
            worktreeIsolation: isWorktreeIsolationEnabled(),
            // The user's answer, not the effective one. A stand-down for another
            // extension's workflow tool is scoped to the session it was detected in;
            // writing it here would let an unrelated settings change three menus away
            // freeze it into the file as an explicit `false`, which then survives
            // uninstalling the extension it was deferring to. undefined is dropped by
            // JSON.stringify, so unset stays unset — same reasoning as
            // `fallbackSubagent` below.
            workflowsEnabled: isWorkflowsPinned() ? isWorkflowsEnabled() : undefined,
            maxSubagentDepth: getMaxSubagentDepth(),
            // Deliberately NOT `?? "general-purpose"`: every settings change writes the
            // whole snapshot, and materializing the implicit default would turn it into
            // explicit configuration — which then fails loudly if general-purpose later
            // goes away. undefined is dropped by JSON.stringify.
            fallbackSubagent: getFallbackSubagent(),
            reportUsage: isReportUsageEnabled(),
            showCost: isShowCostEnabled(),
            showModel: isShowModelEnabled(),
            viewerMarkdown: getViewerMarkdown(),
            packageAgents: getPackageAgentsGate(),
            packageWorkflows: getPackageWorkflowsGate(),
        };
    }
    const _settingsSnapshotIsComplete = true;
    void _settingsSnapshotIsComplete;
    /**
     * Whether a package gate lets anything through. `undefined` is the unset
     * default and reads as `true`; an empty allowlist matches nothing, like
     * `false`.
     */
    function gateAdmitsAnything(gate) {
        if (gate === undefined || gate === true)
            return true;
        if (gate === false)
            return false;
        return gate.length > 0;
    }
    /**
     * Settings-row description for a package gate, naming the configured allowlist
     * when there is one. The row itself is on/off — an allowlist is hand-written in
     * `subagents.json` — so the description is the only place it is visible, and a
     * user about to toggle the row can see what they are about to replace.
     */
    function describeGateSetting(gate, base) {
        if (!Array.isArray(gate))
            return base;
        return gate.length > 0
            ? `${base} Currently limited to: ${gate.join(", ")}.`
            : `${base} Currently limited to an empty list, so nothing loads.`;
    }
    const NUMERIC_IDS = new Set([
        "maxConcurrent", "maxConcurrentForeground", "defaultMaxTurns", "graceTurns", "maxSubagentDepth", "runDeadlineSec", "waitCeilingSec",
        "headlessWaitMinutes",
    ]);
    async function showSettings(ctx) {
        function buildItems() {
            const mc = manager.getMaxConcurrent();
            const mcf = manager.getMaxConcurrentForeground();
            const dmt = getDefaultMaxTurns() ?? 0;
            const gt = getGraceTurns();
            const msd = getMaxSubagentDepth();
            // Label what unset actually does — it targets general-purpose even when
            // that is unregistered (the permissive hardcoded tier), so showing "none"
            // there would advertise strict dispatch for the most permissive state.
            // `values` still offers only resolvable targets, so the user cannot
            // persist a fallback that would hard-error on every dispatch.
            const fallbackValue = getFallbackSubagent() ?? "general-purpose";
            const fallbackValues = [...new Set([...getAvailableTypes(), NO_FALLBACK])];
            return [
                {
                    id: "maxConcurrent",
                    label: "Max concurrency",
                    description: "Max concurrent background agents (Enter to type)",
                    currentValue: String(mc),
                    values: [String(mc)],
                },
                {
                    id: "maxConcurrentForeground",
                    label: "Max foreground concurrency",
                    description: "Max concurrent foreground (blocking) agents (0 = unlimited, Enter to type)",
                    currentValue: String(mcf),
                    values: [String(mcf)],
                },
                {
                    id: "defaultMaxTurns",
                    label: "Default max turns",
                    description: "Default max turns before wrap-up (0 = unlimited, Enter to type)",
                    currentValue: String(dmt),
                    values: [String(dmt)],
                },
                {
                    id: "graceTurns",
                    label: "Grace turns",
                    description: "Grace turns after wrap-up steer (Enter to type)",
                    currentValue: String(gt),
                    values: [String(gt)],
                },
                {
                    // Seconds in the UI, milliseconds on the wire: nobody types 300000.
                    id: "runDeadlineSec",
                    label: "Run deadline",
                    description: "Wall-clock ceiling on one agent run, in seconds (0 = unlimited, Enter to type). Ends the run in a `timeout` status with its partial output kept — the turn limit does not bound a run stalled on a provider.",
                    currentValue: String(Math.round((getDefaultRunDeadlineMs() ?? 0) / 1000)),
                    values: [String(Math.round((getDefaultRunDeadlineMs() ?? 0) / 1000))],
                },
                {
                    id: "waitCeilingSec",
                    label: "Wait ceiling",
                    description: "Wall-clock ceiling on one blocking get_subagent_result(wait: true), in seconds (0 = unlimited, Enter to type). The agent keeps running and stays unconsumed, so its completion notification still arrives.",
                    currentValue: String(Math.round((getWaitCeilingMs() ?? 0) / 1000)),
                    values: [String(Math.round((getWaitCeilingMs() ?? 0) / 1000))],
                },
                {
                    id: "maxSubagentDepth",
                    label: "Nested depth",
                    description: "Hard cap on nested delegation — main is 0, its subagents 1 (0/1 = nesting off, Enter to type)",
                    currentValue: String(msd),
                    values: [String(msd)],
                },
                {
                    id: "headlessWaitMinutes",
                    label: "Headless wait (min)",
                    description: "pi -p: minutes to wait for background work before stopping it (0 = no limit, Enter to type)",
                    currentValue: String(headlessWaitMinutes),
                    values: [String(headlessWaitMinutes)],
                },
                {
                    id: "joinMode",
                    label: "Join mode",
                    description: "smart = group parallel agents automatically; group = grouped notification; async = individual notification",
                    // `async` is an older name for `smart`; settings files may still hold it.
                    currentValue: getDefaultJoinMode(),
                    values: ["smart", "group", "async"],
                },
                {
                    id: "backgroundByDefault",
                    label: "Background by default",
                    description: "An Agent call that doesn't say runs detached (off = blocks the turn and returns inline)",
                    currentValue: getBackgroundByDefault() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "schedulingEnabled",
                    label: "Scheduling",
                    description: "Schedule subagent feature (off removes `schedule` param from Agent tool spec on next pi session)",
                    currentValue: isSchedulingEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "workflowsEnabled",
                    label: "Workflows",
                    description: "Scripted workflows, off until explicitly enabled "
                        + "(off keeps the SubagentWorkflow tool out of the tool spec; applies on next pi session)",
                    currentValue: isWorkflowsEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "packageAgents",
                    label: "Package agents",
                    description: describeGateSetting(getPackageAgentsGate(), "Load agents declared by installed pi packages (`pi.subagents.agents` in their package.json). "
                        + "They rank below your global and project agents, so a same-named local file always wins."),
                    currentValue: gateAdmitsAnything(getPackageAgentsGate()) ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "packageWorkflows",
                    label: "Package workflows",
                    description: describeGateSetting(getPackageWorkflowsGate(), "Resolve saved workflow names against scripts declared by installed pi packages "
                        + "(`pi.subagents.workflows`). Searched last, after your project, workspace and personal directories."),
                    currentValue: gateAdmitsAnything(getPackageWorkflowsGate()) ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "scopeModels",
                    label: "Scope models",
                    description: "Validate subagent models against scoped models (/scoped-models)",
                    currentValue: isScopeModelsEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "strictAgentFiles",
                    label: "Strict agent files",
                    description: "Fail startup on an unreadable/unparseable agent .md instead of skipping it with a warning",
                    currentValue: strictAgentFiles ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "disableDefaultAgents",
                    label: "Disable defaults",
                    description: "Hide built-in agents (general-purpose, Explore, Plan) — custom agents are unaffected",
                    currentValue: isDefaultsDisabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "fallbackSubagent",
                    label: "Fallback agent",
                    description: `Agent used when subagent_type is unknown, disabled, or ambiguous; "${NO_FALLBACK}" rejects the call instead (strict dispatch)`,
                    currentValue: fallbackValue,
                    values: fallbackValues,
                },
                {
                    id: "outputTranscript",
                    label: "Output transcript",
                    description: "Write each subagent's .output transcript by default. A custom agent's output_transcript frontmatter overrides this.",
                    currentValue: getOutputTranscriptDefault() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "worktreeIsolation",
                    label: "Worktree isolation",
                    description: "Allow isolation: worktree to copy the repo. Off refuses worktrees on every path immediately — for repos where a copy costs too much time or disk — and drops the `isolation` param from the Agent tool spec on next pi session.",
                    currentValue: isWorktreeIsolationEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "reportUsage",
                    label: "Report usage to session",
                    description: "Add subagent tokens and cost to this session's own totals, so pi's footer and /cost stop reading a delegating session as nearly free. Reported on the next tool result (agents that finish in the background are counted on the one after). Context-window % is unaffected.",
                    currentValue: isReportUsageEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "showCost",
                    label: "Show cost",
                    description: "Show an estimated `~$0.0042` beside subagent token counts in the widget, fleet view, results and notifications. Priced by pi from the model's rates — omitted entirely for a model it has no rates for.",
                    currentValue: isShowCostEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "showModel",
                    label: "Show model",
                    description: "Name the model driving each agent, and the thinking level it is running at, on the widget's running rows. The Agent tool result and the conversation viewer show the pair either way — this adds it to the widget, where the row is already dense.",
                    currentValue: isShowModelEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "viewerMarkdown",
                    label: "Viewer markdown",
                    description: "How much of the conversation viewer renders as Markdown. assistant = assistant text only (default); all = tool results too, for tools that emit Markdown — accepting that a Markdown pass over a diff or a log eats `#` comments, swallows a `---` line and re-fences indented output; off = everything verbatim. `m` in the viewer cycles the same setting (footer: raw / md / md+).",
                    currentValue: getViewerMarkdown(),
                    values: ["off", "assistant", "all"],
                },
                {
                    id: "fleetView",
                    label: "Fleet view",
                    description: "Claude Code-style main+subagents list below the editor (↓/← to navigate, Enter to view)",
                    currentValue: isFleetViewEnabled() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "agentMentions",
                    label: "Agent mentions",
                    description: "Route `@handle message` at the prompt to that agent. model = an off-screen clone of this conversation calls the Agent tool, so the agent gets a context-written prompt, a transcript and per-tool detail, and the chat stays clean; direct = started here from your text, no model call. Messaging and resuming are direct either way.",
                    currentValue: getAgentMentionMode(),
                    values: ["model", "direct", "off"],
                },
                {
                    id: "rememberAgents",
                    label: "Remember agents",
                    description: "Persist subagent sessions so `@handle` can resume one long after it finished",
                    currentValue: getRememberAgents() ? "on" : "off",
                    values: ["on", "off"],
                },
                {
                    id: "sessionLayout",
                    label: "Subagent session layout",
                    description: "per-parent: saved in a folder named after this session, out of /resume and --continue; flat: pi's own session folder, listed in /resume",
                    currentValue: getSessionLayout(),
                    values: ["per-parent", "flat"],
                },
                {
                    id: "cacheRetention",
                    label: "Prompt cache retention",
                    description: "Prompt cache lifetime for subagent model calls: short (5 min on Anthropic), long (1 hour), none, "
                        + "or inherit (pi's default, incl. PI_CACHE_RETENTION). An agent's cache_retention frontmatter overrides it; "
                        + "the main session is unaffected. Applies to agents started after the change",
                    currentValue: getCacheRetention(),
                    values: ["inherit", "short", "long", "none"],
                },
                {
                    id: "widgetMode",
                    label: "Widget",
                    description: "Above-editor agent widget: all = every agent; background = hide foreground (they already render inline); off = hide the widget.",
                    currentValue: getWidgetMode(),
                    values: ["all", "background", "off"],
                },
                {
                    id: "toolDescriptionMode",
                    label: "Tool description",
                    description: "Agent tool description sent to the LLM: full (rich, default), compact (~75% fewer tokens, for small/local models), or custom (.pi/agent-tool-description.md with {{placeholders}})",
                    currentValue: getToolDescriptionMode(),
                    values: ["full", "compact", "custom"],
                },
            ];
        }
        function applyValue(id, value) {
            if (id === "maxConcurrent") {
                const n = parseInt(value, 10);
                if (n >= 1) {
                    manager.setMaxConcurrent(n);
                    notifyApplied(ctx, `Max concurrency set to ${n}`);
                }
            }
            else if (id === "runDeadlineSec") {
                const n = parseInt(value, 10);
                if (n === 0) {
                    setDefaultRunDeadlineMs(undefined);
                    notifyApplied(ctx, "Run deadline set to unlimited");
                }
                else if (n >= 1) {
                    setDefaultRunDeadlineMs(n * 1000);
                    notifyApplied(ctx, `Run deadline set to ${n}s`);
                }
            }
            else if (id === "waitCeilingSec") {
                const n = parseInt(value, 10);
                if (n === 0) {
                    // 0 is the pre-fix behaviour: a blocking join waits forever. Say so.
                    setWaitCeilingMs(0);
                    notifyApplied(ctx, "Wait ceiling set to unlimited — a blocking join can hold the turn indefinitely");
                }
                else if (n >= 1) {
                    setWaitCeilingMs(n * 1000);
                    notifyApplied(ctx, `Wait ceiling set to ${n}s`);
                }
            }
            else if (id === "maxConcurrentForeground") {
                // 0 is meaningful here, unlike maxConcurrent above: it means unlimited.
                const n = parseInt(value, 10);
                if (n >= 0) {
                    manager.setMaxConcurrentForeground(n);
                    notifyApplied(ctx, n === 0
                        ? "Max foreground concurrency set to unlimited"
                        : `Max foreground concurrency set to ${n}`);
                }
            }
            else if (id === "defaultMaxTurns") {
                const n = parseInt(value, 10);
                if (n === 0) {
                    setDefaultMaxTurns(undefined);
                    notifyApplied(ctx, "Default max turns set to unlimited");
                }
                else if (n >= 1) {
                    setDefaultMaxTurns(n);
                    notifyApplied(ctx, `Default max turns set to ${n}`);
                }
            }
            else if (id === "graceTurns") {
                const n = parseInt(value, 10);
                if (n >= 1) {
                    setGraceTurns(n);
                    notifyApplied(ctx, `Grace turns set to ${n}`);
                }
            }
            else if (id === "headlessWaitMinutes") {
                const n = parseInt(value, 10);
                // Same bounds the settings loader accepts, so a saved value survives a restart.
                if (n >= 0 && n <= 24 * 60) {
                    headlessWaitMinutes = n;
                    notifyApplied(ctx, n === 0
                        ? "Headless wait set to no limit"
                        : `Headless wait set to ${n} min`);
                }
            }
            else if (id === "maxSubagentDepth") {
                const n = parseInt(value, 10);
                if (n >= 0) {
                    setMaxSubagentDepth(n);
                    notifyApplied(ctx, n <= 1
                        ? "Nested delegation disabled"
                        : `Nested depth set to ${n}. Applies to agents started from now on.`);
                }
            }
            else if (id === "joinMode") {
                setDefaultJoinMode(value);
                notifyApplied(ctx, `Default join mode set to ${value}`);
            }
            else if (id === "backgroundByDefault") {
                const enabled = value === "on";
                setBackgroundByDefault(enabled);
                notifyApplied(ctx, enabled
                    ? "Agent calls run in the background unless they pass run_in_background: false"
                    : "Agent calls block and return inline unless they pass run_in_background: true");
            }
            else if (id === "schedulingEnabled") {
                const enabled = value === "on";
                if (enabled === isSchedulingEnabled()) {
                    ctx.ui.notify(`Scheduling already ${enabled ? "enabled" : "disabled"}.`, "info");
                }
                else {
                    setSchedulingEnabled(enabled);
                    if (!enabled)
                        scheduler.stop(); // immediate kill — outstanding fires stop ticking
                    notifyApplied(ctx, `Scheduling ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`);
                }
            }
            else if (id === "workflowsEnabled") {
                const enabled = value === "on";
                if (enabled === isWorkflowsEnabled()) {
                    ctx.ui.notify(`Workflows already ${enabled ? "enabled" : "disabled"}.`, "info");
                }
                else {
                    setWorkflowsEnabled(enabled);
                    // Runs already in flight keep going: the switch governs whether the
                    // tool is offered, and killing live agents on a settings toggle would
                    // lose work the user never asked to discard.
                    notifyApplied(ctx, `Workflows ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`);
                }
            }
            else if (id === "scopeModels") {
                const enabled = value === "on";
                setScopeModelsEnabled(enabled);
                notifyApplied(ctx, `Scope models ${enabled ? "enabled" : "disabled"}`);
            }
            else if (id === "strictAgentFiles") {
                const enabled = value === "on";
                strictAgentFiles = enabled;
                notifyApplied(ctx, `Strict agent files ${enabled ? "enabled" : "disabled"}. Takes effect on next pi session.`);
            }
            else if (id === "disableDefaultAgents") {
                const enabled = value === "on";
                setDisableDefaultAgents(enabled);
                notifyApplied(ctx, `Default agents ${enabled ? "disabled" : "enabled"}. Tool spec change takes effect on next pi session.`);
            }
            else if (id === "fallbackSubagent") {
                setFallbackSubagent(value);
                notifyApplied(ctx, value === NO_FALLBACK
                    ? "Unknown or disabled agent types will now be rejected"
                    : `Unknown agent types will fall back to ${value}`);
            }
            else if (id === "outputTranscript") {
                const enabled = value === "on";
                setOutputTranscriptDefault(enabled);
                notifyApplied(ctx, `Output transcript ${enabled ? "enabled" : "disabled"} by default`);
            }
            else if (id === "worktreeIsolation") {
                const enabled = value === "on";
                setWorktreeIsolationEnabled(enabled);
                // The refusal is live, but the tool schema is built at registration, so
                // the isolation parameter only appears/disappears next session.
                notifyApplied(ctx, `Worktree isolation ${enabled ? "enabled" : "disabled"}. Tool parameter updates on next pi session.`);
            }
            else if (id === "packageAgents" || id === "packageWorkflows") {
                const enabled = value === "on";
                const isAgents = id === "packageAgents";
                const previous = isAgents ? getPackageAgentsGate() : getPackageWorkflowsGate();
                (isAgents ? setPackageAgentsGate : setPackageWorkflowsGate)(enabled);
                reloadCustomAgents();
                const label = isAgents ? "Package agents" : "Package workflows";
                // An allowlist cannot be expressed by an on/off row, so say plainly that
                // it is gone rather than letting a toggle quietly widen the gate.
                const replaced = Array.isArray(previous) && previous.length > 0
                    ? ` Replaced the allowlist (${previous.join(", ")}) — re-add it in .pi/subagents.json to narrow it again.`
                    : "";
                // Same caveat every row that changes the advertised agent set carries:
                // the `Agent` tool's description and schema are built at registration,
                // so until the next session the model is reading a stale type list.
                const specNote = isAgents ? " Tool spec change takes effect on next pi session." : "";
                notifyApplied(ctx, `${label} ${enabled ? "enabled" : "disabled"}.${replaced}${specNote}`);
            }
            else if (id === "toolDescriptionMode") {
                setToolDescriptionMode(value);
                notifyApplied(ctx, `Tool description set to ${value}. Takes effect on next pi session.`);
            }
            else if (id === "reportUsage") {
                const enabled = value === "on";
                setReportUsage(enabled);
                notifyApplied(ctx, enabled
                    ? "Subagent usage now counted in this session's totals"
                    : "Subagent usage no longer counted in this session's totals");
            }
            else if (id === "showCost") {
                const enabled = value === "on";
                setShowCost(enabled);
                notifyApplied(ctx, `Cost display ${enabled ? "enabled" : "disabled"}`);
            }
            else if (id === "showModel") {
                const enabled = value === "on";
                setShowModel(enabled);
                notifyApplied(ctx, `Model display ${enabled ? "enabled" : "disabled"}`);
            }
            else if (id === "viewerMarkdown") {
                chooseViewerMarkdown(value, ctx);
            }
            else if (id === "fleetView") {
                const enabled = value === "on";
                setFleetViewEnabled(enabled);
                notifyApplied(ctx, `Fleet view ${enabled ? "enabled" : "disabled"}`);
            }
            else if (id === "agentMentions") {
                const mode = value;
                setAgentMentionMode(mode);
                notifyApplied(ctx, mode === "off"
                    ? "Agent mentions disabled"
                    : mode === "model"
                        ? "Agent mentions on — a conversation clone starts a mentioned agent off-screen"
                        : "Agent mentions on — a mentioned agent starts here, with no model call");
            }
            else if (id === "rememberAgents") {
                const enabled = value === "on";
                setRememberAgents(enabled);
                notifyApplied(ctx, `Remember agents ${enabled ? "enabled" : "disabled"}`);
            }
            else if (id === "sessionLayout") {
                setSessionLayout(value);
                notifyApplied(ctx, `Subagent session layout set to ${value}`);
            }
            else if (id === "cacheRetention") {
                setCacheRetention(value);
                notifyApplied(ctx, `Prompt cache retention set to ${value}`);
            }
            else if (id === "widgetMode") {
                setWidgetMode(value);
                notifyApplied(ctx, `Widget set to ${value}`);
            }
        }
        let list;
        // Track current selection index directly (SettingsList doesn't expose it).
        // Updated on arrow keys so Enter knows which field is selected immediately.
        let currentIndex = 0;
        const result = await ctx.ui.custom((_tui, _theme, _kb, done) => {
            const items = buildItems();
            list = new SettingsList(items, items.length + 2, getSettingsListTheme(), (id, newValue) => {
                applyValue(id, newValue);
            }, () => done(undefined));
            const container = new Container();
            container.addChild(new Text("⚙  Subagent Settings", 0, 0));
            container.addChild(new Spacer(1));
            container.addChild(list);
            return {
                render: (w) => container.render(w),
                invalidate: () => container.invalidate(),
                handleInput: (data) => {
                    // Track navigation so Enter knows the current field
                    if (matchesKey(data, "up")) {
                        currentIndex = Math.max(0, currentIndex - 1);
                    }
                    else if (matchesKey(data, "down")) {
                        currentIndex = Math.min(items.length - 1, currentIndex + 1);
                    }
                    // Enter on numeric field → close and prompt for typed input
                    if (matchesKey(data, Key.enter) && NUMERIC_IDS.has(items[currentIndex].id)) {
                        done(items[currentIndex].id);
                        return;
                    }
                    list.handleInput?.(data);
                },
            };
        });
        // If a numeric field ID was returned, prompt for typed input
        if (result && NUMERIC_IDS.has(result)) {
            const current = result === "maxConcurrent"
                ? String(manager.getMaxConcurrent())
                : result === "runDeadlineSec"
                    ? String(Math.round((getDefaultRunDeadlineMs() ?? 0) / 1000))
                    : result === "waitCeilingSec"
                        ? String(Math.round((getWaitCeilingMs() ?? 0) / 1000))
                        : result === "maxConcurrentForeground"
                            ? String(manager.getMaxConcurrentForeground())
                            : result === "defaultMaxTurns"
                                ? String(getDefaultMaxTurns() ?? 0)
                                : result === "maxSubagentDepth"
                                    ? String(getMaxSubagentDepth())
                                    : String(getGraceTurns());
            const label = result === "maxConcurrent"
                ? "Max concurrency (1+)"
                : result === "maxConcurrentForeground"
                    ? "Max foreground concurrency (0 = unlimited)"
                    : result === "defaultMaxTurns"
                        ? "Default max turns (0 = unlimited)"
                        : result === "maxSubagentDepth"
                            ? "Nested depth (0/1 = nesting off)"
                            : "Grace turns (1+)";
            // Loop until user enters a valid integer or cancels (Esc / null).
            // Silently trims whitespace; rejects non-numeric input by re-prompting.
            let input = await ctx.ui.input(label, current);
            while (input != null) {
                const trimmed = input.trim();
                const n = Number(trimmed);
                if (trimmed !== "" && Number.isInteger(n)) {
                    applyValue(result, String(n));
                    await showSettings(ctx);
                    return;
                }
                // Invalid — re-prompt with the user's last entry so they can edit it
                input = await ctx.ui.input(label, trimmed);
            }
        }
    }
    // Persist the current snapshot, emit `subagents:settings_changed`, and surface
    // the right toast. Successful saves show info; persistence failures downgrade
    // to warning so users aren't silently reverted on restart. Event fires regardless
    // of outcome so listeners see the in-memory change.
    function notifyApplied(ctx, successMsg) {
        const { message, level } = saveAndEmitChanged(snapshotSettings(), successMsg, (event, payload) => pi.events.emit(event, payload));
        ctx?.ui.notify(message, level);
    }
    pi.registerCommand("agents", {
        description: "Manage agents",
        handler: async (_args, ctx) => { await showAgentsMenu(ctx); },
    });
    /**
     * What `/agents → Workflows` and the fleet list's `workflow` rows need from
     * here. One object, built once: both entry points open the same inspector,
     * and handing them different views of the session would let the two drift.
     */
    const workflowMenuDeps = {
        tasks: workflowTasks,
        getRecord: id => manager.getRecord(id),
        viewAgentConversation,
        // Read lazily: `currentCtx` is rebound on every session_start, and the
        // fleet list may act between sessions, when there is none.
        getCtx: () => currentCtx,
    };
    fleet.setWorkflowSource(fleetWorkflows, id => openWorkflowFromFleet(id, workflowMenuDeps));
}
