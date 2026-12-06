/**
 * Sketch of the Teams messaging endpoint on AWS (ap-southeast-2).
 *
 * Recommended shape: ECS Fargate behind an Application Load Balancer.
 * Microsoft requires a public HTTPS messaging endpoint; pass --context
 * certificateArn=<ACM ARN in this region> and hostedZoneDomain, or
 * create the certificate yourself and pass only the ARN.
 *
 * Deploy from your laptop (no CI):
 *   pnpm exec cdk deploy AgentCoreTeamsEndpoint \
 *     --context certificateArn=arn:aws:acm:ap-southeast-2:...:certificate/... \
 *     --context iamRuntimeArn=arn:aws:bedrock-agentcore:ap-southeast-2:... \
 *     --context jwtRuntimeArn=arn:aws:bedrock-agentcore:ap-southeast-2:... \
 *     --context botAppId=... \
 *     --context botTenantId=...
 *
 * The bot secret should already exist in Secrets Manager (see README).
 */
import * as path from 'node:path'
import * as cdk from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as ecs from 'aws-cdk-lib/aws-ecs'
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import * as certificatemanager from 'aws-cdk-lib/aws-certificatemanager'
import { Construct } from 'constructs'

export class MessagingEndpointStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props)

    const certificateArn = this.node.tryGetContext('certificateArn') as string | undefined
    const iamRuntimeArn = this.node.tryGetContext('iamRuntimeArn') as string | undefined
    const jwtRuntimeArn = this.node.tryGetContext('jwtRuntimeArn') as string | undefined
    const botAppId = this.node.tryGetContext('botAppId') as string | undefined
    const botTenantId = this.node.tryGetContext('botTenantId') as string | undefined
    const botSecretName = (this.node.tryGetContext('botSecretName') as string | undefined) ?? 'agentcore/teams-bot'
    const authMode = (this.node.tryGetContext('authMode') as string | undefined) ?? 'iam'
    const qualifier = (this.node.tryGetContext('qualifier') as string | undefined) ?? 'DEFAULT'

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
    })

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc, containerInsights: true })

    const botSecret = secretsmanager.Secret.fromSecretNameV2(this, 'BotSecret', botSecretName)

    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'Allows the Teams bot to invoke the IAM-auth AgentCore runtime',
    })
    if (iamRuntimeArn) {
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: [
          'bedrock-agentcore:InvokeAgentRuntime',
          'bedrock-agentcore:InvokeAgentRuntimeForUser',
        ],
        resources: [iamRuntimeArn, `${iamRuntimeArn}/*`],
      }))
    } else {
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/*`],
      }))
    }

    const image = ecs.ContainerImage.fromAsset(path.join(__dirname, '..', '..', 'apps', 'teams-bot'), {
      file: 'Dockerfile',
    })

    const environment: Record<string, string> = {
      NODE_ENV: 'production',
      PORT: '3978',
      AWS_REGION: this.region,
      AGENTCORE_REGION: this.region,
      AGENTCORE_AUTH_MODE: authMode,
      AGENTCORE_QUALIFIER: qualifier,
      AGENTCORE_IAM_RUNTIME_ARN: iamRuntimeArn ?? '',
      AGENTCORE_JWT_RUNTIME_ARN: jwtRuntimeArn ?? '',
      MicrosoftAppType: 'SingleTenant',
    }
    if (botAppId) {
      environment.clientId = botAppId
      environment.MicrosoftAppId = botAppId
    }
    if (botTenantId) {
      environment.tenantId = botTenantId
      environment.MicrosoftAppTenantId = botTenantId
    }

    const cert = certificateArn
      ? certificatemanager.Certificate.fromCertificateArn(this, 'Cert', certificateArn)
      : undefined

    if (!cert) {
      cdk.Annotations.of(this).addWarning(
        'No certificateArn context provided. The ALB will listen on HTTP only, which Azure Bot will reject. Create an ACM certificate in ap-southeast-2 and pass --context certificateArn=...',
      )
    }

    const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'Service', {
      cluster,
      cpu: 256,
      memoryLimitMiB: 512,
      desiredCount: 1,
      publicLoadBalancer: true,
      listenerPort: cert ? 443 : 80,
      certificate: cert,
      redirectHTTP: !!cert,
      taskImageOptions: {
        image,
        containerPort: 3978,
        environment,
        secrets: {
          clientSecret: ecs.Secret.fromSecretsManager(botSecret, 'clientSecret'),
          MicrosoftAppPassword: ecs.Secret.fromSecretsManager(botSecret, 'clientSecret'),
        },
        taskRole,
        family: 'agentcore-teams-bot',
      },
      circuitBreaker: { rollback: true },
    })

    service.targetGroup.configureHealthCheck({
      path: '/api/health',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
    })

    botSecret.grantRead(service.taskDefinition.taskRole)

    new cdk.CfnOutput(this, 'MessagingEndpoint', {
      value: `http${cert ? 's' : ''}://${service.loadBalancer.loadBalancerDnsName}/api/messages`,
      description: 'Paste this URL into the Azure Bot messaging endpoint (HTTPS is required).',
    })
  }
}
