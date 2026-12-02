import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { parsePurchasingCsv } from '../purchasingCsv.js';
import { purchaseHistoryExcel } from '../src/utils/purchaseHistoryExcel.js';
import ExcelJS from 'exceljs';
import { purchaseHistoryClearHandler, purchaseHistoryRemovalHandler } from '../purchasingHistoryRoutes.js';
import { captureStockSnapshot } from '../stockSnapshots.js';
import {
  calculateHolidayWindow, ensurePurchasingSchema, insertPurchaseHistoryRows,
  isExcludedPurchasingCategory, getPurchaseHistoryReport, putPurchaseArchiveChunk,
  finishPurchaseArchive, listPurchaseHistoryImports, removePurchaseHistoryImport, clearPurchaseHistory,
} from '../purchasingStore.js';
import {
  DEFAULT_PURCHASING_SETTINGS, getPurchasingPlanner, saveHolidayAdjustment,
  savePurchasingProductSettings, savePurchasingSettings, saveSupplierSettings,
} from '../purchasingPlanner.js';

function csv(header = 'Purchase Number,Purchase Date,Required Date,Branch,Supplier Name,Cost Center,Project,Product Code,Category,Sub Category,Product Name,Unit,PO Qty,Pricelist Price,Price,Discount,VAT,Total,Notes,Additional Info,Receipt Qty,Status') {
  return `report title\n\n\n\n\n\n\n\n\n\n\n${header}\nPO-1,12/11/2026,13/11/2026,Sudirman,Vendor A,CC,Project,SKU-1,DRINKS,BEER,Product A,Carton @ 24 Can,2,100,90,0,0,180,Note,Info,2,Closed\n`;
}

function fixture() {
  const stock = new DatabaseSync(':memory:');
  const sales = new DatabaseSync(':memory:');
  stock.exec(`
    CREATE TABLE stores(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE products(id TEXT PRIMARY KEY,product_title TEXT,varian TEXT,category TEXT,sku TEXT,default_unit TEXT);
    CREATE TABLE store_stocks(store_id TEXT,product_id TEXT,stock_qty REAL,observed_stock_qty REAL,last_synced TEXT,PRIMARY KEY(store_id,product_id));
    CREATE TABLE stock_snapshots(store_id TEXT,product_id TEXT,business_date TEXT,stock_qty REAL,PRIMARY KEY(store_id,product_id,business_date));
    INSERT INTO stores VALUES ('s','Sudirman');
    INSERT INTO products VALUES ('p','Product A','Variant A','DRINKS','SKU-1','Can');
    INSERT INTO store_stocks VALUES ('s','p',40,40,'2026-11-12T10:00:00Z');
    INSERT INTO stock_snapshots VALUES ('s','p','2026-11-09',2);
  `);
  sales.exec('CREATE TABLE sales_transactions(branch TEXT,menu TEXT,sales_date_in TEXT,qty REAL,total_after_bill_discount REAL)');
  const insert = sales.prepare('INSERT INTO sales_transactions VALUES(?,?,?,?,?)');
  for (let i = 1; i <= 56; i++) {
    const date = new Date(Date.parse('2026-11-09T00:00:00Z') - i * 86400000).toISOString().slice(0, 10);
    insert.run('Sudirman', 'Product A', `${date} 12:00`, [5, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) ? 5 : 1, 1000000);
  }
  const match = (name) => name.toUpperCase() === 'SUDIRMAN' ? 's' : null;
  return { stock, sales, match };
}

