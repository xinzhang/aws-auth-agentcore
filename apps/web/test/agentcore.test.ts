import { describe, expect, test, vi } from 'vitest';
import { buildInvokeUrl, invokeAgentRuntime, isValidSessionId, newSessionId, SESSION_HEADER } from '@/lib/agentcore';
import { agentCoreEndpoint, authProvider, runtimeArn } from '@/lib/config';

const ARN = 'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:runtime/agentcore_poc_cognito_echo-AbC123xyz';

describe('buildInvokeUrl', () => {
  test('URL-encodes the ARN and adds qualifier=DEFAULT (matches AgentCore docs)', () => {
    expect(buildInvokeUrl('https://bedrock-agentcore.ap-southeast-2.amazonaws.com/', ARN)).toBe(
      'https://bedrock-agentcore.ap-southeast-2.amazonaws.com/runtimes/arn%3Aaws%3Abedrock-agentcore%3Aap-southeast-2%3A123456789012%3Aruntime%2Fagentcore_poc_cognito_echo-AbC123xyz/invocations?qualifier=DEFAULT');
  });
  test('rejects non-runtime ARNs', () => {
    expect(() => buildInvokeUrl('https://x', 'arn:aws:s3:::bucket')).toThrow(/runtime ARN/);
  });
});

describe('session ids', () => {
  test('newSessionId satisfies AgentCore >= 33 chars', () => {
    const id = newSessionId();
    expect(id.length).toBeGreaterThanOrEqual(33);
    expect(isValidSessionId(id)).toBe(true);
  });
  test('short / weird ids rejected', () => {
    expect(isValidSessionId('short')).toBe(false);
    expect(isValidSessionId('x'.repeat(40) + '<script>')).toBe(false);
    expect(isValidSessionId(undefined)).toBe(false);
  });
});

describe('invokeAgentRuntime', () => {
  test('sends Bearer token, session header and JSON prompt — no SigV4', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok'));
    await invokeAgentRuntime({ endpoint: 'http://mock', runtimeArn: ARN, accessToken: 'tok123', prompt: 'hi', sessionId: 's'.repeat(40), fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/runtimes/arn%3Aaws');
    const h = init.headers as Record<string, string>;
    expect(h.Authorization).toBe('Bearer tok123');
    expect(h[SESSION_HEADER]).toBe('s'.repeat(40));
    expect(Object.keys(h).some((k) => k.toLowerCase().startsWith('x-amz-date'))).toBe(false);
    expect(JSON.parse(init.body as string)).toEqual({ prompt: 'hi' });
  });
});

describe('config', () => {
  test('provider switch', () => {
    expect(authProvider({} as unknown as NodeJS.ProcessEnv)).toBe('cognito');
    expect(authProvider({ AUTH_PROVIDER: 'entra' } as unknown as NodeJS.ProcessEnv)).toBe('microsoft-entra-id');
    expect(() => authProvider({ AUTH_PROVIDER: 'okta' } as unknown as NodeJS.ProcessEnv)).toThrow();
  });
  test('endpoint default per region and override for the mock', () => {
    expect(agentCoreEndpoint({ AWS_REGION: 'us-east-1' } as unknown as NodeJS.ProcessEnv)).toBe('https://bedrock-agentcore.us-east-1.amazonaws.com');
    expect(agentCoreEndpoint({ AGENTCORE_ENDPOINT: 'http://127.0.0.1:9100/' } as unknown as NodeJS.ProcessEnv)).toBe('http://127.0.0.1:9100');
  });
  test('runtime ARN picked per provider (one JWT runtime per IdP)', () => {
    const env = { AGENTCORE_RUNTIME_ARN_COGNITO: 'c', AGENTCORE_RUNTIME_ARN_ENTRA: 'e' } as unknown as NodeJS.ProcessEnv;
    expect(runtimeArn(env)).toBe('c');
    expect(runtimeArn({ ...env, AUTH_PROVIDER: 'entra' })).toBe('e');
    expect(() => runtimeArn({ AUTH_PROVIDER: 'entra' } as unknown as NodeJS.ProcessEnv)).toThrow(/AGENTCORE_RUNTIME_ARN_ENTRA/);
  });
});
