# HOWTO：在自己的 AWS 账号和 Microsoft tenant 上跑通 Phase 1 和 Phase 2

> 所有步骤都在你自己的 Mac 上手动执行：本机 AWS 凭证 + `cdk deploy`。没有 CI/CD，没有 GitHub Actions，也不用配 OIDC 去连 AWS。
> 标记说明：**🖐 手动**是需要你在 console、portal 或网页里点的步骤；**⌨️ 命令**是在终端里运行的步骤。
> 默认 region 是 `ap-southeast-2`（Sydney），AgentCore Runtime 已经支持这个 region。
> Phase 3（Teams）见 [HOWTO-phase3.md](HOWTO-phase3.md)。

---

## 0. 前置条件

| 需要 | 检查命令 | 备注 |
|---|---|---|
| Node.js 22 或更高（推荐 24 LTS） | `node -v` | 我在 box 上用的是 Node 24 |
| pnpm 10 | `pnpm -v` | TypeScript monorepo。没有的话：`corepack enable && corepack prepare pnpm@10.34.6 --activate` |
| uv | `uv --version` | Python workspace（agent 测试）。安装见 https://docs.astral.sh/uv/ |
| AWS CLI v2 | `aws --version` | |
| 本机有能部署的 AWS 凭证 | `aws sts get-caller-identity` | 用 SSO profile 或 access key 都可以。需要的权限：CloudFormation、IAM（建 role）、S3、Cognito、`bedrock-agentcore:*`、`iam:CreateServiceLinkedRole`（AgentCore 第一次用时会建 SLR）。个人账号直接用 admin 就行 |
| Python 3.10 或更高 | `python3 --version` | **只有**本地测试和 `scripts/invoke-runtime.sh` 用得到，部署不需要。`uv` 会建仓库根目录的 `.venv` |
| openssl、curl | macOS 自带 | |
| ❌ 不需要 Docker 或 finch | | agent 默认用 direct code deploy（S3 上的 ZIP）。只有用 `-c artifact=container` 时才需要 Docker |
| ❌ 不需要开通 Bedrock 模型权限 | | echo agent 不调用任何模型 |

⌨️ 克隆仓库，然后先在本机跑一遍全部离线测试（可选，大概 1 分钟，不需要 AWS）：
```bash
git clone <repo-url> && cd aws-auth-agentcore   # 目录名以你的 repo 为准
uv sync --all-packages
pnpm install
./scripts/test-all.sh          # 应该看到 "ALL CHECKS PASSED"
```

⌨️ 设置环境变量（每个新终端都要设一次）：
```bash
export AWS_PROFILE=dev   # 用默认 profile 的话可以不设
export AWS_REGION=ap-southeast-2
export CDK_DEFAULT_REGION=ap-southeast-2
```

---

## Phase 1：Cognito、AgentCore Runtime 和 Next.js

### 1.1 安装依赖并 bootstrap CDK（每个账号加 region 只需要做一次）
⌨️
```bash
# 若还没装过依赖：在仓库根目录 uv sync --all-packages && pnpm install
cd infra
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
pnpm exec cdk bootstrap aws://$ACCOUNT/ap-southeast-2
```

### 1.2 部署 Phase 1 stack
Cognito 的域名前缀必须**全局唯一**，换一个你自己的（只能用小写字母、数字和 `-`）。
⌨️
```bash
pnpm exec cdk deploy AgentCorePoc-Cognito \
  -c cognitoDomainPrefix=xin-agentcore-poc-$RANDOM \
  --outputs-file ../cdk-outputs.json
```
- 会提示 IAM 变更确认，输入 `y`。
- 大概 3 到 5 分钟。Outputs 里会有这些值：

| Output | 填到 `apps/web/.env.local` 的哪一项 |
|---|---|
| `CognitoIssuer` | `AUTH_COGNITO_ISSUER` |
| `CognitoClientId` | `AUTH_COGNITO_ID` |
| `ClientSecretCommand` | 运行这条命令，输出填 `AUTH_COGNITO_SECRET` |
| `AgentRuntimeArn` | `AGENTCORE_RUNTIME_ARN_COGNITO` |
| `Region` | `AWS_REGION` |

⌨️ 取 client secret（secret 故意不放在 stack outputs 里）：
```bash
# 把 Output 里 ClientSecretCommand 的值整条复制出来运行，形如：
aws cognito-idp describe-user-pool-client --region ap-southeast-2 \
  --user-pool-id ap-southeast-2_XXXX --client-id XXXX \
  --query UserPoolClient.ClientSecret --output text
```

