# opencode-gemini-agent

A ToS-compliant **Gemini Agent** plugin for OpenCode V2 that runs Google's unmodified Antigravity CLI (`agy acp`) over the official [Agent Client Protocol (ACP)](https://antigravity.google/docs/ide/extensions/acp/), modeled directly after T3 Code's Antigravity integration.

## Why this plugin is ToS-compliant (Section 6)

Under Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms/), running the unmodified Antigravity harness through supported interfaces—such as wrapping it in a third-party UI via ACP or calling it as a tool/subagent from another harness—is permitted, while extracting OAuth tokens or repurposing Antigravity as a raw model proxy for an external agent loop is prohibited.

This plugin enforces those boundaries in code:

- **Unmodified `agy acp` binary only** — never modifies, patches, or bypasses the Antigravity runtime.
- **Antigravity keeps its own agent loop, system prompt, and built-in tools** — never disables or forbids `agy`'s built-in tools and never swaps OpenCode's tool loop underneath `agy`.
- **Zero credential handling** — never reads, copies, caches, or forwards Google OAuth tokens; sign-in stays 100% inside `agy`.
- **No raw inference proxying** — blocks OpenCode auxiliary inference calls (`title`, `compaction`, `generate`) from hitting `agy`; titles are derived locally.
- **Honest `clientInfo`** — identifies transparently as `opencode-gemini-agent` (`OpenCode Gemini Agent`).
- **Official quota reporting** — uses `agy usage --json` (not headless `agy -p "/usage"`).

## T3 Code / Google-dev optimizations baked in

- `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }` so `agy` keeps incremental diff edits instead of falling back to whole-file `client_edit_file` overwrites.
- Always sends `session/set_config_option("model", ...)` at least once per live session (`resendCurrentValue`), avoiding first-prompt failures when `agy` advertises an unbound default model.
- Capability-gated `_meta.antigravity` (`systemPrompt.append` only when advertised; `eagerMcpServers` only on `agy >= 1.5.26`).
- Environment hygiene: strips conflicting ambient Google/Electron variables and sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
- Normalizes both PascalCase and `snake_case` tool payloads, fixes `run_command` reporting `completed` on non-zero `exitCode`, surfaces `agy.security.warning` metadata, and recognizes native `start_subagent`/`invoke_subagent` and `swarm` tools.
- Uses `session/resume` (no history replay), `cancelBehavior: "wait-for-prompt"`, and enforces `agy`'s 30 MiB decoded inline media budget.
- Surfaces 5-hour and weekly quota limits in OpenCode's usage panel (`provider-usage.gemini-agent` RPC), via `gemini_agent_usage` / `/agy-usage`, and automatically appends remaining percentages & reset times when hitting 5h/weekly limits.

## Usage in OpenCode

Build the plugin:

```bash
bun install
bun run build
```

Add the local plugin path to `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    "/Users/cristhoferpincetti/Documents/projects/personal/opencode-gemini-agent"
  ]
}
```

Or with options:

```jsonc
{
  "plugins": [
    {
      "package": "/Users/cristhoferpincetti/Documents/projects/personal/opencode-gemini-agent",
      "options": {
        "enableProvider": true,
        "enableTool": true,
        "isolatedProfile": false,
        "geminiOnly": false,
        "mode": "default",
        "forwardMcpServers": false
      }
    }
  ]
}
```

## Skills, Rules, MCP & Workit

Because Antigravity runs natively with its own harness:

- **Skills & rules**: `agy` natively loads `~/.agents/skills/`, `~/.gemini/config/skills/`, `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, and workspace `.agents/` + `AGENTS.md`.
- **Workit CLI**: `workit` on your `PATH` works directly from Antigravity's native terminal tool (`workit git`, `workit check`, `workit task`, `workit pr`).
- **OpenCode MCP servers**: Set `"forwardMcpServers": true` to pass OpenCode's configured MCP servers **additively** over ACP `mcpServers` (deduplicated against `~/.gemini/config/mcp_config.json`), without disabling any of Antigravity's built-in tools.
- **Delegation from other models**: Keep using OpenCode's built-in **Google AI Ultra** provider (`google-ai-plan`), Claude, or Codex with full OpenCode plugins (Workit MCP tools, browser, subagents) and delegate subtasks to Antigravity via the `gemini_agent` tool or `/agy <task>`.
