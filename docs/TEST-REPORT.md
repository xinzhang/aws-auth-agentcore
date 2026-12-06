# 测试报告（Phase 1 和 Phase 2）

- 运行时间：2026-12-06 11:09 AEDT（Sydney）；monorepo 重跑
- 运行环境：Linux box，Node v24.22.1，Python 3.13.5，uv 0.13.10，pnpm 10.34.6，aws-cdk-lib 2.278.0，Next.js 16.5.0，next-auth 5.0.0-beta.32
- 命令：`./scripts/test-all.sh`（一条命令跑下面全部检查，退出码 0）
- **没有** AWS 凭证，**没有**部署任何云资源。真实 AWS 和 Entra 上的验证需要按 HOWTO 自己跑。

## 汇总

| # | 步骤 | 工具 | 结果 |
|---|---|---|---|
| 1 | Echo agent 单元测试和 HTTP 测试 | pytest | ✅ **12/12** |
| 2 | CDK 断言测试（synth 出的模板） | jest + aws-cdk-lib/assertions | ✅ **11/11** |
| 3 | `cdk synth` 两个 stack（Entra 用占位 GUID） | aws-cdk CLI | ✅ `AgentCorePoc-Cognito.template.json`、`AgentCorePoc-Entra.template.json` |
| 4 | Next.js 逻辑单元测试（URL、header、session id、chat handler） | vitest | ✅ **14/14** |
| 5 | 类型检查（web） | `tsc --noEmit` | ✅ |
| 6 | 生产构建 | `next build` | ✅（路由：`/`、`/api/auth/[...nextauth]`、`/api/chat`） |
| 7 | Teams bot SSE 单元测试 + 类型检查 | `tsx --test`、`tsc --noEmit` | ✅ **3/3** + tsc |
| 8 | Phase 3 CDK 草图类型检查 | `infra-teams` `tsc --noEmit` | ✅ |
| 9 | 本地端到端测试（token 链路） | `tools/local-test/e2e.mjs` | ✅ **18/18** |

另外手动核对过的：
- `AUTH_PROVIDER=entra` 时用 `next start` 起服务，POST `/api/auth/signin/microsoft-entra-id`，确认 302 跳到 `login.microsoftonline.com/.../oauth2/v2.0/authorize`，参数是 `scope=openid profile email offline_access api://<appId>/access_as_user`、`response_type=code`、`code_challenge_method=S256`，`redirect_uri` 是 `http://localhost:3200/api/auth/callback/microsoft-entra-id`（测试时用的端口是 3200）。这说明 Entra provider 的接线是对的（用的是 `common` issuer，只看跳转，没有真的登录）。
- `-c artifact=container` 也能 synth，生成的是 `ContainerConfiguration`（不 build 镜像）。
- CDK asset 里只有 `main.py`（测试文件和 Dockerfile 都被排除了）。
- `scripts/*.sh` 用 `bash -n` 做了语法检查。
- 仓库已整理为 uv + pnpm monorepo；命令改为 `uv sync --all-packages` 和 `pnpm install`。

## 各步骤覆盖了什么

### 1. pytest（`packages/agent/test_main.py`）
JWT payload 解码（合法和非法的 header）；Cognito 和 Entra 两种 claim 怎么选出用户名；匿名请求；只回显白名单里的 claim（其他字段会被丢掉）；起一个真实的 HTTP server 测 `/ping`、`/invocations` 的 SSE 流和 session id 回显、缺 prompt 返回 400。

### 2. jest（`infra/test/stacks.test.ts`）
- Cognito runtime：`CustomJWTAuthorizer.DiscoveryUrl` 指向 Cognito 的 OIDC discovery；有 `AllowedClients`（引用 app client），**没有** `AllowedAudience`；`RequestHeaderAllowlist=[Authorization]`；`ProtocolConfiguration=HTTP`；`NetworkMode=PUBLIC`。
- Direct code deploy：`PYTHON_3_13`，`EntryPoint=[main.py]`，S3 上的 `.zip`；container 模式会切成 `ContainerConfiguration`。
- App client：`GenerateSecret=true`，只开 auth code flow，callback 和 logout 都是 localhost；User Pool 只允许管理员建用户；domain 正确。
- 执行角色的 trust policy 带 `aws:SourceAccount` 和 `aws:SourceArn`。
- client secret 不出现在 Outputs 里。
- Entra v2：discovery 用 `/v2.0/`，`AllowedAudience=[appId]`，没有 `AllowedClients`；v1 兜底配置；非 GUID 输入直接报错。
- construct 防护：authorizer 既没有 clients 也没有 audience 时报错；runtime 名字不合规时报错。

### 4. vitest（`apps/web/test/*.test.ts`）
invoke URL 对 ARN 做 URL 编码并带 `qualifier=DEFAULT`（跟官方文档一致）；非 runtime ARN 会被拒绝；session id 至少 33 位；请求带的是 Bearer，没有 SigV4 header；provider 切换和每个 provider 对应的 runtime ARN；endpoint 可以覆盖（mock 用）；chat handler 没登录返回 401 且不会去调 AgentCore；空 prompt 返回 400；SSE 原样转发；保留客户端传来的 session id；AgentCore 返回 401 时连同 `WWW-Authenticate` 一起透传；连不上返回 502。

### 7–8. teams-bot 和 infra-teams
`apps/teams-bot` 的 `parse-sse` / `normalizeSessionId` 测试 3/3 通过，`tsc --noEmit` 通过。`infra-teams` 的 CDK 草图 `tsc --noEmit` 通过（未对该栈做 `cdk synth`，因为它会按 Docker context 去 build 镜像，而且需要证书相关 context）。

