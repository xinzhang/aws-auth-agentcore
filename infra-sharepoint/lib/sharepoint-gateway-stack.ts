import { CfnOutput, Stack, StackProps } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { entraDiscoveryUrl } from './config';
import { loadGraphOpenApiSpec } from './openapi-spec';

/**
 * Microsoft Graph application permission scope for client credentials (2LO).
 * Length is 35; the control-plane scope item limit documented on
 * OAuthCredentialProvider is 64 characters.
 */
export const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';

export const DEFAULT_GATEWAY_NAME = 'sharepoint-graph';
export const DEFAULT_PROVIDER_NAME = 'sharepoint-graph-entra';
export const DEFAULT_TARGET_NAME = 'graph-sharepoint';

export interface SharePointGatewayStackProps extends StackProps {
  /** Directory (tenant) ID. Also the MicrosoftOauth2 provider tenant and the JWT issuer. */
  readonly entraTenantId: string;
  /** Application (client) ID of the Graph app (Sites.Selected). Not the client secret. */
  readonly graphClientId: string;
  /**
   * `aud` the Gateway JWT authorizer accepts.
   * Entra v2 access tokens use the API app's client id. v1 tokens use `api://<appId>`.
   */
  readonly inboundAudience: string;
  /**
   * Optional caller app ids. Applied as a custom claim on `azp`, not as
   * AllowedClients: Entra access tokens carry `azp` (v2) or `appid` (v1), not `client_id`.
   */
  readonly inboundAllowedClients?: readonly string[];
  readonly tokenVersion?: '1' | '2';
  /** Pre-created Secrets Manager secret name. The stack does not create or read the value. */
  readonly graphClientSecretName: string;
  /** JSON key inside that secret. Default `clientSecret`. */
  readonly graphClientSecretJsonKey?: string;
  readonly gatewayName?: string;
  readonly credentialProviderName?: string;
  readonly targetName?: string;
}

/**
 * AgentCore Gateway in front of a trimmed Microsoft Graph SharePoint OpenAPI spec.
 *
 * Outbound auth is an AgentCore Identity OAuth2 credential provider
 * (vendor MicrosoftOauth2, client credentials). The Gateway target references
 * that provider ARN with grant CLIENT_CREDENTIALS and scope
 * https://graph.microsoft.com/.default, so the Gateway calls
 * GetResourceOauth2Token instead of embedding a Graph token.
 *
 * L1 resources, property names from the CloudFormation template reference
 * (checked 2026-12-16):
 * - AWS::BedrockAgentCore::OAuth2CredentialProvider
 * - AWS::BedrockAgentCore::Gateway
 * - AWS::BedrockAgentCore::GatewayTarget
 *
 * The CDK L2 OAuth2CredentialProvider.usingMicrosoft helper unwraps the secret
 * into ClientSecret. This stack uses ClientSecretSource EXTERNAL so the value
 * stays in the pre-created secret.
 *
 * OpenAPI (not Lambda): Graph is a public JSON API, and OpenAPI targets support
 * OAuth client-credentials outbound. A Lambda target would reimplement token
 * fetch and tool schemas. Binary GET .../content is not in the spec; see the schema file.
 */
export class SharePointGatewayStack extends Stack {
  readonly gateway: agentcore.CfnGateway;
  readonly target: agentcore.CfnGatewayTarget;
  readonly credentialProvider: agentcore.CfnOAuth2CredentialProvider;

