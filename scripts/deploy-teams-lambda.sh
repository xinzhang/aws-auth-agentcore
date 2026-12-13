#!/usr/bin/env bash
# Option 3C: deploy the Teams bot to Lambda + API Gateway using values from apps/teams-bot/.env.
#   ./scripts/deploy-teams-lambda.sh            # store secret in SSM + cdk deploy
#   ./scripts/deploy-teams-lambda.sh --secret-only
# Reads from .env: clientId, clientSecret, tenantId, AGENTCORE_JWT_RUNTIME_ARN (OAUTH_CONNECTION_NAME optional).
# The secret goes to SSM Parameter Store as a SecureString; it is never printed or passed on the command line.
# Needs: AWS credentials (aws sts get-caller-identity), Docker running, pnpm install done.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/apps/teams-bot/.env}"
REGION="${AWS_REGION:-ap-southeast-2}"
PARAM="${BOT_SECRET_PARAM:-/agentcore/teams-bot/client-secret}"
OUTPUTS="$ROOT/cdk-outputs-teams-lambda.json"   # gitignored (cdk-outputs*.json)

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (copy apps/teams-bot/env.example)"; exit 1; }
# Read KEY=value lines without sourcing the file (no shell evaluation of values).
# Missing keys yield "" (grep's non-zero exit must not trip set -e/pipefail).
get() { { grep -E "^$1=" "$ENV_FILE" || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
BOT_APP_ID="$(get clientId)"; TENANT_ID="$(get tenantId)"; RUNTIME_ARN="$(get AGENTCORE_JWT_RUNTIME_ARN)"
OAUTH_NAME="$(get OAUTH_CONNECTION_NAME)"; OAUTH_NAME="${OAUTH_NAME:-AgentCoreSSO}"
GUID='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
[[ "$BOT_APP_ID" =~ $GUID ]] || { echo "clientId in .env is not a GUID"; exit 1; }
[[ "$TENANT_ID" =~ $GUID ]] || { echo "tenantId in .env is not a GUID"; exit 1; }
[[ "$RUNTIME_ARN" == arn:aws:bedrock-agentcore:* ]] || { echo "AGENTCORE_JWT_RUNTIME_ARN in .env is not set"; exit 1; }
SECRET_LEN=$(get clientSecret | tr -d '\n' | wc -c | tr -d ' ')
[ "$SECRET_LEN" -ge 20 ] || { echo "clientSecret in .env looks empty/too short (need the secret Value)"; exit 1; }

echo "account: $(aws sts get-caller-identity --query Account --output text)  region: $REGION"
echo "bot app: $BOT_APP_ID  tenant: $TENANT_ID  oauth: $OAUTH_NAME"
echo "runtime: $RUNTIME_ARN"

# 1. Secret -> SSM SecureString (overwrite = safe to re-run). JSON input file avoids putting it in argv.
TMP="$(mktemp)"; chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
get clientSecret | python3 -c 'import json,sys; print(json.dumps({"Name":sys.argv[1],"Type":"SecureString","Overwrite":True,"Value":sys.stdin.read().strip()}))' "$PARAM" > "$TMP"
aws ssm put-parameter --region "$REGION" --cli-input-json "file://$TMP" --query Version --output text \
  | sed "s|^|stored $PARAM (SecureString) version |"
rm -f "$TMP"
[ "${1:-}" = "--secret-only" ] && exit 0

# 2. Deploy the Lambda stack.
cd "$ROOT/infra-teams"
CDK_DEFAULT_REGION="$REGION" pnpm exec cdk deploy AgentCoreTeamsLambda --require-approval never \
  -c hosting=lambda \
  -c botAppId="$BOT_APP_ID" \
  -c botTenantId="$TENANT_ID" \
  -c jwtRuntimeArn="$RUNTIME_ARN" \
  -c oauthConnectionName="$OAUTH_NAME" \
  -c botSecretParam="$PARAM" \
  --outputs-file "$OUTPUTS"

# 3. Show what to do next.
python3 - "$OUTPUTS" "$BOT_APP_ID" <<'PY'
import json, sys
o = json.load(open(sys.argv[1]))["AgentCoreTeamsLambda"]
print("\nDeployed. Next:")
print(f"  1. check:        curl {o['HealthUrl']}   (expect \"state\":\"dynamodb\")")
print(f"  2. Azure Bot ->  Configuration -> Messaging endpoint = {o['MessagingEndpoint']}")
print(f"  3. Teams app:    ./scripts/build-teams-app.sh {sys.argv[2]} {o['MessagingHostname']} <next version>")
print(f"  logs:            aws logs tail {o['LogGroupName']} --follow")
PY
