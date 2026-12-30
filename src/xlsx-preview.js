// The sheets of an .xlsx workbook as plain HTML tables: values, merged cells and formulas, without Excel's formatting.
import { escapeHtml, PreviewError } from "./document-preview.js";
import { columnLetters, columnNumber, openWorkbook, parseRange, XlsxError } from "./xlsx.js";

const MAX_ROWS = 1000;
const MAX_COLUMNS = 100;

const CSS = `
  main.xlsx { max-width: none; padding: 20px 20px 60px; }
  main.xlsx nav { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
  main.xlsx nav a { padding: 2px 12px; border: 1px solid var(--line); border-radius: 6px; text-decoration: none; }
  main.xlsx section { scroll-margin-top: 60px; margin-bottom: 40px; }
  main.xlsx h2 { font-size: 18px; border: 0; margin: 0; }
  main.xlsx table { font-size: 14px; line-height: 1.4; }
  main.xlsx th { color: var(--muted); font-weight: 400; text-align: center; }
  main.xlsx td { min-width: 60px; max-width: 420px; white-space: pre-wrap; }
  main.xlsx td.number { text-align: right; font-variant-numeric: tabular-nums; }
  main.xlsx .muted { color: var(--muted); }
`;

export async function renderXlsx(buffer) {
  try {
    const workbook = await openWorkbook(buffer);
    const sheets = workbook.sheets();
    const label = (sheet) => `${escapeHtml(sheet.name)}${sheet.hidden ? ' <span class="muted">(hidden sheet)</span>' : ""}`;
    const nav = sheets.length > 1 ? `<nav>${sheets.map((sheet, index) => `<a href="#sheet-${index + 1}">${label(sheet)}</a>`).join("")}</nav>` : "";
    return {
      css: CSS,
      body: nav + sheets.map((sheet, index) => `<section id="sheet-${index + 1}"><h2>${label(sheet)}</h2>${renderSheet(workbook, sheet)}</section>`).join("\n"),
    };
  } catch (error) {
    if (error instanceof XlsxError) throw new PreviewError(error.message);
    throw error;
  }
}

function renderSheet(workbook, { name, lastRow, lastColumn }) {
  if (!lastRow) return '<p class="muted">This sheet is empty.</p>';
  const allColumns = columnNumber(lastColumn);
  const bottom = Math.min(lastRow, MAX_ROWS);
  const right = Math.min(allColumns, MAX_COLUMNS);
  const { rows, formulas, mergedCells } = workbook.read({ sheet: name, range: `A1:${columnLetters(right)}${bottom}`, maxRows: MAX_ROWS, maxChars: Infinity });
  const values = new Map(rows.map((row) => [row.row, row.cells]));

  const spans = new Map();
  const covered = new Set();
  for (const ref of mergedCells) {
    const area = parseRange(ref.replaceAll("$", ""));
    const [endRow, endColumn] = [Math.min(area.bottom, bottom), Math.min(area.right, right)];
    for (let row = area.top; row <= endRow; row += 1) for (let column = area.left; column <= endColumn; column += 1) covered.add(`${columnLetters(column)}${row}`);
    const start = `${columnLetters(area.left)}${area.top}`;
    covered.delete(start);
    spans.set(start, ` rowspan="${endRow - area.top + 1}" colspan="${endColumn - area.left + 1}"`);
  }

  const columns = Array.from({ length: right }, (_, index) => columnLetters(index + 1));
  const cell = (row, column) => {
    const ref = `${column}${row}`;
    if (covered.has(ref)) return "";
    const value = values.get(row)?.[column] ?? null;
    const formula = formulas[ref] ? `=${formulas[ref].replace(/^=/, "")}` : null;
    // A formula without a stored result waits for Excel to calculate it.
    const content = value !== null ? escapeHtml(value) : formula ? `<span class="muted">${escapeHtml(formula)}</span>` : "";
    return `<td${spans.get(ref) ?? ""}${typeof value === "number" ? ' class="number"' : ""}${formula ? ` title="${escapeHtml(formula)}"` : ""}>${content}</td>`;
  };
  const body = Array.from({ length: bottom }, (_, index) => `<tr><th>${index + 1}</th>${columns.map((column) => cell(index + 1, column)).join("")}</tr>`).join("\n");
  const cut = lastRow > bottom || allColumns > right
    ? `<p class="muted">Showing the first ${bottom} of ${lastRow} rows and ${right} of ${allColumns} columns. Download the file to see everything.</p>` : "";
  return `${cut}<table><thead><tr><th></th>${columns.map((column) => `<th>${column}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table>`;
}
