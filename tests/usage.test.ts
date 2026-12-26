import { describe, expect, test } from "bun:test";
import { formatUsageSummary, parseAgyUsageOutput, selectUsageWindows } from "../src/usage.js";

const REAL_AGY_164_OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description:
            "Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.65,
              reset_time: "2027-01-02T12:29:49Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-26T17:29:49Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.92,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

describe("official agy usage --json parsing & formatting", () => {
  test("parses real agy 1.6.4 usage JSON and maps 5h + weekly windows per model group", () => {
    const parsed = parseAgyUsageOutput(REAL_AGY_164_OUTPUT, "", 0);
    expect(parsed.ok).toBe(true);
    expect(parsed.groups.length).toBe(2);

    const geminiWindows = selectUsageWindows(parsed.groups, "gemini-4-neon");
    expect(Object.keys(geminiWindows)).toEqual(["5h", "weekly"]);
    expect(geminiWindows["5h"]?.remainingPercent).toBe(0);
    expect(geminiWindows["5h"]?.usedPercent).toBe(100);
    expect(geminiWindows["weekly"]?.remainingPercent).toBe(65);

    const claudeWindows = selectUsageWindows(parsed.groups, "claude-opus-5-5");
    expect(claudeWindows["5h"]?.remainingPercent).toBe(92);
    // Epoch 0 reset_time must be normalized to null (untouched bucket).
    expect(claudeWindows["5h"]?.resetAt).toBeNull();
    expect(claudeWindows["weekly"]?.remainingPercent).toBe(100);
  });

  test("formats decision-ready 5h/weekly summary highlighting the active group", () => {
    const parsed = parseAgyUsageOutput(REAL_AGY_164_OUTPUT, "", 0);
    const summary = formatUsageSummary(
      { ...parsed, fetchedAt: Date.parse("2026-12-26T15:00:00Z") },
      {
        activeModelId: "gemini-4-neon",
        now: Date.parse("2026-12-26T15:00:00Z"),
      },
    );

    expect(summary).toContain("Gemini Models [active]");
    expect(summary).toContain("5h: 0% left (resets in 2h 30m");
    expect(summary).toContain("weekly: 65% left");
    expect(summary).toContain("Claude and GPT models: 5h: 92% left | weekly: 100% left");
  });

  test("handles managed account admin-only response cleanly", () => {
    const adminOutput = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Enterprise",
              description: "Please contact your administrator for usage details.",
              buckets: [],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageOutput(adminOutput, "", 0);
    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain("managed account");
  });
});