> 如果部署失败，看 `cdk deploy` 输出里 `AWS::BedrockAgentCore::Runtime` 的报错，也可以去 CloudFormation console 看 Events。常见原因见第 4 节。

### 1.3 🖐/⌨️ 建一个 Cognito 测试用户
User Pool 关掉了自助注册，用户只能由管理员建：
```bash
cd ..   # 回到仓库根目录
./scripts/create-cognito-user.sh you@example.com 'ChangeMe-123456'
```
密码要求：至少 12 位，有大写、小写和数字。

### 1.4 ⌨️ 先用命令行验证 runtime（不经过网页）
```bash
ARN=$(python3 -c "import json;print(json.load(open('cdk-outputs.json'))['AgentCorePoc-Cognito']['AgentRuntimeArn'])")

# 不带 token：应该返回 HTTP/1.1 401，并带 WWW-Authenticate: Bearer resource_metadata=...
./scripts/invoke-runtime.sh "$ARN" "hello"

# 带 Cognito access token：应该返回 200 和 SSE 流
export TOKEN=$(./scripts/get-cognito-token.sh you@example.com 'ChangeMe-123456')
./scripts/invoke-runtime.sh "$ARN" "hello from curl"
unset TOKEN
```
预期看到的输出：
```
data: {"type": "chunk", "text": "echo: "}
data: {"type": "chunk", "text": "hello "} ...
data: {"type": "identity", "authenticated": true, "user": "...", "claims": {"sub": "...", "client_id": "<CognitoClientId>", "token_use": "access", ...}}
data: {"type": "done"}
```
第一次调用可能要几秒（冷启动）。

### 1.5 ⌨️ 配置并启动 Next.js
```bash
cd apps/web
cp .env.example .env.local
openssl rand -base64 32      # 输出填到 AUTH_SECRET
```
🖐 编辑 `apps/web/.env.local`：
```
AUTH_SECRET=<上一步的输出>
AUTH_PROVIDER=cognito
AWS_REGION=ap-southeast-2
AUTH_COGNITO_ISSUER=<CognitoIssuer>
AUTH_COGNITO_ID=<CognitoClientId>
AUTH_COGNITO_SECRET=<1.2 取到的 secret>
AGENTCORE_RUNTIME_ARN_COGNITO=<AgentRuntimeArn>
```
⌨️
```bash
pnpm dev
```

### 1.6 🖐 在浏览器里测试
1. 打开 **http://localhost:3000**（必须是 `localhost`，不能用 `127.0.0.1`，否则跟 Cognito 里配的 callback URL 对不上）。
2. 点 **Sign in with Amazon Cognito**，跳到 Cognito Hosted UI，用 1.3 建的账号登录。
3. 回到页面后，输入框里写 `hello agent`，点 **Send**。
4. ✅ 预期结果：
   - 灰色框里逐字出现 `echo: hello agent`。
   - 蓝色框是 agent 看到的身份：`sub`、`username`、`client_id`（等于你的 CognitoClientId）、`token_use: access`。
5. 可选：打开 DevTools，看 Application，再看 Cookies。`authjs.session-token` 应该是 HttpOnly 的；访问 `http://localhost:3000/api/auth/session`，里面**不应该有**任何 token。

Phase 1 完成 🎉

---

## Phase 2：Microsoft Entra ID（用你自己的 tenant）

### 2.1 🖐 准备一个 Entra tenant（二选一）
一个 tenant 就是一个 organization。Entra ID 是它的身份系统，Teams 也跑在它上面。

**选项 A（推荐，Phase 3 要用 Teams 的话）：Microsoft 365 Business Basic**
1. 打开 https://www.microsoft.com/en-au/microsoft-365/business/microsoft-365-business-basic ，选 **Try free for one month**（需要绑信用卡，到期不取消会自动扣费；按月付大约 A$12.60/人/月，不含 GST）。
2. 用你的**个人邮箱**注册。向导会让你建一个 `<yourname>.onmicrosoft.com` 的域名，还有第一个管理员账号（比如 `admin@<yourname>.onmicrosoft.com`）。这个账号就是 tenant 的 **Global Administrator**。
3. 用这个管理员账号登录 https://entra.microsoft.com ，这个 tenant 之后 Phase 3 做 Teams 可以直接复用。

