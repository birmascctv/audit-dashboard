import { parse } from 'csv-parse/browser/esm/sync';

function conversionError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function parseArchivedCsv(bytes, options = {}) {
  const data = new Uint8Array(bytes);
  let encoding = options.encoding || 'utf-8';
  if (!options.encoding && data[0] === 0xff && data[1] === 0xfe) encoding = 'utf-16le';
  else if (!options.encoding && data[0] === 0xfe && data[1] === 0xff) encoding = 'utf-16be';
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(data);
  } catch {
    throw conversionError('Unsupported or invalid CSV encoding.', 'encoding');
  }
  if (!text.length) throw new Error('The archived CSV is empty.');

  const candidates = [];
  for (const delimiter of options.delimiter ? [options.delimiter] : [',', ';', '\t', '|']) {
    try {
      const rows = parse(text, { bom: true, delimiter, relax_column_count: true });
      const widths = new Map();
      for (const row of rows) {
        if (row.length > 1) widths.set(row.length, (widths.get(row.length) || 0) + 1);
      }
      const score = Math.max(0, ...widths.values());
      candidates.push({ rows, score });
    } catch {
      // Another delimiter may parse the file correctly.
    }
  }
  if (!candidates.length) throw new Error('The archived CSV is malformed.');
  candidates.sort((a, b) => b.score - a.score);
  if (candidates[1]?.score) {
    throw conversionError('The CSV delimiter is ambiguous; no file was downloaded.', 'delimiter');
  }
  const rows = candidates[0].rows;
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
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Report');
  for (const row of rows) sheet.addRow(row);
  const output = await workbook.xlsx.writeBuffer();
  if (!rows.some((row) => row.some((value) => value.includes('\r')))) return output;
  // XML normalizes literal carriage returns, so encode them as character references.
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(output);
  const strings = zip.file('xl/sharedStrings.xml');
  if (!strings) throw new Error('Could not preserve carriage returns in the Excel file.');
  zip.file('xl/sharedStrings.xml', (await strings.async('string')).replace(/\r/g, '&#13;'));
  return zip.generateAsync({ type: 'uint8array' });
}

export async function downloadArchivedCsvAsExcel(response, filename) {
  if (!response.ok) throw new Error(`Original archive unavailable (HTTP ${response.status}).`);
  const bytes = await response.arrayBuffer();
  const options = {};
  let output;
  while (!output) {
    try {
      output = await archivedCsvToExcel(bytes, options);
    } catch (error) {
      if (error.code === 'delimiter' && !options.delimiter) {
        const answer = window.prompt('CSV delimiter is ambiguous. Enter comma, semicolon, tab, or pipe. Choose Cancel to stop.');
        const delimiters = { comma: ',', semicolon: ';', tab: '\t', pipe: '|' };
        if (!answer || !delimiters[answer.trim().toLowerCase()]) throw error;
        options.delimiter = delimiters[answer.trim().toLowerCase()];
      } else if (error.code === 'encoding' && !options.encoding) {
        const answer = window.prompt('CSV encoding is not valid UTF-8. Enter its encoding (for example windows-1252, utf-16le or utf-16be), or Cancel to stop.');
        if (!answer) throw error;
        options.encoding = answer.trim().toLowerCase();
      } else {
        throw error;
      }
    }
  }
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
