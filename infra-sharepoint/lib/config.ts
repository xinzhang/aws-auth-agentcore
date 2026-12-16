/** Obvious stand-ins so `cdk synth` works with no tenant. Never a real directory. */
export const PLACEHOLDER_TENANT_ID = '11111111-2222-3333-4444-555555555555';
export const PLACEHOLDER_GRAPH_CLIENT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const PLACEHOLDER_INBOUND_AUDIENCE = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

export const DEFAULT_SECRET_NAME = 'agentcore-sharepoint/graph-app';
export const DEFAULT_SECRET_JSON_KEY = 'clientSecret';

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const BANNED_CONTEXT_KEYS = ['graphClientSecret', 'clientSecret', 'entraClientSecret', 'microsoftClientSecret'];

export interface SharePointConfig {
  readonly entraTenantId: string;
  readonly graphClientId: string;
  readonly inboundAudience: string;
  readonly inboundAllowedClients: readonly string[];
  readonly tokenVersion: '1' | '2';
  readonly graphClientSecretName: string;
  readonly graphClientSecretJsonKey: string;
  /** True when tenant, Graph client id, or inbound audience is still a placeholder. */
  readonly usingPlaceholder: boolean;
}

/**
 * Resolve deploy-time settings from CDK context, then environment.
 * The client secret is never accepted here: it stays in Secrets Manager.
 *
 * CDK runs this module the same way for synth and deploy, so a placeholder
 * configuration cannot be rejected only on deploy. Synth prints a warning;
 * pass real ids before `cdk deploy`.
 */
export function resolveSharePointConfig(
  ctx: (key: string) => string | undefined,
  env: NodeJS.ProcessEnv,
): SharePointConfig {
  for (const key of BANNED_CONTEXT_KEYS) {
    if (ctx(key)) {
      throw new Error(
        `Refusing CDK context '${key}'. Create the Secrets Manager secret and pass only its name ` +
          '(graphClientSecretName). See docs/HOWTO-sharepoint.md.',
      );
    }
  }

  const entraTenantId = guid('entraTenantId', ctx('entraTenantId') ?? env.ENTRA_TENANT_ID, PLACEHOLDER_TENANT_ID);
  const graphClientId = guid('graphClientId', ctx('graphClientId') ?? env.GRAPH_CLIENT_ID, PLACEHOLDER_GRAPH_CLIENT_ID);
  const inboundAudience = audience(ctx('inboundAudience') ?? env.INBOUND_AUDIENCE);
  const inboundAllowedClients = clientIds(ctx('inboundAllowedClients') ?? env.INBOUND_ALLOWED_CLIENTS);
  const tokenVersion = version(ctx('inboundTokenVersion') ?? env.INBOUND_TOKEN_VERSION);
  const graphClientSecretName = secretName(ctx('graphClientSecretName') ?? env.GRAPH_CLIENT_SECRET_NAME);
  const graphClientSecretJsonKey = jsonKey(ctx('graphClientSecretJsonKey') ?? env.GRAPH_CLIENT_SECRET_JSON_KEY);

  const usingPlaceholder =
    entraTenantId === PLACEHOLDER_TENANT_ID ||
    graphClientId === PLACEHOLDER_GRAPH_CLIENT_ID ||
    inboundAudience === PLACEHOLDER_INBOUND_AUDIENCE;

  return {
    entraTenantId,
    graphClientId,
    inboundAudience,
    inboundAllowedClients,
    tokenVersion,
    graphClientSecretName,
    graphClientSecretJsonKey,
    usingPlaceholder,
  };
}

function guid(name: string, value: string | undefined, fallback: string): string {
  const resolved = (value ?? '').trim() || fallback;
  if (!GUID.test(resolved)) throw new Error(`${name} must be a GUID, got '${resolved}'`);
  return resolved;
}

function audience(value: string | undefined): string {
  const resolved = (value ?? '').trim() || PLACEHOLDER_INBOUND_AUDIENCE;
  // v2 aud is the API app id. v1 aud is usually api://<appId>. Either is a single token.
  if (!/^[\x21-\x7E]{1,255}$/.test(resolved)) {
    throw new Error('inboundAudience must be 1-255 non-space characters (app id GUID, or api://<appId> for v1 tokens)');
  }
  return resolved;
}

function clientIds(value: string | undefined): string[] {
  if (!value || !value.trim()) return [];
  const ids = value.split(',').map((part) => part.trim()).filter(Boolean);
  for (const id of ids) {
    if (!GUID.test(id)) throw new Error(`inboundAllowedClients entries must be GUIDs, got '${id}'`);
  }
  return ids;
}

function version(value: string | undefined): '1' | '2' {
  const resolved = (value ?? '2').trim();
  if (resolved !== '1' && resolved !== '2') throw new Error(`inboundTokenVersion must be '1' or '2', got '${resolved}'`);
  return resolved;
}

function secretName(value: string | undefined): string {
  const resolved = (value ?? '').trim() || DEFAULT_SECRET_NAME;
  if (!/^[A-Za-z0-9/_.+=@-]{1,512}$/.test(resolved)) {
    throw new Error(`graphClientSecretName '${resolved}' has characters Secrets Manager names cannot use`);
  }
  return resolved;
}

function jsonKey(value: string | undefined): string {
  const resolved = (value ?? '').trim() || DEFAULT_SECRET_JSON_KEY;
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(resolved)) {
    throw new Error(`graphClientSecretJsonKey '${resolved}' must be 1-128 letters, digits, '.', '_' or '-'`);
  }
  return resolved;
}

/** Entra OIDC discovery document. v2 tokens use the /v2.0 issuer (same rule as Phase 2). */
export function entraDiscoveryUrl(tenantId: string, tokenVersion: '1' | '2'): string {
  return tokenVersion === '2'
    ? `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`
    : `https://login.microsoftonline.com/${tenantId}/.well-known/openid-configuration`;
}
