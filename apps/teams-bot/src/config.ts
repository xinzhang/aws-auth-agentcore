/**
 * Runtime configuration for the Teams messaging endpoint.
 * Secrets come from the environment or, in AWS, from SSM Parameter Store (SecureString)
 * injected as env vars by the ECS task definition.
 */
export type AuthMode = 'iam' | 'jwt'

export interface AppConfig {
  port: number
  region: string
  authMode: AuthMode
  iamRuntimeArn: string
  jwtRuntimeArn: string
  qualifier: string
  oauthConnectionName: string
  oboScopes: string[]
  isProduction: boolean
  /** DynamoDB table for bot state + dedup (Lambda). Empty = in-memory. */
  stateTable: string
}

function required(name: string, fallback = ''): string {
  const v = process.env[name] ?? fallback
  return v
}

export function loadConfig(): AppConfig {
  const mode = (process.env.AGENTCORE_AUTH_MODE ?? 'iam').toLowerCase()
  if (mode !== 'iam' && mode !== 'jwt') {
    throw new Error(`AGENTCORE_AUTH_MODE must be "iam" or "jwt", got ${mode}`)
  }
  const obo = (process.env.AGENTCORE_OBO_SCOPES ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    port: Number(process.env.PORT ?? 3978),
    region: process.env.AGENTCORE_REGION ?? process.env.AWS_REGION ?? 'ap-southeast-2',
    authMode: mode,
    iamRuntimeArn: required('AGENTCORE_IAM_RUNTIME_ARN'),
    jwtRuntimeArn: required('AGENTCORE_JWT_RUNTIME_ARN'),
    qualifier: process.env.AGENTCORE_QUALIFIER ?? 'DEFAULT',
    oauthConnectionName: process.env.OAUTH_CONNECTION_NAME ?? 'AgentCoreSSO',
    oboScopes: obo,
    isProduction: process.env.NODE_ENV === 'production',
    stateTable: process.env.BOT_STATE_TABLE ?? '',
  }
}
