import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResult,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpSessionModeState,
  AcpSessionResult,
  AcpSessionUpdate,
  AntigravityAuthMethod,
  AntigravitySessionMode,
  CatalogModelEntry,
  NormalizedToolCall,
} from "./types.js";

/** `agy acp` 1.5.1+ offers every plan model to every ACP client. */
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;
/** `agy` 1.5.22+ supports `agy usage --json`. */
export const USAGE_MIN_RELEASE = [1, 5, 22] as const;
/** `agy` 1.5.26+ supports `_meta.antigravity.eagerMcpServers`. */
export const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;

export const MAX_TOOL_TEXT_CHARS = 8_000;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
/** `agy` rejects prompts whose decoded inline image+audio bytes exceed 30 MiB (-32602). */
export const MAX_INLINE_MEDIA_BYTES = 30 * 1024 * 1024;

const TOOL_TEXT_TRUNCATED = "[Earlier output truncated]\n\n";
const COMMAND_LINE_TRUNCATED = "\n\n[Command truncated]";
const SECURITY_WARNING_META_KEY = "agy.security.warning";

const SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent",
]);

const SUBAGENT_NAMES = new Set(["invoke_subagent", "start_subagent"]);

const SWARM_TITLE_PREFIXES = [
  "Running swarm",
  "Run swarm",
  "Running post_message",
  "Run post_message",
  "Running read_board",
  "Run read_board",
  "Running swarm_wait",
  "Run swarm_wait",
];

const COMMAND_KEYS = ["CommandLine", "command_line", "commandLine", "command"] as const;
const CWD_KEYS = ["Cwd", "WorkingDirectory", "working_dir", "workingDir", "cwd"] as const;
const EDIT_PATH_KEYS = [
  "TargetFile",
  "target_file",
  "AbsolutePath",
  "absolute_path",
  "Path",
  "path",
] as const;
const READ_PATH_KEYS = [
  "AbsolutePath",
  "absolute_path",
  "Path",
  "File",
  "DirectoryPath",
  "path",
] as const;