test('Excel export preserves original CSV rows, delimiters, text and leading zeros', async () => {
  for (const delimiter of [',', ';', '\t', '|']) {
    const header = ['Code', 'Description', 'Amount'].join(delimiter);
    const text = `Title\r\n${'\r\n'.repeat(10)}${header}\r\n00123${delimiter}"  quoted${delimiter}value  "${delimiter}0007\r\n00002${delimiter}"line 1\nline ""2"""${delimiter}=1+1\r\n`;
    const bytes = await purchaseHistoryExcel(Buffer.from(text));
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes);
    const sheet = workbook.getWorksheet('Purchase history');
    assert.equal(sheet.getCell('A1').value, 'Title');
    assert.equal(sheet.getCell('A12').value, 'Code');
    assert.equal(sheet.getCell('B12').value, 'Description');
    assert.equal(sheet.getCell('A13').value, '00123');
    assert.equal(sheet.getCell('B13').value, `  quoted${delimiter}value  `);
    assert.equal(sheet.getCell('C13').value, '0007');
    assert.equal(sheet.getCell('A14').value, '00002');
    assert.equal(sheet.getCell('B14').value, 'line 1\nline "2"');
    assert.equal(sheet.getCell('C14').value, '=1+1');
  }
  await assert.rejects(purchaseHistoryExcel(Buffer.from([0xff])), /encoded data|encoding/i);
});

test('purchase CSV parser requires row-12 header and parses unit conversion and quantity', () => {
  const parsed = parsePurchasingCsv(csv());
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].purchase_date, '2026-11-12');
  assert.equal(parsed[0].purchasing_unit, 'Carton');
  assert.equal(parsed[0].conversion_qty, 24);
  assert.equal(parsed[0].base_unit, 'Can');
  assert.equal(parsed[0].equivalent_qty, 48);
  assert.throws(() => parsePurchasingCsv(csv().replace('\n\n\n\n\n\n\n\n\n\n\nPurchase Number', '\nPurchase Number')), /row 12/);
  assert.throws(() => parsePurchasingCsv(csv().replace(',2,100,90', ',-1,100,90')), /positive number/);
});

test('purchase history imports deduplicate cross-file rows and retain excluded-category metadata', () => {
  const db = new DatabaseSync(':memory:');
  ensurePurchasingSchema(db);
  const [record] = parsePurchasingCsv(csv());
  const first = insertPurchaseHistoryRows(db, { importId: 'one', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: [record] });
  const duplicate = insertPurchaseHistoryRows(db, { importId: 'two', filename: 'copy.csv', uploadedBy: 'Bertha', rows: [record] });
  assert.deepEqual(first, { inserted: 1, duplicates: 0 });
  assert.deepEqual(duplicate, { inserted: 0, duplicates: 1 });
  const excludedRecord = { ...record, purchase_number: 'PO-2', category: 'LAIN-LAIN', source_row: 14 };
  insertPurchaseHistoryRows(db, { importId: 'three', filename: 'history.csv', uploadedBy: 'Bertha', rows: [excludedRecord] });
  assert.equal(db.prepare("SELECT excluded FROM purchasing_history_records WHERE purchase_number='PO-2'").get().excluded, 1);
  assert.equal(isExcludedPurchasingCategory('LAIN-LAIN'), true);
  db.close();
});

test('removing an import deletes its owned records and archive, then allows reimport', () => {
  const { stock, sales, match } = fixture();
  stock.exec('PRAGMA foreign_keys=ON');
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'one', filename: 'one.csv', uploadedBy: 'Bertha', rows: [record] });
  insertPurchaseHistoryRows(stock, { importId: 'two', filename: 'two.csv', uploadedBy: 'Bertha', rows: [record] });
  const archive = Buffer.from(csv());
  putPurchaseArchiveChunk(stock, 'one', 0, archive);
  finishPurchaseArchive(stock, 'one', archive.length, 1);
  savePurchasingProductSettings(stock, { storeId: 's', productId: 'p', supplier: 'Vendor A' });
  assert.equal(getPurchasingPlanner(stock, sales, match, '2026-11-13').rows[0].lastPo.number, 'PO-1');
  assert.equal(removePurchaseHistoryImport(stock, 'one'), true);
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_archive_chunks WHERE import_id=?').get('one').n, 0);
  const refreshed = getPurchasingPlanner(stock, sales, match, '2026-11-13');
  assert.equal(refreshed.rows[0].lastPo, null);
  assert.equal(refreshed.historyOptions.suppliers.includes('Vendor A'), false);
  assert.equal(refreshed.imports.length, 1);
  assert.equal(stock.prepare('SELECT selected_supplier FROM purchasing_product_settings WHERE store_id=? AND product_id=?').get('s', 'p').selected_supplier, 'Vendor A');
  assert.deepEqual(insertPurchaseHistoryRows(stock, { importId: 'again', filename: 'again.csv', uploadedBy: 'Bertha', rows: [record] }), { inserted: 1, duplicates: 0 });
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_imports WHERE id=?').get('two').n, 1);
  stock.close(); sales.close();
});

