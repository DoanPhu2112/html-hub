#!/usr/bin/env bash
# Local dev: hub (bun, dev auth bypass) + the real Penpot stack from docker-compose.yml (gate included),
# all over plain http on localhost. The production env file is never read or written: settings live in .localdev/dev-settings.
#
#   bash deploy/local/dev.sh          # start Penpot (first run: bootstrap), then run the hub in the foreground
#   bash deploy/local/dev.sh down     # stop the local Penpot stack (data in .localdev/penpot-data is kept)
#   bash deploy/local/dev.sh reset    # stop it and delete .localdev (all local designs, users, Penpot data)
#
# Differences from production (see deploy/local/README.md): no Cloudflare Access (AUTH_DEV_EMAIL bypass),
# Penpot sign-in with a password instead of OIDC, http instead of https, AI edit off until you paste CLAUDE_CODE_OAUTH_TOKEN into .localdev/dev-settings.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

DEV_DIR="$ROOT/.localdev"
ENV_FILE="$DEV_DIR/dev-settings"
PROJECT="html-hub-local"
compose() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" --profile penpot "$@"; }

case "${1:-up}" in
  down)
    [[ -f "$ENV_FILE" ]] && compose down
    exit 0 ;;
  reset)
    [[ -f "$ENV_FILE" ]] && compose down
    # Postgres files belong to the container's user: delete them from a container.
    [[ -d "$DEV_DIR" ]] && docker run --rm -v "$DEV_DIR:/d" alpine sh -c 'rm -rf /d/* /d/.[!.]*'
    rmdir "$DEV_DIR" 2>/dev/null || true
    echo "[local] .localdev removed"
    exit 0 ;;
  up) ;;
  *) echo "usage: $0 [up|down|reset]" >&2; exit 2 ;;
esac

mkdir -p "$DEV_DIR/data" "$DEV_DIR/uploads" "$DEV_DIR/penpot-data"

env_get() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() {
  python3 - "$ENV_FILE" "$1" "$2" <<'PY'
import sys
path, key, val = sys.argv[1:4]
lines = open(path, encoding="utf-8").read().splitlines()
lines = [l for l in lines if not l.startswith(key + "=")] + [f"{key}={val}"]
open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
PY
}

if [[ ! -f "$ENV_FILE" ]]; then
  gen() { python3 -c "import secrets; print(secrets.token_urlsafe($1))"; }
  cat > "$ENV_FILE" <<EOF
# Local dev only (deploy/local/dev.sh). Not used in production.
# --- docker compose (Penpot stack) ---
APP_HOST=localhost
# Unused locally (the hub service is not started by compose), but compose checks them for every service.
FILES_HOST=files.localhost
CF_ACCESS_TEAM_DOMAIN=unused.cloudflareaccess.com
CF_ACCESS_AUD=unused
APP_ORIGIN=http://localhost:4173
PENPOT_HOST=localhost
PENPOT_PUBLIC_URI=http://localhost:9001
PENPOT_HOST_PORT=9001
PENPOT_DATA_DIR=./.localdev/penpot-data
PENPOT_SECRET_KEY=$(gen 64)
PENPOT_DB_PASSWORD=$(gen 24)
# Password sign-in instead of Cloudflare OIDC; session cookie without Secure because this is http.
PENPOT_EXTRA_FLAGS=enable-login-with-password enable-prepl-server disable-secure-session-cookies
# --- hub (bun) ---
PORT=4173
DATA_DIR=./.localdev/data
UPLOAD_DIR=./.localdev/uploads
USERS_FILE=./.localdev/users.json
AUTH_DEV_EMAIL=dev@example.com
PENPOT_INTERNAL_URI=http://127.0.0.1:9001
# --- AI edit (paste your token after the first run, then restart; never commit it) ---
AI_ALLOWED_EMAILS=dev@example.com
CLAUDE_CODE_OAUTH_TOKEN=
# Filled in by the first run:
PENPOT_TEAM_ID=
PENPOT_ACCESS_TOKEN=
EOF
  chmod 600 "$ENV_FILE"
  echo "[local] created $ENV_FILE"
fi

