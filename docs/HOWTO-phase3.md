# HOWTO：Phase 3，在 Microsoft Teams 里调用 AgentCore（用你自己的 Microsoft 365 tenant）

> 前提：Phase 1、Phase 2 已经按 [HOWTO.md](HOWTO.md) 跑通，特别是 **Phase 2 的 Entra runtime**（`agentcore_poc_entra_echo`）能用 Entra v2 token 调通。
> 标记沿用 HOWTO.md：**🖐 手动**是在 portal 里点的步骤，**⌨️ 命令**是在终端里跑的步骤。
> Region：`ap-southeast-2`。占位符：`<tenantId>` = 你的 Directory (tenant) ID；`<appId>` = Phase 2 的 `agentcore-poc-web` 的 Application (client) ID；`<botAppId>` = 本文 3.1 新建的 bot app 的 Application (client) ID。

---

## 0. Phase 3 要做成什么

用户在 Teams 里给 bot 发一句话，bot 用**这个用户自己的 Entra token** 去调 Phase 2 的 AgentCore runtime，echo 和用户身份流式回到 Teams。

```
 Teams 客户端 ──> Bot Connector (Microsoft) ──POST /api/messages──> 你的 bot (apps/teams-bot)
   (用户 xin.test)        │  Bot Framework JWT                        │ ① SDK 校验 Bot Framework JWT
                          │                                           │ ② Teams SSO：向 Azure Bot Token Service 要用户 token
                          │<──────── OAuth connection "AgentCoreSSO" ─┤    (Token Service 做 OBO，换出 aud=<appId> 的 v2 token)
                          │                                           │ ③ POST .../runtimes/<entra ARN>/invocations
                                                                      │    Authorization: Bearer <用户 token>
                                                       AgentCore Entra runtime（Phase 2，原封不动）
                                                         customJWTAuthorizer：iss=你的 tenant v2，aud=<appId>
                                                                      │
                                                              echo agent（同一份 main.py）
```

**关键设计：Phase 2 的 runtime 一行都不改。** Azure Bot 的 OAuth connection 直接请求 `api://<appId>/access_as_user`，Token Service 换出来的 token 和 Phase 2 网页拿到的 token 是同一种（`aud=<appId>`，v2），所以 AgentCore 直接接受。

### 三种跑法（同一份 bot 代码，同一个 Azure Bot、Teams app、AgentCore runtime）
| 步骤 | bot 跑在哪 | 需要的东西 | 目的 |
|---|---|---|---|
| **3A（先做）** | 你的 Mac + 公网 HTTPS 隧道 | 不需要域名，不需要 Docker，bot 甚至不需要 AWS 凭证 | 把 Teams ↔ bot ↔ AgentCore 整条链路和 SSO 调通 |
| **3B（可选）** | AWS ECS Fargate + ALB（`infra-teams`，第 9 节） | 一个你能控制 DNS 的域名 + ACM 证书 + Docker | 常驻云上；适合回复慢（>15 秒）、要长时间流式输出的 agent |
| **3C（可选，推荐给本 PoC）** | AWS Lambda + API Gateway（`infra-teams`，第 10 节） | Docker（不需要域名、证书、VPC） | 常驻云上、空闲几乎不花钱；适合回复快的 agent（echo 1–3 秒） |

换宿主时只改两处：Azure Bot 的 **Messaging endpoint**，以及 Teams app 包里的 `validDomains`（用新主机名重新跑 `build-teams-app.sh`，version +1）。

> 代码里还有一个 `iam` 模式（bot 用 IAM 角色 SigV4 调 runtime）。它需要一个**IAM 鉴权的 runtime**，现在的 `infra` 里没有这种 stack（两个 runtime 都是 JWT）。本 HOWTO 直接走 `jwt` 模式。

---

## 1. 前置条件和费用

| 需要 | 说明 |
|---|---|
| Microsoft 365 tenant，**含 Teams** | 推荐 Business Basic（HOWTO.md 2.1 选项 A）。下单时确认是**带 Teams** 的版本，不是 "(no Teams)" |
| 这个 tenant 里的 Azure 订阅 | 用来建 **Azure Bot** 资源。标准通道（Teams）不收费，选 F0 免费档 |
| Phase 2 的 app、用户、runtime | `agentcore-poc-web`（已做 2.4 Expose API、2.5 v2 manifest）、`xin.test`、`agentcore_poc_entra_echo` |
| 公网 HTTPS 隧道工具（3A） | 推荐 `cloudflared`（`brew install cloudflared`，免登录）或 Microsoft `devtunnel` |
| Teams **桌面客户端**或 teams.microsoft.com | 上传自定义 app 用 |
| 3B 额外需要 | 域名 + Route 53 或别家 DNS、ACM 证书、Docker Desktop |

