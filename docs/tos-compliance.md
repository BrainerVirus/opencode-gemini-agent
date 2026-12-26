# Google Antigravity Terms of Service Compliance

This document explains **why** `@brainervirus/opencode-gemini-agent` is architected the way it is, and maps every clause of Google's published policies to the exact implementation in this repository.

> **Honest disclaimer:** This plugin is an independent open-source project and is not affiliated with or endorsed by Google. It is engineered conservatively around Google's published December 2026 terms and T3 Code's documented ACP architecture, but automated enforcement and policies remain controlled by Google and can change. Always review the official pages linked below.

---

## Primary Sources

1. **Google Antigravity Additional Terms of Service (§6):** https://antigravity.google/terms/
2. **Google Antigravity FAQ (Third-party software & headless mode):** https://antigravity.google/docs/faq/
3. **Google Antigravity ACP Documentation:** https://antigravity.google/docs/ide/extensions/acp/
4. **Google AI Ultra in Eligible Coding Agents:** https://aistudio.google.com/docs/google-ai-plan-in-other-apps

---

## Clause-by-Clause Mapping (Section 6)

Section 6 of the Google Antigravity Additional Terms of Service draws two explicit boundaries:

### Explicitly Permitted Interfaces

| Permitted by §6 | How `opencode-gemini-agent` implements it | Code reference |
| --- | --- | --- |
| **Wrapping the unmodified Antigravity harness in a third-party UI via Agent Client Protocol (ACP)** | Spawns only the user's locally installed, unmodified `agy acp` binary over standard stdio JSON-RPC 2.0 (`protocolVersion: 1`). Streams Antigravity's native reasoning, text, and `providerExecuted: true` tool calls into OpenCode Desktop / TUI and bridges `session/request_permission` to OpenCode's native permission prompts. | `src/acp-client.ts`, `src/sessions.ts` |
| **Calling the unmodified Antigravity harness as a tool or subagent from another harness** | Registers the `gemini_agent` tool and `/agy` slash command so any OpenCode model can delegate a task to unmodified `agy acp` and receive its completed result. | `src/index.ts`, `src/sessions.ts` |
| **Configuring through supported customization and extension mechanisms (MCP servers, skills, rules, hooks, plugins, prompt extensions)** | `agy` natively loads `~/.agents/skills/`, `~/.gemini/config/`, `.agents/`, `AGENTS.md`, `GEMINI.md`, and `mcp_config.json`. Optional `forwardMcpServers` passes OpenCode MCP servers **additively** via standard ACP `mcpServers` without ever disabling built-in tools. | `src/env.ts`, `src/protocol.ts`, `src/sessions.ts` |

### Explicitly Prohibited Behaviors (Enforced as Hard Invariants)

| Prohibited by §6 | How `opencode-gemini-agent` prevents it | Code reference |
| --- | --- | --- |
| **§6(a) Using Antigravity credentials / OAuth tokens outside the official runtime** | The plugin **never** reads, parses, refreshes, copies, stores, or transmits Google OAuth tokens or OS keyring entries. Authentication is delegated 100% to `agy` via ACP `authenticate` (`oauth-personal`) or the user's existing local `agy` login. | `src/login.ts`, `src/acp-client.ts` |
| **§6(b) Modifying or bypassing the Antigravity runtime** | Never patches, wraps, bundles, or modifies `agy`. Calls only documented public flags (`acp`, `--gemini-dir`, `--app-data-dir`, `--disable-telemetry`, `--sandbox`, `usage --json`). | `src/env.ts`, `src/usage.ts` |
| **§6(b) Repurposing the Antigravity harness as a raw model proxy for an external agent loop or inference backend** | 1. **Built-in tools stay 100% enabled:** never injects system instructions forbidding `read_file`, `write_file`, `edit_file`, `run_command`, `invoke_subagent`, etc., and never auto-rejects native tool permissions.<br>2. **No external tool loop hijack:** native tool calls are emitted as `providerExecuted: true` so OpenCode renders them without replacing `agy`'s agent loop.<br>3. **No raw side-inference proxying:** refuses OpenCode auxiliary calls (`compaction`, `generate`, non-primary kinds) and generates session titles locally via OpenCode's `title` hook.<br>4. **No retry loops:** OpenCode's `retry` hook returns `{ retry: false }` for `gemini-agent` so turns are never replayed or hammered on 429. | `src/sessions.ts`, `src/index.ts`, `src/history.ts`, `tests/sessions.test.ts` |
| **§6(c) Sharing, pooling, or reselling entitlements across users / multi-account rotation** | Single-user, local interactive usage only. No account pools, no credential rotation, no multi-user proxy or paywall. | `src/acp-client.ts`, `src/config.ts` |
| **Identity obfuscation / spoofing** | Identifies honestly in ACP `initialize` as `clientInfo: { name: "opencode-gemini-agent", title: "OpenCode Gemini Agent", version }`. Never spoofs first-party IDE names or renames identifiers to evade detection. | `src/acp-client.ts` |

---

## Comparison: Proxy Plugins vs. `opencode-gemini-agent`

| Behavior | Typical banned / proxy plugin | `@brainervirus/opencode-gemini-agent` |
| --- | --- | --- |
| Built-in `agy` tools (`edit_file`, `run_command`, etc.) | Forbidden via injected prompt + rejected in `request_permission` | **Kept 100% enabled**; Antigravity executes its own loop |
| OpenCode tools | Substituted as mandatory MCP loop replacing `agy` tools | Never substituted; `gemini_agent` tool delegates to `agy` instead |
| Side inference (`title`, `compaction`, `generate`) | Proxied through throwaway `agy` sessions | **Blocked** (titles generated locally without calling `agy`) |
| `clientInfo.name` | Obfuscated (e.g. `oc-agy-agent`) or spoofed IDE | Honest (`opencode-gemini-agent`) |
| Quota checks | Headless `agy -p "/usage"` or undocumented private endpoints | Official `agy usage --json` subcommand (cached, non-blocking) |
| OAuth tokens | Read from keyring/disk or proxied to private endpoints | **Never touched** — owned exclusively by `agy` |

---

## Two Separate Ways to Use Google AI Ultra in OpenCode

Per Google's official guide (`https://aistudio.google.com/docs/google-ai-plan-in-other-apps`):

1. **OpenCode's built-in `Google AI Ultra plan` (`google-ai-plan`)**: Direct Gemini model inference under Google's eligible-apps pilot with its own separate monthly allowance (zero impact on Antigravity quota).
2. **This plugin (`Gemini Agent` / `gemini_agent` tool over `agy acp`)**: Runs Google's unmodified Antigravity runtime over official ACP using your Antigravity quota—the same architectural model documented for T3 Code, Zed, and JetBrains IDEs.

Both surfaces keep their credentials and quotas completely separate.
