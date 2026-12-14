/**
 * entry.ts — what a workflow leaves behind in the session transcript: the card
 * a flag-launched run renders through, and the run record a `SubagentWorkflow`
 * run is found by after a reload or a restart ({@link WORKFLOW_RUN_ENTRY_TYPE}).
 *
 * A workflow started from `--subagents-workflow-file` has no tool call to hang
 * its result card on, so it appends a custom session entry instead. That entry
 * has to survive a reload, which is why this is a plain-JSON snapshot rather
 * than the live {@link WorkflowTask}: the task holds an `AbortController`, the
 * script source and the run's control handle, none of which belongs in a
 * session file.
 *
 * Deliberately free of any renderer import. The card this data renders through
 * lives in `ui/workflow-card.ts` (`renderWorkflowEntryCard`), so the shape a
 * session file stores does not depend on the code that draws it.
 */

import type { WorkflowMeta } from "./meta.js";
import type { WorkflowEntry, WorkflowRunStatus } from "./progress.js";
import type { WorkflowTask } from "./task.js";

/** The fields of a session entry these readers look at. */
type SessionEntryLike = { type: string; customType?: string; data?: unknown; details?: unknown };

/** `customType` of the notification messages this extension sends the model, the lost-work notice included. */
const NOTIFICATION_MESSAGE_TYPE = "subagent-notification";

/**
 * The latest entry of `customType` for each key on the branch, in order of
 * each key's first entry. A run appends a record when it starts and again
 * when it settles, so only its last one counts.
 */
function latestEntriesById<T>(
  entries: readonly SessionEntryLike[],
  customType: string,
  isData: (data: unknown) => data is T,
  keyOf: (data: T) => string,
): T[] {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== customType) continue;
    if (!isData(entry.data)) continue;
    latest.set(keyOf(entry.data), entry.data);
  }
  return [...latest.values()];
}

/**
 * The ids a lost-work notice names: its own and, for a combined one, each of
 * `others`. Other notifications name none: a completion notice saved after a
 * later resume began is not about that run.
 */
function lostWorkIds(details: unknown): string[] {
  if (typeof details !== "object" || details === null) return [];
  const { id, others, lostWork } = details as { id?: unknown; others?: unknown; lostWork?: unknown };
  if (lostWork !== true) return [];
  const ids = typeof id === "string" ? [id] : [];
  if (Array.isArray(others)) {
    for (const other of others) if (typeof other?.id === "string") ids.push(other.id);
  }
  return ids;
}

/**
 * The latest entry of `customType` for each key, like {@link latestEntriesById},
 * leaving out each key a lost-work notice on the branch names after that
 * entry. The notice is the record that the model was told: it is in the session
 * only once it went out with a turn, so a notice pi dropped with the session
 * leaves its key reported again.
 */
function unnotifiedLatestEntries<T>(
  entries: readonly SessionEntryLike[],
  customType: string,
  isData: (data: unknown) => data is T,
  keyOf: (data: T) => string,
): T[] {
  const latest = new Map<string, { data: T; notified: boolean }>();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === customType && isData(entry.data)) {
      latest.set(keyOf(entry.data), { data: entry.data, notified: false });
    } else if (entry.type === "custom_message" && entry.customType === NOTIFICATION_MESSAGE_TYPE) {
      for (const id of lostWorkIds(entry.details)) {
        const known = latest.get(id);
        if (known) known.notified = true;
      }
    }
  }
  return [...latest.values()].filter((known) => !known.notified).map((known) => known.data);
}

/** `customType` of the session entry a flag-launched workflow renders through. */
export const WORKFLOW_ENTRY_TYPE = "subagents:workflow";

/** The persisted snapshot of a settled run. */
export interface WorkflowEntryData {
  name: string;
  status: WorkflowRunStatus;
  startTime: number;
  endTime?: number;
  progress: WorkflowEntry[];
  agentCount: number;
  totalTokens: number;
  meta?: WorkflowMeta;
}

/** Snapshot a settled task for {@link WORKFLOW_ENTRY_TYPE}. */
export function workflowEntryData(task: WorkflowTask): WorkflowEntryData {
  return {
    name: task.workflowName ?? task.id,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    progress: task.workflowProgress,
    agentCount: task.agentCount,
    totalTokens: task.totalTokens,
    ...(task.meta !== undefined ? { meta: task.meta } : {}),
  };
}

/**
 * `customType` of the record a `SubagentWorkflow` run leaves in the session:
 * once when it starts, with `status: "running"`, and again when it settles. A
 * reload or a restart forgets the in-memory run, so this is what lets
 * `resumeFromRunId` find it afterwards, and what tells the next session about
 * a run that never settled. Separate from {@link WORKFLOW_ENTRY_TYPE}, whose
 * entries each draw a result card.
 */
export const WORKFLOW_RUN_ENTRY_TYPE = "subagents:workflow-run";

/** A `SubagentWorkflow` run, as {@link WORKFLOW_RUN_ENTRY_TYPE} saves it. */
export interface WorkflowRunEntryData {
  runId: string;
  name: string;
  status: WorkflowRunStatus;
  startTime: number;
  endTime?: number;
  /** The script it ran, which a resume re-runs when given no other. */
  scriptPath?: string;
  /** Its settled calls, which a resume replays. */
  journalPath?: string;
  /** `session_end`: killed by the session shutting down, not by the user. */
  stopReason?: "session_end";
}

/** Snapshot a run for {@link WORKFLOW_RUN_ENTRY_TYPE}. */
export function workflowRunEntryData(task: WorkflowTask): WorkflowRunEntryData {
  return {
    runId: task.id,
    name: task.workflowName ?? task.id,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    scriptPath: task.scriptPath,
    journalPath: task.journalPath,
    stopReason: task.stopReason,
  };
}

function isWorkflowRunEntryData(data: unknown): data is WorkflowRunEntryData {
  if (typeof data !== "object" || data === null) return false;
  const { runId, name, status, startTime } = data as Record<string, unknown>;
  return typeof runId === "string" && typeof name === "string" && typeof status === "string" && typeof startTime === "number";
}

/** The latest saved record of each run on the branch, oldest run first. */
export function latestWorkflowRunEntries(
  entries: readonly { type: string; customType?: string; data?: unknown }[],
): WorkflowRunEntryData[] {
  return latestEntriesById(entries, WORKFLOW_RUN_ENTRY_TYPE, isWorkflowRunEntryData, (data) => data.runId);
}

/**
 * Runs a previous session lost: the latest record says `running`, or `killed`
 * by the session ending, the run is not live in this process, and no notice
 * in the session after that record told the model. The same rule as
 * `findLostAgentEntries`; a user's kill is not a loss.
 */
export function findLostWorkflowRuns(
  entries: readonly { type: string; customType?: string; data?: unknown; details?: unknown }[],
  isLive: (runId: string) => boolean,
): WorkflowRunEntryData[] {
  return unnotifiedLatestEntries(entries, WORKFLOW_RUN_ENTRY_TYPE, isWorkflowRunEntryData, (data) => data.runId).filter(
    (data) =>
      (data.status === "running" || (data.status === "killed" && data.stopReason === "session_end")) &&
      !isLive(data.runId),
  );
}
