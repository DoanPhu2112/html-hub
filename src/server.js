import { Database } from "bun:sqlite";
import { mkdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = path.resolve(import.meta.dir, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, "uploads");
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, "html-hub.sqlite");
const PORT = Number(process.env.PORT || 4173);
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 100 * 1024 * 1024);
const USERS_FILE = process.env.USERS_FILE || path.join(DATA_DIR, "users.json");

// Allowlist, not denylist: a typo or missing NODE_ENV must never enable the auth bypass.
const DEV_BYPASS_ALLOWED = ["development", "test"].includes(process.env.NODE_ENV);
const AUTH_DEV_EMAIL = normalizeEmail(process.env.AUTH_DEV_EMAIL);
const CF_ACCESS_TEAM_DOMAIN = normalizeTeamDomain(process.env.CF_ACCESS_TEAM_DOMAIN);
const CF_ACCESS_AUDS = String(process.env.CF_ACCESS_AUD || "").split(",").map((aud) => aud.trim()).filter(Boolean);
const CF_ACCESS_CERTS_MIN_REFRESH_MS = Number(process.env.CF_ACCESS_CERTS_MIN_REFRESH_MS ?? 30_000);
const APP_HOST = normalizeHost(process.env.APP_HOST);
const FILES_HOST = normalizeHost(process.env.FILES_HOST);
const FILES_ORIGIN = FILES_HOST ? (process.env.FILES_ORIGIN || `https://${FILES_HOST}`).replace(/\/+$/, "") : "";
const JWT_CLOCK_SKEW_SECONDS = 60;

