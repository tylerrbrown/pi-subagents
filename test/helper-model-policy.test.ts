import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  chooseUnpinnedHelper,
  type HelperModelSource,
  loadSubscriptionUsage,
  pickHelperEffort,
  selectHelperFromRegistry,
  selectSubscriptionHelper,
  UNPINNED_HELPER_REFUSAL,
} from "../src/helper-model-policy.js";
import { setScopeModelsEnabled } from "../src/model-scope.js";

const now = Date.parse("2026-11-30T18:00:00Z");
const fresh = "2026-11-30T17:30:00Z";
const soon = "2026-11-30T20:00:00Z";
const later = "2026-12-02T19:00:00Z";

function model(provider: string, id: string, extra: Partial<HelperModelSource> = {}): HelperModelSource {
  return { provider, id, reasoning: true, ...extra };
}

function usage(providers: Record<string, unknown>) {
  return { providers };
}

function pool(used: number, resets: string | number, observed = fresh, status: string | null = "ok") {
  const row: Record<string, unknown> = {
    observed_at: observed,
    limits: { weekly: { used_percent: used, resets_at: resets } },
  };
  if (status !== null) row.status = status;
  return row;
}

const claude = model("pi-sub-anthropic", "claude-sonnet");
const fable = model("pi-sub-anthropic", "claude-fable");
const codex = model("openai-codex", "gpt-sol");
const grok = model("xai", "grok-4");
const paid = model("anthropic", "claude-api");

describe("selectSubscriptionHelper", () => {
  it("prefers the subscription quota under 95% that resets soonest", () => {
    const picked = selectSubscriptionHelper({
      models: [claude, codex, grok, paid],
      usage: usage({
        claude: pool(47, later),
        codex: pool(67, 1796156736),
        grok: pool(81, soon),
        gemini: pool(10, soon),
      }),
      now,
    });
    expect(picked?.model).toBe(grok);
  });

  it("skips a quota at 95% and a paid provider", () => {
    const picked = selectSubscriptionHelper({
      models: [grok, claude, paid],
      usage: usage({
        grok: pool(95, soon),
        claude: pool(10, later),
        claude_api: pool(1, soon),
      }),
      now,
    });
    expect(picked?.model).toBe(claude);
  });

  it("keeps the parent model when it shares the winning reset", () => {
    const other = model("xai", "grok-3");
    const picked = selectSubscriptionHelper({
      models: [other, grok],
      parent: grok,
      usage: usage({ grok: pool(10, soon) }),
      now,
    });
    expect(picked?.model).toBe(grok);
  });

  it("uses fable_weekly for a fable model", () => {
    const picked = selectSubscriptionHelper({
      models: [fable, claude],
      usage: usage({
        claude: {
          status: "ok",
          observed_at: fresh,
          limits: {
            weekly: { used_percent: 10, resets_at: later },
            fable_weekly: { used_percent: 96, resets_at: soon },
          },
        },
      }),
      now,
    });
    expect(picked?.model).toBe(claude);
  });

  it("returns nothing when every subscription reading is stale or missing", () => {
    expect(selectSubscriptionHelper({
      models: [claude, grok],
      usage: usage({ claude: pool(10, later, "2026-11-30T10:00:00Z"), grok: pool(10, soon, fresh, "error") }),
      now,
    })).toBeUndefined();
    expect(selectSubscriptionHelper({ models: [claude], usage: {}, now })).toBeUndefined();
    expect(selectSubscriptionHelper({ models: [claude], usage: undefined, now })).toBeUndefined();
  });

  it("follows the SDK support rules, including off, and does not assume xhigh", () => {
    const narrow = model("xai", "grok-4", { thinkingLevelMap: { medium: null, high: null, low: "low" } });
    expect(pickHelperEffort(narrow, "medium")).toBe("low");
    expect(pickHelperEffort({ ...narrow, reasoning: false }, "medium")).toBe("off");
    expect(pickHelperEffort(model("xai", "grok-4"), "off")).toBe("off");
    expect(pickHelperEffort(model("xai", "grok-4"), "xhigh")).toBe("high");
    expect(pickHelperEffort(model("xai", "grok-4", { thinkingLevelMap: { xhigh: "xhigh" } }), "xhigh")).toBe("xhigh");
  });

  it("clamps max to the next supported level unless the model maps max", () => {
    expect(pickHelperEffort(model("xai", "grok-4"), "max")).toBe("high");
    expect(pickHelperEffort(model("xai", "grok-4", { thinkingLevelMap: { max: null, xhigh: null } }), "max")).toBe("high");
    expect(pickHelperEffort(model("xai", "grok-4", { thinkingLevelMap: { max: "max" } }), "max")).toBe("max");
  });
});

describe("selectHelperFromRegistry", () => {
  const registry = {
    getAvailable: () => [claude, paid, grok],
    getProvider: (provider: string) => SUBSCRIPTION.has(provider)
      ? { auth: { oauth: { isSubscription: true } } }
      : { auth: { oauth: { isSubscription: false } } },
    isUsingOAuth: (entry: HelperModelSource) => SUBSCRIPTION.has(entry.provider),
  };
  const SUBSCRIPTION = new Set(["pi-sub-anthropic", "openai-codex", "xai"]);

  it("does not pick an api-key provider", () => {
    const picked = selectHelperFromRegistry({
      registry,
      cwd: "/tmp",
      now,
      usage: usage({ claude: pool(10, later), grok: pool(20, soon) }),
    });
    expect(picked?.model).toBe(grok);
  });

  it("returns nothing when oauth is not the active auth", () => {
    const picked = selectHelperFromRegistry({
      registry: { ...registry, isUsingOAuth: () => false },
      cwd: "/tmp",
      now,
      usage: usage({ grok: pool(20, soon) }),
    });
    expect(picked).toBeUndefined();
  });
});

