# Changelog

All notable changes to `opencode-gemini-agent` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.1] - 2026-12-26

## [1.2.0] - 2026-12-26

## [1.1.0] - 2026-12-26

### Added
- Initial ToS §6-compliant **Gemini Agent** (`gemini-agent`) provider for OpenCode V2 over unmodified `agy acp`.
- `gemini_agent` delegation tool, `gemini_agent_usage` tool, and `/agy`, `/agy-usage`, `/agy-mode` slash commands.
- Official `agy usage --json` 5-hour and weekly quota reporting (`provider-usage.gemini-agent` RPC + enriched 429/limit guidance).
- T3 Code / Google-dev ACP optimizations (`writeTextFile: false`, `resendCurrentValue`, env hygiene, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `exitCode !== 0` normalization, `agy.security.warning`, 30 MiB inline media cap, `session/resume`, optional isolated profile).
- CI workflows (`ci.yml`, `release.yml`, `workflows.yml`), path-gated semantic-release with OIDC trusted publishing, and full ToS compliance & optimization docs.
