import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { APP_HOST, claimsFor, generateSigningKey, signToken, startApp, startCertsServer, uploadFile } from "./helpers.js";

const USERS = [{ name: "Phu Doan", email: "phu@example.com" }];
const ORIGIN = `https://${APP_HOST}`;

let key;
let certs;
let app;
let token;

beforeAll(async () => {
  key = await generateSigningKey("key-1");
  certs = startCertsServer([key]);
});
afterAll(() => certs.stop());
afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

async function start() {
  app = await startApp({ usersJson: USERS, teamDomain: certs.teamDomain });
  token = await signToken(key, claimsFor("phu@example.com", certs.teamDomain));
}

async function api(method, pathname, body) {
  const response = await app.request(pathname, {
    method,
    token,
    origin: ORIGIN,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function category(name) {
  const { status, body } = await api("POST", "/api/categories", { name });
  expect(status).toBe(201);
  return body.category.id;
}

async function upload(categoryId, title, name = "note.md", content = "# note") {
  const response = await uploadFile(app, token, { name, content, title, categoryId });
  expect(response.status).toBe(201);
  return (await response.json()).slide;
}

test("groups: create, assign, rename, reorder, delete (files become ungrouped)", async () => {
  await start();
  const loyalty = await category("Loyalty");
  const other = await category("Other");
  const note = await upload(loyalty, "Note họp");

  const meeting = (await api("POST", `/api/categories/${loyalty}/groups`, { name: "Meeting note" })).body.group;
  const arch = (await api("POST", `/api/categories/${loyalty}/groups`, { name: "Architecture" })).body.group;
  expect(meeting).toMatchObject({ name: "Meeting note", categoryId: loyalty, sortOrder: 0, slideCount: 0 });
  expect((await api("POST", `/api/categories/${loyalty}/groups`, { name: "meeting NOTE" })).status).toBe(409);
  expect((await api("POST", `/api/categories/${loyalty}/groups`, { name: "  " })).status).toBe(400);
  const otherGroup = (await api("POST", `/api/categories/${other}/groups`, { name: "Meeting note" })).body.group;

  const assigned = await api("PATCH", `/api/slides/${note.id}`, { groupId: meeting.id });
  expect(assigned.status).toBe(200);
  expect(assigned.body.slide.groupId).toBe(meeting.id);
  // A group of another category is refused.
  expect((await api("PATCH", `/api/slides/${note.id}`, { groupId: otherGroup.id })).status).toBe(400);

  expect((await api("PATCH", `/api/groups/${meeting.id}`, { name: "Meetings" })).body.group.name).toBe("Meetings");
  const ordered = await api("PUT", `/api/categories/${loyalty}/groups/order`, { ids: [arch.id, meeting.id] });
  expect(ordered.body.groups.map((group) => group.id)).toEqual([arch.id, meeting.id]);
  expect((await api("PUT", `/api/categories/${loyalty}/groups/order`, { ids: [arch.id] })).status).toBe(400);
  expect((await api("GET", "/api/groups")).body.groups).toHaveLength(3);

  const deleted = await api("DELETE", `/api/groups/${meeting.id}`);
  expect(deleted.body).toEqual({ deleted: meeting.id, ungrouped: 1 });
  expect((await api("GET", `/api/slides/${note.id}`)).body.slide.groupId).toBeNull();
});

test("rename: title is trimmed, required, limited, and the rename is logged", async () => {
  await start();
  const loyalty = await category("Loyalty");
  const note = await upload(loyalty, "Note họp");

  const renamed = await api("PATCH", `/api/slides/${note.id}`, { title: "  Note họp   Loyalty 2026-12-05 " });
  expect(renamed.status).toBe(200);
  expect(renamed.body.slide.title).toBe("Note họp Loyalty 2026-12-05");
  expect(renamed.body.slide.id).toBe(note.id); // the link to the file does not change
  expect((await api("PATCH", `/api/slides/${note.id}`, { title: "   " })).status).toBe(400);
  expect((await api("PATCH", `/api/slides/${note.id}`, { title: "x".repeat(201) })).status).toBe(400);
  expect((await api("GET", `/api/slides/${note.id}`)).body.slide.title).toBe("Note họp Loyalty 2026-12-05");

  const db = new Database(path.join(app.dir, "data", "html-hub.sqlite"), { readonly: true });
  try {
    expect(db.query("SELECT event_type AS type FROM upload_events WHERE slide_id = $id ORDER BY id").all({ $id: note.id }).map((row) => row.type))
      .toEqual(["uploaded", "renamed"]);
  } finally {
    db.close();
  }
});

test("tags: edit on a file, list with counts and colours, change a colour", async () => {
  await start();
  const loyalty = await category("Loyalty");
  const a = await upload(loyalty, "A");
  const b = await upload(loyalty, "B");

  const edited = await api("PATCH", `/api/slides/${a.id}`, { tags: [" blockchain ", "VNPay", "vnpay", ""] });
  expect(edited.body.slide.tags).toEqual(["blockchain", "VNPay"]);
  await api("PATCH", `/api/slides/${b.id}`, { tags: "blockchain" });

  let tags = (await api("GET", "/api/tags")).body.tags;
  expect(tags.map((tag) => [tag.name, tag.count])).toEqual([["blockchain", 2], ["VNPay", 1]]);
  expect(tags[0].color).toMatch(/^#[0-9a-f]{6}$/);

  expect((await api("PATCH", "/api/tags/blockchain", { color: "red" })).status).toBe(400);
  expect((await api("PATCH", "/api/tags/BLOCKCHAIN", { color: "#AA0000" })).status).toBe(200);
  tags = (await api("GET", "/api/tags")).body.tags;
  expect(tags.find((tag) => tag.name === "blockchain").color).toBe("#aa0000");
});

test("links: directed with a label, no duplicates or self links, hidden when a file is deleted", async () => {
  await start();
  const loyalty = await category("Loyalty");
  const elsewhere = await category("Elsewhere");
  const note = await upload(loyalty, "Note họp Loyalty 2026-12-05");
  const diagram = await upload(loyalty, "Sơ đồ tổng quan kết nối");
  const external = await upload(elsewhere, "Spec");

  const created = await api("POST", "/api/links", { fromId: note.id, toId: diagram.id, label: "Yêu cầu có" });
  expect(created.status).toBe(201);
  expect(created.body.link).toMatchObject({ fromId: note.id, toId: diagram.id, label: "Yêu cầu có", createdByName: "Phu Doan" });
  expect((await api("POST", "/api/links", { fromId: note.id, toId: diagram.id, label: "again" })).status).toBe(409);
  expect((await api("POST", "/api/links", { fromId: note.id, toId: note.id })).status).toBe(400);
  expect((await api("POST", "/api/links", { fromId: note.id, toId: "missing-file" })).status).toBe(400);
  expect((await api("POST", "/api/links", { fromId: note.id, toId: diagram.id, label: "x".repeat(121) })).status).toBe(400);

  const linkId = created.body.link.id;
  const reversed = await api("PATCH", `/api/links/${linkId}`, { label: "Được yêu cầu bởi", reverse: true });
  expect(reversed.body.link).toMatchObject({ fromId: diagram.id, toId: note.id, label: "Được yêu cầu bởi" });

  const cross = (await api("POST", "/api/links", { fromId: external.id, toId: note.id, label: "Đầu vào cho" })).body.link;

  const graph = (await api("GET", `/api/graph?category=${loyalty}`)).body;
  expect(graph.nodes.map((node) => [node.title, Boolean(node.external)]).sort()).toEqual([
    ["Note họp Loyalty 2026-12-05", false], ["Spec", true], ["Sơ đồ tổng quan kết nối", false],
  ]);
  expect(graph.links.map((link) => link.id).sort()).toEqual([linkId, cross.id].sort());

  await api("DELETE", `/api/slides/${external.id}`);
  expect((await api("GET", "/api/links")).body.links.map((link) => link.id)).toEqual([linkId]);
  expect((await api("DELETE", `/api/links/${linkId}`)).status).toBe(200);
  expect((await api("DELETE", `/api/links/${linkId}`)).status).toBe(404);
});

test("graph layout: positions are saved per category and can be reset", async () => {
  await start();
  const loyalty = await category("Loyalty");
  const note = await upload(loyalty, "Note");
  expect((await api("PUT", `/api/categories/${loyalty}/graph-layout`, { positions: { [note.id]: { x: 10, y: "a" } } })).status).toBe(400);
  expect((await api("PUT", `/api/categories/${loyalty}/graph-layout`, { positions: { [note.id]: { x: 10, y: 20 } } })).body.saved).toBe(1);
  expect((await api("GET", `/api/graph?category=${loyalty}`)).body.positions).toEqual({ [note.id]: { x: 10, y: 20 } });
  await api("PUT", `/api/categories/${loyalty}/graph-layout`, { reset: true });
  expect((await api("GET", `/api/graph?category=${loyalty}`)).body.positions).toEqual({});
  expect((await api("GET", "/api/graph?category=nope")).status).toBe(404);
});
