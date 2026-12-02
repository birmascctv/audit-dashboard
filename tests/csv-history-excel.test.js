import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { archivedCsvToExcel, downloadArchivedCsvAsExcel, parseArchivedCsv } from '../src/utils/csvHistoryExcel.js';

async function roundTrip(bytes) {
  const original = Buffer.from(bytes);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await archivedCsvToExcel(bytes));
  assert.deepEqual(Buffer.from(bytes), original);
  return workbook.worksheets[0];
}

for (const delimiter of [',', ';', '\t']) {
  test(`converts ${JSON.stringify(delimiter)} archives without changing values`, async () => {
    const text = [
      'Report metadata',
      ['Code', 'Price', 'Description', 'Empty'].join(delimiter),
      ['00042', '"1.234,50"', '"Line 1\r\nLine 2 ""quoted"""', ''].join(delimiter),
      ['00003', '0', `"contains${delimiter}delimiter"`, '=1+1'].join(delimiter),
      '',
    ].join('\r\n');
    const sheet = await roundTrip(Buffer.from(`\ufeff${text}`, 'utf8'));
    assert.deepEqual(sheet.getRow(1).values.slice(1), ['Report metadata']);
    assert.deepEqual(sheet.getRow(2).values.slice(1), ['Code', 'Price', 'Description', 'Empty']);
    assert.deepEqual(sheet.getRow(3).values.slice(1), ['00042', '1.234,50', 'Line 1\r\nLine 2 "quoted"', '']);
    assert.deepEqual(sheet.getRow(4).values.slice(1), ['00003', '0', `contains${delimiter}delimiter`, '=1+1']);
  });
}

test('converts BOM-marked UTF-16 little and big endian', async () => {
  const le = Buffer.from('\ufeffCode;Name\n001;Kopi', 'utf16le');
  const be = Buffer.from(le);
  be.swap16();
  for (const bytes of [le, be]) {
    const sheet = await roundTrip(bytes);
    assert.deepEqual(sheet.getRow(2).values.slice(1), ['001', 'Kopi']);
  }
});

test('converts the existing stock period report, including metadata and every row', async () => {
  const bytes = await readFile(new URL('../stock_period_list_15102026.csv', import.meta.url));
  const rows = parseArchivedCsv(bytes);
  const sheet = await roundTrip(bytes);
  assert.equal(sheet.rowCount, rows.length);
  for (let i = 0; i < rows.length; i++) {
    assert.deepEqual(sheet.getRow(i + 1).values.slice(1), rows[i]);
  }
});

test('rejects malformed, ambiguous, unsupported and unrepresentable archives', () => {
  const encode = (s) => Buffer.from(s);
  assert.throws(() => parseArchivedCsv(encode('"unterminated')), /malformed/);
  assert.throws(() => parseArchivedCsv(encode('a,b;c\nd,e;f')), /ambiguous/);
  assert.throws(() => parseArchivedCsv(encode('a;b\nc;d\ne;1,50')), /ambiguous/);
  assert.throws(() => parseArchivedCsv(Buffer.from([0xff, 0x80])), /encoding/);
  assert.throws(() => parseArchivedCsv(encode(`a\n${'x'.repeat(32768)}`)), /represent/);
  assert.throws(() => parseArchivedCsv(encode('a\0b')), /represent/);
  assert.throws(() => parseArchivedCsv(encode('a\x7fb')), /represent/);
  assert.throws(() => parseArchivedCsv(Buffer.alloc(0)), /empty/);
});

test('allows an explicit delimiter and legacy encoding when automatic detection is uncertain', () => {
  assert.deepEqual(parseArchivedCsv(Buffer.from('a;b\nc;1,50'), { delimiter: ';' }), [['a', 'b'], ['c', '1,50']]);
  assert.deepEqual(parseArchivedCsv(Buffer.from([0x4e, 0x61, 0x6d, 0x65, 0x0a, 0x63, 0x61, 0x66, 0xe9]), { encoding: 'windows-1252' }), [['Name'], ['café']]);
});

test('download prompts for an ambiguous delimiter and preserves the filename stem', async () => {
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;
  const savedCreate = URL.createObjectURL;
  const savedRevoke = URL.revokeObjectURL;
  let blob;
  const link = { click() {}, remove() {} };
  try {
    globalThis.document = { createElement: () => link, body: { appendChild() {} } };
    globalThis.window = { prompt: () => 'semicolon' };
    URL.createObjectURL = (value) => { blob = value; return 'blob:test'; };
    URL.revokeObjectURL = () => {};
    await downloadArchivedCsvAsExcel(new Response('code;amount\n001;1,50'), 'Report.CSV');
    assert.equal(link.download, 'Report.xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await blob.arrayBuffer());
    assert.deepEqual(workbook.worksheets[0].getRow(2).values.slice(1), ['001', '1,50']);
    await assert.rejects(downloadArchivedCsvAsExcel(new Response('', { status: 404 }), 'missing.csv'), /unavailable/);
  } finally {
    globalThis.document = savedDocument;
    globalThis.window = savedWindow;
    URL.createObjectURL = savedCreate;
    URL.revokeObjectURL = savedRevoke;
  }
});
