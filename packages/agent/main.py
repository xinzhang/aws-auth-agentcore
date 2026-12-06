"""Echo agent for the AgentCore inbound-OAuth PoC.

Implements the AgentCore Runtime HTTP protocol contract directly with the
Python standard library (no third-party deps => the direct-code-deploy ZIP
needs no ARM64 wheels and no Docker):

  GET  /ping         -> {"status": "Healthy"}
  POST /invocations  -> Server-Sent Events stream:
        data: {"type": "chunk", "text": "..."}       (echo, word by word)
        data: {"type": "identity", "claims": {...}}  (who called us)
        data: {"type": "done"}

Identity: the runtime is configured with a customJWTAuthorizer, so AgentCore
has ALREADY validated the bearer token (signature, iss, exp, client_id/aud)
before the request reaches this code. We allow-list the `Authorization`
header (RequestHeaderConfiguration) so the agent can read the claims. The
agent only *decodes* the payload; it never treats an unauthenticated
request as proof of identity (local runs without a token show "anonymous").
"""
from __future__ import annotations

import base64
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Claims we surface back to the caller to prove identity propagation.
# Cognito access token: sub, username, client_id, token_use, scope, iss
# Entra v2 access token: oid, tid, preferred_username / upn, name, azp, aud, scp, iss
IDENTITY_CLAIMS = (
    "sub", "oid", "tid", "username", "cognito:username", "preferred_username",
    "upn", "email", "name", "client_id", "azp", "aud", "scope", "scp",
    "token_use", "iss", "ver", "exp",
)

STREAM_DELAY_SECONDS = float(os.environ.get("ECHO_STREAM_DELAY", "0.05"))


def decode_jwt_claims(authorization: str | None) -> dict | None:
    """Return the JWT payload from an `Authorization: Bearer <jwt>` header.

    No signature verification here on purpose: AgentCore's JWT authorizer did
    that already. Returns None when the header is absent or not a JWT.
    """
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    segments = parts[1].strip().split(".")
    if len(segments) != 3:
        return None
    payload = segments[1] + "=" * (-len(segments[1]) % 4)
    try:
        return json.loads(base64.urlsafe_b64decode(payload.encode()))
    except (ValueError, json.JSONDecodeError):
        return None


def identity_summary(claims: dict | None) -> dict:
    if not claims:
        return {"authenticated": False, "user": "anonymous"}
    picked = {k: claims[k] for k in IDENTITY_CLAIMS if k in claims}
    user = (
        claims.get("preferred_username") or claims.get("upn") or claims.get("email")
        or claims.get("username") or claims.get("cognito:username")
        or claims.get("oid") or claims.get("sub") or "unknown"
    )
    return {"authenticated": True, "user": user, "claims": picked}


def build_events(prompt: str, claims: dict | None):
    """Yield the SSE event dicts for one invocation (pure, unit-testable)."""
    text = f"echo: {prompt}"
    words = text.split(" ")
    for i, w in enumerate(words):
        yield {"type": "chunk", "text": w + (" " if i < len(words) - 1 else "")}
    yield {"type": "identity", **identity_summary(claims)}
    yield {"type": "done"}


class Handler(BaseHTTPRequestHandler):
    server_version = "EchoAgent/1.0"

    def log_message(self, fmt, *args):  # keep CloudWatch logs short
        sys.stderr.write("%s %s\n" % (self.command, fmt % args))

    def _json(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?")[0] == "/ping":
            self._json(200, {"status": "Healthy", "time_of_last_update": int(time.time())})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path.split("?")[0] != "/invocations":
            self._json(404, {"error": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._json(400, {"error": "body must be JSON"})
            return
        prompt = str(body.get("prompt", "")) if isinstance(body, dict) else ""
        if not prompt:
            self._json(400, {"error": "missing 'prompt'"})
            return
        claims = decode_jwt_claims(self.headers.get("Authorization"))
        session_id = self.headers.get("X-Amzn-Bedrock-AgentCore-Runtime-Session-Id")

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        for ev in build_events(prompt, claims):
            if ev["type"] == "identity" and session_id:
                ev["session_id"] = session_id
            self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
            self.wfile.flush()
            if ev["type"] == "chunk":
                time.sleep(STREAM_DELAY_SECONDS)


def main() -> None:
    port = int(os.environ.get("PORT", "8080"))
    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    sys.stderr.write(f"echo agent listening on :{port}\n")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
