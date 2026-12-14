/**
 * lost-work.e2e.test.ts — background work a previous session lost, end to end.
 *
 * Two real pi sessions on one session file: the first starts a background
 * agent or a `SubagentWorkflow` run and ends while it is still going, the
 * second reopens the file, as `pi --continue` does. The evidence is what the
 * second parent model was shown, what a resumed child was shown, and what the
 * RPC bus answers for the lost id. Every link has to work for those to hold:
 * the records reach the session file, the reopened session finds them, the
 * notice reaches the model, and the resume reads the saved session or journal.
 *
 * No network and no keys: the faux backend answers every model call, and the
 * runs pin `live: false`, since a real model has no reason to emit these calls.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, createEventBus, type EventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  isSubagentContext,
  type PrintModeRun,
  type RunPrintModeOptions,
  removeSessionDir,
  runPrintMode,
  toolResultsNamed,
} from "../helpers/print-mode-runner.js";

const NOTICE = "didn't finish before the previous session ended";

/** Everything the faux backend was asked, flattened for substring checks. */
const asText = (context: { messages?: unknown[] }) => JSON.stringify(context.messages ?? []);

/** Poll until `predicate` holds or the deadline passes. */
async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/**
 * A child still at work when the session ends: a long command, which the
 * shutdown's abort kills. Not a reply that never comes: the faux backend
 * answers one call at a time, so that would stall the parent too.
 */
const stillWorking = () => fauxToolCall("bash", { command: "sleep 60" });

/** One request/reply round trip on the shared bus. */
async function rpc(bus: EventBus, channel: string, params: Record<string, unknown>): Promise<any> {
  let reply: any;
  bus.on(`${channel}:reply:e2e`, (data) => { reply = data; });
  bus.emit(channel, { requestId: "e2e", ...params });
  await waitFor(() => reply !== undefined, 5_000);
  return reply;
}

/**
 * Run a first session and end it while work it started is still going, as a
 * quit, `/reload` or session switch does. Sent by hand: a headless turn waits
 * for background work before it ends, so it would never end mid-run alone.
 */
async function firstSessionEndingMidRun(options: RunPrintModeOptions, started: () => boolean): Promise<PrintModeRun> {
  let parent: AgentSession | undefined;
  const running = runPrintMode({ ...options, hold: false, onParentSession: (session) => { parent = session; } });
  expect(await waitFor(started), "the work started before the session ended").toBe(true);
  await parent?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
  const run = await running;
  await run.dispose();
  return run;
}

let dirs: string[] = [];
let savedEnv: { agentDir?: string; home?: string } | undefined;
const restore = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
let runs: PrintModeRun[] = [];

/**
 * A project with workflows on, and a session dir and a pi home both runs
 * share. The runner's own isolation gives each run a fresh home and deletes it
 * on dispose, and the home is where a child's saved session lives: the second
 * run could never resume it. A real restart keeps both.
 */
function project() {
  const home = mkdtempSync(join(tmpdir(), "subagents-lost-e2e-home-"));
  savedEnv ??= { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.HOME = home;
  dirs.push(home);
  const cwd = mkdtempSync(join(tmpdir(), "subagents-lost-e2e-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ workflowsEnabled: true, schedulingEnabled: false }));
  const sessionDir = mkdtempSync(join(tmpdir(), "subagents-lost-e2e-sessions-"));
  dirs.push(cwd, sessionDir);
  return { cwd, sessionDir };
}

afterEach(async () => {
  for (const run of runs) await run.dispose().catch(() => {});
  if (savedEnv) {
    restore("PI_CODING_AGENT_DIR", savedEnv.agentDir);
    restore("HOME", savedEnv.home);
    savedEnv = undefined;
  }
  for (const dir of dirs) await removeSessionDir(dir);
  dirs = [];
  runs = [];
});

describe("background work the previous session lost", () => {

  it("reports a lost workflow run, and resumeFromRunId replays its finished agent", async () => {
    const { cwd, sessionDir } = project();
    const first = SessionManager.create(cwd, sessionDir);
    const script = [
      'export const meta = { name: "lost-audit", description: "two steps" };',
      'await agent("FIRST-STEP-MARKER", { label: "one" });',
      'await agent("SECOND-STEP-MARKER", { label: "two" });',
      'return "done";',
    ].join("\n");
    let secondStarted = false;

    const run1 = await firstSessionEndingMidRun({
      prompt: "run the audit workflow",
      cwd,
      live: false,
      isolateGlobals: false, // the shared home from project()
      sessionManager: first,
      maxModelCalls: 24,
      respond: (context) => {
        if (isSubagentContext(context)) {
          if (asText(context).includes("SECOND-STEP-MARKER")) {
            secondStarted = true;
            return stillWorking();
          }
          return fauxText("FIRST-STEP-DONE");
        }
        return asText(context).includes("Task ID: wf_") ? fauxText("launched") : fauxToolCall("SubagentWorkflow", { script });
      },
    // The first agent settled and was journaled; the second is mid-flight.
    }, () => secondStarted);
    const runId = /Task ID: (wf_\S+)/.exec(toolResultsNamed(run1.parentSession, "SubagentWorkflow").join("\n"))?.[1];
    expect(runId, "the launch result names the run").toBeTruthy();

    const bus = createEventBus();
    const parentContexts: string[] = [];
    const childContexts: string[] = [];
    let resumeResult = "";
    const run2 = await runPrintMode({
      prompt: "what happened to the workflow?",
      cwd,
      live: false,
      isolateGlobals: false, // the shared home from project()
      sessionManager: SessionManager.open(first.getSessionFile() as string, sessionDir),
      eventBus: bus,
      maxModelCalls: 24,
      respond: (context) => {
        if (isSubagentContext(context)) {
          childContexts.push(asText(context));
          return fauxText("SECOND-STEP-DONE");
        }
        parentContexts.push(asText(context));
        return asText(context).includes("Resuming ")
          ? fauxText("resumed")
          : fauxToolCall("SubagentWorkflow", { resumeFromRunId: runId });
      },
    });
    runs.push(run2);
    resumeResult = toolResultsNamed(run2.parentSession, "SubagentWorkflow").join("\n");

    // The model was told, with the run id it needs.
    expect(parentContexts[0]).toContain(NOTICE);
    expect(parentContexts[0]).toContain(`<task-id>${runId}</task-id>`);
    expect(parentContexts[0]).toContain("resumeFromRunId");
    // The resume found the run from the saved record and its journal.
    expect(resumeResult).toContain(`Resuming ${runId}: 1 recorded call(s) available to replay.`);
    // Only the unfinished agent runs live; the first comes from the journal.
    expect(await waitFor(() => childContexts.some((c) => c.includes("SECOND-STEP-MARKER")))).toBe(true);
    expect(childContexts.some((c) => c.includes("FIRST-STEP-MARKER"))).toBe(false);

    // The lost run itself, as RPC sees it after the restart.
    const reply = await rpc(bus, "subagents:rpc:workflow_get", { workflowId: runId });
    expect(reply).toMatchObject({
      success: true,
      data: { workflow: { id: runId, name: "lost-audit", status: "killed", stopReason: "session_end", saved: true } },
    });
  }, 60_000);
});