export function parseAntigravityVersion(
  version: string | null | undefined,
): readonly [number, number, number] | undefined {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareAntigravityVersions(
  left: readonly number[],
  right: readonly number[],
): number {
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function supportsCapability(
  version: string | null | undefined,
  minRelease: readonly [number, number, number],
): boolean {
  const parsed = parseAntigravityVersion(version);
  return parsed !== undefined && compareAntigravityVersions(parsed, minRelease) >= 0;
}

export function supportsSystemPromptAppend(initializeResult: AcpInitializeResult): boolean {
  const antigravity = asRecord(asRecord(initializeResult.agentCapabilities?._meta)?.antigravity);
  const systemPrompt = asRecord(antigravity?.systemPrompt);
  return systemPrompt?.append === true;
}

/**
 * Capability-gated `_meta.antigravity` payload matching T3 Code's `antigravitySessionMeta()`.
 * Only sends `systemPrompt.append` when advertised, and `eagerMcpServers` on `agy >= 1.5.26`.
 */
export function buildSessionMeta(
  initializeResult: AcpInitializeResult,
  options: {
    readonly systemPromptAppend?: string;
    readonly eagerMcpServers?: readonly string[];
  },
): Record<string, unknown> | undefined {
  const antigravity: Record<string, unknown> = {};
  if (
    options.systemPromptAppend &&
    options.systemPromptAppend.trim().length > 0 &&
    supportsSystemPromptAppend(initializeResult)
  ) {
    antigravity.systemPrompt = { append: options.systemPromptAppend };
  }
  if (
    options.eagerMcpServers &&
    options.eagerMcpServers.length > 0 &&
    supportsCapability(initializeResult.agentInfo?.version, EAGER_MCP_SERVERS_RELEASE)
  ) {
    antigravity.eagerMcpServers = [...options.eagerMcpServers];
  }
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

/**
 * T3 Code fix: `agy` 1.5.29 dropped `oauth-business`; unified `oauth-personal` now covers
 * both personal accounts and Gemini Enterprise.
 */
export function resolveAuthMethodId(
  requested: AntigravityAuthMethod,
  initializeResult: AcpInitializeResult,
): string {
  if (
    requested === "oauth-business" &&
    initializeResult.authMethods &&
    !initializeResult.authMethods.some((method) => method.id === requested)
  ) {
    return "oauth-personal";
  }
  return requested;
}

export function isGeminiModelId(id: string): boolean {
  const lower = id.toLowerCase();
  return lower.startsWith("gemini-") || lower.startsWith("orchestrator-");
}

function flattenSelectOptions(
  option: AcpConfigOption | undefined,
): Array<{ value: string; name?: string }> {
  if (!option || option.type !== "select" || !Array.isArray(option.options)) return [];
  const flat: Array<{ value: string; name?: string }> = [];
  for (const entry of option.options) {
    if ("value" in entry && typeof entry.value === "string") {
      flat.push({ value: entry.value, name: entry.name });
    } else if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (typeof nested.value === "string") {
          flat.push({ value: nested.value, name: nested.name });
        }
      }
    }
  }
  return flat;
}

export function extractThoughtLevels(
  configOptions: readonly AcpConfigOption[] | undefined,
): string[] {
  const option = configOptions?.find(
    (item) => item.category === "thought_level" || item.id === "thought_level",
  );
  const values = flattenSelectOptions(option)
    .map((entry) => entry.value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : ["low", "medium", "high", "xhigh"];
}

/**
 * Parses `configOptions` (or legacy `models.availableModels`) from `session/new` / `session/resume`,
 * matching T3 Code's `buildAntigravityModelsFromSession`:
 * - Supports flat and grouped select options.
 * - Deduplicates colliding display names as `${baseName} (${value})`.
 * - Optionally restricts to Gemini models when `geminiOnly: true`.
 */
export function parseModelCatalog(
  setup: Pick<AcpSessionResult, "configOptions" | "models">,
  options: { readonly geminiOnly?: boolean } = {},
): CatalogModelEntry[] {
  const modelOption = setup.configOptions?.find(
    (opt) => opt.id === "model" || opt.category === "model",
  );
  const currentValue =
    modelOption?.type === "select" ? modelOption.currentValue : setup.models?.currentModelId;
  const rawEntries = modelOption
    ? flattenSelectOptions(modelOption)
    : (setup.models?.availableModels?.map((m) => ({ value: m.modelId, name: m.name })) ?? []);

  const thoughtLevels = extractThoughtLevels(setup.configOptions);
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const models: CatalogModelEntry[] = [];

  for (const entry of rawEntries) {
    const id = entry.value.trim();
    if (!id || seenIds.has(id)) continue;
    if (options.geminiOnly && !isGeminiModelId(id)) continue;
    seenIds.add(id);

    const baseName = entry.name?.trim() || id;
    const name = seenNames.has(baseName) ? `${baseName} (${id})` : baseName;
    seenNames.add(baseName);

    models.push({
      id,
      name,
      thoughtLevels,
      ...(id === currentValue ? { isDefault: true } : {}),
    });
  }

  return models;
}

/**
 * Maps legacy Antigravity 1.3 model IDs (e.g. `gemini-3.8-flash-high`) to their 1.4+ family ID.
 */
export function resolveLegacyModelFamily(
  listedIds: readonly string[],
  modelId: string,
): string | undefined {
  return listedIds
    .filter((family) => modelId.startsWith(`${family}-`))
    .sort((a, b) => b.length - a.length)[0];
}

/**
 * T3 Code's safe session mode resolution:
 * - Only sends `auto` when the runtime advertises `auto` in `availableModes`.
 * - Falls back safely to `default` if the desired mode isn't offered.
 */
export function resolveSessionMode(
  desired: AntigravitySessionMode,
  modeState: AcpSessionModeState | undefined,
): string {
  const available = modeState?.availableModes;
  if (!available || available.length === 0) return desired;
  if (available.some((mode) => mode.id === desired)) return desired;
  return "default";
}

export function isUserInputPermissionRequest(request: AcpPermissionRequest): boolean {
  return request.toolCall.toolCallId.startsWith("interaction_");
}

export function extractSecurityWarning(option: AcpPermissionOption): string | undefined {
  const meta = asRecord(option._meta);
  const warning = asRecord(meta?.[SECURITY_WARNING_META_KEY]);
  if (!warning) return undefined;
  const text =
    (typeof warning.message === "string" && warning.message.trim()) ||
    (typeof warning.title === "string" && warning.title.trim()) ||
    "";
  if (!text) return undefined;
  return text.length > 512 ? `${text.slice(0, 509)}...` : text;
}

export function extractPermissionDescriptor(request: AcpPermissionRequest): {
  readonly action: string;
  readonly resources: readonly string[];
  readonly summary: string;
  readonly warning?: string;
} {
  const rawInput = asRecord(request.toolCall.rawInput);
  const command =
    (request.subject?.type === "command" && request.subject.command?.trim()) ||
    firstString(rawInput, COMMAND_KEYS);

  const kind = (request.toolCall.kind ?? "").toLowerCase();
  const locationPaths = (request.toolCall.locations ?? [])
    .map((loc) => loc.path)
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0);

  const allowAlways = request.options.find((opt) => opt.kind === "allow_always");
  const warning = allowAlways ? extractSecurityWarning(allowAlways) : undefined;

  if (command) {
    return {
      action: "shell",
      resources: [command],
      summary: command,
      ...(warning ? { warning } : {}),
    };
  }

  if (kind === "edit" || kind === "delete" || kind === "move") {
    const filePath = locationPaths[0] ?? firstString(rawInput, EDIT_PATH_KEYS);
    return {
      action: "edit",
      resources: filePath ? [filePath] : [request.toolCall.title ?? "workspace"],
      summary: filePath ?? request.toolCall.title ?? "Edit file",
      ...(warning ? { warning } : {}),
    };
  }

  if (kind === "read") {
    const filePath = locationPaths[0] ?? firstString(rawInput, READ_PATH_KEYS);
    return {
      action: "read",
      resources: filePath ? [filePath] : [request.toolCall.title ?? "workspace"],
      summary: filePath ? `Read ${filePath}` : (request.toolCall.title ?? "Read file"),
      ...(warning ? { warning } : {}),
    };
  }

  const fallback =
    locationPaths[0] ??
    firstString(rawInput, EDIT_PATH_KEYS) ??
    request.toolCall.title?.trim() ??
    "antigravity_tool";

  return {
    action: kind || "antigravity",
    resources: [fallback],
    summary: request.toolCall.title?.trim() || fallback,
    ...(warning ? { warning } : {}),
  };
}

export function boundTailText(text: string, limit = MAX_TOOL_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${TOOL_TEXT_TRUNCATED}${text.slice(-limit)}`;
}

export function boundCommandHead(text: string, limit = MAX_TOOL_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}${COMMAND_LINE_TRUNCATED}`;
}

/**
 * Sanitizes arbitrary tool payloads so huge base64 images/outputs don't bloat memory
 * or OpenCode session history (inspired by T3 Code's `sanitizeAntigravityToolPayload`).
 */
export function sanitizePayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (typeof value === "string") {
    if (/^data:image\//i.test(value)) return "[inline image omitted]";
    return boundTailText(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitizePayload(item, depth + 1));
  }
  const record = asRecord(value);
  if (!record) return value;

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (record.type === "image" && (key === "data" || key === "blob")) continue;
    const sanitized = sanitizePayload(entry, depth + 1);
    if (sanitized !== undefined) out[key] = sanitized;
  }
  return out;
}

