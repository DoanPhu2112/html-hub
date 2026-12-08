# Local dev: hub + Penpot designs

One command runs the hub (bun, `--watch`) and the same Penpot 2.19.5 stack production uses
(`docker-compose.yml`, profile `penpot`, gate included), over plain http on `localhost`:

```bash
bash deploy/local/dev.sh          # start (first run pulls ~6.5 GB of images and bootstraps Penpot)
bash deploy/local/dev.sh down     # stop Penpot (data kept)
bash deploy/local/dev.sh reset    # stop and delete .localdev/ (all local designs, users, Penpot data)
```

Everything local lives in `.localdev/` (gitignored): settings (`dev-settings`), hub data, uploads,
`users.json`, Penpot data. The production `.env`, `data/`, `uploads/` and `penpot-data/` are never touched.
The compose project is `html-hub-local`, so it does not collide with a production stack on the same machine.

## Use it

1. `bash deploy/local/dev.sh`, wait for `HTML Hub listening` and `[designs] Penpot designs enabled`.
2. Sign in to Penpot once: open the `auth-login` URL the script prints, with the email/password it prints
   (also in `.localdev/dev-settings`, `LOCAL_PENPOT_DEV_PASSWORD`).
3. Open `http://localhost:4173` (not `127.0.0.1`: the Penpot cookie only reaches the iframe when hub and
   Penpot are the same site). **New design** → draw → Save version, History, Restore, Download.
4. Close the design tab: after the grace period (`PENPOT_LEAVE_GRACE_MS`) the hub autosaves a version.

## Differences from production

| | Local | Production |
|---|---|---|
| Hub sign-in | `AUTH_DEV_EMAIL` bypass (one user) | Cloudflare Access |
| Penpot sign-in | password (`PENPOT_EXTRA_FLAGS`) | Cloudflare Access OIDC |
| Scheme | http, `disable-secure-session-cookies` | https |
| Hub ↔ Penpot API | via the gate, `http://127.0.0.1:9001` | straight to `penpot-frontend` in the compose network |
| AI edit | off until a token is pasted (see below) | per `.env` |

So local proves the hub ↔ Penpot integration, the gate (dashboard lock, iframe headers, hub-lock.js)
and the design page. It does not prove the Cloudflare parts: OIDC sign-in, the tunnel, the iframe
on two `https` hostnames. Those are checked on the host with `HOST_SETUP_CHECKLIST.md` → "Penpot designs".

## AI edit (optional)

`dev-settings` has `AI_ALLOWED_EMAILS=<AUTH_DEV_EMAIL>` and an empty `CLAUDE_CODE_OAUTH_TOKEN=`. Paste your token
after `CLAUDE_CODE_OAUTH_TOKEN=` in `.localdev/dev-settings` and restart `dev.sh` (re-running `dev.sh` never overwrites
a token that is already there). The file is gitignored; do not commit or share it.

For AI on designs, install the plugin once per Penpot user: in a design, **Plugins** (Ctrl+Alt+P) → install from URL →
`http://localhost:4173/penpot-plugin/manifest.json`. Then open the AI chat on the design page.
`bun scripts/ai-design-samples.js http://localhost:4173 <design-slide-id>` runs the three sample prompts (login screen,
dashboard card, landing hero) through the real CLI and prints rounds, remaining issues and time.
