/**
 * Minimal InvokeAgentRuntime client for JWT (OAuth) inbound auth.
 *
 * With a customJWTAuthorizer the call is NOT SigV4-signed: it is a plain HTTPS
 * POST with `Authorization: Bearer <access token>` (see AgentCore docs,
 * runtime-oauth "Use bearer token to invoke your agent"). That is why we use
 * fetch instead of the AWS SDK here.
 */

export const SESSION_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id';

export function buildInvokeUrl(endpoint: string, runtimeArn: string, qualifier = 'DEFAULT'): string {
  if (!/^arn:aws[a-z-]*:bedrock-agentcore:[a-z0-9-]+:\d{12}:runtime\/[A-Za-z0-9_-]+$/.test(runtimeArn)) {
    throw new Error(`Not an AgentCore runtime ARN: ${runtimeArn}`);
  }
  const escaped = encodeURIComponent(runtimeArn);
  return `${endpoint.replace(/\/+$/, '')}/runtimes/${escaped}/invocations?qualifier=${encodeURIComponent(qualifier)}`;
}

/** AgentCore requires runtimeSessionId length >= 33. Two UUIDs without dashes = 64 chars. */
export function newSessionId(): string {
  return (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, '');
}

export function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{33,256}$/.test(id);
}

export interface InvokeParams {
  endpoint: string;
  runtimeArn: string;
  accessToken: string;
  prompt: string;
  sessionId: string;
  qualifier?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export async function invokeAgentRuntime(p: InvokeParams): Promise<Response> {
  const f = p.fetchImpl ?? fetch;
  return f(buildInvokeUrl(p.endpoint, p.runtimeArn, p.qualifier), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${p.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
      [SESSION_HEADER]: p.sessionId,
    },
    body: JSON.stringify({ prompt: p.prompt }),
    signal: p.signal,
    cache: 'no-store',
  });
}
