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

test('preserves XML-like escape sequences and whitespace as literal cell text', async () => {
  const sheet = await roundTrip(Buffer.from('Code,Value\n001," _x000D_ & <tag> "\n002,_x005F_\n003,_X000D_'));
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['001', ' _x000D_ & <tag> ']);
  assert.deepEqual(sheet.getRow(3).values.slice(1), ['002', '_x005F_']);
  assert.deepEqual(sheet.getRow(4).values.slice(1), ['003', '_X000D_']);
});

test('converts the existing stock period report, including metadata and every row', async () => {
  const bytes = await readFile(new URL('../stock_period_list_15102026.csv', import.meta.url));
  const rows = parseArchivedCsv(bytes, { format: 'stock' });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await archivedCsvToExcel(bytes, { format: 'stock' }));
  const sheet = workbook.worksheets[0];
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

test('uses known headers to select semicolon despite unquoted decimal commas', async () => {
  const headers = 'Purchase Number;Purchase Date;Branch;Supplier Name;Category;Product Name;Unit;PO Qty';
  const csv = Buffer.from(`${'Metadata\n'.repeat(11)}${headers}\n0001;01/01/2026;A;Vendor;Beer;Item;Box;1,50\n0002;02/01/2026;A;Vendor;Beer;Item;Box;2,25`);
  const rows = parseArchivedCsv(csv, { format: 'purchasing' });
  assert.equal(rows[11].length, 8);
  assert.deepEqual(rows[12], ['0001', '01/01/2026', 'A', 'Vendor', 'Beer', 'Item', 'Box', '1,50']);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await archivedCsvToExcel(csv, { format: 'purchasing' }));
  assert.deepEqual(workbook.worksheets[0].getRow(13).values.slice(1), rows[12]);
  assert.throws(() => parseArchivedCsv(Buffer.from(`${'Metadata\n'.repeat(11)}${headers}\n0001;short`), { format: 'purchasing' }), /inconsistent/);
  assert.throws(() => parseArchivedCsv(Buffer.from('Category,Criteria\nA,one,extra'), { format: 'audit' }), /inconsistent/);
});

test('validates sales and audit headers without guessing when structures conflict', () => {
  const sales = ['Branch', 'Sales Date In', 'Visit Purpose', 'Payment Method', 'Menu Category', 'Menu Category Detail', 'Menu', 'Qty', 'Price', 'Subtotal', 'Discount', 'Total After Bill Discount'];
  const text = `Report, metadata\n${sales.join(';')}\nA;date;Dine;Cash;Beer;Detail;Item;1,5;2,5;3,75;0;3,75`;
  const rows = parseArchivedCsv(Buffer.from(text), { format: 'sales' });
  assert.deepEqual(rows[1], sales);
  assert.equal(rows[2][7], '1,5');
  assert.throws(() => parseArchivedCsv(Buffer.from('Category,Category;Criteria,Criteria\nA,B;C,D'), { format: 'audit' }), /ambiguous/);
  assert.throws(() => parseArchivedCsv(Buffer.from('Branch;Sales Date In\nA;date'), { format: 'sales' }), /ambiguous/);
});

test('download uses the report format without a delimiter prompt and preserves the filename stem', async () => {
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;
  const savedCreate = URL.createObjectURL;
  const savedRevoke = URL.revokeObjectURL;
  let blob;
  const link = { click() {}, remove() {} };
  try {
    globalThis.document = { createElement: () => link, body: { appendChild() {} } };
    globalThis.window = { prompt: () => { throw new Error('unexpected prompt'); } };
    URL.createObjectURL = (value) => { blob = value; return 'blob:test'; };
    URL.revokeObjectURL = () => {};
    await downloadArchivedCsvAsExcel(new Response('Category;Criteria;Score\nA;001;1,50\nB;002;2,50'), 'Report.CSV', 'audit');
    assert.equal(link.download, 'Report.xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await blob.arrayBuffer());
    assert.deepEqual(workbook.worksheets[0].getRow(2).values.slice(1), ['A', '001', '1,50']);
    await assert.rejects(downloadArchivedCsvAsExcel(new Response('', { status: 404 }), 'missing.csv'), /unavailable/);
  } finally {
    globalThis.document = savedDocument;
    globalThis.window = savedWindow;
    URL.createObjectURL = savedCreate;
    URL.revokeObjectURL = savedRevoke;
  }
});
