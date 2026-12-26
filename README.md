# opencode-gemini-agent

A ToS-compliant **Gemini Agent** plugin for **OpenCode V2** that runs Google's unmodified Antigravity CLI (`agy acp`) over the official [Agent Client Protocol (ACP)](https://antigravity.google/docs/ide/extensions/acp/), baking in the same compliance boundaries and Google-dev optimizations used in [T3 Code](https://github.com/pingdotgg/t3code).

- **Listed as `Gemini Agent` in `/models`** (modeled after OpenCode's built-in `Claude Agent`).
- **Native OpenCode Desktop Subagents & Live Plan Panel (`Ctrl+Cmd+G` / `/agy-agents`)** with an auto-hiding composer pill when Antigravity subagents are running (0% idle overhead, `capabilities = ["server-rpc"]` only).
- **Also exposes `gemini_agent` + `gemini_agent_usage` tools and `/agy`, `/agy-usage`, `/agy-mode` commands** so any OpenCode model can delegate tasks to Antigravity or inspect remaining quota.
- **Built-in 5-hour & weekly quota awareness** via official `agy usage --json` (surfaced in OpenCode's usage panel and automatically appended when hitting rolling limits).

> **Compliance & Architecture Docs:**
> - [Google Antigravity ToS §6 Compliance Breakdown](docs/tos-compliance.md)
> - [T3 Code & Google-Dev Optimizations Baked In](docs/t3code-optimizations.md)

---

## How It Stays 100% Compliant With Google Antigravity ToS (§6)

Under Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms/) (updated Dec 2026), running the **unmodified** Antigravity harness through supported interfaces (wrapping it in a third-party UI via ACP, or calling it as a tool/subagent from another harness) is permitted, whereas extracting OAuth tokens or repurposing Antigravity as a raw model proxy for an external agent loop is prohibited.

| Rule (§6) | What this plugin guarantees |
| --- | --- |
| **Unmodified runtime** | Spawns only your locally installed `agy acp` binary (`>= 1.5.22`, tested on `1.6.4`). Never patches or bundles `agy`. |
| **Antigravity keeps its own loop & built-in tools** | Built-in tools (`read_file`, `write_file`, `edit_file`, `run_command`, `invoke_subagent`, `swarm`, etc.) are **never disabled or forbidden**. Native tool calls stream into OpenCode as `providerExecuted: true` so OpenCode renders them without hijacking the agent loop. |
| **Zero credential access** | Never reads, copies, caches, or forwards Google OAuth tokens or OS keyring entries. Sign-in stays 100% inside `agy`. |
| **No raw inference proxying** | Blocks OpenCode side-inference requests (`compaction`, `generate`, etc.) from hitting `agy`. Session titles are generated locally via OpenCode's `title` hook; `retry` hook returns `{ retry: false }`. |
| **Honest client identity** | Identifies honestly as `clientInfo: { name: "opencode-gemini-agent", title: "OpenCode Gemini Agent", version }`. |
| **Official quota API** | Reads 5h and weekly limits exclusively via `agy usage --json` (never headless `agy -p "/usage"` or private APIs). |

See [`docs/tos-compliance.md`](docs/tos-compliance.md) for the complete clause-by-clause mapping.

---

## Requirements

- **OpenCode V2** (`>= 2.4.0`, tested on `2.6.7`)
- **Google Antigravity CLI (`agy`)** (`>= 1.5.22`, tested on `1.6.4`), signed in via `agy` or `agy acp --login`

---

## Installation

### From npm (once published)

Add to `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-gemini-agent"]
}
```

### From a local checkout

```bash
bun install
bun run build
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/path/to/opencode-gemini-agent"]
}
```

If you are already signed in to `agy` locally, **Gemini Agent** and all models from your Google AI plan appear automatically in `/models`. Otherwise, run `/connect` → **Gemini Agent** → **Sign in with Google (agy)**.

---

## Configuration Options

Pass options either inline in `opencode.json` or in `~/.config/opencode/opencode-gemini-agent.json` (inline `plugins[].options` takes precedence):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-gemini-agent",
      "options": {
        "enableProvider": true,
        "enableTool": true,
        "isolatedProfile": false,
        "geminiOnly": false,
        "mode": "auto",
        "forwardMcpServers": true,
        "eagerMcpServers": [],
        "disableTelemetry": false,
        "sandbox": false,
        "authMethod": "oauth-personal"
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `enableProvider` | `true` | Register **Gemini Agent** (`gemini-agent`) in `/models`. Set `false` for delegation-tool & `/agy` command-only mode. |
| `enableTool` | `true` | Register `gemini_agent`, `gemini_agent_usage`, `/agy`, `/agy-usage`, and `/agy-mode`. |
| `isolatedProfile` | `false` | Reuse your existing local `agy` CLI sign-in & `~/.gemini` when `false`. Set `true` for a T3-Code-style isolated `--gemini-dir` profile with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and linked global rules/skills/MCP. |
| `profileDir` | — | Custom directory when `isolatedProfile: true`. |
| `geminiOnly` | `false` | Expose all models `agy acp` advertises for your account (matching `agy >= 1.5.1` and T3 Code). Set `true` to restrict strictly to Gemini models. |
| `mode` | `"auto"` | Antigravity ACP mode: `"auto"`, `"default"`, `"accept-edits"`, or `"plan"`. Can also be changed live with `/agy-mode`. |
| `forwardMcpServers` | `true` | Additive forwarding of OpenCode's configured MCP servers over ACP `mcpServers` (deduplicated against `~/.gemini/config/mcp_config.json`, never disabling built-in `agy` tools). |
| `eagerMcpServers` | `[]` | MCP server names passed via `_meta.antigravity.eagerMcpServers` on `agy >= 1.5.26`. |
| `binaryPath` | auto | Explicit path to `agy` (auto-checks `AGY_PATH`, `~/.local/bin/agy`, `/opt/homebrew/bin/agy`, `/usr/local/bin/agy`, `PATH`). |
| `disableTelemetry` | `false` | Pass `--disable-telemetry` to `agy acp`. |
| `sandbox` | `false` | Pass `--sandbox` to `agy acp`. |
| `authMethod` | `"oauth-personal"` | `"oauth-personal"`, `"oauth-business"` (auto-falls back to `oauth-personal` on `agy >= 1.5.29`), `"gemini-api-key"`, or `"agent-platform"`. |

---

## 5-Hour & Weekly Quota Reporting

- **OpenCode Usage Panel:** Implements `provider-usage.gemini-agent` RPC backed by `agy usage --json` (non-blocking 30s timeout, 60s cache TTL, separate `Gemini Models` and `Claude and GPT models` buckets).
- **Automatic Limit Guidance:** When a turn hits a 5-hour or weekly rolling limit (`429` / `RESOURCE_EXHAUSTED` / quota banner), the plugin refreshes `agy usage --json` and appends remaining percentages, reset countdowns, and sibling-bucket headroom directly to the error/reply so you and OpenCode can decide whether to switch model buckets, wait for reset, or use OpenCode's built-in `google-ai-plan`.
- **Manual & Agent Checks:** Use `/agy-usage` in chat or let any agent call `gemini_agent_usage`.

---

## Skills, Rules, MCP & Workit

- **Skills & Rules:** `agy` natively discovers `~/.agents/skills/`, `~/.gemini/config/skills/`, `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, and project `.agents/` + `AGENTS.md` / `GEMINI.md`.
- **Workit CLI:** `workit` commands on your `PATH` (`workit git`, `workit check`, `workit task`, `workit pr`) run directly via Antigravity's native terminal tool.
- **OpenCode JS Plugin Tools (Workit plugin, browser, etc.):** Because Antigravity keeps its own native tools when selected directly in `/models`, OpenCode JS plugin tools are not substituted over `agy`'s built-in tools. To combine full OpenCode plugin tools with Antigravity quota, use OpenCode's built-in `google-ai-plan` / Claude / Codex as your main session model and delegate coding tasks via `gemini_agent` or `/agy`.
- **MCP Servers:** `agy` loads `~/.gemini/config/mcp_config.json` and `.agents/mcp_config.json` natively; enable `"forwardMcpServers": true` if you also want OpenCode's MCP servers forwarded additively per session.

---

## Development

```bash
bun install
bun run build
bun run check                   # oxlint + oxfmt + tsc + bun test
bun run verify:release-candidate # pack tarball and verify published payload
```

## License

MIT
