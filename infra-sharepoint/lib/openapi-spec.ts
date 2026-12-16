import * as fs from 'fs';
import * as path from 'path';

const SPEC_PATH = path.join(__dirname, '..', 'schema', 'graph-sharepoint.openapi.json');

const OPERATION_IDS = [
  'listSites',
  'getSite',
  'getSiteByPath',
  'listDriveItems',
  'getDriveItem',
  'searchDriveItems',
] as const;

const BANNED_KEYS = new Set(['oneOf', 'anyOf', 'allOf']);

/**
 * Load the trimmed Graph spec and return a compact JSON string for
 * GatewayTarget OpenApiSchema.InlinePayload.
 *
 * AgentCore Gateway OpenAPI targets require OpenAPI 3.x, operationId on every
 * operation, a concrete server URL, and no oneOf/anyOf/allOf.
 */
export function loadGraphOpenApiSpec(specPath: string = SPEC_PATH): string {
  const raw = fs.readFileSync(specPath, 'utf8');
  const spec = JSON.parse(raw) as Record<string, unknown>;
  assertGraphOpenApiSpec(spec);
  return JSON.stringify(spec);
}

export function assertGraphOpenApiSpec(spec: Record<string, unknown>): void {
  const version = String(spec.openapi ?? '');
  if (!version.startsWith('3.')) {
    throw new Error(`Graph OpenAPI spec must be 3.x, got '${version}'`);
  }
  const servers = spec.servers as Array<{ url?: string }> | undefined;
  if (servers?.[0]?.url !== 'https://graph.microsoft.com/v1.0') {
    throw new Error('Graph OpenAPI server URL must be https://graph.microsoft.com/v1.0');
  }
  if (spec.security || (spec.components as { securitySchemes?: unknown } | undefined)?.securitySchemes) {
    throw new Error('Do not declare security schemes; Gateway outbound auth adds the Graph token');
  }
  const paths = spec.paths as Record<string, Record<string, { operationId?: string }>> | undefined;
  if (!paths || !Object.keys(paths).length) throw new Error('Graph OpenAPI spec has no paths');
  const ids: string[] = [];
  for (const [pathname, item] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (method.startsWith('x-') || method === 'parameters' || method === 'summary' || method === 'description') continue;
      if (!op?.operationId || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(op.operationId)) {
        throw new Error(`Operation ${method.toUpperCase()} ${pathname} needs a simple operationId`);
      }
      ids.push(op.operationId);
    }
  }
  const expected = [...OPERATION_IDS].sort().join(',');
  if ([...ids].sort().join(',') !== expected) {
    throw new Error(`Unexpected operationIds: ${ids.join(', ')}`);
  }
  walkBanned(spec);
}

function walkBanned(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkBanned(item);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (BANNED_KEYS.has(key)) {
      throw new Error(`Graph OpenAPI spec uses unsupported keyword '${key}'`);
    }
    walkBanned(value);
  }
}
