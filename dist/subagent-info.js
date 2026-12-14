import { getLifetimeTotal, toReportedUsage } from "./usage.js";
/**
 * Build a record's `SubagentInfo`. A key whose value is unknown is omitted,
 * never present as `undefined`, as on `subagents:usage`.
 */
export function toSubagentInfo(record, now = Date.now()) {
    // `lifetimeUsage` is lifetime-accumulated (Σ over every assistant
    // message_end), so it survives compaction: input + output ≤ total always.
    const u = record.lifetimeUsage;
    const total = getLifetimeTotal(u);
    // Two conventions, kept as they shipped. `usage` is pi's own `Usage`, so
    // `usage.cost.total` is where a listener already looks. `tokens` is a flat
    // view model like pi's `SessionStats`, carrying the DISPLAY total. Neither
    // derives from the other. Both are ungated by `showCost`: that governs what
    // a human is shown, not what the event carries.
    const usage = toReportedUsage(u);
    const ownUsage = record.ownUsage ? toReportedUsage(record.ownUsage) : undefined;
    return {
        id: record.id,
        type: record.type,
        description: record.description,
        status: record.status,
        depth: record.depth ?? 1,
        ...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
        ...(record.workflowId !== undefined ? { workflowId: record.workflowId } : {}),
        startedAt: record.startedAt,
        ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
        durationMs: (record.completedAt ?? now) - record.startedAt,
        toolUses: record.toolUses,
        ...(record.result !== undefined ? { result: record.result } : {}),
        ...(record.error !== undefined ? { error: record.error } : {}),
        ...(record.structuredJson !== undefined ? { structuredJson: record.structuredJson } : {}),
        ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
        ...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
        ...(total > 0 ? { tokens: { input: u.input, output: u.output, total } } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(ownUsage !== undefined ? { ownUsage } : {}),
    };
}
/**
 * What a listener or RPC caller may read about `record`: the redacted launch
 * shape for a Work-launched agent, the full `SubagentInfo` otherwise. Every
 * bus emit and `get`/`list` reply goes through this, never `toSubagentInfo`
 * directly, so a Work agent cannot leak through a new emit site.
 */
export function toPublicAgentInfo(record, now = Date.now()) {
    if (record.workLaunch) {
        const { launchKey, parentSessionId, invocationId, childSessionId, work } = record.workLaunch;
        return { id: record.id, launchKey, parentSessionId, invocationId, childSessionId, work, status: record.status };
    }
    return toSubagentInfo(record, now);
}
