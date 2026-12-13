#!/usr/bin/env bash
# Call a deployed JWT-protected AgentCore Runtime directly with curl (same as the AWS docs).
#   TOKEN=... ./scripts/invoke-runtime.sh <runtimeArn> "hello"
#   ./scripts/invoke-runtime.sh <runtimeArn> "hello"      # without TOKEN -> expect 401
set -euo pipefail
ARN="${1:?runtime ARN}"; PROMPT="${2:-hello agent}"
REGION=$(echo "$ARN" | cut -d: -f4)
ESCAPED=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1], safe=""))' "$ARN")
SID=$(python3 -c 'import uuid;print(uuid.uuid4().hex+uuid.uuid4().hex)')
URL="${AGENTCORE_ENDPOINT:-https://bedrock-agentcore.${REGION}.amazonaws.com}/runtimes/${ESCAPED}/invocations?qualifier=DEFAULT"
AUTH=(); [ -n "${TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer ${TOKEN}")
curl -sS -N -i -X POST "$URL" ${AUTH[@]+"${AUTH[@]}"} -H "Content-Type: application/json" \
  -H "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: ${SID}" -d "{\"prompt\": \"${PROMPT}\"}"
echo
