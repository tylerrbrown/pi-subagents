import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile }));

import { managedSessionName } from "../src/managed-session-name.js";

const JOB = "abcd1234";
const AREA = "lifeos/sessions";
const SUBJECT = "LifeOS Sessions";
const AGENT_ID = "a1b2c3d4e5f6";
const MARKER = "PRIVATE-MARKER";
const PROMPT = `Fix helper names ${MARKER} ${"x".repeat(2_000)}`;

let root: string;
let tree: string;
let subjects: { area: string; retired: string | null; name: string }[];
let stdinEnd: ReturnType<typeof vi.fn>;
let composer: (args: string[]) => [error: Error | null, stdout: string, stderr: string];

const exec = vi.fn(async (_command: string, args: string[]) => {
  const reply = args.includes("prime")
    ? { id: JOB, tree }
    : args.includes("subject")
      ? { subjects }
      : { job: { id: JOB, tree, state: "doing" }, case: { area: AREA } };
  return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
});

function resolveName() {
  const ctx = {
    cwd: root,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "parent-session" },
  } as any;
  return managedSessionName(ctx, { exec } as any, AGENT_ID, PROMPT, false);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "managed-name-")));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".work"));
  writeFileSync(join(root, ".work", "job"), JSON.stringify({ job: JOB }));
  tree = root;
  subjects = [
    { area: AREA, retired: null, name: SUBJECT },
    { area: AREA, retired: "2026-01-01", name: "Old Sessions" },
    { area: "helm", retired: null, name: "Helm" },
  ];
  vi.stubEnv("CLAUDE_HOME", root);
  vi.stubEnv("PYTHON", "python3");
  vi.stubEnv("PI_SESSION_ID", "parent-session");

  exec.mockClear();
  composer = (args) => [null, `${args.at(-3)} - Fix Helper Names#${args.at(-1)}\n`, ""];
  stdinEnd = vi.fn();
  execFile.mockReset();
  execFile.mockImplementation((_command: string, args: string[], _options: unknown, callback: (...result: unknown[]) => void) => {
    // The composer answers once its stdin closes, as the real process does.
    stdinEnd.mockImplementation(() => callback(...composer(args)));
    return { stdin: { once: vi.fn(), end: stdinEnd }, kill: vi.fn() };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("managedSessionName", () => {
  it("returns the composed name with the helper's own id suffix", async () => {
    await expect(resolveName()).resolves.toBe(`${SUBJECT} - Fix Helper Names#a1b2c3d4`);
    expect(execFile.mock.calls[0][1].slice(-3)).toEqual([SUBJECT, AREA, "a1b2c3d4"]);
  });

  it("sends the first 1500 code units of the prompt on stdin and none of it in argv", async () => {
    await resolveName();

    expect(stdinEnd).toHaveBeenCalledExactlyOnceWith(PROMPT.slice(0, 1500), "utf8");
    const argv = [...exec.mock.calls, ...execFile.mock.calls].flatMap((call) => [call[0], ...call[1]]);
    expect(argv.join("\n")).not.toContain(MARKER);
  });

  it("rejects when the area has two active Subjects", async () => {
    subjects.push({ area: AREA, retired: null, name: "Second Sessions" });

    await expect(resolveName()).rejects.toThrow("unique active Work Subject");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("rejects when the Job belongs to another tree", async () => {
    tree = join(root, "elsewhere");

    await expect(resolveName()).rejects.toThrow("could not verify the parent Job");
    expect(execFile).not.toHaveBeenCalled();
  });

  it("returns undefined without lookups when there is no Job pointer", async () => {
    rmSync(join(root, ".work"), { recursive: true });

    await expect(resolveName()).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("rejects a composer failure without leaking the prompt", async () => {
    composer = () => [new Error(`Command failed: ${PROMPT}`), "", PROMPT];

    const error = await resolveName().then(() => undefined, (reason: unknown) => reason);

    expect(error).toBeInstanceOf(Error);
    const { message, stack, cause } = error as Error;
    expect(message).toContain("shared validator failed");
    expect(`${message}\n${stack}`).not.toContain(MARKER);
    expect(cause).toBeUndefined();
  });
});
