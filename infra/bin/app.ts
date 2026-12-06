#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { CognitoPhaseStack } from '../lib/cognito-stack';
import { EntraPhaseStack } from '../lib/entra-stack';
import { ArtifactMode } from '../lib/echo-agent-runtime';

const app = new App();
const ctx = (k: string): string | undefined => app.node.tryGetContext(k) ?? undefined;

// Region: -c region=... > cdk.json default (ap-southeast-2; AgentCore Runtime is GA in Sydney).
const region = ctx('region') ?? process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-2';
const account = process.env.CDK_DEFAULT_ACCOUNT;
const env = { account, region };
const prefix = ctx('prefix') ?? 'agentcore_poc';
const artifact = (ctx('artifact') ?? 'code') as ArtifactMode;
if (artifact !== 'code' && artifact !== 'container') throw new Error(`artifact must be 'code' or 'container'`);

// Phase 1 — always synthesized.
new CognitoPhaseStack(app, 'AgentCorePoc-Cognito', {
  env,
  prefix,
  artifact,
  webBaseUrl: ctx('webBaseUrl') ?? 'http://localhost:3000',
  // Must be globally unique per region; override with -c cognitoDomainPrefix=xin-agentcore-poc-123
  cognitoDomainPrefix: ctx('cognitoDomainPrefix') ?? `agentcore-poc-${account ?? 'dev'}`,
  description: 'AgentCore inbound OAuth PoC - Phase 1 (Cognito)',
});

// Phase 2 — only when the Entra tenant/app IDs are supplied (-c entraTenantId=... -c entraAppId=...).
const entraTenantId = ctx('entraTenantId');
const entraAppId = ctx('entraAppId');
if (entraTenantId && entraAppId) {
  new EntraPhaseStack(app, 'AgentCorePoc-Entra', {
    env,
    prefix,
    artifact,
    entraTenantId,
    entraAppId,
    tokenVersion: (ctx('entraTokenVersion') ?? '2') as '1' | '2',
    description: 'AgentCore inbound OAuth PoC - Phase 2 (Microsoft Entra ID)',
  });
}

Tags.of(app).add('project', 'agentcore-auth-poc');
