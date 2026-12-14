import { describe, expect, test } from "bun:test";
import { normalizeFigmaDocument } from "../src/figma/normalize.js";
import { buildPenpotArchive, ROOT_FRAME_ID } from "../src/figma/to-penpot.js";
import { readZipEntries, writeZipEntries } from "../src/figma/zip.js";
import { validatePenpotArchive } from "../src/figma/index.js";

// Valid 1x1 PNG
const TINY_PNG = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8pQAAAAASUVORK5CYII=",
  "base64",
));

function commandsBlobTriangle() {
  const buf = new ArrayBuffer(1 + 8 + 1 + 8 + 1 + 8 + 1);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let o = 0;
  u8[o++] = 1; dv.setFloat32(o, 0, true); dv.setFloat32(o + 4, 0, true); o += 8;
  u8[o++] = 2; dv.setFloat32(o, 40, true); dv.setFloat32(o + 4, 0, true); o += 8;
  u8[o++] = 2; dv.setFloat32(o, 20, true); dv.setFloat32(o + 4, 30, true); o += 8;
  u8[o++] = 0;
  return u8;
}

describe("Figma -> Penpot 2.19.5 Level 2 converter", () => {
  test("converts pages, Auto Layout flex order, vectors, booleans, text runs, images, components/variants, tokens, and interactions", () => {
    const imgHashHex = "0102030405060708090a0b0c0d0e0f1011121314";
    const imgHashBytes = Uint8Array.from(imgHashHex.match(/../g).map((h) => parseInt(h, 16)));
    const svgHashHex = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const svgHashBytes = Uint8Array.from(svgHashHex.match(/../g).map((h) => parseInt(h, 16)));

    const message = {
      blobs: [{ bytes: commandsBlobTriangle() }],
      nodeChanges: [
        { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Banking Kit" },
        // Visible Page 1
        { guid: { sessionID: 0, localID: 1 }, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" }, type: "CANVAS", name: "Screens", backgroundColor: { r: 0.95, g: 0.96, b: 0.98, a: 1 } },
        // Internal canvas with variables & styles
        { guid: { sessionID: 0, localID: 2 }, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "\"" }, type: "CANVAS", name: "Internal Only Canvas", internalOnly: true },

        // Flex Auto Layout Frame (VERTICAL) with 2 children: Top Header ("!") then Bottom Footer ("\"")
        {
          guid: { sessionID: 1, localID: 10 },
          parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
          type: "FRAME",
          name: "Home Screen",
          size: { x: 390, y: 844 },
          transform: { m00: 1, m01: 0, m02: 100, m10: 0, m11: 1, m12: 50 },
          stackMode: "VERTICAL",
          stackSpacing: 16,
          stackHorizontalPadding: 20,
          stackVerticalPadding: 24,
          stackPrimaryAlignItems: "MIN",
          stackCounterAlignItems: "STRETCH",
          fillPaints: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }],
          effects: [
            { type: "DROP_SHADOW", color: { r: 0, g: 0, b: 0, a: 0.15 }, offset: { x: 0, y: 8 }, radius: 16, spread: 0, visible: true },
            { type: "BACKGROUND_BLUR", radius: 10, visible: true },
          ],
        },
        // Child 1: Rich Text with custom missing font + bold run
        {
          guid: { sessionID: 1, localID: 11 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "!" },
          type: "TEXT",
          name: "Heading",
          size: { x: 350, y: 40 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 24 },
          fontName: { family: "SF Pro Display", style: "Bold" },
          fontSize: 24,
          lineHeight: { value: 120, units: "PERCENT" },
          textAlignHorizontal: "LEFT",
          textAutoResize: "HEIGHT",
          stackChildAlignSelf: "STRETCH",
          fillPaints: [{ type: "SOLID", color: { r: 0.1, g: 0.1, b: 0.1, a: 1 }, opacity: 1, visible: true }],
          textData: {
            characters: "Hello World",
            characterStyleIDs: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1],
            styleOverrideTable: [{ styleID: 1, fontName: { family: "Inter", style: "Regular" }, fontSize: 18 }],
          },
        },
        // Child 2: Rounded Rect with PNG image fill + linear gradient + interaction to Screen 2
        {
          guid: { sessionID: 1, localID: 12 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "\"" },
          type: "ROUNDED_RECTANGLE",
          name: "Hero Banner",
          size: { x: 350, y: 120 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 80 },
          rectangleTopLeftCornerRadius: 12,
          rectangleTopRightCornerRadius: 12,
          rectangleBottomRightCornerRadius: 4,
          rectangleBottomLeftCornerRadius: 4,
          fillPaints: [
            { type: "IMAGE", image: { hash: imgHashBytes }, imageScaleMode: "FILL", opacity: 1, visible: true },
            {
              type: "GRADIENT_ANGULAR",
              stops: [
                { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
                { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
              ],
              transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
              opacity: 0.5,
              visible: true,
            },
          ],
          strokePaints: [{ type: "SOLID", color: { r: 0.8, g: 0.8, b: 0.8, a: 1 }, opacity: 1, visible: true }],
          strokeWeight: 2,
          strokeAlign: "INSIDE",
          prototypeInteractions: [
            {
              event: { interactionType: "ON_CLICK" },
              actions: [{ transitionNodeID: { sessionID: 1, localID: 20 }, transitionType: "SMART_ANIMATE", transitionDuration: 0.25, navigationType: "NAVIGATE" }],
            },
          ],
        },
        // Child 3: Vector + SVG image rect + Boolean op + Ellipse with arc
        {
          guid: { sessionID: 1, localID: 13 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "#" },
          type: "VECTOR",
          name: "Triangle Icon",
          size: { x: 40, y: 30 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 220 },
          fillGeometry: [{ commandsBlob: 0, windingRule: "NONZERO" }],
          fillPaints: [{ type: "SOLID", color: { r: 0, g: 0.5, b: 1, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 1, localID: 14 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "$" },
          type: "BOOLEAN_OPERATION",
          name: "Badge Cutout",
          booleanOperation: "SUBTRACT",
          size: { x: 40, y: 30 },
          transform: { m00: 1, m01: 0, m02: 80, m10: 0, m11: 1, m12: 220 },
          fillGeometry: [{ commandsBlob: 0 }],
          fillPaints: [{ type: "SOLID", color: { r: 1, g: 0.2, b: 0.2, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 1, localID: 15 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "%" },
          type: "ELLIPSE",
          name: "Progress Ring",
          size: { x: 48, y: 48 },
          transform: { m00: 1, m01: 0, m02: 140, m10: 0, m11: 1, m12: 220 },
          arcData: { startingAngle: 0, endingAngle: Math.PI, innerRadius: 0.6 },
          fillPaints: [{ type: "SOLID", color: { r: 0, g: 0.8, b: 0.4, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 1, localID: 16 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "&" },
          type: "RECTANGLE",
          name: "Safe SVG Logo",
          size: { x: 40, y: 40 },
          transform: { m00: 1, m01: 0, m02: 200, m10: 0, m11: 1, m12: 220 },
          fillPaints: [{ type: "IMAGE", image: { hash: svgHashBytes }, imageScaleMode: "FIT", opacity: 1, visible: true }],
        },

        // Screen 2 (prototype destination) + Component Set (Variant) + Instance with override + External missing instance
        {
          guid: { sessionID: 1, localID: 20 },
          parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "\"" },
          type: "FRAME",
          name: "Detail Screen",
          size: { x: 390, y: 844 },
          transform: { m00: 1, m01: 0, m02: 560, m10: 0, m11: 1, m12: 50 },
        },
        {
          guid: { sessionID: 1, localID: 30 },
          parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "#" },
          type: "FRAME",
          isStateGroup: true,
          name: "Button",
          size: { x: 200, y: 80 },
          transform: { m00: 1, m01: 0, m02: 1000, m10: 0, m11: 1, m12: 50 },
        },
        {
          guid: { sessionID: 1, localID: 31 },
          parentIndex: { guid: { sessionID: 1, localID: 30 }, position: "!" },
          type: "SYMBOL",
          name: "State=Primary",
          size: { x: 120, y: 44 },
          transform: { m00: 1, m01: 0, m02: 10, m10: 0, m11: 1, m12: 10 },
          fillPaints: [{ type: "SOLID", color: { r: 0.1, g: 0.4, b: 0.9, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 1, localID: 32 },
          overrideKey: { sessionID: 1, localID: 32 },
          parentIndex: { guid: { sessionID: 1, localID: 31 }, position: "!" },
          type: "TEXT",
          name: "Label",
          size: { x: 100, y: 20 },
          transform: { m00: 1, m01: 0, m02: 10, m10: 0, m11: 1, m12: 12 },
          fontName: { family: "Inter", style: "SemiBold" },
          fontSize: 14,
          textData: { characters: "Default CTA" },
        },
        // Instance overriding Label text
        {
          guid: { sessionID: 1, localID: 40 },
          parentIndex: { guid: { sessionID: 1, localID: 20 }, position: "!" },
          type: "INSTANCE",
          name: "Confirm Button",
          size: { x: 160, y: 44 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 40 },
          symbolData: {
            symbolID: { sessionID: 1, localID: 31 },
            symbolOverrides: [
              { guidPath: { guids: [{ sessionID: 1, localID: 32 }] }, textData: { characters: "Pay Now" } },
            ],
          },
        },
        // Missing external library instance
        {
          guid: { sessionID: 1, localID: 41 },
          parentIndex: { guid: { sessionID: 1, localID: 20 }, position: "\"" },
          type: "INSTANCE",
          name: "External Icon",
          size: { x: 24, y: 24 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 100 },
          symbolData: { symbolID: { sessionID: 99, localID: 999 } },
        },

        // Variable Set (2 modes: Light / Dark) + Color + Float + Alias
        {
          guid: { sessionID: 2, localID: 1 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "!" },
          type: "VARIABLE_SET",
          name: "Theme",
          key: "set-theme",
          variableSetModes: [
            { id: { sessionID: 2, localID: 10 }, name: "Light" },
            { id: { sessionID: 2, localID: 11 }, name: "Dark" },
          ],
        },
        {
          guid: { sessionID: 2, localID: 2 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "\"" },
          type: "VARIABLE",
          name: "brand/primary",
          key: "var-brand",
          variableSetID: { assetRef: { key: "set-theme" } },
          variableResolvedType: "COLOR",
          variableDataValues: {
            entries: [
              { modeID: { sessionID: 2, localID: 10 }, variableData: { dataType: "COLOR", value: { colorValue: { r: 0.78, g: 0.19, b: 0.30, a: 1 } } } },
              { modeID: { sessionID: 2, localID: 11 }, variableData: { dataType: "COLOR", value: { colorValue: { r: 0.95, g: 0.35, b: 0.45, a: 1 } } } },
            ],
          },
        },
        {
          guid: { sessionID: 2, localID: 3 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "#" },
          type: "VARIABLE",
          name: "surface/cta",
          key: "var-cta",
          variableSetID: { assetRef: { key: "set-theme" } },
          variableResolvedType: "COLOR",
          variableDataValues: {
            entries: [
              { modeID: { sessionID: 2, localID: 10 }, variableData: { dataType: "ALIAS", value: { alias: { assetRef: { key: "var-brand" } } } } },
              { modeID: { sessionID: 2, localID: 11 }, variableData: { dataType: "ALIAS", value: { alias: { assetRef: { key: "var-brand" } } } } },
            ],
          },
        },
        {
          guid: { sessionID: 2, localID: 4 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "$" },
          type: "VARIABLE",
          name: "radius/md",
          key: "var-rad",
          variableSetID: { assetRef: { key: "set-theme" } },
          variableResolvedType: "FLOAT",
          variableScopes: ["CORNER_RADIUS"],
          variableDataValues: {
            entries: [
              { modeID: { sessionID: 2, localID: 10 }, variableData: { dataType: "FLOAT", value: { floatValue: 8 } } },
              { modeID: { sessionID: 2, localID: 11 }, variableData: { dataType: "FLOAT", value: { floatValue: 12 } } },
            ],
          },
        },
        // Paint & Text styles
        {
          guid: { sessionID: 3, localID: 1 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "%" },
          type: "RECTANGLE",
          styleType: "FILL",
          name: "Brand/Crimson",
          fillPaints: [{ type: "SOLID", color: { r: 0.78, g: 0.19, b: 0.30, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 3, localID: 2 },
          parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "&" },
          type: "TEXT",
          styleType: "TEXT",
          name: "Heading/H1",
          fontName: { family: "Inter", style: "Bold" },
          fontSize: 32,
          lineHeight: { value: 125, units: "PERCENT" },
        },
      ],
    };

    const unsafeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><script>alert(1)</script><rect width="40" height="40" fill="red" onclick="evil()"/></svg>`;
    const zipEntries = new Map([
      [`images/${imgHashHex}`, TINY_PNG],
      [`images/${svgHashHex}`, new TextEncoder().encode(unsafeSvg)],
    ]);

    const normalized = normalizeFigmaDocument(message, zipEntries, { file_name: "Banking Kit" });
    const { fileId, entries, report } = buildPenpotArchive(normalized, { figmaSchemaVersion: 110 });
    const penpotZip = writeZipEntries(entries);
    const validated = validatePenpotArchive(penpotZip);
    expect(validated.fileName).toBe("Banking Kit");
    expect(validated.pageCount).toBe(1);

    const outMap = readZipEntries(penpotZip, { verifyCrc: true });
    const jsonAt = (name) => JSON.parse(new TextDecoder().decode(outMap.get(name)));

    // Report stats & warnings
    expect(report.stats.pages).toBe(1);
    expect(report.stats.images).toBe(2);
    expect(report.stats.booleans).toBe(1);
    expect(report.stats.vectors).toBe(2); // Triangle + Progress Ring arc
    expect(report.stats.components).toBe(1);
    expect(report.stats.variants).toBe(1);
    expect(report.stats.instances).toBe(2);
    expect(report.stats.tokens).toBe(6); // 3 vars x 2 modes
    expect(report.stats.tokenSets).toBe(2);
    expect(report.stats.interactions).toBe(1);
    expect(report.stats.colors).toBe(1);
    expect(report.stats.typographies).toBe(1);
    expect(report.missingFonts).toEqual(["SF Pro Display"]);
    const warnCodes = new Set(report.warnings.map((w) => w.code));
    expect(warnCodes.has("GRADIENT_FALLBACK")).toBe(true);
    expect(warnCodes.has("BACKGROUND_BLUR_FALLBACK")).toBe(true);
    expect(warnCodes.has("SMART_ANIMATE_FALLBACK")).toBe(true);
    expect(warnCodes.has("EXTERNAL_COMPONENT_DETACHED")).toBe(true);

    // SVG was sanitized before embedding in objects/*.svg
    const svgObjKey = [...outMap.keys()].find((k) => k.startsWith("objects/") && k.endsWith(".svg"));
    expect(svgObjKey).toBeTruthy();
    const storedSvg = new TextDecoder().decode(outMap.get(svgObjKey));
    expect(storedSvg).not.toContain("<script");
    expect(storedSvg).not.toContain("onclick");

    // Verify Flex child order is reversed for Penpot 2.19.5 (last element = first flex item "Heading")
    const shapeEntries = [...outMap.keys()].filter((k) => k.startsWith(`files/${fileId}/pages/`) && k.split("/").length === 5);
    const shapesByName = new Map();
    const shapesById = new Map();
    for (const k of shapeEntries) {
      const s = jsonAt(k);
      shapesByName.set(s.name, s);
      shapesById.set(s.id, s);
    }
    expect(shapesById.has(ROOT_FRAME_ID)).toBe(true);
    const home = shapesByName.get("Home Screen");
    expect(home.layout).toBe("flex");
    expect(home.layoutFlexDir).toBe("column");
    const lastFlexChild = shapesById.get(home.shapes[home.shapes.length - 1]);
    expect(lastFlexChild.name).toBe("Heading");
    // In a VERTICAL flex parent, AlignSelf=STRETCH fills horizontal (cross axis), while HEIGHT text hugs vertically
    expect(lastFlexChild.layoutItemHSizing).toBe("fill");
    expect(lastFlexChild.layoutItemVSizing).toBe("auto");

    // Verify rich text runs
    expect(lastFlexChild.content.children[0].children[0].children).toHaveLength(2);
    expect(lastFlexChild.content.children[0].children[0].children[1].text).toBe("World");

    // Verify instance text override applied inside expanded Confirm Button
    const confirmBtn = shapesByName.get("Confirm Button");
    expect(confirmBtn.shapes).toHaveLength(1);
    const confirmLabel = shapesById.get(confirmBtn.shapes[0]);
    expect(confirmLabel.content.children[0].children[0].children[0].text).toBe("Pay Now");

    // Verify Boolean op + Prototype interaction destination
    const cutout = shapesByName.get("Badge Cutout");
    expect(cutout.type).toBe("bool");
    expect(cutout.boolType).toBe("difference");
    expect(cutout.content.length).toBeGreaterThan(0);

    const hero = shapesByName.get("Hero Banner");
    const detail = shapesByName.get("Detail Screen");
    expect(hero.interactions[0].actionType).toBe("navigate");
    expect(hero.interactions[0].destination).toBe(detail.id);
    expect(hero.interactions[0].animation.animationType).toBe("dissolve");

    // Verify W3C DTCG tokens.json with themes & alias
    const tokens = jsonAt(`files/${fileId}/tokens.json`);
    expect(tokens["Theme/Light"].brand.primary.$type).toBe("color");
    expect(tokens["Theme/Light"].surface.cta.$value).toBe("{brand.primary}");
    expect(tokens["Theme/Dark"].radius.md.$value).toBe("12px");
    expect(tokens.$themes).toHaveLength(2);
  });

  test("prunes hidden subtrees inside expanded instances (respecting visible:true overrides) and un-nests top-level SECTIONs for viewport culling", () => {
    const message = {
      blobs: [],
      nodeChanges: [
        { guid: { sessionID: 0, localID: 0 }, type: "DOCUMENT", name: "Perf Test" },
        { guid: { sessionID: 0, localID: 1 }, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "!" }, type: "CANVAS", name: "Admin" },
        { guid: { sessionID: 0, localID: 2 }, parentIndex: { guid: { sessionID: 0, localID: 0 }, position: "\"" }, type: "CANVAS", name: "Internal", internalOnly: true },
        // Symbol with 2 children: one hidden slot (remains hidden) and one hidden slot overridden visible=true
        { guid: { sessionID: 5, localID: 1 }, parentIndex: { guid: { sessionID: 0, localID: 2 }, position: "!" }, type: "SYMBOL", name: "Button", size: { x: 100, y: 40 } },
        { guid: { sessionID: 5, localID: 2 }, overrideKey: { sessionID: 5, localID: 2 }, parentIndex: { guid: { sessionID: 5, localID: 1 }, position: "!" }, type: "RECTANGLE", name: "UnusedHiddenIcon", visible: false, size: { x: 16, y: 16 } },
        { guid: { sessionID: 5, localID: 3 }, overrideKey: { sessionID: 5, localID: 3 }, parentIndex: { guid: { sessionID: 5, localID: 1 }, position: "\"" }, type: "RECTANGLE", name: "ToggledOnIcon", visible: false, size: { x: 16, y: 16 } },
        // Top-level SECTION containing 2 screens at offset (500, 200)
        {
          guid: { sessionID: 1, localID: 10 },
          parentIndex: { guid: { sessionID: 0, localID: 1 }, position: "!" },
          type: "SECTION",
          name: "H · Admin Screens",
          size: { x: 4000, y: 2000 },
          transform: { m00: 1, m01: 0, m02: 500, m10: 0, m11: 1, m12: 200 },
          fillPaints: [{ type: "SOLID", color: { r: 0.94, g: 0.95, b: 0.96, a: 1 }, opacity: 1, visible: true }],
        },
        {
          guid: { sessionID: 1, localID: 11 },
          parentIndex: { guid: { sessionID: 1, localID: 10 }, position: "!" },
          type: "FRAME",
          name: "Screen A",
          size: { x: 1440, y: 900 },
          transform: { m00: 1, m01: 0, m02: 40, m10: 0, m11: 1, m12: 60 },
        },
        {
          guid: { sessionID: 1, localID: 12 },
          parentIndex: { guid: { sessionID: 1, localID: 11 }, position: "!" },
          type: "INSTANCE",
          name: "CTA",
          size: { x: 100, y: 40 },
          transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 20 },
          symbolData: {
            symbolID: { sessionID: 5, localID: 1 },
            symbolOverrides: [
              { guidPath: { guids: [{ sessionID: 5, localID: 3 }] }, visible: true },
            ],
          },
        },
      ],
    };

    const normalized = normalizeFigmaDocument(message, new Map(), { file_name: "Perf Test" });
    expect(normalized.stats.prunedHiddenInstanceNodes).toBe(1);
    const { fileId, entries, report } = buildPenpotArchive(normalized);
    expect(report.stats.prunedHiddenNodes).toBe(1);
    expect(report.stats.unnestedSections).toBe(1);

    const out = readZipEntries(writeZipEntries(entries));
    const shapes = [...out.keys()]
      .filter((k) => k.startsWith(`files/${fileId}/pages/`) && k.split("/").length === 5)
      .map((k) => JSON.parse(new TextDecoder().decode(out.get(k))));
    const byName = new Map(shapes.map((s) => [s.name, s]));
    const root = shapes.find((s) => s.id === ROOT_FRAME_ID);

    // Section backdrop + Screen A are both top-level under Root Frame
    expect(byName.has("[Section] H · Admin Screens")).toBe(true);
    expect(byName.get("[Section] H · Admin Screens").blocked).toBe(true);
    const screenA = byName.get("Screen A");
    expect(screenA.parentId).toBe(ROOT_FRAME_ID);
    expect(root.shapes).toContain(screenA.id);
    // World coordinates preserved: section(500, 200) + screenA(40, 60) = (540, 260)
    expect(screenA.x).toBe(540);
    expect(screenA.y).toBe(260);
    // Unused hidden slot pruned; overridden visible=true slot kept!
    expect(byName.has("UnusedHiddenIcon")).toBe(false);
    expect(byName.has("ToggledOnIcon")).toBe(true);
  });
});