**费用：**
- Business Basic：试用 1 个月要绑信用卡，到期自动转付费（约 AU$10.50/用户/月，按年付，不含 GST）。不要的话提前在 admin center 关掉 recurring billing。
- Azure Bot F0：0。Azure 订阅本身不收费，只有用到的资源才收费。
- 3A：AWS 只有 AgentCore 调用费，几乎为 0。
- 3B：**NAT Gateway 约 US$35/月 + ALB 约 US$20/月 + Fargate 约 US$10/月**，不用时请 `cdk destroy`。
- 3C：按请求计费。个人测试量下 Lambda、API Gateway、DynamoDB 基本都在免费额度内，ECR 里存镜像约 US$0.01/月。

---

## 2. 🖐 准备 Microsoft 365 tenant

### 2.1 确认 tenant 和 Phase 2 是同一个
所有东西（bot 的 app、Azure Bot、Teams 用户、Phase 2 的 `agentcore-poc-web`）必须在**同一个 tenant**，因为 Phase 2 runtime 只信任 `<tenantId>` 签发的 token。

1. 用全局管理员（如 `admin@<yourname>.onmicrosoft.com`）登录 https://admin.microsoft.com 。
2. **Billing → Your products**：应该能看到 Microsoft 365 Business Basic（或其他含 Teams 的订阅）。
3. entra.microsoft.com → **Overview**：Tenant ID 应该等于 Phase 2 用的 `<tenantId>`。

> 如果你 Phase 2 用的是免费 Azure 账号的 "Default Directory"（HOWTO.md 2.1 选项 B），那个 tenant 没有 Teams。你得在 M365 tenant 里重做 Phase 2 的 2.2–2.9（新 tenant ID，重新部署 `AgentCorePoc-Entra`），再回来做 Phase 3。

### 2.2 给测试用户分配 license
Teams 只对**有 license** 的用户可用。Phase 2 建的 `xin.test` 默认没有 license。

1. admin.microsoft.com → **Users → Active users** → 点 `xin.test` → **Licenses and apps**。
2. 勾上 **Microsoft 365 Business Basic**，确认下面的 apps 里 **Microsoft Teams** 是开着的，**Save changes**。
3. 用 `xin.test` 打开 https://teams.microsoft.com ，确认能进 Teams。新 license 可能要等几分钟到 1 小时。

### 2.3 打开 "上传自定义 app"（最长 24 小时生效，**先做这步**）
1. 打开 https://admin.teams.microsoft.com 。新建的 tenant 里 Teams admin center 可能要等一阵才完整出现。
2. **Teams apps → Setup policies → Global (Org-wide default)**，打开 **Upload custom apps**，**Save**。
3. **Teams apps → Manage apps → Actions → Org-wide app settings**，确认 **Custom apps / Let users interact with custom apps** 是开着的，**Save**。
4. 策略生效最长约 24 小时。等待期间继续做下面的 Azure 部分。

出处：[Prepare your Microsoft 365 tenant](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/build-and-test/prepare-your-o365-tenant)

### 2.4 在同一个 tenant 里开 Azure 订阅
1. 用同一个管理员账号打开 https://portal.azure.com 。右上角头像 → **Switch directory**，确认当前目录是你的 M365 tenant（不是个人账号的 Default Directory）。
2. 搜索 **Subscriptions**。已经有订阅就跳过；没有的话 **+ Add**，选 **Pay-as-you-go**（或 Azure free account）。要绑信用卡，但 Azure Bot F0 不产生费用。
3. 订阅 → **Settings → Resource providers**，搜 `Microsoft.BotService`，如果是 NotRegistered 就点 **Register**。

---

## 3. 🖐 注册 bot 的 Entra app（`agentcore-poc-teams-bot`）

这是一个**新的** app，和 Phase 2 的 `agentcore-poc-web` 分开：bot 用它向 Bot Framework 证明身份，也用它做 Teams SSO。

### 3.1 新建 app
1. entra.microsoft.com → **Entra ID → App registrations → New registration**。
2. Name：`agentcore-poc-teams-bot`。
3. Supported account types：**Accounts in this organizational directory only (Single tenant)**。
4. Redirect URI：平台选 **Web**，填 `https://token.botframework.com/.auth/web/redirect`。
5. **Register**。在 Overview 记下 **Application (client) ID**，下面记作 `<botAppId>`。

### 3.2 Client secret
1. **Certificates & secrets → New client secret**，描述 `teams-bot`，有效期按需。
2. 马上复制 **Value**（不是 Secret ID），下面记作 `<botSecret>`。离开页面就看不到了。

### 3.3 Expose an API（Teams SSO 必须）
1. **Expose an API** → Application ID URI 点 **Add**，**改成** `api://botid-<botAppId>`（不是默认的 `api://<botAppId>`），**Save**。
2. **Add a scope**：Scope name `access_as_user`，Who can consent **Admins and users**，显示名和描述随便填，State **Enabled**，**Add scope**。
3. **Add a client application**，把 Teams 客户端预授权到这个 scope（各加一次，都勾上 `access_as_user`）：
   - `1fec8e78-bce4-4aaf-ab1b-5451cc387264`（Teams 桌面 / 手机）
   - `5e3ce6c0-2b1f-4285-8d4b-75ee78787346`（Teams 网页版）

