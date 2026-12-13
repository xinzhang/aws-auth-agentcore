/**
 * Bot state that survives across Lambda instances and cold starts.
 *
 * On Lambda (option 3C) each request can land on a different instance, so the
 * SDK's MemoryStorage would lose the SSO sign-in flow state between the OAuth
 * card and the user's next action. This implements the Agents SDK `Storage`
 * interface on one DynamoDB table and also provides the duplicate-activity
 * check (Teams retries a message if the endpoint is slow).
 *
 * Table schema (created by infra-teams AgentCoreTeamsLambda):
 *   pk    (S, partition key)  "state#<sdk key>" or "dedup#<activity id>"
 *   data  (S)                 JSON of the stored item (without eTag)
 *   etag  (S)                 version for optimistic concurrency
 *   ttl   (N)                 epoch seconds, DynamoDB TTL attribute
 */
import { randomUUID } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
} from '@aws-sdk/lib-dynamodb'
import type { Storage, StoreItem } from '@microsoft/agents-hosting'

/** Minimal client surface so tests can inject a fake. */
export interface DocClient {
  send(command: unknown): Promise<any>
}

export interface DynamoStorageOptions {
  tableName: string
  /** How long SDK state lives without being written again. Default 7 days. */
  stateTtlSeconds?: number
  client?: DocClient
}

const STATE = 'state#'
const DEDUP = 'dedup#'
const BATCH_GET_MAX = 100

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function isConditionalFailure(err: unknown): boolean {
  return (err as { name?: string })?.name === 'ConditionalCheckFailedException'
}

export class DynamoStorage implements Storage {
  private readonly table: string
  private readonly ttl: number
  private readonly client: DocClient

  constructor(opts: DynamoStorageOptions) {
    if (!opts.tableName) throw new Error('DynamoStorage requires tableName')
    this.table = opts.tableName
    this.ttl = opts.stateTtlSeconds ?? 7 * 24 * 3600
    this.client = opts.client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    })
  }

  read = async (keys: string[]): Promise<StoreItem> => {
    if (!keys || keys.length === 0) throw new ReferenceError('Keys are required when reading.')
    const out: StoreItem = {}
    const now = nowSeconds()
    const unique = [...new Set(keys)]
    for (let i = 0; i < unique.length; i += BATCH_GET_MAX) {
      let request: Record<string, { Keys: Record<string, string>[] }> | undefined = {
        [this.table]: { Keys: unique.slice(i, i + BATCH_GET_MAX).map((k) => ({ pk: STATE + k })) },
      }
      // Retry UnprocessedKeys (throttling) a few times with a short backoff.
      for (let attempt = 0; request && attempt < 5; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt))
        const res = await this.client.send(new BatchGetCommand({ RequestItems: request }))
        for (const item of (res.Responses?.[this.table] ?? []) as Array<Record<string, any>>) {
          if (typeof item.ttl === 'number' && item.ttl <= now) continue // expired, not yet swept
          const key = String(item.pk).slice(STATE.length)
          out[key] = { ...JSON.parse(item.data), eTag: item.etag }
        }
        const unprocessed = res.UnprocessedKeys?.[this.table]
        request = unprocessed?.Keys?.length ? { [this.table]: unprocessed } : undefined
      }
    }
    return out
  }

  write = async (changes: StoreItem): Promise<void> => {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new ReferenceError('Changes are required when writing.')
    }
    for (const [key, item] of Object.entries(changes)) {
      const { eTag, ...value } = (item ?? {}) as { eTag?: string; [k: string]: unknown }
      const put = {
        TableName: this.table,
        Item: {
          pk: STATE + key,
          data: JSON.stringify(value),
          etag: randomUUID(),
          ttl: nowSeconds() + this.ttl,
        },
      }
      // Same semantics as MemoryStorage: no eTag or "*" = last write wins;
      // otherwise the stored version must still match (or the item must be new).
      if (!eTag || eTag === '*') {
        await this.client.send(new PutCommand(put))
        continue
      }
      try {
        await this.client.send(new PutCommand({
          ...put,
          ConditionExpression: 'attribute_not_exists(pk) OR etag = :etag',
          ExpressionAttributeValues: { ':etag': eTag },
        }))
      } catch (err) {
        if (isConditionalFailure(err)) throw new Error(`Storage: eTag conflict for key "${key}"`)
        throw err
      }
    }
  }

  delete = async (keys: string[]): Promise<void> => {
    for (const key of keys ?? []) {
      await this.client.send(new DeleteCommand({ TableName: this.table, Key: { pk: STATE + key } }))
    }
  }

  /**
   * Returns true the first time an activity id is seen (within ttlSeconds),
   * false for duplicates. Atomic across Lambda instances.
   */
  claimActivity = async (activityId: string, ttlSeconds = 15 * 60): Promise<boolean> => {
    const now = nowSeconds()
    try {
      await this.client.send(new PutCommand({
        TableName: this.table,
        Item: { pk: DEDUP + activityId, ttl: now + ttlSeconds },
        // An expired-but-not-yet-swept record counts as absent.
        ConditionExpression: 'attribute_not_exists(pk) OR #ttl <= :now',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':now': now },
      }))
      return true
    } catch (err) {
      if (isConditionalFailure(err)) return false
      throw err
    }
  }
}

/** In-process duplicate check for local runs / Fargate (single long-lived process). */
export class MemoryDeduper {
  private readonly seen = new Map<string, number>()
  constructor(private readonly ttlMs = 15 * 60 * 1000) {}

  claimActivity = async (activityId: string): Promise<boolean> => {
    const now = Date.now()
    for (const [id, ts] of this.seen) if (now - ts > this.ttlMs) this.seen.delete(id)
    if (this.seen.has(activityId)) return false
    this.seen.set(activityId, now)
    return true
  }
}
