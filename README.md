# AgentCore Runtime inbound OAuth PoC（Phase 1：Cognito，Phase 2：Entra ID）

一个个人可复用的最小 demo：**Next.js + Auth.js（服务端 session）→ 用户的 access token → Bedrock AgentCore Runtime（`customJWTAuthorizer`）→ Python echo agent**。agent 会把 `echo: <你的话>` 和它看到的用户身份（`sub`/`oid` 等 claims）流式返回给页面，证明身份确实传到了 agent。

- Phase 1：Amazon Cognito（runtime 用 `allowedClients` 校验）
- Phase 2：Microsoft Entra ID，用你自己的 tenant（另一个 runtime，用 `allowedAudience` 校验，v2 token）
- Infra：CDK TypeScript（L1 `AWS::BedrockAgentCore::Runtime`），在本机手动 `cdk deploy`，不用 CI/CD
- 默认 region：`ap-southeast-2`（Sydney 已经支持 AgentCore Runtime）
- 仓库是 monorepo：Python 用 **uv workspace**，TypeScript 用 **pnpm workspace**

## 文档
| 文档 | 内容 |
|---|---|
| [docs/HOWTO.md](docs/HOWTO.md) | **从这里开始**：前置条件、部署、填 `.env.local`、建测试用户、测试、Entra tenant 和 app 注册的每一步、排错、清理 |
| [docs/HOWTO-phase3.md](docs/HOWTO-phase3.md) | Phase 3：Teams bot 用 Teams SSO 拿用户 Entra token，调 Phase 2 的 AgentCore runtime（3A 本机 + 隧道，3B ECS Fargate，3C Lambda + API Gateway） |
| [docs/HOWTO-sharepoint.md](docs/HOWTO-sharepoint.md) | SharePoint 示例：AgentCore Gateway（Entra JWT 入站）+ Identity OAuth2 凭证，app-only 调 Microsoft Graph |
| [docs/phase1-2-design.md](docs/phase1-2-design.md) | 架构图、认证时序图、设计取舍、安全加固、region 和 preview 情况、成本、出处 |
| [docs/TEST-REPORT.md](docs/TEST-REPORT.md) | 本地实测结果（pytest、jest、vitest、cdk synth、next build、teams-bot tsc、E2E）以及没能验证的部分 |
| [docs/phase3-4-teams-copilot-design.md](docs/phase3-4-teams-copilot-design.md) · [apps/teams-bot/](apps/teams-bot/) | Phase 3/4（Teams / Copilot）设计和原型 |
| [PROGRESS.md](PROGRESS.md) | 构建过程的时间线（Sydney 时间） |

## Repo layout

```
packages/agent/   Python 标准库 echo agent（main.py）+ pytest + 可选的 arm64 Dockerfile（uv workspace member）
apps/web/         Next.js 16 App Router + Auth.js v5（AUTH_PROVIDER=cognito|entra）+ vitest
apps/teams-bot/   Phase 3/4 原型：M365 Agents SDK bot，以及 manifest/
infra/            CDK：AgentCorePoc-Cognito（Phase 1）、AgentCorePoc-Entra（Phase 2）+ jest 断言测试
infra-teams/      Phase 3 CDK：messaging endpoint，-c hosting=fargate（ECS Fargate + ALB）或 lambda（Lambda + API Gateway + DynamoDB）
infra-sharepoint/ SharePoint 示例（独立 CDK app）：Gateway + Identity credential provider，见 docs/HOWTO-sharepoint.md
tools/local-test/ mock OIDC + mock AgentCore + 真 agent + 真 Next.js 的 E2E
scripts/          test-all.sh（一键跑全部检查）；部署后用的：建 Cognito 用户、命令行取 token、curl 调 runtime
docs/             HOWTO、设计文档、测试报告
```

根目录：`pyproject.toml`（uv workspace）、`pnpm-workspace.yaml` + `package.json`（pnpm workspace）。

## 30 秒上手
```bash
uv sync --all-packages          # Python（pytest 等 dev 依赖）
pnpm install                    # TypeScript apps / infra
./scripts/test-all.sh           # 离线跑全部测试（不需要 AWS）
cd infra
pnpm exec cdk bootstrap         # 然后按 docs/HOWTO.md 走
pnpm exec cdk deploy AgentCorePoc-Cognito -c cognitoDomainPrefix=<唯一前缀>
```
