import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ArtifactMode, EchoAgentRuntime } from './echo-agent-runtime';

export interface EntraPhaseStackProps extends StackProps {
  readonly prefix: string;
  /** Directory (tenant) ID of the Entra tenant. */
  readonly entraTenantId: string;
  /** Application (client) ID of the Entra app registration that exposes the API. */
  readonly entraAppId: string;
  /** '2' (recommended, requires requestedAccessTokenVersion/accessTokenAcceptedVersion=2) or '1'. */
  readonly tokenVersion?: '1' | '2';
  readonly artifact?: ArtifactMode;
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Entra discovery URL + expected `aud` for a given access-token version. */
export function entraAuthorizerSettings(tenantId: string, appId: string, version: '1' | '2') {
  return version === '2'
    ? { discoveryUrl: `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`, audience: appId }
    : { discoveryUrl: `https://login.microsoftonline.com/${tenantId}/.well-known/openid-configuration`, audience: `api://${appId}` };
}

/**
 * Phase 2: a SECOND AgentCore Runtime (same agent code) whose authorizer trusts
 * a Microsoft Entra ID tenant. Entra access tokens carry `aud` (and `azp`, not
 * `client_id`, in v2) => allowedAudience, not allowedClients.
 */
export class EntraPhaseStack extends Stack {
  constructor(scope: Construct, id: string, props: EntraPhaseStackProps) {
    super(scope, id, props);
    if (!GUID.test(props.entraTenantId)) throw new Error(`entraTenantId must be a GUID, got '${props.entraTenantId}'`);
    if (!GUID.test(props.entraAppId)) throw new Error(`entraAppId must be a GUID, got '${props.entraAppId}'`);
    const version = props.tokenVersion ?? '2';
    const s = entraAuthorizerSettings(props.entraTenantId, props.entraAppId, version);

    const agent = new EchoAgentRuntime(this, 'EchoAgent', {
      runtimeName: `${props.prefix}_entra_echo`,
      description: `Echo agent, JWT inbound auth via Microsoft Entra ID (v${version} tokens)`,
      artifact: props.artifact,
      jwtAuthorizer: { discoveryUrl: s.discoveryUrl, allowedAudience: [s.audience] },
    });

    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'EntraDiscoveryUrl', { value: s.discoveryUrl });
    new CfnOutput(this, 'EntraAllowedAudience', { value: s.audience });
    new CfnOutput(this, 'AgentRuntimeArn', { value: agent.runtimeArn, description: 'AGENTCORE_RUNTIME_ARN_ENTRA' });
    new CfnOutput(this, 'AgentCoreEndpoint', { value: `https://bedrock-agentcore.${this.region}.amazonaws.com` });
  }
}
