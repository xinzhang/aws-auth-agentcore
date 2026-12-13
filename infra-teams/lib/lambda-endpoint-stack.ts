/**
 * Option 3C: Teams messaging endpoint on AWS Lambda + API Gateway (HTTP API).
 *
 * Same bot code as Fargate (apps/teams-bot), packaged as an ARM64 container
 * image with AWS Lambda Web Adapter (Dockerfile.lambda). Compared with
 * Fargate + ALB: no VPC / NAT / load balancer, no domain or ACM certificate
 * (API Gateway gives https://<id>.execute-api.<region>.amazonaws.com), and
 * ~zero cost when idle.
 *
 * Trade-off: Teams retries if a turn takes longer than ~15 s and API Gateway
 * cuts requests at 30 s, so this suits fast agents (the echo agent answers in
 * 1-3 s). Bot state (SSO flow, dedup) lives in DynamoDB because Lambda
 * instances come and go.
 *
 * Deploy from your laptop (Docker must be running):
 *   pnpm exec cdk deploy AgentCoreTeamsLambda -c hosting=lambda \
 *     -c jwtRuntimeArn=<Entra runtime ARN> -c botAppId=<botAppId> -c botTenantId=<tenantId>
 *
 * The bot secret must already exist in SSM Parameter Store (SecureString):
 *   /agentcore/teams-bot/client-secret = <Entra secret Value>
 */
import * as path from 'node:path'
import * as cdk from 'aws-cdk-lib'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as logs from 'aws-cdk-lib/aws-logs'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import { Construct } from 'constructs'

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export class LambdaEndpointStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props)

    const ctx = (k: string) => this.node.tryGetContext(k) as string | undefined
    const iamRuntimeArn = ctx('iamRuntimeArn')
    const jwtRuntimeArn = ctx('jwtRuntimeArn')
    const botAppId = ctx('botAppId')
    const botTenantId = ctx('botTenantId')
    const botSecretParam = ctx('botSecretParam') ?? '/agentcore/teams-bot/client-secret'
    const authMode = ctx('authMode') ?? 'jwt'
    const qualifier = ctx('qualifier') ?? 'DEFAULT'
    const oauthConnectionName = ctx('oauthConnectionName') ?? 'AgentCoreSSO'

    if (authMode !== 'iam' && authMode !== 'jwt') {
      throw new Error(`authMode must be "iam" or "jwt", got "${authMode}"`)
    }
    if (!botAppId || !GUID.test(botAppId)) throw new Error('Pass -c botAppId=<bot Application (client) ID GUID>')
    if (!botTenantId || !GUID.test(botTenantId)) throw new Error('Pass -c botTenantId=<Directory (tenant) ID GUID>')
    if (authMode === 'jwt' && !jwtRuntimeArn) throw new Error('authMode=jwt needs -c jwtRuntimeArn=<Entra runtime ARN>')
    if (authMode === 'iam' && !iamRuntimeArn) throw new Error('authMode=iam needs -c iamRuntimeArn=<IAM-auth runtime ARN>')

    // Bot state + duplicate-activity check (see apps/teams-bot/src/state/dynamo-storage.ts).
    const stateTable = new dynamodb.Table(this, 'BotState', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY, // PoC: cdk destroy really cleans up
    })

    // SecureString parameters can't be created by CloudFormation; create it once with the CLI.
    // Encrypted with the AWS managed key aws/ssm, whose key policy lets account principals decrypt via SSM.
    const botSecret = ssm.StringParameter.fromSecureStringParameterAttributes(this, 'BotSecret', {
      parameterName: botSecretParam,
    })

    const logGroup = new logs.LogGroup(this, 'BotLogs', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    })

    const fn = new lambda.DockerImageFunction(this, 'BotFunction', {
      description: 'Teams messaging endpoint for the AgentCore echo bot (option 3C)',
      code: lambda.DockerImageCode.fromImageAsset(path.join(__dirname, '..', '..', 'apps', 'teams-bot'), {
        file: 'Dockerfile.lambda',
        platform: ecrAssets.Platform.LINUX_ARM64,
      }),
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      // Below API Gateway's 30 s limit. Teams itself retries after ~15 s (dedup handles that).
      timeout: cdk.Duration.seconds(28),
      logGroup,
      environment: {
        NODE_ENV: 'production',
        // AWS_REGION is set by Lambda itself (and reserved); the bot reads AGENTCORE_REGION.
        AGENTCORE_REGION: this.region,
        AGENTCORE_AUTH_MODE: authMode,
        AGENTCORE_QUALIFIER: qualifier,
        AGENTCORE_IAM_RUNTIME_ARN: iamRuntimeArn ?? '',
        AGENTCORE_JWT_RUNTIME_ARN: jwtRuntimeArn ?? '',
        OAUTH_CONNECTION_NAME: oauthConnectionName,
        clientId: botAppId,
        MicrosoftAppId: botAppId,
        tenantId: botTenantId,
        MicrosoftAppTenantId: botTenantId,
        MicrosoftAppType: 'SingleTenant',
        // Fetched at cold start by src/secrets.ts (not stored as a plain env var).
        BOT_SECRET_PARAM: botSecretParam,
        BOT_STATE_TABLE: stateTable.tableName,
      },
    })
    stateTable.grantReadWriteData(fn)
    botSecret.grantRead(fn)
    if (authMode === 'iam' && iamRuntimeArn) {
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser'],
        resources: [iamRuntimeArn, `${iamRuntimeArn}/*`],
      }))
    }
    // JWT mode needs no AWS permissions for AgentCore: the call carries the user's Entra token.

    const api = new apigwv2.HttpApi(this, 'BotApi', {
      apiName: 'agentcore-teams-bot',
      description: 'Public HTTPS endpoint for the Azure Bot messaging endpoint',
      defaultIntegration: new HttpLambdaIntegration('BotIntegration', fn),
    })
    // Cap abuse cost on the public URL (the bot also rejects requests without a Bot Framework JWT).
    const stage = api.defaultStage?.node.defaultChild as apigwv2.CfnStage | undefined
    if (stage) {
      stage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 }
    }

    new cdk.CfnOutput(this, 'MessagingEndpoint', {
      value: `${api.apiEndpoint}/api/messages`,
      description: 'Paste into Azure Bot -> Configuration -> Messaging endpoint',
    })
    new cdk.CfnOutput(this, 'MessagingHostname', {
      value: cdk.Fn.select(2, cdk.Fn.split('/', api.apiEndpoint)),
      description: 'Hostname for ./scripts/build-teams-app.sh <botAppId> <this>',
    })
    new cdk.CfnOutput(this, 'HealthUrl', { value: `${api.apiEndpoint}/api/health` })
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName })
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName })
    new cdk.CfnOutput(this, 'StateTableName', { value: stateTable.tableName })
  }
}
