import os from "node:os";
import path from "node:path";
import { AcpClient, AcpRpcError } from "./acp-client.js";
import { SessionActivityTracker } from "./activity.js";
import {
  filterDuplicateMcpServers,
  readProfileMcpNames,
  resolveIsolatedProfileDir,
} from "./env.js";
import {
  buildFreshSessionBlocks,
  extractConversationMessages,
  latestUserBlocks,
} from "./history.js";
import {
  buildSessionMeta,
  extractPermissionDescriptor,
  isAuthRequiredError,
  isQuotaLimitError,
  isUserInputPermissionRequest,
  normalizeToolCallUpdate,
  parseModelCatalog,
  resolveAuthMethodId,
  resolveLegacyModelFamily,
  resolveSessionMode,
} from "./protocol.js";
import type {
  AcpContentBlock,
  AcpMcpServer,
  AcpPermissionRequest,
  AcpSessionModeState,
  AcpSessionResult,
  AcpSessionUpdate,
  AntigravitySessionMode,
  CatalogModelEntry,
  NormalizedToolCall,
  PluginConfig,
} from "./types.js";
import { formatUsageSummary, UsageReader } from "./usage.js";

const IDLE_SHUTDOWN_MS = 5 * 60_000;
const CANCEL_SETTLE_MS = 10_000;
const RESUME_TIMEOUT_MS = 15_000;
const STEER_RETRY_DELAY_MS = 600;
const TRANSIENT_STEER_RACE_RE = /waiting for a permission|question answer|permission/i;

export interface HostBridge {
  readonly assertPermission?: (input: {
    readonly sessionID: string;
    readonly agent?: string;
    readonly action: string;
    readonly resources: readonly string[];
    readonly metadata?: Record<string, unknown>;
  }) => Promise<void>;
  readonly askUserForm?: (input: {
    readonly sessionID: string;
    readonly title: string;
    readonly options: readonly { readonly value: string; readonly label: string }[];
  }) => Promise<string | undefined>;
  readonly getForwardedMcpServers?: () => Promise<readonly AcpMcpServer[]>;
  readonly storage?: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
  };
}

export interface ProviderTurnRequest {
  readonly kind: string;
  readonly sessionID?: string;
  readonly agent?: string;
  readonly directory?: string;
  readonly model: string;
  readonly thoughtLevel?: string;
  readonly prompt: readonly unknown[];
  readonly signal?: AbortSignal;
  readonly emit: (part: Record<string, unknown>) => void;
}

export interface DelegatedTaskRequest {
  readonly prompt: string;
  readonly sessionKey?: string;
  readonly openCodeSessionID?: string;
  readonly agent?: string;
  readonly directory?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: AntigravitySessionMode;
  readonly signal?: AbortSignal;
  readonly onProgress?: (status: string) => void;
}

export interface DelegatedTaskResult {
  readonly text: string;
  readonly reasoning: string;
  readonly tools: readonly NormalizedToolCall[];
  readonly agySessionId: string;
  readonly quotaNotice?: string;
}

interface ActiveTurnCallbacks {
  readonly openCodeSessionID?: string;
  readonly agent?: string;
  readonly onText: (delta: string) => void;
  readonly onReasoning: (delta: string) => void;
  readonly onToolCall: (tool: NormalizedToolCall) => void;
  appendCombinedText: (delta: string) => void;
}

interface SessionState {
  agySessionId: string;
  trackingId: string;
  directory: string;
  live: boolean;
  inFlight?: boolean;
  awaitingPermission?: boolean;
  activeTurn?: ActiveTurnCallbacks;
  steeredTexts?: Set<string>;
  steeredInboxIds?: Set<string>;
  modes?: AcpSessionModeState;
  lastModel?: string;
  lastThought?: string;
  lastMode?: string;
  usedTokens?: number;
}

/**
 * Manages unmodified `agy acp` sessions in 100% ToS §6-compliant native-agent mode:
 * - Antigravity runs its OWN agent loop, system prompt, and built-in tools.
 * - Never disables or forbids Antigravity's built-in tools.
 * - Never proxies OpenCode side-inference calls (`title`, `compaction`, `generate`).
 * - Bridges `session/request_permission` to OpenCode's native `ctx.permission.assert`.
 * - Enriches 5h / weekly quota limits with official `agy usage --json` breakdowns.
 */
export const RUNTIME_ABI = 2;

