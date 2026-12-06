import { invokeAgentRuntime, isValidSessionId, newSessionId } from './agentcore';

export interface ChatDeps {
  /** Returns the IdP access token kept in the server-side (encrypted, httpOnly) session, or null. */
  getAccessToken: (req: Request) => Promise<string | null>;
  endpoint: string;
  runtimeArn: string;
  fetchImpl?: typeof fetch;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * POST /api/chat  { prompt, sessionId? }
 * Browser never sees the access token: we read it from the Auth.js session on
 * the server, call AgentCore with it, and pipe the SSE stream back.
 */
export async function handleChat(req: Request, deps: ChatDeps): Promise<Response> {
  const accessToken = await deps.getAccessToken(req);
  if (!accessToken) return json(401, { error: 'not signed in' });

  let body: { prompt?: unknown; sessionId?: unknown };
  try { body = await req.json(); } catch { return json(400, { error: 'body must be JSON' }); }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return json(400, { error: 'prompt is required' });
  if (prompt.length > 4000) return json(413, { error: 'prompt too long' });
  const sessionId = isValidSessionId(body.sessionId) ? body.sessionId : newSessionId();

  let upstream: Response;
  try {
    upstream = await invokeAgentRuntime({
      endpoint: deps.endpoint, runtimeArn: deps.runtimeArn, accessToken, prompt, sessionId,
      fetchImpl: deps.fetchImpl, signal: req.signal,
    });
  } catch (e) {
    return json(502, { error: 'AgentCore unreachable', detail: String(e) });
  }

  if (!upstream.ok) {
    // Surface AgentCore auth errors (401/403) as-is: they are the PoC's main signal.
    const detail = (await upstream.text()).slice(0, 2000);
    return json(upstream.status, {
      error: `AgentCore returned ${upstream.status}`,
      wwwAuthenticate: upstream.headers.get('www-authenticate') ?? undefined,
      detail,
    });
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': upstream.headers.get('content-type') ?? 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Session-Id': sessionId,
    },
  });
}
