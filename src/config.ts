import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AntigravityAuthMethod, AntigravitySessionMode, PluginConfig } from "./types.js";

export const PROVIDER_ID = "gemini-agent";
export const PROVIDER_NAME = "Gemini Agent";
export const PLUGIN_ID = "opencode-gemini-agent";
export const RUNTIME_SYMBOL = Symbol.for("opencode-gemini-agent.runtime");
export const KIND_HEADER = "x-gemini-agent-kind";
export const SESSION_HEADER = "x-gemini-agent-session";
export const DIRECTORY_HEADER = "x-gemini-agent-directory";
export const AGENT_HEADER = "x-gemini-agent-agent";

const VALID_MODES = new Set<AntigravitySessionMode>(["default", "accept-edits", "auto", "plan"]);
const VALID_AUTH_METHODS = new Set<AntigravityAuthMethod>([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

export const DEFAULT_CONFIG: PluginConfig = {
  enableProvider: true,
  enableTool: true,
  isolatedProfile: false,
  geminiOnly: false,
  mode: "auto",
  forwardMcpServers: true,
  eagerMcpServers: [],
  disableTelemetry: false,
  sandbox: false,
  processPerSession: true,
  authMethod: "oauth-personal",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseMode(value: unknown): AntigravitySessionMode {
  if (typeof value === "string" && VALID_MODES.has(value as AntigravitySessionMode)) {
    return value as AntigravitySessionMode;
  }
  return DEFAULT_CONFIG.mode;
}

function parseAuthMethod(value: unknown): AntigravityAuthMethod {
  if (typeof value === "string" && VALID_AUTH_METHODS.has(value as AntigravityAuthMethod)) {
    return value as AntigravityAuthMethod;
  }
  return DEFAULT_CONFIG.authMethod;
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function resolveConfigFilePath(homeDir = os.homedir()): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? path.join(xdg, "opencode") : path.join(homeDir, ".config", "opencode");
  return path.join(base, "opencode-gemini-agent.json");
}

/**
 * Precedence: OpenCode `plugins[].options` > `~/.config/opencode/opencode-gemini-agent.json` > defaults.
 */
export function loadPluginConfig(options?: unknown, homeDir = os.homedir()): PluginConfig {
  const filePath = resolveConfigFilePath(homeDir);
  let fileRaw: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      fileRaw = asRecord(JSON.parse(readFileSync(filePath, "utf8"))) ?? {};
    } catch {
      fileRaw = {};
    }
  }
  const optionRaw = asRecord(options) ?? {};
  const merged: Record<string, unknown> = { ...fileRaw };
  for (const [key, value] of Object.entries(optionRaw)) {
    if (value !== undefined) merged[key] = value;
  }

  return {
    enableProvider:
      typeof merged.enableProvider === "boolean"
        ? merged.enableProvider
        : DEFAULT_CONFIG.enableProvider,
    enableTool:
      typeof merged.enableTool === "boolean" ? merged.enableTool : DEFAULT_CONFIG.enableTool,
    isolatedProfile:
      typeof merged.isolatedProfile === "boolean"
        ? merged.isolatedProfile
        : DEFAULT_CONFIG.isolatedProfile,
    profileDir:
      typeof merged.profileDir === "string" && merged.profileDir.trim()
        ? merged.profileDir.trim()
        : undefined,
    geminiOnly:
      typeof merged.geminiOnly === "boolean" ? merged.geminiOnly : DEFAULT_CONFIG.geminiOnly,
    mode: parseMode(merged.mode),
    forwardMcpServers:
      typeof merged.forwardMcpServers === "boolean"
        ? merged.forwardMcpServers
        : DEFAULT_CONFIG.forwardMcpServers,
    eagerMcpServers: parseStringArray(merged.eagerMcpServers),
    binaryPath:
      typeof merged.binaryPath === "string" && merged.binaryPath.trim()
        ? merged.binaryPath.trim()
        : undefined,
    disableTelemetry:
      typeof merged.disableTelemetry === "boolean"
        ? merged.disableTelemetry
        : DEFAULT_CONFIG.disableTelemetry,
    sandbox: typeof merged.sandbox === "boolean" ? merged.sandbox : DEFAULT_CONFIG.sandbox,
    processPerSession:
      typeof merged.processPerSession === "boolean"
        ? merged.processPerSession
        : DEFAULT_CONFIG.processPerSession,
    authMethod: parseAuthMethod(merged.authMethod),
  };
}
