#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib'
import { MessagingEndpointStack } from '../lib/messaging-endpoint-stack'

const app = new cdk.App()
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-2',
}

new MessagingEndpointStack(app, 'AgentCoreTeamsEndpoint', {
  env,
  description: 'Phase 3 messaging endpoint (ECS/Fargate + ALB) for the AgentCore Teams bot',
})
