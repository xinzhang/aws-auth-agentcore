#!/usr/bin/env node
/**
 * Call the SharePoint Gateway MCP endpoint with an Entra client-credentials token.
 *
 * Does not print the access token, the client secret, or Graph download URLs.
 *
 *   TENANT_ID=<tenantId> \
 *   INBOUND_CLIENT_ID=<gateway app id> \
 *   INBOUND_CLIENT_SECRET_FILE=/path/to/secret \
 *   GATEWAY_URL='<GatewayUrl output>' \
 *   SITE_ID='<hostname>,<siteCollectionGuid>,<webGuid>' \
 *   node scripts/smoke-gateway.mjs
 *
 * INBOUND_CLIENT_SECRET may be used instead of INBOUND_CLIENT_SECRET_FILE.
 * INBOUND_SCOPE defaults to api://<INBOUND_CLIENT_ID>/.default (v2 aud is still the app id).
 * TOOL defaults to getSite. Also: listSites, getSiteByPath, listDriveItems,
 * getDriveItem, searchDriveItems.
 */
import { readFileSync } from 'node:fs';

const MCP_PROTOCOL_VERSION = '2025-11-25';

function env(name) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

function readSecret() {
  const file = env('INBOUND_CLIENT_SECRET_FILE');
  if (file) return readFileSync(file, 'utf8').trim();
  const direct = env('INBOUND_CLIENT_SECRET');
  if (direct) return direct;
  throw new Error('Set INBOUND_CLIENT_SECRET_FILE or INBOUND_CLIENT_SECRET');
}

function required(name) {
  const value = env(name);
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

function mcpUrl(raw) {
  const trimmed = raw.replace(/\/+$/, '');
  return trimmed.endsWith('/mcp') ? trimmed : `${trimmed}/mcp`;
}

function toolArguments(tool) {
  const siteId = () => required('SITE_ID');
  switch (tool) {
    case 'getSite':
    case 'listDriveItems':
      return { siteId: siteId() };
    case 'getDriveItem':
      return { siteId: siteId(), itemId: required('ITEM_ID') };
    case 'listSites':
      return { search: env('SEARCH') ?? '*' };
    case 'searchDriveItems':
      return { siteId: siteId(), q: required('SEARCH') };
    case 'getSiteByPath':
      return { hostname: required('SITE_HOSTNAME'), siteName: required('SITE_NAME') };
    default:
      throw new Error(`Unknown TOOL '${tool}'`);
  }
}

function publicClaims(token) {
  const parts = token.split('.');
  if (parts.length < 2) return { note: 'token was not a JWT' };
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  return {
    aud: payload.aud,
    azp: payload.azp,
    appid: payload.appid,
    roles: payload.roles,
    ver: payload.ver,
  };
}

async function token() {
  const tenantId = required('TENANT_ID');
  const clientId = required('INBOUND_CLIENT_ID');
  const scope = env('INBOUND_SCOPE') ?? `api://${clientId}/.default`;
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: readSecret(),
    grant_type: 'client_credentials',
    scope,
  });
  const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Entra token endpoint HTTP ${response.status}: ${text.slice(0, 400)}`);
  }
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error('Entra response had no access_token');
  return json.access_token;
}

function parseMcpBody(text, contentType) {
  const eventStream = (contentType ?? '').includes('text/event-stream') || text.includes('\ndata:') || text.startsWith('data:');
  if (!eventStream) return JSON.parse(text);
  const payloads = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((payload) => payload && payload !== '[DONE]');
  const last = payloads.at(-1);
  if (!last) throw new Error(`MCP event stream had no data: ${text.slice(0, 400)}`);
  return JSON.parse(last);
}

async function mcp(url, accessToken, message) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${accessToken}`,
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Gateway HTTP ${response.status}: ${redact(text).slice(0, 500)}`);
  }
  return parseMcpBody(text, response.headers.get('content-type'));
}

function redact(value) {
  return JSON.stringify(value)
    .replace(/https?:\/\/[^"\\\s]*download[^"\\\s]*/gi, '[download-url-redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt-redacted]');
}

function toolNames(listResult) {
  const tools = listResult?.result?.tools ?? listResult?.tools;
  if (!Array.isArray(tools)) {
    throw new Error(`tools/list did not return tools: ${redact(listResult).slice(0, 500)}`);
  }
  return tools.map((tool) => tool.name).filter(Boolean);
}

function pickTool(names, want) {
  return (
    names.find((name) => name === want) ??
    names.find((name) => name.endsWith(`___${want}`) || name.endsWith(`__${want}`))
  );
}

async function main() {
  const tool = env('TOOL') ?? 'getSite';
  const args = toolArguments(tool);
  const url = mcpUrl(required('GATEWAY_URL'));
  const accessToken = await token();
  console.log(`token claims ${JSON.stringify(publicClaims(accessToken))}`);

  const listed = await mcp(url, accessToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = toolNames(listed);
  console.log(`tools/list (${names.length}): ${names.join(', ')}`);
  const name = pickTool(names, tool);
  if (!name) throw new Error(`No tool matching '${tool}' in: ${names.join(', ')}`);

  const called = await mcp(url, accessToken, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  if (called.error) throw new Error(`tools/call error: ${redact(called.error).slice(0, 500)}`);
  console.log(`tools/call ${name} ${redact(called.result ?? called).slice(0, 800)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
