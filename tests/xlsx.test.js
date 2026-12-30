import { describe, expect, test } from "bun:test";
import JSZip from "jszip";
import { columnLetters, columnNumber, openWorkbook, parseCell } from "../src/xlsx.js";
import { makeXlsx } from "./fixtures/make-xlsx.js";

const edited = async (changes) => {
  const workbook = await openWorkbook(await makeXlsx());
  const result = await workbook.edit(changes);
  const bytes = await workbook.toBytes();
  return { result, bytes, workbook: await openWorkbook(bytes), zip: await JSZip.loadAsync(bytes) };
};
const refuses = async (change, message) => {
  const workbook = await openWorkbook(await makeXlsx());
  await expect(workbook.edit([change])).rejects.toThrow(message);
};

test("cell addresses", () => {
  for (const [letters, number] of [["A", 1], ["Z", 26], ["AA", 27], ["XFD", 16384]]) {
    expect(columnNumber(letters)).toBe(number);
    expect(columnLetters(number)).toBe(letters);
  }
  expect(parseCell("$b$12")).toEqual({ column: 2, row: 12, ref: "B12" });
  for (const bad of ["12", "B0", "XFE1", "A1048577", ""]) expect(() => parseCell(bad)).toThrow("not a cell address");
});

describe("read", () => {
  test("values, rich text, dates, booleans, formulas and merges", async () => {
    const workbook = await openWorkbook(await makeXlsx());
    expect(workbook.sheets()).toEqual([{ name: "Rules", lastRow: 6, lastColumn: "C" }, { name: "Tiers", lastRow: 2, lastColumn: "B" }]);
    expect(workbook.read()).toMatchObject({
      sheet: "Rules", nextRow: null, mergedCells: ["A1:C1"], formulas: { B4: "=SUM(B3:B3)" },
      rows: [
        { row: 1, cells: { A: "Quy tắc tích điểm" } },
        { row: 3, cells: { A: "BR01", B: 10, C: "2026-12-31" } },
        { row: 4, cells: { A: "Điểm", B: 10 } },
        { row: 6, cells: { C: true } },
      ],
    });
  });
  test("parts, ranges, search, unknown sheet", async () => {
    const workbook = await openWorkbook(await makeXlsx());
    expect(workbook.read({ maxRows: 2 }).nextRow).toBe(4);
    expect(workbook.read({ startRow: 4 }).rows.map((row) => row.row)).toEqual([4, 6]);
    expect(workbook.read({ range: "B3:C3" }).rows).toEqual([{ row: 3, cells: { B: 10, C: "2026-12-31" } }]);
    expect(workbook.search("gold")).toEqual({ totalMatches: 1, matches: [{ sheet: "Tiers", cell: "A2", value: "Gold" }] });
    expect(() => workbook.read({ sheet: "Nope" })).toThrow("Sheets: Rules, Tiers");
  });
  test("refuses files that are not workbooks", async () => {
    await expect(openWorkbook(Buffer.from("hello"))).rejects.toThrow("not a readable .xlsx");
    const zip = new JSZip();
    zip.file("a.txt", "x");
    await expect(openWorkbook(await zip.generateAsync({ type: "uint8array" }))).rejects.toThrow("not a readable .xlsx");
  });
});

describe("edit", () => {
  test("changes, adds and empties cells, keeping order and formatting", async () => {
    const { workbook, zip } = await edited([
      { sheet: "Rules", cell: "A1", value: " <Mới> & \"đẹp\"\nx" },
      { sheet: "Rules", cell: "B3", value: 25 },
      { sheet: "Rules", cell: "C3", value: "2027-01-02" },
      { sheet: "Rules", cell: "C6", value: null },
      { sheet: "Rules", cell: "A6", value: "007" },
      { sheet: "Rules", cell: "B5", formula: "=B3*2", styleFrom: "B4" },
      { sheet: "Rules", cell: "A9", value: false },
    ]);
    const { rows, formulas } = workbook.read();
    expect(rows).toEqual([
      { row: 1, cells: { A: " <Mới> & \"đẹp\"\nx" } },
      { row: 3, cells: { A: "BR01", B: 25, C: "2027-01-02" } },
      { row: 4, cells: { A: "Điểm", B: null } },
      { row: 5, cells: { B: null } },
      { row: 6, cells: { A: "007" } },
      { row: 9, cells: { A: false } },
    ]);
    expect(formulas).toEqual({ B4: "=SUM(B3:B3)", B5: "=B3*2" });
    const xml = await zip.file("xl/worksheets/sheet1.xml").async("string");
    expect([...xml.matchAll(/<row r="(\d+)"/g)].map((m) => Number(m[1]))).toEqual([1, 3, 4, 5, 6, 9]);
    expect([...xml.matchAll(/<c r="([A-Z]+6)"/g)].map((m) => m[1])).toEqual(["A6", "C6"]);
    expect(xml).toContain('<c r="A1" s="1" t="inlineStr">');
    expect(xml).toContain('<c r="B5" s="1"><f>B3*2</f></c>');
    expect(xml).not.toContain('xmlns=""');
  });

  test("never leaves old formula results or an outdated calculation chain", async () => {
    const { result, zip } = await edited([{ sheet: "Rules", cell: "B3", value: 99 }]);
    expect(result.pendingFormulas).toBe(1);
    expect(await zip.file("xl/workbook.xml").async("string")).toContain('fullCalcOnLoad="1"');
    expect(zip.file("xl/calcChain.xml")).toBeNull();
    expect(await zip.file("[Content_Types].xml").async("string")).not.toContain("calcChain");
    expect(await zip.file("xl/_rels/workbook.xml.rels").async("string")).not.toContain("calcChain");
  });

  test("leaves the parts it did not touch byte for byte", async () => {
    const before = await JSZip.loadAsync(await makeXlsx());
    const { zip } = await edited([{ sheet: "Rules", cell: "B3", value: 1 }]);
    for (const part of ["xl/styles.xml", "xl/sharedStrings.xml", "xl/worksheets/sheet2.xml", "xl/tables/table1.xml"]) {
      expect(await zip.file(part).async("string")).toBe(await before.file(part).async("string"));
    }
  });

  test("refuses changes that would corrupt or silently lose something", async () => {
    await refuses({ sheet: "Rules", cell: "B1", value: "x" }, "hidden inside the merged cell A1:C1");
    await refuses({ sheet: "Tiers", cell: "A1", value: "Level" }, "header of an Excel table");
    await refuses({ sheet: "Rules", cell: "B3" }, "either value or formula");
    await refuses({ sheet: "Rules", cell: "B3", value: 1, formula: "=1" }, "either value or formula");
    await refuses({ sheet: "Rules", cell: "B3", value: "a\u0001" }, "cannot store");
    await refuses({ sheet: "Rules", cell: "B3", value: Infinity }, "number");
    const workbook = await openWorkbook(await makeXlsx());
    await expect(workbook.edit([{ sheet: "Rules", cell: "B3", value: 1 }, { sheet: "rules", cell: "$B$3", value: 2 }])).rejects.toThrow("changed twice");
  });
});