/**
 * Normalizes an ACP `tool_call` / `tool_call_update` from `agy acp` using T3 Code's fixes:
 * - Supports both PascalCase and snake_case fields (`CommandLine`/`command_line`, `TargetFile`/`target_file`, etc.).
 * - Fixes `agy` reporting `run_command` as `completed` even when `exitCode !== 0` → marks `failed`.
 * - Recognizes native Antigravity subagents (`start_subagent`, `invoke_subagent`) and `swarm` tools.
 */
export function normalizeToolCallUpdate(update: AcpSessionUpdate): NormalizedToolCall {
  const toolCallId = update.toolCallId ?? "unknown";
  const rawInput = asRecord(update.rawInput) ?? {};
  const rawOutput = asRecord(update.rawOutput);
  const title = update.title?.trim() ?? "";
  const rawCommand =
    firstString(rawInput, COMMAND_KEYS) ?? firstString(rawOutput, ["commandLine", "command_line"]);
  const command = rawCommand ? boundCommandHead(rawCommand.trim()) : undefined;
  const cwd =
    firstString(rawInput, CWD_KEYS) ?? firstString(rawOutput, ["workingDir", "working_dir"]);

  const exitCodeRaw = rawOutput?.exitCode ?? rawOutput?.exit_code;
  const exitCode =
    typeof exitCodeRaw === "number" && Number.isInteger(exitCodeRaw) ? exitCodeRaw : undefined;

  const combinedRaw = rawOutput?.combinedOutput ?? rawOutput?.combined_output;
  const aggregatedOutput = typeof combinedRaw === "string" ? boundTailText(combinedRaw) : undefined;

  const kind = update.kind ?? (command ? "execute" : "other");
  const targetPath =
    update.locations?.[0]?.path ??
    firstString(rawInput, EDIT_PATH_KEYS) ??
    firstString(rawInput, READ_PATH_KEYS);

  // T3 Code fix: `agy` reports `run_command` as completed even when shell exits non-zero.
  const rawStatus = update.status ?? "in_progress";
  const status =
    kind === "execute" && rawStatus === "completed" && exitCode !== undefined && exitCode !== 0
      ? "failed"
      : rawStatus;

  const meta = asRecord(update._meta);
  const isMcp = meta?.is_mcp_tool_call === true;
  const rawNameLower = (update.name ?? "").trim().toLowerCase();
  const isSubagent =
    !isMcp &&
    (SUBAGENT_NAMES.has(rawNameLower) ||
      SUBAGENT_TITLES.has(title) ||
      /\b(?:invoke_subagent|start_subagent)\b/i.test(title));
  const isSwarm =
    !isMcp &&
    (rawNameLower === "swarm" ||
      asRecord(asRecord(meta?.antigravity)?.swarm) !== undefined ||
      SWARM_TITLE_PREFIXES.some((prefix) => title.startsWith(prefix)));

  const name =
    update.name?.trim() ||
    (kind === "execute"
      ? "run_command"
      : kind === "edit"
        ? "edit_file"
        : kind === "read"
          ? "read_file"
          : isSubagent
            ? "antigravity_subagent"
            : isSwarm
              ? "antigravity_swarm"
              : title || "antigravity_tool");

  const input: Record<string, unknown> = {};
  if (command) input.command = command;
  if (cwd) input.cwd = cwd;
  if (targetPath) input.path = targetPath;
  if (Object.keys(input).length === 0) {
    const sanitized = asRecord(sanitizePayload(rawInput));
    if (sanitized) Object.assign(input, sanitized);
  }

  const contentTexts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      const rec = asRecord(item);
      if (!rec) continue;
      if (rec.type === "diff" && typeof rec.path === "string") {
        contentTexts.push(`Edited ${rec.path}`);
      } else {
        const inner = asRecord(rec.content);
        if (typeof inner?.text === "string" && inner.text.trim()) {
          contentTexts.push(inner.text);
        } else if (typeof rec.text === "string" && rec.text.trim()) {
          contentTexts.push(rec.text);
        }
      }
    }
  }

  let outputText = aggregatedOutput ?? contentTexts.join("\n");
  if (!outputText && typeof update.rawOutput === "string") {
    outputText = boundTailText(update.rawOutput);
  } else if (!outputText && rawOutput) {
    outputText = boundTailText(JSON.stringify(sanitizePayload(rawOutput)));
  }
  if (exitCode !== undefined && kind === "execute") {
    outputText = outputText
      ? `${outputText}\n(exit code ${exitCode})`
      : `Command exited with code ${exitCode}`;
  }

  return {
    toolCallId,
    name,
    kind,
    status,
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(isSwarm ? { isSwarm: true } : {}),
    input,
    outputText: boundTailText(outputText || status),
  };
}

