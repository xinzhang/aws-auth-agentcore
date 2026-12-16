#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { resolveSharePointConfig } from '../lib/config';
import { SharePointGatewayStack } from '../lib/sharepoint-gateway-stack';

const app = new App();
const ctx = (key: string): string | undefined => {
  const value = app.node.tryGetContext(key);
  return typeof value === 'string' ? value : undefined;
};

const config = resolveSharePointConfig(ctx, process.env);
if (config.usingPlaceholder) {
  console.warn(
    'SharePoint example is using placeholder Entra ids so synth can run with no tenant. ' +
      'Do not deploy this template. Pass -c entraTenantId, -c graphClientId, and -c inboundAudience.',
  );
}

const region = ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-2';
const account = process.env.CDK_DEFAULT_ACCOUNT;

new SharePointGatewayStack(app, 'AgentCoreSharepoint', {
  env: { account, region },
  description: 'AgentCore Gateway + Identity credential provider for Microsoft Graph SharePoint (app-only)',
  entraTenantId: config.entraTenantId,
  graphClientId: config.graphClientId,
  inboundAudience: config.inboundAudience,
  inboundAllowedClients: config.inboundAllowedClients,
  tokenVersion: config.tokenVersion,
  graphClientSecretName: config.graphClientSecretName,
  graphClientSecretJsonKey: config.graphClientSecretJsonKey,
});

Tags.of(app).add('project', 'agentcore-auth-poc');
Tags.of(app).add('example', 'sharepoint-gateway');
