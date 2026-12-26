import { spawn } from "node:child_process";
import { PROVIDER_ID, PROVIDER_NAME } from "./config.js";
import { buildAgyEnvironment, resolveAgyExecutable, resolveIsolatedProfileDir } from "./env.js";
import type {
  CatalogModelEntry,
  PluginConfig,
  UsageGroup,
  UsageSnapshot,
  UsageWindowSummary,
} from "./types.js";

const CACHE_TTL_MS = 60_000;
const FAILURE_CACHE_TTL_MS = 5_000;
/** T3 Code note: `agy usage --json` can take up to 30 seconds on cold start. */
const PROBE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

const WINDOW_SECONDS: Record<string, number> = {
  "5h": 5 * 3600,
  daily: 86_400,
  weekly: 7 * 86_400,
  "7d": 7 * 86_400,
  monthly: 30 * 86_400,
};

const NOT_LOGGED_IN_RE = /not logged in|please sign in|sign in|log in|unauthenticated/i;
const EFFORT_SUFFIX_RE = /-(?:none|low|medium|high|xhigh|extra|max)$/i;

/**
 * OpenCode generic provider usage RPC contract (`provider-usage.gemini-agent`).
 * Surfaces 5-hour and weekly quota windows in OpenCode Desktop / TUI.
 */
export const USAGE_RPC = {
  id: `provider-usage.${PROVIDER_ID}`,
  methods: {
    read: {
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          modelId: { type: "string", maxLength: 256 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["providerName", "configured", "ok", "windows", "fetchedAt"],
        properties: {
          providerName: { type: "string", maxLength: 128 },
          configured: { type: "boolean" },
          ok: { type: "boolean" },
          fetchedAt: { type: "number" },
          windows: {
            type: "object",
            additionalProperties: {
              type: "object",
              additionalProperties: false,
              required: ["usedPercent", "remainingPercent", "windowSeconds", "resetAt"],
              properties: {
                usedPercent: { anyOf: [{ type: "number" }, { type: "null" }] },
                remainingPercent: { anyOf: [{ type: "number" }, { type: "null" }] },
                windowSeconds: { anyOf: [{ type: "number" }, { type: "null" }] },
                resetAt: { anyOf: [{ type: "number" }, { type: "null" }] },
                valueLabel: { type: "string", maxLength: 128 },
              },
            },
          },
        },
      },
    },
  },
  events: {},
} as const;

export interface UsageRpcOutput {
  readonly providerName: string;
  readonly configured: boolean;
  readonly ok: boolean;
  readonly windows: Record<string, UsageWindowSummary>;
  readonly fetchedAt: number;
}

export class UsageReader {
  readonly #fetch: () => Promise<Omit<UsageSnapshot, "fetchedAt">>;
  readonly #now: () => number;
  #cached: { snapshot: UsageSnapshot; expiresAt: number } | undefined;
  #pending: Promise<UsageSnapshot> | undefined;

  constructor(
    options: {
      readonly config?: PluginConfig;
      readonly fetch?: () => Promise<Omit<UsageSnapshot, "fetchedAt">>;
      readonly now?: () => number;
    } = {},
  ) {
    this.#fetch = options.fetch ?? (() => fetchOfficialAgyUsage(options.config));
    this.#now = options.now ?? Date.now;
  }

  clear(): void {
    this.#cached = undefined;
    this.#pending = undefined;
  }

  getCached(): UsageSnapshot | undefined {
    return this.#cached?.snapshot;
  }

