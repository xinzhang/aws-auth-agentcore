# HOWTO：用 AgentCore Gateway 调 SharePoint（Microsoft Graph，app-only）

> 这是一个**独立示例**，自己的 CDK app 在 `infra-sharepoint/`。不改 Phase 1–3 的 `infra/`、`infra-teams/`、`apps/teams-bot/`。
> 还是个人 PoC：个人 AWS 账号 + 个人 Microsoft 365 Business Basic tenant（含 SharePoint Online）。在 Mac 上 `cdk deploy`，没有 CI。
> 默认 region：`ap-southeast-2`。占位符：`<tenantId>` Directory (tenant) ID；`<graphAppId>` 调 Graph 的 app；`<gatewayAppId>` Gateway 入站 JWT 的 audience app；`<siteId>` Graph 的 site id。
> 标记沿用 [HOWTO.md](HOWTO.md)：**🖐 手动**是 portal 里点的步骤，**⌨️ 命令**是终端里跑的步骤。
> 本文核对过的 AWS 文档日期：**2026-12-16**。部署前再打开第 10 节里的链接看一眼，AgentCore 的属性还在加。

---

## 0. 这条链路在做什么

Agent（或本目录的冒烟脚本）拿一张 **Entra 签的 JWT** 调 AgentCore Gateway。Gateway 先验这张票，再让 **AgentCore Identity** 用你存在 Secrets Manager 里的 client secret，向 Entra 要一张 **Microsoft Graph 的 app-only token**（scope `https://graph.microsoft.com/.default`），然后按一份裁过的 OpenAPI 去调 SharePoint。

```mermaid
flowchart TB
  Agent["Agent / smoke test"] -->|"1. inbound JWT"| GW["AgentCore Gateway<br/>CUSTOM_JWT"]
  GW -->|"2. GetResourceOauth2Token"| Ident["AgentCore Identity<br/>OAuth2 credential provider"]
  Ident -->|"3. client credentials"| Entra["Microsoft Entra ID"]
  Entra -->|"4. Graph access token<br/>scope .default"| Ident
  Ident -->|"5. token"| GW
  GW -->|"6. Authorization: Bearer"| Graph["Microsoft Graph / SharePoint Online"]
```

Gateway 上的工具（OpenAPI 的 `operationId`，冒烟时名字前面可能带 target 前缀）：

| 工具 | Graph |
|---|---|
| `listSites` | `GET /sites?search=` |
| `getSite` | `GET /sites/{site-id}` |
| `getSiteByPath` | `GET /sites/{hostname}:/sites/{siteName}`（URL 是 `/sites/{名字}` 的站点） |
| `listDriveItems` | `GET /sites/{site-id}/drive/root/children`（默认文档库根目录） |
| `getDriveItem` | `GET /sites/{site-id}/drive/items/{item-id}`（元数据；文件上 Graph 还会给短期的 `@microsoft.graph.downloadUrl`） |
| `searchDriveItems` | `GET /sites/{site-id}/drive/root/search(q='{q}')` |

### 为什么用 OpenAPI target，不用 Lambda

[OpenAPI targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-schema-openapi.html) 支持出站 OAuth client credentials。Graph 是公网 HTTPS、JSON。Gateway 自己拿 token、自己把 MCP `tools/call` 转成 HTTP，工具契约就是仓库里的 `infra-sharepoint/schema/graph-sharepoint.openapi.json`。

Lambda target 要自己写工具 schema，还要自己调 Identity 或自己存 secret。只有 OpenAPI 表达不了的操作才值得改走 Lambda。这份 spec **故意没有** `GET .../content`：那个接口返回的是文件字节（或 302 到下载地址），Gateway 的 OpenAPI target [不把 binary media type 当完整支持](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-schema-openapi.html)。要字节内容，用 `getDriveItem` 响应里的 download URL。

CloudFormation 已经有 Gateway、GatewayTarget、OAuth2CredentialProvider，所以这里用 CDK L1，**没有** `AwsCustomResource`，也没有「部署后再跑一段 CLI 才能把 target 接上」的步骤。CDK 的 L2 `OAuth2CredentialProvider.usingMicrosoft` 会把 client secret 解进模板属性；这个示例不用它，改用 `ClientSecretSource: EXTERNAL`。

---

## 1. 前置条件

