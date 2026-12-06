import * as path from 'path';
import { Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as ecrassets from 'aws-cdk-lib/aws-ecr-assets';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import { Construct } from 'constructs';

export type ArtifactMode = 'code' | 'container';

/** Inbound JWT authorizer settings (maps 1:1 to CustomJWTAuthorizerConfiguration). */
export interface JwtAuthorizerProps {
  /** OIDC discovery URL; must end with /.well-known/openid-configuration */
  readonly discoveryUrl: string;
  /** Validated against the `client_id` claim (Cognito access tokens have no `aud`). */
  readonly allowedClients?: string[];
  /** Validated against the `aud` claim (Entra access tokens). */
  readonly allowedAudience?: string[];
  /** Validated against the `scope` claim (space-delimited, Cognito style). */
  readonly allowedScopes?: string[];
}

export interface EchoAgentRuntimeProps {
  /** Runtime name, pattern [a-zA-Z][a-zA-Z0-9_]{0,47} */
  readonly runtimeName: string;
  readonly jwtAuthorizer: JwtAuthorizerProps;
  /** 'code' = direct code deploy (ZIP on S3, no Docker needed). 'container' = ARM64 image in ECR. */
  readonly artifact?: ArtifactMode;
  readonly description?: string;
}

const AGENT_DIR = path.join(__dirname, '..', '..', 'packages', 'agent');

/**
 * One AgentCore Runtime hosting the stdlib echo agent, protected by a
 * customJWTAuthorizer (JWT inbound auth). A runtime is either IAM (SigV4)
 * OR JWT, never both — so every IdP gets its own runtime.
 */
export class EchoAgentRuntime extends Construct {
  readonly runtime: agentcore.CfnRuntime;
  readonly role: iam.Role;
  readonly runtimeArn: string;
  readonly runtimeId: string;

  constructor(scope: Construct, id: string, props: EchoAgentRuntimeProps) {
    super(scope, id);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(props.runtimeName)) {
      throw new Error(`Invalid runtimeName '${props.runtimeName}' (pattern [a-zA-Z][a-zA-Z0-9_]{0,47})`);
    }
    const a = props.jwtAuthorizer;
    if (!a.allowedClients?.length && !a.allowedAudience?.length) {
      throw new Error('JWT authorizer needs allowedClients and/or allowedAudience, otherwise any token from the issuer is accepted');
    }
        const stack = Stack.of(this);
    const ACCOUNT = stack.account, REGION = stack.region, PARTITION = stack.partition;
    const mode: ArtifactMode = props.artifact ?? 'code';

    // Execution role assumed by AgentCore Runtime (confused-deputy protected).
    this.role = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': ACCOUNT },
          ArnLike: { 'aws:SourceArn': `arn:${PARTITION}:bedrock-agentcore:${REGION}:${ACCOUNT}:*` },
        },
      }),
      description: `Execution role for AgentCore Runtime ${props.runtimeName}`,
    });
    this.role.addToPolicy(new iam.PolicyStatement({
      sid: 'Logs',
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
      resources: [`arn:${PARTITION}:logs:${REGION}:${ACCOUNT}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    this.role.addToPolicy(new iam.PolicyStatement({
      sid: 'LogGroupsDescribe', actions: ['logs:DescribeLogGroups'],
      resources: [`arn:${PARTITION}:logs:${REGION}:${ACCOUNT}:log-group:*`],
    }));
    this.role.addToPolicy(new iam.PolicyStatement({
      sid: 'Tracing',
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets'],
      resources: ['*'],
    }));
    this.role.addToPolicy(new iam.PolicyStatement({
      sid: 'Metrics', actions: ['cloudwatch:PutMetricData'], resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } },
    }));
    this.role.addToPolicy(new iam.PolicyStatement({
      sid: 'WorkloadIdentity',
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetWorkloadAccessTokenForUserId'],
      resources: [
        `arn:${PARTITION}:bedrock-agentcore:${REGION}:${ACCOUNT}:workload-identity-directory/default`,
        `arn:${PARTITION}:bedrock-agentcore:${REGION}:${ACCOUNT}:workload-identity-directory/default/workload-identity/*`,
      ],
    }));

    let artifact: agentcore.CfnRuntime.AgentRuntimeArtifactProperty;
    if (mode === 'code') {
      const asset = new s3assets.Asset(this, 'AgentCode', {
        path: AGENT_DIR,
        exclude: ['test_*.py', '__pycache__', '.pytest_cache', 'Dockerfile', '.dockerignore', 'requirements.txt', 'pyproject.toml', 'uv.lock', '.venv', '*.egg-info', '.gitignore'],
      });
      asset.grantRead(this.role);
      artifact = {
        codeConfiguration: {
          code: { s3: { bucket: asset.s3BucketName, prefix: asset.s3ObjectKey } },
          runtime: 'PYTHON_3_13',
          entryPoint: ['main.py'],
        },
      };
    } else {
      const image = new ecrassets.DockerImageAsset(this, 'AgentImage', {
        directory: AGENT_DIR,
        platform: ecrassets.Platform.LINUX_ARM64,
      });
      image.repository.grantPull(this.role);
      artifact = { containerConfiguration: { containerUri: image.imageUri } };
    }

    this.runtime = new agentcore.CfnRuntime(this, 'Runtime', {
      agentRuntimeName: props.runtimeName,
      description: props.description ?? 'Echo agent (inbound OAuth PoC)',
      roleArn: this.role.roleArn,
      agentRuntimeArtifact: artifact,
      protocolConfiguration: 'HTTP',
      networkConfiguration: { networkMode: 'PUBLIC' },
      authorizerConfiguration: {
        customJwtAuthorizer: {
          discoveryUrl: a.discoveryUrl,
          allowedClients: a.allowedClients,
          allowedAudience: a.allowedAudience,
          allowedScopes: a.allowedScopes,
        },
      },
      // Pass the (already validated) bearer token through so the agent can read user claims.
      requestHeaderConfiguration: { requestHeaderAllowlist: ['Authorization'] },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 1800 },
      environmentVariables: { ECHO_STREAM_DELAY: '0.05' },
      tags: { project: 'agentcore-auth-poc' },
    });
    // Role + its inline policy must exist before AgentCore validates the runtime.
    this.runtime.node.addDependency(this.role);

    this.runtimeArn = this.runtime.attrAgentRuntimeArn;
    this.runtimeId = this.runtime.attrAgentRuntimeId;
  }
}
