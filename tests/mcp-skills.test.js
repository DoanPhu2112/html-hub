import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createMcpSkillsStore, parseSkillMarkdown } from "../src/mcp/skills.js";
import { createMcpProtocol } from "../src/mcp/protocol.js";
import { createMcpTools } from "../src/mcp/tools.js";
import { createMcpBridge } from "../src/mcp/bridge.js";
import {
  APP_HOST,
  claimsFor,
  generateSigningKey,
  signToken,
  startApp,
  startCertsServer,
  startFakePenpot,
} from "./helpers.js";

describe("MCP UI Design Skills store & protocol", () => {
  test("loads all 7 built-in skills, supports custom brand skills, built-in override & reset", () => {
    const db = new Database(":memory:");
    const store = createMcpSkillsStore({ db });

    const builtins = store.listAll();
    expect(builtins.length).toBe(7);
    const slugs = builtins.map((s) => s.slug);
    expect(slugs).toContain("penpot-ui-foundations");
    expect(slugs).toContain("mobile-app-ui");
    expect(slugs).toContain("web-dashboard-admin");
    expect(slugs).toContain("fintech-banking-ui");
    expect(slugs).toContain("landing-page-marketing");
    expect(slugs).toContain("design-system-builder");
    expect(slugs).toContain("ui-audit-and-refine");

    // Create a custom brand skill with alwaysApply=true
    const created = store.upsert({
      name: "Agribank Brand Guideline",
      slug: "agribank-brand",
      category: "brand",
      tags: ["banking", "vietnam"],
      description: "Official crimson #AE1C3F and Be Vietnam Pro rules",
      alwaysApply: true,
      content: "# Agribank Brand\n- Primary: `#AE1C3F`\n- Font: `Be Vietnam Pro`",
    }, "Alice");
    expect(created.isBuiltin).toBe(false);
    expect(created.alwaysApply).toBe(true);
    expect(created.source).toBe("custom");
    expect(store.listAll().length).toBe(8);

    // Instructions mention both built-in alwaysApply and custom brand alwaysApply
    const instructions = store.buildServerInstructions();
    expect(instructions).toContain("agribank-brand");
    expect(instructions).toContain("penpot-ui-foundations");

    // Override a built-in skill & disable it, then reset to default
    const overridden = store.upsert({
      slug: "mobile-app-ui",
      enabled: false,
      content: "# Custom Mobile Override",
    }, "Alice");
    expect(overridden.isBuiltin).toBe(true);
    expect(overridden.isOverridden).toBe(true);
    expect(overridden.enabled).toBe(false);
    expect(store.getBySlug("mobile-app-ui", { includeDisabled: false })).toBeNull();

    const reset = store.remove("mobile-app-ui");
    expect(reset.reset).toBe(true);
    expect(reset.deleted).toBe(false);
    expect(store.getBySlug("mobile-app-ui")?.isOverridden).toBe(false);
    expect(store.getBySlug("mobile-app-ui")?.enabled).toBe(true);

    // Delete custom skill permanently
    const del = store.remove("agribank-brand");
    expect(del.deleted).toBe(true);
    expect(store.listAll().length).toBe(7);

    // Frontmatter parser
    const parsed = parseSkillMarkdown("---\nname: Brand X\ncategory: brand\nalwaysApply: true\ntags: a, b\n---\n# Hello", "brand-x");
    expect(parsed.slug).toBe("brand-x");
    expect(parsed.alwaysApply).toBe(true);
    expect(parsed.tags).toEqual(["a", "b"]);
    expect(parsed.content).toBe("# Hello");
  });

  test("MCP protocol exposes initialize.instructions, prompts/list+get, resources/list+read, and list_ui_skills/get_ui_skill tools", async () => {
    const db = new Database(":memory:");
    const skills = createMcpSkillsStore({ db });
    skills.upsert({
      slug: "acme-brand",
      name: "Acme Brand",
      category: "brand",
      description: "Acme visual identity",
      alwaysApply: true,
      content: "# Acme Rules\nUse #0F4C81 primary blue.",
    }, "Alice");

    const bridge = createMcpBridge({ publicOrigin: "https://hub.test" });
    const tools = createMcpTools({
      bridge,
      skills,
      publicOrigin: "https://hub.test",
      listCategories: () => [],
      listDesignSlides: () => [],
    });
    const fakeOAuth = {
      authenticateBearer: () => ({ ok: true, user: { id: 1, name: "Alice" } }),
    };
    const protocol = createMcpProtocol({ oauth: fakeOAuth, tools, skills });

    const callRpc = async (method, params = {}) => {
      const req = new Request("https://hub.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer ok" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const res = await protocol.handleRequest(req);
      return await res.json();
    };

    // 1. initialize returns capabilities + dynamic instructions
    const init = await callRpc("initialize", { protocolVersion: "2025-06-18" });
    expect(init.result.capabilities.prompts).toBeDefined();
    expect(init.result.capabilities.resources).toBeDefined();
    expect(init.result.instructions).toContain("acme-brand");
    expect(init.result.instructions).toContain("get_ui_skill");

    // 2. prompts/list & prompts/get
    const prompts = await callRpc("prompts/list");
    expect(prompts.result.prompts.some((p) => p.name === "ui-skill:acme-brand")).toBe(true);
    expect(prompts.result.prompts.some((p) => p.name === "ui-skill:fintech-banking-ui")).toBe(true);

    const promptGet = await callRpc("prompts/get", {
      name: "ui-skill:acme-brand",
      arguments: { brief: "Create checkout screen", slideId: "s-1" },
    });
    expect(promptGet.result.messages[0].content.text).toContain("#0F4C81");
    expect(promptGet.result.messages[0].content.text).toContain("Create checkout screen");
    expect(promptGet.result.messages[0].content.text).toContain("s-1");

    // 3. resources/list & resources/read
    const resources = await callRpc("resources/list");
    expect(resources.result.resources.some((r) => r.uri === "hub://ui-skills/index")).toBe(true);
    expect(resources.result.resources.some((r) => r.uri === "hub://ui-skills/acme-brand")).toBe(true);

    const readIdx = await callRpc("resources/read", { uri: "hub://ui-skills/index" });
    expect(JSON.parse(readIdx.result.contents[0].text).skills.length).toBe(8);

    const readSkill = await callRpc("resources/read", { uri: "hub://ui-skills/acme-brand" });
    expect(readSkill.result.contents[0].text).toContain("#0F4C81");

    // 4. tools/call list_ui_skills & get_ui_skill (ChatGPT compatibility)
    const listTool = await callRpc("tools/call", { name: "list_ui_skills", arguments: { category: "brand" } });
    const listData = JSON.parse(listTool.result.content[0].text);
    expect(listData.total).toBe(1);
    expect(listData.skills[0].slug).toBe("acme-brand");

    const getTool = await callRpc("tools/call", {
      name: "get_ui_skill",
      arguments: { slugs: ["acme-brand", "mobile-app-ui"] },
    });
    const getData = JSON.parse(getTool.result.content[0].text);
    expect(getData.skills).toHaveLength(2);
    expect(getData.skills[0].content).toContain("#0F4C81");
    expect(getData.skills[1].content).toContain("390");
  });

  test("HTTP /api/mcp/skills CRUD + CSRF protection + live visibility on /mcp", async () => {
    const key = await generateSigningKey();
    const certs = startCertsServer([key]);
    const fakePenpot = startFakePenpot();
    const aliceJwt = await signToken(key, claimsFor("alice@hub.test", certs.teamDomain));
    const authHeaders = {
      host: APP_HOST,
      origin: `https://${APP_HOST}`,
      "cf-access-jwt-assertion": aliceJwt,
    };

    const app = await startApp({
      teamDomain: certs.teamDomain,
      usersJson: [{ name: "Alice", emails: ["alice@hub.test"] }],
      env: {
        PENPOT_HOST: "penpot.test",
        PENPOT_PUBLIC_URI: "https://penpot.test",
        PENPOT_INTERNAL_URI: fakePenpot.baseUrl,
        PENPOT_ACCESS_TOKEN: fakePenpot.state.token,
        PENPOT_TEAM_ID: fakePenpot.state.teamId,
      },
    });

    try {
      // Unauthenticated rejected
      const unauth = await fetch(`${app.baseUrl}/api/mcp/skills`, { headers: { host: APP_HOST } });
      expect(unauth.status).toBe(401);

      // GET built-ins
      const resGet = await fetch(`${app.baseUrl}/api/mcp/skills`, { headers: authHeaders });
      expect(resGet.status).toBe(200);
      expect((await resGet.json()).skills.length).toBe(7);

      // POST without Origin rejected (CSRF)
      const csrfFail = await fetch(`${app.baseUrl}/api/mcp/skills`, {
        method: "POST",
        headers: { host: APP_HOST, "cf-access-jwt-assertion": aliceJwt, "content-type": "application/json" },
        body: JSON.stringify({ name: "No Origin", slug: "no-origin", content: "# x" }),
      });
      expect(csrfFail.status).toBe(403);

      // POST custom skill
      const resPost = await fetch(`${app.baseUrl}/api/mcp/skills`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          name: "VNPay Style",
          slug: "vnpay-style",
          category: "brand",
          alwaysApply: true,
          content: "# VNPay Style\nPrimary #005BAA",
        }),
      });
      expect(resPost.status).toBe(201);
      expect((await resPost.json()).skill.slug).toBe("vnpay-style");

      // Create PAT and verify /mcp immediately serves the new custom skill
      const patRes = await fetch(`${app.baseUrl}/api/mcp/tokens`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ name: "Skills Test" }),
      });
      const pat = (await patRes.json()).token.token;

      const mcpInit = await fetch(`${app.baseUrl}/mcp`, {
        method: "POST",
        headers: { host: APP_HOST, "content-type": "application/json", authorization: `Bearer ${pat}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      const initBody = await mcpInit.json();
      expect(initBody.result.instructions).toContain("vnpay-style");

      // PUT update & DELETE cleanup
      const resPut = await fetch(`${app.baseUrl}/api/mcp/skills/vnpay-style`, {
        method: "PUT",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ name: "VNPay Style v2", content: "# Updated" }),
      });
      expect(resPut.status).toBe(200);
      expect((await resPut.json()).skill.name).toBe("VNPay Style v2");

      const resDel = await fetch(`${app.baseUrl}/api/mcp/skills/vnpay-style`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(resDel.status).toBe(200);
      expect((await resDel.json()).deleted).toBe(true);
    } finally {
      await app.stop();
      fakePenpot.stop();
      certs.stop();
    }
  });
});
