import base64, json, threading, urllib.request, urllib.error
from http.server import ThreadingHTTPServer
import pytest
import main


def make_jwt(payload: dict) -> str:
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()
    return f"{enc({'alg': 'RS256'})}.{enc(payload)}.sig"


def test_decode_jwt_claims_valid():
    tok = make_jwt({"sub": "abc", "client_id": "cid"})
    assert main.decode_jwt_claims(f"Bearer {tok}") == {"sub": "abc", "client_id": "cid"}


@pytest.mark.parametrize("hdr", [None, "", "Basic xyz", "Bearer notajwt", "Bearer a.!!!.c"])
def test_decode_jwt_claims_invalid(hdr):
    assert main.decode_jwt_claims(hdr) is None


def test_build_events_echo_and_identity_cognito():
    evs = list(main.build_events("hello world", {"sub": "u1", "username": "xin", "client_id": "c1", "secret": "x"}))
    text = "".join(e["text"] for e in evs if e["type"] == "chunk")
    assert text == "echo: hello world"
    ident = next(e for e in evs if e["type"] == "identity")
    assert ident["authenticated"] is True and ident["user"] == "xin"
    assert ident["claims"] == {"sub": "u1", "username": "xin", "client_id": "c1"}  # non-identity claims dropped
    assert evs[-1] == {"type": "done"}


def test_build_events_entra_prefers_upn_style():
    evs = list(main.build_events("hi", {"oid": "o1", "tid": "t1", "preferred_username": "xin@contoso.onmicrosoft.com"}))
    ident = next(e for e in evs if e["type"] == "identity")
    assert ident["user"] == "xin@contoso.onmicrosoft.com" and ident["claims"]["oid"] == "o1"


def test_build_events_anonymous():
    ident = next(e for e in main.build_events("hi", None) if e["type"] == "identity")
    assert ident == {"type": "identity", "authenticated": False, "user": "anonymous"}


@pytest.fixture(scope="module")
def server():
    main.STREAM_DELAY_SECONDS = 0
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), main.Handler)
    t = threading.Thread(target=httpd.serve_forever, daemon=True); t.start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


def test_http_ping(server):
    with urllib.request.urlopen(server + "/ping") as r:
        assert r.status == 200 and json.load(r)["status"] == "Healthy"


def test_http_invocations_streams_sse(server):
    tok = make_jwt({"sub": "u1", "client_id": "c1"})
    req = urllib.request.Request(server + "/invocations", data=json.dumps({"prompt": "ping pong"}).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {tok}",
                 "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id": "s" * 40}, method="POST")
    with urllib.request.urlopen(req) as r:
        assert r.headers["Content-Type"] == "text/event-stream"
        events = [json.loads(l[6:]) for l in r.read().decode().splitlines() if l.startswith("data: ")]
    assert "".join(e.get("text", "") for e in events) == "echo: ping pong"
    ident = next(e for e in events if e["type"] == "identity")
    assert ident["claims"]["sub"] == "u1" and ident["session_id"] == "s" * 40


def test_http_invocations_missing_prompt(server):
    req = urllib.request.Request(server + "/invocations", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(req)
    assert e.value.code == 400
