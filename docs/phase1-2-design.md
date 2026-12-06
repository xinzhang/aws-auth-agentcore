# AgentCore Runtime inbound OAuth PoC：Phase 1（Cognito）与 Phase 2（Entra ID）设计

> 版本：2026-12-06（Sydney 时间）· 个人可复用 demo，部署在自己的 AWS 账号和自己的 Microsoft tenant 上。
> 一句话：浏览器只拿 httpOnly 的加密 session cookie；Next.js 服务端从 session 里取出 IdP 签发的 **access token**，用 `Authorization: Bearer` 直接调 AgentCore Runtime 的 `InvokeAgentRuntime`。Runtime 上的 `customJWTAuthorizer` 负责验 token，agent 从已经验过的 JWT 里读出用户身份。

## 1. 目标与成功标准

| # | 标准 | 怎么验证 |
|---|---|---|
| 1 | 不带 token 调 runtime 返回 **401** | `scripts/invoke-runtime.sh`（不设 TOKEN），本地 E2E #1 |
| 2 | 带有效 token 返回**流式** echo | 网页聊天，本地 E2E #2 / #17 |
| 3 | agent 能看到**是谁**在调用（Cognito 看 `sub`/`username`，Entra 看 `oid`/`preferred_username`） | 网页上的 identity 面板，本地 E2E #3 / #8 / #18 |
| 4 | client_id 不对、aud 不对、token 过期、签名不对、issuer 不对，都返回 **401** | 本地 E2E #4–#7、#9–#11 |
| 5 | 换 IdP 不用改架构：同一份 Next.js 和 agent 代码，只换 env 和 runtime | Phase 2 只多一个 `AgentCorePoc-Entra` stack，web 端改 `AUTH_PROVIDER=entra` |

## 2. 架构

```mermaid
flowchart LR
  subgraph Browser
    UI[Chat 页面<br/>只有 httpOnly session cookie]
  end
  subgraph Local["Next.js 16（本机 localhost:3000）"]
    AJ[Auth.js v5<br/>/api/auth/*]
    API[/api/chat<br/>服务端取 access token/]
  end
  subgraph IdP
    COG[(Amazon Cognito<br/>User Pool + Hosted UI)]
    ENT[(Microsoft Entra ID<br/>自己的 tenant)]
  end
  subgraph AWS["AWS ap-southeast-2"]
    R1[AgentCore Runtime<br/>agentcore_poc_cognito_echo<br/>JWT: allowedClients]
    R2[AgentCore Runtime<br/>agentcore_poc_entra_echo<br/>JWT: allowedAudience]
    S3[(S3 CDK asset<br/>main.py ZIP)]
    CW[(CloudWatch Logs / X-Ray)]
  end
  UI -->|1 登录| AJ
  AJ <-->|2 OIDC auth code + PKCE| COG
  AJ <-->|2' OIDC auth code + PKCE| ENT
  UI -->|3 POST /api/chat（cookie）| API
  API -->|4 Bearer access token<br/>InvokeAgentRuntime| R1
  API -->|4' Bearer access token| R2
  R1 -. 拉 JWKS 验签 .-> COG
  R2 -. 拉 JWKS 验签 .-> ENT
  S3 --> R1 & R2
  R1 & R2 --> CW
```

组件和代码位置：

| 组件 | 代码 | 说明 |
|---|---|---|
| Echo agent | `packages/agent/main.py` | Python 标准库实现 AgentCore HTTP 协议契约（`GET /ping`、`POST /invocations`，端口 8080），用 SSE 流式返回 `echo: <prompt>`，再返回一条 identity 事件 |
| Runtime construct | `infra/lib/echo-agent-runtime.ts` | 封装 L1 `CfnRuntime`（`AWS::BedrockAgentCore::Runtime`）、执行角色、代码 asset |
| Phase 1 stack | `infra/lib/cognito-stack.ts` | Cognito User Pool、Hosted UI 域名、confidential app client，加上 Cognito 版 runtime |
| Phase 2 stack | `infra/lib/entra-stack.ts` | Entra 版 runtime（只有传了 `entraTenantId` 和 `entraAppId` 才会 synth） |
| Web | `apps/web/` | Next.js App Router + Auth.js v5；`AUTH_PROVIDER=cognito|entra` 切换 IdP |
| 本地测试 | `tools/local-test/` | mock OIDC + mock AgentCore + 真实 agent + 真实 Next.js |

