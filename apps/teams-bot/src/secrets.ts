/**
 * Load the bot client secret from AWS Secrets Manager at startup.
 *
 * Used on Lambda (option 3C) so the secret is not stored as a plain-text
 * Lambda environment variable. Fargate injects it via ECS secrets instead,
 * and local runs read it from .env — in both cases clientSecret is already
 * set and this is a no-op.
 *
 * Secret format (same as Fargate): {"clientSecret": "<Entra secret Value>"}
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'

export async function loadBotSecretFromAws(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const secretId = env.BOT_SECRET_ID
  if (!secretId || env.clientSecret) return
  const client = new SecretsManagerClient({})
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }))
  let value: unknown
  try {
    value = JSON.parse(res.SecretString ?? '')
  } catch {
    throw new Error(`Secret ${secretId} must be JSON like {"clientSecret":"..."}`)
  }
  const secret = (value as { clientSecret?: unknown }).clientSecret
  if (typeof secret !== 'string' || !secret) {
    throw new Error(`Secret ${secretId} has no "clientSecret" string`)
  }
  // The Agents SDK reads clientSecret; MicrosoftAppPassword is the legacy name.
  env.clientSecret = secret
  env.MicrosoftAppPassword = secret
}
