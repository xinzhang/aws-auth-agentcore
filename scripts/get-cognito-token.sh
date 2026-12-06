#!/usr/bin/env bash
# Get a Cognito ACCESS token from the CLI (no browser) for curl smoke tests.
# The app client has a secret, so we compute SECRET_HASH = Base64(HMAC_SHA256(secret, username + clientId)).
#   export TOKEN=$(./scripts/get-cognito-token.sh <email> '<password>')
set -euo pipefail
USER_NAME="${1:?email}"; PASS="${2:?password}"
REGION="${AWS_REGION:-ap-southeast-2}"; STACK="${STACK:-AgentCorePoc-Cognito}"
out() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
POOL=$(out UserPoolId); CLIENT=$(out CognitoClientId)
SECRET=$(aws cognito-idp describe-user-pool-client --region "$REGION" --user-pool-id "$POOL" --client-id "$CLIENT" --query UserPoolClient.ClientSecret --output text)
HASH=$(printf '%s' "${USER_NAME}${CLIENT}" | openssl dgst -sha256 -hmac "$SECRET" -binary | base64)
aws cognito-idp initiate-auth --region "$REGION" --client-id "$CLIENT" --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters "USERNAME=${USER_NAME},PASSWORD=${PASS},SECRET_HASH=${HASH}" \
  --query AuthenticationResult.AccessToken --output text
