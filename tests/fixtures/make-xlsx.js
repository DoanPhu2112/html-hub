// A small workbook written part by part: styles, shared strings, a date, formulas, a merge, a table and a calc chain.
import JSZip from "jszip";

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006";
const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";

export async function makeXlsx({ title = "Quy tắc tích điểm" } = {}) {
  const zip = new JSZip();
  const add = (name, xml) => zip.file(name, HEAD + xml);
  add("[Content_Types].xml", `<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${TYPE}.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="${TYPE}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="${TYPE}.sharedStrings+xml"/><Override PartName="/xl/calcChain.xml" ContentType="${TYPE}.calcChain+xml"/><Override PartName="/xl/tables/table1.xml" ContentType="${TYPE}.table+xml"/></Types>`);
  add("_rels/.rels", `<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  add("xl/workbook.xml", `<workbook ${NS}><sheets><sheet name="Rules" sheetId="1" r:id="rId1"/><sheet name="Tiers" sheetId="2" r:id="rId2"/></sheets></workbook>`);
  add("xl/_rels/workbook.xml.rels", `<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId4" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId5" Type="${REL}/calcChain" Target="calcChain.xml"/></Relationships>`);
  add("xl/styles.xml", `<styleSheet ${NS}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`);
  add("xl/sharedStrings.xml", `<sst ${NS} count="3" uniqueCount="3"><si><t>${title}</t></si><si><r><t>BR</t></r><r><rPr><b/></rPr><t>01</t></r></si><si><t>Điểm</t></si></sst>`);
  // A1:C1 merged title; row 3: code, points, date; row 4: total. Row 6 is far below.
  add("xl/worksheets/sheet1.xml", `<worksheet ${NS}><dimension ref="A1:C6"/><sheetData><row r="1" spans="1:3"><c r="A1" s="1" t="s"><v>0</v></c><c r="B1" s="1"/><c r="C1" s="1"/></row><row r="3" spans="1:3"><c r="A3" t="s"><v>1</v></c><c r="B3"><v>10</v></c><c r="C3" s="2"><v>46387</v></c></row><row r="4" spans="1:3"><c r="A4" s="1" t="s"><v>2</v></c><c r="B4" s="1"><f>SUM(B3:B3)</f><v>10</v></c></row><row r="6"><c r="C6" t="b"><v>1</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells></worksheet>`);
  add("xl/worksheets/sheet2.xml", `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Tier</t></is></c><c r="B1" t="inlineStr"><is><t>Min</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Gold</t></is></c><c r="B2"><v>1000</v></c></row></sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>`);
  add("xl/worksheets/_rels/sheet2.xml.rels", `<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`);
  add("xl/tables/table1.xml", `<table ${NS} id="1" name="Tiers" displayName="TierTable" ref="A1:B2"><autoFilter ref="A1:B2"/><tableColumns count="2"><tableColumn id="1" name="Tier"/><tableColumn id="2" name="Min"/></tableColumns></table>`);
  add("xl/calcChain.xml", `<calcChain ${NS}><c r="B4" i="1"/></calcChain>`);
  return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
}