## 3. 认证时序

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户（浏览器）
  participant N as Next.js + Auth.js（服务端）
  participant I as IdP（Cognito / Entra）
  participant R as AgentCore Runtime（customJWTAuthorizer）
  participant A as Echo agent（main.py）
  U->>N: 点 Sign in
  N->>U: 302 到 IdP /authorize（state + PKCE code_challenge；Entra 时带 scope api://<appId>/access_as_user）
  U->>I: 登录（Cognito Hosted UI / Microsoft 登录页）
  I->>U: 302 回 /api/auth/callback/<provider>?code=...
  U->>N: callback
  N->>I: code + code_verifier + client_secret 换 token
  I-->>N: id_token、access_token、refresh_token
  N-->>U: Set-Cookie authjs.session-token（JWE 加密，HttpOnly，SameSite=Lax）
  Note over U,N: 浏览器能读到的 /api/auth/session 里没有任何 token
  U->>N: POST /api/chat {prompt, sessionId}（cookie）
  N->>N: getToken() 解密 cookie，取出 access_token
  N->>R: POST /runtimes/{ARN}/invocations?qualifier=DEFAULT<br/>Authorization: Bearer access_token<br/>X-Amzn-Bedrock-AgentCore-Runtime-Session-Id
  R->>I: 按 discoveryUrl 拿 issuer 和 jwks_uri（有缓存）
  R->>R: 验签名、iss、exp，Cognito 再查 client_id，Entra 再查 aud
  alt token 不合法
    R-->>N: 401 + WWW-Authenticate: Bearer resource_metadata=...
    N-->>U: 401（把原因透传给页面）
  else 合法
    R->>A: 转发请求（allow-list 了 Authorization header）
    A-->>R: SSE：chunk…、identity{claims}、done
    R-->>N: 流式响应
    N-->>U: 原样转发流
  end
```

## 4. 关键设计决策与取舍

### 4.1 Auth.js 跑在服务端，不用 SPA（Amplify Auth / MSAL.js）
- **选了**：Next.js 服务端用 Auth.js 跑 OIDC confidential client（有 client secret 和 PKCE），token 加密后放在 httpOnly cookie 里，`session()` 回调故意不把 access token 交给浏览器。本地 E2E #16 专门断言了 `/api/auth/session` 里没有 `eyJ`、`accessToken`、`refreshToken`。
- **好处**：页面有 XSS 也偷不到 token；换 IdP 只是换 provider 配置；企业安全评审一般更容易过。
- **代价**：多一个服务端要部署（正式环境放 ECS/Fargate、App Runner 或 Amplify Hosting）；流式响应要经服务端转发一跳，PoC 里实测没有问题。
- **注意 cookie 大小**：JWT session 里放了 access token 和 refresh token。Entra 的 token 比较大，Auth.js 会自动把 cookie 拆成多段（`.0`、`.1`）。用户量大的话应该换成 database session，或者用 Redis 存 token。

### 4.2 每个 IdP 一个 runtime；IAM 调用和 JWT 调用分开
- 官方文档写明：同一个 AgentCore Runtime **要么用 IAM SigV4，要么用 JWT bearer，不能同时用**（[runtime-oauth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)）。一个 `customJWTAuthorizer` 也只有一个 `discoveryUrl`，所以 Cognito 和 Entra 各建一个 runtime，代码完全一样。
- 已有 IAM 调用方（比如 CodeBuild、后台 job）的话，再单独部署一个 IAM 版 runtime，或者用不同的 runtime 版本或 endpoint，不要去改 JWT 版 runtime 的认证方式。
- CDK 里两个 stack 共用 `EchoAgentRuntime` construct。Phase 2 就是多一个 stack，Phase 1 一行都不用动。

### 4.3 Cognito 用 `allowedClients`，Entra 用 `allowedAudience`
| | Cognito access token | Entra v2 access token |
|---|---|---|
| 客户端标识 | `client_id` | `azp`（**不是** `client_id`） |
| audience | **没有 `aud`** | `aud` = app 的 Application (client) ID（GUID） |
| scope | `scope`（空格分隔） | `scp` |
| issuer | `https://cognito-idp.<region>.amazonaws.com/<poolId>` | `https://login.microsoftonline.com/<tenantId>/v2.0` |
| authorizer 配置 | `allowedClients: [clientId]` | `allowedAudience: [appId]` |

