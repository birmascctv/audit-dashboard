import { parse } from 'csv-parse/browser/esm/sync';

const normalizeHeader = (value) => value.trim().toLowerCase().replace(/[\s_.-]+/g, '');
const purchaseHeaders = ['purchasenumber', 'purchasedate', 'branch', 'suppliername', 'category', 'productname', 'unit', 'poqty'];
const salesHeaders = ['branch', 'salesdatein', 'visitpurpose', 'paymentmethod', 'menucategory', 'menucategorydetail', 'menu', 'qty', 'price', 'subtotal', 'discount', 'totalafterbilldiscount'];
const stockHeaders = ['branch', 'location', 'productname', 'productcode', 'category', 'subcategory', 'defaultunit', 'subcategory', 'bookedqty', 'stockqty', 'stockvalue'];

function reportHeader(rows, format) {
  for (let index = 0; index < rows.length; index++) {
    const header = rows[index].map(normalizeHeader);
    const has = (names) => names.every((name) => header.includes(name));
    if (format === 'purchasing' && index === 11 && has(purchaseHeaders)) return index;
    if (format === 'sales' && has(salesHeaders)) return index;
    if (format === 'stock' && index === 8 && header.length === stockHeaders.length && stockHeaders.every((name, i) => header[i] === name)) return index;
    if (format === 'audit' && index < 15) {
      const category = header.findIndex((name) => name.includes('category') || name.includes('kategori'));
      if (category >= 0 && header.some((name, i) => i !== category && /criteria|kriteria|indikator|item|score|nilai|skor|poin|hasil/.test(name))) return index;
    }
  }
  return -1;
}

export function parseArchivedCsv(bytes, options = {}) {
  const data = new Uint8Array(bytes);
  let encoding = 'utf-8';
  if (data[0] === 0xff && data[1] === 0xfe) encoding = 'utf-16le';
  else if (data[0] === 0xfe && data[1] === 0xff) encoding = 'utf-16be';
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(data);
  } catch {
    throw new Error('Unsupported or invalid CSV encoding.');
  }
  if (!text.length) throw new Error('The archived CSV is empty.');

  const candidates = [];
  for (const delimiter of [',', ';', '\t', '|']) {
    try {
      const sample = parse(text, { bom: true, delimiter, relax_column_count: true, to_line: 40 });
      if (options.format) {
        const header = reportHeader(sample, options.format);
        if (header >= 0) candidates.push({ delimiter, header });
      } else {
        const widths = new Map();
        for (const row of sample) {
          if (row.length > 1 && row.some((value) => value.trim())) widths.set(row.length, (widths.get(row.length) || 0) + 1);
        }
        if (widths.size) candidates.push({ delimiter, header: null });
      }
    } catch {
      // Another delimiter may parse the file correctly.
    }
  }
  if (!options.format && !candidates.length) {
    try {
      const singleColumn = parse(text, { bom: true, delimiter: ',', relax_column_count: true });
      if (singleColumn.every((row) => row.length === 1)) candidates.push({ delimiter: ',', header: null });
    } catch {}
  }
  if (candidates.length !== 1) {
    throw new Error('CSV format or delimiter is ambiguous or malformed; no file was downloaded.');
  }
  let rows;
  try {
    rows = parse(text, { bom: true, delimiter: candidates[0].delimiter, relax_column_count: true });
  } catch {
    throw new Error('The archived CSV is malformed.');
  }
  if (options.format) {
    const header = reportHeader(rows, options.format);
    if (header !== candidates[0].header || rows.slice(header + 1).some((row) =>
      row.some((value) => value.trim()) && row.length !== rows[header].length)) {
      throw new Error('CSV report has inconsistent columns; no file was downloaded.');
    }
  }
  if (rows.length > 1048576 || rows.some((row) => row.length > 16384)) {
    throw new Error('CSV exceeds Excel worksheet size limits.');
  }
  if (rows.some((row) => row.some((value) => value.length > 32767 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/.test(value)))) {
    throw new Error('CSV contains values Excel cannot represent without changes.');
  }
  return rows;
}

export async function archivedCsvToExcel(bytes, options) {
  const rows = parseArchivedCsv(bytes, options);
  const { Zip, ZipDeflate, strToU8 } = await import('fflate');
  const chunks = [];
  let zipError;
  const zip = new Zip((error, chunk) => {
    if (error) zipError = error;
    else chunks.push(chunk);
  });
  const add = (name, content) => {
    const file = new ZipDeflate(name);
    zip.add(file);
    file.push(strToU8(content), true);
  };
  add('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>');
  add('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>');
  add('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>');
  const sheet = new ZipDeflate('xl/worksheets/sheet1.xml');
  zip.add(sheet);
  sheet.push(strToU8('<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'), false);
  const escape = (value) => value.replace(/_([xX])([0-9a-fA-F]{4})_/g, '_x005F_$1$2_')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
  const column = (index) => {
    let result = '';
    for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result;
    return result;
  };
  let stringIndex = 0;
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i].map((_, j) => `<c r="${column(j)}${i + 1}" t="s"><v>${stringIndex++}</v></c>`).join('');
    sheet.push(strToU8(`<row r="${i + 1}">${cells}</row>`), false);
  }
  sheet.push(strToU8('</sheetData></worksheet>'), true);
  const strings = new ZipDeflate('xl/sharedStrings.xml');
  zip.add(strings);
  strings.push(strToU8('<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'), false);
  for (const row of rows) {
    strings.push(strToU8(row.map((value) => `<si><t xml:space="preserve">${escape(value)}</t></si>`).join('')), false);
  }
  strings.push(strToU8('</sst>'), true);
  zip.end();
  if (zipError) throw zipError;
  const output = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

export async function downloadArchivedCsvAsExcel(response, filename, format) {
  if (!response.ok) throw new Error(`Original archive unavailable (HTTP ${response.status}).`);
  const bytes = await response.arrayBuffer();
  const output = await archivedCsvToExcel(bytes, { format });
  const url = URL.createObjectURL(new Blob([output], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(filename || 'report').replace(/\.csv$/i, '')}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
