# Checklist & Hướng dẫn Deploy Penpot MCP (Phase 1–4) lên Production

Tài liệu này mô tả đầy đủ các bước cần thực hiện để deploy bản nâng cấp **HTML Hub Remote Penpot MCP (65 tools — Phase 1–4)** từ branch `AI-Integration` lên môi trường production (Docker Compose + Penpot 2.19.5 + Cloudflare Tunnel / Cloudflare Access).

---

## 1. Tổng quan những gì thay đổi so với bản production hiện tại

| Thành phần | Thay đổi chính | Tác động khi deploy |
|---|---|---|
| **HTML Hub App (`app` container)** | Thêm MCP Protocol v2 (65 tools), Operation Store + Idempotency, Design System Store, Audit & Metrics (`/api/mcp/metrics`), Asset deduplication (SHA-256) & SVG sanitization, nâng cấp WebSocket Bridge (`/ws/mcp-bridge`) | Cần rebuild Docker image `app` (`docker compose build app`) và recreate container |
| **Frontend & Penpot Plugin (`public/editor`, `public/penpot-plugin`)** | Build lại tự động trong Stage 1 của `Dockerfile` (`bun scripts/build-editor.js`). `src/penpot-plugin/manifest.json` thêm 2 quyền mới: `library:read` và `library:write` | Tự động đi kèm image `app`; browser của user tự tải bundle mới khi mở lại tab |
| **Hub Home (`public/index.html`)** | Sửa lỗi TDZ ở `mcpHubBridgeStarted`, thêm WebSocket heartbeat & reconnect backoff | Đi kèm image `app`; hỗ trợ `open_design` từ trang chủ Hub |
| **Penpot Gate (`penpot-gate` container)** | Cập nhật `deploy/penpot/hub-ai-autoload.js` (tự động cấp & nâng cấp quyền `library:read`, `library:write` cho plugin ở profile user đang đăng nhập) | **BẮT BUỘC** cập nhật file trên host và recreate/reload `penpot-gate` |
| **SQLite DB (`./data/hub.db`)** | Tự động migrate (idempotent) khi `app` khởi động: thêm 7 bảng `mcp_*` và 4 cột mới trên `slide_versions` / `ai_images` | **BẮT BUỘC** backup `./data` trước khi nâng cấp |
| **Cloudflare Access** | Cần 6 Bypass rule (1 cho `/penpot-plugin/`, 5 cho Machine-to-Machine MCP/OAuth) nếu chưa cấu hình từ bản MCP v1 | Kiểm tra lại ở mục 3 |

---

## 2. Chuẩn bị & Kiểm tra trước khi deploy (Pre-deploy)

### 2.1. Kiểm tra code & merge branch
- [ ] Đảm bảo nhánh deploy chứa đầy đủ các commit đến `d7c250c` trở lên trên `AI-Integration` (gồm Phase 1–2 `8bd74f2`, Phase 3–4 `f15f39c`, và real-Penpot 2.19.5 fixes `d7c250c`).
- [ ] Chạy test xác nhận trên CI hoặc staging trước khi rollout:
  ```bash
  bun run build:editor
  bun test tests/mcp-*.test.js tests/penpot-plugin-shapes.test.js tests/design-bridge.test.js tests/ai-review-design.test.js tests/hub-ai-autoload.test.js
  ```

### 2.2. Backup dữ liệu production (BẮT BUỘC)
Chạy trên server production (thư mục repo, ví dụ `~/apps/html-hub`):
```bash
cd ~/apps/html-hub
BACKUP_TS=$(date +%Y%m%d-%H%M%S)

# Dừng app ngắn để SQLite WAL flush sạch trước khi backup
docker compose stop app

# Backup SQLite DB + uploads (gồm các file .penpot version đã lưu)
tar -czf "html-hub-pre-mcp-upgrade-${BACKUP_TS}.tar.gz" data uploads users.json .env

# (Khuyến nghị) Backup luôn Penpot Postgres & assets nếu có đủ dung lượng đĩa
# docker compose --profile penpot exec -T penpot-postgres pg_dump -U penpot penpot | gzip > "penpot-db-${BACKUP_TS}.sql.gz"
```

---

## 3. Kiểm tra cấu hình Biến môi trường & Docker Compose

### 3.1. Kiểm tra file `.env` trên production
MCP tự động bật khi Penpot designs đang bật (`PENPOT_HOST`, `PENPOT_ACCESS_TOKEN`, `PENPOT_TEAM_ID` đã có trong `.env`).