### 3.4 Manifest：v2 token
和 Phase 2 的 2.5 一样：**Manifest** → `"api"` 里 `"requestedAccessTokenVersion": 2`（旧版 manifest 是 `"accessTokenAcceptedVersion": 2`）→ **Save**。

### 3.5 API permissions（让 bot 能代表用户拿 `agentcore-poc-web` 的 token）
> 在 **`agentcore-poc-teams-bot`**（bot 自己的 app）里操作。意思是：允许 bot 这个 client **代表登录用户**调用 `agentcore-poc-web` 这个 API。拿到的仍然是**用户的委托 token**（`oid` = 用户，`scp=access_as_user`，`azp` = bot），只是 `aud` 换成了 Phase 2 runtime 认的 `<appId>`。Teams SSO 直接给的 token `aud` 是 `api://botid-<botAppId>`，runtime 会 401，所以要由 Token Service 做一次 OBO 交换。
1. **API permissions → Add a permission → APIs my organization uses** → 搜 `agentcore-poc-web` → **Delegated permissions** → 勾 `access_as_user` → **Add permissions**。
2. 再加 **Microsoft Graph → Delegated**：`openid`、`profile`、`offline_access`（`User.Read` 默认就有）。
3. 点 **Grant admin consent for <tenant>**，所有行 Status 变绿勾。

> 这一步就是把 Phase 3 接到 Phase 2 的桥：bot 拿到的用户 token 的 `aud` 会是 `agentcore-poc-web`（`<appId>`），Phase 2 runtime 才会放行。
> 如果你在 Phase 2 的 2.8 打开了 **Assignment required**，`xin.test` 已经被分配到 `agentcore-poc-web`，这里不用再动。

---

## 4. 🖐 建 Azure Bot 资源

### 4.1 创建
1. portal.azure.com → **Create a resource** → 搜 **Azure Bot** → **Create**。
2. 填写：
   - Bot handle：`agentcore-poc-bot`（全局唯一，随便起）
   - Subscription / Resource group：新建 `rg-agentcore-poc`
   - Data residency：**Global**
   - Pricing tier：点 **Change plan** 选 **Free (F0)**
   - Type of App：**Single Tenant**
   - Creation type：**Use existing app registration**
   - App ID：`<botAppId>`；App tenant ID：`<tenantId>`
3. **Review + create → Create**，完成后 **Go to resource**。

### 4.2 打开 Teams 通道
**Settings → Channels** → **Microsoft Teams** → 同意条款 → **Apply**。Messaging 选 **Microsoft Teams Commercial**（默认）。

### 4.3 Messaging endpoint 先放着
**Settings → Configuration → Messaging endpoint** 先留空或随便填，第 6 步有了隧道地址再改。

### 4.4 OAuth connection `AgentCoreSSO`（**最关键的一步**）
**Settings → Configuration → Add OAuth Connection Settings**：

| 字段 | 值 |
|---|---|
| Name | `AgentCoreSSO`（必须和 bot 的 `OAUTH_CONNECTION_NAME` 一致，代码默认就是这个） |
| Service Provider | **Azure Active Directory v2**（新版 portal 可能叫 Microsoft Entra ID v2） |
| Client id | `<botAppId>` |
| Client secret | `<botSecret>` |
| Token Exchange URL | `api://botid-<botAppId>` |
| Tenant ID | `<tenantId>` |
| Scopes | 见下面的代码块（直接复制，**不要带反引号**） |

Scopes 填这一行（空格分隔，不要带 `` ` `` 或引号）：
```
api://<appId>/access_as_user openid profile offline_access
```
Token Exchange URL 同样是纯文本：`api://botid-<botAppId>`（填的时候去掉两边的反引号）。

**Save**，再点开这条 connection → **Test Connection** → 用 `xin.test` 登录 → 页面会显示一个 token。

✅ 验证（这一步过了，后面基本就通了）：把 token 贴到 https://jwt.ms ：
- `aud` = `<appId>`
- `iss` = `https://login.microsoftonline.com/<tenantId>/v2.0`
- `ver` = `2.0`，`scp` = `access_as_user`

这三个对上，Phase 2 runtime 就会接受它。你还可以直接拿它测：
```bash
TOKEN=<贴进来> ./scripts/invoke-runtime.sh "$(python3 -c "import json;print(json.load(open('cdk-outputs-entra.json'))['AgentCorePoc-Entra']['AgentRuntimeArn'])")" "hello from bot token"
```
应该返回 200 和 SSE 流。

---

## 5. ⌨️ 3A：在本机跑 bot

