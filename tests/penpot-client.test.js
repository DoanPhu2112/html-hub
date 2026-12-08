import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PenpotError, createPenpotClient } from "../src/penpot-client.js";
import { startFakePenpot } from "./helpers.js";

let penpot;
let client;

beforeEach(() => {
  penpot = startFakePenpot();
  client = createPenpotClient({ baseUrl: penpot.baseUrl, token: penpot.state.token, timeoutMs: 2000 });
});
afterEach(() => penpot.stop());

async function newFile(name = "Login screen") {
  const project = await client.createProject(penpot.state.teamId, "Design");
  const file = await client.createFile(project.id, name);
  return { project, file };
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

describe("penpot client", () => {
  test("createFile then getRevision returns 0", async () => {
    const { file } = await newFile();
    expect(await client.getRevision(file.id)).toBe(0);
    penpot.bumpRevision(file.id);
    expect(await client.getRevision(file.id)).toBe(1);
  });

  test("exportFile returns the bytes importFile accepts", async () => {
    const { project, file } = await newFile();
    penpot.bumpRevision(file.id, "drawn things");
    const bytes = await client.exportFile(file.id);
    expect(bytes).toBeInstanceOf(Uint8Array);
    const imported = await client.importFile(project.id, "Restored", bytes);
    expect(imported.id).not.toBe(file.id);
    expect(penpot.state.files.get(imported.id).payload).toBe("drawn things");
    expect(penpot.state.files.get(imported.id).name).toBe("Restored");
  });

  test("moveFile moves a file to another project", async () => {
    const { file } = await newFile();
    const archive = await client.createProject(penpot.state.teamId, "Archive");
    await client.moveFile(file.id, archive.id);
    expect(penpot.state.files.get(file.id).projectId).toBe(archive.id);
  });

  test('sends the token as "Authorization: Token <token>" and never puts it in the URL', async () => {
    await newFile();
    expect(penpot.state.calls.length).toBeGreaterThan(0);
    for (const call of penpot.state.calls) {
      expect(call.auth).toBe(`Token ${penpot.state.token}`);
      expect(call.url).not.toContain(penpot.state.token);
    }
  });

  test("addMember adds a person who already has a Penpot profile, as editor", async () => {
    penpot.addProfile("alex@example.com");
    expect(await client.addMember(penpot.state.teamId, "alex@example.com")).toEqual({ added: true });
    const members = await client.listMembers(penpot.state.teamId);
    expect(members.find((member) => member.email === "alex@example.com")).toMatchObject({ role: "editor" });
    expect(penpot.state.calls.find((call) => call.name === "create-team-invitations").params).toMatchObject({ emails: ["alex@example.com"], role: "editor" });
  });

  test("addMember reports added false when the person never signed in to Penpot", async () => {
    expect(await client.addMember(penpot.state.teamId, "new@example.com")).toEqual({ added: false });
  });

  test("removeMember removes a member by profile id", async () => {
    const profileId = penpot.addProfile("alex@example.com");
    await client.addMember(penpot.state.teamId, "alex@example.com");
    await client.removeMember(penpot.state.teamId, profileId);
    expect((await client.listMembers(penpot.state.teamId)).some((member) => member.profileId === profileId)).toBe(false);
  });

  test('failNext(500) rejects with PenpotError code "penpot_unavailable"', async () => {
    penpot.failNext(500);
    const error = await rejection(client.createProject(penpot.state.teamId, "Design"));
    expect(error).toBeInstanceOf(PenpotError);
    expect(error.code).toBe("penpot_unavailable");
    expect(error.status).toBe(500);
  });

  test('failNext(400) rejects with code "penpot_rejected"', async () => {
    penpot.failNext(400);
    const error = await rejection(client.createProject(penpot.state.teamId, "Design"));
    expect(error).toBeInstanceOf(PenpotError);
    expect(error.code).toBe("penpot_rejected");
  });

  test("a wrong token is penpot_rejected", async () => {
    const wrong = createPenpotClient({ baseUrl: penpot.baseUrl, token: "wrong", timeoutMs: 2000 });
    const error = await rejection(wrong.createProject(penpot.state.teamId, "Design"));
    expect(error.code).toBe("penpot_rejected");
    expect(error.status).toBe(401);
  });

  test('a timeout rejects within 1000 ms with code "penpot_unavailable"', async () => {
    const quick = createPenpotClient({ baseUrl: penpot.baseUrl, token: penpot.state.token, timeoutMs: 200 });
    penpot.failNext("timeout");
    const started = Date.now();
    const error = await rejection(quick.createProject(penpot.state.teamId, "Design"));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(error.code).toBe("penpot_unavailable");
  });

  test("Penpot not reachable is penpot_unavailable", async () => {
    const nowhere = createPenpotClient({ baseUrl: "http://127.0.0.1:9", token: "x", timeoutMs: 1000 });
    const error = await rejection(nowhere.getRevision("00000000-0000-0000-0000-000000000000"));
    expect(error.code).toBe("penpot_unavailable");
  });

  test("an error event in an import stream is penpot_rejected", async () => {
    const { project } = await newFile();
    const bytes = new TextEncoder().encode(JSON.stringify({ name: "x", payload: "__stream_error__" }));
    const error = await rejection(client.importFile(project.id, "Broken", bytes));
    expect(error.code).toBe("penpot_rejected");
    expect(error.message).toContain("invalid-binfile");
  });

  test("importFile names the new file (Penpot itself keeps the exported name)", async () => {
    const { project, file } = await newFile("Old name");
    const imported = await client.importFile(project.id, "New name", await client.exportFile(file.id));
    expect(penpot.state.files.get(imported.id).name).toBe("New name");
    expect(penpot.state.files.get(imported.id).revn).toBe(0);
  });

  test("error messages never contain the token", async () => {
    penpot.failNext(500);
    penpot.failNext(400);
    penpot.failNext("timeout");
    const quick = createPenpotClient({ baseUrl: penpot.baseUrl, token: penpot.state.token, timeoutMs: 200 });
    for (let i = 0; i < 3; i += 1) {
      const error = await rejection(quick.createProject(penpot.state.teamId, "Design"));
      expect(String(error.message)).not.toContain(penpot.state.token);
      expect(String(error.stack)).not.toContain(penpot.state.token);
    }
  });
});