**选项 B（只想免费做 Phase 2）：免费 Azure 账号**
1. 打开 https://azure.microsoft.com/en-au/pricing/purchase-options/azure-account ，选 **Try Azure for free**。用个人 Microsoft 账号（outlook.com 或 hotmail）登录，填信用卡做身份验证（可能会临时预授权 US$1，之后会退回；免费账号不会自动扣费）。
2. 注册完会自动建一个 Entra tenant，叫 **Default Directory**，域名形如 `<something>.onmicrosoft.com`，用的是 **Entra ID Free**，app registration 和建用户都够用。
3. 注意：你用来登录的个人 Microsoft 账号，在这个 tenant 里是**外部用户（`#EXT#`）**。测试登录最好用下一步新建的云用户，避免个人账号带来的各种怪问题。

> 以后如果你同时有 A 和 B 两个 tenant，Phase 2 用哪个都行，只要 app 注册、测试用户、CDK 里的 tenantId 都属于**同一个** tenant。

🖐 记下 **Tenant ID**：entra.microsoft.com → **Overview** → `Tenant ID`（一个 GUID）。

### 2.2 🖐 建一个测试用户
1. entra.microsoft.com → **Entra ID → Users → New user → Create new user**。
2. User principal name 填 `xin.test@<yourtenant>.onmicrosoft.com`，Display name 填 `Xin Test`，勾上 **Auto-generate password**，把密码复制下来。
3. 点 **Review + create**。第一次登录时会要求改密码。如果 tenant 开着 Security defaults（Business Basic 默认是开的），还会要求设置 Microsoft Authenticator MFA，按提示做就行。

### 2.3 🖐 注册 app（single tenant）
1. entra.microsoft.com → **Entra ID → App registrations → New registration**。
2. Name 填 `agentcore-poc-web`。
3. Supported account types 选 **Accounts in this organizational directory only (Single tenant)**。
4. Redirect URI 选平台 **Web**，填 `http://localhost:3000/api/auth/callback/microsoft-entra-id`。
5. 点 **Register**。在 Overview 页复制 **Application (client) ID**，后面记作 `<appId>`。

### 2.4 🖐 Expose an API（这一步决定了 access token 的 `aud` 是我们自己的 app）
1. 进 app，选 **Expose an API**，点 Application ID URI 旁边的 **Add**，接受默认的 `api://<appId>`，点 **Save**。
2. 点 **Add a scope**：
   - Scope name 填 `access_as_user`
   - Who can consent 选 **Admins and users**
   - Admin consent display name 和 description 随便填，比如 `Call the AgentCore echo agent`
   - State 选 **Enabled**，然后点 **Add scope**
3. 你应该能看到 `api://<appId>/access_as_user`。

### 2.5 🖐 改 manifest，让 Entra 签发 v2 access token（**最关键的一步**）
1. 进 app，选 **Manifest**。
2. 新版 manifest（Microsoft Graph App Manifest 格式）里，找到 `"api": { ... }`，把 `"requestedAccessTokenVersion": null` 改成 **`"requestedAccessTokenVersion": 2`**。
   - 如果看到的是旧版（AAD Graph）manifest，对应的字段是顶层的 `"accessTokenAcceptedVersion": 2`。
3. 点 **Save**。
> 不改的话，Entra 默认签发 v1 token：`iss=https://sts.windows.net/<tid>/`，`aud=api://<appId>`，跟 v2 的 discoveryUrl 和 allowedAudience 对不上，结果就是 **401**。

### 2.6 🖐 建 client secret
1. **Certificates & secrets → Client secrets → New client secret**，期限选 6 个月。
2. 马上复制 **Value** 列（不是 Secret ID），离开页面后就再也看不到了。

### 2.7 🖐 API permissions 和 admin consent
1. **API permissions**：默认已经有 Microsoft Graph 的 `User.Read`。再点 **Add a permission → Microsoft Graph → Delegated**，勾上 `openid`、`profile`、`email`、`offline_access`。
2. **Add a permission → APIs my organization uses**（或者 **My APIs**）→ `agentcore-poc-web`，勾上 `access_as_user`。
3. 点 **Grant admin consent for <tenant>**，确认所有行的 Status 都是绿勾。

