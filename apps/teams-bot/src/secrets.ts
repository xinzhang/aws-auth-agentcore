/**
 * Load the bot client secret from AWS SSM Parameter Store (SecureString) at startup.
 *
 * Used on Lambda (option 3C) so the secret is not stored as a plain-text
 * Lambda environment variable. Fargate (3B) injects the same parameter via
 * ECS secrets, and local runs read it from .env — in both cases clientSecret
 * is already set and this is a no-op.
 *
 * Parameter (created once with the CLI, see docs/HOWTO-phase3.md):
 *   name  /agentcore/teams-bot/client-secret   (override with BOT_SECRET_PARAM)
 *   type  SecureString
 *   value the Entra client secret Value (plain string, not JSON)
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'

export async function loadBotSecretFromAws(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const name = env.BOT_SECRET_PARAM
  if (!name || env.clientSecret) return
  const client = new SSMClient({})
  const res = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
  const secret = res.Parameter?.Value
  if (!secret) throw new Error(`SSM parameter ${name} is empty or missing`)
  // The Agents SDK reads clientSecret; MicrosoftAppPassword is the legacy name.
  env.clientSecret = secret
  env.MicrosoftAppPassword = secret
}