| Biến môi trường | Mặc định | Ghi chú production |
|---|---|---|
| `APP_HOST` | *(bắt buộc)* | Hostname của HTML Hub, ví dụ `html-hub.example.com` |
| `PENPOT_HOST` | *(bắt buộc)* | Hostname Penpot qua `penpot-gate`, cùng site với `APP_HOST` |
| `PENPOT_PUBLIC_URI` | `https://${PENPOT_HOST}` | URL công khai của Penpot |
| `PENPOT_INTERNAL_URI` | `http://penpot-frontend:8080` | Server-side API trong mạng Docker Compose |
| `PENPOT_ACCESS_TOKEN` | *(bắt buộc)* | Service account token của Penpot |
| `PENPOT_TEAM_ID` | *(bắt buộc)* | Team ID trên Penpot |
| `MCP_ENABLED` | `true` (khi Penpot bật) | Đặt `false` nếu muốn tắt tạm Remote MCP mà vẫn giữ Penpot Designs |
| `MCP_PUBLIC_ORIGIN` | `https://${APP_HOST}` | Chỉ cần set nếu URL công khai MCP khác `https://${APP_HOST}` |

> **Lưu ý về `docker-compose.yml`:** Hiện tại service `app` trong [`docker-compose.yml`](../docker-compose.yml) không khai báo `MCP_ENABLED` và `MCP_PUBLIC_ORIGIN` trong mục `environment:`.
> - Nếu dùng mặc định (`MCP_ENABLED=true`, origin là `https://${APP_HOST}`): **không cần sửa `docker-compose.yml`**.
> - Nếu muốn điều khiển bật/tắt `MCP_ENABLED` hoặc override `MCP_PUBLIC_ORIGIN` từ `.env`, hãy thêm 2 dòng sau vào `services.app.environment` trong `docker-compose.yml`:
>   ```yaml
>   MCP_ENABLED: ${MCP_ENABLED:-true}
>   MCP_PUBLIC_ORIGIN: ${MCP_PUBLIC_ORIGIN:-}
>   ```

---

## 4. Cấu hình Cloudflare Access & Cloudflare Tunnel

> Nếu production **chưa từng bật Remote MCP v1**, bắt buộc kiểm tra và tạo đầy đủ các rule sau trong **Cloudflare Zero Trust → Access → Applications**. Nếu đã bật MCP v1, kiểm tra lại để chắc chắn không thiếu path nào.

### 4.1. Các path PHẢI có policy `Bypass → Everyone` trên `<APP_HOST>`
1. `/penpot-plugin/` — để Penpot tải `manifest.json`, `plugin.js`, `ui.html`, `ui.js` cross-site mà không cần cookie Cloudflare Access.
2. `/mcp` — endpoint Streamable HTTP MCP (server tự xác thực Bearer OAuth 2.1 / PAT; trả `401` nếu thiếu hoặc sai token).
3. `/.well-known/oauth-protected-resource` — RFC 9728 discovery metadata cho Claude / ChatGPT / MCP clients.
4. `/.well-known/oauth-authorization-server` — RFC 8414 OAuth server metadata.
5. `/oauth/register` — Dynamic Client Registration (DCR).
6. `/oauth/token` — OAuth token & refresh token exchange.

### 4.2. Các path PHẢI GIỮ sau Cloudflare Access (KHÔNG Bypass)
- `/oauth/authorize` — màn hình user bấm duyệt cấp quyền OAuth từ Claude/ChatGPT.
- `/ws/mcp-bridge` — WebSocket kết nối từ tab trình duyệt của user đã đăng nhập.
- `/api/mcp/tokens` & `/api/mcp/tokens/:id` — quản lý Personal Access Token (PAT) trong UI.
- `/api/mcp/metrics` — dashboard telemetry & audit logs (chỉ user đã đăng nhập).

### 4.3. Lưu ý về Cloudflare Timeout & WebSockets
- **WebSockets:** Đảm bảo **WebSockets = ON** trong Cloudflare Dashboard → Network cho zone của `<APP_HOST>` và `<PENPOT_HOST>`.
- **Request timeout (~100s trên Cloudflare):** Bản nâng cấp mới đã áp dụng mô hình **adaptive sync-to-async** (`waitMs` mặc định `15s`) cho các lệnh nặng như `apply_design_changes` (300+ shapes) và `export_multiple_boards`, nên request sẽ trả về `{ operationId, status: "RUNNING" }` trước 15 giây thay vì treo quá 100s và bị Cloudflare cắt `524`.

---

## 5. Migration Database (Tự động khi khởi động)

Không cần chạy SQL thủ công. Khi container `app` mới khởi động, server tự động chạy migration idempotent trên `./data/hub.db`:

