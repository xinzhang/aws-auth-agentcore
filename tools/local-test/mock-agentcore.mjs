/**
 * Mock of the AgentCore Runtime data plane for JWT (customJWTAuthorizer) inbound auth.
 *
 * Mirrors what the real service documents:
 *   POST /runtimes/{url-encoded runtime ARN}/invocations?qualifier=DEFAULT
 *   Authorization: Bearer <JWT>
 *   X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: <>=33 chars>
 * Validation: discoveryUrl -> issuer + jwks_uri -> signature, iss, exp/nbf,
 * then allowedClients vs `client_id`, allowedAudience vs `aud`, allowedScopes vs `scope`.
 * Missing token -> 401 + WWW-Authenticate: Bearer resource_metadata=...
 * On success it proxies to the agent container/process (/invocations on :8080),
 * forwarding only allow-listed headers (Authorization), and streams the reply.
 *
 * This is a TEST DOUBLE: it proves our app + agent behave correctly against the
 * documented contract; it is not the real AgentCore implementation.
 */
import http from 'node:http';
import { createRemoteJWKSet, jwtVerify, errors as joseErrors } from 'jose';

export function createMockAgentCore({ runtimes, agentUrl, log = () => {} }) {
  const jwksCache = new Map();
  async function discovery(url) {
    if (!jwksCache.has(url)) {
      const d = await fetch(url).then((r) => { if (!r.ok) throw new Error(`discovery ${r.status}`); return r.json(); });
      jwksCache.set(url, { issuer: d.issuer, jwks: createRemoteJWKSet(new URL(d.jwks_uri)) });
    }
    return jwksCache.get(url);
  }

  async function authorize(cfg, authz) {
    if (!authz || !/^Bearer\s+\S+/i.test(authz)) return { status: 401, reason: 'missing bearer token' };
    const token = authz.replace(/^Bearer\s+/i, '');
    const { issuer, jwks } = await discovery(cfg.discoveryUrl);
    let payload;
    try {
      ({ payload } = await jwtVerify(token, jwks, { issuer, clockTolerance: 0 }));
    } catch (e) {
      const why = e instanceof joseErrors.JWTExpired ? 'token expired'
        : e instanceof joseErrors.JWTClaimValidationFailed ? `claim check failed: ${e.claim}`
        : e instanceof joseErrors.JWSSignatureVerificationFailed || e instanceof joseErrors.JWKSNoMatchingKey ? 'bad signature / unknown key'
        : e.message;
      return { status: 401, reason: why };
    }
    if (cfg.allowedClients?.length && !cfg.allowedClients.includes(payload.client_id)) {
      return { status: 401, reason: `client_id '${payload.client_id}' not in allowedClients` };
    }
    if (cfg.allowedAudience?.length) {
      const auds = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
      if (!auds.some((a) => cfg.allowedAudience.includes(a))) return { status: 401, reason: `aud '${auds}' not in allowedAudience` };
    }
    if (cfg.allowedScopes?.length) {
      const scopes = String(payload.scope ?? '').split(' ');
      if (!cfg.allowedScopes.some((s) => scopes.includes(s))) return { status: 401, reason: 'scope not allowed' };
    }
    return { status: 200, payload };
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/runtimes\/([^/]+)\/invocations$/);
    if (req.method !== 'POST' || !m) { res.writeHead(404).end('{"message":"not found"}'); return; }
    const arn = decodeURIComponent(m[1]);
    const cfg = runtimes[arn];
    if (!cfg) { res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: `runtime ${arn} not found` })); return; }
    const sid = req.headers['x-amzn-bedrock-agentcore-runtime-session-id'];
    let result;
    try { result = await authorize(cfg, req.headers.authorization); }
    catch (e) { res.writeHead(500).end(JSON.stringify({ message: String(e) })); return; }
    if (result.status !== 200) {
      log(`401 ${arn.split('/').pop()}: ${result.reason}`);
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer resource_metadata="${url.origin}/runtimes/${m[1]}/invocations/.well-known/oauth-protected-resource?qualifier=${url.searchParams.get('qualifier') ?? 'DEFAULT'}"`,
      }).end(JSON.stringify({ message: 'Unauthorized', reason: result.reason }));
      return;
    }
    if (typeof sid === 'string' && sid.length < 33) { res.writeHead(400).end('{"message":"runtimeSessionId must be >= 33 chars"}'); return; }
    // Proxy to the agent; forward only allow-listed headers.
    const chunks = []; for await (const c of req) chunks.push(c);
    const upstream = await fetch(`${agentUrl}/invocations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: req.headers.authorization, ...(sid ? { 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sid } : {}) },
      body: Buffer.concat(chunks),
    });
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
    for await (const c of upstream.body) res.write(c);
    res.end();
  });
}
