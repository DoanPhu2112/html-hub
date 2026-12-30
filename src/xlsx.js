// Reads and edits .xlsx workbooks in place: only the changed cells are rewritten, so styles, widths, merges,
// validations, pictures and everything else in the package stay as Excel saved them.
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import JSZip from "jszip";

const MAX_XML_BYTES = 60 * 1024 * 1024;
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const MAX_CELL_CHARS = 32_767;
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SEARCH_MAX_MATCHES = 50;

/** A problem with the workbook or the request; its message is safe to show. */
export class XlsxError extends Error {}

export function columnNumber(letters) {
  let number = 0;
  for (const char of letters) number = number * 26 + char.charCodeAt(0) - 64;
  return number;
}

export function columnLetters(number) {
  let letters = "";
  for (let n = number; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

export function parseCell(ref) {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(String(ref ?? "").trim().toUpperCase());
  const column = match ? columnNumber(match[1]) : 0;
  const row = match ? Number(match[2]) : 0;
  if (!match || column > MAX_COLUMN || row > MAX_ROW) throw new XlsxError(`"${ref}" is not a cell address like B12`);
  return { column, row, ref: `${match[1]}${row}` };
}

export function parseRange(value) {
  const [from, to = from, extra] = String(value ?? "").split(":");
  if (extra !== undefined) throw new XlsxError(`"${value}" is not a range like A1:F20`);
  const a = parseCell(from);
  const b = parseCell(to);
  return { top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row), left: Math.min(a.column, b.column), right: Math.max(a.column, b.column) };
}

const inside = (range, row, column) => row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;

function* children(node, name) {
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (!name || child.localName === name)) yield child;
  }
}
const childOf = (node, name) => children(node, name).next().value ?? null;

function parseXml(source, part) {
  const fail = (message) => { throw new Error(message); };
  try {
    const doc = new DOMParser({ errorHandler: { warning() {}, error: fail, fatalError: fail } }).parseFromString(source.replace(/^\ufeff/, ""), "text/xml");
    if (doc?.documentElement) return doc;
  } catch {}
  throw new XlsxError(`This workbook is damaged (${part} cannot be read)`);
}

/** A new element in the same namespace (and with the same prefix) as the rest of the part. */
function element(doc, name) {
  const root = doc.documentElement;
  return doc.createElementNS(root.namespaceURI, root.prefix ? `${root.prefix}:${name}` : name);
}

/** Text of a shared or inline string; phonetic hints (rPh) are not part of it. */
function richText(node) {
  let text = "";
  for (const child of children(node)) {
    if (child.localName === "t") text += child.textContent;
    else if (child.localName === "r") text += childOf(child, "t")?.textContent ?? "";
  }
  return text;
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const isDateFormat = (code) => /[ymdhs]/i.test(code.replace(/"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "").replace(/general/gi, ""));

function dateStyles(doc) {
  const dates = new Set();
  if (!doc) return dates;
  const custom = new Map();
  for (const format of children(childOf(doc.documentElement, "numFmts"), "numFmt")) custom.set(Number(format.getAttribute("numFmtId")), format.getAttribute("formatCode") || "");
  let index = 0;
  for (const style of children(childOf(doc.documentElement, "cellXfs"), "xf")) {
    const id = Number(style.getAttribute("numFmtId") || 0);
    if (custom.has(id) ? isDateFormat(custom.get(id)) : BUILTIN_DATE_FORMATS.has(id)) dates.add(index);
    index += 1;
  }
  return dates;
}

const DAY_MS = 86_400_000;
const epoch = (date1904) => (date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30));

function serialToIso(serial, date1904) {
  const date = new Date(epoch(date1904) + Math.round(serial * 86_400) * 1000);
  if (Number.isNaN(date.getTime())) return serial;
  const iso = date.toISOString();
  if (serial >= 0 && serial < 1) return iso.slice(11, 19);
  return Number.isInteger(serial) ? iso.slice(0, 10) : iso.slice(0, 19);
}

function isoToSerial(value, date1904) {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(value)) return null;
  const time = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : `${value}Z`);
  return Number.isNaN(time) ? null : (time - epoch(date1904)) / DAY_MS;
}

