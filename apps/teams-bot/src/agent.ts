import {
  AgentApplication,
  MemoryStorage,
  TurnContext,
  TurnState,
} from '@microsoft/agents-hosting'
import { AgentCoreClient, normalizeSessionId } from './agentcore/client.js'
import type { AppConfig } from './config.js'
import { aadObjectIdFrom, SSO_HANDLER_ID, tokenForAgentCore, userDisplayFrom } from './identity/teams-sso.js'
import { DynamoStorage, MemoryDeduper } from './state/dynamo-storage.js'

interface Deduper {
  claimActivity(activityId: string): Promise<boolean>
}

/**
 * Lambda (BOT_STATE_TABLE set): DynamoDB, so SSO flow state and the duplicate
 * check survive across instances. Local / Fargate: in-process memory.
 */
function createState(cfg: AppConfig): { storage: MemoryStorage | DynamoStorage; deduper: Deduper } {
  if (cfg.stateTable) {
    const storage = new DynamoStorage({ tableName: cfg.stateTable })
    return { storage, deduper: storage }
  }
  return { storage: new MemoryStorage(), deduper: new MemoryDeduper() }
}

/**
 * Custom engine agent (Teams today; same class is what you would publish
 * to Microsoft 365 Copilot later — that path is documented, not tested).
 */
export class AgentCoreBot extends AgentApplication<TurnState> {
  private readonly core: AgentCoreClient
  private readonly deduper: Deduper

  constructor(private readonly cfg: AppConfig, state = createState(cfg)) {
    super({
      storage: state.storage,
      authorization: {
        [SSO_HANDLER_ID]: {
          name: cfg.oauthConnectionName,
          title: 'Sign in',
          text: 'Sign in so the agent can call AgentCore as you.',
        },
      },
    })
    this.core = new AgentCoreClient(cfg)
    this.deduper = state.deduper

    this.onConversationUpdate('membersAdded', this.onMembersAdded)
    this.onMessage('/help', this.onHelp)
    this.onMessage('/logout', this.onLogout)

    if (cfg.authMode === 'jwt') {
      // SDK sends the OAuth card / token exchange if the user has no token yet.
      this.onActivity('message', this.onMessageActivity, [SSO_HANDLER_ID])
    } else {
      this.onActivity('message', this.onMessageActivity)
    }
  }

  onMembersAdded = async (context: TurnContext): Promise<void> => {
    await context.sendActivity(
      'AgentCore echo bot (Phase 3 prototype). Send any text to echo it through Bedrock AgentCore Runtime. Type /help for details.',
    )
  }

  onHelp = async (context: TurnContext): Promise<void> => {
    await context.sendActivity(
      [
        `Auth mode: **${this.cfg.authMode}** (iam = bot role + aadObjectId; jwt = Teams SSO token).`,
        'This is a personal demo endpoint. The Copilot custom-engine-agent manifest entry is present but untested.',
        'Commands: /help, /logout',
      ].join('\n'),
    )
  }

  onLogout = async (context: TurnContext, state: TurnState): Promise<void> => {
    try {
      await this.authorization.signOut(context, state)
    } catch (err) {
      await context.sendActivity(`Sign-out failed: ${(err as Error).message}`)
      return
    }
    await context.sendActivity('Signed out.')
  }

  onMessageActivity = async (context: TurnContext, _state: TurnState): Promise<void> => {
    const text = (context.activity.text ?? '').trim()
    if (!text || text.startsWith('/')) return
    // Teams retries if the endpoint is slow; handle each activity id once.
    if (context.activity.id && !(await this.deduper.claimActivity(context.activity.id))) {
      return
    }

    const aad = aadObjectIdFrom(context)
    const conversationId = context.activity.conversation?.id ?? aad ?? 'session'
    const sessionId = normalizeSessionId(`teams-${conversationId}`)

    // SDK streaming: Teams gets one bubble that updates in place (chunks batched ~1/s);
    // Web Chat / other channels get a single final message. One user message -> one reply.
    const stream = context.streamingResponse
    stream.queueInformativeUpdate('Calling AgentCore…')

    try {
      let bearer: string | undefined
      if (this.cfg.authMode === 'jwt') {
        bearer = await tokenForAgentCore(this.authorization, context, this.cfg)
        if (!bearer) {
          stream.queueTextChunk('Could not obtain an Entra token. Check the Azure Bot OAuth connection and retry.')
          await stream.endStream()
          return
        }
      }

      const result = await this.core.invoke(
        {
          prompt: text,
          sessionId,
          runtimeUserId: this.cfg.authMode === 'iam' ? aad : undefined,
          bearerToken: bearer,
        },
        async (ev) => {
          if (ev.type === 'chunk' && 'text' in ev && typeof ev.text === 'string') {
            stream.queueTextChunk(ev.text)
          }
        },
      )

      const identity = result.events.find((e) => e.type === 'identity') as
        | { type: 'identity'; user?: string; authenticated?: boolean }
        | undefined
      const who = identity?.user ?? userDisplayFrom(context)
      const suffix = `\n\n_user: ${who}${aad ? ` · oid ${aad}` : ''} · mode ${this.cfg.authMode}_`
      stream.queueTextChunk(suffix)
      await stream.endStream()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      stream.queueTextChunk(`AgentCore call failed: ${message}`)
      await stream.endStream()
    }
  }
}
