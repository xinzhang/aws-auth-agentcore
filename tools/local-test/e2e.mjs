/**
 * Local end-to-end test of the token chain, no AWS needed.
 *
 *   mock OIDC IdP (oauth2-mock-server, :9400)  — stands in for Cognito / Entra
 *   foreign IdP (:9401)                        — a different issuer/key (attacker)
 *   echo agent  (packages/agent/main.py, :9180) — the REAL agent code
 *   mock AgentCore Runtime data plane (:9100)  — validates JWT like customJWTAuthorizer
 *   Next.js app (apps/web/, `next start`, :3100)— REAL app, AUTH_PROVIDER=mock
 *
 * Writes results to tools/local-test/results/e2e-results.{json,md}; exit code != 0 on failure.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OAuth2Server } from 'oauth2-mock-server';
import { createMockAgentCore } from './mock-agentcore.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const P = { idp: 9400, foreign: 9401, agent: 9180, core: 9100, web: 3100 };
const ISSUER = `http://localhost:${P.idp}`;
const WEB = `http://localhost:${P.web}`;
const CORE = `http://localhost:${P.core}`;
const WEB_CLIENT_ID = 'nextjs-web-client';
const ENTRA_APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const ARN_COGNITO = 'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:runtime/agentcore_poc_cognito_echo-MOCK000001';
const ARN_ENTRA = 'arn:aws:bedrock-agentcore:ap-southeast-2:123456789012:runtime/agentcore_poc_entra_echo-MOCK000002';
const SID = 'e2e' + 'x'.repeat(40);

const results = [];
const procs = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url, ms = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const r = await fetch(url); if (r.status < 500) return; } catch {} await sleep(300); }
  throw new Error(`timeout waiting for ${url}`);
}
function start(cmd, args, opts) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  p.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`[${path.basename(cmd)}] ${d}`));
  p.stderr.on('data', (d) => process.env.E2E_VERBOSE && process.stderr.write(`[${path.basename(cmd)}] ${d}`));
  procs.push(p); return p;
}
function parseSse(text) {
  return text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
}
async function invoke(arn, token, prompt = 'hello agentcore', sid = SID) {
  const headers = { 'Content-Type': 'application/json', 'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sid };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${CORE}/runtimes/${encodeURIComponent(arn)}/invocations?qualifier=DEFAULT`, { method: 'POST', headers, body: JSON.stringify({ prompt }) });
  return { status: r.status, headers: r.headers, text: await r.text() };
}

// ---------- 1. IdPs ----------
const idp = new OAuth2Server();
await idp.issuer.keys.generate('RS256');
// Make mock tokens look like Cognito: access token has client_id (no aud); id token has email.
idp.service.on('beforeTokenSigning', (token, req) => {
  const basic = req.headers.authorization?.startsWith('Basic ')
    ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':')[0] : undefined;
  const clientId = decodeURIComponent(basic ?? req.body?.client_id ?? '');
  if (token.payload.aud === undefined) Object.assign(token.payload, { client_id: clientId, username: 'xin.test', token_use: 'access' });
  else Object.assign(token.payload, { email: 'xin.test@example.com', name: 'Xin Test' });
});
await idp.start(P.idp, 'localhost');
const foreign = new OAuth2Server();
await foreign.issuer.keys.generate('RS256');
await foreign.start(P.foreign, 'localhost');

const mint = (server, claims, expiresIn = 3600) =>
  server.issuer.buildToken({ expiresIn, scopesOrTransform: (_h, p) => Object.assign(p, claims) });

// ---------- 2. agent + mock AgentCore ----------
const python = existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3';
start(python, ['main.py'], { cwd: path.join(ROOT, 'packages/agent'), env: { ...process.env, PORT: String(P.agent), ECHO_STREAM_DELAY: '0' } });
const core = createMockAgentCore({
  agentUrl: `http://localhost:${P.agent}`,
  log: (m) => process.env.E2E_VERBOSE && console.log('[mock-agentcore]', m),
  runtimes: {
    // Phase 1 shape: Cognito -> allowedClients (access token has client_id, no aud)
    [ARN_COGNITO]: { discoveryUrl: `${ISSUER}/.well-known/openid-configuration`, allowedClients: [WEB_CLIENT_ID] },
    // Phase 2 shape: Entra v2 -> allowedAudience = app id
    [ARN_ENTRA]: { discoveryUrl: `${ISSUER}/.well-known/openid-configuration`, allowedAudience: [ENTRA_APP_ID] },
  },
});
await new Promise((r) => core.listen(P.core, 'localhost', r));
await waitFor(`http://localhost:${P.agent}/ping`);

try {
  // ---------- 3. Runtime-level auth tests (direct calls, like curl in the AWS docs) ----------
  const cog = (extra = {}) => mint(idp, { sub: 'user-123', username: 'xin.test', client_id: WEB_CLIENT_ID, token_use: 'access', scope: 'openid email profile', ...extra });

  let r = await invoke(ARN_COGNITO, null);
  record('[runtime/cognito] no token -> 401 + WWW-Authenticate', r.status === 401 && /resource_metadata=/.test(r.headers.get('www-authenticate') ?? ''), `status=${r.status}`);

  r = await invoke(ARN_COGNITO, await cog());
  let evs = r.status === 200 ? parseSse(r.text) : [];
  let echo = evs.filter((e) => e.type === 'chunk').map((e) => e.text).join('');
  let ident = evs.find((e) => e.type === 'identity');
  record('[runtime/cognito] valid token -> 200 echo', r.status === 200 && echo === 'echo: hello agentcore', `status=${r.status} echo="${echo}"`);
  record('[runtime/cognito] agent sees user claims (sub, client_id) + session id',
    ident?.claims?.sub === 'user-123' && ident?.claims?.client_id === WEB_CLIENT_ID && ident?.session_id === SID, JSON.stringify(ident?.claims));

  r = await invoke(ARN_COGNITO, await cog({ client_id: 'some-other-app-client' }));
  record('[runtime/cognito] wrong client_id -> 401', r.status === 401, `status=${r.status} ${r.text}`);

  r = await invoke(ARN_COGNITO, await mint(idp, { sub: 'user-123', client_id: WEB_CLIENT_ID, token_use: 'access' }, -120));
  record('[runtime/cognito] expired token -> 401', r.status === 401, `status=${r.status} ${r.text}`);

  r = await invoke(ARN_COGNITO, await mint(foreign, { sub: 'evil', client_id: WEB_CLIENT_ID }));
  record('[runtime/cognito] token from another issuer/key (right client_id) -> 401', r.status === 401, `status=${r.status} ${r.text}`);

  const good = await cog();
  const [h, p, s] = good.split('.');
  const tampered = JSON.parse(Buffer.from(p, 'base64url').toString()); tampered.sub = 'admin';
  r = await invoke(ARN_COGNITO, `${h}.${Buffer.from(JSON.stringify(tampered)).toString('base64url')}.${s}`);
  record('[runtime/cognito] tampered payload (bad signature) -> 401', r.status === 401, `status=${r.status} ${r.text}`);

  const ent = (aud) => mint(idp, { aud, oid: 'oid-456', tid: 'tid-789', preferred_username: 'xin@contoso.onmicrosoft.com', azp: ENTRA_APP_ID, scp: 'access_as_user', ver: '2.0' });
  r = await invoke(ARN_ENTRA, await ent(ENTRA_APP_ID));
  evs = r.status === 200 ? parseSse(r.text) : []; ident = evs.find((e) => e.type === 'identity');
  record('[runtime/entra-v2] aud = app id -> 200, agent sees oid/tid/upn', r.status === 200 && ident?.claims?.oid === 'oid-456' && ident?.user === 'xin@contoso.onmicrosoft.com', JSON.stringify(ident?.claims));

  r = await invoke(ARN_ENTRA, await ent('00000003-0000-0000-c000-000000000000')); // Microsoft Graph audience
  record('[runtime/entra-v2] Graph token (aud=Graph) -> 401', r.status === 401, `status=${r.status} ${r.text}`);

  r = await invoke(ARN_ENTRA, await ent(`api://${ENTRA_APP_ID}`)); // v1-style aud
  record('[runtime/entra-v2] v1-style aud api://<appId> -> 401 (token version mismatch)', r.status === 401, `status=${r.status} ${r.text}`);

  r = await invoke(ARN_ENTRA, await cog());
  record('[runtime/entra-v2] Cognito-style token (no aud) -> 401', r.status === 401, `status=${r.status}`);

  r = await invoke(ARN_COGNITO, await cog(), 'hi', 'too-short');
  record('[runtime] session id < 33 chars -> 400', r.status === 400, `status=${r.status}`);

  // ---------- 4. Full browser-like flow through the REAL Next.js + Auth.js app ----------
  const authSecret = randomBytes(32).toString('base64');
  start(process.execPath, [path.join(ROOT, 'apps/web/node_modules/next/dist/bin/next'), 'start', '-p', String(P.web)], {
    cwd: path.join(ROOT, 'apps/web'),
    env: {
      ...process.env, NODE_ENV: 'production', AUTH_SECRET: authSecret, AUTH_URL: WEB, AUTH_PROVIDER: 'mock',
      MOCK_OIDC_ISSUER: ISSUER, MOCK_OIDC_CLIENT_ID: WEB_CLIENT_ID, MOCK_OIDC_CLIENT_SECRET: 'mock-secret',
      AGENTCORE_ENDPOINT: CORE, AGENTCORE_RUNTIME_ARN_MOCK: ARN_COGNITO,
    },
  });
  await waitFor(`${WEB}/api/auth/providers`);

  const jar = new Map();
  const setCookies = [];
  const keep = (res) => { for (const c of res.headers.getSetCookie()) { setCookies.push(c); const [kv] = c.split(';'); const i = kv.indexOf('='); const v = kv.slice(i + 1); if (v) jar.set(kv.slice(0, i), v); else jar.delete(kv.slice(0, i)); } };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const get = async (url) => { const res = await fetch(url, { redirect: 'manual', headers: url.startsWith(WEB) ? { cookie: cookie() } : {} }); if (url.startsWith(WEB)) keep(res); return res; };

  r = await fetch(`${WEB}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'hi' }) });
  record('[web] /api/chat without session -> 401 (AgentCore not called)', r.status === 401, `status=${r.status}`);

  const csrfRes = await get(`${WEB}/api/auth/csrf`);
  const { csrfToken } = await csrfRes.json();
  let res = await fetch(`${WEB}/api/auth/signin/mock`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: cookie() },
    body: new URLSearchParams({ csrfToken, callbackUrl: `${WEB}/` }),
  });
  keep(res);
  let loc = res.headers.get('location') ?? '';
  const toIdp = loc.startsWith(`${ISSUER}/authorize`) && /code_challenge=/.test(loc);
  res = await get(loc); // mock IdP auto-approves and redirects back with ?code
  loc = res.headers.get('location') ?? '';
  res = await get(loc); // Auth.js callback: code -> tokens, sets encrypted session cookie
  const sessionCookie = setCookies.find((c) => c.startsWith('authjs.session-token='));
  record('[web] Auth.js login via OIDC auth-code + PKCE sets session cookie',
    toIdp && res.status === 302 && !!sessionCookie, `redirect-to-idp=${toIdp} callback=${res.status}`);
  record('[web] session cookie is HttpOnly + SameSite=Lax', /HttpOnly/i.test(sessionCookie ?? '') && /SameSite=Lax/i.test(sessionCookie ?? ''), sessionCookie?.split(';').slice(1).join(';').trim());

  const sess = await (await get(`${WEB}/api/auth/session`)).text();
  record('[web] /api/auth/session (browser-readable) contains NO access token', sess.includes('xin.test@example.com') && !/eyJ|accessToken|refreshToken/.test(sess), sess);

  res = await fetch(`${WEB}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: cookie() }, body: JSON.stringify({ prompt: 'hello from next.js' }) });
  const body = await res.text();
  evs = res.status === 200 ? parseSse(body) : []; echo = evs.filter((e) => e.type === 'chunk').map((e) => e.text).join(''); ident = evs.find((e) => e.type === 'identity');
  record('[web] signed-in /api/chat -> streamed echo via mock AgentCore', res.status === 200 && echo === 'echo: hello from next.js' && /event-stream/.test(res.headers.get('content-type') ?? ''), `status=${res.status} echo="${echo}"`);
  record('[web] agent received the user identity from the session access token',
    ident?.claims?.sub === 'johndoe' && ident?.claims?.client_id === WEB_CLIENT_ID && ident?.claims?.token_use === 'access', JSON.stringify(ident?.claims));
} catch (e) {
  record('unexpected error', false, String(e?.stack ?? e));
} finally {
  for (const p of procs) p.kill('SIGTERM');
  core.close(); await idp.stop(); await foreign.stop();
}

const passed = results.filter((x) => x.pass).length;
mkdirSync(path.join(ROOT, 'tools/local-test/results'), { recursive: true });
const stamp = new Date().toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour12: false }) + ' AEDT';
writeFileSync(path.join(ROOT, 'tools/local-test/results/e2e-results.json'), JSON.stringify({ stamp, passed, total: results.length, results }, null, 2));
writeFileSync(path.join(ROOT, 'tools/local-test/results/e2e-results.md'),
  `# Local E2E results (${stamp})\n\n${passed}/${results.length} passed\n\n| # | Result | Case | Detail |\n|---|---|---|---|\n` +
  results.map((x, i) => `| ${i + 1} | ${x.pass ? '✅' : '❌'} | ${x.name} | ${String(x.detail ?? '').replace(/\|/g, '\\|').slice(0, 300)} |`).join('\n') + '\n');
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