/**
 * Enforces Antigravity's 30 MiB decoded inline media budget per prompt.
 * Media blocks exceeding the per-item or total budget are replaced with a clean note
 * instead of triggering `-32602` from `agy acp`.
 */
export function enforceMediaBudget(blocks: readonly AcpContentBlock[]): AcpContentBlock[] {
  const result: AcpContentBlock[] = [];
  let inlineBytes = 0;

  for (const block of blocks) {
    if (block.type === "image" || block.type === "audio") {
      const limit = block.type === "image" ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;
      const estimatedBytes = Math.floor((block.data.length * 3) / 4);
      if (estimatedBytes > limit || inlineBytes + estimatedBytes > MAX_INLINE_MEDIA_BYTES) {
        result.push({
          type: "text",
          text: `[Attachment omitted: ${block.mimeType} exceeded Antigravity's inline media budget]`,
        });
        continue;
      }
      inlineBytes += estimatedBytes;
    }
    result.push(block);
  }

  return result;
}

const QUOTA_LIMIT_RE =
  /RESOURCE_EXHAUSTED|Individual quota reached|quota exceeded|rate limit|five hour limit|5-?hour|weekly limit|code\s*429|\b429\b/i;

const AUTH_REQUIRED_RE =
  /Authentication required|not logged into Antigravity|please sign in|unauthenticated/i;

export function isQuotaLimitError(message: string, code?: number): boolean {
  return code === 429 || QUOTA_LIMIT_RE.test(message);
}

export function isAuthRequiredError(message: string, code?: number): boolean {
  return code === -32000 || AUTH_REQUIRED_RE.test(message);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}
