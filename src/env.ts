import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpMcpServer, AntigravityAuthMethod, PluginConfig } from "./types.js";

/**
 * T3 Code's environment hygiene list: strip ambient Google/Electron/runtime variables
 * that could leak across auth methods, conflict with `agy`, or print Crashpad noise.
 */
const REMOVED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export function resolveAgyExecutable(
  config: Pick<PluginConfig, "binaryPath">,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
): string {
  if (config.binaryPath) return config.binaryPath;
  if (baseEnv.AGY_PATH?.trim()) return baseEnv.AGY_PATH.trim();

  const candidates =
    platform === "win32"
      ? [
          path.join(
            baseEnv.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local"),
            "agy",
            "bin",
            "agy.exe",
          ),
        ]
      : [path.join(homeDir, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "agy";
}

/**
 * Preserves mise shim config/data directories when `HOME` is redirected for isolated usage probes.
 * Matches T3 Code's `miseDirectories()` fix.
 */
export function miseDirectories(
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const realHome = baseEnv.HOME;
  if (platform === "win32" || !realHome) return {};
  return {
    MISE_CONFIG_DIR:
      baseEnv.MISE_CONFIG_DIR || `${baseEnv.XDG_CONFIG_HOME || `${realHome}/.config`}/mise`,
    MISE_DATA_DIR:
      baseEnv.MISE_DATA_DIR || `${baseEnv.XDG_DATA_HOME || `${realHome}/.local/share`}/mise`,
  };
}

export function resolveLinuxCaBundle(
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (platform !== "linux") return undefined;
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveIsolatedProfileDir(
  config: Pick<PluginConfig, "profileDir">,
  homeDir = os.homedir(),
): string {
  if (config.profileDir) return path.resolve(config.profileDir);
  const stateBase = process.env.XDG_STATE_HOME?.trim() || path.join(homeDir, ".local", "state");
  return path.join(stateBase, "opencode", "gemini-agent-profile");
}

/**
 * Builds a clean environment for `agy acp` and `agy usage` following T3 Code's rules:
 * - Strips conflicting ambient Google/Electron variables (unless explicitly using API key / ADC auth).
 * - Sets `AGY_CLI_DISABLE_AUTO_UPDATE=true` (specifically `"true"`, because `"1"` still self-updates).
 * - When `isolatedProfile` is enabled, pins `GEMINI_HOME` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
 */
export function buildAgyEnvironment(input: {
  readonly authMethod: AntigravityAuthMethod;
  readonly isolatedProfile: boolean;
  readonly profileDir?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const baseEnv = input.baseEnv ?? process.env;
  const platform = input.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = {};

  const preserveCredentialKeys = new Set<string>();
  if (input.authMethod === "gemini-api-key") {
    preserveCredentialKeys.add("GEMINI_API_KEY");
  } else if (input.authMethod === "agent-platform") {
    preserveCredentialKeys.add("GOOGLE_API_KEY");
    preserveCredentialKeys.add("GOOGLE_APPLICATION_CREDENTIALS");
    preserveCredentialKeys.add("GOOGLE_CLOUD_PROJECT");
    preserveCredentialKeys.add("GOOGLE_CLOUD_LOCATION");
    preserveCredentialKeys.add("GOOGLE_CLOUD_QUOTA_PROJECT");
  } else if (input.authMethod === "oauth-business") {
    preserveCredentialKeys.add("GOOGLE_CLOUD_PROJECT");
    preserveCredentialKeys.add("GOOGLE_CLOUD_LOCATION");
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase();
    if (!REMOVED_ENV_KEYS.has(upper) || preserveCredentialKeys.has(upper)) {
      env[key] = value;
    }
  }

  const caBundle = resolveLinuxCaBundle(platform, baseEnv);
  if (caBundle && !baseEnv.SSL_CERT_FILE && !baseEnv.SSL_CERT_DIR) {
    env.SSL_CERT_FILE = caBundle;
  }

  // T3 Code note: `agy` docs specify "true"; the CLI keeps self-updating when given "1".
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.PYTHONUNBUFFERED = "1";

  if (input.isolatedProfile && input.profileDir) {
    env.GEMINI_HOME = input.profileDir;
    env.AGY_ACP_FORCE_FILE_STORAGE = "1";
    if (input.authMethod === "oauth-personal") {
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    }
  }

  return env;
}

export function buildAgyAcpArgs(input: {
  readonly isolatedProfile: boolean;
  readonly profileDir?: string;
  readonly disableTelemetry?: boolean;
  readonly sandbox?: boolean;
  readonly processPerSession?: boolean;
}): string[] {
  const args = ["acp"];
  if (input.processPerSession !== false) {
    args.push("--process-per-session");
  }
  if (input.isolatedProfile && input.profileDir) {
    args.push("--gemini-dir", input.profileDir, "--app-data-dir", "antigravity-acp");
  }
  if (input.disableTelemetry) args.push("--disable-telemetry");
  if (input.sandbox) args.push("--sandbox");
  return args;
}

/**
 * T3 Code's isolated profile preparation:
 * - Creates `profileDir` and `antigravity-acp` with `0o700` permissions.
 * - Writes `antigravity-acp/settings.json` naming only `auth.type` (never any credentials).
 * - Writes `config/skills.json` referencing global skill folders (avoiding long profile symlink paths
 *   and honoring agy's sandbox boundary on symlinks outside `--gemini-dir`).
 * - Links global `AGENTS.md`, `GEMINI.md`, `config/rules`, and `config/mcp_config.json`.
 */
export function prepareIsolatedProfile(
  profileDir: string,
  authMethod: AntigravityAuthMethod,
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): void {
  const acpDir = path.join(profileDir, "antigravity-acp");
  const configDir = path.join(profileDir, "config");

  for (const dir of [profileDir, acpDir, configDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Best-effort permission hardening.
      }
    }
  }

  const settingsPath = path.join(acpDir, "settings.json");
  writeFileSync(settingsPath, `${JSON.stringify({ auth: { type: authMethod } })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  const userGemini = path.join(homeDir, ".gemini");
  const skillRoots = [
    path.join(userGemini, "config", "skills"),
    path.join(userGemini, "skills"),
    path.join(userGemini, "antigravity-cli", "skills"),
  ].filter((dir) => isDir(dir));

  const userSkillsJson = path.join(userGemini, "config", "skills.json");
  const inherits = isFile(userSkillsJson) ? [{ path: userSkillsJson }] : [];
  const entries = skillRoots.map((dir) => ({ path: dir }));
  const profileSkillsJson = path.join(configDir, "skills.json");
  if ((entries.length > 0 || inherits.length > 0) && !existsSync(profileSkillsJson)) {
    const manifest: Record<string, unknown> = {};
    if (inherits.length > 0) manifest.inherits = inherits;
    if (entries.length > 0) manifest.entries = entries;
    writeFileSync(profileSkillsJson, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  const links: Array<[string, string, "dir" | "junction" | "file"]> = [
    [
      path.join(configDir, "rules"),
      path.join(userGemini, "config", "rules"),
      platform === "win32" ? "junction" : "dir",
    ],
  ];
  if (platform !== "win32") {
    links.push(
      [path.join(profileDir, "AGENTS.md"), path.join(userGemini, "AGENTS.md"), "file"],
      [path.join(profileDir, "GEMINI.md"), path.join(userGemini, "GEMINI.md"), "file"],
      [
        path.join(configDir, "mcp_config.json"),
        path.join(userGemini, "config", "mcp_config.json"),
        "file",
      ],
    );
  }

  for (const [linkPath, targetPath, type] of links) {
    if (!existsSync(targetPath)) continue;
    try {
      if (isSymlink(linkPath)) continue;
      if (existsSync(linkPath)) {
        const info = lstatSync(linkPath);
        if (info.isFile() && info.size === 0) unlinkSync(linkPath);
        else if (info.isDirectory()) rmdirSync(linkPath);
        else continue;
      }
      mkdirSync(path.dirname(linkPath), { recursive: true });
      symlinkSync(targetPath, linkPath, type);
    } catch {
      // Non-fatal: keep profile working even if linking a user file fails.
    }
  }
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function isSymlink(target: string): boolean {
  try {
    readlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * T3 Code's `readAntigravityProfileMcpNames`: reads enabled MCP server names from
 * `config/mcp_config.json` and enabled plugins so inline ACP `mcpServers` won't
 * duplicate them as `<name>_<hash>`.
 */
export function readProfileMcpNames(geminiDir: string): Set<string> {
  const names = new Set<string>();
  const configDir = path.join(geminiDir, "config");

  const readMcpFile = (filePath: string, prefix = "") => {
    if (!isFile(filePath)) return;
    try {
      const raw = readFileSync(filePath, "utf8").trim();
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        mcpServers?: Record<string, { disabled?: boolean }>;
      };
      if (!parsed.mcpServers || typeof parsed.mcpServers !== "object") return;
      for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
        if (cfg?.disabled !== true) names.add(prefix ? `${prefix}_${name}` : name);
      }
    } catch {
      // Ignore malformed user files.
    }
  };

  readMcpFile(path.join(configDir, "mcp_config.json"));

  const pluginsDir = path.join(configDir, "plugins");
  if (isDir(pluginsDir)) {
    try {
      for (const entry of readdirSync(pluginsDir)) {
        readMcpFile(path.join(pluginsDir, entry, "mcp_config.json"), entry);
      }
    } catch {
      // Ignore unreadable plugins directory.
    }
  }

  return names;
}

export function filterDuplicateMcpServers(
  servers: readonly AcpMcpServer[],
  profileMcpNames: ReadonlySet<string>,
): AcpMcpServer[] {
  return servers.filter((server) => !profileMcpNames.has(server.name));
}