describe("chooseUnpinnedHelper", () => {
  const registry = {
    getAvailable: () => [grok],
    getAll: () => [grok, paid],
    getProvider: (provider: string) => provider === "xai"
      ? { auth: { oauth: { isSubscription: true } } }
      : { auth: { oauth: { isSubscription: false } } },
    isUsingOAuth: (entry: HelperModelSource) => entry.provider === "xai",
  };

  it("refuses a paid parent when no subscription quota is safe", () => {
    expect(chooseUnpinnedHelper({
      registry,
      parent: paid,
      cwd: "/tmp",
      now,
      usage: usage({ claude: pool(99, later) }),
    })).toEqual({ kind: "refused" });
    expect(UNPINNED_HELPER_REFUSAL).toMatch(/paid/);
  });

  it("keeps a subscription parent when the snapshot is stale", () => {
    const choice = chooseUnpinnedHelper({
      registry,
      parent: grok,
      cwd: "/tmp",
      now,
      usage: usage({ grok: pool(10, soon, "2026-11-30T10:00:00Z") }),
    });
    expect(choice).toMatchObject({ kind: "selected", model: grok });
  });

  it("refuses an exhausted subscription parent", () => {
    expect(chooseUnpinnedHelper({
      registry: { ...registry, getAvailable: () => [] },
      parent: grok,
      cwd: "/tmp",
      now,
      usage: usage({ grok: pool(96, soon) }),
    })).toEqual({ kind: "refused" });
  });

  it("filters the allowlist by the parent project, not another directory", () => {
    const parent = mkdtempSync(join(tmpdir(), "helper-parent-"));
    const destination = mkdtempSync(join(tmpdir(), "helper-dest-"));
    mkdirSync(join(parent, ".pi"), { recursive: true });
    mkdirSync(join(destination, ".pi"), { recursive: true });
    writeFileSync(join(parent, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["xai/grok-4"] }));
    writeFileSync(join(destination, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["anthropic/claude-api"] }));
    setScopeModelsEnabled(true);
    try {
      const scoped = { ...registry, getAvailable: () => [grok, paid], getAll: () => [grok, paid] };
      const choice = chooseUnpinnedHelper({
        registry: scoped,
        parent: paid,
        cwd: parent,
        now,
        usage: usage({ grok: pool(20, soon) }),
      });
      expect(choice).toMatchObject({ kind: "selected", model: grok });
      expect(chooseUnpinnedHelper({
        registry: scoped,
        parent: paid,
        cwd: destination,
        now,
        usage: usage({ grok: pool(20, soon) }),
      })).toEqual({ kind: "refused" });
    } finally {
      setScopeModelsEnabled(false);
      rmSync(parent, { recursive: true, force: true });
      rmSync(destination, { recursive: true, force: true });
    }
  });

  it("keeps a nonempty allowlist closed when no available model matches", () => {
    const parent = mkdtempSync(join(tmpdir(), "helper-parent-"));
    mkdirSync(join(parent, ".pi"), { recursive: true });
    writeFileSync(join(parent, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["xai/not-in-registry"] }));
    setScopeModelsEnabled(true);
    try {
      const scoped = { ...registry, getAvailable: () => [grok, paid], getAll: () => [grok, paid] };
      const freshGrok = usage({ grok: pool(20, soon) });
      expect(selectHelperFromRegistry({
        registry: scoped,
        parent: grok,
        cwd: parent,
        now,
        usage: freshGrok,
      })).toBeUndefined();
      expect(chooseUnpinnedHelper({
        registry: scoped,
        parent: grok,
        cwd: parent,
        now,
        usage: freshGrok,
      })).toEqual({ kind: "refused" });
      expect(chooseUnpinnedHelper({
        registry: scoped,
        parent: grok,
        cwd: parent,
        now,
        usage: usage({ grok: pool(20, soon, "2026-11-30T10:00:00Z") }),
      })).toEqual({ kind: "refused" });
    } finally {
      setScopeModelsEnabled(false);
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("loadSubscriptionUsage", () => {
  const previous = process.env.CLAUDE_HOME;
  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_HOME;
    else process.env.CLAUDE_HOME = previous;
  });

  it("returns nothing when the snapshot cannot be read", () => {
    process.env.CLAUDE_HOME = "C:\\missing-home";
    expect(loadSubscriptionUsage(() => { throw new Error("missing"); })).toBeUndefined();
  });

  it("parses a BOM snapshot from the known path", () => {
    process.env.CLAUDE_HOME = "C:\\home";
    const parsed = loadSubscriptionUsage((path) => {
      expect(path.replaceAll("\\", "/")).toBe("C:/home/ops/state/sentinel-probe-llm-subscription-usage/usage.json");
      return "\uFEFF{\"providers\":{}}";
    });
    expect(parsed).toEqual({ providers: {} });
  });
});
