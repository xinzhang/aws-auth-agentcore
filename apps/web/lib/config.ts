/** Which IdP this Next.js instance signs users in with. */
export type AuthProviderId = 'cognito' | 'microsoft-entra-id' | 'mock';

export function authProvider(env: NodeJS.ProcessEnv = process.env): AuthProviderId {
  const p = (env.AUTH_PROVIDER ?? 'cognito').toLowerCase();
  if (p === 'cognito') return 'cognito';
  if (p === 'entra' || p === 'microsoft-entra-id') return 'microsoft-entra-id';
  if (p === 'mock') return 'mock';
  throw new Error(`AUTH_PROVIDER must be cognito | entra | mock, got '${env.AUTH_PROVIDER}'`);
}

/**
 * AgentCore data-plane endpoint. Override with AGENTCORE_ENDPOINT to point at the
 * local mock runtime (local-test/) or a gateway.
 */
export function agentCoreEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTCORE_ENDPOINT) return env.AGENTCORE_ENDPOINT.replace(/\/+$/, '');
  const region = env.AWS_REGION ?? 'ap-southeast-2';
  return `https://bedrock-agentcore.${region}.amazonaws.com`;
}

/** Runtime ARN for the active provider: one JWT runtime per IdP (a runtime is IAM *or* JWT, and trusts one discovery URL). */
export function runtimeArn(env: NodeJS.ProcessEnv = process.env): string {
  const p = authProvider(env);
  const specific = p === 'cognito' ? env.AGENTCORE_RUNTIME_ARN_COGNITO
    : p === 'microsoft-entra-id' ? env.AGENTCORE_RUNTIME_ARN_ENTRA
    : env.AGENTCORE_RUNTIME_ARN_MOCK;
  const arn = specific ?? env.AGENTCORE_RUNTIME_ARN;
  if (!arn) throw new Error(`No runtime ARN configured for provider '${p}' (set AGENTCORE_RUNTIME_ARN_${p === 'microsoft-entra-id' ? 'ENTRA' : p.toUpperCase()})`);
  return arn;
}
