/**
 * InvokeAgentRuntime client for both auth modes.
 *
 * IAM: AWS SDK (SigV4) against the IAM-auth runtime version / endpoint.
 * JWT: raw HTTPS POST with Authorization: Bearer — the AWS SDK cannot be
 * used when the runtime authorizer is OAuth. See
 * https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-invoke-agent.html
 *
 * The Phase 1–2 echo agent streams SSE lines:
 *   data: {"type":"chunk","text":"..."}
 *   data: {"type":"identity",...}
 *   data: {"type":"done"}
 */
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore'
import type { AppConfig } from '../config.js'
import type { EchoEvent, InvokeOptions, InvokeResult } from './types.js'

export type StreamHandler = (event: EchoEvent) => void | Promise<void>

const SESSION_ID_MIN = 33

export function normalizeSessionId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 100)
  if (cleaned.length >= SESSION_ID_MIN) return cleaned
  return (cleaned + 'x'.repeat(SESSION_ID_MIN)).slice(0, SESSION_ID_MIN)
}

export function parseSseBlock(block: string): EchoEvent[] {
  const events: EchoEvent[] = []
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      events.push(JSON.parse(payload) as EchoEvent)
    } catch {
      events.push({ type: 'chunk', text: payload })
    }
  }
  return events
}

export function collectText(events: EchoEvent[]): string {
  return events
    .filter((e): e is EchoEvent & { type: 'chunk'; text: string } => e.type === 'chunk' && typeof (e as { text?: unknown }).text === 'string')
    .map((e) => e.text)
    .join('')
}

export class AgentCoreClient {
  private readonly sdk: BedrockAgentCoreClient

  constructor(private readonly cfg: AppConfig) {
    this.sdk = new BedrockAgentCoreClient({ region: cfg.region })
  }

  async invoke(opts: InvokeOptions, onEvent?: StreamHandler): Promise<InvokeResult> {
    if (typeof opts.prompt !== 'string' || !opts.prompt) {
      throw new Error('prompt must be a non-empty string')
    }
    const sessionId = normalizeSessionId(opts.sessionId)
    if (opts.bearerToken) {
      return this.invokeWithJwt(opts, sessionId, onEvent)
    }
    return this.invokeWithIam(opts, sessionId, onEvent)
  }

  private async invokeWithIam(opts: InvokeOptions, sessionId: string, onEvent?: StreamHandler): Promise<InvokeResult> {
    if (!this.cfg.iamRuntimeArn) {
      throw new Error('AGENTCORE_IAM_RUNTIME_ARN is not set')
    }
    const payload = new TextEncoder().encode(JSON.stringify({ prompt: opts.prompt }))
    const input: Record<string, unknown> = {
      agentRuntimeArn: this.cfg.iamRuntimeArn,
      qualifier: this.cfg.qualifier,
      runtimeSessionId: sessionId,
      payload,
    }
    // Only set the user header when we have a value AND the caller opted in.
    // This header is NOT IdP-verified; the IAM principal must be trusted.
    if (opts.runtimeUserId) {
      input.runtimeUserId = opts.runtimeUserId
    }
    const resp = await this.sdk.send(new InvokeAgentRuntimeCommand(input as never))
    return this.readBody(resp.response as AsyncIterable<Uint8Array> | undefined, onEvent)
  }

  private async invokeWithJwt(opts: InvokeOptions, sessionId: string, onEvent?: StreamHandler): Promise<InvokeResult> {
    if (!this.cfg.jwtRuntimeArn) {
      throw new Error('AGENTCORE_JWT_RUNTIME_ARN is not set')
    }
    if (!opts.bearerToken) {
      throw new Error('JWT invocation requires a bearer token from Teams SSO')
    }
    // ARN must be percent-encoded in the path (colons and slashes).
    const encodedArn = encodeURIComponent(this.cfg.jwtRuntimeArn)
    const url = `https://bedrock-agentcore.${this.cfg.region}.amazonaws.com/runtimes/${encodedArn}/invocations?qualifier=${encodeURIComponent(this.cfg.qualifier)}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      },
      body: JSON.stringify({ prompt: opts.prompt }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      const err = new Error(`InvokeAgentRuntime JWT call failed: ${res.status} ${res.statusText} ${body.slice(0, 500)}`)
      ;(err as Error & { status?: number }).status = res.status
      throw err
    }
    if (!res.body) {
      return { text: '', events: [] }
    }
    return this.readWebStream(res.body, onEvent)
  }

  private async readBody(body: AsyncIterable<Uint8Array> | undefined, onEvent?: StreamHandler): Promise<InvokeResult> {
    const events: EchoEvent[] = []
    if (!body) return { text: '', events }
    let buffer = ''
    for await (const chunk of body) {
      buffer += new TextDecoder().decode(chunk)
      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''
      for (const part of parts) {
        for (const ev of parseSseBlock(part)) {
          events.push(ev)
          await onEvent?.(ev)
        }
      }
    }
    if (buffer.trim()) {
      for (const ev of parseSseBlock(buffer)) {
        events.push(ev)
        await onEvent?.(ev)
      }
    }
    return { text: collectText(events), events }
  }

  private async readWebStream(stream: ReadableStream<Uint8Array>, onEvent?: StreamHandler): Promise<InvokeResult> {
    const reader = stream.getReader()
    const events: EchoEvent[] = []
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += new TextDecoder().decode(value)
        const parts = buffer.split('\n\n')
        buffer = parts.pop() ?? ''
        for (const part of parts) {
          for (const ev of parseSseBlock(part)) {
            events.push(ev)
            await onEvent?.(ev)
          }
        }
      }
      if (buffer.trim()) {
        for (const ev of parseSseBlock(buffer)) {
          events.push(ev)
          await onEvent?.(ev)
        }
      }
    } finally {
      reader.releaseLock()
    }
    return { text: collectText(events), events }
  }
}
