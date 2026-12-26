import { describe, expect, test } from "bun:test";
import type { AcpClient, AcpSessionListener } from "../src/acp-client.js";
import { AcpRpcError } from "../src/acp-client.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { GeminiAgentRuntime } from "../src/sessions.js";
import { UsageReader } from "../src/usage.js";

function createFakeAcpClient(
  options: {
    onPrompt?: (
      params: Record<string, unknown>,
      listener: AcpSessionListener | undefined,
    ) => Promise<Record<string, unknown>>;
  } = {},
) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const listeners = new Map<string, AcpSessionListener>();
  const fake = {
    running: true,
    listeners,
    initializeResult: {
      agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
      authMethods: [{ id: "oauth-personal" }],
    },
    async start() {
      return this.initializeResult;
    },
    async request(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
      if (method === "session/new") {
        return {
          sessionId: "agy-sess-1",
          configOptions: [
            {
              id: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
              ],
            },
          ],
        };
      }
      if (method === "session/resume") {
        return { sessionId: String(params?.sessionId ?? "agy-sess-1") };
      }
      if (method === "session/prompt") {
        const sid = String(params?.sessionId ?? "");
        const listener = listeners.get(sid);
        if (options.onPrompt) return options.onPrompt(params ?? {}, listener);
        listener?.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "bun test" },
        });
        listener?.onUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          kind: "execute",
          status: "completed",
          rawInput: { CommandLine: "bun test" },
          rawOutput: { combinedOutput: "All passed", exitCode: 0 },
        });
        listener?.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done!" },
        });
        return { stopReason: "end_turn", usage: { outputTokens: 12, thoughtTokens: 4 } };
      }
      return {};
    },
    notify(method: string, params?: Record<string, unknown>) {
      calls.push({ method, params });
    },
    stop() {
      this.running = false;
    },
  };
  return { fake: fake as unknown as AcpClient, calls };
}

