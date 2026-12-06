#!/usr/bin/env bash
# Back-compat wrapper. Prefer ./scripts/test-all.sh from the repo root.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec "$ROOT/scripts/test-all.sh"
