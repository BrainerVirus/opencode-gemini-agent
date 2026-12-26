import { describe, expect, test } from "bun:test";
import {
  buildSessionMeta,
  enforceMediaBudget,
  extractPermissionDescriptor,
  MAX_INLINE_MEDIA_BYTES,
  normalizeToolCallUpdate,
  parseModelCatalog,
  resolveAuthMethodId,
  resolveLegacyModelFamily,
  resolveSessionMode,
} from "../src/protocol.js";

describe("protocol optimizations (T3 Code parity)", () => {
  test("capability-gates _meta.antigravity systemPrompt.append and eagerMcpServers", () => {
    expect(
      buildSessionMeta(
        { agentInfo: { version: "1.5.20" }, agentCapabilities: {} },
        { systemPromptAppend: "note", eagerMcpServers: ["docs"] },
      ),
    ).toBeUndefined();

    expect(
      buildSessionMeta(
        {
          agentInfo: { version: "1.6.4" },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
        { systemPromptAppend: "note", eagerMcpServers: ["docs"] },
      ),
    ).toEqual({
      antigravity: {
        systemPrompt: { append: "note" },
        eagerMcpServers: ["docs"],
      },
    });
  });

  test("falls back from oauth-business to oauth-personal on agy >= 1.5.29", () => {
    expect(
      resolveAuthMethodId("oauth-business", {
        authMethods: [{ id: "oauth-personal" }, { id: "gemini-api-key" }],
      }),
    ).toBe("oauth-personal");

    expect(
      resolveAuthMethodId("oauth-business", {
        authMethods: [{ id: "oauth-business" }, { id: "oauth-personal" }],
      }),
    ).toBe("oauth-business");
  });

  test("parses flat and grouped models, deduplicates names, and respects geminiOnly", () => {
    const setup = {
      configOptions: [
        {
          id: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            {
              group: "gemini",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-neon-fast", name: "Gemini 4 Neon" },
              ],
            },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          options: [{ value: "low" }, { value: "high" }, { value: "max" }],
        },
      ],
    };

    const all = parseModelCatalog(setup, { geminiOnly: false });
    expect(all.map((m) => [m.id, m.name])).toEqual([
      ["gemini-4-neon", "Gemini 4 Neon"],
      ["gemini-4-neon-fast", "Gemini 4 Neon (gemini-4-neon-fast)"],
      ["claude-opus-5-5", "Claude Opus 5.5"],
    ]);
    expect(all[0]?.thoughtLevels).toEqual(["low", "high", "max"]);
    expect(all[0]?.isDefault).toBe(true);

    const geminiOnly = parseModelCatalog(setup, { geminiOnly: true });
    expect(geminiOnly.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-neon-fast"]);
  });

  test("resolves legacy 1.3 model aliases and safe session modes", () => {
    expect(
      resolveLegacyModelFamily(["gemini-3.8-flash", "gemini-4-neon"], "gemini-3.8-flash-high"),
    ).toBe("gemini-3.8-flash");
    expect(
      resolveSessionMode("auto", { availableModes: [{ id: "default" }, { id: "plan" }] }),
    ).toBe("default");
    expect(
      resolveSessionMode("auto", { availableModes: [{ id: "default" }, { id: "auto" }] }),
    ).toBe("auto");
  });

  test("marks execute tool call as failed when agy reports completed with non-zero exitCode", () => {
    const normalized = normalizeToolCallUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: "bun test", WorkingDirectory: "/repo" },
      rawOutput: { combinedOutput: "1 test failed", exitCode: 1 },
    });

    expect(normalized.status).toBe("failed");
    expect(normalized.command).toBe("bun test");
    expect(normalized.cwd).toBe("/repo");
    expect(normalized.exitCode).toBe(1);
    expect(normalized.outputText).toContain("1 test failed");
    expect(normalized.outputText).toContain("exit code 1");
  });

  test("extracts permission descriptor and agy.security.warning metadata", () => {
    const desc = extractPermissionDescriptor({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc1",
        kind: "execute",
        title: "Run command",
        rawInput: { command_line: "rm -rf build" },
      },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        {
          optionId: "always",
          kind: "allow_always",
          name: "Allow always",
          _meta: {
            "agy.security.warning": {
              message: "Allows destructive shell commands without asking.",
            },
          },
        },
      ],
    });

    expect(desc.action).toBe("shell");
    expect(desc.resources).toEqual(["rm -rf build"]);
    expect(desc.warning).toBe("Allows destructive shell commands without asking.");
  });

  test("enforces 30 MiB decoded inline media budget", () => {
    const bigBase64 = "A".repeat(Math.ceil((MAX_INLINE_MEDIA_BYTES * 4) / 3) + 16);
    const out = enforceMediaBudget([
      { type: "text", text: "Check this image" },
      { type: "image", data: bigBase64, mimeType: "image/png" },
    ]);
    expect(out[0]).toEqual({ type: "text", text: "Check this image" });
    expect(out[1]?.type).toBe("text");
    if (out[1]?.type === "text") {
      expect(out[1].text).toContain("exceeded Antigravity's inline media budget");
    }
  });
});
