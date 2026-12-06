# HTML Hub Host Setup Checklist

Host OS: Pop!_OS / Ubuntu-based Linux
Goal: host HTML Hub locally in Docker, pull updates from personal GitHub, expose later through tunnel/Tailscale.

## Decisions

- App runs on the host machine in Docker.
- Database starts as SQLite on a host-mounted volume.
- Uploaded slide files live on host disk, not inside the DB.
- Categories are managed in the UI by any signed-in member and stored in SQLite. `categories.json` only seeds categories the database has never seen.
- Login is Google via Cloudflare Access. The app re-verifies the Access token and only admits emails listed in `users.json`. No passwords.
- Public access is through Cloudflare Tunnel (`cloudflared` on this host). The container listens on `127.0.0.1:4173` only.

## One-time host setup

- [ ] Update system packages.

```bash
sudo apt update && sudo apt upgrade -y
```

- [ ] Install Git.

```bash
sudo apt install -y git ca-certificates curl gnupg
```

- [ ] Install Docker Engine from Docker's official apt repository.

```bash
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg
```

- [ ] Add Docker apt repository.

```bash
. /etc/os-release
UBUNTU_CODENAME="${UBUNTU_CODENAME:-$VERSION_CODENAME}"
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $UBUNTU_CODENAME stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt update
```

- [ ] Install Docker packages.

```bash
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

- [ ] Allow current user to run Docker without sudo.

```bash
sudo usermod -aG docker "$USER"
```

- [ ] Log out and log back in, then verify Docker.

```bash
docker --version
docker compose version
docker run hello-world
```

## App directory setup

- [ ] Create app parent directory.

```bash
mkdir -p ~/apps
cd ~/apps
```

- [ ] Clone your GitHub repo.

```bash
git clone git@github.com:<your-user>/<your-repo>.git html-hub
cd html-hub
```

Alternative HTTPS clone:

```bash
git clone https://github.com/<your-user>/<your-repo>.git html-hub
cd html-hub
```

- [ ] Create persistent host data directories.

```bash
mkdir -p data uploads
```

- [ ] Create `.env` from the template and fill in the Cloudflare Access values (see "Cloudflare Access" below).

```bash
cp .env.example .env
nano .env
```

- [ ] Create `users.json` (see "User management" below).

Expected local layout:

```text
~/apps/html-hub/
├── docker-compose.yml
├── Dockerfile
├── data/
│   └── html-hub.sqlite
└── uploads/
    └── ...uploaded slide files...
```

## First run

- [ ] Pull latest code.

```bash
git pull --ff-only
```

- [ ] Build and start app.

```bash
docker compose up -d --build
```

- [ ] Check container status.

```bash
docker compose ps
```

- [ ] Check logs.

```bash
docker compose logs -f app
```

- [ ] Check health on the host itself (the port is bound to loopback only, so LAN/Tailscale devices cannot reach it directly).

```bash
curl -s http://127.0.0.1:4173/api/health
```

- [ ] Open the app through its public hostname: `https://<APP_HOST>`.

## Upload timeouts

The server keeps idle connections open for `IDLE_TIMEOUT_SECONDS` (default 120, max 255). Bun's own default
of 10 s dropped uploads whose body paused mid-way through Cloudflare/cloudflared or a scanning proxy, leaving
the browser waiting with no response. Uploads are limited to 100 MB (Cloudflare Free plan request limit).

## Drawing editor build

The Excalidraw editor bundle is built inside the Docker image (multi-stage `Dockerfile`, build stage on
`oven/bun:1.4-alpine`). Nothing to do on the host. For local development run `bun install` once, then
`bun run build:editor` (rerun after changing `src/editor/`). Without a build, `/draw/<id>` returns 503.

## Update/redeploy flow

- [ ] SSH or open terminal on host.

```bash
cd ~/apps/html-hub
```

- [ ] Pull latest GitHub changes.

```bash
git pull --ff-only
```

- [ ] Rebuild and restart container.

```bash
docker compose up -d --build
```

- [ ] Confirm logs are clean.

```bash
docker compose logs --tail=100 app
```

## Optional deploy script

- [ ] Create `~/apps/html-hub/deploy.sh`.

```bash
cat > deploy.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
git pull --ff-only
docker compose up -d --build
docker compose ps
EOF
chmod +x deploy.sh
```

- [ ] Run future deploys with:

```bash
~/apps/html-hub/deploy.sh
```

## Cloudflare Tunnel (two hostnames)

The tunnel `html-hub fedora` is **remotely managed** (ingress lives in the Cloudflare dashboard, not in a local
`config.yml`). `cloudflared` runs on this host. Both hostnames go to the same container on `localhost:4173`;
the app routes by `Host` header. Keep the files hostname one level under the zone (e.g. `html-hub-files.<zone>`,
not `files.html-hub.<zone>`) so Cloudflare's free Universal SSL certificate covers it.