describe("GeminiAgentRuntime ToS compliance & T3 Code behaviors", () => {
  test("refuses raw auxiliary inference requests (title, compaction, generate)", async () => {
    const { fake } = createFakeAcpClient();
    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "0.1.0",
      createClient: () => fake,
    });

    await expect(
      runtime.runProviderTurn({
        kind: "compaction",
        model: "gemini-4-neon",
        prompt: [{ role: "user", content: "Summarize" }],
        emit: () => {},
      }),
    ).rejects.toThrow(/ToS §6/);
  });

  test("never injects tool-disabling prompts, emits native tools as providerExecuted, and always binds model", async () => {
    const { fake, calls } = createFakeAcpClient();
    const emitted: Array<Record<string, unknown>> = [];
    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "0.1.0",
      createClient: () => fake,
    });

    await runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-1",
      directory: "/tmp/project",
      model: "gemini-4-neon",
      thoughtLevel: "high",
      prompt: [
        { role: "system", content: "OpenCode system prompt that must NOT be forced onto agy" },
        { role: "user", content: "Run tests" },
      ],
      emit: (part) => emitted.push(part),
    });

    const newCall = calls.find((c) => c.method === "session/new");
    expect(newCall).toBeDefined();
    // Never sends a systemPrompt.append forbidding built-in tools!
    expect(newCall?.params?._meta).toBeUndefined();

    // T3 Code resendCurrentValue fix: model is explicitly bound even when matching default.
    expect(
      calls.some(
        (c) =>
          c.method === "session/set_config_option" &&
          c.params?.configId === "model" &&
          c.params?.value === "gemini-4-neon",
      ),
    ).toBe(true);

    // Native tool calls are emitted with providerExecuted: true so OpenCode does not hijack the loop.
    const toolCallPart = emitted.find((p) => p.type === "tool-call");
    const toolResultPart = emitted.find((p) => p.type === "tool-result");
    expect(toolCallPart?.providerExecuted).toBe(true);
    expect(toolResultPart?.providerExecuted).toBe(true);

    const textDeltas = emitted
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    expect(textDeltas).toBe("Done!");
  });

  test("enriches 429 quota errors with 5h and weekly remaining usage so user/OpenCode can decide next steps", async () => {
    const { fake } = createFakeAcpClient({
      onPrompt: async () => {
        throw new AcpRpcError({
          code: 429,
          message: "RESOURCE_EXHAUSTED: Five hour limit reached",
        });
      },
    });
    const usage = new UsageReader({
      fetch: async () => ({
        configured: true,
        ok: true,
        groups: [
          {
            name: "Gemini Models",
            description: "Models: Gemini 4 Neon",
            buckets: [
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0,
                reset_time: "2026-12-26T17:30:00Z",
              },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75 },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models: Claude Opus 5.5",
            buckets: [
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            ],
          },
        ],
      }),
      now: () => Date.parse("2026-12-26T15:00:00Z"),
    });

    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "0.1.0",
      createClient: () => fake,
      usage,
    });

    let caughtMessage = "";
    try {
      await runtime.runProviderTurn({
        kind: "primary",
        sessionID: "oc-quota",
        model: "gemini-4-neon",
        prompt: [{ role: "user", content: "Hello" }],
        emit: () => {},
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }

    expect(caughtMessage).toContain("RESOURCE_EXHAUSTED");
    expect(caughtMessage).toContain("Antigravity Quota Status");
    expect(caughtMessage).toContain("Gemini Models [active]");
    expect(caughtMessage).toContain("5h: 0% left");
    expect(caughtMessage).toContain("weekly: 75% left");
    expect(caughtMessage).toContain("Claude and GPT models: 5h: 100% left");
  });

  test("bridges ACP permission requests to OpenCode's permission.assert", async () => {
    let assertedAction = "";
    let assertedResources: readonly string[] = [];
    const { fake } = createFakeAcpClient({
      onPrompt: async (_params, listener) => {
        const optionId = await listener?.onPermission({
          sessionId: "agy-sess-1",
          toolCall: {
            toolCallId: "perm-1",
            kind: "edit",
            title: "Edit src/app.ts",
            locations: [{ path: "/repo/src/app.ts" }],
          },
          options: [
            { optionId: "allow_1", kind: "allow_once", name: "Allow once" },
            { optionId: "deny_1", kind: "reject_once", name: "Deny" },
          ],
        });
        expect(optionId).toBe("allow_1");
        return { stopReason: "end_turn" };
      },
    });

    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "0.1.0",
      createClient: () => fake,
      host: {
        assertPermission: async (input) => {
          assertedAction = input.action;
          assertedResources = input.resources;
        },
      },
    });

    await runtime.runDelegatedTask({
      prompt: "Update app.ts",
      openCodeSessionID: "oc-perm",
      directory: "/repo",
    });

    expect(assertedAction).toBe("edit");
    expect(assertedResources).toEqual(["/repo/src/app.ts"]);
  });

  test("defaults to mode=auto, respects availableModes, and re-applies model/mode after ACP restart", async () => {
    const clients: Array<{
      calls: Array<{ method: string; params?: Record<string, unknown> }>;
      fake: AcpClient;
    }> = [];
    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "1.0.1",
      createClient: () => {
        const entry = createFakeAcpClient();
        clients.push(entry);
        return entry.fake;
      },
    });

    await runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-restart",
      directory: "/tmp/project",
      model: "gemini-4-neon",
      thoughtLevel: "high",
      prompt: [{ role: "user", content: "First turn" }],
      emit: () => {},
    });

    expect(
      clients[0]?.calls.some((c) => c.method === "session/set_mode" && c.params?.modeId === "auto"),
    ).toBe(true);

    // Simulate idle shutdown / ACP process restart
    runtime.close();

    await runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-restart",
      directory: "/tmp/project",
      model: "gemini-4-neon",
      thoughtLevel: "high",
      prompt: [{ role: "user", content: "Second turn after restart" }],
      emit: () => {},
    });

    expect(clients.length).toBe(2);
    expect(clients[1]?.calls.some((c) => c.method === "session/resume")).toBe(true);
    expect(
      clients[1]?.calls.some(
        (c) =>
          c.method === "session/set_config_option" &&
          c.params?.configId === "model" &&
          c.params?.value === "gemini-4-neon",
      ),
    ).toBe(true);
    expect(
      clients[1]?.calls.some((c) => c.method === "session/set_mode" && c.params?.modeId === "auto"),
    ).toBe(true);
  });

  test("serializes concurrent turns on the same session without clobbering listeners", async () => {
    const order: string[] = [];
    let callCount = 0;
    const { fake } = createFakeAcpClient({
      onPrompt: async (_params, listener) => {
        const num = ++callCount;
        order.push(`start-${num}`);
        await new Promise((r) => setTimeout(r, num === 1 ? 30 : 5));
        listener?.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply-${num}` },
        });
        order.push(`end-${num}`);
        return { stopReason: "end_turn" };
      },
    });

    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "1.0.1",
      createClient: () => fake,
    });

    const [r1, r2] = await Promise.all([
      runtime.runDelegatedTask({ prompt: "one", sessionKey: "same-sess", directory: "/tmp" }),
      runtime.runDelegatedTask({ prompt: "two", sessionKey: "same-sess", directory: "/tmp" }),
    ]);

    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
    expect(r1.text).toBe("reply-1");
    expect(r2.text).toBe("reply-2");
  });

  test("flushes unfinished/cancelled tool calls on finish and records plan + subagent activity", async () => {
    const { fake } = createFakeAcpClient({
      onPrompt: async (_params, listener) => {
        listener?.onUpdate({
          sessionUpdate: "plan",
          entries: [{ content: "Check security", status: "in_progress" }],
        });
        listener?.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "tc-open",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "bun test" },
        });
        listener?.onUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-cancel",
          kind: "execute",
          status: "cancelled",
          rawInput: { CommandLine: "sleep 10" },
        });
        return { stopReason: "end_turn" };
      },
    });

    const emitted: Array<Record<string, unknown>> = [];
    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "1.1.0",
      createClient: () => fake,
    });

    await runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-flush",
      directory: "/tmp",
      model: "gemini-4-neon",
      prompt: [{ role: "user", content: "Run checks" }],
      emit: (part) => emitted.push(part),
    });

    const results = emitted.filter((p) => p.type === "tool-result");
    expect(results.some((r) => r.toolCallId === "tc-open")).toBe(true);
    const cancelled = results.find((r) => r.toolCallId === "tc-cancel");
    expect(cancelled?.isError).toBe(true);

    const activity = runtime.activity.read("oc-flush");
    expect(activity.sessions[0]?.plan[0]?.content).toBe("Check security");
  });

  test("steers an active turn mid-flight via concurrent session/prompt and deduplicates post-turn replay", async () => {
    let resolveFirst!: (val: Record<string, unknown>) => void;
    const prompts: string[] = [];
    const { fake } = createFakeAcpClient({
      onPrompt: async (params) => {
        const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
        const text = blocks.map((b) => b.text ?? "").join("");
        prompts.push(text);
        if (prompts.length === 1) {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveFirst = resolve;
          });
        }
        // Concurrent steer accepted immediately
        return { stopReason: "end_turn" };
      },
    });

    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "1.2.0",
      createClient: () => fake,
    });

    const firstTurn = runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-steer",
      directory: "/tmp",
      model: "gemini-4-neon",
      prompt: [{ role: "user", content: "Refactor auth" }],
      emit: () => {},
    });

    // Wait until first turn is in-flight
    await new Promise((r) => setTimeout(r, 15));
    expect(runtime.isSessionInFlight("oc-steer")).toBe(true);

    const steered = await runtime.steerActiveSession("oc-steer", {
      text: "Skip legacy middleware",
      inboxID: "inb-1",
    });
    expect(steered).toBe(true);
    expect(prompts).toEqual(["Refactor auth", "Skip legacy middleware"]);

    resolveFirst({ stopReason: "end_turn" });
    await firstTurn;

    // When OpenCode delivers that same pending inbox message after Turn 1, do not replay it to agy.
    const secondEmitted: Array<Record<string, unknown>> = [];
    await runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-steer",
      directory: "/tmp",
      model: "gemini-4-neon",
      prompt: [
        { role: "user", content: "Refactor auth" },
        { role: "assistant", content: "Done" },
        { role: "user", content: "Skip legacy middleware" },
      ],
      emit: (part) => secondEmitted.push(part),
    });

    expect(prompts.length).toBe(2);
    expect(
      secondEmitted
        .filter((p) => p.type === "text-delta")
        .map((p) => p.delta)
        .join(""),
    ).toContain("Delivered mid-turn above");
  });

  test("retries mid-turn steer once on transient permission race (T3 #52877) and preserves background listener between turns (T3 #30082)", async () => {
    let resolveFirst!: (val: Record<string, unknown>) => void;
    let steerAttempts = 0;
    const { fake } = createFakeAcpClient({
      onPrompt: async (params) => {
        const blocks = (params.prompt as Array<{ text?: string }>) ?? [];
        const text = blocks.map((b) => b.text ?? "").join("");
        if (text === "Long job") {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveFirst = resolve;
          });
        }
        steerAttempts++;
        if (steerAttempts === 1) {
          throw new AcpRpcError({
            code: -32600,
            message:
              "Can't add this prompt to session: the running prompt is waiting for a permission or question answer",
          });
        }
        return { stopReason: "end_turn" };
      },
    });

    const runtime = new GeminiAgentRuntime({
      config: DEFAULT_CONFIG,
      version: "1.2.0",
      createClient: () => fake,
    });

    const firstTurn = runtime.runProviderTurn({
      kind: "primary",
      sessionID: "oc-t3",
      directory: "/tmp",
      model: "gemini-4-neon",
      prompt: [{ role: "user", content: "Long job" }],
      emit: () => {},
    });

    await new Promise((r) => setTimeout(r, 15));
    const steered = await runtime.steerActiveSession("oc-t3", {
      text: "Check edge cases",
      inboxID: "inb-retry",
    });
    expect(steered).toBe(true);
    expect(steerAttempts).toBe(2);

    resolveFirst({ stopReason: "end_turn" });
    await firstTurn;

    // Between turns, the persistent listener stays attached so background plan/subagent updates still land!
    const listener = fake.listeners.get("agy-sess-1");
    expect(listener).toBeDefined();
    listener?.onUpdate({
      sessionUpdate: "plan",
      entries: [{ content: "Background subagent finished", status: "completed" }],
    });
    expect(runtime.activity.read("oc-t3").sessions[0]?.plan[0]?.content).toBe(
      "Background subagent finished",
    );
  });
});
