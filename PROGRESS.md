# PROGRESS（Sydney 时间）
- 2026-12-05 23:43 AEDT 开工：核对官方文档（CFN AWS::BedrockAgentCore::Runtime、region 表、runtime-oauth、header allowlist、direct code deploy），确认 ap-southeast-2 支持 AgentCore Runtime。
[P3-4] 2026-12-05 23:44 AEDT Verified official sources for tenant options, AU list prices, and custom engine agent licensing in Copilot Chat. Writing the design doc (including a tenant setup & cost section) and the non-deployed prototype.
[P3-4] 2026-12-05 23:46 AEDT Decisions locked: personal M365 Business Basic tenant (1-month trial then paid), personal AWS + Azure in the same tenant; Phase 4 docs-only; no Developer Program. Writing the design doc, HOWTO, and prototype now.
- 2026-12-05 23:47 AEDT Agent（Python stdlib echo，12 个 pytest 通过）+ CDK infra（L1 CfnRuntime，Cognito/Entra 两个 stack，11 个 jest assertion 测试通过，cdk synth 两个 stack 均成功）完成。
- 2026-12-05 23:50 AEDT Next.js 16 + Auth.js v5 web app 完成：14 个 vitest 通过，tsc 通过，next build 通过。开始写 local-test（mock IdP + mock AgentCore）。
[P3-4] 2026-12-05 23:50 AEDT Design doc, prototype (bot+manifest+CDK), and HOWTO written. Bot and CDK typecheck clean; SSE unit tests passed (3/3). Zipped to /workspace/agentcore-auth-poc-phase3-4.zip (no node_modules). Phase 4 Copilot left docs-only / untested manifest.
- 2026-12-05 23:52 AEDT local-test 完成：mock OIDC + mock AgentCore + 真 agent + 真 Next.js，E2E 18/18 通过（含 Auth.js 真实 OIDC auth-code+PKCE 登录）。写了一键脚本 local-test/run-all.sh 和真机冒烟脚本 scripts/*.sh。
- 2026-12-05 23:55 AEDT docs/phase1-2-design.md 完成。
- 2026-12-05 23:56 AEDT docs/HOWTO.md 完成（Phase 1/2 手动步骤、Entra tenant 两种获取方式、排错表、teardown）。
- 2026-12-05 23:57 AEDT README + docs/TEST-REPORT.md 完成；全部测试重跑通过（run-all.sh exit 0）。打包 zip。
- 2026-12-05 23:58 AEDT Phase 1/2 交付完成：zip 在 /workspace/agentcore-auth-poc-phase1-2.zip。

- 2026-12-06 11:09 AEDT Restructured into a uv + pnpm monorepo (`packages/agent`, `apps/web`, `apps/teams-bot`, `infra`, `infra-teams`, `tools/local-test`). Root script is `scripts/test-all.sh`. All local checks re-ran and passed (pytest 12, jest 11, vitest 14, teams-bot 3, e2e 18/18, cdk synth, tsc, next build). No remote added or pushed.
