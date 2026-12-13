import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Regression guard: @microsoft/agents-hosting snapshots process.env at import time.
// index.ts must load secrets BEFORE anything imports the SDK, so its only static
// import may be ./secrets.js (the server is loaded with a dynamic import()).
test('index.ts statically imports only ./secrets.js', () => {
  const src = readFileSync(join(__dirname, 'index.ts'), 'utf8')
  const staticImports = [...src.matchAll(/^import\s.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(staticImports, ['./secrets.js'])
  assert.match(src, /await loadBotSecretFromAws\(\)[\s\S]*await import\('\.\/server\.js'\)/)
})

test('secrets.ts does not import the Agents SDK', () => {
  const src = readFileSync(join(__dirname, 'secrets.ts'), 'utf8')
  assert.doesNotMatch(src, /@microsoft\/agents-hosting/)
})
