import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});
vi.mock("../src/worktree.js", async () => {
  const actual = await vi.importActual("../src/worktree.js");
  return { ...actual, pruneWorktrees: vi.fn(), isWorktreeIsolationEnabled: vi.fn(() => false) };
});

import { runAgent } from "../src/agent-runner.js";
import extension from "../src/index.js";
import { setScopeModelsEnabled } from "../src/model-scope.js";
import { ctx, makePi } from "./helpers/boot-extension.js";

const grok = { provider: "xai", id: "grok-4", name: "Grok", reasoning: true };
const paid = { provider: "anthropic", id: "claude-api", name: "Claude API", reasoning: true };

function usageFile(home: string) {
  const now = Date.now();
  const body = {
    providers: {
      grok: {
        status: "ok",
        observed_at: new Date(now - 60_000).toISOString(),
        limits: { weekly: { used_percent: 20, resets_at: new Date(now + 86_400_000).toISOString() } },
      },
    },
  };
  const path = join(home, "ops", "state", "sentinel-probe-llm-subscription-usage");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "usage.json"), JSON.stringify(body));
}

let home: string;
let parent: string;
let destination: string;
let boot: ReturnType<typeof makePi>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helper-home-"));
  parent = mkdtempSync(join(tmpdir(), "helper-parent-"));
  destination = mkdtempSync(join(tmpdir(), "helper-dest-"));
  mkdirSync(join(parent, ".pi"), { recursive: true });
  mkdirSync(join(destination, ".pi"), { recursive: true });
  writeFileSync(join(parent, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["xai/grok-4"] }));
  writeFileSync(join(destination, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/claude-api"] }));
  usageFile(home);
  vi.stubEnv("CLAUDE_HOME", home);
  setScopeModelsEnabled(true);
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
    await options.onSessionCreated?.({ dispose: vi.fn(), model: options.model, thinkingLevel: options.thinkingLevel } as never);
    return { session: { dispose: vi.fn() } as never, responseText: "done", aborted: false, steered: false, timedOut: false };
  });
  boot = makePi();
  extension(boot.pi);
});

afterEach(() => {
  setScopeModelsEnabled(false);
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(parent, { recursive: true, force: true });
  rmSync(destination, { recursive: true, force: true });
});

async function call(background: boolean, parentModel: typeof paid = paid) {
  const context = ctx({
    cwd: parent,
    model: parentModel,
    modelRegistry: {
      find: (provider: string, id: string) => [grok, paid].find((entry) => entry.provider === provider && entry.id === id),
      getAvailable: () => [grok, paid],
      getAll: () => [grok, paid],
      getProvider: (provider: string) => ({ auth: { oauth: { isSubscription: provider === "xai" } } }),
      isUsingOAuth: (entry: { provider: string }) => entry.provider === "xai",
    },
  });
  return boot.tools.get("Agent").execute("tc", {
    prompt: "go",
    description: "work",
    subagent_type: "general-purpose",
    run_in_background: background,
    cwd: destination,
  }, undefined, vi.fn(), context);
}

it.each([false, true])("unpinned Agent launch uses the parent allowlist (background=%s)", async (background) => {
  await call(background);
  const model = vi.mocked(runAgent).mock.calls[0][3].model;
  expect(model).toMatchObject({ provider: "xai", id: "grok-4" });
});

it("refuses a launch when a nonempty allowlist matches no available model", async () => {
  writeFileSync(join(parent, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["xai/not-in-registry"] }));
  await expect(call(false)).rejects.toThrow(/Refusing/);
  expect(runAgent).not.toHaveBeenCalled();
});

it("refuses the subscription parent when that allowlist matches nothing", async () => {
  writeFileSync(join(parent, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["xai/not-in-registry"] }));
  const stale = {
    providers: {
      grok: {
        status: "ok",
        observed_at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString(),
        limits: { weekly: { used_percent: 20, resets_at: new Date(Date.now() + 86_400_000).toISOString() } },
      },
    },
  };
  writeFileSync(join(home, "ops", "state", "sentinel-probe-llm-subscription-usage", "usage.json"), JSON.stringify(stale));
  await expect(call(false, grok)).rejects.toThrow(/Refusing/);
  expect(runAgent).not.toHaveBeenCalled();
});
