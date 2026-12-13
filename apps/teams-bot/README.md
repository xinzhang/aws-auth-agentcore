# Phase 3–4 原型：Teams bot 调用 AgentCore Runtime

这是一个**未端到端部署**的代码原型：结构按官方 Microsoft 365 Agents SDK（TypeScript）和 AWS CDK 来写，尽量接近可编译，但不保证你第一次就能在 Teams 里跑通——还需要你自己的 Microsoft 365 tenant、Azure Bot、以及 Phase 1–2 已经部署好的 AgentCore echo agent。

**这是个人可复用演示：** 个人 AWS 账号 + 个人 Microsoft 365 Business Basic tenant（Entra + Teams）+ 挂在同一 Entra 目录下的 Azure 订阅。在本机手动 `cdk deploy`，没有 GitHub Actions。

| 部分 | 状态 |
|---|---|
| Phase 3 Teams 一对一 chat（IAM 路径，再加 SSO / JWT 路径） | 原型 + 下面的 HOWTO，供你自己部署测试 |
| Phase 4 把同一 bot 发布为 Copilot custom engine agent | **只在文档和 manifest 里预留，未测试。** 不要当成已经验证过。 |
| Declarative agent / API plugin / Copilot Studio | **另一条链路**，这里没有代码。编排在 Copilot 侧，AgentCore 只是工具。见设计文档第 6 节。 |

设计文档：[`docs/phase3-4-teams-copilot-design.md`](../../docs/phase3-4-teams-copilot-design.md)。

Region：**ap-southeast-2**。Agent 本体是 Phase 1–2 的 Python echo（`POST /invocations`，SSE `chunk` / `identity` / `done`）。

---

## 两条 Copilot 链路（请不要混）

- **Custom engine agent（本仓库这条）：** 和 Teams 是同一条链。同一份 bot 代码、同一个 Azure Bot、同一个 AWS messaging endpoint、后面还是调同一个 AgentCore。差别几乎只在 `manifest/manifest.json` 里的 `copilot` scope 和 `copilotAgents.customEngineAgents`。这些字段已经写上，但**未测试**，而且这次不购买 Copilot 许可证。
- **Declarative agent、API plugin、Copilot Studio（connector / MCP / A2A）：** 完全另一条链。Copilot / Studio 负责编排，AgentCore 变成被调用的工具。本原型不包含这条链的代码。

---

## 目录

```
apps/teams-bot/             本目录（含 Phase 3 HOWTO）
  README.md
  src/agentcore/client.ts   IAM（AWS SDK）和 JWT（HTTPS Bearer）两种调用
  src/identity/teams-sso.ts Teams SSO / OBO
  src/agent.ts              消息处理：先回执，再把 echo SSE 转成 Teams streaming
  manifest/                 Teams app 包（含未测试的 Copilot 字段）
infra-teams/                CDK：ECS Fargate + ALB messaging endpoint（仓库根目录下）
```

---

## Phase 3 HOWTO（按 Microsoft 365 Business Basic）

费用以付款页为准。2026-12-05 澳大利亚官网：Business Basic **AU$10.50 / 用户 / 月（按年付，不含 GST）**；按月承诺通常更贵（常见转述约 AU$12.60）。先开 **1 个月免费试用**：必须绑信用卡，到期**自动转付费**。不想留就提前在 admin center 关掉 recurring billing。

Azure Bot 的标准 Teams 通道不按条收费，但你需要一个 Azure 订阅。AWS 侧 Fargate + ALB 按用量计费，测完可以删栈。

### 1. 开通个人 Microsoft 365 Business Basic（1 个用户）

