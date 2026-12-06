#!/usr/bin/env bash
# Create a confirmed Cognito test user (Phase 1). Usage:
#   ./scripts/create-cognito-user.sh <email> '<Password123456>'
set -euo pipefail
EMAIL="${1:?email}"; PASS="${2:?password (>=12 chars, upper+lower+digit)}"
REGION="${AWS_REGION:-ap-southeast-2}"; STACK="${STACK:-AgentCorePoc-Cognito}"
POOL=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" \
  --user-attributes Name=email,Value="$EMAIL" Name=email_verified,Value=true --message-action SUPPRESS >/dev/null
aws cognito-idp admin-set-user-password --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" --password "$PASS" --permanent
echo "created $EMAIL in $POOL"