### 2.8 🖐（推荐）只允许指定用户登录
1. **Entra ID → Enterprise applications** → `agentcore-poc-web` → **Properties**，把 **Assignment required?** 改成 **Yes**，然后 **Save**。
2. **Users and groups → Add user/group**，选 `xin.test`，点 **Assign**。
> 打开以后，tenant 里没被分配的人拿不到这个 app 的 token。这是 AgentCore 前面最外层的一道门。

### 2.9 ⌨️ 部署 Phase 2 stack
```bash
cd infra
pnpm exec cdk deploy AgentCorePoc-Entra \
  -c entraTenantId=<Tenant ID> \
  -c entraAppId=<appId> \
  --outputs-file ../cdk-outputs-entra.json
```
- 默认按 v2 token 配置：discoveryUrl 是 `https://login.microsoftonline.com/<tenantId>/v2.0/.well-known/openid-configuration`，allowedAudience 是 `<appId>`。
- 如果你实在改不了 manifest，可以加 `-c entraTokenVersion=1`，这样会用 v1 discovery 加 `api://<appId>` 作为 audience。
- 想省得每次都敲 `-c`，可以把 `entraTenantId` 和 `entraAppId` 写进 `infra/cdk.json` 的 `context`。

### 2.10 🖐 把 web 切到 Entra
编辑 `apps/web/.env.local`，Cognito 那几行可以保留：
```
AUTH_PROVIDER=entra
AUTH_MICROSOFT_ENTRA_ID_ID=<appId>
AUTH_MICROSOFT_ENTRA_ID_SECRET=<2.6 的 secret Value>
AUTH_MICROSOFT_ENTRA_ID_ISSUER=https://login.microsoftonline.com/<Tenant ID>/v2.0
ENTRA_API_SCOPE=api://<appId>/access_as_user
AGENTCORE_RUNTIME_ARN_ENTRA=<cdk-outputs-entra.json 里的 AgentRuntimeArn>
```
⌨️ 重启：在 `apps/web` 目录里按 `Ctrl+C`，然后再运行 `pnpm dev`。如果之前用 Cognito 登录过，先点一下 Sign out，或者清掉 `localhost` 的 cookie。

### 2.11 🖐 测试
1. 打开 http://localhost:3000 ，点 **Sign in with Microsoft Entra ID**，用 `xin.test@<tenant>.onmicrosoft.com` 登录（第一次要改密码，可能还要设置 MFA；如果没做 2.7，还会弹出同意页面）。
2. 发一条 `hello entra`。
3. ✅ 预期结果：
   - 返回 `echo: hello entra`。
   - 身份面板里能看到 `oid`、`tid`（等于你的 Tenant ID）、`preferred_username`（等于 xin.test@...）、`aud`（等于 `<appId>`）、`azp`、`scp: access_as_user`、`ver: "2.0"`。
4. 负向测试（可选）：用一个**没被 assign** 的用户登录，Entra 会直接拒绝（AADSTS50105）。把 `.env.local` 里的 `ENTRA_API_SCOPE` 临时改成 `User.Read`（这样拿到的就是 Graph token，`aud` 是 Graph），重启后再登录发消息，页面应该显示 **AgentCore returned 401**。

Phase 2 完成 🎉 你已经验证了同一份 Next.js 和 agent 代码，换 IdP 只需要换 env 和 runtime。

---

## 3. 本地离线测试（随时可以跑，不需要 AWS）
```bash
./scripts/test-all.sh
```
一共 9 步：pytest、jest（CDK assertions）、`cdk synth`、vitest、`tsc`、`next build`、teams-bot 测试 + tsc、infra-teams tsc、E2E。E2E 会启动 mock OIDC IdP、mock AgentCore（按 discovery → JWKS → client_id/aud 的顺序验证）、**真实的** `packages/agent/main.py`，以及**真实的** Next.js（Auth.js 完整走一遍 OIDC 登录）。结果写在 `tools/local-test/results/`。

---

## 4. 排错：401 和常见部署错误