**Các bảng mới được tạo (`CREATE TABLE IF NOT EXISTS`):**
- `mcp_oauth_clients`, `mcp_oauth_codes`, `mcp_tokens` (OAuth 2.1 + PAT)
- `mcp_operations` (Operation tracking, progress, idempotency keys & temporary ID map)
- `mcp_design_tokens`, `mcp_shared_libraries` (Design System tokens & shared library versioning)
- `mcp_ui_skills` (Built-in overrides & team custom Brand/UI Design Skills)
- `mcp_audit_logs` (Audit trail cho mọi tool call)

**Các cột mới được bổ sung (`ALTER TABLE ... ADD COLUMN` nếu chưa tồn tại):**
- `slides.import_source` (`TEXT`), `slides.import_report` (`TEXT`) — lưu metadata & Conversion Report cho tính năng import Figma (`.fig`) / Penpot (`.penpot`)
- `slide_versions.operation_id` (`TEXT`)
- `slide_versions.is_checkpoint` (`INTEGER DEFAULT 0`)
- `ai_images.sha256` (`TEXT`)
- `ai_images.source_url` (`TEXT`)

---

## 6. Quy trình Deploy từng bước

```bash
cd ~/apps/html-hub

# 1. Kéo code mới nhất (đảm bảo deploy/penpot/hub-ai-autoload.js cũng được cập nhật)
git pull --ff-only

# 2. Build image HTML Hub mới (Stage 1 sẽ tự build public/editor và public/penpot-plugin/plugin.js)
docker compose build app

# 3. Khởi động lại app, penpot-gate VÀ các container Penpot (để áp dụng cờ enable-feature-render-wasm trong docker-compose.yml)
docker compose --profile penpot up -d app penpot-gate penpot-frontend penpot-backend penpot-exporter

# 4. Kiểm tra log khởi động của app & penpot-gate
docker compose logs --tail=50 app
docker compose --profile penpot logs --tail=30 penpot-gate
```

**Dấu hiệu khởi động thành công trong log `app`:**
- `[designs] Penpot designs enabled (<PENPOT_HOST>)`
- `[mcp] Penpot Remote MCP enabled (https://<APP_HOST>/mcp)`
- Không có lỗi SQLite migration hoặc exception khi khởi động.

---

## 7. Xác minh sau Deploy (Post-deploy Smoke Tests)

### 7.1. Kiểm tra qua CLI từ máy trạm / server
Thay `<APP_HOST>` và `<PENPOT_HOST>` bằng domain production thật:

```bash
# 1. /mcp trả 401 kèm WWW-Authenticate header (chứng tỏ Cloudflare Bypass hoạt động & auth đang bảo vệ)
curl -i "https://<APP_HOST>/mcp" | head -n 15

# 2. OAuth metadata trả JSON hợp lệ (200 OK)
curl -sf "https://<APP_HOST>/.well-known/oauth-protected-resource" | jq .
curl -sf "https://<APP_HOST>/.well-known/oauth-authorization-server" | jq .

# 3. Plugin manifest trả 200 OK và CÓ ĐỦ 4 quyền (gồm library:read & library:write)
curl -sf "https://<APP_HOST>/penpot-plugin/manifest.json" | jq .
# Kỳ vọng permissions: ["content:read", "content:write", "library:read", "library:write"]

# 4. Plugin bundle đã được build mới (không 404)
curl -sI "https://<APP_HOST>/penpot-plugin/plugin.js" | head -n 5

# 5. Penpot Gate đang phục vụ bản hub-ai-autoload.js mới (có chứa library:read)
curl -sf "https://<PENPOT_HOST>/hub-ai-autoload.js" | grep -E "library:read|library:write"
```

### 7.2. Kiểm tra trên trình duyệt & MCP Client (End-to-End)
- [ ] **Mở trang chủ Hub (`https://<APP_HOST>/`):** Mở DevTools Console — xác nhận **không** có `ReferenceError: mcpHubBridgeStarted`, WebSocket `/ws/mcp-bridge` kết nối thành công (`101 Switching Protocols`).
- [ ] **Mở 1 design hiện có (`/design/<id>`):**
  - Xác nhận plugin `HTML Hub AI` tự động kết nối mà không cần bấm tay (với user đã từng cài plugin từ bản cũ, `hub-ai-autoload.js` sẽ tự nâng cấp quyền lên `library:read`/`library:write`; nếu Penpot yêu cầu tải lại 1 lần thì reload tab 1 lần duy nhất).
  - Kiểm tra trong Penpot DevTools/Console không có lỗi `"Permission library:read is not granted"`.
