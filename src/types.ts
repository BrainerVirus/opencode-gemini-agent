export type AntigravityAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export type AntigravitySessionMode = "default" | "accept-edits" | "auto" | "plan";

export interface PluginConfig {
  /** Register the `Gemini Agent` provider in OpenCode's `/models` picker. */
  readonly enableProvider: boolean;
  /** Register the `gemini_agent` delegation tool, `gemini_agent_usage` tool, and `/agy*` commands. */
  readonly enableTool: boolean;
  /**
   * When false (default), reuses the user's existing local `agy` CLI sign-in & `~/.gemini`.
   * When true, creates a T3-Code-style isolated `--gemini-dir` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`
   * and links global skills, rules, and `mcp_config.json`.
   */
  readonly isolatedProfile: boolean;
  /** Optional custom directory for the isolated profile when `isolatedProfile: true`. */
  readonly profileDir?: string;
  /** When false (default), exposes all models `agy acp` advertises; when true, restricts to Gemini models. */
  readonly geminiOnly: boolean;
  /** Antigravity ACP session mode (`default`, `accept-edits`, `auto`, or `plan`). */
  readonly mode: AntigravitySessionMode;
  /**
   * Opt-in additive forwarding of OpenCode's configured MCP servers over ACP `mcpServers`.
   * Antigravity's built-in tools are NEVER disabled or replaced.
   */
  readonly forwardMcpServers: boolean;
  /** Client MCP server names marked eager via `_meta.antigravity.eagerMcpServers` on `agy >= 1.5.26`. */
  readonly eagerMcpServers: readonly string[];
  /** Explicit path to the unmodified `agy` binary (defaults to auto-detection). */
  readonly binaryPath?: string;
  /** Pass `--disable-telemetry` to `agy acp`. */
  readonly disableTelemetry: boolean;
  /** Pass `--sandbox` to `agy acp`. */
  readonly sandbox: boolean;
  /** Pass `--process-per-session` to `agy acp` so concurrent threads never cross-cancel each other. */
  readonly processPerSession: boolean;
  /** Authentication method passed to ACP `authenticate` when needed. */
  readonly authMethod: AntigravityAuthMethod;
}

export interface AcpAuthMethod {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpInitializeResult {
  readonly protocolVersion?: number;
  readonly agentInfo?: {
    readonly name?: string;
    readonly title?: string;
    readonly version?: string;
  };
  readonly agentCapabilities?: {
    readonly promptCapabilities?: {
      readonly image?: boolean;
      readonly audio?: boolean;
      readonly embeddedContext?: boolean;
    };
    readonly auth?: {
      readonly logout?: boolean;
    };
    readonly _meta?: Record<string, unknown>;
  };
  readonly authMethods?: readonly AcpAuthMethod[];
}

export interface AcpSelectOptionValue {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSelectOptionGroup {
  readonly group: string;
  readonly name?: string;
  readonly options: readonly AcpSelectOptionValue[];
}

export type AcpSelectOptionEntry = AcpSelectOptionValue | AcpSelectOptionGroup;

export interface AcpConfigOption {
  readonly id: string;
  readonly category?: string;
  readonly name?: string;
  readonly type: string;
  readonly currentValue?: string;
  readonly options?: readonly AcpSelectOptionEntry[];
}

export interface AcpSessionModeInfo {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
}

export interface AcpSessionModeState {
  readonly currentModeId?: string;
  readonly availableModes?: readonly AcpSessionModeInfo[];
}

export interface AcpSessionResult {
  readonly sessionId: string;
  readonly configOptions?: readonly AcpConfigOption[];
  readonly modes?: AcpSessionModeState;
  readonly models?: {
    readonly currentModelId?: string;
    readonly availableModels?: readonly { readonly modelId: string; readonly name?: string }[];
  };
}

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
  readonly _meta?: Record<string, unknown>;
}

export interface AcpToolCallInfo {
  readonly toolCallId: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly rawInput?: Record<string, unknown>;
  readonly rawOutput?: unknown;
  readonly locations?: readonly { readonly path: string; readonly line?: number }[];
  readonly content?: readonly Record<string, unknown>[];
  readonly _meta?: Record<string, unknown>;
}

export interface AcpPermissionRequest {
  readonly sessionId: string;
  readonly toolCall: AcpToolCallInfo;
  readonly options: readonly AcpPermissionOption[];
  readonly subject?: {
    readonly type?: string;
    readonly command?: string;
  };
}

export interface AcpPlanEntry {
  readonly content?: string;
  readonly status?: string;
  readonly priority?: string;
}

export interface AcpSessionUpdate {
  readonly sessionUpdate: string;
  readonly toolCallId?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly name?: string;
  readonly content?: unknown;
  readonly rawInput?: unknown;
  readonly rawOutput?: unknown;
  readonly locations?: readonly { readonly path: string; readonly line?: number }[];
  readonly _meta?: Record<string, unknown>;
  readonly configOptions?: readonly AcpConfigOption[];
  readonly entries?: readonly AcpPlanEntry[];
  readonly currentModeId?: string;
  readonly modeId?: string;
  readonly used?: number;
  readonly size?: number;
}

export interface AcpMcpServer {
  readonly name: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: readonly { readonly name: string; readonly value: string }[];
  readonly type?: "http" | "sse";
  readonly url?: string;
  readonly headers?: readonly { readonly name: string; readonly value: string }[];
}

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly mimeType?: string;
      readonly size?: number;
    }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly text: string;
      };
    };

export interface CatalogModelEntry {
  readonly id: string;
  readonly name: string;
  readonly thoughtLevels: readonly string[];
  readonly isDefault?: boolean;
}

export interface UsageBucket {
  readonly id: string;
  readonly name?: string;
  readonly window?: string;
  readonly remaining_fraction?: number;
  readonly reset_time?: string;
}

export interface UsageGroup {
  readonly name?: string;
  readonly description?: string;
  readonly buckets?: readonly UsageBucket[];
}

export interface UsageWindowSummary {
  readonly usedPercent: number | null;
  readonly remainingPercent: number | null;
  readonly windowSeconds: number | null;
  readonly resetAt: number | null;
  readonly valueLabel?: string;
}

export interface UsageSnapshot {
  readonly configured: boolean;
  readonly ok: boolean;
  readonly groups: readonly UsageGroup[];
  readonly message?: string;
  readonly fetchedAt: number;
}

export interface TrackedSubagent {
  readonly id: string;
  readonly toolCallId: string;
  readonly conversationId?: string;
  readonly role: string;
  readonly typeName?: string;
  readonly kind: "subagent" | "swarm";
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly model?: string;
  readonly promptPreview?: string;
  readonly lastOutput: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

export interface TrackedPlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed" | "failed" | "skipped";
  readonly priority?: string;
}

export interface SessionActivitySnapshot {
  readonly sessionId: string;
  readonly mode?: string;
  readonly subagents: readonly TrackedSubagent[];
  readonly activeSubagentCount: number;
  readonly plan: readonly TrackedPlanEntry[];
  readonly updatedAt: number;
}

export interface NormalizedToolCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly aggregatedOutput?: string;
  readonly targetPath?: string;
  readonly isSubagent?: boolean;
  readonly isSwarm?: boolean;
  readonly input: Record<string, unknown>;
  readonly outputText: string;
}