test('unverified import ownership is disabled and clear-all preserves settings and permits reimport', () => {
  const { stock, sales } = fixture();
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'one', filename: 'one.csv', uploadedBy: 'Bertha', rows: [record] });
  putPurchaseArchiveChunk(stock, 'one', 0, Buffer.from(csv()));
  savePurchasingProductSettings(stock, { storeId: 's', productId: 'p', supplier: 'Vendor A' });
  stock.prepare('UPDATE purchasing_history_imports SET row_count=2 WHERE id=?').run('one');
  assert.equal(listPurchaseHistoryImports(stock)[0].canRemove, 0);
  assert.throws(() => removePurchaseHistoryImport(stock, 'one'), /ownership cannot be verified/);
  clearPurchaseHistory(stock);
  for (const table of ['purchasing_history_records', 'purchasing_history_imports', 'purchasing_history_archive_chunks']) {
    assert.equal(stock.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
  }
  assert.equal(stock.prepare('SELECT selected_supplier FROM purchasing_product_settings').get().selected_supplier, 'Vendor A');
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM stock_snapshots').get().n, 1);
  assert.deepEqual(insertPurchaseHistoryRows(stock, { importId: 'again', filename: 'again.csv', uploadedBy: 'Bertha', rows: [record] }), { inserted: 1, duplicates: 0 });
  stock.close(); sales.close();
});

test('history deletion rolls back on archive failure', () => {
  const { stock, sales } = fixture();
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'one', filename: 'one.csv', uploadedBy: 'Bertha', rows: [record] });
  putPurchaseArchiveChunk(stock, 'one', 0, Buffer.from(csv()));
  stock.exec("CREATE TRIGGER reject_archive_delete BEFORE DELETE ON purchasing_history_archive_chunks BEGIN SELECT RAISE(ABORT,'archive failure'); END");
  assert.throws(() => removePurchaseHistoryImport(stock, 'one'), /archive failure/);
  assert.throws(() => clearPurchaseHistory(stock), /archive failure/);
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_records').get().n, 1);
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_imports').get().n, 1);
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_archive_chunks').get().n, 1);
  stock.close(); sales.close();
});

test('history removal and clearing require Purchasing access and DELETE confirmation', () => {
  const { stock, sales } = fixture();
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'one', filename: 'one.csv', uploadedBy: 'Bertha', rows: [record] });
  let status = 200, body;
  const res = { status(code) { status = code; return this; }, json(value) { body = value; return this; } };
  const remove = purchaseHistoryRemovalHandler(() => stock), clear = purchaseHistoryClearHandler(() => stock);
  remove({ authUser: { userId: 'other' }, params: { id: 'one' } }, res);
  assert.equal(status, 403);
  clear({ authUser: { userId: 'other' }, body: { confirmation: 'DELETE' } }, res);
  assert.equal(status, 403);
  clear({ authUser: { userId: 'user-superadmin' }, body: { confirmation: 'delete' } }, res);
  assert.equal(status, 400);
  assert.equal(stock.prepare('SELECT COUNT(*) n FROM purchasing_history_imports').get().n, 1);
  status = 200;
  clear({ authUser: { userId: 'user-superadmin' }, body: { confirmation: 'DELETE' } }, res);
  assert.equal(status, 200);
  assert.equal(body.success, true);
  stock.close(); sales.close();
});