- [ ] Zero Trust → Networks → Tunnels → `html-hub fedora` → Public hostnames. Both must exist:

```text
html-hub.doanvuquangphu.dpdns.org        -> http://localhost:4173
html-hub-files.doanvuquangphu.dpdns.org  -> http://localhost:4173
```

- [ ] DNS: both names are proxied CNAMEs to `<tunnel-id>.cfargotunnel.com` (the dashboard creates them when you add a public hostname).
- [ ] Live drawing editing uses a WebSocket on the app hostname: Cloudflare dashboard → the zone → Network →
  **WebSockets** must be on (it is by default). The tunnel needs no change. Check after deploy: open a drawing in two
  browsers, draw in one, and it shows up in the other within a second; the top bar says "Live".

## Cloudflare Access (Google login)

Do this **before** deploying the Access-enabled version; the app refuses all requests without an Access token.

- [ ] Google Cloud Console → APIs & Services → Credentials → Create OAuth client ID (Web application).
  - Authorized redirect URI: `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`
- [ ] Zero Trust → Settings → Authentication → Login methods → Add Google, paste client ID/secret, Test.
- [ ] Zero Trust → Access → Applications → Add → Self-hosted:
  - Public hostnames: `html-hub.doanvuquangphu.dpdns.org` **and** `html-hub-files.doanvuquangphu.dpdns.org`.
  - Login methods: Google only; enable Instant Auth.
  - Policy: Action **Allow**, Include → **Emails** → the same addresses as in `users.json`.
- [ ] Copy into `.env`:
  - `CF_ACCESS_TEAM_DOMAIN=https://<team>.cloudflareaccess.com`
  - `CF_ACCESS_AUD=<Application Audience (AUD) Tag>` (comma-separate if you use one Access app per hostname)
- [ ] After deploy, verify from outside:
  - `https://html-hub.<zone>` redirects to Google, then shows the hub.
  - A Google account not on the list is blocked by Access (or sees "No access" if Access allows it but `users.json` does not).
  - Opening a slide goes to `https://html-hub-files.<zone>/<slideId>`.

Never set `AUTH_DEV_EMAIL` on the server. The container runs with `NODE_ENV=production`, so the server refuses to start if it is set.

## User management

`users.json` in the repo root (gitignored, bind-mounted read-only as `/app/users.json`) is the app-side access list.
The server reads it on every start.

```json
[
  { "name": "Phu Doan", "emails": ["phu@example.com", "phu@work.example.com"] },
  { "name": "Alex", "emails": ["alex@example.com"] }
]
```

- Keep `name` identical to existing names: slides are linked to their owner by name.
- Every address in `emails` signs in as the same user (e.g. personal Gmail + work account).
- An entry without emails can own slides but cannot sign in.
- Every address must also be allowed by the Cloudflare Access policy.
- Removing an entry deactivates the user on restart (their slides stay).
- Old `passwordHash` fields are ignored and can be deleted.
- Keep the Access policy email list and `users.json` in sync: Access blocks at the edge, the app enforces the list again.

```bash
nano users.json
docker compose restart app
```

## Backup checklist

- [ ] Stop app before manual backup, or use SQLite backup command later.

```bash
cd ~/apps/html-hub
docker compose stop app
```

- [ ] Backup DB and uploads.

```bash
tar -czf html-hub-backup-$(date +%Y%m%d).tar.gz data uploads
```

- [ ] Restart app.

```bash
docker compose up -d
```

- [ ] Copy backup to external disk, NAS, cloud drive, or S3.

## Operational checks

- [ ] App starts after reboot.
- [ ] `data/` persists after container rebuild.
- [ ] `uploads/` persists after container rebuild.
- [ ] Uploading a slide creates a DB row.
- [ ] Uploading a slide creates a file under `uploads/`.
- [ ] Categories created/renamed/deleted in the UI survive a container restart.
- [ ] Google sign-in through Access reaches the hub; an unlisted email is refused.
- [ ] `curl -s -H 'host: html-hub.doanvuquangphu.dpdns.org' http://127.0.0.1:4173/api/slides` returns 401 (no Access token).
- [ ] Port 4173 is not reachable from another machine (`curl http://<server-ip>:4173` fails).

## Notes for implementation

- Prefer boring Docker Compose over Kubernetes/systemd for v0.
- Do not store uploaded files inside the container filesystem.
- Do not store slide binary content inside SQLite.
- Skip PPTX conversion until PDF/ZIP upload works end-to-end.
