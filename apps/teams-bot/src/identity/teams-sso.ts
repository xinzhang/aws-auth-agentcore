/**
 * Teams SSO helpers on top of Microsoft 365 Agents SDK authorization.
 *
 * Configure an OAuth connection on the Azure Bot (same Entra app as the bot,
 * Application ID URI typically api://botid-<appId>, v2 tokens). The handler
 * name used here ("agentcore") must match AgentApplication authorization
 * options and, if you use env-based config:
 *   AgentApplication__UserAuthorization__Handlers__agentcore__Settings__azureBotOAuthConnectionName
 *
 * Docs: https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/agent-oauth-configuration
 */
import type { TurnContext } from '@microsoft/agents-hosting'
import type { AppConfig } from '../config.js'

export const SSO_HANDLER_ID = 'agentcore'

export function aadObjectIdFrom(context: TurnContext): string | undefined {
  const from = context.activity.from as { aadObjectId?: string; id?: string } | undefined
  return from?.aadObjectId
}

export function userDisplayFrom(context: TurnContext): string {
  return context.activity.from?.name || aadObjectIdFrom(context) || 'unknown-user'
}

/**
 * Return a token that the Phase 2 AgentCore JWT authorizer will accept.
 * 1. getToken() — Teams SSO / OAuth connection token (aud is often the bot API).
 * 2. If AGENTCORE_OBO_SCOPES is set, exchangeToken() for those scopes (OBO).
 *
 * Returns undefined if the user is not signed in; the SDK will send the
 * OAuth card when the route is protected with [SSO_HANDLER_ID].
 */
export async function tokenForAgentCore(
  authorization: {
    getToken: (ctx: TurnContext, handlerId: string) => Promise<{ token?: string } | undefined>
    exchangeToken: (
      ctx: TurnContext,
      handlerId: string,
      options: { scopes: string[] },
    ) => Promise<{ token?: string } | undefined>
  },
  context: TurnContext,
  cfg: AppConfig,
): Promise<string | undefined> {
  if (cfg.oboScopes.length > 0) {
    const exchanged = await authorization.exchangeToken(context, SSO_HANDLER_ID, {
      scopes: cfg.oboScopes,
    })
    if (exchanged?.token) return exchanged.token
  }
  const direct = await authorization.getToken(context, SSO_HANDLER_ID)
  return direct?.token
}