test('holiday calculation windows follow the supplied weekday mappings', () => {
  assert.deepEqual(calculateHolidayWindow('2026-11-09'), { start: '2026-11-06', end: '2026-11-09' });
  assert.deepEqual(calculateHolidayWindow('2026-11-10'), { start: '2026-11-06', end: '2026-11-10' });
  assert.deepEqual(calculateHolidayWindow('2026-11-11'), { start: '2026-11-10', end: '2026-11-11' });
  assert.deepEqual(calculateHolidayWindow('2026-11-12'), { start: '2026-11-11', end: '2026-11-12' });
  assert.deepEqual(calculateHolidayWindow('2026-11-13'), { start: '2026-11-12', end: '2026-11-15' });
  assert.deepEqual(calculateHolidayWindow('2026-11-14'), { start: '2026-11-13', end: '2026-11-15' });
  assert.deepEqual(calculateHolidayWindow('2026-11-15'), { start: '2026-11-13', end: '2026-11-15' });
  assert.deepEqual(calculateHolidayWindow('2026-11-12', '2026-11-13'), { start: '2026-11-12', end: '2026-11-15' });
  assert.deepEqual(calculateHolidayWindow('2026-11-13', '2026-11-16'), { start: '2026-11-12', end: '2026-11-16' });
  assert.deepEqual(calculateHolidayWindow('2026-11-11', '2026-11-13'), { start: '2026-11-10', end: '2026-11-15' });
  assert.deepEqual(calculateHolidayWindow('2026-11-12', '2026-11-14'), { start: '2026-11-11', end: '2026-11-15' });
});

test('empty inventory sync is recorded without creating a stock snapshot', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE store_stocks(store_id TEXT,product_id TEXT,stock_qty REAL); CREATE TABLE products(id TEXT,product_title TEXT,varian TEXT);');
  const result = captureStockSnapshot(db, new Date('2026-11-09T12:00:00.000Z'));
  assert.equal(result.captured, false);
  assert.equal(db.prepare('SELECT status FROM stock_snapshot_sync_log').get().status, 'no_data');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM stock_snapshots').get().count, 0);
  db.close();
});