- [ ] **Lấy PAT & test MCP tools:** Mở modal **Connect MCP** trên trang design để tạo Personal Access Token (hoặc kết nối OAuth từ Claude/ChatGPT/Cursor):
  1. Gọi `tools/list` → xác nhận đủ **65 tools**.
  2. Gọi `get_connection_status` & `health_check` → `state: "CONNECTED"`, `capabilities` có đầy đủ `components`, `libraryColors`, `libraryTypographies`, `asyncBatch`.
  3. Gọi `open_design` với 1 design bất kỳ → trình duyệt tự mở tab và kết nối.
  4. Gọi `apply_design_changes` với `idempotencyKey` (tạo 1 board + vài shape) rồi gọi lại cùng `idempotencyKey` → xác nhận không tạo layer trùng.
  5. Gọi `export_design_screenshot` → nhận về ảnh PNG base64 thực sự (`type: "image"`).
  6. Gọi `create_checkpoint` → xác nhận tạo version checkpoint thành công.
  7. Gọi `get_mcp_metrics` (hoặc truy cập `https://<APP_HOST>/api/mcp/metrics` trên trình duyệt đã đăng nhập) → thấy số liệu request/latency/audit log.

---

## 8. Những lưu ý đặc thù khi vận hành Production

1. **Nâng cấp quyền plugin cho user cũ:** User từng cài `HTML Hub AI` trước bản nâng cấp chỉ có quyền `content:read`, `content:write`. Bản `hub-ai-autoload.js` mới tự động kiểm tra và cập nhật quyền profile lên `library:read`, `library:write` khi user mở lại một design (có thể tự reload iframe Penpot 1 lần đầu tiên). Nếu user nào bị kẹt cache trình duyệt, chỉ cần Hard Reload (`Ctrl+Shift+R`) tab design.
2. **Popup blocker khi dùng `open_design`:** Nếu AI gọi `open_design` khi user đang ở trang chủ Hub hoặc tab khác, trình duyệt có thể chặn `window.open()` nếu chưa cấp quyền popup cho `https://<APP_HOST>`. Khi bị chặn, tool sẽ trả mã `USER_ACTION_REQUIRED` kèm URL design để mở thủ công; khuyến nghị user bật **Allow pop-ups** cho domain Hub.
3. **Không dùng `penpot-mcp` container của Penpot thay cho HTML Hub MCP:** Container `penpot-mcp` trong `docker-compose.yml` chỉ được giữ lại vì `penpot-frontend:2.19.5` phụ thuộc nó khi start; toàn bộ Remote MCP traffic của user đi qua `https://<APP_HOST>/mcp`.
4. **Hỗ trợ Penpot version:** Toàn bộ cơ chế auto-load và plugin API đã được test thực tế trên **Penpot `2.19.5`**. Nếu sau này nâng cấp tag Penpot, bắt buộc test lại trước bằng `bun scripts/e2e-mcp-real-penpot.js`.
5. **Hiệu năng zoom/pan file lớn (Figma import >10,000 shapes):**
   - `docker-compose.yml` đã bật cờ **`enable-feature-render-wasm`** (WebGL/Skia WASM renderer của Penpot `2.19.5`), giúp zoom/pan mượt gấp 10–30× so với SVG DOM renderer mặc định cho cả các file đã import trước đó. Nhớ recreate `penpot-frontend`, `penpot-backend`, `penpot-exporter` khi deploy.
   - Các file `.fig` lớn import từ bản này trở đi còn được tự động lọc nhánh ẩn bên trong instance và tách Figma `SECTION` thành top-level boards độc lập để bật viewport culling + thumbnail theo từng màn hình (với file đã import từ bản cũ như `LBP Design.fig`, nên re-import lại 1 lần để hưởng đầy đủ tối ưu này).
6. **Tài liệu tra cứu 67 tools cho tester & người dùng AI:** [`docs/MCP_TOOLS_REFERENCE.md`](./MCP_TOOLS_REFERENCE.md).

---

## 9. Phương án Rollback (nếu có sự cố nghiêm trọng)

> Các bảng `mcp_*` và cột mới trên SQLite đều backward-compatible (bản cũ không đọc tới nên vẫn chạy được), tuy nhiên nên khôi phục cả backup DB nếu muốn về trạng thái sạch hoàn toàn.

```bash
cd ~/apps/html-hub

# 1. Dừng app
docker compose stop app

# 2. Checkout lại commit production trước khi nâng cấp
git checkout <PREVIOUS_PROD_COMMIT>

# 3. (Tuỳ chọn — nếu cần hoàn tác toàn bộ thay đổi DB/uploads) Khôi phục từ file backup ở bước 2.2
# rm -rf data uploads && tar -xzf html-hub-pre-mcp-upgrade-<TIMESTAMP>.tar.gz data uploads

# 4. Rebuild & khởi động lại app + penpot-gate bản cũ
docker compose build app
docker compose --profile penpot up -d app penpot-gate
```