### 9. 本地 E2E（`tools/local-test/e2e.mjs`）
组成：`oauth2-mock-server` 当 IdP（会签发 Cognito 形态的 access token，有 `client_id`、没有 `aud`）；再起一个 key 不同的 IdP 当攻击者；**真实的** `packages/agent/main.py`；mock AgentCore（`tools/local-test/mock-agentcore.mjs`，按 discovery → JWKS 验签 → `iss`/`exp` → `allowedClients`/`allowedAudience` 的顺序校验，401 时带 `WWW-Authenticate`，通过后只把 allow-list 里的 header 转给 agent）；**真实的** Next.js 生产构建（`AUTH_PROVIDER=mock`，`AGENTCORE_ENDPOINT` 指向 mock）。

| # | Result | Case | Detail |
|---|---|---|---|
| 1 | ✅ | [runtime/cognito] no token -> 401 + WWW-Authenticate | status=401 |
| 2 | ✅ | [runtime/cognito] valid token -> 200 echo | status=200 echo="echo: hello agentcore" |
| 3 | ✅ | [runtime/cognito] agent sees user claims (sub, client_id) + session id | {"sub":"user-123","username":"xin.test","client_id":"nextjs-web-client","scope":"openid email profile","token_use":"access","iss":"http://localhost:9400","exp":1796479061} |
| 4 | ✅ | [runtime/cognito] wrong client_id -> 401 | status=401 {"message":"Unauthorized","reason":"client_id 'some-other-app-client' not in allowedClients"} |
| 5 | ✅ | [runtime/cognito] expired token -> 401 | status=401 {"message":"Unauthorized","reason":"token expired"} |
| 6 | ✅ | [runtime/cognito] token from another issuer/key (right client_id) -> 401 | status=401 {"message":"Unauthorized","reason":"bad signature / unknown key"} |
| 7 | ✅ | [runtime/cognito] tampered payload (bad signature) -> 401 | status=401 {"message":"Unauthorized","reason":"bad signature / unknown key"} |
| 8 | ✅ | [runtime/entra-v2] aud = app id -> 200, agent sees oid/tid/upn | {"oid":"oid-456","tid":"tid-789","preferred_username":"xin@contoso.onmicrosoft.com","azp":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","aud":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","scp":"access_as_user","iss":"http://localhost:9400","ver":"2.0","exp":1796479062} |
| 9 | ✅ | [runtime/entra-v2] Graph token (aud=Graph) -> 401 | status=401 {"message":"Unauthorized","reason":"aud '00000003-0000-0000-c000-000000000000' not in allowedAudience"} |
| 10 | ✅ | [runtime/entra-v2] v1-style aud api://<appId> -> 401 (token version mismatch) | status=401 {"message":"Unauthorized","reason":"aud 'api://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' not in allowedAudience"} |
| 11 | ✅ | [runtime/entra-v2] Cognito-style token (no aud) -> 401 | status=401 |
| 12 | ✅ | [runtime] session id < 33 chars -> 400 | status=400 |
| 13 | ✅ | [web] /api/chat without session -> 401 (AgentCore not called) | status=401 |
| 14 | ✅ | [web] Auth.js login via OIDC auth-code + PKCE sets session cookie | redirect-to-idp=true callback=302 |
| 15 | ✅ | [web] session cookie is HttpOnly + SameSite=Lax | Path=/; Expires=Sat, 05 Dec 2026 20:57:42 GMT; HttpOnly; SameSite=Lax |
| 16 | ✅ | [web] /api/auth/session (browser-readable) contains NO access token | {"user":{"name":"Xin Test","email":"xin.test@example.com"},"expires":"2026-12-05T20:57:42.447Z","provider":"mock"} |
| 17 | ✅ | [web] signed-in /api/chat -> streamed echo via mock AgentCore | status=200 echo="echo: hello from next.js" |
| 18 | ✅ | [web] agent received the user identity from the session access token | {"sub":"johndoe","username":"xin.test","client_id":"nextjs-web-client","scope":"dummy","token_use":"access","iss":"http://localhost:9400","exp":1796479062} |

## 没能验证的部分（要在真实环境里确认）
1. **真实部署**：CloudFormation 是不是真的接受这些属性组合（比如 `CodeConfiguration` 加 `RequestHeaderConfiguration` 加 JWT authorizer）、执行角色权限够不够、SLR 能不能自动创建。这些 synth 和断言测试都覆盖不到。
2. **真实 AgentCore 的行为**：比如 token 不合法时返回 401 还是 403、错误 body 的格式、透传过来的 `Authorization` header 是什么样子。mock 是按官方文档写的，不是 AWS 的实现。
3. **真实 Cognito 和 Entra 的 token**：Cognito access token 的 claim（`client_id`、`username`、`token_use`），以及 Entra v2 token 里的 `aud`/`iss`，都是按文档用 mock 模拟的。
4. **Auth.js 对接真实 Cognito 和 Entra 的完整登录**：只用 mock OIDC 走过完整登录；Entra 只验证到跳转那一步。
5. **token 刷新**（`refreshAccessToken`）：代码写了，但没有自动化测试（需要真实 IdP 的 refresh_token）。
6. **macOS 上跑**：box 是 Linux。`scripts/test-all.sh` 和 `scripts/*.sh` 写成了兼容 bash 3.2 的样子，但没有在 Mac 上实际跑过。
