/**
 * Entry point.
 *
 * Order matters: @microsoft/agents-hosting reads its auth settings from
 * process.env ONCE, when the module is first imported. On Lambda the client
 * secret is fetched from SSM at startup, so it must be in process.env before
 * the SDK is loaded — otherwise the SDK sees no clientSecret and falls back to
 * Azure Managed Identity (fails off-Azure with msal "network_error").
 * Hence: load secrets first, then import the server (and the SDK) dynamically.
 * Do not add static imports of the SDK (or modules that import it) here.
 */
import { loadBotSecretFromAws } from './secrets.js'

async function main(): Promise<void> {
  await loadBotSecretFromAws()
  const { start } = await import('./server.js')
  start()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