export class GeminiAgentRuntime {
  readonly abiVersion = RUNTIME_ABI;
  readonly usage: UsageReader;
  readonly activity: SessionActivityTracker;
  config: PluginConfig;
  readonly #version: string;
  #host: HostBridge;
  readonly #createClient: (cwd?: string) => AcpClient;
  #client: AcpClient | undefined;
  #sessions = new Map<string, SessionState>();
  #sessionLocks = new Map<string, Promise<void>>();
  #activeTurns = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #catalog: CatalogModelEntry[] = [];
  #catalogListeners = new Set<(models: CatalogModelEntry[]) => void>();
  #discoveryPromise: Promise<CatalogModelEntry[]> | undefined;
  #sessionModeOverride: AntigravitySessionMode | undefined;
  owners = 0;
  unloadingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: {
    readonly config: PluginConfig;
    readonly version: string;
    readonly host?: HostBridge;
    readonly usage?: UsageReader;
    readonly createClient?: (cwd?: string) => AcpClient;
  }) {
    this.config = options.config;
    this.#version = options.version;
    this.#host = options.host ?? {};
    this.usage = options.usage ?? new UsageReader({ config: options.config });
    this.activity = new SessionActivityTracker();
    this.#createClient =
      options.createClient ??
      ((cwd?: string) =>
        new AcpClient({
          config: this.config,
          version: this.#version,
          cwd,
        }));
  }

  get busy(): boolean {
    return this.#activeTurns > 0;
  }

  get catalog(): readonly CatalogModelEntry[] {
    return this.#catalog;
  }

  get activeMode(): AntigravitySessionMode {
    return this.#sessionModeOverride ?? this.config.mode;
  }

  setMode(mode: AntigravitySessionMode): void {
    this.#sessionModeOverride = mode;
  }

  setHost(host: HostBridge): void {
    this.#host = host;
  }

  isSessionInFlight(sessionKey: string): boolean {
    const state = this.#sessions.get(sessionKey);
    return Boolean(state?.live && state.inFlight);
  }

  /**
   * Steers a currently running Antigravity ACP turn mid-flight by sending a concurrent
   * `session/prompt` (the same ACP steering pattern used by T3 Code).
   * - Skips safely if `agy` is currently awaiting a permission/question response.
   * - Never fails or wedges the active turn if `agy` declines the concurrent prompt.
   * - Deduplicates the steered message so OpenCode's post-turn inbox delivery won't replay it.
   */
  async steerActiveSession(
    sessionKey: string,
    input: { readonly text: string; readonly inboxID?: string },
  ): Promise<boolean> {
    const text = input.text.trim();
    if (!text) return false;
    const state = this.#sessions.get(sessionKey);
    const client = this.#client;
    if (!state?.live || !state.inFlight || state.awaitingPermission || !client?.running) {
      return false;
    }

    if (input.inboxID && state.steeredInboxIds?.has(input.inboxID)) {
      return false;
    }

    const key = normalizeSteerKey(text);
    state.steeredTexts ??= new Set();
    state.steeredInboxIds ??= new Set();
    if (state.steeredTexts.has(key)) return false;

    state.steeredTexts.add(key);
    if (input.inboxID) state.steeredInboxIds.add(input.inboxID);

    const rollback = () => {
      state.steeredTexts?.delete(key);
      if (input.inboxID) state.steeredInboxIds?.delete(input.inboxID);
    };

    const dispatchOnce = async (): Promise<"accepted" | "pending" | { rejected: string }> => {
      if (!state.live || !state.inFlight || state.awaitingPermission || !client.running) {
        return { rejected: "inactive" };
      }
      const steerRequest = client.request("session/prompt", {
        sessionId: state.agySessionId,
        prompt: [{ type: "text", text }],
      });

      // Wait briefly to catch immediate ACP steer rejections (e.g. awaiting permission)
      // without blocking until the merged turn completes (avoids T3 Code's unresolved-steer hang).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        steerRequest.then(
          () => "accepted" as const,
          (error: unknown) => ({
            rejected: error instanceof Error ? error.message : String(error),
          }),
        ),
        new Promise<"pending">((resolve) => {
          timer = setTimeout(() => resolve("pending"), 350);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));

      if (outcome === "pending") {
        void steerRequest.catch(() => rollback());
      }
      return outcome;
    };

    let outcome = await dispatchOnce();
    // T3 Code #52877: auto-approved subagent permissions can briefly reject a mid-turn steer;
    // retry once after a short delay while still in-flight without failing the active turn.
    if (typeof outcome === "object" && TRANSIENT_STEER_RACE_RE.test(outcome.rejected)) {
      await delay(STEER_RETRY_DELAY_MS);
      outcome = await dispatchOnce();
    }

    if (typeof outcome === "object") {
      rollback();
      return false;
    }
    return true;
  }

  onCatalogUpdate(listener: (models: CatalogModelEntry[]) => void): () => void {
    this.#catalogListeners.add(listener);
    return () => this.#catalogListeners.delete(listener);
  }

  setCachedCatalog(models: readonly CatalogModelEntry[]): void {
    this.#catalog = [...models];
  }

  /**
   * Probes available models from `agy acp` via a lightweight `session/new` + `session/close`
   * without sending any prompt.
   */
  async discoverModels(): Promise<CatalogModelEntry[]> {
    if (this.#discoveryPromise) return this.#discoveryPromise;
    this.#discoveryPromise = (async () => {
      clearTimeout(this.#idleTimer);
      this.#activeTurns++;
      try {
        const client = await this.#ensureClient();
        const session = await this.#openRawSession(client, os.homedir(), []);
        await client.request("session/close", { sessionId: session.sessionId }).catch(() => {});
        const models = parseModelCatalog(session, { geminiOnly: this.config.geminiOnly });
        if (models.length > 0) this.#publishCatalog(models);
        return models;
      } finally {
        this.#activeTurns--;
        this.#armIdleShutdown();
        this.#discoveryPromise = undefined;
      }
    })();
    return this.#discoveryPromise;
  }

  /**
   * Runs a full native-agent Antigravity turn for the `Gemini Agent` provider in `/models`.
   * Streams reasoning, text, and `providerExecuted: true` native tool calls so OpenCode
   * renders Antigravity's work without wrapping it in an external agent loop.
   */
  async runProviderTurn(request: ProviderTurnRequest): Promise<void> {
    // Strictly refuse raw side-inference proxying (ToS §6(b) compliance).
    if (request.kind && request.kind !== "primary") {
      throw new Error(
        `Gemini Agent does not proxy auxiliary "${request.kind}" requests to Antigravity (ToS §6 compliance). Select a standard model or OpenCode's built-in Google AI Ultra provider for auxiliary tasks.`,
      );
    }

    const sessionKey = request.sessionID ?? `ephemeral-${Date.now()}`;
    const directory = request.directory || os.homedir();
    const messages = extractConversationMessages(request.prompt);
    const stream = createStreamEmitter(request.emit);

    clearTimeout(this.#idleTimer);
    this.#activeTurns++;

    try {
      const { result, usedTokens, alreadySteered } = await this.#withSessionLock(
        sessionKey,
        async () => {
          const existing = this.#sessions.get(sessionKey);
          const latest = latestUserBlocks(messages);
          const singleText = extractSingleTextBlock(latest);
          if (singleText && existing?.steeredTexts?.delete(normalizeSteerKey(singleText))) {
            return {
              result: { stopReason: "end_turn" },
              usedTokens: existing.usedTokens,
              alreadySteered: true,
            };
          }

          const client = await this.#ensureClient(directory);
          const { state, isFresh } = await this.#acquireSession(client, sessionKey, directory);
          await this.#applySessionConfig(client, state, {
            model: request.model,
            thoughtLevel: request.thoughtLevel,
            mode: this.activeMode,
          });

          const blocks = isFresh ? buildFreshSessionBlocks(messages) : latest;
          const turnResult = await this.#executeAcpTurn({
            client,
            state,
            blocks,
            openCodeSessionID: request.sessionID,
            agent: request.agent,
            modelId: request.model,
            signal: request.signal,
            onText: (delta) => stream.text(delta),
            onReasoning: (delta) => stream.reasoning(delta),
            onToolCall: (tool) => stream.nativeTool(tool),
          });
          return { result: turnResult, usedTokens: state.usedTokens, alreadySteered: false };
        },
      );

      if (alreadySteered) {
        stream.text("Delivered mid-turn above.");
      } else if (result.quotaNotice) {
        stream.text(`\n\n${result.quotaNotice}`);
      }

      const stopReason = result.stopReason;
      stream.finish(
        {
          unified:
            stopReason === "max_tokens"
              ? "length"
              : stopReason === "refusal"
                ? "content-filter"
                : "stop",
          raw: stopReason ?? "end_turn",
        },
        buildUsageReport(usedTokens, result.usageTotals),
      );
    } catch (error) {
      const enriched = await this.#enrichError(error, request.model);
      throw enriched;
    } finally {
      this.#activeTurns--;
      this.#armIdleShutdown();
    }
  }

  /**
   * Runs a delegated task through unmodified `agy acp` (used by the `gemini_agent` tool
   * and `/agy` slash command — explicitly permitted under ToS §6 as calling Antigravity
   * as a tool or subagent from another harness).
   */
  async runDelegatedTask(request: DelegatedTaskRequest): Promise<DelegatedTaskResult> {
    const sessionKey = request.sessionKey ?? `tool-${Date.now()}`;
    const directory = request.directory || os.homedir();

    clearTimeout(this.#idleTimer);
    this.#activeTurns++;

    try {
      let text = "";
      let reasoning = "";
      const toolsById = new Map<string, NormalizedToolCall>();

      const { result, agySessionId } = await this.#withSessionLock(sessionKey, async () => {
        const client = await this.#ensureClient(directory);
        const { state } = await this.#acquireSession(client, sessionKey, directory);
        await this.#applySessionConfig(client, state, {
          model: request.model,
          thoughtLevel: request.thoughtLevel,
          mode: request.mode ?? this.activeMode,
        });

        const turnResult = await this.#executeAcpTurn({
          client,
          state,
          blocks: [{ type: "text", text: request.prompt }],
          openCodeSessionID: request.openCodeSessionID,
          agent: request.agent,
          modelId: request.model,
          signal: request.signal,
          onText: (delta) => {
            text += delta;
          },
          onReasoning: (delta) => {
            reasoning += delta;
          },
          onToolCall: (tool) => {
            toolsById.set(tool.toolCallId, tool);
            request.onProgress?.(`${tool.name}: ${tool.status}`);
          },
        });
        return { result: turnResult, agySessionId: state.agySessionId };
      });

      return {
        text: text.trim(),
        reasoning: reasoning.trim(),
        tools: [...toolsById.values()],
        agySessionId,
        ...(result.quotaNotice ? { quotaNotice: result.quotaNotice } : {}),
      };
    } catch (error) {
      throw await this.#enrichError(error, request.model);
    } finally {
      this.#activeTurns--;
      this.#armIdleShutdown();
    }
  }

  async deleteSession(sessionKey: string): Promise<void> {
    const state = this.#sessions.get(sessionKey);
    this.#sessions.delete(sessionKey);
    this.activity.deleteSession(sessionKey);
    if (state?.live && this.#client?.running) {
      this.#client.listeners.delete(state.agySessionId);
      await this.#client
        .request("session/close", { sessionId: state.agySessionId })
        .catch(() => {});
    }
    await this.#host.storage?.remove(storageKey(sessionKey)).catch(() => {});
  }

  close(): void {
    clearTimeout(this.#idleTimer);
    clearTimeout(this.unloadingTimer);
    for (const state of this.#sessions.values()) invalidateSessionState(state);
    this.#client?.stop();
    this.#client = undefined;
    this.usage.clear();
    this.activity.clear();
  }

  async #ensureClient(cwd?: string): Promise<AcpClient> {
    if (!this.#client || !this.#client.running) {
      this.#client = this.#createClient(cwd);
    }
    const init = await this.#client.start();
    // Refresh cached models if we haven't seen any yet.
    if (init.authMethods && this.config.authMethod !== "oauth-personal") {
      const methodId = resolveAuthMethodId(this.config.authMethod, init);
      if (methodId !== "oauth-personal") {
        await this.#client.request("authenticate", { methodId }).catch(() => {});
      }
    }
    return this.#client;
  }

  async #openRawSession(
    client: AcpClient,
    cwd: string,
    mcpServers: readonly AcpMcpServer[],
  ): Promise<AcpSessionResult> {
    const init = client.initializeResult ?? (await client.start());
    const meta = buildSessionMeta(init, {
      eagerMcpServers: this.config.eagerMcpServers,
    });
    const params: Record<string, unknown> = {
      cwd,
      mcpServers,
      ...(meta ? { _meta: meta } : {}),
    };
    try {
      return await client.request<AcpSessionResult>("session/new", params);
    } catch (error) {
      if (error instanceof AcpRpcError && isAuthRequiredError(error.message, error.code)) {
        const methodId = resolveAuthMethodId(this.config.authMethod, init);
        await client.request("authenticate", { methodId });
        return await client.request<AcpSessionResult>("session/new", params);
      }
      // If an invalid/unreachable forwarded MCP server causes `session/new` to fail with -32602,
      // gracefully retry without forwarded MCP servers so chat is never blocked.
      if (mcpServers.length > 0 && error instanceof AcpRpcError && error.code === -32602) {
        return await client.request<AcpSessionResult>("session/new", {
          cwd,
          mcpServers: [],
          ...(meta ? { _meta: meta } : {}),
        });
      }
      throw error;
    }
  }

  async #acquireSession(
    client: AcpClient,
    sessionKey: string,
    directory: string,
  ): Promise<{ state: SessionState; isFresh: boolean }> {
    let state = this.#sessions.get(sessionKey);
    if (!state) {
      const saved = (await this.#host.storage
        ?.get(storageKey(sessionKey))
        .catch(() => undefined)) as { agySessionId?: string; directory?: string } | undefined;
      if (saved && typeof saved.agySessionId === "string") {
        state = {
          agySessionId: saved.agySessionId,
          trackingId: sessionKey,
          directory: saved.directory || directory,
          live: false,
        };
        this.#sessions.set(sessionKey, state);
      }
    }

    if (state?.live && state.directory === directory) {
      this.#attachSessionListener(client, state);
      return { state, isFresh: false };
    }

    const mcpServers = await this.#resolveAdditiveMcpServers();
    const init = client.initializeResult ?? (await client.start());
    const meta = buildSessionMeta(init, {
      eagerMcpServers: this.config.eagerMcpServers,
    });

    // T3 Code pattern: prefer `session/resume` so Antigravity continues natively without history replay.
    // Bounded by RESUME_TIMEOUT_MS so a wedged SQLite WAITING row (T3 Code #28354) falls back cleanly.
    if (state && !state.live) {
      try {
        const resumed = await rejectAfterTimeout(
          client.request<AcpSessionResult>("session/resume", {
            sessionId: state.agySessionId,
            cwd: directory,
            mcpServers,
            ...(meta ? { _meta: meta } : {}),
          }),
          RESUME_TIMEOUT_MS,
          "session/resume timed out",
        );
        invalidateSessionState(state);
        state.directory = directory;
        state.live = true;
        state.modes = resumed.modes;
        this.#observeSessionCatalog(resumed);
        this.#attachSessionListener(client, state);
        return { state, isFresh: false };
      } catch {
        // Fall through to creating a fresh ACP session if the saved ID cannot be resumed.
        state = undefined;
      }
    }

    const created = await this.#openRawSession(client, directory, mcpServers);
    this.#observeSessionCatalog(created);
    const freshState: SessionState = {
      agySessionId: created.sessionId,
      trackingId: sessionKey,
      directory,
      live: true,
      modes: created.modes,
    };
    this.#sessions.set(sessionKey, freshState);
    this.#attachSessionListener(client, freshState);
    await this.#host.storage
      ?.set(storageKey(sessionKey), { agySessionId: created.sessionId, directory })
      .catch(() => {});

    return { state: freshState, isFresh: true };
  }

  async #resolveAdditiveMcpServers(): Promise<AcpMcpServer[]> {
    if (!this.config.forwardMcpServers || !this.#host.getForwardedMcpServers) return [];
    const candidateServers = await this.#host.getForwardedMcpServers().catch(() => []);
    if (candidateServers.length === 0) return [];
    const geminiDir = this.config.isolatedProfile
      ? resolveIsolatedProfileDir(this.config)
      : path.join(os.homedir(), ".gemini");
    const profileNames = readProfileMcpNames(geminiDir);
    return filterDuplicateMcpServers(candidateServers, profileNames);
  }

  /**
   * Applies model, thought_level, and mode using T3 Code's fixes:
   * - Always explicitly sets `model` on fresh/resumed sessions (`resendCurrentValue: true`)
   *   because `agy` can advertise a default model it hasn't bound yet.
   * - Falls back cleanly for legacy 1.3 model IDs and models without `thought_level`.
   */
  async #applySessionConfig(
    client: AcpClient,
    state: SessionState,
    desired: {
      readonly model?: string;
      readonly thoughtLevel?: string;
      readonly mode?: AntigravitySessionMode;
    },
  ): Promise<void> {
    if (desired.model) {
      const listedIds = this.#catalog.map((m) => m.id);
      const resolvedModel =
        listedIds.length === 0 || listedIds.includes(desired.model)
          ? desired.model
          : (resolveLegacyModelFamily(listedIds, desired.model) ?? desired.model);

      // T3 Code fix: always send `model` at least once per live session (`state.lastModel === undefined`).
      if (state.lastModel !== resolvedModel) {
        await client.request("session/set_config_option", {
          sessionId: state.agySessionId,
          configId: "model",
          value: resolvedModel,
        });
        state.lastModel = resolvedModel;
      }
    }

    if (desired.thoughtLevel && state.lastThought !== desired.thoughtLevel) {
      await client
        .request("session/set_config_option", {
          sessionId: state.agySessionId,
          configId: "thought_level",
          value: desired.thoughtLevel,
        })
        .then(() => {
          state.lastThought = desired.thoughtLevel;
        })
        .catch(() => {
          // Some models do not offer thinking levels; keep agy's default.
        });
    }

    if (desired.mode && state.lastMode !== desired.mode) {
      const safeMode = resolveSessionMode(desired.mode, state.modes);
      await client
        .request("session/set_mode", {
          sessionId: state.agySessionId,
          modeId: safeMode,
        })
        .then(() => {
          state.lastMode = safeMode;
        })
        .catch(() => {
          // Older runtimes or environments without sandbox may reject `auto`; keep `default`.
        });
    }
  }

  /**
   * Keeps a persistent listener attached for the lifetime of the live ACP session so
   * background subagent updates, plan edits, and usage updates arriving between parent
   * turns (T3 Code #30082) are never silently dropped.
   */
  #attachSessionListener(client: AcpClient, state: SessionState): void {
    if (client.listeners.has(state.agySessionId)) return;
    client.listeners.set(state.agySessionId, {
      onUpdate: (update: AcpSessionUpdate) => {
        if (update.sessionUpdate === "usage_update" && typeof update.used === "number") {
          state.usedTokens = update.used;
          return;
        }
        if (update.sessionUpdate === "plan" && Array.isArray(update.entries)) {
          this.activity.observePlan(state.trackingId, update.entries);
          return;
        }
        if (update.sessionUpdate === "current_mode_update") {
          const modeId = update.currentModeId ?? update.modeId;
          if (typeof modeId === "string" && modeId.trim()) {
            state.lastMode = modeId.trim();
            this.activity.observeMode(state.trackingId, state.lastMode);
          }
          return;
        }
        if (update.sessionUpdate === "config_options_update" && update.configOptions) {
          const models = parseModelCatalog(
            { configOptions: update.configOptions },
            { geminiOnly: this.config.geminiOnly },
          );
          if (models.length > 0) this.#publishCatalog(models);
          return;
        }
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && typeof content.text === "string") {
            state.activeTurn?.appendCombinedText(content.text);
            state.activeTurn?.onText(content.text);
          }
          return;
        }
        if (update.sessionUpdate === "agent_thought_chunk") {
          const content = update.content as { type?: string; text?: string } | undefined;
          if (content?.type === "text" && typeof content.text === "string") {
            state.activeTurn?.onReasoning(content.text);
          }
          return;
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const normalized = normalizeToolCallUpdate(update);
          this.activity.observeToolCall(state.trackingId, normalized, update);
          state.activeTurn?.onToolCall(normalized);
        }
      },
      onPermission: async (req: AcpPermissionRequest) => {
        state.awaitingPermission = true;
        try {
          return await this.#handlePermission(
            req,
            state.activeTurn?.openCodeSessionID,
            state.activeTurn?.agent,
          );
        } finally {
          state.awaitingPermission = false;
        }
      },
      onExit: () => {
        invalidateSessionState(state);
      },
    });
  }

  async #executeAcpTurn(input: {
    readonly client: AcpClient;
    readonly state: SessionState;
    readonly blocks: readonly AcpContentBlock[];
    readonly openCodeSessionID?: string;
    readonly agent?: string;
    readonly modelId?: string;
    readonly signal?: AbortSignal;
    readonly onText: (delta: string) => void;
    readonly onReasoning: (delta: string) => void;
    readonly onToolCall: (tool: NormalizedToolCall) => void;
  }): Promise<{
    stopReason?: string;
    usageTotals?: { outputTokens?: number; thoughtTokens?: number };
    quotaNotice?: string;
  }> {
    const { client, state } = input;
    if (input.openCodeSessionID) {
      state.trackingId = input.openCodeSessionID;
    }
    let combinedText = "";
    state.inFlight = true;
    state.awaitingPermission = false;
    state.activeTurn = {
      openCodeSessionID: input.openCodeSessionID,
      agent: input.agent,
      onText: input.onText,
      onReasoning: input.onReasoning,
      onToolCall: input.onToolCall,
      appendCombinedText: (delta) => {
        combinedText += delta;
      },
    };
    this.#attachSessionListener(client, state);

    if (state.lastMode) {
      this.activity.observeMode(state.trackingId, state.lastMode);
    }

    const promptPromise = client.request<{
      stopReason?: string;
      usage?: { outputTokens?: number; thoughtTokens?: number };
    }>("session/prompt", {
      sessionId: state.agySessionId,
      prompt: input.blocks,
    });

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      client.notify("session/cancel", { sessionId: state.agySessionId });
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      // T3 Code `cancelBehavior: "wait-for-prompt"`: let cancelled prompts settle cleanly.
      const response = await (aborted
        ? settleWithin(promptPromise, CANCEL_SETTLE_MS)
        : promptPromise);

      this.activity.observeTurnFinished(state.trackingId, combinedText);

      let quotaNotice: string | undefined;
      if (isQuotaLimitError(combinedText)) {
        quotaNotice = await this.#buildQuotaGuidance(input.modelId);
      }

      return {
        stopReason: response?.stopReason,
        usageTotals: response?.usage,
        ...(quotaNotice ? { quotaNotice } : {}),
      };
    } catch (error) {
      if (aborted) {
        await settleWithin(promptPromise, CANCEL_SETTLE_MS).catch(() => {});
      }
      throw error;
    } finally {
      state.inFlight = false;
      state.awaitingPermission = false;
      state.activeTurn = undefined;
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Bridges Antigravity's native ACP permission requests and `interaction_*` questions
   * to OpenCode's native permission & form APIs.
   */
  async #handlePermission(
    request: AcpPermissionRequest,
    openCodeSessionID?: string,
    agent?: string,
  ): Promise<string | undefined> {
    if (isUserInputPermissionRequest(request)) {
      if (openCodeSessionID && this.#host.askUserForm) {
        const chosen = await this.#host.askUserForm({
          sessionID: openCodeSessionID,
          title: request.toolCall.title?.trim() || "Antigravity Question",
          options: request.options.map((opt) => ({
            value: opt.optionId,
            label: opt.name?.trim() || opt.optionId,
          })),
        });
        if (chosen) return chosen;
      }
      return undefined;
    }

    const allowOption =
      request.options.find((opt) => opt.kind === "allow_once") ??
      request.options.find((opt) => opt.kind?.startsWith("allow"));

    if (!allowOption) return undefined;

    if (openCodeSessionID && this.#host.assertPermission) {
      const descriptor = extractPermissionDescriptor(request);
      try {
        await this.#host.assertPermission({
          sessionID: openCodeSessionID,
          agent,
          action: descriptor.action,
          resources: descriptor.resources,
          metadata: {
            provider: "gemini-agent",
            summary: descriptor.summary,
            ...(descriptor.warning ? { securityWarning: descriptor.warning } : {}),
          },
        });
        return allowOption.optionId;
      } catch {
        return undefined;
      }
    }

    // No OpenCode permission bridge available (e.g. headless call without session):
    // only allow safe read actions unless Antigravity's own permission mode approved them.
    const kind = (request.toolCall.kind ?? "").toLowerCase();
    return kind === "read" ? allowOption.optionId : undefined;
  }

  async #enrichError(error: unknown, modelId?: string): Promise<Error> {
    const baseError = error instanceof Error ? error : new Error(String(error));
    const code = error instanceof AcpRpcError ? error.code : undefined;

    if (isQuotaLimitError(baseError.message, code)) {
      const guidance = await this.#buildQuotaGuidance(modelId);
      if (guidance) {
        return new Error(`${baseError.message}\n\n${guidance}`);
      }
    }

    if (isAuthRequiredError(baseError.message, code)) {
      return new Error(
        `${baseError.message}\n\nSign in to Antigravity via OpenCode (/connect → Gemini Agent) or run \`agy acp --login\` in a terminal.`,
      );
    }

    return baseError;
  }

  async #buildQuotaGuidance(modelId?: string): Promise<string | undefined> {
    try {
      const snapshot = await this.usage.getSnapshot({ force: true });
      if (!snapshot.ok) return undefined;
      const summary = formatUsageSummary(snapshot, {
        activeModelId: modelId,
        catalog: this.#catalog,
      });
      return [
        "--- Antigravity Quota Status (`agy usage --json`) ---",
        summary,
        "Tip: You can switch to another model bucket with remaining quota, wait for the 5h/weekly reset above, or use OpenCode's built-in Google AI Ultra provider (`google-ai-plan`).",
      ].join("\n");
    } catch {
      return undefined;
    }
  }

  #observeSessionCatalog(session: AcpSessionResult): void {
    const models = parseModelCatalog(session, { geminiOnly: this.config.geminiOnly });
    if (models.length > 0) this.#publishCatalog(models);
  }

  #publishCatalog(models: CatalogModelEntry[]): void {
    if (JSON.stringify(models) === JSON.stringify(this.#catalog)) return;
    this.#catalog = models;
    for (const listener of this.#catalogListeners) {
      listener(models);
    }
  }

  #armIdleShutdown(): void {
    clearTimeout(this.#idleTimer);
    if (this.#activeTurns > 0) return;
    this.#idleTimer = setTimeout(() => {
      if (this.#activeTurns > 0) return;
      for (const state of this.#sessions.values()) invalidateSessionState(state);
      this.#client?.stop("Idle shutdown");
      this.#client = undefined;
    }, IDLE_SHUTDOWN_MS);
    this.#idleTimer.unref?.();
  }

  async #withSessionLock<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#sessionLocks.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#sessionLocks.set(sessionKey, current);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.#sessionLocks.get(sessionKey) === current) {
        this.#sessionLocks.delete(sessionKey);
      }
    }
  }
}

