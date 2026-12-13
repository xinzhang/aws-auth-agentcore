import express, { type Response } from 'express'
import {
  authorizeJWT,
  CloudAdapter,
  loadAuthConfigFromEnv,
  type AuthConfiguration,
  type Request as AgentRequest,
} from '@microsoft/agents-hosting'
import { AgentCoreBot } from './agent.js'
import { loadConfig } from './config.js'
import { loadBotSecretFromAws } from './secrets.js'

async function main(): Promise<void> {
  // Lambda: pull the bot secret from SSM Parameter Store before the SDK reads env.
  await loadBotSecretFromAws()

  const cfg = loadConfig()

  // Always load bot auth from the environment. Do not disable JWT checks just
  // because NODE_ENV=development — an exposed tunnel would otherwise be open.
  const authConfig: AuthConfiguration = loadAuthConfigFromEnv()
  const bot = new AgentCoreBot(cfg)
  const adapter = (bot.adapter as CloudAdapter | undefined) ?? new CloudAdapter(authConfig)

  const server = express()
  server.use(express.json())

  server.get('/api/health', (_req, res: Response) => {
    res.status(200).json({
      status: 'ok',
      authMode: cfg.authMode,
      region: cfg.region,
      state: cfg.stateTable ? 'dynamodb' : 'memory',
    })
  })

  server.use(authorizeJWT(authConfig))

  // Return the promise so Express 5 turns a rejection into a 500 instead of an
  // unhandled rejection (which would kill the process / Lambda instance).
  server.post('/api/messages', (req, res) =>
    adapter.process(req as AgentRequest, res, async (context) => {
      await bot.run(context)
    }),
  )

  const port = cfg.port
  const host = cfg.isProduction ? '0.0.0.0' : (process.env.HOST ?? '0.0.0.0')

  server.listen(port, host, () => {
    console.log(`messaging endpoint listening on ${host}:${port} mode=${cfg.authMode} region=${cfg.region}`)
  }).on('error', (err) => {
    console.error(err)
    process.exit(1)
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
