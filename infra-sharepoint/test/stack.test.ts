import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  PLACEHOLDER_GRAPH_CLIENT_ID,
  PLACEHOLDER_INBOUND_AUDIENCE,
  PLACEHOLDER_TENANT_ID,
  entraDiscoveryUrl,
  resolveSharePointConfig,
} from '../lib/config';
import { loadGraphOpenApiSpec } from '../lib/openapi-spec';
import { GRAPH_SCOPE, SharePointGatewayStack } from '../lib/sharepoint-gateway-stack';

const env = { account: '111122223333', region: 'ap-southeast-2' };
const TENANT = PLACEHOLDER_TENANT_ID;
const GRAPH_CLIENT = PLACEHOLDER_GRAPH_CLIENT_ID;
const AUDIENCE = PLACEHOLDER_INBOUND_AUDIENCE;
const CALLER = 'cccccccc-dddd-eeee-ffff-000000000001';
const CALLER_2 = 'cccccccc-dddd-eeee-ffff-000000000002';

function synth(extra: Partial<ConstructorParameters<typeof SharePointGatewayStack>[2]> = {}) {
  const app = new App();
  const stack = new SharePointGatewayStack(app, 'AgentCoreSharepoint', {
    env,
    entraTenantId: TENANT,
    graphClientId: GRAPH_CLIENT,
    inboundAudience: AUDIENCE,
    graphClientSecretName: 'agentcore-sharepoint/graph-app',
    ...extra,
  });
  return Template.fromStack(stack);
}

describe('SharePoint Gateway stack', () => {
  const t = synth();

  test('Identity provider is MicrosoftOauth2 and references Secrets Manager, no inline secret', () => {
    t.hasResourceProperties('AWS::BedrockAgentCore::OAuth2CredentialProvider', {
      Name: 'sharepoint-graph-entra',
      CredentialProviderVendor: 'MicrosoftOauth2',
      Oauth2ProviderConfigInput: {
        MicrosoftOauth2ProviderConfig: {
          ClientId: GRAPH_CLIENT,
          TenantId: TENANT,
          ClientSecretSource: 'EXTERNAL',
          ClientSecretConfig: {
            JsonKey: 'clientSecret',
            SecretId: 'agentcore-sharepoint/graph-app',
          },
          ClientSecret: Match.absent(),
        },
      },
    });
    const json = JSON.stringify(t.toJSON());
    expect(json).not.toContain('"ClientSecret"');
    expect(json).toContain('agentcore-sharepoint/graph-app');
  });

  test('Gateway inbound auth is Entra JWT with audience and no client_id list', () => {
    t.resourceCountIs('AWS::BedrockAgentCore::Gateway', 1);
    t.hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      Name: 'sharepoint-graph',
      ProtocolType: 'MCP',
      AuthorizerType: 'CUSTOM_JWT',
      RoleArn: Match.anyValue(),
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: {
          DiscoveryUrl: entraDiscoveryUrl(TENANT, '2'),
          AllowedAudience: [AUDIENCE],
          AllowedClients: Match.absent(),
          CustomClaims: Match.absent(),
        },
      },
      ProtocolConfiguration: {
        Mcp: {
          SupportedVersions: ['2025-03-26', '2025-06-18', '2025-11-25'],
          DisableMcpListToolsPagination: true,
        },
      },
    });
  });

  test('OpenAPI target uses the credential provider with client-credentials Graph scope', () => {
    t.resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 1);
    t.hasResourceProperties('AWS::BedrockAgentCore::GatewayTarget', {
      Name: 'graph-sharepoint',
      GatewayIdentifier: { Ref: Match.stringLikeRegexp('Gateway') },
      TargetConfiguration: {
        Mcp: {
          OpenApiSchema: {
            InlinePayload: Match.stringLikeRegexp('searchDriveItems'),
            S3: Match.absent(),
          },
        },
      },
      CredentialProviderConfigurations: [
        {
          CredentialProviderType: 'OAUTH',
          CredentialProvider: {
            OauthCredentialProvider: {
              ProviderArn: { 'Fn::GetAtt': [Match.stringLikeRegexp('GraphCredentialProvider'), 'CredentialProviderArn'] },
              GrantType: 'CLIENT_CREDENTIALS',
              Scopes: [GRAPH_SCOPE],
            },
          },
        },
      ],
    });
  });

  test('gateway role can mint an OAuth token and read only this secret', () => {
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
            Condition: {
              StringEquals: { 'aws:SourceAccount': '111122223333' },
              ArnLike: { 'aws:SourceArn': Match.anyValue() },
            },
          }),
        ],
      },
    });
    t.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'GetResourceOauth2Token',
            Action: 'bedrock-agentcore:GetResourceOauth2Token',
            Resource: Match.anyValue(),
          }),
          Match.objectLike({
            Action: Match.arrayWith(['secretsmanager:GetSecretValue']),
            Resource: Match.anyValue(),
          }),
        ]),
      },
    });
  });

  test('no Lambda and no custom resource; schema is inlined', () => {
    const resources = Object.values(t.toJSON().Resources) as Array<{ Type: string }>;
    const types = new Set(resources.map((resource) => resource.Type));
    const json = JSON.stringify(t.toJSON());
    expect(json).toContain('gateway/sharepoint-graph-');
    expect(json).toContain('token-vault/default');
    expect(json).toContain('GetWorkloadAccessToken');
    expect(json).toContain('secretsmanager:GetSecretValue');
    expect(json).toContain('GraphCredentialProvider');
    expect(types.has('AWS::Lambda::Function')).toBe(false);
    expect([...types].some((type) => type.includes('Custom'))).toBe(false);
    const payload = loadGraphOpenApiSpec();
    expect(payload).toContain('"operationId":"getDriveItem"');
    expect(payload).toContain('https://graph.microsoft.com/v1.0');
    expect(payload).not.toContain('oneOf');
  });

  test('one allowed caller becomes an azp EQUALS claim', () => {
    synth({ inboundAllowedClients: [CALLER] }).hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: {
          AllowedClients: Match.absent(),
          CustomClaims: [
            {
              InboundTokenClaimName: 'azp',
              InboundTokenClaimValueType: 'STRING',
              AuthorizingClaimMatchValue: {
                ClaimMatchOperator: 'EQUALS',
                ClaimMatchValue: { MatchValueString: CALLER },
              },
            },
          ],
        },
      },
    });
  });

  test('several allowed callers become an azp CONTAINS list', () => {
    synth({ inboundAllowedClients: [CALLER, CALLER_2] }).hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: {
          CustomClaims: [
            Match.objectLike({
              InboundTokenClaimValueType: 'STRING_ARRAY',
              AuthorizingClaimMatchValue: {
                ClaimMatchOperator: 'CONTAINS',
                ClaimMatchValue: { MatchValueStringList: [CALLER, CALLER_2] },
              },
            }),
          ],
        },
      },
    });
  });

  test('v1 discovery URL drops the /v2.0 segment', () => {
    synth({ tokenVersion: '1' }).hasResourceProperties('AWS::BedrockAgentCore::Gateway', {
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: { DiscoveryUrl: entraDiscoveryUrl(TENANT, '1') },
      },
    });
  });
});

