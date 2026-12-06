# Phase 3–4 设计文档：把 AgentCore Runtime 接到 Microsoft Teams 与 Microsoft 365 Copilot

**状态：** 设计文档（已对照 2026-12-05 的 Microsoft Learn 与 AWS 官方文档核验）。Phase 3 附可在本机手动部署的代码原型；Phase 4 只出文档，原型里的 Copilot manifest 入口标为 **未测试**。  
**读者：** 个人 AWS 账号 + 个人 Microsoft 365 Business Basic tenant 上的可复用演示。基础设施用 CDK（TypeScript）在本机 `cdk deploy`，不走 GitHub Actions。  
**后端：** Phase 1–2 已经准备好的 Python echo agent，跑在 Amazon Bedrock AgentCore Runtime 上。同一个 Runtime 有两个 endpoint / version：一个走 IAM SigV4，一个走 Entra JWT（`customJWTAuthorizer`）。Region 为 **ap-southeast-2**（Asia Pacific (Sydney)）。AgentCore Runtime、Identity、Memory、Gateway 在该 Region 均已列出为可用。

---

## 1. 先讲结论

1. **Phase 3（Teams chat）是这次要动手的部分。** 在个人 Microsoft 365 Business Basic tenant 里建 Azure Bot，把 messaging endpoint 放在 AWS（推荐 ECS/Fargate），用 Microsoft 365 Agents SDK（TypeScript）校验 Bot Framework 的入站 JWT，再去调 AgentCore。先跑通 **IAM 简单路径**（把 `aadObjectId` 当用户标识），再加 **Teams SSO → 用户 Entra token → JWT Runtime**。
2. **Phase 4（Copilot）这次只出文档，不花钱去测。** 有两条完全不同的链路，不要混在一起：
   - **Custom engine agent：复用 Phase 3 的 Teams 链路。** 同一份 bot 代码、同一个 Azure Bot、同一个 AWS messaging endpoint、后面还是调同一个 AgentCore。差别几乎只在 Teams app manifest 里增加 `copilot` scope 和 `copilotAgents.customEngineAgents`。等以后有 Copilot license 再打开即可。原型已经把这段 manifest 写上了，但明确标为未测试。
   - **Declarative agent / API plugin / Copilot Studio：另一条链路。** 编排权在 Copilot（或 Copilot Studio），AgentCore 退化成一个被调用的工具（REST、MCP 或 A2A），不再是对话的主体。认证、超时、流式输出的处理方式都不同。这条路本次不做代码。
3. **SDK 选 Microsoft 365 Agents SDK（TypeScript），不要用旧的 Bot Framework SDK。** 后者已 archived，support ticket 自 2025-12-31 起不再受理。Teams SDK（原 Teams AI Library）适合深度用 Teams 协作功能的场景；要同时面向 Teams 和 Copilot，官方推荐 Agents SDK。
4. **Messaging endpoint 推荐 ECS/Fargate + ALB，不推荐把「在一个请求里等 AgentCore 跑完」直接挂在 API Gateway + Lambda 上。** 原因见第 4.2 节：Teams 会在约 15 秒后重试，而 Lambda 在返回 200 之后就会结束，不适合「先应答、再在同一进程里流式回写」。
5. **身份上，PoC 先 IAM，目标形态是 SSO + JWT Runtime。** IAM 路径快，但 agent 拿不到经过 IdP 校验的用户 token，也就没法安全地代表用户去调 Graph / SharePoint。正式一点的做法是 Teams SSO 拿到用户 token，必要时用 OBO 换成 Phase 2 那个 API scope，再调 JWT Runtime；下游 API 用 AgentCore Identity outbound（含 `ON_BEHALF_OF_TOKEN_EXCHANGE`）。

---

## 2. 范围与前提

**在范围内**

- 把已有的 AgentCore echo agent 暴露给 Teams 一对一聊天（Phase 3）。
- 说明如何用同一套代码在以后发布为 Microsoft 365 Copilot 的 custom engine agent（Phase 4，文档 + 未测试的 manifest）。
- 对比 Copilot 的其他接入方式（declarative agent、API plugin、Copilot Studio + connector / MCP / A2A）。
- 个人 tenant 的开通步骤、费用、Azure Bot 与 Teams 上传。

**不在范围内**

- 这次不部署、不连任何 AWS 账号（CDK 由你在本机手动跑）。
- 不实现真实的 Graph / SharePoint 业务，只把身份和调用链路设计清楚。
- 不做语音、Channel / Meeting 深度协作、Adaptive Card 复杂交互。
- 不购买、不测试 Microsoft 365 Copilot license。

**前提（来自 Phase 1–2）**

- AgentCore Runtime 已能被 IAM 调用，也能被 Entra JWT 调用（两个 version / endpoint，因为同一个 Runtime version 不能同时开 IAM 和 JWT）。
- Echo agent 的协议是：`POST /invocations`，JSON body 含 `prompt`（必须是字符串），以 SSE 返回 `data: {"type":"chunk","text":"..."}`，最后有 `identity` 和 `done` 事件。JWT 路径下，Runtime 会把已校验的 `Authorization` 头转给 agent。

---

## 3. 总体架构