1. 打开 [Microsoft 365 Business Basic（澳大利亚）](https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic)，选择试用。
2. 创建组织，得到 `something.onmicrosoft.com`。不必先买自定义域名。
3. 记下试用结束日。取消方式见 [Cancel your subscription](https://learn.microsoft.com/en-us/microsoft-365/commerce/subscriptions/cancel-your-subscription?view=o365-worldwide)。
4. 用管理员账号登录 [admin.microsoft.com](https://admin.microsoft.com) 和 Teams，确认聊天可用。

### 2. 打开 Upload custom apps（最多约 24 小时）

1. 打开 [Teams admin center](https://admin.teams.microsoft.com)。刚建的 tenant 里，Teams 菜单最多可能 24 小时后才出现。
2. **Teams apps → Setup policies → Global**，打开 **Upload custom apps**，保存。
3. **Teams apps → Manage apps → Org-wide app settings**，允许安装可用 app，并允许自定义 / preview app。
4. 策略生效也最多约 24 小时。先去做 Azure 和 AWS。出处：[Prepare your Microsoft 365 tenant](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/prepare-your-o365-tenant)。

### 3. 同一 Entra 目录下的 Azure 订阅和 Azure Bot

1. 用**同一个**管理员账号打开 [portal.azure.com](https://portal.azure.com)，右上角切换到这个 Business Basic tenant 的目录，不要停在个人 Microsoft 账号的默认目录。
2. 若还没有订阅，创建一个 Azure 订阅。
3. **Entra ID → App registrations → New registration**，账户类型选 *Accounts in this organizational directory only*。记下 Application (client) ID、Directory (tenant) ID，创建一个 client secret 并立刻保存。
4. 按 [Create an Azure Bot](https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart?view=azure-bot-service-4.0) 创建 Azure Bot，绑上这个 App ID。Messaging endpoint 先填占位，AWS 部署后再改成 `https://<dns>/api/messages`。
5. 启用 **Teams** 通道。

Phase 3b（SSO）还需要：在该 app 上 Expose an API（Application ID URI 常用 `api://botid-<APP_ID>`），manifest 设 `accessTokenAcceptedVersion = 2`，并在 Azure Bot 上建一个 OAuth connection（名字与环境变量 `OAUTH_CONNECTION_NAME` 一致，默认 `AgentCoreSSO`）。详见 [Teams SSO](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/authentication/bot-sso-overview) 和 [Agents SDK OAuth](https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/agent-oauth-configuration)。

### 4. 在个人 AWS 账号部署 messaging endpoint

先把 bot secret 存进 SSM Parameter Store（SecureString，region `ap-southeast-2`），名称默认 `/agentcore/teams-bot/client-secret`，值就是 Entra secret 的 Value。最省事：`./scripts/deploy-teams-lambda.sh --secret-only`（从 `apps/teams-bot/.env` 读取）。

本机（不要用 CI）：

```bash
# 在仓库根目录先：uv sync --all-packages && pnpm install
cd infra-teams
pnpm exec cdk bootstrap aws://<account>/ap-southeast-2   # 若尚未 bootstrap
pnpm exec cdk deploy AgentCoreTeamsEndpoint \
  --context certificateArn=arn:aws:acm:ap-southeast-2:<account>:certificate/<id> \
  --context iamRuntimeArn=arn:aws:bedrock-agentcore:ap-southeast-2:<account>:runtime/<iam-echo> \
  --context jwtRuntimeArn=arn:aws:bedrock-agentcore:ap-southeast-2:<account>:runtime/<jwt-echo> \
  --context botAppId=<APPLICATION_ID> \
  --context botTenantId=<DIRECTORY_ID> \
  --context domainName=<hostname on the certificate> \
  --context authMode=jwt
```

Microsoft **要求 HTTPS**。没有 `certificateArn` 时，栈会合成一个仅 HTTP 的 ALB，并在 CDK 里给出警告，Azure Bot 不会接受这个地址。请在 ap-southeast-2 申请 ACM 证书（需要你能控制的域名）。

DNS 里把 `domainName` CNAME 到输出的 `LoadBalancerDnsName`，再把输出的 `MessagingEndpoint`（`https://<domainName>/api/messages`）填回 Azure Bot。镜像和 Fargate task 都是 ARM64。逐步操作见 [`docs/HOWTO-phase3.md`](../../docs/HOWTO-phase3.md)。任务角色已授予 `bedrock-agentcore:InvokeAgentRuntime`。

**另一种宿主（option 3C）：** `-c hosting=lambda` 部署 `AgentCoreTeamsLambda`（Lambda + API Gateway HTTP API + DynamoDB 存 bot 状态），自带 HTTPS 地址，不需要域名。见 [`docs/HOWTO-phase3.md`](../../docs/HOWTO-phase3.md) 第 10 节。

### 5. 打包并上传 Teams app

编辑 `manifest/manifest.json`，替换 `{{BOT_ID}}` 和 `{{MESSAGING_HOSTNAME}}`（只要主机名，不要 `https://`）。

```bash
cd manifest
zip -r ../agentcore-echo-teams.zip manifest.json color.png outline.png
```

在 **Teams 桌面客户端**：Apps → Manage your apps → Upload an app → Upload a custom app。安装到个人 scope，开始对话。先用 `authMode=iam` 发「hello」，应看到 `echo: hello` 以及用户 oid。

### 6. 再打开 JWT / SSO 路径

1. 完成第 3 步末尾的 Expose an API 和 OAuth connection。
2. 把 AgentCore JWT authorizer 的 audience / scope 对上这个 token（必要时设 `AGENTCORE_OBO_SCOPES` 做 OBO）。
3. 以 `authMode=jwt` 重新部署（或改环境变量并强制新任务）。
4. 在 Teams 里按提示登录。无 token 或坏 token 打 JWT Runtime 应返回 401；成功时 identity 事件里应有 `oid`。

### 7. 本机调试（没有 AWS 时）

```bash
# 在仓库根目录先 pnpm install
cd apps/teams-bot
cp env.example .env
# 填入最小配置；可以把 AgentCore ARN 留空，用 Playground 只测 bot 协议
pnpm test
pnpm typecheck
pnpm exec tsx src/index.ts
```

另开终端：`pnpm dlx @microsoft/teams-app-test-tool` 或 `teamsapptester`，指向 `http://127.0.0.1:3978/api/messages`。Playground **不会**走真实的 Entra SSO 或 AgentCore。

---

## 代码里两种 AgentCore 调用

- **IAM（默认）：** `@aws-sdk/client-bedrock-agentcore` 的 `InvokeAgentRuntime`。用户标识用 Teams activity 的 `aadObjectId`（可选 `runtimeUserId` 头；这条路径对 user id **不做** IdP 校验，只信任 bot 的 IAM 角色）。
- **JWT：** 直接 HTTPS POST 到 `https://bedrock-agentcore.<region>.amazonaws.com/runtimes/<url-encoded-arn>/invocations`，带 `Authorization: Bearer <token>`。官方说明：OAuth 集成时不要用 AWS SDK 调 `InvokeAgentRuntime`。

Teams 侧：超过约 15 秒未结束入站请求会被重试，所以 handler 按 `activity.id` 做了去重，并先发 informative update，再把 SSE chunk 写成 Teams streaming 气泡。Streaming 用的是 Agents SDK 自带的 `context.streamingResponse`：Teams 里是一个原地更新的气泡（约 1 秒批量一次），Web Chat 等其他通道只收到一条最终消息。

---

## Phase 4 以后怎么做（未测试，先别买许可证）

1. 读设计文档第 6 节，确认你要的是「同一条 Teams 链」而不是 Studio / declarative。
2. manifest 1.21 已含 `copilot` 和 `customEngineAgents`。升版本、重新上传。
3. 在 Copilot Chat 里找这个 agent。不落地 SharePoint 的 echo，文档倾向于免费 Copilot Chat 也许可用，**未验证**；完整的嵌入式 Copilot 体验需要付费的 Copilot Business（澳官网列表价 AU$31.40 / 用户 / 月按年付，2026-12-31 前首年促销 AU$26.91，须年约，不适用于 trial）。

---

## 许可与出处摘要

- Business Basic 定价与试用条款：https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic
- Copilot Business 定价：https://www.microsoft.com/en-au/microsoft-365/business/additional-services-plans-and-pricing
- 构建 custom engine agent 不强制要求 Copilot license：https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/faq
- Copilot Chat 与 agent 能力分层：https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/prerequisites
- Agents SDK quickstart：https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/quickstart
- InvokeAgentRuntime + OAuth 须走 HTTPS 而非 AWS SDK：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-invoke-agent.html
