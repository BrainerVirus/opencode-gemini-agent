import { fileURLToPath } from "node:url";
import { Model, Plugin } from "@opencode/plugin";
import { ACTIVITY_RPC } from "./activity.js";
import {
  AGENT_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  loadPluginConfig,
  PLUGIN_ID,
  PROVIDER_ID,
  PROVIDER_NAME,
  RUNTIME_SYMBOL,
  SESSION_HEADER,
} from "./config.js";
import { deriveLocalTitle } from "./history.js";
import { isGeminiModelId } from "./protocol.js";
import { GeminiAgentRuntime, type HostBridge, RUNTIME_ABI } from "./sessions.js";
import type {
  AcpMcpServer,
  AntigravitySessionMode,
  CatalogModelEntry,
  PluginConfig,
} from "./types.js";
import { formatUsageSummary, USAGE_RPC } from "./usage.js";
import { getPluginVersion } from "./version.js";

const PLUGIN_VERSION = getPluginVersion();
const CATALOG_STORAGE_KEY = "catalog/v1";
const MODEL_PACKAGE = `aisdk:${new URL("./model.js", import.meta.url).href}`;
const LOGIN_SCRIPT = fileURLToPath(new URL("./login.js", import.meta.url));
const CONTEXT_LIMIT_FALLBACK = 1_048_576;
const UNLOAD_GRACE_MS = 30_000;

function loginCommand(
  runtime = process.execPath,
  platform = process.platform,
  isBun = Boolean(process.versions.bun),
): string[] {
  if (!isBun) return [runtime, LOGIN_SCRIPT];
  if (platform !== "win32") return ["/usr/bin/env", "BUN_BE_BUN=1", runtime, LOGIN_SCRIPT];
  const quote = (arg: string) => `'${arg.replaceAll("'", "''")}'`;
  const script = `$env:BUN_BE_BUN = '1'\n& ${quote(runtime)} ${quote(LOGIN_SCRIPT)}\nexit $LASTEXITCODE`;
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

function toOpenCodeModel(entry: CatalogModelEntry, config: PluginConfig): Record<string, unknown> {
  const defaults = Model.Info.default(PROVIDER_ID, Model.ID.make(entry.id));
  const levels =
    entry.thoughtLevels.length > 0 ? entry.thoughtLevels : ["low", "medium", "high", "xhigh"];
  return {
    ...defaults,
    name: entry.name,
    limit: { context: CONTEXT_LIMIT_FALLBACK, output: 0 },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    settings: config.geminiOnly ? { geminiOnly: true } : {},
    variants: levels.map((level) => ({
      id: Model.VariantID.make(level),
      settings: {
        thoughtLevel: level,
        ...(config.geminiOnly ? { geminiOnly: true } : {}),
      },
    })),
    cost: [],
  };
}

function buildHostBridge(ctx: any): HostBridge {
  return {
    storage: ctx.storage,
    assertPermission:
      typeof ctx.permission?.assert === "function"
        ? async (input) => {
            const payload: Record<string, unknown> = {
              sessionID: input.sessionID,
              action: input.action,
              resources: [...input.resources],
              ...(input.agent ? { agent: input.agent } : {}),
              ...(input.metadata ? { metadata: input.metadata } : {}),
            };
            try {
              await ctx.permission.assert(payload);
            } catch (error) {
              // If OpenCode rejected optional extra fields (agent/metadata) with a schema/type
              // error rather than an actual permission denial, retry with the minimal payload.
              if (isSchemaOrValidationError(error)) {
                await ctx.permission.assert({
                  sessionID: input.sessionID,
                  action: input.action,
                  resources: [...input.resources],
                });
                return;
              }
              throw error;
            }
          }
        : undefined,
    askUserForm:
      typeof ctx.session?.form?.create === "function"
        ? async (input) => {
            try {
              const form = await ctx.session.form.create({
                sessionID: input.sessionID,
                title: input.title,
                fields: [
                  {
                    key: "choice",
                    type: "select",
                    required: true,
                    options: input.options.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                    })),
                  },
                ],
              });
              const formID = form?.id ?? form?.data?.id;
              if (!formID) return undefined;
              // Poll lightly until settled or cancelled (bounded to 5 minutes).
              const deadline = Date.now() + 5 * 60_000;
              while (Date.now() < deadline) {
                const detail = await ctx.session.form.get({
                  sessionID: input.sessionID,
                  formID,
                });
                const state = detail?.data ?? detail;
                if (state?.status === "answered") {
                  const answer = state?.answer?.choice;
                  return typeof answer === "string" ? answer : undefined;
                }
                if (state?.status === "cancelled" || state?.status === "expired") {
                  return undefined;
                }
                await new Promise((r) => setTimeout(r, 400));
              }
              return undefined;
            } catch {
              return undefined;
            }
          }
        : undefined,
    getForwardedMcpServers:
      typeof ctx.mcp?.list === "function"
        ? async () => {
            try {
              const listed = await ctx.mcp.list();
              const servers = Array.isArray(listed?.data)
                ? listed.data
                : Array.isArray(listed)
                  ? listed
                  : [];
              const mapped: AcpMcpServer[] = [];
              for (const server of servers) {
                if (!server || server.disabled) continue;
                const name = typeof server.name === "string" ? server.name : server.id;
                if (!name) continue;
                if (
                  server.type === "local" &&
                  Array.isArray(server.command) &&
                  server.command.length > 0
                ) {
                  const [cmd, ...args] = server.command as string[];
                  if (!cmd) continue;
                  const envEntries =
                    server.environment && typeof server.environment === "object"
                      ? Object.entries(server.environment as Record<string, string>).map(
                          ([k, v]) => ({ name: k, value: String(v) }),
                        )
                      : undefined;
                  mapped.push({
                    name,
                    command: cmd,
                    args,
                    ...(envEntries && envEntries.length > 0 ? { env: envEntries } : {}),
                  });
                } else if (server.type === "remote" && typeof server.url === "string") {
                  mapped.push({
                    name,
                    type: "http",
                    url: server.url,
                  });
                }
              }
              return mapped;
            } catch {
              return [];
            }
          }
        : undefined,
  };
}

function isSchemaOrValidationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { name?: unknown; _tag?: unknown; message?: unknown };
  const label = `${String(rec.name ?? "")} ${String(rec._tag ?? "")} ${String(rec.message ?? "")}`;
  return /validation|schema|zod|unrecognized|unknown key|invalid_type|typeerror/i.test(label);
}

function extractPromptEventText(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        return extractPromptEventText(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (!raw || typeof raw !== "object") return "";
  const rec = raw as Record<string, unknown>;
  for (const key of ["text", "content", "message"]) {
    if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
  }
  if (rec.payload !== undefined) {
    const nested = extractPromptEventText(rec.payload);
    if (nested) return nested;
  }
  if (Array.isArray(rec.parts)) {
    const texts: string[] = [];
    for (const part of rec.parts) {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
          texts.push(p.text.trim());
        }
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  return "";
}

async function readPendingSteerText(
  inboxApi: { list: (input: { sessionID: string }) => Promise<any> },
  sessionID: string,
  inboxID?: string,
): Promise<string> {
  try {
    const listed = await inboxApi.list({ sessionID });
    const items: any[] = Array.isArray(listed?.data)
      ? listed.data
      : Array.isArray(listed)
        ? listed
        : [];
    const target = inboxID
      ? items.find((item) => item?.id === inboxID || item?.inboxID === inboxID)
      : [...items].reverse().find((item) => item?.delivery !== "queue");
    if (!target) return "";
    return extractPromptEventText(target.payload ?? target.prompt ?? target.data ?? target);
  } catch {
    return "";
  }
}

function getOrCreateRuntime(ctx: any, config: PluginConfig): GeminiAgentRuntime {
  const globalStore = globalThis as Record<symbol, GeminiAgentRuntime | undefined>;
  let runtime = globalStore[RUNTIME_SYMBOL];
  // Never reuse a stale runtime instance left on globalThis by an older plugin version
  // across hot reloads inside a long-running OpenCode background server.
  if (
    !runtime ||
    runtime.abiVersion !== RUNTIME_ABI ||
    typeof runtime.setHost !== "function" ||
    typeof runtime.steerActiveSession !== "function"
  ) {
    if (runtime && !runtime.busy && typeof runtime.close === "function") {
      try {
        runtime.close();
      } catch {
        // Ignore stale instance shutdown errors.
      }
    }
    runtime = new GeminiAgentRuntime({
      config,
      version: PLUGIN_VERSION,
      host: buildHostBridge(ctx),
    });
    globalStore[RUNTIME_SYMBOL] = runtime;
  } else {
    runtime.config = config;
    runtime.setHost(buildHostBridge(ctx));
  }
  clearTimeout(runtime.unloadingTimer);
  runtime.owners++;
  return runtime;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const config = loadPluginConfig(ctx.options);
    const runtime = getOrCreateRuntime(ctx, config);

    const saved = (await ctx.storage?.get(CATALOG_STORAGE_KEY).catch(() => undefined)) as
      | CatalogModelEntry[]
      | undefined;
    let catalog: CatalogModelEntry[] = Array.isArray(saved)
      ? saved.filter((m) => !config.geminiOnly || isGeminiModelId(m.id))
      : [];
    if (catalog.length > 0) {
      runtime.setCachedCatalog(catalog);
    }

    const unsubscribeCatalog = runtime.onCatalogUpdate((next) => {
      catalog = next;
      void ctx.storage?.set(CATALOG_STORAGE_KEY, next).catch(() => {});
      void ctx.provider?.reload?.().catch(() => {});
    });

    // 1. Register integration (Sign in with Google via unmodified `agy acp`)
    await ctx.integration.transform((editor: any) => {
      editor.update(PROVIDER_ID, (integration: any) => {
        integration.name = PROVIDER_NAME;
      });
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: "agy-login",
          type: "command",
          label: "Sign in with Google (agy)",
          command: loginCommand(),
        },
      });
    });

    // 2. Register `Gemini Agent` provider in `/models` (unless disabled for tool-only mode)
    if (config.enableProvider) {
      await ctx.provider.transform((editor: any) => {
        editor.add({
          info: {
            id: PROVIDER_ID,
            name: PROVIDER_NAME,
            // Activate immediately once `agy acp` discovers signed-in models;
            // keep `integrationID` absent on `enabled` so an existing local `agy` login works out of the box.
            activation: catalog.length > 0 ? "enabled" : "auto",
            package: MODEL_PACKAGE,
          },
          models: catalog.map((entry) => toOpenCodeModel(entry, config)),
        });
      });

      // Stamp session metadata for primary requests.
      const providerScope = { providerID: PROVIDER_ID };
      await ctx.session.hook(
        "model.request",
        async (event: any) => {
          event.headers[KIND_HEADER] = event.kind;
          event.headers[SESSION_HEADER] = event.sessionID;
          if (event.agent) event.headers[AGENT_HEADER] = event.agent;
          const session = await ctx.session
            .get({ sessionID: event.sessionID })
            .catch(() => undefined);
          const info = session?.data ?? session;
          event.headers[DIRECTORY_HEADER] =
            info?.location?.directory ?? info?.directory ?? ctx.location.directory;
        },
        providerScope,
      );

      // Generate session titles locally so OpenCode never proxies title inference to `agy`.
      await ctx.session.hook(
        "title",
        (event: any) => {
          event.result = deriveLocalTitle(event.messages ?? []);
        },
        providerScope,
      );

      // Never replay an Antigravity turn on retry (prevents duplicate tool execution & 429 loops).
      await ctx.session.hook(
        "retry",
        (event: any) => {
          event.decision = { retry: false };
        },
        providerScope,
      );

      // Forward mid-turn steering messages immediately into running `agy acp` sessions.
      await ctx.session
        .hook("prompt", (event: any) => {
          const sessionID = typeof event?.sessionID === "string" ? event.sessionID : "";
          const delivery = typeof event?.delivery === "string" ? event.delivery : "steer";
          if (!sessionID || delivery === "queue" || !runtime.isSessionInFlight(sessionID)) return;
          const text = extractPromptEventText(event?.prompt);
          if (!text) return;
          void runtime.steerActiveSession(sessionID, { text }).catch(() => {});
        })
        .catch(() => {});
    }

    // 3. Register OpenCode usage RPC (`provider-usage.gemini-agent`) & live activity RPC (`gemini-agent-activity`)
    let unsubscribeActivity: (() => void) | undefined;
    if (typeof ctx.rpc?.register === "function") {
      await ctx.rpc.register(USAGE_RPC, {
        read: (input: { modelId?: string } | undefined, call: { signal?: AbortSignal }) =>
          runtime.usage.readRpc({
            modelId: input?.modelId,
            catalog,
            signal: call?.signal,
          }),
      });

      const activityReg = await ctx.rpc.register(ACTIVITY_RPC, {
        read: async (input: { sessionId?: string } | undefined) =>
          runtime.activity.read(input?.sessionId),
      });

      if (typeof activityReg?.events?.emit === "function") {
        unsubscribeActivity = runtime.activity.subscribe((event) => {
          void Promise.resolve(activityReg.events.emit("updated", event)).catch(() => {});
        });
      }
    }

    // 4. Register `gemini_agent` delegation tool + `gemini_agent_usage` tool + `/agy*` commands
    if (config.enableTool && typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor: any) => {
        editor.add({
          name: "gemini_agent",
          description:
            "Delegate a coding task to Google's unmodified Antigravity agent (`agy acp`). Antigravity executes the task end-to-end with its own built-in tools and returns the result.",
          input: {
            type: "object",
            properties: {
              prompt: {
                type: "string",
                description: "The task or question for the Antigravity agent to execute.",
              },
              model: {
                type: "string",
                description: "Optional Antigravity model ID (defaults to your account's default).",
              },
              thoughtLevel: {
                type: "string",
                description: "Optional thinking level (e.g. low, medium, high, xhigh).",
              },
              mode: {
                type: "string",
                enum: ["default", "accept-edits", "auto", "plan"],
                description: "Optional Antigravity ACP permission/planning mode.",
              },
              continueSession: {
                type: "boolean",
                description:
                  "Reuse the Antigravity ACP session bound to this OpenCode session (default true).",
              },
            },
            required: ["prompt"],
            additionalProperties: false,
          },
          execute: async (input: Record<string, unknown>, toolCtx: any) => {
            const prompt = String(input.prompt ?? "").trim();
            if (!prompt) {
              return { content: "A non-empty prompt is required for gemini_agent." };
            }
            const continueSession = input.continueSession !== false;
            const sessionKey = continueSession
              ? `tool:${toolCtx.sessionID}`
              : `tool:${toolCtx.sessionID}:${Date.now()}`;
            const session = await ctx.session
              .get({ sessionID: toolCtx.sessionID })
              .catch(() => undefined);
            const info = session?.data ?? session;
            const directory =
              info?.location?.directory ?? info?.directory ?? ctx.location.directory;

            const result = await runtime.runDelegatedTask({
              prompt,
              sessionKey,
              openCodeSessionID: toolCtx.sessionID,
              agent: toolCtx.agent,
              directory,
              model: typeof input.model === "string" ? input.model : undefined,
              thoughtLevel: typeof input.thoughtLevel === "string" ? input.thoughtLevel : undefined,
              mode:
                typeof input.mode === "string" ? (input.mode as AntigravitySessionMode) : undefined,
              signal: toolCtx.signal,
              onProgress: (status) => {
                void toolCtx.progress?.({ status });
              },
            });

            const sections: string[] = [];
            if (result.text) sections.push(result.text);
            if (result.tools.length > 0) {
              const summaryLines = result.tools.map(
                (t) =>
                  `- ${t.name} (${t.status})${t.targetPath ? `: ${t.targetPath}` : t.command ? `: ${t.command}` : ""}`,
              );
              sections.push(`**Antigravity actions:**\n${summaryLines.join("\n")}`);
            }
            if (result.quotaNotice) sections.push(result.quotaNotice);

            return {
              content: sections.join("\n\n") || "(Antigravity completed with no text output.)",
            };
          },
        });

        editor.add({
          name: "gemini_agent_usage",
          description:
            "Check remaining Google Antigravity 5-hour and weekly quota limits (`agy usage --json`) across Gemini and third-party model groups to decide how to continue work.",
          input: {
            type: "object",
            properties: {
              forceRefresh: {
                type: "boolean",
                description: "Bypass the 60-second cache and query `agy usage --json` now.",
              },
            },
            additionalProperties: false,
          },
          execute: async (input: Record<string, unknown>, toolCtx: any) => {
            const snapshot = await runtime.usage.getSnapshot({
              force: input.forceRefresh === true,
              signal: toolCtx.signal,
            });
            return {
              content: formatUsageSummary(snapshot, { catalog }),
            };
          },
        });
      });
    }

    // 5. Register slash commands: /agy, /agy-usage, /agy-mode
    if (config.enableTool && typeof ctx.command?.transform === "function") {
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-usage",
          description: "Show remaining Antigravity 5-hour and weekly quota (`agy usage --json`)",
          execute: async ({ sessionID }: { sessionID: string }) => {
            const snapshot = await runtime.usage.getSnapshot({ force: true });
            const summary = formatUsageSummary(snapshot, { catalog });
            await ctx.session.synthetic({
              sessionID,
              text: `**Gemini Agent (Antigravity) Quota:**\n${summary}`,
            });
          },
        });

        editor.add({
          name: "agy-mode",
          description: "Set Antigravity ACP mode: default | accept-edits | auto | plan",
          execute: async ({
            sessionID,
            prompt,
          }: {
            sessionID: string;
            prompt: { text?: string };
          }) => {
            const requested = (prompt?.text ?? "").trim() as AntigravitySessionMode;
            const valid: AntigravitySessionMode[] = ["default", "accept-edits", "auto", "plan"];
            if (!valid.includes(requested)) {
              await ctx.session.synthetic({
                sessionID,
                text: `Current Gemini Agent mode: \`${runtime.activeMode}\`. Usage: \`/agy-mode <default|accept-edits|auto|plan>\``,
              });
              return;
            }
            runtime.setMode(requested);
            await ctx.session.synthetic({
              sessionID,
              text: `Gemini Agent ACP mode set to \`${requested}\` (applies on next turn).`,
            });
          },
        });

        editor.add({
          name: "agy",
          description: "Send a prompt directly to the unmodified Antigravity agent (`agy acp`)",
          execute: async ({
            sessionID,
            prompt,
          }: {
            sessionID: string;
            prompt: { text?: string };
          }) => {
            const text = (prompt?.text ?? "").trim();
            if (!text) {
              await ctx.session.synthetic({
                sessionID,
                text: "Usage: `/agy <task or prompt for Antigravity>`",
              });
              return;
            }
            const session = await ctx.session.get({ sessionID }).catch(() => undefined);
            const info = session?.data ?? session;
            const directory =
              info?.location?.directory ?? info?.directory ?? ctx.location.directory;
            const result = await runtime.runDelegatedTask({
              prompt: text,
              sessionKey: `cmd:${sessionID}`,
              openCodeSessionID: sessionID,
              directory,
            });
            const body = [result.text, result.quotaNotice].filter(Boolean).join("\n\n");
            await ctx.session.synthetic({
              sessionID,
              text: body || "(Antigravity completed with no text output.)",
            });
          },
        });

        editor.add({
          name: "steer",
          description: "Send a mid-turn steering note into an active Gemini Agent turn",
          execute: async ({
            sessionID,
            prompt,
          }: {
            sessionID: string;
            prompt: { text?: string };
          }) => {
            const text = (prompt?.text ?? "").trim();
            if (!text) {
              await ctx.session.synthetic({
                sessionID,
                text: "Usage: `/steer <mid-turn guidance for active Gemini Agent turn>`",
              });
              return;
            }
            const steered = await runtime.steerActiveSession(sessionID, { text });
            await ctx.session.synthetic({
              sessionID,
              text: steered
                ? "Sent steering message to the active Antigravity turn."
                : "No active Antigravity turn is currently running in this session (or it is awaiting input).",
            });
          },
        });
      });
    }

    // 6. Subscribe to OpenCode lifecycle & inbox events
    const abortEvents = new AbortController();
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        const stream = ctx.event.subscribe({
          types: [
            "session.deleted",
            "credential.updated",
            "credential.switched",
            "session.inbox.enqueued",
            "session.inbox.delivery.changed",
            "session.inbox.updated",
          ],
          signal: abortEvents.signal,
        });
        for await (const event of stream) {
          if (event.type === "session.deleted") {
            const id = event.data?.sessionID;
            if (typeof id === "string") {
              await runtime.deleteSession(id);
              await runtime.deleteSession(`tool:${id}`);
              await runtime.deleteSession(`cmd:${id}`);
            }
          } else if (
            event.type === "session.inbox.enqueued" ||
            event.type === "session.inbox.delivery.changed" ||
            event.type === "session.inbox.updated"
          ) {
            const data = event.data ?? event.properties ?? {};
            const sessionID =
              typeof data.sessionID === "string"
                ? data.sessionID
                : typeof data.session_id === "string"
                  ? data.session_id
                  : "";
            const delivery = typeof data.delivery === "string" ? data.delivery : "steer";
            if (!sessionID || delivery !== "steer" || !runtime.isSessionInFlight(sessionID)) {
              continue;
            }
            const inboxID =
              typeof data.inboxID === "string"
                ? data.inboxID
                : typeof data.id === "string"
                  ? data.id
                  : undefined;
            let text = extractPromptEventText(data.payload ?? data.prompt ?? data);
            if (!text && typeof ctx.session?.inbox?.list === "function") {
              text = await readPendingSteerText(ctx.session.inbox, sessionID, inboxID);
            }
            if (text) {
              void runtime.steerActiveSession(sessionID, { text, inboxID }).catch(() => {});
            }
          } else if (
            (event.type === "credential.updated" || event.type === "credential.switched") &&
            event.data?.integrationID === PROVIDER_ID
          ) {
            runtime.usage.clear();
            void runtime.discoverModels().catch(() => {});
          }
        }
      })().catch(() => {});
    }

    // Non-blocking startup discovery & background usage warm-up (T3 Code pattern: never block setup).
    if (catalog.length === 0) {
      void runtime.discoverModels().catch(() => {});
    }
    void runtime.usage.getSnapshot().catch(() => {});

    return async () => {
      unsubscribeCatalog();
      unsubscribeActivity?.();
      abortEvents.abort();
      if (--runtime.owners > 0) return;
      runtime.unloadingTimer = setTimeout(() => {
        if (runtime.owners > 0 || runtime.busy) return;
        runtime.close();
        const globalStore = globalThis as Record<symbol, GeminiAgentRuntime | undefined>;
        if (globalStore[RUNTIME_SYMBOL] === runtime) {
          delete globalStore[RUNTIME_SYMBOL];
        }
      }, UNLOAD_GRACE_MS);
      runtime.unloadingTimer.unref?.();
    };
  },
});
