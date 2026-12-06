#!/usr/bin/env bash
# One command: install deps (if missing) and run EVERY local check — no AWS credentials needed.
#   ./scripts/test-all.sh          (from repo root)
# Steps: pytest (agent) -> jest + cdk synth (infra) -> vitest + tsc + next build (web)
#        -> teams-bot tests + tsc -> infra-teams tsc -> local E2E (mock IdP + mock AgentCore).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RES="$ROOT/tools/local-test/results"; mkdir -p "$RES"
LOG="$RES/all-tests.log"; : > "$LOG"
export CDK_DISABLE_VERSION_CHECK=1 NEXT_TELEMETRY_DISABLED=1 CDK_DISABLE_CLI_TELEMETRY=true
step() { echo; echo "=== $1" | tee -a "$LOG"; }
run() { "$@" 2>&1 | tee -a "$LOG"; return "${PIPESTATUS[0]}"; }

step "deps"
if ! command -v uv >/dev/null 2>&1; then
  echo "uv is required. Install: https://docs.astral.sh/uv/" | tee -a "$LOG"
  exit 1
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm is required. Install: corepack enable && corepack prepare pnpm@10.34.6 --activate" | tee -a "$LOG"
  exit 1
fi
(cd "$ROOT" && uv sync --all-packages)
(cd "$ROOT" && pnpm install --frozen-lockfile=false)

step "1/9 agent: pytest"
(cd "$ROOT" && run uv run --directory packages/agent pytest -q)

step "2/9 infra: jest (CDK assertions)"
(cd "$ROOT" && run pnpm --filter agentcore-auth-poc-infra test)

step "3/9 infra: cdk synth (both stacks, placeholder Entra IDs, no AWS creds)"
(cd "$ROOT/infra" && run pnpm exec cdk synth --quiet    -c entraTenantId=11111111-2222-3333-4444-555555555555    -c entraAppId=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee && ls cdk.out/*.template.json | tee -a "$LOG")

step "4/9 web: vitest"
(cd "$ROOT" && run pnpm --filter agentcore-auth-poc-web test)

step "5/9 web: tsc --noEmit"
(cd "$ROOT" && run pnpm --filter agentcore-auth-poc-web typecheck && echo "web tsc OK" | tee -a "$LOG")

step "6/9 web: next build"
(cd "$ROOT/apps/web" && AUTH_SECRET=build-only-placeholder-secret-0000000000 run pnpm exec next build)

step "7/9 teams-bot: unit tests + tsc"
(cd "$ROOT" && run pnpm --filter agentcore-teams-bot test)
(cd "$ROOT" && run pnpm --filter agentcore-teams-bot typecheck && echo "teams-bot tsc OK" | tee -a "$LOG")

step "8/9 infra-teams: tsc --noEmit"
(cd "$ROOT" && run pnpm --filter agentcore-teams-endpoint-infra exec -- tsc -p tsconfig.json --noEmit && echo "infra-teams tsc OK" | tee -a "$LOG")

step "9/9 local E2E (mock OIDC + mock AgentCore + real agent + real Next.js)"
(cd "$ROOT" && run node tools/local-test/e2e.mjs)

echo; echo "ALL CHECKS PASSED — log: $LOG, e2e table: $RES/e2e-results.md" | tee -a "$LOG"
