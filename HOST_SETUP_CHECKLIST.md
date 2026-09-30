# HTML Hub Host Setup Checklist

Host OS: Pop!_OS / Ubuntu-based Linux
Goal: host HTML Hub locally in Docker, pull updates from personal GitHub, expose later through tunnel/Tailscale.

## Decisions

- App runs on the host machine in Docker.
- Database starts as SQLite on a host-mounted volume.
- Uploaded slide files live on host disk, not inside the DB.
- Categories are code-managed through `categories.json`.
- Login is gated by `users.json` on the host. Operator writes the user list with Argon2id hashes; server upserts rows on every start. No public registration.
- Public internet access will be added through Cloudflare Tunnel or Tailscale later.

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

- [ ] Open locally from host/LAN.

```text
http://localhost:4173
```

If accessing from another device on LAN:

```text
http://<host-lan-ip>:4173
```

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

## Public tunnel later

### Cloudflare Tunnel quick test

- [ ] Install `cloudflared`.
- [ ] Run temporary tunnel to app port.

```bash
cloudflared tunnel --url http://localhost:4173
```

- [ ] Use printed public URL for testing.

### Cloudflare Tunnel with custom hostname

- [ ] Add `doanvuquangphu.dpdns.org` or the supported DNS zone to Cloudflare.
- [ ] Create a named tunnel in Cloudflare Zero Trust.
- [ ] Map public hostname:

```text
html-hub.doanvuquangphu.dpdns.org -> http://localhost:4173
```

- [ ] Install the tunnel as a system service on the host.
- [ ] Confirm the domain opens the same app as `http://localhost:4173`.


Auth config values:

- For local/LAN HTTP: keep `AUTH_COOKIE_SECURE=false` and `SESSION_TTL_DAYS=30`.
- For a public HTTPS-only hostname through Cloudflare Tunnel: set `AUTH_COOKIE_SECURE=true` after confirming users access the app through `https://...`; if users also use `http://localhost:4173`, keep it false or local HTTP login will not persist the cookie.
- No password-encryption key is required because passwords are not reversibly encrypted; Argon2id hashes include their own random salts.


## User management

User accounts are managed by editing `users.json` in the repo root (bind-mounted into the container as `/app/users.json:ro`). Server reads it on every start and upserts rows by name (case-insensitive).

```bash
# 1. Generate the Argon2id hash for a password
HASH=$(bun scripts/hash-password.js 'correct horse')

# 2. Edit users.json on the host
cat > users.json <<EOF
[
  { "name": "Phu", "passwordHash": "$HASH" },
  { "name": "Alex", "passwordHash": "$(bun scripts/hash-password.js 'another pass')" }
]
EOF

# 3. Restart the container
docker compose restart app
```

Names must be one word (no whitespace). To rotate a password, replace the `passwordHash` value and restart. To remove a user, delete the entry and restart (existing sessions remain valid until expiry; the operator can `docker compose restart app` after invalidating sessions by deleting the row directly, or just wait 30 days).

`users.json` is gitignored. `users.example.json` is the schema template checked into the repo.


### Tailscale later

- [ ] Install Tailscale on host.
- [ ] Join your tailnet.
- [ ] Restrict access to tailnet users.
- [ ] Optionally use Tailscale Serve/Funnel.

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
- [ ] Category list comes from committed config.
- [ ] Password login creates/reuses a user row and sets the `html_hub_session` cookie.
- [ ] Unauthenticated requests to `/api/slides` return 401.

## Notes for implementation

- Prefer boring Docker Compose over Kubernetes/systemd for v0.
- Do not store uploaded files inside the container filesystem.
- Do not store slide binary content inside SQLite.
- Keep category creation code-only for now.
- Skip PPTX conversion until PDF/ZIP upload works end-to-end.
