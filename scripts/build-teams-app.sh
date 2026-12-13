#!/usr/bin/env bash
# Build the Teams app package from apps/teams-bot/manifest/manifest.json (the template stays untouched).
#   ./scripts/build-teams-app.sh <botAppId> <messagingHostname> [version] [--copilot]
#   e.g. ./scripts/build-teams-app.sh 1111...-1111 abc-def.trycloudflare.com 1.0.1
# - Replaces {{BOT_ID}} and {{MESSAGING_HOSTNAME}}; adds token.botframework.com to validDomains (OAuth card).
# - Strips the untested Copilot fields unless --copilot is given (Phase 4).
# Output: apps/teams-bot/build/agentcore-echo-teams.zip (gitignored).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BOT_ID="${1:?botAppId (GUID)}"; HOST="${2:?messaging hostname, no https://}"
VERSION="1.0.0"; COPILOT=0
for a in "${@:3}"; do
  if [ "$a" = "--copilot" ]; then COPILOT=1; else VERSION="$a"; fi
done
SRC="$ROOT/apps/teams-bot/manifest"; OUT="$ROOT/apps/teams-bot/build"
rm -rf "$OUT/pkg"; mkdir -p "$OUT/pkg"
python3 - "$SRC/manifest.json" "$OUT/pkg/manifest.json" "$BOT_ID" "$HOST" "$VERSION" "$COPILOT" <<'PY'
import json, re, sys
src, dst, bot, host, version, copilot = sys.argv[1:]
guid = r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
if not re.fullmatch(guid, bot):
    sys.exit(f"botAppId must be a GUID, got {bot!r}")
host = re.sub(r'^https?://', '', host).split('/')[0]
if not re.fullmatch(r'[A-Za-z0-9.-]+', host):
    sys.exit(f"bad hostname {host!r}")
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    sys.exit(f"version must look like 1.0.1, got {version!r}")
text = open(src).read().replace('{{BOT_ID}}', bot).replace('{{MESSAGING_HOSTNAME}}', host)
m = json.loads(text)
m['version'] = version
m['validDomains'] = sorted({host, 'token.botframework.com'})
if copilot != '1':
    m.pop('copilotAgents', None)
    for b in m.get('bots', []):
        b['scopes'] = [s for s in b.get('scopes', []) if s != 'copilot']
left = re.findall(r'\{\{[A-Z_]+\}\}', json.dumps(m))
if left:
    sys.exit(f"unreplaced placeholders: {left}")
json.dump(m, open(dst, 'w'), indent=2)
print(f"manifest: id={bot} host={host} version={version} copilot={'yes' if copilot == '1' else 'no'}")
PY
cp "$SRC/color.png" "$SRC/outline.png" "$OUT/pkg/"
rm -f "$OUT/agentcore-echo-teams.zip"
(cd "$OUT/pkg" && zip -q -X "$OUT/agentcore-echo-teams.zip" manifest.json color.png outline.png)
echo "wrote $OUT/agentcore-echo-teams.zip  -> Teams: Apps > Manage your apps > Upload an app > Upload a custom app"
