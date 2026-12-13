# Teams app manifest

**Easiest:** from the repo root run
`./scripts/build-teams-app.sh <botAppId> <messagingHostname> [version] [--copilot]`
— it fills the placeholders, adds `token.botframework.com` to `validDomains`,
drops the untested Copilot fields unless `--copilot`, and writes
`apps/teams-bot/build/agentcore-echo-teams.zip`. See `docs/HOWTO-phase3.md`.

Manual alternative: replace `{{BOT_ID}}` with the Entra / Azure Bot Application (client) ID, and
`{{MESSAGING_HOSTNAME}}` with the hostname of the AWS messaging endpoint
(for example `bot.example.com`, no scheme).

Then zip this folder:

```bash
cd manifest
zip -r ../agentcore-echo-teams.zip manifest.json color.png outline.png
```

Upload the zip in the Teams desktop client: Apps → Manage your apps → Upload an app.

## Copilot fields (untested)

`bots.scopes` includes `copilot`, and `copilotAgents.customEngineAgents` is
present, as required by manifest 1.21+ to surface a custom engine agent in
Microsoft 365 Copilot. **This has not been tested.** It is the same Teams
bot chain, not a Copilot Studio / declarative-agent chain. See the design
doc section 6 and the prototype README. You can remove those two pieces if
you only want a Teams-only package.