### 5.1 配置 `.env`
```bash
cd apps/teams-bot
cp env.example .env
```
编辑 `apps/teams-bot/.env`（这个文件不要提交）：
```
# Bot 身份（Agents SDK 读 clientId/clientSecret/tenantId；Microsoft* 是兼容写法）
clientId=<botAppId>
clientSecret=<botSecret>
tenantId=<tenantId>
MicrosoftAppId=<botAppId>
MicrosoftAppPassword=<botSecret>
MicrosoftAppTenantId=<tenantId>
MicrosoftAppType=SingleTenant

OAUTH_CONNECTION_NAME=AgentCoreSSO

AWS_REGION=ap-southeast-2
AGENTCORE_REGION=ap-southeast-2
AGENTCORE_QUALIFIER=DEFAULT
AGENTCORE_AUTH_MODE=jwt
AGENTCORE_JWT_RUNTIME_ARN=<cdk-outputs-entra.json 里的 AgentRuntimeArn>
AGENTCORE_IAM_RUNTIME_ARN=

# 留空！OAuth connection 的 Scopes 已经换出了 aud=<appId> 的 token。
# 设了这个，代码会先走 SDK 的 exchangeToken，需要额外的 OBO 配置。
AGENTCORE_OBO_SCOPES=

PORT=3978
NODE_ENV=development
```
注意：
- `AGENTCORE_OBO_SCOPES` 必须**留空**（`env.example` 默认就是空的）。设了值，代码会改走 SDK 的 `exchangeToken`，需要额外的 OBO 配置。
- jwt 模式下 bot 调 AgentCore 用的是普通 HTTPS + Bearer token，**不需要 AWS 凭证**。

### 5.2 启动 bot
`pnpm dev` 会用 Node 的 `--env-file=.env` 读取配置（等同于 `node --env-file=.env --import tsx src/index.ts`）：
```bash
cd apps/teams-bot
pnpm dev
# 看到：messaging endpoint listening on 0.0.0.0:3978 mode=jwt region=ap-southeast-2
```
另开一个终端确认：
```bash
curl -s localhost:3978/api/health     # {"status":"ok","authMode":"jwt","region":"ap-southeast-2"}
```

### 5.3 开 HTTPS 隧道
```bash
cloudflared tunnel --url http://localhost:3978
# 输出里有一行： https://<random-words>.trycloudflare.com
```
- 这个地址每次重启 cloudflared 都会变，变了就要重做 6.1 和 7.1。
- 想要固定地址可以用 Microsoft dev tunnels：`brew install --cask devtunnel`，`devtunnel user login`，`devtunnel host -p 3978 --allow-anonymous`。

> 安全提醒：隧道把本机 3978 端口暴露到公网。`/api/messages` 有 Bot Framework JWT 校验（`authorizeJWT`），外人伪造不了消息，但测完还是把隧道关掉。

---

## 6. 🖐 把 Azure Bot 指向你的 bot

### 6.1 设置 Messaging endpoint
Azure Bot → **Settings → Configuration → Messaging endpoint**：
```
https://<random-words>.trycloudflare.com/api/messages
```
**Apply**。

### 6.2（可选）用 Web Chat 先测一下协议
Azure Bot → **Test in Web Chat**，发 `/help`。看到 `Auth mode: jwt ...` 说明 Azure → 隧道 → bot 这段是通的。
发普通文字会要求登录（Web Chat 里是登录卡片，不是 Teams SSO），可以跳过，直接去 Teams 测。

---

## 7. 🖐 打包并上传 Teams app

### 7.1 ⌨️ 生成 app 包
在仓库根目录：
```bash
./scripts/build-teams-app.sh <botAppId> <random-words>.trycloudflare.com 1.0.0
# 输出：apps/teams-bot/build/agentcore-echo-teams.zip
```
脚本会做这些事（模板 `apps/teams-bot/manifest/manifest.json` 本身不改，你的 ID 不会进 git）：
- 把所有 `{{BOT_ID}}` 换成 `<botAppId>`，所以 `webApplicationInfo.resource` 自动是 `api://botid-<botAppId>`，和 3.3 对上。
- `validDomains` = 你的隧道主机名 + `token.botframework.com`（登录卡片要用）。主机名带不带 `https://` 都行。
- **默认去掉 Copilot 字段**（`copilot` scope 和 `copilotAgents`）：Phase 4 才用，未测试，没有 Copilot license 时上传可能被拒。要保留就加 `--copilot`。
- zip 根目录直接是 `manifest.json`、`color.png`（192×192）、`outline.png`（32×32）。

以后每次重新上传，第三个参数 `version` 都要递增（`1.0.1`、`1.0.2`…），否则 Teams 不会更新。

### 7.2 上传
1. 用 `xin.test` 登录 Teams（桌面客户端或 teams.microsoft.com）。
2. **Apps → Manage your apps → Upload an app → Upload a custom app**，选 `apps/teams-bot/build/agentcore-echo-teams.zip`。
3. 点 **Add**，打开和 bot 的一对一聊天。