| 需要 | 说明 |
|---|---|
| 和 Phase 2 同一套本机工具 | Node 22+、pnpm 10、AWS CLI v2、能 `cdk deploy` 的凭证。见 [HOWTO.md](HOWTO.md) 第 0 节 |
| Microsoft 365 tenant，**含 SharePoint** | Business Basic 就有 SharePoint Online。没有 Teams 也能做本示例 |
| 你是这个 tenant 的管理员 | 要能注册 app、做 admin consent、给单个 site 授权。给 site 授权的那一次调用需要 **Sites.FullControl.All**（管理员自己的委托权限，或另一张专门的管理员 app）。**不要**把 `Sites.FullControl.All` 加到 Gateway 用的那张 Graph app 上 |
| region | `ap-southeast-2`。2026-12-16 的 [支持 region 表](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html) 里，Sydney 同时有 Gateway 和 Identity。部署前再看一眼这张表 |

费用：Identity credential provider 和 Gateway 按 [AgentCore 定价](https://aws.amazon.com/bedrock/agentcore/pricing/) 计。这个示例没有 NAT、没有 Lambda、没有一直跑的 runtime。不用了就 `cdk destroy`（第 8 节）。Secrets Manager 的这个 secret 要自己删。

---

## 2. 🖐 注册两个 Entra app

两个 app 都在**同一个 tenant**、**Single tenant**。一个负责出站调 Graph，一个是 Gateway 入站 JWT 的 audience（冒烟脚本也用它来换 token）。

### 2.1 出站：`agentcore-sharepoint-graph`

1. https://entra.microsoft.com → **Entra ID → App registrations → New registration**。
2. Name：`agentcore-sharepoint-graph`。Supported account types：**Accounts in this organizational directory only**。Redirect URI **留空**（client credentials 用不到；3LO 才要 callback）。
3. **Register**。Overview 记下 **Application (client) ID**，下面写作 `<graphAppId>`。
4. **Certificates & secrets → New client secret**。马上复制 **Value**（不是 Secret ID），下面写作 `<graphClientSecret>`。离开页面就看不到了。这个值只进 Secrets Manager，不进 git、不进 `cdk.json`、不进 `-c`。
5. **API permissions → Add a permission → Microsoft Graph → Application permissions**。只加 **`Sites.Selected`**。不要加 `Sites.Read.All`、`Sites.ReadWrite.All`、`Sites.FullControl.All`。
6. **Grant admin consent for \<tenant\>**。这一行变成绿色。
7. 到这一步，app **仍然读不了任何站点**。`Sites.Selected` 只是允许你稍后按站点授权。第 3 节才真正给某一个 site `read`。

### 2.2 入站：`agentcore-sharepoint-gateway`

Gateway 的 JWT authorizer 检查 `iss` 和 `aud`。Entra **v2** access token 的 `aud` 是这张 API app 的 **client id**（不是 `api://...`）。这和 Phase 2 一样，见 [phase1-2-design.md](phase1-2-design.md)。

1. 再 **New registration**，Name：`agentcore-sharepoint-gateway`，同样 Single tenant，Redirect URI 留空。
2. Overview 记下 **Application (client) ID**，下面写作 `<gatewayAppId>`。
3. **App roles → Create app role**：
   - Display name：`Gateway.Invoke`
   - Allowed member types：**Applications**
   - Value：`Gateway.Invoke`
   - State：Enabled
4. **Manifest** → `"api"` 里 `"requestedAccessTokenVersion": 2`（旧 manifest 是 `"accessTokenAcceptedVersion": 2`）→ **Save**。
5. **Expose an API**：Application ID URI 保持默认 `api://<gatewayAppId>` 即可。
6. **API permissions → Add a permission → APIs my organization uses** → 搜 `agentcore-sharepoint-gateway` → **Application permissions** → `Gateway.Invoke` → **Add**。再 **Grant admin consent**。
7. **Certificates & secrets** 再建一个 client secret，只给本机冒烟脚本用。记作 `<gatewayClientSecret>`。不要把它写进 Gateway 的 credential provider（那张 secret 是 Graph app 的）。

冒烟脚本用 `<gatewayAppId>` + `<gatewayClientSecret>` 向 Entra 要 token，scope 是 `api://<gatewayAppId>/.default`。v2 token 里 `aud` 仍是 `<gatewayAppId>` 这个 GUID，`roles` 含 `Gateway.Invoke`，`azp` 也是 `<gatewayAppId>`（自己给自己换票）。

可选：`-c inboundAllowedClients=<gatewayAppId>`。栈会加一条 custom claim，要求 `azp` 等于这个 GUID。**不要**指望 `AllowedClients`：Entra 的 access token 没有 `client_id` 这个 claim（v2 是 `azp`，v1 是 `appid`），Phase 2 已经踩过这个差别。

### 2.3 ID 都在哪

| 要找的 | 位置 |
|---|---|
| Tenant ID `<tenantId>` | entra.microsoft.com → **Overview → Tenant ID**（也叫 Directory ID） |
| `<graphAppId>` / `<gatewayAppId>` | 对应 app → **Overview → Application (client) ID** |
| Site ID `<siteId>` | 第 3.1 节。形状是 `hostname,siteCollectionGuid,webGuid`，中间是英文逗号 |

---

## 3. 🖐 只授权一个站点（Sites.Selected）

`Sites.Selected` 的 admin consent **不会**打开所有 site。还要用管理员身份调用：

`POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions`

body：

```json
{
  "roles": ["read"],
  "grantedToIdentities": [{
    "application": {
      "id": "<graphAppId>",
      "displayName": "agentcore-sharepoint-graph"
    }
  }]
}
```

`roles` 用 `read` 就够本示例（读元数据和文件内容）。`write` / `manage` / `fullcontrol` 不要给这张 app，除非你以后明确要改文件。

这次调用的权限是 **Sites.FullControl.All**（委托或应用）。Graph 文档：[Create permission](https://learn.microsoft.com/en-us/graph/api/site-post-permissions?view=graph-rest-1.0)、[Selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)。用 Gateway 那张只挂了 `Sites.Selected` 的 app 去 POST，会 403。这是预期的。

### 3.1 先拿到 site id

用 SharePoint 管理员打开 https://developer.microsoft.com/graph/graph-explorer ，右上角登录，**Modify permissions** 里同意委托的 `Sites.Read.All`（查 id）以及后面授权要用的 `Sites.FullControl.All`。

假设测试站点是 `https://<tenant>.sharepoint.com/sites/AgentCoreTest`：

```http
GET https://graph.microsoft.com/v1.0/sites/<tenant>.sharepoint.com:/sites/AgentCoreTest
```

响应里的 `id` 就是 `<siteId>`，形如 `<tenant>.sharepoint.com,<guid>,<guid>`。

### 3.2 Graph Explorer 授权

```http
POST https://graph.microsoft.com/v1.0/sites/<siteId>/permissions
```

body 用上面的 JSON，`<graphAppId>` 换成 2.1 的 Application (client) ID。成功是 **201**，响应里有 permission `id`。

再验一次（仍用管理员身份，或等第 6 节的冒烟）：

```http
GET https://graph.microsoft.com/v1.0/sites/<siteId>
```

用 Graph app 的 app-only token 时，没授权的 site 应该是 403，授权过的 site 返回 200。Graph Explorer 默认是**用户**委托 token，看到的是你自己的权限，不能代替 app-only 的验证。

### 3.3 ⌨️ 或者用仓库里的脚本

脚本不保存 token。优先把管理员 bearer token 放进一个不提交的文件（Graph Explorer 的 Access token 标签页可以复制）：

```bash
cd infra-sharepoint
umask 077
printf '%s' '<paste bearer token>' > /tmp/graph-admin.token
GRAPH_ADMIN_TOKEN_FILE=/tmp/graph-admin.token \
GRAPH_APP_ID='<graphAppId>' \
SITE_ID='<siteId>' \
python3 scripts/grant-site-permission.py
rm -f /tmp/graph-admin.token
```

`ROLE` 默认 `read`。脚本只打 permission id，不打 token。

---

## 4. ⌨️ 把 Graph app 的 secret 放进 Secrets Manager

在**要部署的 region**（默认 `ap-southeast-2`）建 secret。名字可以改，部署时用 `-c graphClientSecretName=` 对齐。JSON 里三个字段都放上，人眼对得上；CDK **只读** `clientSecret` 这一键。`clientId` 和 `tenantId` 还是要用 `-c` / 环境变量传，因为 CloudFormation 的 `MicrosoftOauth2ProviderConfig` 里这两项是普通字符串，只有 client secret 有 `SecretReference`。

```bash
aws secretsmanager create-secret \
  --region ap-southeast-2 \
  --name agentcore-sharepoint/graph-app \
  --description "Entra app-only client for the SharePoint AgentCore example" \
  --secret-string '{"clientId":"<graphAppId>","clientSecret":"<graphClientSecret>","tenantId":"<tenantId>"}'
```

轮换 secret：

```bash
aws secretsmanager put-secret-value \
  --region ap-southeast-2 \
  --secret-id agentcore-sharepoint/graph-app \
  --secret-string '{"clientId":"<graphAppId>","clientSecret":"<new secret>","tenantId":"<tenantId>"}'
```

不要把这条命令写进仓库，也不要让 secret 出现在 shell 历史里可以的话用 `--cli-input-json file://` 指向一个不提交的文件。`cdk.out/` 已被 gitignore；里面会有 client id 和 tenant id（不是 secret），也不要提交。

JSON 键名如果不用 `clientSecret`，部署时加 `-c graphClientSecretJsonKey=<键名>`。

---

## 5. ⌨️ synth 和 deploy

仓库根目录已经把 `infra-sharepoint` 放进 pnpm workspace。

```bash
pnpm install
cd infra-sharepoint
pnpm test                 # jest：模板里没有 ClientSecret，出站是 OAUTH + CLIENT_CREDENTIALS
pnpm exec cdk synth       # 占位 GUID，不连 AWS
```

占位符只为了让不带参数的 `cdk synth` 能过。CDK 调 app 时分不出这次是 synth 还是 deploy，所以占位符**不会**在 deploy 时自动被拒绝，终端会打一条警告。部署前必须换成下面的真实 id，否则会在账号里建出一个指向假 tenant 的 Gateway。

```bash
pnpm exec cdk deploy AgentCoreSharepoint \
  --region ap-southeast-2 \
  -c entraTenantId='<tenantId>' \
  -c graphClientId='<graphAppId>' \
  -c inboundAudience='<gatewayAppId>' \
  -c inboundAllowedClients='<gatewayAppId>' \
  -c graphClientSecretName=agentcore-sharepoint/graph-app
```

同一组值也可以用环境变量：`ENTRA_TENANT_ID`、`GRAPH_CLIENT_ID`、`INBOUND_AUDIENCE`、`INBOUND_ALLOWED_CLIENTS`（逗号分隔）、`GRAPH_CLIENT_SECRET_NAME`、`GRAPH_CLIENT_SECRET_JSON_KEY`、`INBOUND_TOKEN_VERSION`（默认 `2`）。

**不要**传 `-c graphClientSecret=...`。app 见到这个 context 键会失败，避免 secret 进 `cdk.context.json` 或模板。

会创建：

| 资源 | 作用 |
|---|---|
| `AWS::BedrockAgentCore::OAuth2CredentialProvider` | 名字 `sharepoint-graph-entra`，vendor `MicrosoftOauth2`，`ClientSecretSource: EXTERNAL` |
| `AWS::BedrockAgentCore::Gateway` | 名字 `sharepoint-graph`，`ProtocolType: MCP`，`AuthorizerType: CUSTOM_JWT`，discovery URL 是你的 tenant 的 v2 OIDC 文档，`AllowedAudience` 是 `<gatewayAppId>` |
| `AWS::BedrockAgentCore::GatewayTarget` | 名字 `graph-sharepoint`，inline OpenAPI，`CredentialProviderType: OAUTH`，`GrantType: CLIENT_CREDENTIALS`，scope `https://graph.microsoft.com/.default`，`ProviderArn` 指向上面的 credential provider |
| IAM role | `bedrock-agentcore.amazonaws.com` 可担任，限制 `aws:SourceAccount` 和 `aws:SourceArn` = `gateway/sharepoint-graph-*`。策略按[出站 OAuth 文档](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html)：`GetWorkloadAccessToken`、`GetResourceOauth2Token`（workload identity、token vault、credential provider ARN 都在），以及这个 secret 的 `secretsmanager:GetSecretValue` |

栈**不创建** secret。secret 必须先存在，否则 Identity 在第一次真正去读的时候会失败（创建 provider 时 CFN 只保存引用）。

输出里看 `GatewayUrl`、`GatewayId`、`CredentialProviderArn`、`InboundAudience`。没有 secret 值。

v1 token（不推荐）：manifest 保持 v1，`-c inboundTokenVersion=1`，`-c inboundAudience=api://<gatewayAppId>`。discovery URL 会去掉 `/v2.0`。

如果 target 创建失败，报错指向 `search(q='{q}')` 这种 OData 路径：Gateway 对 path 的支持见 OpenAPI 限制表。那时从 `schema/graph-sharepoint.openapi.json` 删掉 `searchDriveItems` 再部署。`listDriveItems` 不依赖这个路径。这是本示例里唯一一处「文档允许、创建时才知道行不行」的点，见第 9 节。

---

## 6. ⌨️ 冒烟：tools/list 和一次 tool call

用入站 app 换 token，打 Gateway 的 MCP 端点。官方调用方式是 `POST <GatewayUrl>/mcp`，`MCP-Protocol-Version: 2025-11-25`，body 是 JSON-RPC `tools/list` / `tools/call`（[列出工具](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-using-mcp-list.html)）。这个 Gateway 的 `supportedVersions` 含 `2025-03-26`、`2025-06-18`、`2025-11-25`，**不含** `2026-07-28`（那一版要额外的 `Mcp-Method` 头和 `_meta`）。

```bash
cd infra-sharepoint
umask 077
printf '%s' '<gatewayClientSecret>' > /tmp/gateway-inbound.secret
TENANT_ID='<tenantId>' \
INBOUND_CLIENT_ID='<gatewayAppId>' \
INBOUND_CLIENT_SECRET_FILE=/tmp/gateway-inbound.secret \
GATEWAY_URL='<GatewayUrl 输出>' \
SITE_ID='<siteId>' \
node scripts/smoke-gateway.mjs
rm -f /tmp/gateway-inbound.secret
```

脚本会：

1. 用 client credentials 向 `https://login.microsoftonline.com/<tenantId>/oauth2/v2.0/token` 要 token，scope 默认 `api://<gatewayAppId>/.default`。
2. 只打印 `aud` / `azp` / `roles` / `ver`，不打印 token 和 secret。
3. `tools/list`。工具名可能是 `getSite`，也可能是 `graph-sharepoint___getSite`（target 名 + `___` + operationId，以 list 的结果为准）。
4. 默认 `tools/call` `getSite`，参数 `siteId`。

其它工具：`TOOL=listDriveItems`、`TOOL=listSites`（`SEARCH=*`）、`TOOL=searchDriveItems`（还要 `SEARCH`）、`TOOL=getDriveItem`（还要 `ITEM_ID`）、`TOOL=getSiteByPath`（`SITE_HOSTNAME` + `SITE_NAME`）。

`aud` 必须等于部署时的 `inboundAudience`。对不上时 Gateway 401。Graph 侧 403 多半是第 3 节的 site permission 还没给到 `<graphAppId>`，或者给错了 site。

---

## 7. 取舍

### 7.1 app-only（2LO）看到的是 app 被授予的一切

Client credentials 换出来的 Graph token **没有用户**。Gateway 后面每个调用方（只要入站 JWT 通过）都共用这一张 app 身份。所以 app 能读的站点，就是任何拿到 Gateway 调用权的人能读的站点。

因此 Graph 权限用 **`Sites.Selected` + 单个 site 的 `read`**，不用 `Sites.Read.All`。`Sites.Read.All` 会让这张 app（以及所有 Gateway 调用方）读到 tenant 里全部 site。

这道边界在 Microsoft 那边，不在 Gateway 的 JWT 里。入站 JWT 只决定「谁可以让 Gateway 去用这张 app 身份」。

### 7.2 按用户过滤要 OBO / 3LO，本示例没有配

要「这个人在 SharePoint 里看不到的文件，agent 也看不到」，2LO 做不到。需要用户委托：

- **3LO（authorization code）**：Gateway target 的 `GrantType` 可以是 `AUTHORIZATION_CODE`，并要 `DefaultReturnUrl`。用户在浏览器里同意。见 [target 出站授权](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-building-adding-targets-authorization.html)。
- **OBO / token exchange**：同一页写了 `GrantType: TOKEN_EXCHANGE`，用入站用户 token 换一张打向 Graph 的 token。Identity 侧的说明在 [On-behalf-of token exchange](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/on-behalf-of-token-exchange.html)。`customParameters` 跟 IdP 有关，Entra 要的字段以当天文档为准。

本仓库 **Phase 3** 已经有一条用户 token 的路，但是打到 **AgentCore Runtime**，不是打到 Gateway target：Teams SSO → Azure Bot OAuth connection 做 OBO → 用户的 Entra token → Phase 2 runtime 的 JWT authorizer。步骤在 [HOWTO-phase3.md](HOWTO-phase3.md) 第 4.4 节（connection 名 `AgentCoreSSO`）。设计说明里也写了：agent 要代表用户调 Graph 时，不要把用户 token 直接往下传，见 [phase1-2-design.md](phase1-2-design.md) 认证一节。

**用户委托能不能挂在 Gateway target 上，以当天的 Gateway 出站授权文档为准。** 2026-12-16 的文档把 authorization code 和 token exchange 都列在 OpenAPI target 的支持表里，但这个示例没有启用，也没有在真实账号里验证。用之前再对一下上面两个链接，尤其是 Entra 的 `customParameters` 和 callback URL（credential provider 的 `CallbackUrl` 输出要登记到 app 的 Web redirect URI，2LO 用不到）。

### 7.3 只是为了 RAG 时，Knowledge Base 的 SharePoint 数据源往往更简单

如果目标是「把文档库爬进索引再按用户过滤检索」，而不是让 agent 当场列目录、按 path 取站点，Bedrock Managed Knowledge Base 的 SharePoint connector 更直接：

- 认证类型 **`ENTRA_ID_APP_ONLY`**，用证书（PKCS#12 放在 S3），不是本示例这种 client secret。
- 可以打开 **ACL**：同步时带上 SharePoint 的权限，查询时按你传入的用户做过滤。文档写明这是过滤，不是独立的安全边界，调用方仍要自己认证用户。
- 连接参数和 ACL 要求见 [Connect a SharePoint data source](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-ds-sharepoint-connect.html) 和 [Document-level access controls](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-ds-sharepoint-acl.html)。

Gateway 适合「agent 要调用少量活的 Graph API」。Knowledge Base 适合「整库检索」。两件事情可以并存，这个示例不部署 Knowledge Base。

---

## 8. 清理

```bash
cd infra-sharepoint
pnpm exec cdk destroy AgentCoreSharepoint \
  -c entraTenantId='<tenantId>' \
  -c graphClientId='<graphAppId>' \
  -c inboundAudience='<gatewayAppId>'
```

`destroy` **不会**删 Secrets Manager secret，也不会删 Entra app。secret 确认没有别的引用后再：

```bash
aws secretsmanager delete-secret \
  --region ap-southeast-2 \
  --secret-id agentcore-sharepoint/graph-app \
  --force-delete-without-recovery
```

Entra 里删两个 app registration。站点上的 permission 可以 `DELETE /sites/{site-id}/permissions/{permission-id}`（同样要管理员权限）。

---

## 9. 支持范围，以及还没在真实账号里验证的部分

已核对、并且 CFN 有正式资源，所以 **没有自定义资源、没有「创建后再手工补 target」**：

- [AWS::BedrockAgentCore::OAuth2CredentialProvider](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-bedrockagentcore-oauth2credentialprovider.html)，vendor 允许值包含 `MicrosoftOauth2`。`MicrosoftOauth2ProviderConfig` 的 `ClientSecretSource` 允许 `EXTERNAL`，`ClientSecretConfig` 是 `SecretId` + `JsonKey`。
- [AWS::BedrockAgentCore::Gateway](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-bedrockagentcore-gateway.html)，`AuthorizerType` 含 `CUSTOM_JWT`。
- [AWS::BedrockAgentCore::GatewayTarget](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-bedrockagentcore-gatewaytarget.html)，`Mcp.OpenApiSchema` 可以是 `InlinePayload`，出站 `OauthCredentialProvider.GrantType` 的 API 允许值含 `CLIENT_CREDENTIALS`。

没有用、文档标了 preview 的能力：出站 **JWT-SVID**，以及 Gateway 上的 **IAM Agent and workload identity**。本栈不设 `WorkloadIdentityTemplateArn`，用的是创建 Gateway 时自动出现的 AgentCore Identity workload identity。角色策略里的 `workload-identity/<gateway 名小写>-*` 来自出站授权文档；如果以后打开 IAM workload identity（preview），同一页说 `GetWorkloadAccessToken` 的资源要改，因为那时不再创建 AgentCore Identity workload identity。

不确定、或只有部署/调用时才知道的事：

1. **`searchDriveItems` 和 `getSiteByPath` 的路径**。search 带括号和引号（Graph 的 OData function）；getSiteByPath 在同一个 path segment 里是 `{hostname}:`。OpenAPI 限制里，复杂的 path serializer 不支持。这两处都是字面量加普通 `{param}`，不是 serializer，但 target 创建时仍可能拒绝。失败就从 spec 里删掉对应 operation。`getSite` 和 `listDriveItems` 是普通路径，不依赖它们。
2. **工具名的前缀**。冒烟脚本同时接受 `getSite` 和 `...___getSite`。以 `tools/list` 为准。
3. **`GetSecretValue` 放在 Gateway 角色上**，是出站 OAuth 文档里的策略（文档里的 secret ARN 是创建 provider 时返回的那一个）。`EXTERNAL` 时 secret 是你自己的。同账号、身份策略通常就够。如果运行时说读不到 secret，再查 secret 是否用了客户托管 KMS key（角色还要 `kms:Decrypt`）。本示例按 AWS 托管密钥 `aws/secretsmanager` 来写，没有加 KMS 权限。
4. **`listSites?search=*` 在只有 `Sites.Selected` 时**，有的 tenant 返回已授权站点，有的返回 403。冒烟默认打 `getSite`，不依赖 search。
5. **custom claim 的 `azp`**。`ClaimMatchValue` 的语法以 CFN 的 `MatchValueString` / `MatchValueStringList` 为准（同一页正文里还出现过 “matchValueArray” 这个说法）。多个 client id 时用 `STRING_ARRAY` + `CONTAINS`。没有在真实 Gateway 上验证过拒绝错误的 `azp`。
6. **AuthorizerType 能不能原地改**。当前 CFN 页写的是 Update requires: No interruption。旧文章说过这个字段不可变。真改失败就删掉 Gateway 重建（target 会跟着换）。
7. **Region**。以 [agentcore-regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html) 当天的表为准。本文写作时 Sydney 的 Gateway 和 Identity 都是支持的，不是「只在 us-east-1」。
8. **Gateway 和 target 的创建顺序**。模板用 `Ref` / `Fn::GetAtt` 让 target 等 Gateway 和 credential provider 创建完。如果 CloudFormation 在 Gateway 还没到 READY 时就建 target 并失败，那是服务端的完成条件问题；这个示例没有加 waiter 或自定义资源。

这个 PR **没有部署**，也没有拿真实 tenant 打通过冒烟。`cdk synth` 和 jest 只证明模板形状。

---

## 10. 出处

- Identity，Microsoft 出站：[Microsoft Entra as a credential provider](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-idp-microsoft.html)（创建 provider 的 JSON 是 API 形状；CFN 属性名以 Template Reference 为准，vendor 字符串是 `MicrosoftOauth2`）
- Gateway 出站 OAuth、角色策略：[Set up outbound authorization](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html)
- Target 上的 `CLIENT_CREDENTIALS` / `AUTHORIZATION_CODE` / `TOKEN_EXCHANGE`：[authorization for a gateway target](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-building-adding-targets-authorization.html)
- OpenAPI 限制：[OpenAPI schema targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-schema-openapi.html)
- 调 MCP：[Use a gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-using.html)、[tools/list](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-using-mcp-list.html)
- Region：[Supported AWS Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)
- OBO（Identity，不是本示例的配置）：[On-behalf-of token exchange](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/on-behalf-of-token-exchange.html)
- 本仓库用户 token 进 Runtime 的做法：[HOWTO-phase3.md](HOWTO-phase3.md) 第 4.4 节
- Graph：[`Sites.Selected`](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)、[给 site 建 permission](https://learn.microsoft.com/en-us/graph/api/site-post-permissions?view=graph-rest-1.0)
- 只做检索时的另一条路：[SharePoint data source](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-ds-sharepoint-connect.html)、[ACL](https://docs.aws.amazon.com/bedrock/latest/userguide/kb-managed-ds-sharepoint-acl.html)