- Entra 的 `allowedScopes` 我**故意没配**：AgentCore 查的是 `scope` claim，Entra 用的是 `scp`。真要按 scope 限制，可以用 `customClaims`（CFN 的 `CustomClaims`，claim 名填 `scp`）。PoC 里没用，留给下一步。
- v1 和 v2 的区别：如果 app manifest 没设 `requestedAccessTokenVersion: 2`，Entra 默认发 **v1** token，`iss` 是 `https://sts.windows.net/<tid>/`，`aud` 是 `api://<appId>`，跟 v2 的 discoveryUrl 对不上，结果就是 401。CDK 提供了 `-c entraTokenVersion=1` 作为兜底（会用 v1 discovery URL 加 `api://` audience），但推荐 v2。本地 E2E #10 模拟的就是这种不匹配。
- CDK construct 会拒绝既没有 `allowedClients` 也没有 `allowedAudience` 的配置，否则同一个 issuer 签发的任何 token（比如同一个 tenant 里别的 app 的 token）都能调进来。

### 4.4 agent 怎么拿到用户身份
- Runtime 配了 `RequestHeaderConfiguration.RequestHeaderAllowlist: ["Authorization"]`。按[官方文档](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-header-allowlist.html)，只有配了 `customJWTAuthorizer` 的 runtime 才能透传 `Authorization`。
- agent 只做 base64 **解码**，不重复验签，因为 AgentCore 已经验过了。所以这个 agent **只能**部署在 JWT 版 runtime 后面；放到 IAM runtime 上，header 里的东西不可信。
- 正式环境里，如果 agent 要代表用户去调下游（Graph、SharePoint），应该用 AgentCore Identity 的 `GetWorkloadAccessTokenForJWT` 加 outbound credential provider，或者走 Entra OBO，不要把用户 token 直接往下传。执行角色已经预留了 `GetWorkloadAccessToken*` 权限。

### 4.5 打包：direct code deploy（ZIP），不用容器
- CFN 现在支持 `AgentRuntimeArtifact.CodeConfiguration`（S3 ZIP，`Runtime: PYTHON_3_13`，`EntryPoint: ["main.py"]`）。agent 只用标准库，ZIP 里只有一个 `main.py`，**部署不需要 Docker**，也不用交叉编译 ARM64 wheel。
- 官方对比：direct code 最大 250 MB，新建 session 的速度 25 个/秒，容器是 1.6 个/秒；容器方式要自己负责 base image 的补丁（[direct code deploy](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-code-deploy.html)）。
- 保留了 `-c artifact=container`：`packages/agent/Dockerfile`（`linux/arm64`），走 CDK `DockerImageAsset` 推到 ECR。以后要加 Strands 或 LangGraph 这类重依赖，可以切过去。
- 我没用 `bedrock-agentcore` Python SDK 的 `BedrockAgentCoreApp`：它会带进 starlette、uvicorn、pydantic 这些依赖，ZIP 里就得放 ARM64 wheel。echo 场景直接实现 HTTP 契约最简单。真接 LLM 时再换 SDK，接口契约不变。

