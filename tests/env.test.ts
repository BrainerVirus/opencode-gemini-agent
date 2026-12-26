import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAgyAcpArgs,
  buildAgyEnvironment,
  filterDuplicateMcpServers,
  prepareIsolatedProfile,
  readProfileMcpNames,
} from "../src/env.js";

describe("environment hygiene & isolated profile (T3 Code parity)", () => {
  test("passes --process-per-session by default to isolate concurrent ACP sessions (T3 #43012)", () => {
    expect(buildAgyAcpArgs({ isolatedProfile: false })).toEqual(["acp", "--process-per-session"]);
    expect(buildAgyAcpArgs({ isolatedProfile: false, processPerSession: false })).toEqual(["acp"]);
  });
  test("strips conflicting ambient Google/Electron env vars and sets AGY_CLI_DISABLE_AUTO_UPDATE=true", () => {
    const env = buildAgyEnvironment({
      authMethod: "oauth-personal",
      isolatedProfile: false,
      baseEnv: {
        PATH: "/usr/bin",
        GEMINI_API_KEY: "should-be-stripped",
        GOOGLE_API_KEY: "should-be-stripped",
        ELECTRON_RUN_AS_NODE: "1",
        CHROME_CRASHPAD_PIPE_NAME: "/tmp/pipe",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
      },
    });

    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });

  test("preserves GEMINI_API_KEY only when authMethod is gemini-api-key", () => {
    const env = buildAgyEnvironment({
      authMethod: "gemini-api-key",
      isolatedProfile: false,
      baseEnv: {
        GEMINI_API_KEY: "test-key",
        GOOGLE_API_KEY: "other",
      },
    });

    expect(env.GEMINI_API_KEY).toBe("test-key");
    expect(env.GOOGLE_API_KEY).toBeUndefined();
  });

  test("creates isolated profile with skills.json referencing global skills and deduplicates MCP servers", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "gemini-agent-test-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const globalSkills = path.join(fakeHome, ".gemini", "config", "skills");
      mkdirSync(globalSkills, { recursive: true });
      writeFileSync(
        path.join(fakeHome, ".gemini", "config", "mcp_config.json"),
        JSON.stringify({ mcpServers: { supabase: {}, disabledOne: { disabled: true } } }),
      );

      const profileDir = path.join(tmp, "profile");
      prepareIsolatedProfile(profileDir, "oauth-personal", fakeHome);

      const settings = JSON.parse(
        readFileSync(path.join(profileDir, "antigravity-acp", "settings.json"), "utf8"),
      );
      expect(settings).toEqual({ auth: { type: "oauth-personal" } });

      const skillsJson = JSON.parse(
        readFileSync(path.join(profileDir, "config", "skills.json"), "utf8"),
      );
      expect(skillsJson.entries).toEqual([{ path: globalSkills }]);

      const mcpNames = readProfileMcpNames(path.join(fakeHome, ".gemini"));
      expect(mcpNames.has("supabase")).toBe(true);
      expect(mcpNames.has("disabledOne")).toBe(false);

      const filtered = filterDuplicateMcpServers(
        [
          { name: "supabase", type: "http", url: "https://mcp.supabase.com/mcp" },
          { name: "vercel", type: "http", url: "https://mcp.vercel.com" },
        ],
        mcpNames,
      );
      expect(filtered.map((s) => s.name)).toEqual(["vercel"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
