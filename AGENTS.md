# AGENTS.md

OpenCode V2 plugin (`@brainervirus/opencode-gemini-agent`) that drives Google's unmodified Antigravity CLI (`agy acp`) over ACP with T3 Code optimizations and strict Section 6 ToS compliance.

Layout: `src/` = runtime plugin & ACP client (product, release-gated). `scripts/` = build/CI/release tooling (not published). `tests/` = unit test suite run by `bun run check`. `docs/` = ToS compliance and architecture references.

## Commands

- `bun run check` — CI gate: `oxlint --deny-warnings` + `oxfmt --check` + `tsc --noEmit` + `bun test tests/`.
- `bun run build` — compiles `dist/index.js`, `dist/model.js`, `dist/login.js`, and `.d.ts` declarations.
- `bun run verify:release-candidate` — packs a local npm tarball and verifies required/forbidden files.

## ToS Compliance Invariants (Never Violate)

- **Never disable or forbid Antigravity's built-in tools** (via `systemPrompt.append`, `request_permission` auto-rejection, or tool-loop substitution).
- **Never read, parse, cache, copy, or forward Google OAuth tokens or OS keyring entries.** Auth stays 100% inside unmodified `agy`.
- **Never proxy OpenCode auxiliary inference calls** (`title`, `compaction`, `generate`) through `agy`.
- **Never spoof or obfuscate `clientInfo`** — always identify honestly as `opencode-gemini-agent`.
- **Always read quota via `agy usage --json`** — never headless `agy -p "/usage"` or undocumented private endpoints.

## Release Rules

- Releases are path-gated (`scripts/analyze-release-scope.ts`): a commit cuts a release only when it touches `src/**` or `package.json` **and** uses `fix|feat|perf`.
- **`chore` never releases — not even `chore(scope)`.** The post-release workflow commits `chore(release): sync manifests to vX` touching `package.json` + `CHANGELOG.md`; keeping `chore` non-releasing prevents infinite release loops.
- Never manually bump `package.json` version in feature PRs; semantic-release + manifest sync owns versions.
- Any branch changing shipped behavior under `src/**` should update `README.md` or `docs/` in the same branch.

## CI & Supply-Chain Hygiene

- Every GitHub Action in `.github/workflows/*.yml` is pinned to a full commit SHA with a `# vX.Y.Z` comment (enforced by `.github/zizmor.yml` + `.github/workflows/workflows.yml`).
- Publishing uses **npm trusted publishing (OIDC)**: `release.yml` requests `id-token: write`, `setup-node` must not set `registry-url`, and no `NPM_TOKEN`/`NODE_AUTH_TOKEN` is stored. Run `scripts/setup-npm-trusted-publishing.sh` once after creating the GitHub repo and initial package on npm.
- Optional secret: `RELEASE_SYNC_TOKEN` (PAT so automated `chore(release)` sync PRs trigger required CI checks on protected `main`).