### 4.6 L1 `CfnRuntime`，不用 alpha L2
- `aws-cdk-lib` 2.278.0 里有稳定的 `aws_bedrockagentcore.CfnRuntime`。`@aws-cdk/aws-bedrock-agentcore-alpha`（2.278.0-alpha.0）也有，但 alpha 的 API 随时可能有 breaking change。这个 PoC 要给人照着复现，所以选 L1，属性和 CFN 文档一一对应，排错时直接对照 CFN reference 就行。

### 4.7 网络：PUBLIC 还是 VPC
- **Inbound（谁能调 runtime）**：不管选哪种 network mode，调用入口都是公网 endpoint `bedrock-agentcore.<region>.amazonaws.com`。唯一的防线就是 JWT 校验，所以 `allowedClients`/`allowedAudience` 必须收紧，Entra 那边再打开 Assignment required。要只走内网，可以用 interface VPC endpoint（PrivateLink），新版 CFN 的 `CustomJWTAuthorizer` 里也有 `PrivateEndpoint`、`PrivateEndpointOverrides`。
- **Outbound（agent 往外连）**：PoC 用 `PUBLIC`，由 AWS 托管网络，不用建 VPC，也不收 NAT 费用。正式环境要访问私有资源或者有出站审计要求的话，用 `NetworkMode: VPC`，配上自己的 subnet 和 SG，出站走 NAT、TGW 或 VPC endpoint。
- **WAF、限流、自定义域名**：AgentCore endpoint 本身挂不了 WAF。这个 PoC 的调用方是 Next.js 服务端，可以把限流放在 Next.js 或者它前面的 ALB/CloudFront 上；浏览器本来也不直接碰 AgentCore。

### 4.8 安全加固清单（PoC 已做 / 正式环境再做）
| 项 | PoC | 正式环境 |
|---|---|---|
| token 不进浏览器 | ✅ 有 E2E 断言 | — |
| session cookie 是 HttpOnly + SameSite=Lax；https 下自动加 `__Secure-` 前缀和 Secure | ✅ | 设置 `AUTH_URL=https://...` |
| OIDC auth code + PKCE + state | ✅ | — |
| Cognito 关闭自助注册，只能由管理员建用户；密码最少 12 位 | ✅ | 打开 MFA 和 threat protection |
| client secret 不放进 stack outputs | ✅ 用命令去取（有 jest 断言） | 放 Secrets Manager，ECS 注入 |
| 执行角色 trust policy 加 `aws:SourceAccount`/`aws:SourceArn`，防 confused deputy | ✅ | 再收紧到具体的 runtime ARN |
| runtime 不接受没有 client/aud 限制的 authorizer | ✅ 有 construct 校验 | 加 `customClaims`（比如 `scp`、`roles`、`groups`） |
| Entra：single-tenant、Assignment required、Conditional Access | 文档里写了步骤 | 必做 |
| 日志里不打印 token | ✅ agent 只回显白名单里的 claim | — |
| 限流、WAF | ❌ | ALB/CloudFront 加 WAF |