  async getSnapshot(
    options: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<UsageSnapshot> {
    throwIfAborted(options.signal);
    if (!options.force && this.#cached && this.#cached.expiresAt > this.#now()) {
      return this.#cached.snapshot;
    }
    if (!this.#pending) {
      const pending = this.#fetch()
        .then(
          (result): UsageSnapshot => ({
            configured: result.configured,
            ok: result.ok,
            groups: result.groups,
            ...(result.message ? { message: result.message } : {}),
            fetchedAt: this.#now(),
          }),
          (): UsageSnapshot => ({
            configured: true,
            ok: false,
            groups: [],
            message: "Could not read Antigravity usage.",
            fetchedAt: this.#now(),
          }),
        )
        .then((snapshot) => {
          this.#cached = {
            snapshot,
            expiresAt: this.#now() + (snapshot.ok ? CACHE_TTL_MS : FAILURE_CACHE_TTL_MS),
          };
          return snapshot;
        })
        .finally(() => {
          if (this.#pending === pending) this.#pending = undefined;
        });
      this.#pending = pending;
    }
    return waitFor(this.#pending, options.signal);
  }

  async readRpc(
    options: {
      readonly modelId?: string;
      readonly catalog?: readonly CatalogModelEntry[];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<UsageRpcOutput> {
    const snapshot = await this.getSnapshot({ signal: options.signal });
    if (!snapshot.ok) {
      return {
        providerName: PROVIDER_NAME,
        configured: snapshot.configured,
        ok: false,
        windows: {},
        fetchedAt: snapshot.fetchedAt,
      };
    }
    const windows = selectUsageWindows(snapshot.groups, options.modelId, options.catalog ?? []);
    return {
      providerName: PROVIDER_NAME,
      configured: true,
      ok: Object.keys(windows).length > 0,
      windows,
      fetchedAt: snapshot.fetchedAt,
    };
  }
}

/**
 * Calls the official `agy usage --json` subcommand (introduced in `agy` 1.5.22,
 * used by T3 Code instead of headless `agy -p "/usage"`).
 */
export function fetchOfficialAgyUsage(
  config?: PluginConfig,
): Promise<Omit<UsageSnapshot, "fetchedAt">> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let settled = false;

    const finish = (result: Omit<UsageSnapshot, "fetchedAt">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const command = resolveAgyExecutable({ binaryPath: config?.binaryPath });
    const profileDir = config?.isolatedProfile ? resolveIsolatedProfileDir(config) : undefined;
    const env = buildAgyEnvironment({
      authMethod: config?.authMethod ?? "oauth-personal",
      isolatedProfile: Boolean(config?.isolatedProfile),
      profileDir,
    });

    const child = spawn(command, ["usage", "--json"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      finish({
        configured: true,
        ok: false,
        groups: [],
        message: "Timed out reading Antigravity usage.",
      });
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_BYTES) {
        overflow = true;
        child.kill();
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk.slice(0, 16_384 - stderr.length);
    });

    child.once("error", () =>
      finish({
        configured: false,
        ok: false,
        groups: [],
        message: "Antigravity CLI (agy) not found.",
      }),
    );
    child.once("close", (code) => {
      if (overflow) {
        finish({
          configured: true,
          ok: false,
          groups: [],
          message: "Antigravity usage output exceeded size limit.",
        });
        return;
      }
      finish(parseAgyUsageOutput(stdout, stderr, code ?? 1));
    });
  });
}

export function parseAgyUsageOutput(
  stdout: string,
  stderr = "",
  exitCode = 0,
): Omit<UsageSnapshot, "fetchedAt"> {
  if (/unexpected argument "usage"/i.test(stderr)) {
    return {
      configured: true,
      ok: false,
      groups: [],
      message: "Update Antigravity CLI (agy) to 1.5.22 or newer to read usage limits.",
    };
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    const combined = `${stderr}\n${stdout}`;
    return {
      configured: !NOT_LOGGED_IN_RE.test(combined),
      ok: false,
      groups: [],
      message: NOT_LOGGED_IN_RE.test(combined)
        ? "Sign in with Google in Antigravity CLI to see usage limits."
        : "Could not parse Antigravity usage output.",
    };
  }

  const command = payload.command as
    | { name?: string; data?: { groups?: UsageGroup[] } }
    | undefined;
  const groups = command?.data?.groups;

  if (exitCode === 0 && payload.status === "SUCCESS" && Array.isArray(groups)) {
    // T3 Code check: managed enterprise accounts return empty buckets with admin instructions.
    const adminManaged =
      groups.every((g) => (g.buckets?.length ?? 0) === 0) &&
      groups.some(
        (g) =>
          typeof g.description === "string" && /contact your administrator/i.test(g.description),
      );
    if (adminManaged) {
      return {
        configured: true,
        ok: false,
        groups: [],
        message: "Google does not report remaining quota for this managed account.",
      };
    }
    if (groups.length > 0) {
      return { configured: true, ok: true, groups };
    }
  }

  const errorText = `${String(payload.response ?? "")}\n${String(payload.error ?? "")}\n${stderr}`;
  return {
    configured: !NOT_LOGGED_IN_RE.test(errorText),
    ok: false,
    groups: [],
    message: NOT_LOGGED_IN_RE.test(errorText)
      ? "Sign in with Google in Antigravity CLI to see usage limits."
      : "Antigravity did not return usable quota information.",
  };
}

export function selectUsageWindows(
  groups: readonly UsageGroup[],
  modelId?: string,
  catalog: readonly CatalogModelEntry[] = [],
): Record<string, UsageWindowSummary> {
  if (groups.length === 0) return {};
  const matched = modelId ? matchUsageGroup(groups, modelId, catalog) : undefined;
  if (matched) return extractGroupWindows(matched);
  if (groups.length === 1 && groups[0]) return extractGroupWindows(groups[0]);

  const combined: Record<string, UsageWindowSummary> = {};
  for (const group of groups) {
    const scope = typeof group.name === "string" ? group.name.trim().slice(0, 40) : "";
    for (const [key, win] of Object.entries(extractGroupWindows(group))) {
      combined[scope ? `${key}:${scope}` : key] = win;
    }
  }
  return combined;
}

export function matchUsageGroup(
  groups: readonly UsageGroup[],
  modelId: string,
  catalog: readonly CatalogModelEntry[] = [],
): UsageGroup | undefined {
  const raw = modelId.trim();
  if (!raw) return undefined;
  const base = raw.replace(EFFORT_SUFFIX_RE, "");
  const entry = catalog.find((item) => item.id === raw || item.id === base);
  const needles = [entry?.name, raw, base].map(normalizeLabel).filter(Boolean);

  for (const group of groups) {
    const desc = normalizeLabel(group.description);
    if (desc && needles.some((needle) => desc.includes(needle))) {
      return group;
    }
  }

  const normalizedId = normalizeLabel(base);
  const family = /\b(?:claude|gpt|oss|sonnet|opus|haiku)\b/.test(normalizedId)
    ? "third-party"
    : /\b(?:gemini|orchestrator)\b/.test(normalizedId)
      ? "gemini"
      : undefined;
  if (!family) return undefined;

  return groups.find((group) => {
    const label = `${normalizeLabel(group.name)} ${(group.buckets ?? []).map((b) => normalizeLabel(b.id)).join(" ")}`;
    return family === "gemini" ? label.includes("gemini") : /\b(?:claude|gpt|3p)\b/.test(label);
  });
}

export function extractGroupWindows(group: UsageGroup): Record<string, UsageWindowSummary> {
  const items: Array<{ key: string; order: number; window: UsageWindowSummary }> = [];
  for (const bucket of group.buckets ?? []) {
    const key = bucket.window?.trim();
    const fraction =
      typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        ? Math.min(1, Math.max(0, bucket.remaining_fraction))
        : null;
    if (!key || fraction === null) continue;

    const remainingPercent = roundPercent(fraction * 100);
    const usedPercent = roundPercent((1 - fraction) * 100);
    const windowSeconds = WINDOW_SECONDS[key.toLowerCase()] ?? null;
    const parsedReset =
      typeof bucket.reset_time === "string" && bucket.reset_time.trim()
        ? Date.parse(bucket.reset_time)
        : Number.NaN;
    // T3 Code fix: untouched buckets may report Unix epoch 0; treat <= 0 as no reset time yet.
    const resetAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : null;

    items.push({
      key,
      order: windowSeconds ?? Number.MAX_SAFE_INTEGER,
      window: {
        usedPercent,
        remainingPercent,
        windowSeconds,
        resetAt,
      },
    });
  }
  items.sort((a, b) => a.order - b.order);
  return Object.fromEntries(items.map((item) => [item.key, item.window]));
}

/**
 * Formats a clear, decision-ready quota summary showing 5-hour and weekly remaining percentages,
 * reset countdowns, and sibling model-group headroom (e.g., Gemini vs Claude/GPT).
 */
export function formatUsageSummary(
  snapshot: UsageSnapshot,
  options: {
    readonly activeModelId?: string;
    readonly catalog?: readonly CatalogModelEntry[];
    readonly now?: number;
  } = {},
): string {
  if (!snapshot.ok || snapshot.groups.length === 0) {
    return snapshot.message ?? "Antigravity quota information is currently unavailable.";
  }

  const now = options.now ?? Date.now();
  const activeGroup = options.activeModelId
    ? matchUsageGroup(snapshot.groups, options.activeModelId, options.catalog)
    : undefined;

  const lines: string[] = [];
  for (const group of snapshot.groups) {
    const isActive = activeGroup !== undefined && group === activeGroup;
    const label = group.name?.trim() || "Antigravity";
    const windows = extractGroupWindows(group);
    const parts: string[] = [];

    for (const [key, win] of Object.entries(windows)) {
      const pct = win.remainingPercent !== null ? `${win.remainingPercent}% left` : "unknown";
      const reset = formatResetTime(win.resetAt, now);
      parts.push(reset ? `${key}: ${pct} (resets ${reset})` : `${key}: ${pct}`);
    }

    const prefix = isActive ? `• ${label} [active]` : `• ${label}`;
    lines.push(`${prefix}: ${parts.join(" | ")}`);
  }

  return lines.join("\n");
}

function formatResetTime(resetAt: number | null, now: number): string | undefined {
  if (resetAt === null || resetAt <= now) return undefined;
  const diffMs = resetAt - now;
  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;

  const relative = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

  const iso = new Date(resetAt).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  return `in ${relative} — ${iso}`;
}

function roundPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function normalizeLabel(value: string | undefined): string {
  return typeof value === "string"
    ? value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    : "";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}