如果看不到 "Upload a custom app"：2.3 的策略还没生效，等一等，或者确认改的是 Global 策略，且 `xin.test` 用的就是它。

---

## 8. 🖐 在 Teams 里测试

1. 打开和 **AgentCore Echo** 的聊天，应该先收到欢迎语（`membersAdded`）。
2. 发 `/help`：应该看到 `Auth mode: **jwt**`。
3. 发 `hello teams`：
   - 第一次会出现**同意 / 登录**提示（Teams SSO）。点同意，或者点登录卡片登录 `xin.test`。
   - 然后出现 "Calling AgentCore…"，接着流式出现 `echo: hello teams`。
4. ✅ 预期结尾一行类似：
   ```
   user: xin.test@<tenant>.onmicrosoft.com · oid <你的 oid> · mode jwt
   ```
   同时在 CloudWatch 的 `/aws/bedrock-agentcore/runtimes/<entra runtime id>-DEFAULT` 里能看到这次调用。
5. 发 `/logout` 再发消息，应该会重新要求登录。

**负向测试（可选）：**
- 在 Azure Bot 的 OAuth connection 里把 Scopes 临时改成 `User.Read`（换出来的是 Graph token，`aud` 不对），`/logout` 后再发消息，应该看到 `AgentCore call failed: ... 401`。测完改回来。
- 用一个没被分配到 `agentcore-poc-web` 的用户（Phase 2 的 2.8 打开了 Assignment required 时）登录，Entra 会拒绝发 token。

Phase 3A 完成 🎉：Teams 用户身份 → Entra token → AgentCore JWT runtime，全程没有用到 AWS 凭证，agent 代码没改一行。

---

## 9. ⌨️ 3B（可选）：把 bot 部署到 AWS（ECS Fargate + ALB）

### 9.1 这个 stack 的几个设计点
- **镜像和 task 都是 ARM64**（Graviton Fargate）：在 Apple Silicon Mac 上原生构建，不需要 QEMU 模拟，也比 x86 便宜。
- **必须传 `domainName`**：传了 `certificateArn` 却没传 `domainName`，synth 会直接报错。因为 ALB 自己的 DNS 名（`*.elb.amazonaws.com`）和你的证书对不上，Azure Bot 会拒绝。
- `minHealthyPercent: 100`：重新部署时先起新 task 再停旧的，bot 不会掉线。

### 9.2 准备域名和证书
Microsoft 要求 messaging endpoint 是有效证书的 HTTPS。
1. 准备一个你能改 DNS 的域名，比如 `bot.example.com`（Route 53 买一个约 US$15/年也行）。
2. AWS Console → **Certificate Manager（region 选 ap-southeast-2）→ Request → Public certificate**，域名填 `bot.example.com`，DNS 验证，按提示加 CNAME，等到 **Issued**。记下证书 ARN。

### 9.3 把 bot secret 放进 SSM Parameter Store（SecureString）
最省事：用 `apps/teams-bot/.env` 里的 `clientSecret` 自动写入（不会打印 secret，也不会出现在命令行参数里）：
```bash
./scripts/deploy-teams-lambda.sh --secret-only
# stored /agentcore/teams-bot/client-secret (SecureString) version 1
```
手动方式（secret 会进 shell history，介意的话用 Console：Systems Manager → Parameter Store → Create parameter，Type 选 SecureString）：
```bash
aws ssm put-parameter --region ap-southeast-2 \
  --name /agentcore/teams-bot/client-secret --type SecureString \
  --value '<botSecret>' --overwrite
```
- 值是 secret 本身（纯字符串，不是 JSON）。用默认的 AWS 托管 KMS key `aws/ssm` 加密。
- CloudFormation 不能创建 SecureString，所以这一步要在 `cdk deploy` 之前手动做一次。3B 和 3C 共用这个参数。

### 9.4 部署
需要 Docker Desktop 在运行。
```bash
cd infra-teams
pnpm exec cdk deploy AgentCoreTeamsEndpoint \
  -c certificateArn=arn:aws:acm:ap-southeast-2:<account>:certificate/<id> \
  -c jwtRuntimeArn=<Entra runtime ARN> \
  -c botAppId=<botAppId> \
  -c botTenantId=<tenantId> \
  -c domainName=bot.example.com \
  -c authMode=jwt
```
会建：VPC（2 AZ，1 个 NAT Gateway）、ECS cluster、Fargate service（0.25 vCPU / 512 MB）、公网 ALB（443，80 跳转 443）、task role、CloudWatch 日志。task 启动时 ECS 从 SSM SecureString 注入 `clientSecret` / `MicrosoftAppPassword`。

