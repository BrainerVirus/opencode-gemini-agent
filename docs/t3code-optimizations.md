# T3 Code & Google-Dev Optimizations Baked In

Google engineers actively contribute to and optimize T3 Code's Antigravity ACP integration (`pingdotgg/t3code`). This plugin distills those exact protocol-level fixes and operational guardrails into OpenCode V2.

---

## 1. Preserve Native Incremental Diffs (`writeTextFile: false`, `terminal: false`)

- **Why:** In T3 Code's `AntigravityAcpSupport.ts`, `clientCapabilities` explicitly sets `fs: { readTextFile: false, writeTextFile: false }` and `terminal: false` because advertising `writeTextFile: true` causes `agy` to swap its fast incremental diff edits for whole-file `client_edit_file` overwrites, and advertising `terminal: true` bypasses `agy`'s built-in terminal sandbox.
- **Where:** `src/acp-client.ts` (`initialize` request).

## 2. Always Explicitly Bind the Selected Model (`resendCurrentValue`)

- **Why:** T3 Code documents that `agy acp` can advertise a `currentValue` default model on `session/new` that it has not yet bound internally, causing the very first `session/prompt` to fail unless `session/set_config_option("model", ...)` is explicitly sent.
- **Where:** `src/sessions.ts` (`#applySessionConfig` always dispatches `session/set_config_option("model", ...)` on the first turn of every live session).

## 3. Capability-Gated `_meta.antigravity` & `eagerMcpServers`

- **Why:** Only sends `_meta.antigravity.systemPrompt.append` when `initializeResult.agentCapabilities._meta.antigravity.systemPrompt.append === true`, and only sends `_meta.antigravity.eagerMcpServers` on `agy >= 1.5.26` (the release that introduced eager client MCP tool loading).
- **Where:** `src/protocol.ts` (`buildSessionMeta`, `EAGER_MCP_SERVERS_RELEASE`).

## 4. Environment Hygiene & Auto-Update Suppression

- **Why:**
  - Strips conflicting ambient Google/Cloud/Electron env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS`, `ELECTRON_RUN_AS_NODE`, `CHROME_CRASHPAD_PIPE_NAME`, etc.) so ambient terminal vars don't accidentally hijack `oauth-personal` sessions or pollute stderr with Crashpad errors.
  - Sets `AGY_CLI_DISABLE_AUTO_UPDATE="true"` (specifically `"true"`, because T3 Code notes `"1"` still lets the CLI self-update mid-session).
  - Preserves `MISE_CONFIG_DIR` / `MISE_DATA_DIR` and resolves Linux CA bundles when needed.
- **Where:** `src/env.ts` (`buildAgyEnvironment`, `miseDirectories`, `resolveLinuxCaBundle`).

## 5. Unified Auth Fallback (`oauth-business` → `oauth-personal`)

- **Why:** `agy 1.5.29` dropped `oauth-business` in favor of unified `oauth-personal` (which handles both personal Google Accounts and Gemini Enterprise).
- **Where:** `src/protocol.ts` (`resolveAuthMethodId`).

## 6. Official `agy usage --json` Quota Probing (Non-Blocking)

- **Why:**
  - Uses `agy usage --json` (introduced in `agy 1.5.22`) instead of headless `agy -p "/usage"`.
  - Runs asynchronously with a 30-second timeout and 60-second cache so cold probes never block OpenCode startup or session creation.
  - Handles separate model-family buckets (`Gemini Models` vs `Claude and GPT models`), normalizes Unix-epoch-0 untouched reset times to `null`, detects managed admin-only accounts, and automatically appends remaining 5h/weekly quotas + reset countdowns whenever a 429 or rolling limit is hit.
- **Where:** `src/usage.ts`, `src/sessions.ts` (`#buildQuotaGuidance`).

## 7. Accurate Tool-Call, Exit-Code, Permission & Subagent Normalization

- **Non-zero shell exit fix:** `agy` reports `run_command` as `status: "completed"` even when `exitCode !== 0`; we normalize it to `status: "failed"`.
- **Dual-casing support:** Accepts both PascalCase and `snake_case` fields (`CommandLine`/`command_line`, `TargetFile`/`target_file`, `Cwd`/`WorkingDirectory`, `combinedOutput`/`combined_output`, `exitCode`/`exit_code`).
- **Security warnings:** Extracts `_meta["agy.security.warning"]` from `allow_always` permission options and forwards it into OpenCode's permission metadata.
- **Subagent & swarm awareness:** Recognizes native `start_subagent`, `invoke_subagent`, `swarm`, `post_message`, `read_board`, and `swarm_wait` calls.
- **Bounded payloads:** Caps tool text at 8,000 characters and strips inline base64 image blobs from tool payloads to prevent unbounded memory growth.
- **Where:** `src/protocol.ts` (`normalizeToolCallUpdate`, `extractPermissionDescriptor`, `sanitizePayload`).

## 8. Clean Session Lifecycle, Media Caps & Profile Isolation

- **`session/resume` first:** Resumes existing Antigravity conversations without replaying history; only sends a bounded (<= 32 KiB UTF-8-safe) plain-text context handoff when switching from another provider into a fresh ACP session.
- **`cancelBehavior: "wait-for-prompt"`:** Sends `session/cancel` and waits cleanly for the active `session/prompt` to settle before releasing the session.
- **30 MiB inline media budget:** Enforces Antigravity's 10 MiB image, 20 MiB audio, and 30 MiB total decoded inline media cap per prompt so `agy` never fails with `-32602`.
- **Optional isolated profile (`isolatedProfile: true`):** Mirrors T3 Code's `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` setup, writing `config/skills.json` referencing global skill folders (instead of deep symlinks that count against `agy`'s skill-path budget or violate `--gemini-dir` boundaries) and deduplicating `mcp_config.json` servers so `agy` never registers `<name>_<hash>` duplicates.
- **Where:** `src/env.ts`, `src/history.ts`, `src/protocol.ts`, `src/sessions.ts`.
