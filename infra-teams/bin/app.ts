#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib'
import { MessagingEndpointStack } from '../lib/messaging-endpoint-stack'
import { LambdaEndpointStack } from '../lib/lambda-endpoint-stack'

const app = new cdk.App()
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? 'ap-southeast-2',
}

// -c hosting=fargate (default, option 3B) | lambda (option 3C)
const hosting = (app.node.tryGetContext('hosting') as string | undefined) ?? 'fargate'

if (hosting === 'fargate') {
  new MessagingEndpointStack(app, 'AgentCoreTeamsEndpoint', {
    env,
    description: 'Phase 3 messaging endpoint (ECS/Fargate + ALB) for the AgentCore Teams bot',
  })
} else if (hosting === 'lambda') {
  new LambdaEndpointStack(app, 'AgentCoreTeamsLambda', {
    env,
    description: 'Phase 3 messaging endpoint (Lambda + API Gateway HTTP API) for the AgentCore Teams bot',
  })
} else {
  throw new Error(`hosting must be "fargate" or "lambda", got "${hosting}"`)
}