```mermaid
flowchart TB
  subgraph p12 [Phase 1 / 2 已有]
    Echo[Python echo agent<br/>AgentCore Runtime]
    IamEP[IAM 认证 endpoint]
    JwtEP[JWT 认证 endpoint<br/>customJWTAuthorizer / Entra]
    Echo --- IamEP
    Echo --- JwtEP
  end

  subgraph p3 [Phase 3：要搭建]
    User[用户在 Teams 里发消息]
    Teams[Microsoft Teams]
    ABS[Azure Bot Service]
    EP[AWS messaging endpoint<br/>ECS/Fargate + ALB<br/>M365 Agents SDK]
    User --> Teams
    Teams -->|Bot Connector HTTPS POST| ABS
    ABS -->|/api/messages + Bot Framework JWT| EP
    EP -->|路径 A：IAM SigV4 + aadObjectId| IamEP
    EP -->|路径 B：SSO 得到的 Entra token| JwtEP
  end

  subgraph p4a [Phase 4 custom engine agent：同一条链路，未测试]
    CopilotUI[Microsoft 365 Copilot Chat]
    CopilotUI -->|同一 Azure Bot / 同一 endpoint| ABS
  end

  subgraph p4b [Phase 4 另一条链路：本次只文档]
    Studio[Declarative agent / Copilot Studio]
    Studio -->|Copilot 编排，AgentCore 当工具<br/>API / MCP / A2A| Echo
  end
```

关键点：Teams 和「custom engine agent 出现在 Copilot 里」共享 Phase 3 这一跳；「Copilot 自己编排、把 AgentCore 当 tool」是另一跳。

---

## 4. Phase 3：Microsoft Teams chat

### 4.1 需要的微软侧资源

要让 Teams 把消息打到 AWS，需要三样东西，都建在**同一个**个人 Microsoft 365 Business Basic tenant 里。

**1. Entra app registration（single-tenant）**

- 支持的账户类型选「只限本组织」。
- 记下 Application (client) ID 和 Directory (tenant) ID。
- 建一个 client secret（或证书），放到 AWS Secrets Manager，不要写进代码。
- 以后做 SSO 时，再 Expose an API，Application ID URI 典型写法是 `api://botid-<BOT_APP_ID>`，并加 scope；manifest 里设 `accessTokenAcceptedVersion = 2`，以便发 v2 token。
- 对 v2 access token，AgentCore 的 `discoveryUrl` 用 `https://login.microsoftonline.com/<tenantId>/v2.0/.well-known/openid-configuration`，`allowedAudience` 填 Application ID。v1 token 的 discovery URL 没有 `/v2.0/` 这一段。详见 [AgentCore 的 Entra 配置](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-idp-microsoft.html)。

**2. Azure Bot 资源**

- 需要一个 Azure 订阅，并且这个订阅要和上述 M365 tenant 关联（用同一套 admin 账号，在 Azure 里切到这个 Entra 目录）。
- 按 [在 Azure 门户创建 Azure Bot](https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart?view=azure-bot-service-4.0) 创建；Type of App 选 Multi Tenant 或 Single Tenant 时，个人演示用 **Single Tenant**。
- Messaging endpoint 填 `https://<你的 AWS 域名>/api/messages`（必须是公网可达的 HTTPS）。
- 打开 Teams 通道。Azure Bot 的标准 Teams 通道本身不按消息收费。
- 做 SSO 时，在 Bot 上建一个 OAuth connection，Token Exchange URL 指向上面的 Application ID URI。

**3. Teams app manifest（schema 1.21 或更高）**