部署完：
1. DNS 里加 CNAME：`bot.example.com` → Output `LoadBalancerDnsName` 的值。
2. 验证：`curl https://bot.example.com/api/health` 返回 `{"status":"ok","authMode":"jwt",...}`。
3. Azure Bot → **Messaging endpoint** 改成 Output `MessagingEndpoint`（`https://bot.example.com/api/messages`）。
4. 重新生成 app 包，版本 +1：`./scripts/build-teams-app.sh <botAppId> bot.example.com 1.0.1`，在 Teams **Manage your apps** 里对这个 app 选 **Update** 上传。
5. 回到第 8 步测试。现在可以关掉本机 bot 和隧道了。

日志：CloudWatch → Log groups → 名字里带 `AgentCoreTeamsEndpoint` 的那个。

---

## 10. ⌨️ 3C（可选）：把 bot 部署到 AWS Lambda + API Gateway

同一份 `apps/teams-bot` 代码，打成 ARM64 容器镜像（`Dockerfile.lambda`，里面带 [AWS Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter)，Express 代码原样跑在 Lambda 上），前面挂 API Gateway HTTP API。

### 10.1 和 3B 的区别
| | 3B Fargate + ALB | 3C Lambda + API Gateway |
|---|---|---|
| HTTPS 地址 | 要自己的域名 + ACM 证书 + CNAME | **自带** `https://<id>.execute-api.ap-southeast-2.amazonaws.com` |
| 空闲费用 | 约 US$65/月 | 约 0 |
| VPC / NAT | 需要 | 不需要（jwt 模式只出站调 HTTPS） |
| bot 状态（SSO 登录流程、消息去重） | 进程内存 | **DynamoDB 表**（Lambda 实例随时换，内存会丢） |
| 回复时间上限 | 很长（先回"思考中"，再慢慢流式） | 一个 turn 要在 ~15 秒内完成（Teams 会重试），API Gateway 硬上限 30 秒 |
| 冷启动 | 无 | 空闲后第一条消息约 1–2 秒 |

> Teams 的 15 秒重试由代码里的去重（DynamoDB 条件写入）兜底，不会回两次；但慢 agent 的体验会差。echo agent 1–3 秒，完全没问题。

### 10.2 准备
1. Docker Desktop 在运行（要在本机构建 ARM64 镜像；Apple Silicon 原生构建）。
2. AWS 凭证可用：`aws sts get-caller-identity`。
3. `apps/teams-bot/.env` 已经按 5.1 填好（3A 跑通过就是现成的）。部署脚本从里面读 `clientId`、`clientSecret`、`tenantId`、`AGENTCORE_JWT_RUNTIME_ARN`。

bot secret 存在 **SSM Parameter Store 的 SecureString** `/agentcore/teams-bot/client-secret`（9.3）。Lambda 冷启动时由 `src/secrets.ts` 读取，不会以明文出现在 Lambda 环境变量里。

### 10.3 部署（一条命令，值全部来自 `.env`）
```bash
./scripts/deploy-teams-lambda.sh
```
脚本做三件事：
1. 把 `.env` 的 `clientSecret` 写进 SSM SecureString（`--overwrite`，可以反复跑）。
2. `cdk deploy AgentCoreTeamsLambda -c hosting=lambda`，`botAppId` / `botTenantId` / `jwtRuntimeArn` / `oauthConnectionName` 都从 `.env` 取。
3. 打印下一步要用的 URL，并把 Outputs 存到 `cdk-outputs-teams-lambda.json`（已 gitignore）。

`.env` 和 Lambda 上的对应关系：

| `.env` | Lambda 上 |
|---|---|
| `clientId`、`tenantId`、`AGENTCORE_JWT_RUNTIME_ARN`、`OAUTH_CONNECTION_NAME` | Lambda 环境变量（stack 用 `-c` 设置） |
| `clientSecret` | SSM SecureString，冷启动时读取；Lambda 环境变量里只有参数名 `BOT_SECRET_PARAM` |
| `AWS_REGION`、`PORT`、`NODE_ENV` | Lambda / 镜像自己设置 |

想手动跑 cdk 也可以：
```bash
cd infra-teams
pnpm exec cdk deploy AgentCoreTeamsLambda -c hosting=lambda \
  -c jwtRuntimeArn=<Entra runtime ARN> -c botAppId=<botAppId> -c botTenantId=<tenantId>
```
- `-c hosting=lambda` 是必须的；不加就是 3B 的 `AgentCoreTeamsEndpoint`。
- 少了 `botAppId` / `botTenantId` / `jwtRuntimeArn` 会在 synth 时直接报错，不会部署半成品。
- 可选：`-c oauthConnectionName=AgentCoreSSO`（默认）、`-c botSecretParam=/agentcore/teams-bot/client-secret`（默认）。

会建：DynamoDB 表（按需计费，TTL 自动清理）、Lambda（ARM64，512 MB，28 秒超时，容器镜像）、API Gateway HTTP API（限流 20 rps / burst 40）、CloudWatch 日志组（保留 2 周）、IAM 角色（只给 DynamoDB 读写和读这一个 SSM 参数；jwt 模式不需要 AgentCore 的 AWS 权限）。