function invalidateSessionState(state: SessionState): void {
  state.live = false;
  state.inFlight = false;
  state.awaitingPermission = false;
  state.activeTurn = undefined;
  state.lastModel = undefined;
  state.lastThought = undefined;
  state.lastMode = undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function rejectAfterTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function normalizeSteerKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractSingleTextBlock(blocks: readonly AcpContentBlock[]): string | undefined {
  if (blocks.length !== 1) return undefined;
  const only = blocks[0];
  return only?.type === "text" ? only.text : undefined;
}

function storageKey(sessionKey: string): string {
  return `acp-session/${sessionKey}`;
}

function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function buildUsageReport(
  contextUsed?: number,
  totals?: { outputTokens?: number; thoughtTokens?: number },
): Record<string, unknown> {
  const text = totals?.outputTokens ?? 0;
  const reasoning = totals?.thoughtTokens ?? 0;
  return {
    inputTokens: {
      total: contextUsed ?? 0,
      noCache: contextUsed ?? 0,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: text + reasoning,
      text,
      reasoning,
    },
    raw: totals,
  };
}

function createStreamEmitter(write: (part: Record<string, unknown>) => void) {
  let open: { type: "text" | "reasoning"; id: string } | undefined;
  let counter = 0;
  const startedTools = new Map<string, NormalizedToolCall>();
  const finishedTools = new Set<string>();

  const closeOpen = () => {
    if (!open) return;
    write({ type: `${open.type}-end`, id: open.id });
    open = undefined;
  };

  const emitDelta = (type: "text" | "reasoning", delta: string) => {
    if (!delta) return;
    if (open?.type !== type) {
      closeOpen();
      open = { type, id: `${type}-${++counter}` };
      write({ type: `${type}-start`, id: open.id });
    }
    write({ type: `${type}-delta`, id: open.id, delta });
  };

  const isTerminalStatus = (status: string): boolean => {
    const lower = status.toLowerCase();
    return (
      lower === "completed" ||
      lower === "failed" ||
      lower === "error" ||
      lower === "cancelled" ||
      lower === "canceled"
    );
  };

  const isErrorStatus = (status: string): boolean => {
    const lower = status.toLowerCase();
    return lower === "failed" || lower === "error" || lower === "cancelled" || lower === "canceled";
  };

  return {
    text: (delta: string) => emitDelta("text", delta),
    reasoning: (delta: string) => emitDelta("reasoning", delta),
    /**
     * Emits Antigravity's native tool calls as `providerExecuted: true` so OpenCode
     * displays them without trying to hijack or re-run the tool loop itself.
     */
    nativeTool: (tool: NormalizedToolCall) => {
      if (!startedTools.has(tool.toolCallId)) {
        closeOpen();
        write({
          type: "tool-call",
          toolCallId: tool.toolCallId,
          toolName: tool.name,
          input: JSON.stringify(tool.input),
          providerExecuted: true,
        });
      }
      startedTools.set(tool.toolCallId, tool);
      if (isTerminalStatus(tool.status) && !finishedTools.has(tool.toolCallId)) {
        finishedTools.add(tool.toolCallId);
        write({
          type: "tool-result",
          toolCallId: tool.toolCallId,
          toolName: tool.name,
          result: tool.outputText,
          isError: isErrorStatus(tool.status),
          providerExecuted: true,
        });
      }
    },
    finish: (finishReason: Record<string, unknown>, usage: Record<string, unknown>) => {
      closeOpen();
      // Never leave a started tool call stuck spinning in OpenCode after turn completion.
      for (const [toolCallId, tool] of startedTools.entries()) {
        if (finishedTools.has(toolCallId)) continue;
        finishedTools.add(toolCallId);
        write({
          type: "tool-result",
          toolCallId,
          toolName: tool.name,
          result: tool.outputText || "Completed",
          isError: isErrorStatus(tool.status),
          providerExecuted: true,
        });
      }
      write({ type: "finish", finishReason, usage });
    },
  };
}
