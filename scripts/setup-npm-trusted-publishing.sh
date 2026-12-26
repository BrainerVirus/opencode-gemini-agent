#!/usr/bin/env bash
# Configure npm trusted publishing (OIDC) for @brainervirus/opencode-gemini-agent.
#
# Requirements:
#   - npm with `npm trust` and `--allow-publish` (11.21.3+); falls back to npx npm@11.21.3
#   - a logged-in npm CLI (`npm login`)
#   - gh authenticated with repo access
#
# Usage:
#   NPM_OTP=123456 ./scripts/setup-npm-trusted-publishing.sh
set -euo pipefail

PACKAGE="${PACKAGE:-@brainervirus/opencode-gemini-agent}"
REPO="${REPO:-BrainerVirus/opencode-gemini-agent}"
WORKFLOW="${WORKFLOW:-release.yml}"

otp_args=()
if [[ -n "${NPM_OTP:-}" ]]; then
  otp_args=(--otp "$NPM_OTP")
fi

say() { printf '%s\n' "$*"; }

trust=(npm trust)
if ! npm trust github --help 2>&1 | grep -q -- '--allow-publish'; then
  say "local npm lacks --allow-publish; using npx npm@11.21.3"
  trust=(npx -y npm@11.21.3 trust)
fi

say "npm user: $(npm whoami)"
say "package:  $PACKAGE"
say "repo:     $REPO"
say "workflow: .github/workflows/$WORKFLOW"

if gh label list --limit 100 --json name --jq '.[].name' | grep -qx 'semantic-release'; then
  say "semantic-release label already exists"
else
  say "creating semantic-release label"
  gh label create semantic-release --color B60205 --description "semantic-release failure"
fi

say "configuring trusted publisher..."
"${trust[@]}" github "$PACKAGE" --file "$WORKFLOW" --repo "$REPO" --allow-publish --yes "${otp_args[@]}"
say "done — verify with: npm trust list $PACKAGE"