Outputs：

| Output | 用在哪 |
|---|---|
| `MessagingEndpoint` | Azure Bot → Configuration → Messaging endpoint |
| `MessagingHostname` | `build-teams-app.sh` 的第二个参数 |
| `HealthUrl` | 部署后自测 |
| `FunctionName` / `LogGroupName` | 看日志 |
| `StateTableName` | DynamoDB 表名 |

### 10.4 切过去
1. 自测：
   ```bash
   curl https://<id>.execute-api.ap-southeast-2.amazonaws.com/api/health
   # {"status":"ok","authMode":"jwt","region":"ap-southeast-2","state":"dynamodb"}
   ```
   `state` 必须是 `dynamodb`。第一次请求可能慢 1–2 秒（冷启动）。
2. Azure Bot → **Messaging endpoint** 改成 Output `MessagingEndpoint` → **Apply**。
3. 重新生成 app 包，version +1：
   ```bash
   ./scripts/build-teams-app.sh <botAppId> <MessagingHostname> 1.0.1
   ```
   Teams → **Manage your apps** → 这个 app → **Update** 上传。
4. 回到第 8 步测试。现在可以停掉本机 `pnpm dev` 和隧道。

### 10.5 看日志
```bash
aws logs tail <LogGroupName> --region ap-southeast-2 --follow
```

---

## 11. 排错

| 现象 | 可能原因 | 怎么查、怎么修 |
|---|---|---|
| Teams 里看不到 "Upload a custom app" | 2.3 策略没生效，或者用户不在 Global 策略 | 等最长 24 小时；确认 Teams admin center 里改的是 Global |
| 上传 zip 报 manifest 错误 | 手工改 manifest 时漏了占位符、zip 多了一层目录，或者带了 `copilot` 字段 | 用 `./scripts/build-teams-app.sh` 生成（不加 `--copilot`） |
| 重新上传后 Teams 还是旧版本 | `version` 没递增 | 脚本第三个参数加 1 |
| 发消息没有任何反应 | Messaging endpoint 不对，或者隧道地址变了 | Azure Bot → Configuration 看 endpoint；本机终端看 bot 有没有收到请求；`/api/health` 能不能从公网访问 |
| bot 终端报 401 / `Unauthorized`（入站） | `clientId` / `tenantId` 跟 Azure Bot 不一致，或者 Azure Bot 不是 Single Tenant | `.env` 的 `clientId` = Azure Bot 的 Microsoft App ID；`tenantId` = 你的 tenant |
| bot 回复时报 `AADSTS7000215` | `clientSecret` 填的是 Secret ID | 重建 secret，用 **Value** |
| bot 回复时报 `AADSTS700016` | `clientId` 填错了（比如 Secret ID 或 Object ID） | 用 bot app 的 **Application (client) ID** |
| 一直弹登录卡片，没有静默 SSO | `webApplicationInfo.resource` ≠ `api://botid-<botAppId>`；Teams 客户端没预授权；Token Exchange URL 不对 | 对照 3.3 和 4.4 |
| "Could not obtain an Entra token" | OAuth connection 名字不一致；Test Connection 都失败 | `OAUTH_CONNECTION_NAME` = `AgentCoreSSO`；先在 4.4 用 Test Connection 跑通 |
| `AgentCore call failed: ... 401` | token 的 `aud` 不是 `<appId>`，或者是 v1 token | 4.4 的 Scopes 必须是 `api://<appId>/access_as_user`；`agentcore-poc-web` 要是 v2（Phase 2 的 2.5）；改完 `/logout` 再试 |
| `AADSTS650053` scope `'offline_access`'` doesn't exist | Scopes 里混进了 markdown 的反引号 | 4.4 的 Scopes 重新粘贴纯文本，不要带 `` ` `` |
| `AADSTS65001` consent required | 3.5 没 grant admin consent | 回到 3.5 点 Grant admin consent |
| `AADSTS50105` | 用户没被分配到 `agentcore-poc-web`（Phase 2 的 2.8 打开了 Assignment required） | Enterprise applications → `agentcore-poc-web` → Users and groups 里加上该用户 |
| `AGENTCORE_JWT_RUNTIME_ARN is not set` | `.env` 没被读到 | 在 `apps/teams-bot` 里用 `pnpm dev` 启动 |
| 3B：synth 报 `certificateArn requires --context domainName` | 没传 `domainName` | 加 `-c domainName=<证书上的主机名>` |
| 3B：Azure Bot 报证书错误 / 连不上 | CNAME 还没生效，或者 endpoint 填了 ALB 的 DNS 名 | `dig bot.example.com` 确认 CNAME；endpoint 用 Output `MessagingEndpoint` |
| 3B：task 起不来，`ResourceInitializationError` 拿不到 secret | SSM 里没有 `/agentcore/teams-bot/client-secret`，或者 region 不对 | 9.3 在 `ap-southeast-2` 建 |
| 3C：`/api/health` 返回 502 / 500 | Lambda 启动失败，常见是读不到 SSM 参数（`ParameterNotFound`、region 不对） | `aws logs tail <LogGroupName>` 看报错；`./scripts/deploy-teams-lambda.sh --secret-only` 重新写入 |
| 3C：Web Chat / Teams 没有回复，日志里是 msal `network_error`、`acquireTokenWithUserAssignedIdentity` | SDK 没拿到 `clientSecret`，退回去用 Azure Managed Identity（只在 Azure 上有）。原因：SDK 在 import 时就读环境变量，secret 必须在那之前从 SSM 取到 | 已在 `src/index.ts` 修复（先取 secret 再动态 import server）。若再出现，确认 `index.ts` 没有静态 import SDK（`pnpm test` 有回归测试），然后 `./scripts/deploy-teams-lambda.sh` |
| 3C：`/api/health` 里 `state` 是 `memory` | 部署的不是 Lambda stack | 用 `-c hosting=lambda` 部署 `AgentCoreTeamsLambda` |
| 3C：偶尔回两次 / 登录卡片反复出现 | 状态没写进 DynamoDB（权限或表名不对） | 看日志里的 DynamoDB 报错；`BOT_STATE_TABLE` 应该等于 Output `StateTableName` |
| 3C：`cdk deploy` 报 Docker 错误 | Docker Desktop 没开 | 打开 Docker 再部署 |
| 3C：回复很慢或超时 | 冷启动，或者 agent 本身 >15 秒 | 第二条消息通常就快了；慢 agent 改用 3B |

---

## 12. 清理

**3A：** `Ctrl+C` 停掉 bot 和 cloudflared。

**3B：**
```bash
cd infra-teams
pnpm exec cdk destroy AgentCoreTeamsEndpoint
aws ssm delete-parameter --region ap-southeast-2 --name /agentcore/teams-bot/client-secret
```
ACM 证书不收费，可以留着；不要了就在 ACM 里删掉，并删 DNS 里的 CNAME。

**3C：**
```bash
cd infra-teams
pnpm exec cdk destroy AgentCoreTeamsLambda -c hosting=lambda \
  -c jwtRuntimeArn=<Entra runtime ARN> -c botAppId=<botAppId> -c botTenantId=<tenantId>
