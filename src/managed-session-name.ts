import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectReadScopes } from "./project-scope.js";

// Only the detail comes from the prompt. The Subject was bound by Work.
const composeName = `
import sys
from session_namer import clean_prompt, task_detail
from session_name_format import join_name, split_name
from session_name_rules import _DETAIL_VERBS, validate_session_name
from session_subjects import Subject

subject, area, suffix = sys.argv[1:]
prompt = sys.stdin.buffer.read().decode('utf-8')
intent = next((line.strip() for line in clean_prompt(prompt).splitlines() if line.strip()), '')
parts = split_name(intent)
if parts:
    intent = parts[1]
detail = task_detail(intent, allow_truncate=True)
if detail and detail.split()[0].casefold() in _DETAIL_VERBS:
    candidate = join_name(subject, detail) + '#' + suffix
    if validate_session_name(candidate, root=False, subjects=[Subject(name=subject, area=area)]).ok:
        print(candidate)
`;

export async function managedSessionName(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  agentId: string | undefined,
  prompt: string,
  workBound: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const root = projectReadScopes(ctx.cwd)[0];
  const pointer = join(root, ".work", "job");
  if (!workBound && !existsSync(pointer)) return undefined;

  const home = process.env.CLAUDE_HOME;
  const windows = process.platform === "win32";
  const python = windows ? "py" : process.env.PYTHON;
  const suffix = agentId?.slice(0, 8);
  const parentId = ctx.sessionManager?.getSessionId?.();
  if (!ctx.isProjectTrusted() || !parentId || parentId !== process.env.PI_SESSION_ID ||
      !home || !isAbsolute(home) || !python || !suffix || !/^[0-9a-f]{8}$/i.test(suffix)) {
    throw new Error("Managed helper session name unresolved: missing trusted parent context or helper identity.");
  }

  const pathKey = (path: string) => windows ? path.toLowerCase() : path;
  const runPython = (args: string[], cwd: string) => pi.exec(
    python, [...(windows ? ["-3"] : []), "-B", "-X", "utf8", ...args],
    { cwd, timeout: 7_000, maxBuffer: 1024 * 1024, signal },
  );
  const work = async (args: string[]): Promise<string> => {
    const result = await runPython([
      join(home, "apps", "work-service", "cli", "work.py"), ...args,
      "--timeout", "5s", "--json", "--no-input",
    ], root);
    if (result.code !== 0) throw new Error("Work lookup failed");
    return result.stdout;
  };

  let area: string;
  let subject: string;
  try {
    const local: { job?: unknown } = JSON.parse(readFileSync(pointer, "utf8"));
    if (typeof local.job !== "string" || !/^[a-z0-9]{8}$/.test(local.job)) throw new Error("Invalid Job pointer");
    // Read-only and independent, so run together: each Work call takes about two seconds.
    const [primeJson, jobJson, subjectJson] = await Promise.all([
      work(["prime", "--job", local.job]),
      work(["job", "show", local.job]),
      work(["subject", "list"]),
    ]);
    const prime: { id?: string; tree?: string } = JSON.parse(primeJson);
    if (prime.id !== local.job || typeof prime.tree !== "string" ||
        pathKey(prime.tree) !== pathKey(realpathSync(root))) throw new Error("Parent tree mismatch");
    const record: { job?: { id?: string; tree?: string; state?: string }; case?: { area?: string } } =
      JSON.parse(jobJson);
    if (record.job?.id !== local.job || record.job.state !== "doing" ||
        typeof record.job.tree !== "string" || pathKey(record.job.tree) !== pathKey(prime.tree) ||
        typeof record.case?.area !== "string" || !record.case.area) throw new Error("Job or Case mismatch");
    area = record.case.area;
    const { subjects }: { subjects: { area?: string; retired?: string | null; name?: string }[] } =
      JSON.parse(subjectJson);
    const matches = subjects.filter(row => row.area === area && row.retired === null);
    const name = matches[0]?.name;
    if (matches.length !== 1 || typeof name !== "string" || !name.trim()) throw new Error("No unique active Subject");
    subject = name;
  } catch {
    // Work refusals, malformed responses and local read failures never supply a guessed Subject.
    throw new Error("Managed helper session name unresolved: could not verify the parent Job and its unique active Work Subject.");
  }

  const name = await new Promise<string>((resolve) => {
    if (signal?.aborted) return resolve("");
    const child = execFile(
      python,
      [
        ...(windows ? ["-3"] : []), "-B", "-X", "utf8",
        "-c", `import sys; sys.path.insert(0, sys.argv.pop(1)); ${composeName}`,
        join(home, "shared", "bin"), subject, area, suffix,
      ],
      { cwd: home, encoding: "utf8", timeout: 7_000, maxBuffer: 1024 * 1024, signal, windowsHide: true },
      (error, stdout) => resolve(error ? "" : stdout.trim()),
    );
    child.stdin?.once("error", () => {
      resolve("");
      child.kill();
    });
    child.stdin?.end(prompt.slice(0, 1500), "utf8");
    // Never surface subprocess errors or stderr: they may include prompt text.
  }).catch(() => "");
  if (!name.startsWith(`${subject} - `) || !name.endsWith(`#${suffix}`)) {
    throw new Error("Managed helper session name unresolved: prompt has no valid verb-first detail or the shared validator failed.");
  }
  return name;
}
