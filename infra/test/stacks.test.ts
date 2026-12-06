import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CognitoPhaseStack } from '../lib/cognito-stack';
import { EntraPhaseStack, entraAuthorizerSettings } from '../lib/entra-stack';
import { EchoAgentRuntime } from '../lib/echo-agent-runtime';

const env = { account: '111122223333', region: 'ap-southeast-2' };
const TENANT = '11111111-2222-3333-4444-555555555555';
const APPID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function cognitoTemplate(artifact: 'code' | 'container' = 'code') {
  const app = new App();
  const s = new CognitoPhaseStack(app, 'C', { env, prefix: 'agentcore_poc', webBaseUrl: 'http://localhost:3000', cognitoDomainPrefix: 'agentcore-poc-test', artifact });
  return Template.fromStack(s);
}

describe('Phase 1 - Cognito stack', () => {
  const t = cognitoTemplate();

  test('runtime uses JWT authorizer with Cognito discovery URL and allowedClients (no aud)', () => {
    t.resourceCountIs('AWS::BedrockAgentCore::Runtime', 1);
    t.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      AgentRuntimeName: 'agentcore_poc_cognito_echo',
      ProtocolConfiguration: 'HTTP',
      NetworkConfiguration: { NetworkMode: 'PUBLIC' },
      AuthorizerConfiguration: {
        CustomJWTAuthorizer: {
          DiscoveryUrl: { 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('https://cognito-idp.ap-southeast-2.amazonaws.com/'), Match.stringLikeRegexp('/.well-known/openid-configuration')])] },
          AllowedClients: [{ Ref: Match.stringLikeRegexp('WebClient') }],
          AllowedAudience: Match.absent(),
        },
      },
      RequestHeaderConfiguration: { RequestHeaderAllowlist: ['Authorization'] },
    });
  });

  test('direct code deploy: python 3.13 ZIP from S3 asset, entrypoint main.py', () => {
    t.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      AgentRuntimeArtifact: { CodeConfiguration: { Runtime: 'PYTHON_3_13', EntryPoint: ['main.py'], Code: { S3: { Bucket: Match.anyValue(), Prefix: Match.stringLikeRegexp('\\.zip$') } } } },
    });
  });

  test('user pool client is confidential, auth-code flow, localhost callback', () => {
    t.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: true,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email', 'profile']),
      CallbackURLs: ['http://localhost:3000/api/auth/callback/cognito'],
      LogoutURLs: ['http://localhost:3000'],
    });
    t.hasResourceProperties('AWS::Cognito::UserPool', { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
    t.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'agentcore-poc-test' });
  });

  test('execution role trusted only by bedrock-agentcore in this account (confused deputy guard)', () => {
    t.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: { Statement: [Match.objectLike({
        Principal: { Service: 'bedrock-agentcore.amazonaws.com' },
        Condition: { StringEquals: { 'aws:SourceAccount': '111122223333' }, ArnLike: Match.anyValue() },
      })] },
    });
  });

  test('client secret is never exposed as a stack output', () => {
    const outputs = JSON.stringify(t.toJSON().Outputs);
    expect(outputs).not.toMatch(/ClientSecret"\s*:\s*\{\s*"Value"\s*:\s*\{\s*"Fn::GetAtt"/);
    expect(Object.keys(t.toJSON().Outputs)).toEqual(expect.arrayContaining(['AgentRuntimeArn', 'CognitoIssuer', 'CognitoClientId', 'ClientSecretCommand']));
  });

  test('container mode switches artifact to ECR image', () => {
    cognitoTemplate('container').hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: Match.anyValue() }, CodeConfiguration: Match.absent() },
    });
  });
});

describe('Phase 2 - Entra stack', () => {
  test('v2: discovery v2.0 endpoint, allowedAudience = app id, no allowedClients', () => {
    const app = new App();
    const t = Template.fromStack(new EntraPhaseStack(app, 'E', { env, prefix: 'agentcore_poc', entraTenantId: TENANT, entraAppId: APPID }));
    t.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      AgentRuntimeName: 'agentcore_poc_entra_echo',
      AuthorizerConfiguration: { CustomJWTAuthorizer: {
        DiscoveryUrl: `https://login.microsoftonline.com/${TENANT}/v2.0/.well-known/openid-configuration`,
        AllowedAudience: [APPID],
        AllowedClients: Match.absent(),
      } },
    });
  });

  test('v1: legacy discovery + api:// audience', () => {
    expect(entraAuthorizerSettings(TENANT, APPID, '1')).toEqual({
      discoveryUrl: `https://login.microsoftonline.com/${TENANT}/.well-known/openid-configuration`,
      audience: `api://${APPID}`,
    });
  });

  test('rejects non-GUID tenant/app ids', () => {
    const app = new App();
    expect(() => new EntraPhaseStack(app, 'Bad', { env, prefix: 'p', entraTenantId: 'contoso', entraAppId: APPID })).toThrow(/GUID/);
  });
});

describe('EchoAgentRuntime guards', () => {
  test('refuses a JWT authorizer without clients or audience', () => {
    const app = new App();
    const { Stack } = require('aws-cdk-lib');
    const s = new Stack(app, 'S', { env });
    expect(() => new EchoAgentRuntime(s, 'R', { runtimeName: 'x', jwtAuthorizer: { discoveryUrl: 'https://i/.well-known/openid-configuration' } })).toThrow(/allowedClients/);
  });
  test('validates runtime name pattern', () => {
    const app = new App();
    const { Stack } = require('aws-cdk-lib');
    const s = new Stack(app, 'S2', { env });
    expect(() => new EchoAgentRuntime(s, 'R', { runtimeName: 'bad-name', jwtAuthorizer: { discoveryUrl: 'https://i/.well-known/openid-configuration', allowedClients: ['c'] } })).toThrow(/Invalid runtimeName/);
  });
});