test('snapshot includes only stock observed in the current sync', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE store_stocks(store_id TEXT,product_id TEXT,stock_qty REAL,last_synced TEXT);
    CREATE TABLE products(id TEXT,product_title TEXT,varian TEXT);
    INSERT INTO products VALUES('p','Product','Product');
    INSERT INTO store_stocks VALUES('s','p',3,'2026-11-09T01:00:00.000Z'),('nomadic','p',5,'2026-11-08T01:00:00.000Z');`);
  captureStockSnapshot(db, new Date('2026-11-09T01:05:00.000Z'), { minimumSyncedAt: '2026-11-09T01:00:00.000Z' });
  assert.deepEqual(db.prepare('SELECT store_id FROM stock_snapshots').all().map((row) => row.store_id), ['s']);
  db.close();
});

test('purchase history report groups orders and filters their dates', () => {
  const db = new DatabaseSync(':memory:');
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(db, { importId: 'report', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: [
    record,
    { ...record, product_code: 'SKU-2', product_name: 'Product B', source_row: 14 },
    { ...record, purchase_number: 'PO-2', purchase_date: '2026-11-15', source_row: 15 },
  ] });
  const report = getPurchaseHistoryReport(db, { startDate: '2026-11-12', endDate: '2026-11-12' });
  assert.equal(report.total, 1);
  assert.equal(report.orders[0].number, 'PO-1');
  assert.deepEqual(report.orders[0].items.map((item) => item.quantity), [2, 2]);
  assert.equal(getPurchaseHistoryReport(db).total, 2);
  assert.throws(() => getPurchaseHistoryReport(db, { startDate: '2026-11-30', endDate: '2026-11-01' }), /valid purchase date range/);
  db.close();
});

test('purchase history is reference-only and does not change sales or recommendations', () => {
  const { stock, sales, match } = fixture();
  const before = getPurchasingPlanner(stock, sales, match, '2026-11-13').rows[0];
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'reference', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: [record] });
  const after = getPurchasingPlanner(stock, sales, match, '2026-11-13').rows[0];
  assert.equal(after.selectedSupplier, '');
  assert.equal(after.historicalPurchase, undefined);
  assert.equal(after.lastPo.number, 'PO-1');
  assert.equal(after.lastPo.quantity, 2);
  assert.equal(after.lastPo.unit, 'Carton @ 24 Can');
  assert.equal(after.lastPoStatus, 'available');
  assert.equal(after.suppliers.length, 0);
  assert.equal(after.avgDailyRaw, before.avgDailyRaw);
  assert.equal(after.avgWeeklyRaw, before.avgWeeklyRaw);
  assert.equal(after.daysLeft, before.daysLeft);
  assert.equal(after.expectedStockoutDate, before.expectedStockoutDate);
  assert.equal(after.conversionQty, before.conversionQty);
  assert.equal(after.recommendation7.orderQty, before.recommendation7.orderQty);
  assert.equal(after.recommendation10.orderQty, before.recommendation10.orderQty);
  savePurchasingProductSettings(stock, { storeId: 's', productId: 'p', supplier: 'Vendor A' });
  const selected = getPurchasingPlanner(stock, sales, match, '2026-11-13').rows[0];
  assert.equal(selected.conversionQty, 1);
  assert.equal(selected.recommendation7.orderQty, before.recommendation7.orderQty);
  stock.close(); sales.close();
});
test('last PO requires an exact outlet and product variant match and never attributes Head Office', () => {
  const { stock, sales, match } = fixture();
  const [record] = parsePurchasingCsv(csv());
  const variants = [
    { ...record, purchase_number: 'PO-OTHER-OUTLET', branch: 'Kuningan', purchase_date: '2026-11-20', source_row: 13 },
    { ...record, purchase_number: 'PO-OTHER-VARIANT', product_code: 'SKU-2', product_name: 'Other Variant', purchase_date: '2026-11-21', source_row: 14 },
    { ...record, purchase_number: 'PO-HEAD-OFFICE', branch: 'Head Office - Sudirman', purchase_date: '2026-11-22', source_row: 15 },
    { ...record, purchase_number: 'PO-OLDER-MATCH', purchase_date: '2026-11-17', source_row: 16 },
    { ...record, purchase_number: 'PO-LATEST-MATCH', purchase_date: '2026-11-19', source_row: 17 },
  ];
  insertPurchaseHistoryRows(stock, { importId: 'po-match', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: variants });
  const row = getPurchasingPlanner(stock, sales, match, '2026-11-23').rows[0];
  assert.equal(row.lastPo.number, 'PO-LATEST-MATCH');
  assert.equal(row.lastPo.supplier, 'Vendor A');
  assert.equal(row.lastPo.date, '2026-11-19');
  assert.equal(row.lastPo.quantity, 2);
  assert.equal(row.lastPo.unit, 'Carton @ 24 Can');
  assert.equal(row.lastPoStatus, 'available');
  const onlyHeadOffice = fixture();
  const [headOfficeRecord] = parsePurchasingCsv(csv().replace(',Sudirman,Vendor A,', ',Head Office - Sudirman,Vendor A,'));
  insertPurchaseHistoryRows(onlyHeadOffice.stock, { importId: 'head-office', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: [headOfficeRecord] });
  const unavailable = getPurchasingPlanner(onlyHeadOffice.stock, onlyHeadOffice.sales, onlyHeadOffice.match, '2026-11-23').rows[0];
  assert.equal(unavailable.lastPo, null);
  assert.equal(unavailable.lastPoStatus, 'unavailable');
  onlyHeadOffice.stock.close(); onlyHeadOffice.sales.close();
  stock.close(); sales.close();
});
test('conflicting product identity on a matching SKU makes Last PO unavailable', () => {
  const { stock, sales, match } = fixture();
  const [record] = parsePurchasingCsv(csv().replace(',DRINKS,BEER,Product A,Carton', ',DRINKS,BEER,Unrelated Product,Carton'));
  insertPurchaseHistoryRows(stock, { importId: 'po-conflict', filename: 'purchases.csv', uploadedBy: 'Bertha', rows: [record] });
  const row = getPurchasingPlanner(stock, sales, match, '2026-11-23').rows[0];
  assert.equal(row.lastPo, null);
  assert.equal(row.lastPoStatus, 'unavailable');
  stock.close(); sales.close();
});
test('holiday analysis reports incomplete windows instead of treating missing sales as zero', () => {
  const { stock, sales, match } = fixture();
  const result = getPurchasingPlanner(stock, sales, match, '2026-11-13');
  const holiday = result.holidayAnalysis.find((item) => item.name === 'Tahun Baru Masehi' && item.startDate === '2025-01-01');
  assert.ok(holiday);
  assert.equal(holiday.totalSales, null);
  assert.equal(holiday.classification, 'Insufficient data');
  stock.close(); sales.close();
});

test('holiday calendar preserves edits and deletions while migrating existing default names', () => {
  const db = new DatabaseSync(':memory:');
  ensurePurchasingSchema(db);
  db.exec("UPDATE purchasing_holidays SET name='My occasion' WHERE name='Tahun Baru Masehi' AND start_date='2025-01-01'; DELETE FROM purchasing_holidays WHERE name='Nyepi' AND start_date='2025-03-29'");
  ensurePurchasingSchema(db);
  assert.ok(db.prepare("SELECT 1 FROM purchasing_holidays WHERE name='My occasion' AND start_date='2025-01-01'").get());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM purchasing_holidays WHERE start_date='2025-01-01'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM purchasing_holidays WHERE start_date='2025-03-29'").get().n, 0);
  db.exec("DELETE FROM purchasing_settings WHERE key='holiday_names_id_v1'; UPDATE purchasing_holidays SET name='Christmas' WHERE start_date='2025-12-25'");
  ensurePurchasingSchema(db);
  assert.ok(db.prepare("SELECT 1 FROM purchasing_holidays WHERE name='Hari Raya Natal' AND start_date='2025-12-25'").get());
  assert.ok(db.prepare("SELECT 1 FROM purchasing_holidays WHERE name='My occasion'").get());
  db.close();
});

test('forecast uses Monday inventory, eight weeks, weekend demand and supplier units', () => {
  const { stock, sales, match } = fixture();
  ensurePurchasingSchema(stock);
  assert.deepEqual(savePurchasingSettings(stock, { ...DEFAULT_PURCHASING_SETTINGS, fastMovingThreshold: 14 }), DEFAULT_PURCHASING_SETTINGS);
  saveSupplierSettings(stock, { storeId: 's', productId: 'p', supplierName: 'Vendor A', leadDays: 2, moq: 2, purchasingUnit: 'Carton', conversionQty: 24, baseUnit: 'Can' });
  const [record] = parsePurchasingCsv(csv());
  insertPurchaseHistoryRows(stock, { importId: 'h1', filename: 'history.csv', uploadedBy: 'Bertha', rows: [record] });
  savePurchasingProductSettings(stock, { storeId: 's', productId: 'p', supplier: 'Vendor A', movement: 'Fast Moving' });
  const result = getPurchasingPlanner(stock, sales, match, '2026-11-13');
  const row = result.rows[0];
  assert.equal(result.reviewDate, '2026-11-09');
  assert.equal(row.currentStock, 40);
  assert.equal(row.reviewStock, 2);
  assert.equal(row.avgWeekly, 15);
  assert.equal(row.movement, 'Fast Moving');
  assert.equal(row.expectedStockoutDate, '2026-11-11');
  assert.equal(row.recommendedReorderDate, '2026-11-08');
  assert.equal(row.supplier.leadDays, 2);
  assert.equal(row.purchasingUnit, 'Carton');
  assert.equal(row.conversionQty, 24);
  assert.ok(row.recommendation7.orderQty >= 2);
  assert.ok(row.recommendation10.orderQty >= row.recommendation7.orderQty);
  stock.close(); sales.close();
});

test('overlapping holiday adjustments require an explicit shared combination group', () => {
  const { stock } = fixture();
  ensurePurchasingSchema(stock);
  const first = savePurchasingHolidayForTest(stock, 'Event A', '2026-04-05');
  const second = savePurchasingHolidayForTest(stock, 'Event B', '2026-04-05');
  saveHolidayAdjustment(stock, { holidayId: first, storeId: 's', adjustmentPct: 20 });
  assert.throws(() => saveHolidayAdjustment(stock, { holidayId: second, storeId: 's', adjustmentPct: 10 }), /overlapping/);
  stock.close();
});

function savePurchasingHolidayForTest(db, name, date) {
  const now = new Date().toISOString();
  return db.prepare(`INSERT INTO purchasing_holidays(name,start_date,end_date,window_start,window_end,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?)`).run(name, date, date, date, date, now, now).lastInsertRowid;
}
