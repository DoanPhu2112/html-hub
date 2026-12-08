#!/usr/bin/env bash
# Phase 1 Penpot + Hub bootstrap and local smoke-test script.
# Run from anywhere after filling PENPOT_OIDC_CLIENT_ID / PENPOT_OIDC_CLIENT_SECRET / PENPOT_OIDC_BASE_URI
# in .env and verifying users.json.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

ENV_FILE="$ROOT/.env"
USERS_FILE="$ROOT/users.json"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "ERROR: $ENV_FILE not found. Copy .env.example to .env first." >&2
  exit 1
fi

if [[ -d "$USERS_FILE" ]]; then
  echo "ERROR: $USERS_FILE is a directory (probably created by Docker). Remove it and create a JSON file." >&2
  exit 1
fi

if [[ ! -f "$USERS_FILE" ]]; then
  echo "ERROR: $USERS_FILE not found. Create users.json before starting Docker." >&2
  exit 1
fi

python3 - "$USERS_FILE" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)
if not isinstance(data, list) or not data:
    raise SystemExit("ERROR: users.json must be a non-empty JSON array.")
for entry in data:
    if not isinstance(entry, dict) or not entry.get("name"):
        raise SystemExit(f"ERROR: invalid entry in users.json: {entry!r}")
print(f"[setup] users.json OK ({len(data)} user(s))")
PY

# Helper: read a key from .env (raw value, no eval).
env_get() {
  python3 - "$ENV_FILE" "$1" <<'PY'
import sys
path, key = sys.argv[1], sys.argv[2]
val = ""
with open(path, "r", encoding="utf-8") as f:
    for line in f:
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        if k.strip() == key:
            val = v.strip()
print(val)
PY
}

# Helper: set/replace a key in .env without leaking the value to logs.
env_set() {
  python3 - "$ENV_FILE" "$1" "$2" <<'PY'
import sys
path, key, val = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, "r", encoding="utf-8") as f:
    lines = f.readlines()
found = False
out = []
for line in lines:
    stripped = line.strip()
    if stripped and not stripped.startswith("#") and "=" in stripped and stripped.split("=", 1)[0].strip() == key:
        out.append(f"{key}={val}\n")
        found = True
    else:
        out.append(line)
if not found:
    if out and not out[-1].endswith("\n"):
        out[-1] += "\n"
    out.append(f"{key}={val}\n")
with open(path, "w", encoding="utf-8") as f:
    f.writelines(out)
PY
}

is_placeholder() {
  [[ -z "$1" || "$1" == REPLACE_WITH* || "$1" == *REPLACE_WITH* ]]
}

# 1. Auto-generate PENPOT_SECRET_KEY and PENPOT_DB_PASSWORD if missing/placeholder.
if is_placeholder "$(env_get PENPOT_SECRET_KEY)"; then
  env_set PENPOT_SECRET_KEY "$(python3 -c 'import secrets; print(secrets.token_urlsafe(64))')"
  echo "[setup] generated PENPOT_SECRET_KEY in .env"
fi

if is_placeholder "$(env_get PENPOT_DB_PASSWORD)"; then
  env_set PENPOT_DB_PASSWORD "$(python3 -c 'import secrets; print(secrets.token_urlsafe(24))')"
  echo "[setup] generated PENPOT_DB_PASSWORD in .env"
fi

# 2. Check required user-provided values (Cloudflare OIDC + Penpot host).
missing=()
for var in APP_HOST FILES_HOST CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD PENPOT_HOST PENPOT_OIDC_CLIENT_ID PENPOT_OIDC_CLIENT_SECRET PENPOT_OIDC_BASE_URI; do
  val="$(env_get "$var")"
  if is_placeholder "$val"; then
    missing+=("$var")
  fi
done