- `bots[0].botId` 等于 Azure Bot / Entra app 的 Application ID。
- Phase 3 测试至少要有 `personal` scope。`groupChat` / `team` 可先不加：SSO 在 channel scope 里不受支持，见 [Teams bot SSO 概述](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/authentication/bot-sso-overview)。
- Phase 4 预留（未测试）：再加 `copilot` scope，以及 `copilotAgents.customEngineAgents`，且必须包含 `personal`。见 [把 agent 启用到 Microsoft 365 Copilot](https://learn.microsoft.com/en-us/microsoftteams/platform/m365-apps/enable-agent-app-copilot)。Custom engine agent 要求 manifest 1.21+，见 [Custom Engine Agents 概述](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/overview-custom-engine-agent)。

打包 `manifest.json` + `color.png`（192×192）+ `outline.png`（32×32）为 zip，在 Teams 里 Upload a custom app。管理员需先打开 Upload custom apps，最长可能要 24 小时才生效，见 [准备 Microsoft 365 tenant](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/prepare-your-o365-tenant)。

### 4.2 Messaging endpoint 放在 AWS：三种宿主的取舍

Bot Framework 的入站模型不是「把 HTTP 响应流式回给调用方」。Microsoft 把 activity POST 到你的 `/api/messages`；你应当尽快返回 200，然后通过 Bot Connector（`serviceUrl`）再把回复、informative update、流式气泡 POST 回去。这直接决定宿主怎么选。

| 宿主 | 延迟与超时 | 流式 / 长回复 | 运维 | 建议 |
|---|---|---|---|---|
| API Gateway + Lambda | REST 默认集成超时 29 秒，可申请提高到更长；HTTP API 仍约 30 秒。更麻烦的是：你必须在约 15 秒内结束入站 HTTP，否则 Teams 会重试，出现重复消息（[活动处理说明](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/activities-handlers)）。Lambda 在返回 200 后进程就结束了，不能在同一 invocation 里继续往 Connector 推流。 | 只能做成「先入队（SQS / EventBridge），第二个 Lambda 再调 AgentCore 并主动发消息」。首字延迟会多一跳，实现也更碎。API Gateway 虽已支持 Lambda response streaming，但对 Bot Connector 这种「入站短、出站另走」的模式帮助有限。 | 省事、便宜 | 只适合「回一个短文本就结束」的实验，不适合这次要验证的流式 echo。 |
| App Runner | 请求超时默认较短（常见为 120 秒量级）。若在 handler 返回前起后台任务，要自己保证实例不会因请求结束而被回收。 | 长进程模型比 Lambda 好，但仍不如自己管的 ECS 服务清晰。 | 部署简单，VPC / 出站控制弱一些 | 个人快速演示可用，正式环境不如 Fargate 好控。 |
| **ECS/Fargate + ALB** | ALB 空闲超时可调（60–4000 秒）。进程常驻：handler 可以先 `sendActivity` 一个「正在思考」，马上结束入站 HTTP，再在同一进程里消费 AgentCore 的 SSE，并把 chunk 写成 Teams streaming 消息。 | 最贴合 Bot 的编程模型。TLS 用 ACM 证书挂在 ALB 上。 | 要写一点 CDK（服务、任务角色、日志、密钥），但对个人演示也足够。 | **本次推荐。** 原型里的 CDK 就是按这条写的。 |

无论哪种宿主，messaging endpoint 必须是公网 HTTPS：Microsoft 的 Bot Connector 要从公网打进来。AgentCore 那一侧，PoC 可以用 Runtime 的公网 data-plane；调用方（Fargate 任务）用 IAM 或用户 JWT 出站即可。生产环境若要求出站可审计，再把 AgentCore Runtime 的 outbound 改成 VPC 模式，并视情况给 `bedrock-agentcore` 加 interface VPC endpoint。

### 4.3 校验 Bot Framework 入站 JWT

每一条从 Connector 进来的 POST，`Authorization: Bearer <jwt>` 都必须验过，否则别人只要知道你的 URL 就能冒充 Teams 给你发消息，也能冒充你的 bot 往外发。要求见 [Authenticate requests with the Bot Connector API](https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0)：

- OpenID 元数据：`https://login.botframework.com/v1/.well-known/openidconfiguration`
- Issuer：`https://api.botframework.com`
- Audience：你的 bot App ID
- 验签、过期时间（允许约 5 分钟时钟偏差），并核对 activity 里的 `serviceUrl`

**不要自己手写这套校验。** Microsoft 365 Agents SDK 的 `authorizeJWT` + `CloudAdapter.process` 会做这件事。你只要用 `loadAuthConfigFromEnv()` 配上 App ID、tenant、secret（或证书）即可。`NODE_ENV=development` 时部分示例会关掉鉴权，演示环境不要这样对外暴露。

回程调用 Connector 时，bot 用自己的 Entra 凭证走 client credentials 拿 service-to-service token（scope `https://api.botframework.com/.default`）。SDK 同样会处理。

### 4.4 SDK 选择（2026-12 现状）

| SDK | 状态 | 适用 |
|---|---|---|
| Bot Framework SDK（BotBuilder） | **已弃用。** GitHub 已 archive；[官方说明](https://learn.microsoft.com/en-us/azure/bot-service/bot-builder-basics-teams?view=azure-bot-service-4.0) 写明 2025-12-31 之后 support ticket 不再受理。[Teams 弃用清单](https://learn.microsoft.com/en-us/microsoftteams/platform/deprecated-tools-sdks) 也把它列为 fully deprecated。Azure Bot Service / Bot Connector 云服务还在，弃的是那套 SDK。 | 不要用于新项目。 |
| **Microsoft 365 Agents SDK**（C# / JavaScript / Python） | 当前推荐的跨通道 SDK，是 Bot Framework SDK 的后续。可用 `@microsoft/agents-hosting` 与 `@microsoft/agents-hosting-express`。支持 OAuth / Teams SSO（`authorization.getToken` / `exchangeToken`）。见 [Agents SDK 概述](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/m365-agents-sdk) 和 [OAuth 配置](https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/agent-oauth-configuration)。 | **本次采用 TypeScript。** 和 CDK 同语言，官方 quickstart 也完整。Agent 本体仍是 Phase 1–2 的 Python echo，互不影响。 |
| Teams SDK（原 Teams AI Library） | 仍在维护，对 Teams 的 mention、reaction、会议事件、Adaptive Card 更厚。也可发布到 Copilot。自带 action planner，更偏 Azure / OpenAI 模型。 | 若以后要做 Channel / Meeting 里的深度协作，再评估；不是这次 echo 链路的首选。 |

### 4.5 时限、重试、主动消息、Streaming

- **约 15 秒：** 若处理一条 activity 超过约 15 秒还没结束入站请求，Teams 会向 endpoint 再发一次，可能造成重复回复。handler 必须按 `activity.id` 做幂等。出处：[Teams Agent Activities and Handlers](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/activities-handlers)。
- **正确做法：** 尽快返回 200；先发一条短回执或 informative update；在后台（同一常驻进程或队列）调 AgentCore；再把结果发回去。Agents SDK 里与长耗时相关的选项（例如 .NET 的 `LongRunningMessages`）会把入站请求立即转成 proactive conversation 并结束 HTTP——这正是为了躲过 10–15 秒限制，但托管环境若把「空闲」进程杀掉，后台任务会丢，所以更适合 Fargate 这种常驻服务。
- **Proactive messages：** 任何不是「对当前入站 activity 的直接回复」都算。需要保存 conversation reference。见 [Send proactive messages](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages)。
- **Teams streaming：** 先发 informative update（显示在用户消息下方，不占气泡，最长 1000 字符），再把正文 chunk 追加进同一个气泡。限制见 [Stream Agent Messages](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/streaming-ux)（GA 文档，不是 preview）：
  - 每个 conversation 同时只能有一条未关闭的 stream。
  - 从第一条 informative 或正文 chunk 起，**10 分钟**墙钟超时，之后会 `403 ContentStreamNotAllowed`。
  - **不支持用于 proactive 场景**，只适用于正在处理的那条入站 message activity。
  - 服务端对单条 stream 有约每秒 1 次的速率限制，SDK 会帮忙节流。
  - 较新的 Teams SDK 包才在群聊 / 频道里呈现完整体验；一对一聊天更稳，这次 PoC 先做 personal scope。

Echo agent 本身是 SSE 流式输出，很适合接到 Teams streaming 上：第一个 chunk 一到就开始气泡，避免用户以为 bot 没反应。

### 4.6 调用 AgentCore

- IAM 路径：任务角色授予 `bedrock-agentcore:InvokeAgentRuntime`（以及若使用 User-Id 头时的 `InvokeAgentRuntimeForUser`），用 AWS SDK 的 `InvokeAgentRuntime`。`runtimeSessionId` 建议用稳定且足够长的 ID（例如 `teams-<conversationId>`，不足 33 字符就填充），以便跨回合复用同一个 microVM。microVM 默认 idle timeout 15 分钟、`maxLifetime` 8 小时，idle 会在每次调用时重置，见 [Lifecycle settings](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-settings.html)。
- JWT 路径：**不能用 AWS SDK 调带 OAuth 的 Runtime**，必须直接 HTTPS POST 到 `InvokeAgentRuntime`，带 `Authorization: Bearer <user-token>`。见 [Invoke an AgentCore Runtime agent](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-invoke-agent.html) 与 [Inbound / Outbound Auth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)。
- Payload 与 Phase 1–2 一致：`{"prompt": "<用户文本>"}`，`prompt` 必须是字符串。
- 把用户标识和 channel 放进 prompt 或并行的元数据里都可以，但身份的「证明」只能来自 JWT 或（IAM 路径下）bot 自己从已校验的 Teams activity 里取出的 `aadObjectId`，不能让客户端随便传一个 user id。

---

## 5. 身份方案

```mermaid
sequenceDiagram
  participant U as 用户
  participant T as Teams
  participant C as Bot Connector
  participant B as AWS 上的 bot（Agents SDK）
  participant R as AgentCore Runtime
  participant E as Entra ID

  U->>T: 发送消息
  T->>C: 转发
  C->>B: POST /api/messages（Bot Framework JWT）
  B->>B: SDK 校验 issuer / aud / 签名
  alt 简单路径（IAM）
    B->>R: SigV4 InvokeAgentRuntime<br/>session 绑定 aadObjectId
    R-->>B: SSE echo
  else 正式路径（Teams SSO + JWT Runtime）
    B->>C: 如无缓存 token，触发 token exchange
    C->>E: 用用户 Teams 身份换 access token
    E-->>B: 用户 Entra access token
    opt 需要 Phase 2 的 API scope 或 Graph
      B->>E: OBO / exchangeToken
    end
    B->>R: HTTPS InvokeAgentRuntime + Bearer 用户 token
    R->>R: customJWTAuthorizer 验 iss / aud / exp
    R-->>B: SSE echo（含 identity claims）
  end
  B->>C: 回执 / streaming 气泡
  C->>T: 呈现给用户
```

| | 简单路径：bot 用 IAM 调 Runtime | 正式路径：Teams SSO → 用户 token → JWT Runtime |
|---|---|---|
| 用户证明 | Activity 里的 `from.aadObjectId`（Teams 已认证，但 Runtime 只看到 bot 的 IAM 身份）。可用 `X-Amzn-Bedrock-AgentCore-Runtime-User-Id`，但这条路径**不会**对 user id 做 IdP 级校验，必须严格限制谁能调 `InvokeAgentRuntimeForUser`，见 [Runtime OAuth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)。 | Runtime 用 Entra 公钥验 JWT。生产环境应走 `GetWorkloadAccessTokenForJWT`，而不是 User-Id 头。 |
| 代表用户调 Graph / SharePoint | 基本做不到（除非 bot 用自己的应用权限，那是 app-only，不是用户委托）。 | 用 Agents SDK 的 `authorization.exchangeToken` 做 OBO，或把用户 JWT 交给 AgentCore Identity outbound（vendor `MicrosoftOAuth2`，`oauth2Flow` 可为 `USER_FEDERATION` 或 `ON_BEHALF_OF_TOKEN_EXCHANGE`），见 [GetResourceOauth2Token](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_GetResourceOauth2Token.html) 与 [Entra outbound](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-idp-microsoft.html)。 |
| 实现成本 | 低，先跑通链路。 | 要配 SSO：Entra Expose an API、Bot OAuth connection、manifest `webApplicationInfo`。SSO 支持一对一和群聊，**不支持 channel**。管理员同意在申请 `Sites.ReadWrite.All` 这类高权限时是必须的。 |
| 建议 | **Phase 3 第一步用这条。** 成功标准：用户在 Teams 里说话，echo 能回来，并且回复里能看到正确的 `aadObjectId`。 | **Phase 3 第二步、也是以后要保留的形态。** 成功标准：无 token / 坏 token 调 JWT Runtime 返回 401；有效 SSO token 能流式回 echo，且 agent 的 identity 事件里能看到用户的 `oid`。 |

同一条 Teams 消息不要既用 IAM 又用 JWT 打到同一个 Runtime version——做不到，也没必要。Bot 按配置选择 endpoint。

---

## 6. Phase 4：Microsoft 365 Copilot（本次只出文档）

这次不购买 Copilot 许可证，也不在 Copilot 里做实测。下面把两条链路写清楚，避免以后把它们当成「加个开关」。

### 6.1 两条链路

**链路 A — Custom engine agent（推荐，复用 Teams）**

编排、模型、会话都在你这边：AWS 上的 messaging endpoint + AgentCore。Copilot 只是又一个客户端通道，就像 Teams。实现上：

- 代码就是 Phase 3 的 bot，不用另写一套。
- Manifest 增加 `bots.scopes` 里的 `copilot`，以及 `copilotAgents.customEngineAgents`（`type: "bot"`，`id` 等于 `botId`）。必须有 `personal` scope。
- 用户在 Microsoft 365 Copilot（Teams 内或 [m365.cloud.microsoft](https://m365.cloud.microsoft)）里把这个 app 选为 agent。

这一步**未在本 PoC 中测试**。原型里的 manifest 已写上字段，并在注释和 README 里标明未测试。

**链路 B — Copilot 编排，AgentCore 当工具（不同的链）**

这时对话的主人是 Copilot 或 Copilot Studio，不再是你的 bot。AgentCore 变成一个工具：

| 做法 | 当前状态（2026-12-05） | 含义 |
|---|---|---|
| Declarative agent + API plugin / actions | GA 文档路径。编排用微软的 orchestrator 和模型。 | 你要另做一套 HTTP API（或包一层 InvokeAgentRuntime）。认证是 Copilot 调你的 API，不是 Bot Framework JWT。 |
| Copilot Studio + Power Platform custom connector | 标准做法，走 OpenAPI。受 data policy 约束。 | 同样是「Copilot 调 API」。低代码，但编排权和模型不在 AWS。 |
| Copilot Studio 把 MCP server 当 tool | 对 standard harness 有正式文档；传输只支持 Streamable，SSE 在 2025-08 之后不再支持。见 [连接已有 MCP server](https://learn.microsoft.com/en-us/microsoft-copilot-studio/mcp-add-existing-server-to-agent)。 | AgentCore 可在 Runtime 上以 MCP 协议托管（端口 8000 / `/mcp`），或经 AgentCore Gateway 聚合成 MCP。适合「把工具交给 Studio 编排」。 |
| Copilot Studio 把远程 A2A agent 当 connected agent | 文档存在；创建「Microsoft Copilot harness」的 agent 在文档里仍带 **(preview)**。远程 agent 必须公网可达，并提供 agent card。鉴权支持 none / API key / OAuth 2.0。见 [Add an A2A agent](https://learn.microsoft.com/en-us/microsoft-copilot-studio/agents-experience/add-agent-to-agent)。 | AgentCore Runtime 对 A2A 的支持是正式文档（端口 9000，`/.well-known/agent-card.json`，SigV4 或 OAuth），见 [Deploy A2A servers](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-a2a.html)。方向要对：这是 Studio **去调用** AgentCore，不是把 Studio agent 暴露成 MCP/A2A 供别人调用（后一种 **MCP/A2A client channel 仍是 preview**，且仅在 early release 环境里出现）。 |

### 6.2 对比与建议

| | Custom engine agent（链路 A） | Declarative agent + API plugin | Copilot Studio（connector / MCP / A2A） |
|---|---|---|---|
| 编排权 | 你的 bot + AgentCore | Microsoft 365 Copilot | Copilot Studio |
| 模型 | 你选（这次是 echo，以后可换 Bedrock 模型） | 微软托管模型 | Studio 提供的模型 |
| 与 Phase 3 的关系 | **同一条链，改 manifest** | 新链，新的 API 契约 | 新链，还要 Studio 环境与 Power Platform 治理 |
| 许可 | 构建不需要 Copilot license，成本主要在你自己的 AWS / Azure 托管（[FAQ](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/faq)）。出现在 Copilot Chat 里：见 6.3。 | 完整能力通常需要 Copilot license，或租户打开按量计费 | Studio 创作和接地组织数据需要 license 或 consumption metering（Copilot Credits） |
| 管理审批 | Teams / M365 的 app 发布与（若要）admin consent | 同上，外加 plugin 治理 | Power Platform 环境、DLP、管理员批准 MCP 等 |
| 工作量 | Phase 3 之后很小 | 中等（OpenAPI、plugin manifest） | 中等，但编排不在你手里 |
| 控制力 | 高：逻辑、日志、模型、会话都在 AWS | 低 | 低到中 |

**建议：** 继续按 custom engine agent 规划。逻辑留在 AWS，Phase 3 的投入可以直接复用。Declarative / Studio 只在「希望员工在 Copilot 里用自然语言挑工具、而且接受微软编排」时再开一条并行的工具链，不要替代这条主链。

### 6.3 没有 Copilot 付费许可证时，能不能在 Copilot Chat 里用 custom engine agent？

结论要分开写：

- **构建** custom engine agent **不需要** Microsoft 365 Copilot license，成本是托管费用。出处：[Microsoft 365 Copilot Extensibility FAQ](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/faq)。
- **Microsoft 365 Copilot Chat**（随 Microsoft 365 订阅提供，不含 Word/Excel 里那些嵌入式 Copilot）对「agent」是开放的：官方前提文档写明，Copilot Chat 对所有 Microsoft 365 用户可用，用户可以使用以 instructions 或 web 为 grounding 的 agent；要落地到 SharePoint、Copilot connector 等组织数据，则需要 Copilot license，或在租户上打开 Copilot Studio 的 pay-as-you-go（Copilot Credits）。出处：[Set up your development environment](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/prerequisites)。
- 一份 2026-10-26 的成本说明文稿写得更直白：*「Users don't need a Copilot license to access custom engine agents in Microsoft 365 Copilot Chat」*；若 agent 去碰共享租户数据，无 license 的用户可能产生 Copilot Credits 用量。该文本在 MicrosoftDocs 仓库里仍能看到（[cost-considerations.md](https://github.com/MicrosoftDocs/m365copilot-docs/blob/main/docs/cost-considerations.md)），但当前线上的 [Plan licensing and cost](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/cost-considerations) 已经改成更笼统的表述，不再单独写这一句。
- **因此：** 对这个不访问 SharePoint、只 echo 的 agent，从文档上看，有 Business Basic 的用户有可能在免费的 Copilot Chat 里把它作为一个 custom engine agent 打开。**这一点没有在真实 tenant 里验证**，而且许可文案近期改过多次。在你决定加购 Copilot Business（澳大利亚官方向来价 AU$31.40 / 用户 / 月、按年付，不含 GST；2026-07-01 至 2026-12-31 的首年促销为 AU$26.91，须年约，不适用于 trial，见 [Additional services 定价](https://www.microsoft.com/en-au/microsoft-365/business/additional-services-plans-and-pricing)）之前，不要把「免费 Chat 一定能用」写成承诺。

---

## 7. 安全与合规要点

- **Tenant 与同意：** 个人演示用 single-tenant app，不要做成多租户。只申请最小 scope。高权限 Graph scope 需要管理员同意——在你自己的 tenant 里你就是管理员，可以自己点；以后把同一套做法拿到企业 tenant 时，这会变成审批项。
- **密钥：** Bot secret、AWS 凭证只放 Secrets Manager / 本机环境变量，不进 git。
- **入站：** 必须验 Bot Framework JWT。JWT Runtime 收紧 `allowedAudience` / `allowedClients` / `allowedScopes`。
- **数据驻留：** AgentCore 选 ap-southeast-2，CloudWatch 也放在同一 Region，演示流量可以留在澳大利亚。Microsoft 365 方面，若 tenant 的注册国家/地区是澳大利亚，Product Terms 对 Microsoft 365 Copilot 的「交互内容」（prompt 与回复）有本地驻留承诺，见 [Data Residency for Microsoft 365 Copilot Offerings](https://learn.microsoft.com/en-us/microsoft-365/enterprise/m365-dr-service-copilot-offerings?view=o365-worldwide)。Custom engine agent 在 Copilot Chat 和 Teams 里的 prompt / 回复按 Microsoft 365 产品条款存储，管理员可用 Content Search 或 Purview 管理，见 [Custom engine agents：Privacy and compliance](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/overview-custom-engine-agent)。
- **未完全核验：** Azure Bot / Bot Framework Token Service 在处理 SSO token 时，数据是否始终落在澳大利亚，官方文档没有写到可以承诺的粒度。企业落地前应向微软确认。
- **日志：** Fargate 的 stdout 进 CloudWatch；不要把完整 access token 打进日志。Echo agent 只记录必要的 identity 摘要。Teams / Copilot 侧的交互记录按微软的保留策略走。
- **WAF / 自定义域名：** AgentCore 的 data-plane 本身不能挂 WAF。Messaging endpoint 前面的 ALB 可以挂 AWS WAF，并限制来源（效果有限，因为 Connector 出网 IP 会变，真正的防线仍是 JWT）。

---

## 8. 租户准备与成本，以及 Phase 3 逐步操作（HOWTO）

这次演示固定用**个人账号**：个人 AWS 账号 + 个人 Microsoft 365 Business Basic tenant（自带 Entra 和 Teams）+ 挂在**同一个 Entra 目录**下的 Azure 订阅。不要用公司邮箱去申请开发者沙箱，这样整条链路以后还可以当作个人演示来复用。

### 8.1 你需要买什么

| 项目 | 要不要 | 费用（核验于 2026-12-05） |
|---|---|---|
| Microsoft 365 Business Basic，1 个用户 | **要**，Phase 3 的前提 | 澳大利亚官网标价 **AU$10.50 / 用户 / 月（按年付）**，不含 GST，年约自动续订。见 [Business Basic](https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic)。按月承诺通常更贵；第三方对微软页面（2026-11）的转述是约 **AU$12.60 / 用户 / 月**。我抓取官网时，页面默认展示的是按年付的 AU$10.50，月付数字没有出现在同一次快照里（可能藏在计费切换里）。**先开 1 个月免费试用**：必须绑信用卡，试用结束会**自动转付费**，不取消就会扣款。试用存储有限额。7 天取消窗口只适用于付费开始之后的按比例退款。出处：同一页的 trial 脚注。 |
| Azure 订阅 | **要**，用来建 Azure Bot | Azure Bot 的标准 Teams 通道不按条收费。订阅本身可能有免费额度；只要不额外开大计算，费用通常很低。订阅必须关联到这个 M365 tenant 的 Entra 目录。 |
| 个人 AWS 账号里的 Fargate / ALB / 日志 / Secrets | **要**，messaging endpoint | 按用量。PoC 用最小 Fargate（0.25 vCPU）+ 一个 ALB，用完销毁。 |
| Microsoft 365 Copilot Business | **这次不买** | 官方向来价 AU$31.40 / 用户 / 月（按年付，不含 GST）；2026-07-01 至 2026-12-31 首年促销 AU$26.91，必须年约，**不适用于 trial**，7 天内可按比例退款。见 [Additional services](https://www.microsoft.com/en-au/microsoft-365/business/additional-services-plans-and-pricing)。 |

### 8.2 逐步操作（Phase 3）

下面假设你还什么都没有。Phase 1–2 的 AgentCore echo 若已在 ap-southeast-2 部署，从第 4 步接着做即可。

**第 1 步 — 开通 Microsoft 365 Business Basic（约 15 分钟，试用最长 24 小时后 Teams 管理入口才齐）**

1. 用你的个人邮箱打开 [Microsoft 365 Business Basic（澳大利亚）](https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic)，选试用。
2. 创建组织：设一个组织名，得到 `something.onmicrosoft.com` 这样的初始域名。这就是你的 tenant。不必先买自定义域名。
3. 绑信用卡。在日历里记下试用结束日，不想续就提前在 Microsoft 365 admin center 把 recurring billing 关掉，见 [取消订阅](https://learn.microsoft.com/en-us/microsoft-365/commerce/subscriptions/cancel-your-subscription?view=o365-worldwide)。
4. 以管理员登录 [https://admin.microsoft.com](https://admin.microsoft.com)，确认自己有一个 Business Basic 许可证。
5. 打开 Teams（桌面端更完整），用这个管理员账号登录，确认聊天可用。

**第 2 步 — 打开自定义 app 上传（可能要等最多 24 小时）**

1. 打开 [Teams admin center](https://admin.teams.microsoft.com)。若刚建好 tenant，Teams 菜单最多可能 24 小时后才出现。
2. 进入 **Teams apps → Setup policies → Global (Org-wide default)**，把 **Upload custom apps** 打开，保存。
3. 进入 **Teams apps → Manage apps → Org-wide app settings**，允许用户安装可用 app，并允许与 preview 中的自定义 app 交互。
4. 再等最多 24 小时让策略生效。期间可以先做 Azure 和 AWS 的部分。生效后，Teams 桌面端 **Apps → Manage your apps → Upload an app → Upload a custom app** 应可见。出处：[准备 tenant](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/prepare-your-o365-tenant)。

**第 3 步 — 在同一目录下开 Azure 订阅并注册 bot 应用**

1. 用**同一个**管理员账号打开 [Azure 门户](https://portal.azure.com)。右上角切换目录，选中刚建的 M365 tenant，不要停在个人 Microsoft 账号的默认目录。
2. 若该目录还没有订阅，创建一个 Azure 订阅（免费试用或按量付费均可）。
3. 在 Entra ID → App registrations 新建应用，账户类型选「Accounts in this organizational directory only」。记录 Application (client) ID、Directory (tenant) ID，建一个 client secret 并立刻保存。
4. 按官方步骤创建 **Azure Bot** 资源，把上面的 App ID 绑上去，[创建 Azure Bot](https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart?view=azure-bot-service-4.0)。Messaging endpoint 先填一个占位，例如 `https://placeholder.example/api/messages`，等 AWS 部署完成再改。
5. 在 Azure Bot 里启用 **Teams** 通道。

**第 4 步 — 在个人 AWS 账号部署 messaging endpoint（本机 CDK，ap-southeast-2）**

1. 本机配置好能部署到个人 AWS 账号的凭证（SSO 或本地 profile），region 用 `ap-southeast-2`。
2. 把 Bot 的 App ID、tenant ID、secret 放进 Secrets Manager 或 CDK 上下文，不要写进仓库。
3. 按 `infra-teams/` 和 `apps/teams-bot/README.md` 的说明，在仓库根目录 `pnpm install` 后到 `infra-teams` 里 `pnpm exec cdk deploy`。栈会起一个 Fargate 服务 + 公网 ALB。TLS 需要一张 ACM 证书（可用你自己的域名；演示也可用临时方案，但 Microsoft 要求 HTTPS）。
4. 把 ALB 的 `https://<dns>/api/messages` 填回 Azure Bot 的 Messaging endpoint，保存。
5. 任务角色需要调用 Phase 1–2 的 IAM Runtime ARN；JWT 路径把 Phase 2 的 JWT Runtime ARN 配进环境变量即可。

**第 5 步 — 填 manifest 并上传到 Teams**

1. 编辑 `apps/teams-bot/manifest/manifest.json`：把 `{{BOT_ID}}`、`{{TENANT_ID}}` 换成真实值。`copilot` 相关字段可以留着，但当作未测试。
2. 与 `color.png`、`outline.png` 一起打 zip。
3. 在 Teams 桌面端上传这个自定义 app，安装到个人 scope，开一对一聊天。
4. 先把 bot 配成 IAM 路径，发一句「hello」，应看到 `echo: hello`，并且能对上你的用户 id。
5. 再按 README 打开 SSO，验 JWT 路径。

**第 6 步 — 本地调试（还没部署 AWS 时）**

可用 [Microsoft 365 Agents Playground](https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/quickstart)（`teamsapptester`）打到本机 `http://localhost:3978/api/messages`。Playground 过的是协议，不是 Entra SSO，也不是真实的 AgentCore；可以把 AgentCore 客户端换成 mock。

### 8.3 Phase 4 若以后要做（仅文档）

1. 评估是否加购 Copilot Business，或先在免费 Copilot Chat 里尝试（见 6.3，未验证）。
2. 确认 manifest 1.21+ 已含 `copilot` 与 `customEngineAgents`，增加版本号，重新上传 / 安装。
3. 在 Copilot（Teams 内或 m365.cloud.microsoft）里把该 agent 选出来，用同一句 echo 做冒烟。
4. 不要指望这条「打开开关」的路径自动覆盖 Studio / declarative 的场景——那是第 6 节的链路 B。

---

## 9. 需要尽早处理的非技术事项

即使是个人演示，下面几件事也容易卡住，建议按这个顺序做：

1. **试用结束日和自动扣费。** 绑卡后在日历里设提醒，不想留就提前关 recurring billing。
2. **Teams 管理入口和 Upload custom apps 的最长 24 小时延迟。** 建好 tenant 的当天先把这项打开，再去做 AWS。
3. **Azure 目录切错。** 个人 Microsoft 账号往往已有一个默认 Entra 目录，Azure Bot 必须建在 Business Basic 那个目录里，否则 Teams 通道和 SSO 会对不上。
4. **公网 HTTPS。** 没有 TLS，Azure Bot 不能指到你的 endpoint。提前准备域名和 ACM 证书，或接受「先用隧道工具做临时演示」的局限（生产不要用隧道）。
5. **以后若把同一套东西迁到企业 tenant：** app 注册、admin consent、自定义 app 政策、Conditional Access、数据驻留（Bot Token Service 是否在澳）都会变成审批项。现在先在个人 tenant 把步骤跑顺，迁移时只换 IdP 配置和审批流程。

---

## 10. 分阶段计划与成功标准

| 阶段 | 做什么 | 成功标准 |
|---|---|---|
| 3a | Business Basic tenant + 上传开关 + Azure Bot + Fargate messaging endpoint + IAM 调用 echo | 未带 Bot Framework JWT 的 POST 返回 401；Teams 一对一发送「hello」收到流式或完整的 `echo: hello`；回复能对应到该用户的 `aadObjectId`；超过 15 秒的处理不产生重复回复（幂等） |
| 3b | Teams SSO + 调用 JWT Runtime | 无效 / 缺失用户 token 时 JWT Runtime 为 401；有效 SSO token 能流式 echo；agent 的 identity 事件含用户 `oid`；IAM 路径仍然可用（打另一个 endpoint） |
| 4（文档，未测试） | Manifest 增加 Copilot 字段；不在本次购买 license | 文档与原型注释写清「同一条链」vs「Copilot 编排的另一条链」；不把未测行为写成既成事实 |

---

## 11. 主要出处

- AgentCore 区域表：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html
- AgentCore inbound / outbound auth：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html
- InvokeAgentRuntime：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-invoke-agent.html
- AgentCore 生命周期：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-settings.html
- Entra 作为 AgentCore IdP：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-idp-microsoft.html
- AgentCore A2A：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-a2a.html
- Bot Connector 认证：https://learn.microsoft.com/en-us/azure/bot-service/rest-api/bot-framework-rest-connector-authentication?view=azure-bot-service-4.0
- 创建 Azure Bot：https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart?view=azure-bot-service-4.0
- Bot Framework SDK 弃用：https://learn.microsoft.com/en-us/azure/bot-service/bot-builder-basics-teams?view=azure-bot-service-4.0 、 https://learn.microsoft.com/en-us/microsoftteams/platform/deprecated-tools-sdks
- Microsoft 365 Agents SDK：https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/m365-agents-sdk 、 https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/quickstart 、 https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/agent-oauth-configuration
- Teams 15 秒重试：https://learn.microsoft.com/en-us/microsoftteams/platform/bots/activities-handlers
- Teams streaming：https://learn.microsoft.com/en-us/microsoftteams/platform/bots/streaming-ux
- Teams SSO：https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/authentication/bot-sso-overview
- 启用到 Copilot：https://learn.microsoft.com/en-us/microsoftteams/platform/m365-apps/enable-agent-app-copilot
- Custom engine agents：https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/overview-custom-engine-agent
- 许可 FAQ / 前提：https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/faq 、 https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/prerequisites
- Copilot Studio MCP / A2A：https://learn.microsoft.com/en-us/microsoft-copilot-studio/mcp-add-existing-server-to-agent 、 https://learn.microsoft.com/en-us/microsoft-copilot-studio/agents-experience/add-agent-to-agent 、 https://learn.microsoft.com/en-us/microsoft-copilot-studio/agents-experience/publication-channels-mcp-agent-to-agent （后者为 preview）
- 准备 Teams tenant / 上传：https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/prepare-your-o365-tenant
- 数据驻留：https://learn.microsoft.com/en-us/microsoft-365/enterprise/m365-dr-service-copilot-offerings?view=o365-worldwide
- 定价：https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic 、 https://www.microsoft.com/en-au/microsoft-365/business/additional-services-plans-and-pricing

---

## 12. 未能核验、或需要你自己再确认的事项

1. **Business Basic 的月付准确数字。** 官网快照明确给出按年付 AU$10.50 / 用户 / 月（不含 GST）。约 AU$12.60 的月付数字来自对微软页面的转述，未出现在我这次抓到的默认视图里。下单前看付款页（含 GST）。
2. **无 Copilot 付费许可时，custom engine agent 是否真能出现在 Copilot Chat 的 agent 选择器里。** 文档倾向「可以，至少对不碰组织数据的 agent」；线上成本页已不再写那句直白的话。本次不做实测。
3. **Bot Framework Token Service / Azure Bot 的 token 存储驻留地**是否保证在澳大利亚。
4. **Teams streaming API 在 Agents SDK 的 TypeScript 包里的封装完整度。** 最完整的流式说明写在 Teams SDK 文档里；Agents SDK 可以通过发对应的 stream activity 实现同样协议，但个别 helper 的名称要以你安装的包版本为准。原型里做了薄封装，接入真实 Teams 时若 API 有出入，改这一层即可。
5. **API Gateway 把 REST 集成超时从 29 秒提高到更长，以及 response streaming 的当前配额**，不同账号不一样；这不影响「推荐 Fargate」的结论。
6. **Copilot Studio 的 Microsoft Copilot harness、以及把 Studio agent 暴露为 MCP/A2A client channel** 在文档里仍标 preview 或仅限 early release。把外部 MCP 当 tool、以及 AgentCore Runtime 的 A2A 托管，则是正式文档。