describe('resolveSharePointConfig', () => {
  const none = () => undefined;

  test('synth defaults are placeholders', () => {
    const config = resolveSharePointConfig(none, {});
    expect(config.usingPlaceholder).toBe(true);
    expect(config.graphClientSecretName).toBe('agentcore-sharepoint/graph-app');
    expect(config.tokenVersion).toBe('2');
  });

  test('context and env supply ids, and a client secret context key is refused', () => {
    const tenant = '12121212-3434-5656-7878-909090909090';
    const client = 'abababab-cdcd-efef-0101-232323232323';
    const audience = '01010101-0202-0303-0404-050505050505';
    const ctx = (key: string) => (key === 'entraTenantId' ? tenant : undefined);
    const config = resolveSharePointConfig(ctx, {
      GRAPH_CLIENT_ID: client,
      INBOUND_AUDIENCE: audience,
      INBOUND_ALLOWED_CLIENTS: CALLER,
    });
    expect(config.usingPlaceholder).toBe(false);
    expect(config.entraTenantId).toBe(tenant);
    expect(config.inboundAllowedClients).toEqual([CALLER]);
    expect(() => resolveSharePointConfig((key) => (key === 'graphClientSecret' ? 'nope' : undefined), {})).toThrow(/Refusing CDK context/);
  });

  test('rejects a non-GUID tenant', () => {
    expect(() => resolveSharePointConfig(() => undefined, { ENTRA_TENANT_ID: 'not-a-guid' })).toThrow(/GUID/);
  });
});