```
DynamoDB 表和日志组会一起删掉。SSM 参数如果 3B 也不用了，再按上面的 `delete-parameter` 删。

**🖐 Microsoft 侧：**
- Teams → **Manage your apps** → 卸载 AgentCore Echo；Teams admin center → **Manage apps** 里也可以把它删掉。
- Azure portal → 删 resource group `rg-agentcore-poc`（会删 Azure Bot）。
- Entra → 删 app registration `agentcore-poc-teams-bot`。
- 不再用 M365 的话：admin.microsoft.com → **Billing → Your products** 取消 Business Basic，避免试用到期自动扣费。

Phase 2 的 runtime 和 `agentcore-poc-web` 不受影响，按 HOWTO.md 第 5 节单独清理。

---

## 附：Phase 3 用到的 ID 对照表

| 名称 | 来自哪里 | 用在哪里 |
|---|---|---|
| Tenant ID `<tenantId>` | Entra Overview | Azure Bot、OAuth connection、bot `.env`、Phase 2 runtime 的 discoveryUrl |
| `agentcore-poc-web` App ID `<appId>` | Phase 2 的 app | OAuth connection Scopes（`api://<id>/access_as_user`）、Phase 2 runtime 的 `allowedAudience` |
| `<botAppId>` | 3.1 的 `agentcore-poc-teams-bot` | Azure Bot App ID、bot `.env` 的 `clientId`、manifest `id`/`botId`/`webApplicationInfo` |
| `api://botid-<botAppId>` | 3.3 Expose an API | OAuth connection Token Exchange URL、manifest `webApplicationInfo.resource` |
| `<botSecret>` | 3.2 secret Value | OAuth connection、bot `.env`、SSM SecureString `/agentcore/teams-bot/client-secret`（3B/3C） |
| Entra runtime ARN | `cdk-outputs-entra.json` | bot `.env` 的 `AGENTCORE_JWT_RUNTIME_ARN`、3B 的 `-c jwtRuntimeArn` |
| `AgentCoreSSO` | 4.4 你起的名字 | bot `.env` 的 `OAUTH_CONNECTION_NAME` |

参考：[Teams bot SSO](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/authentication/bot-sso-overview) · [Agents SDK OAuth](https://learn.microsoft.com/en-us/microsoft-365/agents-sdk/agent-oauth-configuration) · [Create an Azure Bot](https://learn.microsoft.com/en-us/azure/bot-service/abs-quickstart) · [AgentCore runtime OAuth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html) · 设计取舍见 [phase3-4-teams-copilot-design.md](phase3-4-teams-copilot-design.md)
