import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DynamoStorage, MemoryDeduper, type DocClient } from './dynamo-storage.js'

/** Tiny in-memory stand-in for the DynamoDB DocumentClient (Put / BatchGet / Delete + conditions we use). */
class FakeDynamo implements DocClient {
  items = new Map<string, Record<string, any>>()

  async send(command: any): Promise<any> {
    const name = command.constructor.name
    const input = command.input
    if (name === 'PutCommand') {
      const existing = this.items.get(input.Item.pk)
      const cond: string | undefined = input.ConditionExpression
      if (cond && existing) {
        const values = input.ExpressionAttributeValues ?? {}
        const ok =
          (cond.includes('etag = :etag') && existing.etag === values[':etag']) ||
          (cond.includes('#ttl <= :now') && existing.ttl <= values[':now'])
        if (!ok) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' })
      }
      this.items.set(input.Item.pk, { ...input.Item })
      return {}
    }
    if (name === 'BatchGetCommand') {
      const [table, req] = Object.entries(input.RequestItems)[0] as [string, { Keys: { pk: string }[] }]
      const found = req.Keys.map((k) => this.items.get(k.pk)).filter(Boolean)
      return { Responses: { [table]: found } }
    }
    if (name === 'DeleteCommand') {
      this.items.delete(input.Key.pk)
      return {}
    }
    throw new Error(`unexpected command ${name}`)
  }
}

function storage(fake = new FakeDynamo()) {
  return { fake, store: new DynamoStorage({ tableName: 'bot-state', client: fake }) }
}

test('write then read round-trips data and returns an eTag', async () => {
  const { store } = storage()
  await store.write({ 'conv/1': { count: 1, nested: { a: 'b' } } })
  const out = await store.read(['conv/1', 'missing'])
  assert.deepEqual(Object.keys(out), ['conv/1'])
  assert.equal(out['conv/1'].count, 1)
  assert.deepEqual(out['conv/1'].nested, { a: 'b' })
  assert.equal(typeof out['conv/1'].eTag, 'string')
})

test('optimistic concurrency: stale eTag is rejected, current eTag and "*" succeed', async () => {
  const { store } = storage()
  await store.write({ k: { v: 1 } })
  const first = (await store.read(['k'])).k
  await store.write({ k: { ...first, v: 2 } }) // current eTag -> ok
  await assert.rejects(store.write({ k: { ...first, v: 3 } }), /eTag conflict/) // stale
  await store.write({ k: { v: 4, eTag: '*' } }) // wildcard -> ok
  assert.equal((await store.read(['k'])).k.v, 4)
})

test('expired items are treated as absent; delete removes items', async () => {
  const { fake, store } = storage()
  await store.write({ old: { v: 1 }, keep: { v: 2 } })
  fake.items.get('state#old')!.ttl = Math.floor(Date.now() / 1000) - 1
  assert.deepEqual(Object.keys(await store.read(['old', 'keep'])), ['keep'])
  await store.delete(['keep'])
  assert.deepEqual(await store.read(['keep']), {})
})

test('read/write validate their arguments like MemoryStorage', async () => {
  const { store } = storage()
  await assert.rejects(store.read([]), ReferenceError)
  await assert.rejects(store.write(undefined as never), ReferenceError)
})

test('claimActivity: first claim wins, duplicates lose, expired claims can be re-taken', async () => {
  const { fake, store } = storage()
  assert.equal(await store.claimActivity('act-1'), true)
  assert.equal(await store.claimActivity('act-1'), false)
  fake.items.get('dedup#act-1')!.ttl = Math.floor(Date.now() / 1000) - 1
  assert.equal(await store.claimActivity('act-1'), true)
})

test('MemoryDeduper: same semantics in-process', async () => {
  const d = new MemoryDeduper()
  assert.equal(await d.claimActivity('x'), true)
  assert.equal(await d.claimActivity('x'), false)
  assert.equal(await d.claimActivity('y'), true)
})
