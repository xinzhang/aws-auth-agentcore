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
 *     --context botTenantId=... \
 *     --context domainName=bot.example.com
 *
 * The bot secret must already exist in SSM Parameter Store (SecureString):
 *   /agentcore/teams-bot/client-secret = <Entra secret Value>
 */
import * as path from 'node:path'
import * as cdk from 'aws-cdk-lib'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as ecs from 'aws-cdk-lib/aws-ecs'
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns'
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as ssm from 'aws-cdk-lib/aws-ssm'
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
    const botSecretParam = (this.node.tryGetContext('botSecretParam') as string | undefined) ?? '/agentcore/teams-bot/client-secret'
    const authMode = (this.node.tryGetContext('authMode') as string | undefined) ?? 'iam'
    const qualifier = (this.node.tryGetContext('qualifier') as string | undefined) ?? 'DEFAULT'
    // Hostname covered by the ACM certificate (e.g. bot.example.com). You point it at the ALB with a CNAME.
    const domainName = this.node.tryGetContext('domainName') as string | undefined
    if (authMode !== 'iam' && authMode !== 'jwt') {
      throw new Error(`authMode must be "iam" or "jwt", got "${authMode}"`)
    }
    if (certificateArn && !domainName) {
      throw new Error('certificateArn requires --context domainName=<hostname on the certificate>; the ALB DNS name will not match your certificate')
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
    })

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED })

    // SecureString (created once with the CLI); ECS resolves it into the container env at task start.
    const botSecret = ssm.StringParameter.fromSecureStringParameterAttributes(this, 'BotSecret', {
      parameterName: botSecretParam,
    })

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
      // Build for ARM64 explicitly (native on Apple Silicon, Graviton Fargate is cheaper) and run the task on ARM64 below.
      platform: ecrAssets.Platform.LINUX_ARM64,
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
      // Keep the single task up during deploys (start new, then stop old).
      minHealthyPercent: 100,
      publicLoadBalancer: true,
      listenerPort: cert ? 443 : 80,
      certificate: cert,
      redirectHTTP: !!cert,
      taskImageOptions: {
        image,
        containerPort: 3978,
        environment,
        secrets: {
          clientSecret: ecs.Secret.fromSsmParameter(botSecret),
          MicrosoftAppPassword: ecs.Secret.fromSsmParameter(botSecret),
        },
        taskRole,
        family: 'agentcore-teams-bot',
      },
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      circuitBreaker: { rollback: true },
    })

    service.targetGroup.configureHealthCheck({
      path: '/api/health',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(30),
    })


    new cdk.CfnOutput(this, 'LoadBalancerDnsName', {
      value: service.loadBalancer.loadBalancerDnsName,
      description: domainName ? `Create a DNS CNAME: ${domainName} -> this value` : 'ALB DNS name',
    })
    const httpsHost = cert && domainName ? domainName : undefined
    new cdk.CfnOutput(this, 'MessagingEndpoint', {
      value: httpsHost
        ? `https://${httpsHost}/api/messages`
        : `http://${service.loadBalancer.loadBalancerDnsName}/api/messages`,
      description: httpsHost
        ? 'Paste this URL into the Azure Bot messaging endpoint (after the CNAME resolves).'
        : 'HTTP only - Azure Bot will reject it. Deploy with certificateArn + domainName.',
    })
  }
}