const resolveTarget = (part, target) => {
  if (target.startsWith("/")) return target.slice(1);
  const segments = part.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== ".") segments.push(segment);
  }
  return segments.join("/");
};

export async function openWorkbook(bytes) {
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new XlsxError("This file is not a readable .xlsx workbook. It may be damaged or password-protected.");
  }
  let total = 0;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (!/\.(xml|rels)$/i.test(name)) continue;
    total += entry._data?.uncompressedSize || 0; // JSZip has no public accessor for the size
    if (total > MAX_XML_BYTES) throw new XlsxError("This workbook is too large to work on here");
  }

  const docs = new Map();
  const changed = new Set();
  async function load(part) {
    if (!docs.has(part)) {
      const entry = zip.file(part);
      let source = null;
      try {
        source = entry && await entry.async("string");
      } catch {
        throw new XlsxError("This workbook is damaged and cannot be read");
      }
      docs.set(part, source === null ? null : parseXml(source, part));
    }
    return docs.get(part);
  }
  async function relations(part) {
    const slash = part.lastIndexOf("/");
    const doc = await load(`${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`);
    return [...children(doc?.documentElement, "Relationship")].filter((rel) => rel.getAttribute("TargetMode") !== "External").map((rel) => ({
      id: rel.getAttribute("Id"), type: (rel.getAttribute("Type") || "").split("/").pop(), target: resolveTarget(part, rel.getAttribute("Target") || ""), node: rel,
    }));
  }

  const main = (await relations("")).find((rel) => rel.type === "officeDocument")?.target || "xl/workbook.xml";
  const workbook = await load(main);
  if (workbook?.documentElement.localName !== "workbook") throw new XlsxError("This file is not a readable .xlsx workbook");
  const workbookRels = await relations(main);
  const date1904 = ["1", "true"].includes(childOf(workbook.documentElement, "workbookPr")?.getAttribute("date1904") || "");
  const related = (type) => workbookRels.find((rel) => rel.type === type)?.target;
  const strings = related("sharedStrings") ? [...children((await load(related("sharedStrings")))?.documentElement, "si")].map(richText) : [];
  const dates = dateStyles(related("styles") ? await load(related("styles")) : null);

  const sheets = [];
  for (const node of children(childOf(workbook.documentElement, "sheets"), "sheet")) {
    const id = node.getAttributeNS(REL_NS, "id") || [...Array(node.attributes.length).keys()].map((i) => node.attributes.item(i)).find((attribute) => attribute.localName === "id" && attribute.prefix)?.value;
    const rel = workbookRels.find((item) => item.id === id);
    if (rel?.type !== "worksheet") continue; // chart sheets hold no cells
    const doc = await load(rel.target);
    if (!doc) throw new XlsxError("This workbook is damaged (a sheet is missing)");
    sheets.push({ name: node.getAttribute("name"), hidden: ["hidden", "veryHidden"].includes(node.getAttribute("state") || ""), part: rel.target, doc });
  }
  if (!sheets.length) throw new XlsxError("This workbook has no worksheets");

  /** Every cell in order. Positions are optional in the format: a missing one follows the previous. */
  function* cells(sheet) {
    let row = 0;
    for (const rowNode of children(childOf(sheet.doc.documentElement, "sheetData"), "row")) {
      row = Number(rowNode.getAttribute("r")) || row + 1;
      let column = 0;
      for (const node of children(rowNode, "c")) {
        const ref = node.getAttribute("r");
        column = ref ? parseCell(ref).column : column + 1;
        yield { row, column, node, rowNode };
      }
    }
  }

  function cellValue(node) {
    const type = node.getAttribute("t");
    if (type === "inlineStr") return richText(childOf(node, "is"));
    const raw = childOf(node, "v")?.textContent;
    if (raw === undefined || raw === null || raw === "") return null;
    if (type === "s") return strings[Number(raw)] ?? null;
    if (type === "b") return raw === "1";
    if (type === "str" || type === "e" || type === "d") return raw;
    const number = Number(raw);
    if (Number.isNaN(number)) return raw;
    return dates.has(Number(node.getAttribute("s") || 0)) ? serialToIso(number, date1904) : number;
  }

  function formulaOf(node, masters) {
    const formula = childOf(node, "f");
    if (!formula) return null;
    if (formula.textContent) return `=${formula.textContent}`;
    const master = masters.get(formula.getAttribute("si"));
    return master ? `(same formula as ${master}, shifted)` : "(formula)";
  }

  function sharedMasters(sheet) {
    const masters = new Map();
    for (const { row, column, node } of cells(sheet)) {
      const formula = childOf(node, "f");
      if (formula?.getAttribute("t") === "shared" && formula.textContent) masters.set(formula.getAttribute("si"), `${columnLetters(column)}${row}`);
    }
    return masters;
  }

  const merges = (sheet) => [...children(childOf(sheet.doc.documentElement, "mergeCells"), "mergeCell")].map((node) => node.getAttribute("ref"));

  function findSheet(name) {
    if (name === undefined || name === null || name === "") return sheets.find((sheet) => !sheet.hidden) || sheets[0];
    const wanted = String(name).toLowerCase();
    const sheet = sheets.find((item) => item.name.toLowerCase() === wanted);
    if (!sheet) throw new XlsxError(`There is no sheet named "${name}". Sheets: ${sheets.map((item) => item.name).join(", ")}`);
    return sheet;
  }

  function size(sheet) {
    let lastRow = 0;
    let lastColumn = 0;
    for (const { row, column, node } of cells(sheet)) {
      if (!node.firstChild) continue; // styled but empty
      lastRow = Math.max(lastRow, row);
      lastColumn = Math.max(lastColumn, column);
    }
    return { lastRow, lastColumn: lastColumn ? columnLetters(lastColumn) : null };
  }

  async function tableHeaders(sheet) {
    const headers = [];
    for (const rel of await relations(sheet.part)) {
      if (rel.type !== "table") continue;
      const table = (await load(rel.target))?.documentElement;
      if (!table || table.getAttribute("headerRowCount") === "0") continue;
      const range = parseRange(table.getAttribute("ref"));
      headers.push({ ...range, bottom: range.top });
    }
    return headers;
  }

  return {
    sheets: () => sheets.map((sheet) => ({ name: sheet.name, ...(sheet.hidden ? { hidden: true } : {}), ...size(sheet) })),

    /** Non-empty cells, row by row. Stops at maxRows rows or maxChars characters and says where to go on. */
    read({ sheet: name, range, startRow = 1, maxRows = 200, maxChars = 60_000 } = {}) {
      const sheet = findSheet(name);
      const area = range ? parseRange(range) : { top: 1, bottom: MAX_ROW, left: 1, right: MAX_COLUMN };
      const from = Math.max(area.top, startRow);
      const masters = sharedMasters(sheet);
      const rows = [];
      const formulas = {};
      let nextRow = null;
      let chars = 0;
      for (const { row, column, node } of cells(sheet)) {
        if (row < from || !inside(area, row, column)) continue;
        const value = cellValue(node);
        const formula = formulaOf(node, masters);
        if (value === null && !formula) continue;
        if (rows.at(-1)?.row !== row) {
          if (rows.length >= maxRows || (rows.length && chars > maxChars)) { nextRow = row; break; }
          rows.push({ row, cells: {} });
        }
        rows.at(-1).cells[columnLetters(column)] = value;
        if (formula) formulas[`${columnLetters(column)}${row}`] = formula;
        chars += String(value ?? "").length + (formula?.length ?? 0) + 8;
      }
      const last = nextRow === null ? area.bottom : nextRow - 1;
      return {
        sheet: sheet.name, ...size(sheet), rows, formulas, nextRow,
        mergedCells: merges(sheet).filter((ref) => { const m = parseRange(ref); return m.bottom >= from && m.top <= last && m.right >= area.left && m.left <= area.right; }),
      };
    },

    search(query, name) {
      const needle = String(query).toLowerCase();
      const matches = [];
      let totalMatches = 0;
      for (const sheet of name ? [findSheet(name)] : sheets) {
        for (const { row, column, node } of cells(sheet)) {
          const value = cellValue(node);
          if (value === null || !String(value).toLowerCase().includes(needle)) continue;
          totalMatches += 1;
          if (matches.length < SEARCH_MAX_MATCHES) matches.push({ sheet: sheet.name, cell: `${columnLetters(column)}${row}`, value });
        }
      }
      return { totalMatches, matches };
    },

    /** Sets cells, all or nothing. Returns how many formulas now wait for Excel to recalculate them. */
    async edit(changes) {
      const plan = [];
      const seen = new Set();
      const headers = new Map();
      for (const [index, change] of changes.entries()) {
        const at = `changes[${index}]`;
        const sheet = findSheet(change?.sheet);
        const cell = parseCell(change?.cell);
        const key = `${sheet.part}!${cell.ref}`;
        if (seen.has(key)) throw new XlsxError(`${at}: ${cell.ref} is changed twice`);
        seen.add(key);
        const hasFormula = change.formula !== undefined;
        if (hasFormula === (change.value !== undefined)) throw new XlsxError(`${at}: give either value or formula`);
        if (hasFormula && (typeof change.formula !== "string" || !change.formula.replace(/^=/, "").trim())) throw new XlsxError(`${at}: formula must be text like =SUM(A1:A5)`);
        if (!hasFormula && change.value !== null && !["string", "boolean"].includes(typeof change.value) && !Number.isFinite(change.value)) throw new XlsxError(`${at}: value must be text, a number, true/false or null`);
        const text = hasFormula ? change.formula : change.value;
        if (typeof text === "string") {
          if (text.length > MAX_CELL_CHARS) throw new XlsxError(`${at}: a cell holds at most ${MAX_CELL_CHARS} characters`);
          if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(text) || !text.isWellFormed()) throw new XlsxError(`${at}: the text contains characters Excel cannot store`);
        }
        const merge = merges(sheet).find((ref) => inside(parseRange(ref), cell.row, cell.column));
        if (merge && merge.split(":")[0].replaceAll("$", "") !== cell.ref) throw new XlsxError(`${at}: ${cell.ref} is hidden inside the merged cell ${merge}; change ${merge.split(":")[0]} instead`);
        if (!headers.has(sheet)) headers.set(sheet, await tableHeaders(sheet));
        if (headers.get(sheet).some((range) => inside(range, cell.row, cell.column))) throw new XlsxError(`${at}: ${cell.ref} is the header of an Excel table; rename it in Excel instead`);
        plan.push({ at, sheet, cell, change, hasFormula, style: change.styleFrom === undefined ? null : parseCell(change.styleFrom) });
      }

      const indexes = new Map();
      for (const sheet of new Set(plan.map((item) => item.sheet))) {
        const map = new Map();
        const rowNodes = new Map();
        for (const item of cells(sheet)) map.set(`${columnLetters(item.column)}${item.row}`, item.node);
        let row = 0;
        for (const node of children(childOf(sheet.doc.documentElement, "sheetData"), "row")) {
          row = Number(node.getAttribute("r")) || row + 1;
          rowNodes.set(row, node);
        }
        indexes.set(sheet, { map, rowNodes });
      }
      for (const { at, sheet, cell } of plan) {
        const formula = childOf(indexes.get(sheet).map.get(cell.ref), "f");
        // Other cells depend on this one's formula text, so replacing it alone would corrupt them.
        if (formula?.getAttribute("ref") && formula.getAttribute("ref") !== cell.ref) throw new XlsxError(`${at}: ${cell.ref} holds a formula shared with ${formula.getAttribute("ref")}; change it in Excel instead`);
      }

      for (const { sheet, cell, change, hasFormula, style } of plan) {
        const { map, rowNodes } = indexes.get(sheet);
        const { doc } = sheet;
        let node = map.get(cell.ref);
        if (!node && !hasFormula && change.value === null) continue;
        if (!node) {
          // Write positions down first: an inserted cell would shift the ones that have none.
          let rowNode = rowNodes.get(cell.row);
          if (!rowNode) {
            for (const [number, existing] of rowNodes) if (!existing.getAttribute("r")) existing.setAttribute("r", String(number));
            rowNode = element(doc, "row");
            rowNode.setAttribute("r", String(cell.row));
            let before = null;
            let nearest = Infinity;
            for (const [number, existing] of rowNodes) if (number > cell.row && number < nearest) { nearest = number; before = existing; }
            childOf(doc.documentElement, "sheetData").insertBefore(rowNode, before);
            rowNodes.set(cell.row, rowNode);
          }
          rowNode.removeAttribute("spans");
          node = element(doc, "c");
          node.setAttribute("r", cell.ref);
          let before = null;
          let column = 0;
          for (const other of children(rowNode, "c")) {
            column = other.getAttribute("r") ? parseCell(other.getAttribute("r")).column : column + 1;
            other.setAttribute("r", `${columnLetters(column)}${cell.row}`);
            if (column > cell.column) before ??= other;
          }
          rowNode.insertBefore(node, before);
          map.set(cell.ref, node);
        }
        if (style) {
          const source = map.get(style.ref)?.getAttribute("s");
          if (source) node.setAttribute("s", source);
          else node.removeAttribute("s");
        }
        for (const name of ["t", "cm", "vm"]) node.removeAttribute(name);
        while (node.firstChild) node.removeChild(node.firstChild);
        const add = (name, text) => { const child = element(doc, name); child.appendChild(doc.createTextNode(text)); node.appendChild(child); return child; };
        const { value } = change;
        const serial = typeof value === "string" && dates.has(Number(node.getAttribute("s") || 0)) ? isoToSerial(value, date1904) : null;
        if (hasFormula) add("f", change.formula.replace(/^=/, ""));
        else if (typeof value === "boolean") { node.setAttribute("t", "b"); add("v", value ? "1" : "0"); }
        else if (typeof value === "number" || serial !== null) add("v", String(serial ?? value));
        else if (typeof value === "string" && value !== "") {
          node.setAttribute("t", "inlineStr");
          const holder = element(doc, "is");
          const text = element(doc, "t");
          text.setAttribute("xml:space", "preserve");
          text.appendChild(doc.createTextNode(value.replace(/\r\n?/g, "\n")));
          holder.appendChild(text);
          node.appendChild(holder);
        }
        const dimension = childOf(doc.documentElement, "dimension"); // optional, and now possibly wrong
        if (dimension) doc.documentElement.removeChild(dimension);
        changed.add(sheet.part);
      }

      // Stored formula results may depend on the changed cells. A missing result is better than a wrong one.
      let pendingFormulas = 0;
      for (const sheet of sheets) {
        for (const { node } of cells(sheet)) {
          if (!childOf(node, "f")) continue;
          pendingFormulas += 1;
          const result = childOf(node, "v");
          if (result) { node.removeChild(result); changed.add(sheet.part); }
          node.removeAttribute("t");
        }
      }
      if (pendingFormulas) {
        const root = workbook.documentElement;
        let calc = childOf(root, "calcPr");
        if (!calc) {
          calc = element(workbook, "calcPr");
          const later = ["oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr", "smartTagTypes", "webPublishing", "fileRecoveryPr", "webPublishObjects", "extLst"];
          root.insertBefore(calc, [...children(root)].find((child) => later.includes(child.localName)) ?? null);
        }
        calc.setAttribute("fullCalcOnLoad", "1");
        changed.add(main);
      }
      // The calculation chain lists formula cells; Excel rebuilds it, but reports damage when it is out of date.
      const chain = workbookRels.find((rel) => rel.type === "calcChain");
      if (chain && zip.file(chain.target)) {
        zip.remove(chain.target);
        const slash = main.lastIndexOf("/");
        chain.node.parentNode.removeChild(chain.node);
        changed.add(`${main.slice(0, slash + 1)}_rels/${main.slice(slash + 1)}.rels`);
        const types = await load("[Content_Types].xml");
        for (const item of [...children(types?.documentElement, "Override")]) if (item.getAttribute("PartName") === `/${chain.target}`) types.documentElement.removeChild(item);
        changed.add("[Content_Types].xml");
      }
      return { pendingFormulas };
    },

    async toBytes() {
      const serializer = new XMLSerializer();
      for (const part of changed) {
        const source = serializer.serializeToString(docs.get(part));
        zip.file(part, source.startsWith("<?xml") ? source : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${source}`);
      }
      return Buffer.from(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
    },
  };
}
