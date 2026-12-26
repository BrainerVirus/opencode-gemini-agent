import { describe, expect, test } from "bun:test";
import { SessionActivityTracker } from "../src/activity.js";
import { normalizeToolCallUpdate } from "../src/protocol.js";

describe("SessionActivityTracker (subagents, swarm, and plan telemetry)", () => {
  test("tracks invoke_subagent background launches, send_message correlation, and manage_subagents kill", () => {
    let clock = 1_700_000_000_000;
    const tracker = new SessionActivityTracker({ now: () => clock });

    const launchUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-sub-1",
      name: "invoke_subagent",
      title: "Running invoke_subagent",
      status: "completed",
      rawInput: {
        TypeName: "self",
        Role: "Security Reviewer",
        Prompt: "Audit PR #917 for rate-limit bypasses",
      },
      rawOutput: {
        conversationId: "conv_abc12345",
        message: "Subagent launched in background.",
      },
    };
    const normalizedLaunch = normalizeToolCallUpdate(launchUpdate);
    tracker.observeToolCall("ses_1", normalizedLaunch, launchUpdate);

    let snap = tracker.read("ses_1");
    expect(snap.activeSubagentCount).toBe(1);
    expect(snap.sessions[0]?.subagents[0]?.role).toBe("Security Reviewer");
    expect(snap.sessions[0]?.subagents[0]?.conversationId).toBe("conv_abc12345");
    expect(snap.sessions[0]?.subagents[0]?.status).toBe("running");

    // Correlate follow-up send_message to the same conversationId
    clock += 10_000;
    const msgUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-msg-1",
      name: "send_message",
      status: "completed",
      rawInput: {
        Recipient: "conv_abc12345",
        Message: "Please also check accounts/handler.ts",
      },
    };
    tracker.observeToolCall("ses_1", normalizeToolCallUpdate(msgUpdate), msgUpdate);

    snap = tracker.read("ses_1");
    expect(snap.sessions[0]?.subagents.length).toBe(1);
    expect(snap.sessions[0]?.subagents[0]?.lastOutput).toContain("accounts/handler.ts");

    // Kill via manage_subagents
    clock += 5_000;
    const killUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-kill-1",
      name: "manage_subagents",
      status: "completed",
      rawInput: {
        Action: "kill",
        ConversationIds: ["conv_abc12345"],
      },
    };
    tracker.observeToolCall("ses_1", normalizeToolCallUpdate(killUpdate), killUpdate);

    snap = tracker.read("ses_1");
    expect(snap.activeSubagentCount).toBe(0);
    expect(snap.sessions[0]?.subagents[0]?.status).toBe("cancelled");
  });

  test("tracks live ACP plan entries and session deletion cleanup", () => {
    const tracker = new SessionActivityTracker();
    tracker.observeMode("ses_2", "auto");
    tracker.observePlan("ses_2", [
      { content: "Inspect diff", status: "completed" },
      { content: "Run test suite", status: "in_progress" },
      { content: "Open PR", status: "pending" },
    ]);

    const snap = tracker.read("ses_2");
    expect(snap.sessions[0]?.mode).toBe("auto");
    expect(snap.sessions[0]?.plan.map((p) => [p.content, p.status])).toEqual([
      ["Inspect diff", "completed"],
      ["Run test suite", "in_progress"],
      ["Open PR", "pending"],
    ]);

    tracker.deleteSession("ses_2");
    expect(tracker.read("ses_2").sessions).toEqual([]);
  });
});