DEV_EMAIL="$(env_get AUTH_DEV_EMAIL)"
# Older dev-settings files: add the AI vars once, without touching a token the user already pasted.
if ! grep -q '^AI_ALLOWED_EMAILS=' "$ENV_FILE"; then env_set AI_ALLOWED_EMAILS "$DEV_EMAIL"; fi
if ! grep -q '^CLAUDE_CODE_OAUTH_TOKEN=' "$ENV_FILE"; then env_set CLAUDE_CODE_OAUTH_TOKEN ""; fi
if [[ ! -f "$DEV_DIR/users.json" ]]; then
  printf '[\n  { "name": "Dev User", "emails": ["%s"] }\n]\n' "$DEV_EMAIL" > "$DEV_DIR/users.json"
  echo "[local] created $DEV_DIR/users.json ($DEV_EMAIL)"
fi

echo "[local] starting Penpot (first run pulls ~6.5 GB of images)..."
compose up -d penpot-gate

echo -n "[local] waiting for Penpot"
for _ in $(seq 1 90); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    http://127.0.0.1:9001/api/rpc/command/get-profile -d '{}' || true)"
  [[ "$code" == "200" ]] && break
  echo -n "."; sleep 2
done
echo
[[ "$code" == "200" ]] || { echo "ERROR: Penpot not ready. Check: docker compose -p $PROJECT logs --tail=50 penpot-backend" >&2; exit 1; }

create_profile() { # name email password
  compose exec -T penpot-backend python3 manage.py create-profile -n "$1" -e "$2" -p "$3" \
    --skip-tutorial --skip-walkthrough > /dev/null
}

if [[ -z "$(env_get PENPOT_TEAM_ID)" || -z "$(env_get PENPOT_ACCESS_TOKEN)" ]]; then
  echo "[local] bootstrapping Penpot: service account, team, access token, dev profile..."
  SVC_EMAIL="penpot-service@html-hub.invalid"
  SVC_PASS="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
  create_profile "HTML Hub Service" "$SVC_EMAIL" "$SVC_PASS"
  CK="$(mktemp)"; trap 'rm -f "$CK"' EXIT
  J=(-sf -H "Content-Type: application/json" -H "Accept: application/json" -X POST)
  curl "${J[@]}" -c "$CK" http://127.0.0.1:9001/api/rpc/command/login-with-password \
    -d "{\"email\":\"$SVC_EMAIL\",\"password\":\"$SVC_PASS\"}" > /dev/null
  TEAM_ID="$(curl "${J[@]}" -b "$CK" http://127.0.0.1:9001/api/rpc/command/create-team -d '{"name":"HTML Hub"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
  TOKEN="$(curl "${J[@]}" -b "$CK" http://127.0.0.1:9001/api/rpc/command/create-access-token -d '{"name":"html-hub"}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')"
  env_set PENPOT_TEAM_ID "$TEAM_ID"
  env_set PENPOT_ACCESS_TOKEN "$TOKEN"

  # The dev user's Penpot account (production: created by the first Cloudflare OIDC sign-in).
  DEV_PASS="$(python3 -c 'import secrets; print(secrets.token_hex(8))')"
  create_profile "Dev User" "$DEV_EMAIL" "$DEV_PASS"
  env_set LOCAL_PENPOT_DEV_PASSWORD "$DEV_PASS"
  echo "[local] Penpot ready: team $TEAM_ID"
fi

if [[ ! -f "$ROOT/public/editor/design.html" ]]; then
  echo "[local] building the editor pages..."
  bun run build:editor
fi

cat <<EOF

[local] Penpot sign-in (once per browser): http://localhost:9001/?screen=auth-login
          email:    $DEV_EMAIL
          password: $(env_get LOCAL_PENPOT_DEV_PASSWORD)
[local] Hub: http://localhost:4173  (use "localhost", not 127.0.0.1: the Penpot cookie must be same-site)

EOF

# Only .localdev/.env: the production .env is never loaded. APP_HOST/FILES_HOST stay empty for the hub
# (single-host dev mode); APP_HOST in the file is only for the compose gate.
APP_HOST= FILES_HOST= NODE_ENV=development \
  exec bun --no-env-file --env-file="$ENV_FILE" --watch src/server.js