## 5. Region 与 preview 情况（2026-12-05 核对）
- [AgentCore Supported Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)：**Asia Pacific (Sydney) ap-southeast-2 支持** AgentCore Runtime（microVMs V1 和 V2 ARM64）、Identity、Gateway、Memory、Observability。所以默认 region 是 `ap-southeast-2`（`infra/cdk.json` 的 `region`，可以用 `-c region=us-east-1` 覆盖）。
- Cognito Hosted UI 和 Entra 都不受 region 限制。
- 这个 PoC 用到的 Runtime、JWT authorizer、header allowlist、direct code deploy，CFN reference 和开发者指南里都是正式文档，没有标 preview。CFN 里比较新的属性（`PrivateEndpoint`、`AllowedWorkloadConfiguration`、`FilesystemConfigurations`、`HooksConfiguration`、`PlatformVersion`）这个 PoC 没用到。我没有逐个核对它们的 GA 状态，用之前要看文档有没有 preview 标记。
- `@aws-cdk/aws-bedrock-agentcore-alpha` 是 **alpha**（实验性），这个 PoC 不依赖它。
- Auth.js v5 在 npm 上仍然是 `beta` tag（这里锁的是 `5.0.0-beta.32`）。v5 已经被广泛使用，但严格来说还没 GA。锁死版本号可以避免 beta 之间的 breaking change。

## 6. 成本（PoC 量级）
- **AgentCore Runtime**：按实际消耗计费，空闲不收钱。[定价页](https://aws.amazon.com/bedrock/agentcore/pricing/)（microVMs v2，ARM，consumption）：CPU 每 vCPU-hour US$0.1276，内存每 GB-hour US$0.0169；等 I/O 的时候不算 CPU。echo 一次请求只有毫秒级 CPU，加上 session 空闲 5 分钟后回收（`idleRuntimeSessionTimeout: 300`），测几百次基本是几美分的量级。
- **Cognito**：Lite/Essentials 每月有免费的 MAU 额度，几个测试用户等于免费。
- **S3、CloudWatch Logs**：CDK asset 只有几 KB，日志很少，可以忽略。
- **Entra ID Free**：免费。Phase 3 要用 Teams 的话，Microsoft 365 Business Basic 按月付大约 A$12.60/人/月（不含 GST），这个 tenant 也可以直接拿来做 Phase 2。
- 不用的时候 `cdk destroy`，就没有任何持续费用。CDK bootstrap 的 S3 桶和 ECR 仓库会留下来，几乎不花钱。

## 7. 不在本 PoC 范围
- 真正接 LLM（Bedrock 模型调用）、Memory、Gateway、outbound OAuth（OBO）。
- Teams 和 Copilot 入口（Phase 3/4），另外出文档。
- 把 Next.js 部署到云上（目前只在本机 `localhost:3000` 跑）。
- WebSocket 双向流（Runtime 支持，这里只用了 HTTP SSE）。

## 8. 出处
- CFN：[AWS::BedrockAgentCore::Runtime](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-bedrockagentcore-runtime.html)，以及 [CustomJWTAuthorizerConfiguration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-runtime-customjwtauthorizerconfiguration.html)、[CodeConfiguration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-runtime-codeconfiguration.html)、[RequestHeaderConfiguration](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-runtime-requestheaderconfiguration.html)
- AgentCore：[Inbound / Outbound Auth（runtime-oauth）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)、[Header allowlist](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-header-allowlist.html)、[Direct code deployment](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-code-deploy.html)、[Supported Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)、[VPC](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html)、[Entra IdP 配置](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-idp-microsoft.html)、[定价](https://aws.amazon.com/bedrock/agentcore/pricing/)
- 官方示例：[awslabs/agentcore-samples：Entra inbound 检查](https://github.com/awslabs/agentcore-samples/tree/main/01-features/05-authenticate-and-authorize/01-inbound-auth/02-inbound-auth-EntraID)、[Entra OBO runtime（含 ENTRA_SETUP.md）](https://github.com/awslabs/agentcore-samples/tree/main/01-features/05-authenticate-and-authorize/04-entra-obo-mcp-runtime)
- Auth.js：[Cognito provider](https://authjs.dev/getting-started/providers/cognito)、[Microsoft Entra ID provider](https://authjs.dev/getting-started/providers/microsoft-entra-id)
- Microsoft：[App manifest（`requestedAccessTokenVersion`）](https://learn.microsoft.com/en-us/entra/identity-platform/reference-microsoft-graph-app-manifest)、[Access token claims（v1 和 v2 的区别）](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference)
