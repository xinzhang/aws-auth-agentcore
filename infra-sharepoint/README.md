# SharePoint via AgentCore Gateway

独立 CDK app：AgentCore Gateway（Entra JWT 入站）通过 AgentCore Identity 的 Microsoft OAuth2 credential provider，用 app-only token 调 Microsoft Graph 的一小部分 SharePoint API。

不改 `infra/`、`infra-teams/`、`apps/`。Region 默认 `ap-southeast-2`。在本机 `cdk deploy`，没有 CI。

步骤、Entra 注册、`Sites.Selected`、冒烟测试和取舍写在 [docs/HOWTO-sharepoint.md](../docs/HOWTO-sharepoint.md)。

```bash
pnpm install
pnpm test
pnpm exec cdk synth
```

`cdk synth` 用占位 GUID。真正部署前要换成你的 tenant / client id / audience，Graph client secret 放在已经建好的 Secrets Manager secret 里，不要写进 context。
