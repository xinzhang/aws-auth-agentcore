/**
 * Run with: npx tsx --test src/agentcore/parse-sse.test.ts
 * No AWS or Microsoft credentials required.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { collectText, normalizeSessionId, parseSseBlock } from './client.js'

describe('parseSseBlock', () => {
  it('parses echo agent chunk / identity / done events', () => {
    const block = [
      'data: {"type":"chunk","text":"echo: "}',
      'data: {"type":"chunk","text":"hello"}',
      'data: {"type":"identity","authenticated":true,"user":"ada"}',
      'data: {"type":"done"}',
    ].join('\n')
    const events = parseSseBlock(block)
    assert.equal(events.length, 4)
    assert.equal(collectText(events), 'echo: hello')
    assert.equal(events[2]?.type, 'identity')
  })

  it('ignores blank and non-data lines', () => {
    assert.deepEqual(parseSseBlock('event: ping\n\n: comment\n'), [])
  })
})

describe('normalizeSessionId', () => {
  it('pads short ids to 33 characters and strips punctuation', () => {
    const id = normalizeSessionId('teams-abc/def')
    assert.ok(id.length >= 33)
    assert.match(id, /^teams-abcdef/)
  })
})