  constructor(scope: Construct, id: string, props: SharePointGatewayStackProps) {
    super(scope, id, props);

    const gatewayName = props.gatewayName ?? DEFAULT_GATEWAY_NAME;
    const providerName = props.credentialProviderName ?? DEFAULT_PROVIDER_NAME;
    const targetName = props.targetName ?? DEFAULT_TARGET_NAME;
    const tokenVersion = props.tokenVersion ?? '2';
    const jsonKey = props.graphClientSecretJsonKey ?? 'clientSecret';
    assertNames(gatewayName, providerName, targetName);

    const discoveryUrl = entraDiscoveryUrl(props.entraTenantId, tokenVersion);
    const openApi = loadGraphOpenApiSpec();

    // Import only. Creating the secret here would put the client secret in the template.
    const graphSecret = secretsmanager.Secret.fromSecretNameV2(this, 'GraphClientSecret', props.graphClientSecretName);

    this.credentialProvider = new agentcore.CfnOAuth2CredentialProvider(this, 'GraphCredentialProvider', {
      name: providerName,
      credentialProviderVendor: 'MicrosoftOauth2',
      oauth2ProviderConfigInput: {
        microsoftOauth2ProviderConfig: {
          clientId: props.graphClientId,
          tenantId: props.entraTenantId,
          clientSecretSource: 'EXTERNAL',
          clientSecretConfig: {
            // Secret name, not a partial ARN. Secrets Manager accepts the name as SecretId,
            // and the random suffix is not known at synth time.
            secretId: props.graphClientSecretName,
            jsonKey,
          },
        },
      },
    });

    const role = new iam.Role(this, 'GatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: {
            'aws:SourceArn': `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:gateway/${gatewayName}-*`,
          },
        },
      }),
      description: 'AgentCore Gateway service role for the SharePoint Graph example',
    });

    // Published outbound OAuth policy. GatewayName is lowercased, per the doc.
    // https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html
    const workloadPrefix = gatewayName.toLowerCase();
    const directoryArn = `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`;
    const workloadArn = `${directoryArn}/workload-identity/${workloadPrefix}-*`;
    const vaultArn = `arn:${this.partition}:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`;
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'GetWorkloadAccessToken',
      actions: ['bedrock-agentcore:GetWorkloadAccessToken'],
      resources: [directoryArn, workloadArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'GetResourceOauth2Token',
      actions: ['bedrock-agentcore:GetResourceOauth2Token'],
      resources: [
        directoryArn,
        workloadArn,
        vaultArn,
        this.credentialProvider.attrCredentialProviderArn,
      ],
    }));
    // Same statement the outbound-auth page attaches for the secret the provider reads.
    // Scoped by grantRead to this secret's name (6-character suffix wildcard).
    graphSecret.grantRead(role);

    const allowedClients = props.inboundAllowedClients ?? [];
    this.gateway = new agentcore.CfnGateway(this, 'Gateway', {
      name: gatewayName,
      description: 'SharePoint Graph tools. Inbound Entra JWT, outbound app-only Graph token.',
      roleArn: role.roleArn,
      protocolType: 'MCP',
      protocolConfiguration: {
        mcp: {
          // 2025-11-25 and earlier use the initialize / tools/list JSON-RPC shape the smoke test sends.
          // 2026-07-28 is a different stateless revision and is left off on purpose.
          supportedVersions: ['2025-03-26', '2025-06-18', '2025-11-25'],
          instructions:
            'SharePoint tools over Microsoft Graph, app-only. The app only sees sites granted with Sites.Selected. ' +
            'listSites searches those sites. getSite uses a composite site id. getSiteByPath uses hostname plus /sites/{siteName}. ' +
            'listDriveItems and searchDriveItems read the default document library. getDriveItem returns file metadata.',
          disableMcpListToolsPagination: true,
        },
      },
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl,
          allowedAudience: [props.inboundAudience],
          customClaims: allowedClients.length ? [azpClaim(allowedClients)] : undefined,
        },
      },
      tags: { project: 'agentcore-auth-poc', example: 'sharepoint-gateway' },
    });
    // The role's inline policy must exist before AgentCore accepts the gateway.
    this.gateway.node.addDependency(role);

    this.target = new agentcore.CfnGatewayTarget(this, 'GraphTarget', {
      name: targetName,
      description: 'Trimmed Microsoft Graph SharePoint OpenAPI, OAuth2 client credentials.',
      gatewayIdentifier: this.gateway.ref,
      targetConfiguration: {
        mcp: {
          openApiSchema: { inlinePayload: openApi },
        },
      },
      credentialProviderConfigurations: [
        {
          credentialProviderType: 'OAUTH',
          credentialProvider: {
            oauthCredentialProvider: {
              providerArn: this.credentialProvider.attrCredentialProviderArn,
              grantType: 'CLIENT_CREDENTIALS',
              scopes: [GRAPH_SCOPE],
            },
          },
        },
      ],
    });

    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'GatewayId', { value: this.gateway.attrGatewayIdentifier });
    new CfnOutput(this, 'GatewayArn', { value: this.gateway.attrGatewayArn });
    new CfnOutput(this, 'GatewayUrl', { value: this.gateway.attrGatewayUrl, description: 'MCP endpoint base. Smoke test appends /mcp if needed.' });
    new CfnOutput(this, 'CredentialProviderArn', { value: this.credentialProvider.attrCredentialProviderArn });
    new CfnOutput(this, 'GraphClientSecretName', { value: props.graphClientSecretName });
    new CfnOutput(this, 'InboundDiscoveryUrl', { value: discoveryUrl });
    new CfnOutput(this, 'InboundAudience', { value: props.inboundAudience });
    new CfnOutput(this, 'GraphScope', { value: GRAPH_SCOPE });
  }
}

function assertNames(gatewayName: string, providerName: string, targetName: string): void {
  // AWS::BedrockAgentCore::Gateway Name
  if (!/^([0-9a-zA-Z][-]?){1,48}$/.test(gatewayName)) {
    throw new Error(`gatewayName '${gatewayName}' must match ([0-9a-zA-Z][-]?){1,48}`);
  }
  // AWS::BedrockAgentCore::OAuth2CredentialProvider Name
  if (!/^[a-zA-Z0-9\-_]{1,128}$/.test(providerName)) {
    throw new Error(`credentialProviderName '${providerName}' must match [a-zA-Z0-9-_]{1,128}`);
  }
  // AWS::BedrockAgentCore::GatewayTarget Name
  if (!/^([0-9a-zA-Z][-]?){1,100}$/.test(targetName)) {
    throw new Error(`targetName '${targetName}' must match ([0-9a-zA-Z][-]?){1,100}`);
  }
}

/**
 * Restrict the inbound caller via the `azp` claim.
 * CFN syntax uses MatchValueStringList. The prose on the same page also says
 * "matchValueArray"; the syntax block is what CloudFormation accepts.
 * https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-gateway-claimmatchvaluetype.html
 */
function azpClaim(clients: readonly string[]): agentcore.CfnGateway.CustomClaimValidationTypeProperty {
  if (clients.length === 1) {
    return {
      inboundTokenClaimName: 'azp',
      inboundTokenClaimValueType: 'STRING',
      authorizingClaimMatchValue: {
        claimMatchOperator: 'EQUALS',
        claimMatchValue: { matchValueString: clients[0] },
      },
    };
  }
  return {
    inboundTokenClaimName: 'azp',
    inboundTokenClaimValueType: 'STRING_ARRAY',
    authorizingClaimMatchValue: {
      claimMatchOperator: 'CONTAINS',
      claimMatchValue: { matchValueStringList: [...clients] },
    },
  };
}