const SLIDE_ID_PATTERN = /^[a-z0-9-]{1,120}$/;
const CATEGORY_NAME_MAX = 60;
const CATEGORY_DESCRIPTION_MAX = 200;
const FILE_TYPES = {
  ".pdf": { contentType: "application/pdf", inline: true },
  ".html": { contentType: "text/html; charset=utf-8", inline: true, sandbox: true },
  ".htm": { contentType: "text/html; charset=utf-8", inline: true, sandbox: true },
  ".zip": { contentType: "application/zip", inline: false },
  ".ppt": { contentType: "application/vnd.ms-powerpoint", inline: false },
  ".pptx": { contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", inline: false },
};
const ALLOWED_EXTENSIONS = new Set(Object.keys(FILE_TYPES));
const HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'";

assertAuthConfig();

await mkdir(DATA_DIR, { recursive: true });
await mkdir(UPLOAD_DIR, { recursive: true });

const seedCategoryList = await loadSeedCategories();
const db = new Database(DB_PATH, { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS slides (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category_id TEXT NOT NULL REFERENCES categories(id),
    owner_user_id INTEGER NOT NULL REFERENCES users(id),
    original_name TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    file_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    deleted_at TEXT,
    deleted_by_user_id INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS upload_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slide_id TEXT NOT NULL REFERENCES slides(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS category_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id),
    event_type TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
migrateDatabase();
seedCategories(seedCategoryList);
await seedUsers(USERS_FILE);

Bun.serve({
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/api/health") return json({ ok: true });

      const host = requestHost(request);
      if (FILES_HOST && host === FILES_HOST) return await routeFilesHost(request, url);
      if (APP_HOST && host !== APP_HOST) return text("Not found", 404);
      return withAppHeaders(await routeAppHost(request, url));
    } catch (error) {
      console.error(error);
      return json({ error: "Internal server error" }, 500);
    }
  },
});

console.log(`HTML Hub listening on http://localhost:${PORT}`);
if (AUTH_DEV_EMAIL) console.warn(`[auth] DEV BYPASS ACTIVE: every request is treated as ${AUTH_DEV_EMAIL}`);

async function routeAppHost(request, url) {
  if (url.pathname.startsWith("/api/")) return await routeApi(request, url);

  // Single-host dev mode only: without FILES_HOST, files are served from the app host.
  const fileMatch = url.pathname.match(/^\/f\/([^/]+)$/);
  if (!FILES_HOST && fileMatch) return await handleFileRequest(request, fileMatch[1]);

  if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
  return await serveStatic(url.pathname);
}

async function routeFilesHost(request, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
  const match = url.pathname.match(/^\/([^/]+)$/);
  if (!match) return text("Not found", 404);
  return await handleFileRequest(request, match[1]);
}

async function routeApi(request, url) {
  if (request.method !== "GET" && request.method !== "HEAD" && !isSameOriginRequest(request)) {
    return json({ error: "Cross-origin request rejected" }, 403);
  }

  const auth = await authenticate(request);

  if (request.method === "GET" && url.pathname === "/api/auth/me") {
    if (!auth.user) return json({ user: null, error: auth.error, email: auth.email || null }, auth.status);
    return json({ user: auth.user });
  }

  if (!auth.user) return json({ error: auth.error }, auth.status);
  const currentUser = auth.user;

  if (request.method === "GET" && url.pathname === "/api/categories") {
    return json({ categories: listCategories() });
  }

  if (request.method === "POST" && url.pathname === "/api/categories") {
    return await handleCategoryCreate(request, currentUser);
  }

  const categoryMatch = url.pathname.match(/^\/api\/categories\/([^/]+)$/);
  if (categoryMatch && request.method === "PATCH") {
    return await handleCategoryUpdate(request, categoryMatch[1], currentUser);
  }
  if (categoryMatch && request.method === "DELETE") {
    return await handleCategoryDelete(request, categoryMatch[1], currentUser);
  }

  if (request.method === "GET" && url.pathname === "/api/users") {
    return json({ users: listUsers() });
  }

  if (request.method === "GET" && url.pathname === "/api/slides") {
    return json({ slides: listSlides(url.searchParams.get("category")) });
  }

  if (request.method === "POST" && url.pathname === "/api/slides") {
    return await handleSlideUpload(request, currentUser);
  }

  const slideDeleteMatch = url.pathname.match(/^\/api\/slides\/([^/]+)$/);
  if (request.method === "DELETE" && slideDeleteMatch) {
    return await handleSlideDelete(slideDeleteMatch[1], currentUser);
  }

  return json({ error: "Not found" }, 404);
}

// ---------------------------------------------------------------------------
// Authentication (Cloudflare Access)
// ---------------------------------------------------------------------------

async function authenticate(request) {
  let email;
  if (AUTH_DEV_EMAIL) {
    email = AUTH_DEV_EMAIL;
  } else {
    const token = request.headers.get("cf-access-jwt-assertion");
    if (!token) return { status: 401, error: "Login required" };
    const claims = await verifyAccessJwt(token).catch((error) => {
      console.warn(`[auth] token verification error: ${error.message}`);
      return null;
    });
    email = normalizeEmail(claims?.email);
    if (!email) return { status: 401, error: "Login required" };
  }

  const user = getActiveUserByEmail(email);
  if (!user) return { status: 403, error: "Your account is not on the access list", email };
  touchUser(user.id);
  return { status: 200, user: { id: user.id, name: user.name, email: user.email } };
}

const accessKeys = new Map();
let accessKeysFetchedAt = 0;
let accessKeysInflight = null;

async function verifyAccessJwt(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = JSON.parse(base64UrlDecode(parts[0]).toString("utf8"));
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const key = await getAccessKey(header.kid);
  if (!key) return null;

  const valid = await crypto.webcrypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    base64UrlDecode(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return null;

  const claims = JSON.parse(base64UrlDecode(parts[1]).toString("utf8"));
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== CF_ACCESS_TEAM_DOMAIN) return null;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.some((aud) => CF_ACCESS_AUDS.includes(aud))) return null;
  if (typeof claims.exp !== "number" || claims.exp + JWT_CLOCK_SKEW_SECONDS < now) return null;
  if (typeof claims.nbf === "number" && claims.nbf - JWT_CLOCK_SKEW_SECONDS > now) return null;
  return claims;
}

async function getAccessKey(kid) {
  if (accessKeys.has(kid)) return accessKeys.get(kid);
  if (!accessKeysInflight) {
    // Throttle refetches so a flood of tokens with random key ids can't hammer the certs endpoint.
    if (Date.now() - accessKeysFetchedAt < CF_ACCESS_CERTS_MIN_REFRESH_MS) return null;
    accessKeysInflight = refreshAccessKeys().finally(() => { accessKeysInflight = null; });
  }
  await accessKeysInflight;
  return accessKeys.get(kid) || null;
}

async function refreshAccessKeys() {
  accessKeysFetchedAt = Date.now();
  const response = await fetch(`${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`certs endpoint returned ${response.status}`);
  const body = await response.json();
  const next = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty !== "RSA" || !jwk.kid) continue;
    const key = await crypto.webcrypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    next.set(jwk.kid, key);
  }
  accessKeys.clear();
  for (const [kid, key] of next) accessKeys.set(kid, key);
}

function isSameOriginRequest(request) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  let originHost;
  try {
    originHost = normalizeHost(new URL(origin).host);
  } catch {
    return false;
  }
  return originHost === (APP_HOST || requestHost(request));
}

function assertAuthConfig() {
  const problems = [];
  if (AUTH_DEV_EMAIL) {
    if (!DEV_BYPASS_ALLOWED) problems.push(`AUTH_DEV_EMAIL is only allowed when NODE_ENV is "development" or "test" (got "${process.env.NODE_ENV || ""}")`);
  } else {
    if (!CF_ACCESS_TEAM_DOMAIN) problems.push("CF_ACCESS_TEAM_DOMAIN is required");
    if (CF_ACCESS_AUDS.length === 0) problems.push("CF_ACCESS_AUD is required");
    if (!APP_HOST) problems.push("APP_HOST is required");
    if (!FILES_HOST) problems.push("FILES_HOST is required");
  }
  if (APP_HOST && FILES_HOST && APP_HOST === FILES_HOST) problems.push("APP_HOST and FILES_HOST must be different hostnames");
  if (problems.length > 0) {
    console.error(`[config] refusing to start:\n  - ${problems.join("\n  - ")}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// File serving
// ---------------------------------------------------------------------------

async function handleFileRequest(request, slideId) {
  const auth = await authenticate(request);
  if (!auth.user) return text(auth.error, auth.status);
  if (!SLIDE_ID_PATTERN.test(slideId)) return text("Not found", 404);

  const slide = db.query(`
    SELECT original_name AS originalName, file_name AS fileName, file_path AS filePath
    FROM slides
    WHERE id = $id AND deleted_at IS NULL
  `).get({ $id: slideId });
  if (!slide) return text("Not found", 404);

  const fileType = FILE_TYPES[path.extname(slide.fileName).toLowerCase()];
  const absolutePath = safeJoin(UPLOAD_DIR, slide.filePath);
  if (!fileType || !absolutePath) return text("Not found", 404);

  let info;
  try {
    info = await stat(absolutePath);
  } catch {
    return text("Not found", 404);
  }
  if (!info.isFile()) return text("Not found", 404);

  const headers = {
    "content-type": fileType.contentType,
    "content-length": String(info.size),
    "content-disposition": contentDisposition(fileType.inline ? "inline" : "attachment", slide.originalName),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
    "cross-origin-resource-policy": "same-origin",
  };
  if (fileType.sandbox) headers["content-security-policy"] = HTML_SANDBOX_CSP;

  return new Response(request.method === "HEAD" ? null : Bun.file(absolutePath), { headers });
}

function contentDisposition(kind, fileName) {
  const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function slideUrl(slideId) {
  return FILES_HOST ? `${FILES_ORIGIN}/${slideId}` : `/f/${slideId}`;
}

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

async function handleSlideUpload(request, currentUser) {
  const form = await request.formData();
  const title = String(form.get("title") || "").trim();
  const categoryId = String(form.get("categoryId") || "").trim();
  const ownerName = normalizeName(form.get("ownerName") || currentUser.name);
  const tags = parseTags(String(form.get("tags") || ""));
  const file = form.get("file");

  if (!title) return json({ error: "Title is required" }, 400);
  if (!getActiveCategory(categoryId)) return json({ error: "Invalid category" }, 400);
  if (!ownerName) return json({ error: "Owner is required" }, 400);
  if (!(file instanceof File) || file.size === 0) return json({ error: "File is required" }, 400);
  if (file.size > MAX_UPLOAD_BYTES) return json({ error: "File is too large" }, 413);

  const originalName = path.basename(file.name || "slide");
  const extension = path.extname(originalName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) return json({ error: "Unsupported file type" }, 400);

  const owner = getActiveUserByName(ownerName);
  if (!owner) return json({ error: "Owner must be a registered user" }, 400);

  const slideId = `${slugify(title)}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const categoryDir = path.join(UPLOAD_DIR, categoryId, slideId);
  await mkdir(categoryDir, { recursive: true });

  const storedName = `original${extension}`;
  const absolutePath = path.join(categoryDir, storedName);
  const relativePath = path.relative(UPLOAD_DIR, absolutePath).split(path.sep).join("/");
  await Bun.write(absolutePath, file);

  db.query(`
    INSERT INTO slides (id, title, category_id, owner_user_id, original_name, file_name, file_path, file_type, file_size, tags)
    VALUES ($id, $title, $categoryId, $ownerId, $originalName, $fileName, $filePath, $fileType, $fileSize, $tags)
  `).run({
    $id: slideId,
    $title: title,
    $categoryId: categoryId,
    $ownerId: owner.id,
    $originalName: originalName,
    $fileName: storedName,
    $filePath: relativePath,
    $fileType: extension.slice(1).toUpperCase(),
    $fileSize: file.size,
    $tags: JSON.stringify(tags),
  });

  db.query("INSERT INTO upload_events (slide_id, user_id, event_type) VALUES ($slideId, $userId, 'uploaded')")
    .run({ $slideId: slideId, $userId: currentUser.id });

  return json({ slide: getSlide(slideId) }, 201);
}

// ---------------------------------------------------------------------------
// Categories (database is the source of truth; categories.json only seeds new ids)
// ---------------------------------------------------------------------------

function listCategories() {
  return db.query(`
    SELECT c.id, c.name, c.description, c.sort_order AS sortOrder, COUNT(s.id) AS slideCount
    FROM categories c
    LEFT JOIN slides s ON s.category_id = c.id AND s.deleted_at IS NULL
    WHERE c.active = 1
    GROUP BY c.id
    ORDER BY c.sort_order, c.name
  `).all();
}

function getActiveCategory(id) {
  return db.query("SELECT id, name, description FROM categories WHERE id = $id AND active = 1").get({ $id: String(id || "") });
}

function getCategoryWithCount(id) {
  return listCategories().find((category) => category.id === id) || null;
}

function findActiveCategoryByName(name, exceptId = "") {
  return db.query("SELECT id FROM categories WHERE active = 1 AND name = $name COLLATE NOCASE AND id != $except")
    .get({ $name: name, $except: exceptId });
}

function validateCategoryInput(body, { partial = false } = {}) {
  const result = {};
  if (!partial || body?.name !== undefined) {
    const name = String(body?.name ?? "").trim().replace(/\s+/g, " ");
    if (!name) return { error: "Category name is required" };
    if (name.length > CATEGORY_NAME_MAX) return { error: `Category name must be at most ${CATEGORY_NAME_MAX} characters` };
    result.name = name;
  }
  if (!partial || body?.description !== undefined) {
    const description = String(body?.description ?? "").trim();
    if (description.length > CATEGORY_DESCRIPTION_MAX) return { error: `Description must be at most ${CATEGORY_DESCRIPTION_MAX} characters` };
    result.description = description;
  }
  return { value: result };
}

function logCategoryEvent(categoryId, userId, eventType, details = {}) {
  db.query("INSERT INTO category_events (category_id, user_id, event_type, details) VALUES ($categoryId, $userId, $eventType, $details)")
    .run({ $categoryId: categoryId, $userId: userId, $eventType: eventType, $details: JSON.stringify(details) });
}

async function readJsonBody(request) {
  const body = await request.json().catch(() => undefined);
  return body && typeof body === "object" && !Array.isArray(body) ? body : null;
}

async function handleCategoryCreate(request, currentUser) {
  const body = await readJsonBody(request);
  if (!body) return json({ error: "Invalid JSON body" }, 400);
  const { value, error } = validateCategoryInput(body);
  if (error) return json({ error }, 400);
  if (findActiveCategoryByName(value.name)) return json({ error: "A category with this name already exists" }, 409);

  const baseId = slugify(value.name);
  const created = db.transaction(() => {
    let id = baseId;
    for (let n = 2; ; n += 1) {
      const existing = db.query("SELECT id, active FROM categories WHERE id = $id").get({ $id: id });
      if (!existing || !existing.active) break;
      id = `${baseId}-${n}`;
    }
    const nextOrder = db.query("SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM categories").get().n;
    const restored = Boolean(db.query("SELECT 1 FROM categories WHERE id = $id").get({ $id: id }));
    db.query(`
      INSERT INTO categories (id, name, description, sort_order, active, updated_at)
      VALUES ($id, $name, $description, $sortOrder, 1, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
        sort_order = excluded.sort_order, active = 1, updated_at = CURRENT_TIMESTAMP
    `).run({ $id: id, $name: value.name, $description: value.description, $sortOrder: nextOrder });
    logCategoryEvent(id, currentUser.id, restored ? "restored" : "created", { name: value.name, description: value.description });
    return id;
  })();

  return json({ category: getCategoryWithCount(created) }, 201);
}

async function handleCategoryUpdate(request, categoryId, currentUser) {
  const existing = getActiveCategory(categoryId);
  if (!existing) return json({ error: "Category not found" }, 404);
  const body = await readJsonBody(request);
  if (!body) return json({ error: "Invalid JSON body" }, 400);
  const { value, error } = validateCategoryInput(body, { partial: true });
  if (error) return json({ error }, 400);
  if (value.name === undefined && value.description === undefined) return json({ error: "Nothing to update" }, 400);
  if (value.name !== undefined && findActiveCategoryByName(value.name, categoryId)) {
    return json({ error: "A category with this name already exists" }, 409);
  }

  const next = { name: value.name ?? existing.name, description: value.description ?? existing.description };
  if (next.name !== existing.name || next.description !== existing.description) {
    db.transaction(() => {
      db.query("UPDATE categories SET name = $name, description = $description, updated_at = CURRENT_TIMESTAMP WHERE id = $id")
        .run({ $id: categoryId, $name: next.name, $description: next.description });
      logCategoryEvent(categoryId, currentUser.id, "updated", {
        before: { name: existing.name, description: existing.description },
        after: next,
      });
    })();
  }
  return json({ category: getCategoryWithCount(categoryId) });
}

async function handleCategoryDelete(request, categoryId, currentUser) {
  const existing = getActiveCategory(categoryId);
  if (!existing) return json({ error: "Category not found" }, 404);
  const body = (await readJsonBody(request)) || {};
  const moveTo = body.moveTo ? String(body.moveTo) : "";

  const activeCount = db.query("SELECT COUNT(*) AS n FROM categories WHERE active = 1").get().n;
  if (activeCount <= 1) return json({ error: "Cannot delete the last category" }, 409);

  const liveSlides = db.query("SELECT COUNT(*) AS n FROM slides WHERE category_id = $id AND deleted_at IS NULL").get({ $id: categoryId }).n;
  if (liveSlides > 0) {
    if (!moveTo) return json({ error: "Category still has slides; choose a category to move them to", slideCount: liveSlides }, 409);
    if (moveTo === categoryId || !getActiveCategory(moveTo)) return json({ error: "Invalid target category" }, 400);
  }

  const moved = db.transaction(() => {
    // Move every slide (including soft-deleted ones) so nothing points at an inactive category.
    const result = moveTo
      ? db.query("UPDATE slides SET category_id = $to WHERE category_id = $from").run({ $to: moveTo, $from: categoryId })
      : { changes: 0 };
    db.query("UPDATE categories SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $id").run({ $id: categoryId });
    logCategoryEvent(categoryId, currentUser.id, "deleted", {
      name: existing.name,
      description: existing.description,
      movedTo: moveTo || null,
      movedSlides: result.changes,
    });
    return result.changes;
  })();

  return json({ deleted: categoryId, movedTo: moveTo || null, movedSlides: moved });
}

const SLIDE_COLUMNS = `
  s.id, s.title, s.category_id AS categoryId, c.name AS categoryName, u.name AS ownerName,
  s.original_name AS originalName, s.file_type AS fileType, s.file_size AS fileSize,
  s.tags, s.created_at AS createdAt
`;

function toSlide(row) {
  return { ...row, tags: JSON.parse(row.tags || "[]"), url: slideUrl(row.id) };
}

function listSlides(categoryId) {
  const sql = `
    SELECT ${SLIDE_COLUMNS}
    FROM slides s
    JOIN categories c ON c.id = s.category_id
    JOIN users u ON u.id = s.owner_user_id
    WHERE s.deleted_at IS NULL
    ${categoryId ? "AND s.category_id = $categoryId" : ""}
    ORDER BY s.created_at DESC
  `;
  const rows = categoryId ? db.query(sql).all({ $categoryId: categoryId }) : db.query(sql).all();
  return rows.map(toSlide);
}

function getSlide(id) {
  const row = db.query(`
    SELECT ${SLIDE_COLUMNS}
    FROM slides s
    JOIN categories c ON c.id = s.category_id
    JOIN users u ON u.id = s.owner_user_id
    WHERE s.id = $id
  `).get({ $id: id });
  return row ? toSlide(row) : null;
}

async function handleSlideDelete(slideId, currentUser) {
  if (!slideId) return json({ error: "Slide id is required" }, 400);

  const result = softDeleteSlide(slideId, currentUser.id);
  if (!result) return json({ error: "Slide not found" }, 404);
  return json({ slide: result });
}

function softDeleteSlide(slideId, userId) {
  const existing = db.query("SELECT id, deleted_at AS deletedAt FROM slides WHERE id = $id").get({ $id: slideId });
  if (!existing) return null;

  if (!existing.deletedAt) {
    db.query(`
      UPDATE slides
      SET deleted_at = CURRENT_TIMESTAMP,
          deleted_by_user_id = $userId
      WHERE id = $id
    `).run({ $id: slideId, $userId: userId });

    db.query("INSERT INTO upload_events (slide_id, user_id, event_type) VALUES ($slideId, $userId, 'deleted')")
      .run({ $slideId: slideId, $userId: userId });
  }

  return db.query("SELECT id, title, deleted_at AS deletedAt, deleted_by_user_id AS deletedByUserId FROM slides WHERE id = $id").get({ $id: slideId });
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

function getActiveUserByEmail(email) {
  return db.query("SELECT id, name, email FROM users WHERE email = $email AND active = 1").get({ $email: email });
}

function getActiveUserByName(name) {
  return db.query("SELECT id, name FROM users WHERE name = $name COLLATE NOCASE AND active = 1").get({ $name: name });
}

function touchUser(userId) {
  db.query("UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = $id").run({ $id: userId });
}

function listUsers() {
  return db.query(`
    SELECT id, name
    FROM users
    WHERE active = 1
    ORDER BY last_seen_at DESC, name COLLATE NOCASE ASC
  `).all();
}

async function seedUsers(filePath) {
  if (!existsSync(filePath)) {
    console.log(`[seedUsers] ${filePath} not found; leaving existing users unchanged`);
    return;
  }
  const raw = await readFile(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${filePath}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${filePath} must be a JSON array of { name, email }`);

  const entries = [];
  const seenNames = new Set();
  const seenEmails = new Set();
  for (const entry of parsed) {
    const name = normalizeName(entry?.name);
    if (!name) {
      console.log(`[seedUsers] skipping entry without a valid name: ${JSON.stringify(entry)}`);
      continue;
    }
    const email = normalizeEmail(entry?.email);
    if (entry?.email && !email) throw new Error(`${filePath}: invalid email for "${name}"`);
    if (seenNames.has(name.toLowerCase())) throw new Error(`${filePath}: duplicate name "${name}"`);
    if (email && seenEmails.has(email)) throw new Error(`${filePath}: duplicate email "${email}"`);
    seenNames.add(name.toLowerCase());
    if (email) seenEmails.add(email);
    if (!email) console.warn(`[seedUsers] "${name}" has no email; they can own slides but cannot sign in`);
    // NULL, not "": the unique email index allows many NULLs but only one empty string.
    entries.push({ name, email: email || null });
  }

  const upsert = db.query(`
    INSERT INTO users (name, email, active)
    VALUES ($name, $email, 1)
    ON CONFLICT(name) DO UPDATE SET name = excluded.name, email = excluded.email, active = 1
  `);
  db.transaction(() => {
    // Clear first so an email can move between users without tripping the unique index.
    db.query("UPDATE users SET email = NULL, active = 0").run();
    for (const entry of entries) upsert.run({ $name: entry.name, $email: entry.email });
  })();
  console.log(`[seedUsers] ${entries.length} active user(s) from ${filePath} (${seenEmails.size} with email)`);
}

// ---------------------------------------------------------------------------
// Static assets, database, helpers
// ---------------------------------------------------------------------------

async function serveStatic(urlPath) {
  const normalized = urlPath === "/" ? "/index.html" : urlPath;
  const absolutePath = safeJoin(PUBLIC_DIR, normalized);
  const indexPath = path.join(PUBLIC_DIR, "index.html");
  try {
    if (!absolutePath) throw new Error("outside public dir");
    const info = await stat(absolutePath);
    if (!info.isFile()) throw new Error("not file");
    const headers = absolutePath === indexPath ? { "content-type": "text/html; charset=utf-8" } : {};
    return new Response(Bun.file(absolutePath), { headers });
  } catch {
    if (existsSync(indexPath)) return new Response(Bun.file(indexPath), { headers: { "content-type": "text/html; charset=utf-8" } });
    return text("Not found", 404);
  }
}

function withAppHeaders(response) {
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  response.headers.set("referrer-policy", "same-origin");
  if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");
  return response;
}

function migrateDatabase() {
  const userColumns = new Set(db.query("PRAGMA table_info(users)").all().map((column) => column.name));
  if (!userColumns.has("email")) db.exec("ALTER TABLE users ADD COLUMN email TEXT");
  if (!userColumns.has("active")) db.exec("ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE)");

  const slideColumns = new Set(db.query("PRAGMA table_info(slides)").all().map((column) => column.name));
  if (!slideColumns.has("deleted_at")) db.exec("ALTER TABLE slides ADD COLUMN deleted_at TEXT");
  if (!slideColumns.has("deleted_by_user_id")) db.exec("ALTER TABLE slides ADD COLUMN deleted_by_user_id INTEGER REFERENCES users(id)");

  // Password login and cookie sessions were replaced by Cloudflare Access.
  db.exec("DROP TABLE IF EXISTS sessions");
}

function safeJoin(root, target) {
  let decoded;
  try {
    decoded = decodeURIComponent(target).replace(/^\/+/, "");
  } catch {
    return null;
  }
  const absolutePath = path.resolve(root, decoded);
  const resolvedRoot = path.resolve(root);
  return absolutePath.startsWith(resolvedRoot + path.sep) || absolutePath === resolvedRoot ? absolutePath : null;
}

/**
 * categories.json only seeds ids the database has never seen. It never renames,
 * reorders, deactivates or revives anything: categories are managed in the UI.
 */
function seedCategories(config) {
  const insert = db.query(`
    INSERT INTO categories (id, name, description, sort_order, active, updated_at)
    VALUES ($id, $name, $description, $sortOrder, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO NOTHING
  `);
  let added = 0;
  db.transaction(() => {
    const baseOrder = db.query("SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM categories").get().n;
    config.forEach((category, index) => {
      const result = insert.run({ $id: category.id, $name: category.name, $description: category.description, $sortOrder: baseOrder + index });
      added += result.changes;
    });
  })();
  if (added > 0) console.log(`[seedCategories] added ${added} new category(ies) from categories.json`);
}

async function loadSeedCategories() {
  const file = path.join(ROOT, "categories.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(parsed)) throw new Error("categories.json must be a JSON array");
  return parsed.map((category) => ({
    id: slugify(String(category?.id || category?.name || "")),
    name: String(category?.name || "").trim().slice(0, CATEGORY_NAME_MAX),
    description: String(category?.description || "").trim().slice(0, CATEGORY_DESCRIPTION_MAX),
  })).filter((category) => category.id && category.name);
}

function requestHost(request) {
  return normalizeHost(request.headers.get("host"));
}

function normalizeHost(value) {
  return String(value || "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

function normalizeTeamDomain(value) {
  const raw = String(value || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  return /^https?:\/\//.test(raw) ? raw : `https://${raw}`;
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : "";
}

function normalizeName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 80) return "";
  return name;
}

function parseTags(value) {
  return value.split(",").map((tag) => tag.trim()).filter(Boolean).slice(0, 12);
}

function slugify(value) {
  return value
    .normalize("NFD").replace(/[̀-ͯ]/g, "") // strip diacritics: "Tài chính" -> "Tai chinh"
    .replace(/đ/g, "d").replace(/Đ/g, "D")
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "item";
}

function base64UrlDecode(value) {
  return Buffer.from(value, "base64url");
}

function json(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" },
  });
}
