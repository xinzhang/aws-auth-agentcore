#!/usr/bin/env python3
"""Grant the Graph app read on one SharePoint site (Sites.Selected).

The token must be allowed to call POST /sites/{site-id}/permissions.
That is delegated Sites.FullControl.All (a SharePoint admin in Graph Explorer)
or a different application with application permission Sites.FullControl.All.
Do not add Sites.FullControl.All to the app the Gateway uses.

Prefers a token file so the bearer token is not a shell argument:

  GRAPH_ADMIN_TOKEN_FILE=/path/to/token \
  GRAPH_APP_ID='<graph app client id>' \
  SITE_ID='<hostname>,<siteCollectionGuid>,<webGuid>' \
  python3 scripts/grant-site-permission.py

GRAPH_ADMIN_TOKEN is accepted if the file env is unset.
DISPLAY_NAME defaults to agentcore-sharepoint-graph. ROLE defaults to read.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request


def env(name: str) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or None


def admin_token() -> str:
    path = env("GRAPH_ADMIN_TOKEN_FILE")
    if path:
        with open(path, encoding="utf-8") as handle:
            token = handle.read().strip()
        if token.lower().startswith("bearer "):
            token = token[7:].strip()
        if not token:
            raise SystemExit(f"{path} is empty")
        return token
    token = env("GRAPH_ADMIN_TOKEN")
    if not token:
        raise SystemExit("Set GRAPH_ADMIN_TOKEN_FILE or GRAPH_ADMIN_TOKEN")
    if token.lower().startswith("bearer "):
        token = token[7:].strip()
    return token


def main() -> None:
    app_id = env("GRAPH_APP_ID")
    site_id = env("SITE_ID")
    if not app_id or not site_id:
        raise SystemExit("Set GRAPH_APP_ID and SITE_ID")
    role = env("ROLE") or "read"
    if role not in {"read", "write", "manage", "fullcontrol"}:
        raise SystemExit("ROLE must be read, write, manage, or fullcontrol")
    display_name = env("DISPLAY_NAME") or "agentcore-sharepoint-graph"

    url = "https://graph.microsoft.com/v1.0/sites/" + urllib.parse.quote(site_id, safe="") + "/permissions"
    body = {
        "roles": [role],
        "grantedToIdentities": [
            {"application": {"id": app_id, "displayName": display_name}}
        ],
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + admin_token(),
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = response.read().decode("utf-8")
            status = response.status
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:500]
        raise SystemExit(f"Graph HTTP {error.code}: {detail}") from None

    parsed = json.loads(payload) if payload else {}
    print(f"HTTP {status} permission id={parsed.get('id', '')} roles={parsed.get('roles', [role])}")


if __name__ == "__main__":
    main()
