import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import { ArtifactMode, EchoAgentRuntime } from './echo-agent-runtime';

export interface CognitoPhaseStackProps extends StackProps {
  /** Resource name prefix, letters/digits/underscore. */
  readonly prefix: string;
  /** Base URL of the Next.js app, e.g. http://localhost:3000 */
  readonly webBaseUrl: string;
  /** Globally unique Cognito domain prefix (lowercase, digits, hyphen). */
  readonly cognitoDomainPrefix: string;
  readonly artifact?: ArtifactMode;
}

/**
 * Phase 1: Cognito User Pool + app client + hosted login domain, and an
 * AgentCore Runtime whose customJWTAuthorizer trusts that pool.
 * Cognito ACCESS tokens carry `client_id` (no `aud`) => allowedClients.
 */
export class CognitoPhaseStack extends Stack {
  constructor(scope: Construct, id: string, props: CognitoPhaseStackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${props.prefix}-users`,
      selfSignUpEnabled: false, // test users are created by the admin (see HOWTO)
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: { minLength: 12, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY, // PoC: `cdk destroy` really cleans up
    });

    const domain = pool.addDomain('HostedDomain', {
      cognitoDomain: { domainPrefix: props.cognitoDomainPrefix },
    });

    const client = pool.addClient('WebClient', {
      userPoolClientName: `${props.prefix}-nextjs`,
      generateSecret: true, // confidential client: Auth.js runs server-side
      authFlows: { userSrp: true, userPassword: true }, // userPassword only for the CLI smoke test script
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${props.webBaseUrl}/api/auth/callback/cognito`],
        logoutUrls: [props.webBaseUrl],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: Duration.minutes(60),
      idTokenValidity: Duration.minutes(60),
      refreshTokenValidity: Duration.days(1),
      preventUserExistenceErrors: true,
    });

    const issuer = `https://cognito-idp.${this.region}.amazonaws.com/${pool.userPoolId}`;

    const agent = new EchoAgentRuntime(this, 'EchoAgent', {
      runtimeName: `${props.prefix}_cognito_echo`,
      description: 'Echo agent, JWT inbound auth via Amazon Cognito',
      artifact: props.artifact,
      jwtAuthorizer: {
        discoveryUrl: `${issuer}/.well-known/openid-configuration`,
        allowedClients: [client.userPoolClientId],
      },
    });

    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new CfnOutput(this, 'CognitoIssuer', { value: issuer, description: 'AUTH_COGNITO_ISSUER' });
    new CfnOutput(this, 'CognitoClientId', { value: client.userPoolClientId, description: 'AUTH_COGNITO_ID' });
    new CfnOutput(this, 'CognitoHostedDomain', { value: domain.baseUrl() });
    new CfnOutput(this, 'ClientSecretCommand', {
      value: `aws cognito-idp describe-user-pool-client --region ${this.region} --user-pool-id ${pool.userPoolId} --client-id ${client.userPoolClientId} --query UserPoolClient.ClientSecret --output text`,
      description: 'Run this to fetch AUTH_COGNITO_SECRET (secret is never put in stack outputs)',
    });
    new CfnOutput(this, 'AgentRuntimeArn', { value: agent.runtimeArn, description: 'AGENTCORE_RUNTIME_ARN_COGNITO' });
    new CfnOutput(this, 'AgentCoreEndpoint', { value: `https://bedrock-agentcore.${this.region}.amazonaws.com` });
  }
}
