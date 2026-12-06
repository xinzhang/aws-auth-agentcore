import { describe, expect, test, vi } from 'vitest';
import { handleChat } from '@/lib/chat-handler';

const ARN = 'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:runtime/agentcore_poc_cognito_echo-AbC123xyz';
const req = (body: unknown) => new Request('http://localhost:3000/api/chat', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const sse = 'data: {"type":"chunk","text":"echo: hi"}\n\ndata: {"type":"done"}\n\n';

describe('handleChat', () => {
  test('401 when no server-side session token (AgentCore never called)', async () => {
    const fetchImpl = vi.fn();
    const res = await handleChat(req({ prompt: 'hi' }), { getAccessToken: async () => null, endpoint: 'http://m', runtimeArn: ARN, fetchImpl });
    expect(res.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('400 on empty prompt', async () => {
    const res = await handleChat(req({ prompt: '  ' }), { getAccessToken: async () => 't', endpoint: 'http://m', runtimeArn: ARN, fetchImpl: vi.fn() });
    expect(res.status).toBe(400);
  });

  test('streams upstream SSE through and forwards the bearer token', async () => {
    const fetchImpl = vi.fn(async (_u: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-access-token');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    const res = await handleChat(req({ prompt: 'hi' }), { getAccessToken: async () => 'user-access-token', endpoint: 'http://m', runtimeArn: ARN, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.headers.get('x-session-id')!.length).toBeGreaterThanOrEqual(33);
    expect(await res.text()).toBe(sse);
  });

  test('keeps a valid client sessionId', async () => {
    const sid = 'a'.repeat(40);
    const fetchImpl = vi.fn(async () => new Response(sse, { status: 200 }));
    const res = await handleChat(req({ prompt: 'hi', sessionId: sid }), { getAccessToken: async () => 't', endpoint: 'http://m', runtimeArn: ARN, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.headers.get('x-session-id')).toBe(sid);
  });

  test('propagates AgentCore 401 + WWW-Authenticate (bad aud/client_id/issuer)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"message":"invalid token"}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer resource_metadata="x"' } }));
    const res = await handleChat(req({ prompt: 'hi' }), { getAccessToken: async () => 't', endpoint: 'http://m', runtimeArn: ARN, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.status).toBe(401);
    const b = await res.json();
    expect(b.wwwAuthenticate).toContain('resource_metadata');
  });

  test('502 when AgentCore unreachable', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const res = await handleChat(req({ prompt: 'hi' }), { getAccessToken: async () => 't', endpoint: 'http://m', runtimeArn: ARN, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res.status).toBe(502);
  });
});
