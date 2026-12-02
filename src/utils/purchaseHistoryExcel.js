import { parse } from 'csv-parse/browser/esm/sync';

function delimiterAtHeader(text) {
  const header = text.split(/\r\n|\n|\r/)[11] || '';
  return [',', ';', '\t', '|'].map((delimiter) => {
    let count = 0, quoted = false;
    for (let i = 0; i < header.length; i++) {
      if (header[i] === '"') {
        if (quoted && header[i + 1] === '"') i++;
        else quoted = !quoted;
      } else if (header[i] === delimiter && !quoted) count++;
    }
    return { delimiter, count };
  }).sort((a, b) => b.count - a.count)[0].delimiter;
}

export async function purchaseHistoryExcel(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const rows = parse(text, { bom: true, delimiter: delimiterAtHeader(text), relax_column_count: true });
  if (rows.length > 1048576 || rows.some((row) => row.length > 16384)) {
    throw new Error('CSV exceeds Excel worksheet size limits.');
  }
  if (rows.some((row) => row.some((value) => value.length > 32767 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(value)))) {
    throw new Error('CSV contains values Excel cannot represent without changes.');
  }
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Purchase history');
  for (const row of rows) sheet.addRow(row);
  return workbook.xlsx.writeBuffer();
}