| 现象 | 可能原因 | 怎么查、怎么修 |
|---|---|---|
| 401，Cognito runtime | 传的是 **id token**，不是 access token | Auth.js 存的是 `account.access_token`。命令行测试时用 `get-cognito-token.sh`，它取的是 AccessToken |
| 401，Cognito runtime | `client_id` 跟 `allowedClients` 不一致（比如换过 app client） | 重新部署 stack，或者对比 token 里的 `client_id`（身份面板或 jwt.io）和 Output 里的 `CognitoClientId` |
| 401，Cognito runtime | `iss` 不一致，比如 region 写错了 | `AUTH_COGNITO_ISSUER` 必须跟 `CognitoIssuer` 完全一样（结尾不要带 `/`） |
| 401，Entra runtime | token 是 **v1**：`iss=https://sts.windows.net/...`，`aud=api://...` | 做 2.5（`requestedAccessTokenVersion: 2`），然后 Sign out 再登录拿新 token |
| 401，Entra runtime | `aud` 是 Graph（`00000003-0000-0000-c000-000000000000`） | 登录时没请求 `api://<appId>/access_as_user`，检查 `ENTRA_API_SCOPE` |
| 401，Entra runtime | 部署时 tenantId 或 appId 填错了 | 对比 CloudFormation Outputs 里的 `EntraDiscoveryUrl` 和 `EntraAllowedAudience` |
| 401，token 过期 | access token 默认 60 分钟有效 | 刷新页面会触发 Auth.js refresh；如果显示 "token refresh failed"，重新登录 |
| 网页提示 `not signed in`（401） | session cookie 没了，或者 `AUTH_SECRET` 改过 | 重新登录；`AUTH_SECRET` 不要随便改 |
| Cognito 报 `redirect_mismatch` | 用了 `127.0.0.1` 或者别的端口 | 用 `http://localhost:3000`；要换端口的话部署时加 `-c webBaseUrl=http://localhost:3001` |
| Entra 报 AADSTS50011 redirect URI mismatch | Redirect URI 不对 | 必须是 Web 平台的 `http://localhost:3000/api/auth/callback/microsoft-entra-id` |
| Entra 报 AADSTS65001 或 65002，没有 consent | 没有 grant admin consent，或者 scope 没建 | 回去做 2.4 和 2.7 |
| Entra 报 AADSTS7000215 invalid client secret | 复制的是 Secret ID，不是 Value | 重建 secret，复制 Value |
| `cdk deploy` 报 Cognito domain already exists | 域名前缀被别人占了 | 换一个 `-c cognitoDomainPrefix=...` |
| 部署 runtime 报 role 或 SLR 相关的错误 | 部署身份没有 `iam:CreateServiceLinkedRole`、`iam:PassRole` | 用 admin，或者补上这些权限 |
| runtime 是 `CREATE_FAILED`，报 artifact 错误 | ZIP 或 entryPoint 有问题 | `cdk.out/asset.*` 目录里应该只有 `main.py`；entryPoint 是 `["main.py"]` |
| 第一次调用很慢，或者 504 | 冷启动 | 再试一次；用 CloudWatch Logs 看 `/aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT` |
| 怎么看 agent 日志 | | CloudWatch → Log groups → `/aws/bedrock-agentcore/runtimes/...` |

---

## 5. 清理（Teardown）
⌨️
```bash
cd infra
# 两个 stack 一起删（Entra stack 需要带上 context，CDK 才认得它）
pnpm exec cdk destroy --all -c entraTenantId=<Tenant ID> -c entraAppId=<appId>
# 只部署过 Phase 1 的话：
pnpm exec cdk destroy AgentCorePoc-Cognito
```
- User Pool 设的是 `RemovalPolicy.DESTROY`，会连同测试用户一起删掉。
- 不会删除的东西：CDK bootstrap 的 `CDKToolkit` stack 和 asset 桶（几乎不花钱，以后还能复用）。真想删的话，先清空桶，再删 CDKToolkit stack。
- 🖐 Microsoft 这边：删掉 app registration `agentcore-poc-web` 和测试用户。如果用的是 Business Basic 试用，又不打算继续做 Teams，记得在 admin.microsoft.com 的 **Billing → Your products** 里取消订阅，免得自动扣费。

---

## 附：Phase 1 和 Phase 2 共用的命令速查
```bash
# 只 synth，不部署（不需要 AWS 凭证）
cd infra && pnpm exec cdk synth -c entraTenantId=<tid> -c entraAppId=<appId>
# 部署到 us-east-1 做对比（Cognito 域名前缀记得换一个）
pnpm exec cdk deploy AgentCorePoc-Cognito -c region=us-east-1 -c cognitoDomainPrefix=xin-agentcore-poc-use1
# 改用容器方式部署（需要 Docker 或 finch，arm64）
pnpm exec cdk deploy AgentCorePoc-Cognito -c artifact=container
```