if (( ${#missing[@]} > 0 )); then
  echo "ERROR: Please fill these variables in .env first:" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi

chmod 600 "$ENV_FILE"

APP_HOST="$(env_get APP_HOST)"
PENPOT_HOST="$(env_get PENPOT_HOST)"
HOST_PORT="$(env_get HOST_PORT)"
HOST_PORT="${HOST_PORT:-4173}"
PENPOT_HOST_PORT="$(env_get PENPOT_HOST_PORT)"
PENPOT_HOST_PORT="${PENPOT_HOST_PORT:-9001}"

# 3. Prepare data dirs and validate compose file.
mkdir -p "$ROOT/data" "$ROOT/uploads" "$ROOT/penpot-data"
docker compose --profile penpot config > /dev/null
echo "[setup] docker compose config OK"

wait_for_penpot() {
  local max_wait="${1:-120}"
  local elapsed=0
  echo "[setup] waiting for Penpot backend on 127.0.0.1:${PENPOT_HOST_PORT} (up to ${max_wait}s)..."
  while (( elapsed < max_wait )); do
    local code
    code="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' -H 'Accept: application/json' \
      "http://127.0.0.1:${PENPOT_HOST_PORT}/api/rpc/command/get-profile" -d '{}' || true)"
    if [[ "$code" == "200" || "$code" == "401" || "$code" == "403" ]]; then
      echo "[setup] Penpot backend ready (HTTP $code)"
      return 0
    fi
    sleep 3
    elapsed=$((elapsed + 3))
  done
  echo "ERROR: Penpot backend did not become ready within ${max_wait}s. Check: docker compose --profile penpot logs --tail=50 penpot-backend" >&2
  return 1
}

# 4. Start hub + Penpot stack.
docker compose --profile penpot up -d --build
wait_for_penpot 180

# 5. One-off service account, team, and access token if PENPOT_TEAM_ID / PENPOT_ACCESS_TOKEN are empty.
TEAM_ID="$(env_get PENPOT_TEAM_ID)"
ACCESS_TOKEN="$(env_get PENPOT_ACCESS_TOKEN)"

if is_placeholder "$TEAM_ID" || is_placeholder "$ACCESS_TOKEN"; then
  echo "[setup] creating Penpot service account, team and access token..."
  CK_FILE="$(mktemp /tmp/penpot.ck.XXXXXX)"
  ONEOFF_ACTIVE=1
  cleanup_oneoff() {
    rm -f "$CK_FILE"
    if [[ "${ONEOFF_ACTIVE:-0}" == "1" ]]; then
      echo "[setup] restoring penpot-backend to OIDC-only flags..."
      docker compose --profile penpot up -d penpot-backend > /dev/null 2>&1 || true
    fi
  }
  trap cleanup_oneoff EXIT

  PENPOT_EXTRA_FLAGS="enable-prepl-server enable-login-with-password" \
    docker compose --profile penpot up -d penpot-backend
  wait_for_penpot 120

  SVC_EMAIL="penpot-service@html-hub.invalid"
  SVC_PASS="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"

  if ! docker compose --profile penpot exec -T penpot-backend \
    python3 manage.py create-profile -n "HTML Hub Service" -e "$SVC_EMAIL" -p "$SVC_PASS" --skip-tutorial --skip-walkthrough; then
    echo "ERROR: create-profile failed (if $SVC_EMAIL already exists, set PENPOT_TEAM_ID and PENPOT_ACCESS_TOKEN manually or reset ./penpot-data)." >&2
    exit 1
  fi

  curl -sf -c "$CK_FILE" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -X POST "http://127.0.0.1:${PENPOT_HOST_PORT}/api/rpc/command/login-with-password" \
    -d "{\"email\":\"${SVC_EMAIL}\",\"password\":\"${SVC_PASS}\"}" > /dev/null

  TEAM_JSON="$(curl -sf -b "$CK_FILE" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -X POST "http://127.0.0.1:${PENPOT_HOST_PORT}/api/rpc/command/create-team" \
    -d '{"name":"HTML Hub"}')"
  TEAM_ID="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["id"])' <<< "$TEAM_JSON")"

  TOKEN_JSON="$(curl -sf -b "$CK_FILE" \
    -H "Content-Type: application/json" -H "Accept: application/json" \
    -X POST "http://127.0.0.1:${PENPOT_HOST_PORT}/api/rpc/command/create-access-token" \
    -d '{"name":"html-hub"}')"
  ACCESS_TOKEN="$(python3 -c 'import json,sys; print(json.loads(sys.stdin.read())["token"])' <<< "$TOKEN_JSON")"

  env_set PENPOT_TEAM_ID "$TEAM_ID"
  env_set PENPOT_ACCESS_TOKEN "$ACCESS_TOKEN"
  echo "[setup] saved PENPOT_TEAM_ID ($TEAM_ID) and PENPOT_ACCESS_TOKEN into .env"

  # Return penpot-backend to OIDC-only flags and recreate app with the new env.
  ONEOFF_ACTIVE=0
  rm -f "$CK_FILE"
  trap - EXIT
  docker compose --profile penpot up -d penpot-backend
  docker compose --profile penpot up -d app
  wait_for_penpot 120
else
  echo "[setup] PENPOT_TEAM_ID and PENPOT_ACCESS_TOKEN already set, skipping service account creation."
fi

# 6. Local smoke checks (loopback only).
echo "[setup] running local smoke checks..."
VERSION="$(curl -sf "http://127.0.0.1:${PENPOT_HOST_PORT}/version.txt" | tr -d '[:space:]')"
echo "  - Penpot version: $VERSION"

HEALTH="$(curl -sf "http://127.0.0.1:${HOST_PORT}/api/health")"
echo "  - Hub health:     $HEALTH"

DASH_STATUS="$(curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}' "http://127.0.0.1:${PENPOT_HOST_PORT}/?screen=dashboard-recent")"
echo "  - Gate dashboard: $DASH_STATUS (expect 302 -> https://${APP_HOST}/)"

AUTH_HEADERS="$(curl -sI "http://127.0.0.1:${PENPOT_HOST_PORT}/?screen=auth-login")"
echo "$AUTH_HEADERS" | grep -qi "^content-security-policy:.*frame-ancestors.*https://${APP_HOST}" \
  && echo "  - Gate CSP:       OK (frame-ancestors https://${APP_HOST})" \
  || echo "  - Gate CSP:       WARNING - missing expected frame-ancestors header"
echo "$AUTH_HEADERS" | grep -qi "^x-frame-options:" \
  && echo "  - Gate XFO:       WARNING - X-Frame-Options still present" \
  || echo "  - Gate XFO:       OK (stripped)"

curl -s "http://127.0.0.1:${PENPOT_HOST_PORT}/?screen=auth-login" | grep -q '/hub-lock.js' \
  && echo "  - Gate hub-lock:  OK (injected)" \
  || echo "  - Gate hub-lock:  WARNING - /hub-lock.js not found in index.html"

curl -s "http://127.0.0.1:${PENPOT_HOST_PORT}/?screen=auth-login" | grep -q '/hub-ai-autoload.js' \
  && echo "  - Gate AI plugin: OK (auto-load injected)" \
  || echo "  - Gate AI plugin: WARNING - /hub-ai-autoload.js not found in index.html (users must install the plugin by hand)"

sleep 2
docker compose logs --tail=30 app | grep -E "\[designs\]" || true

echo ""
echo "[setup] Local setup complete! Next: test OIDC & iframe in your browser:"
echo "  1. https://${PENPOT_HOST}/?screen=dashboard-recent  -> should redirect to https://${APP_HOST}/"
echo "  2. https://${PENPOT_HOST}/?screen=auth-login        -> sign in with Google (first email in users.json)"
echo "  3. https://${APP_HOST}/                             -> New design, draw, Save version, Autosave, Restore, Download"
