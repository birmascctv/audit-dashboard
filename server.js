import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { exec } from 'child_process';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import * as db from './db.js';
import * as salesDb from './salesDb.js';
import * as storeAuditService from './storeAuditService.js';
import * as stockPeriodCsv from './stockPeriodCsv.js';
import * as stockPeriodCsvStore from './stockPeriodCsvStore.js';
import { captureStockSnapshot, ensureStockSnapshots, recordStockSnapshotStatus } from './stockSnapshots.js';
import { getRestockPlanner, canAccessRestock, DEFAULT_RESTOCK_SETTINGS, validateRestockConfig } from './restockPlanner.js';
import { canAccessPurchasing } from './src/utils/purchasingAccess.js';
import {
  getPurchasingPlanner, savePurchasingProductSettings, savePurchasingSettings,
  saveSupplierSettings, savePurchasingHoliday,
  deletePurchasingHoliday, saveHolidayAdjustment,
} from './purchasingPlanner.js';
import {
  ensurePurchasingSchema, insertPurchaseHistoryRows, putPurchaseArchiveChunk,
  finishPurchaseArchive, listPurchaseHistoryImports, recordPurchasingWeeklyReview, getPurchaseHistoryReport,
} from './purchasingStore.js';
import { purchaseHistoryClearHandler, purchaseHistoryRemovalHandler } from './purchasingHistoryRoutes.js';
import { initializeAccountManagement, ownsUsername } from './accountManagement.js';
import { registerAccountRoutes } from './accountRoutes.js';

export function parseSafeMoney(val) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number') return isNaN(val) ? 0 : val;
  let str = String(val).trim().replace(/^(Rp|IDR)\.?\s*/i, '').trim();
  if (!str) return 0;

  if (str.includes(',') && str.includes('.')) {
    const lastComma = str.lastIndexOf(',');
    const lastDot = str.lastIndexOf('.');
    if (lastDot > lastComma) {
      // US format: 1,250,000.00
      str = str.replace(/,/g, '');
    } else {
      // EU/Indonesian format: 1.250.000,00
      str = str.replace(/\./g, '').replace(',', '.');
    }
  } else if (str.includes(',')) {
    const parts = str.split(',');
    if (parts.length > 2) {
      str = str.replace(/,/g, '');
    } else if (parts.length === 2) {
      if (parts[1].length === 3) {
        str = str.replace(/,/g, '');
      } else if (parts[1].length === 2 && parts[1] === '00') {
        str = parts[0];
      } else {
        str = str.replace(',', '.');
      }
    }
  } else if (str.includes('.')) {
    const parts = str.split('.');
    if (parts.length > 2) {
      str = str.replace(/\./g, '');
    } else if (parts.length === 2) {
      if (parts[1].length === 3) {
        str = str.replace(/\./g, '');
      } else if (parts[1].length === 2 && parts[1] === '00') {
        str = parts[0];
      }
    }
  }

  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

// Prevent unhandled errors from terminating Node
process.on('uncaughtException', (err) => {
  console.error('[Process Uncaught Exception]:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.warn('[Process Unhandled Rejection]:', reason);
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In AI Studio runtime environment, the app must bind strictly to port 3000
const PORT = Number(process.env.PORT) || 3000;

export const BIRMAS_STORE_KEYWORD_MAP = [
  { storeId: 'birmas-sudirman', name: 'Birmas Sudirman', keywords: ['sudirman', 'outs', 'sdr', 'outlet sudirman', 'brms'] },
  { storeId: 'birmas-kuningan', name: 'Birmas Kuningan', keywords: ['kuningan', 'brmk', 'kng', 'kunngan', 'outlet kuningan'] },
  { storeId: 'birmas-kwitang', name: 'Birmas Kwitang', keywords: ['kwitang', 'brmkw', 'kwt', 'outlet kwitang'] },
  { storeId: 'birmas-lebak-bulus', name: 'Birmas Lebak Bulus', keywords: ['lebak bulus', 'lebak', 'bulus', 'brmlb', 'lbb', 'lbulus', 'outlet lebak bulus'] },
  { storeId: 'birmas-kelapa-gading', name: 'Birmas Kelapa Gading', keywords: ['kelapa gading', 'gading', 'brmkg', 'kgading', 'outlet kelapa gading'] },
  { storeId: 'birmas-tebet', name: 'Birmas Tebet', keywords: ['tebet', 'brmt', 'tbt', 'outlet tebet'] },
  { storeId: 'birmas-nomadic', name: 'Birmas Nomadic (Bandung)', keywords: ['nomadic', 'bandung', 'brmn', 'lr00'] },
  { storeId: 'birmas-nusadua', name: 'Birmas Nusa Dua (Bali)', keywords: ['nusa dua', 'bali', 'nusadua', 'bbnd'] },
];

export function extractMatchedStoreId(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const s = String(item).toLowerCase();
    const found = BIRMAS_STORE_KEYWORD_MAP.find(m => m.storeId === s || m.keywords.some(kw => s.includes(kw)));
    return found ? found.storeId : null;
  }
  if (item.store_id) {
    const s = String(item.store_id).toLowerCase();
    const found = BIRMAS_STORE_KEYWORD_MAP.find(m => m.storeId === s || m.keywords.some(kw => s.includes(kw)));
    if (found) return found.storeId;
  }
  const locRaw = item.location || item.branch || item.store || item.outlet || item.location_name || item.branch_name || item.branchCode || '';
  let locStr = '';
  if (Array.isArray(locRaw)) {
    locStr = locRaw.map(l => typeof l === 'object' ? (l.post_title || l.name || l.title || '') : String(l)).join(' ');
  } else if (typeof locRaw === 'object' && locRaw !== null) {
    locStr = locRaw.post_title || locRaw.name || locRaw.title || '';
  } else {
    locStr = String(locRaw);
  }
  const clean = locStr.toLowerCase();
  const matched = BIRMAS_STORE_KEYWORD_MAP.find(m => clean.includes(m.storeId) || m.keywords.some(kw => clean.includes(kw)));
  return matched ? matched.storeId : null;
}

let isEsbSyncing = false;

// Direct ESB Live Sync: Connects straight to ESB POS Cloud to fetch real store stock per branch
export async function runDirectESBSync(options = {}) {
  if (isEsbSyncing) {
    console.log('[Direct ESB Sync] Sync already in progress, skipping.');
    return { success: false, message: 'Already syncing' };
  }
  isEsbSyncing = true;
  try {
    const token = options.token || process.env.BIRMAS_API_TOKEN || process.env.ESB_BEARER_TOKEN || db.getConfig('birmas_server_token') || 'enAYShLVFFtWqFPmcd5nwkuJFmeVC5cG3pgwgShNpmmpRLzEPeRabbvG8zdm';

    let baseUrl = options.baseUrl || process.env.ESB_BASE_URL;
    if (!baseUrl) {
      const candidateUrl = options.birmasServerUrl || process.env.BIRMAS_BACKEND_URL || db.getConfig('wp_url') || '';
      if (candidateUrl.includes('esb.co.id')) {
        try {
          const u = new URL(candidateUrl);
          baseUrl = `${u.protocol}//${u.host}`;
        } catch {
          baseUrl = 'https://core-api.esb.co.id';
        }
      } else {
        baseUrl = 'https://stg7.esb.co.id/api-fnb-backend-int/web';
      }
    }
    baseUrl = baseUrl.replace(/\/$/, '');

    let defaultVp = options.visitPurposeId || process.env.ESB_VISIT_PURPOSE_ID;
    if (!defaultVp) {
      const cachedVps = db.getVisitPurposes();
      if (cachedVps.length > 0 && cachedVps[0]?.id) {
        defaultVp = String(cachedVps[0].id);
      } else {
        defaultVp = '2';
      }
    }

    console.log(`[Direct ESB Sync] Connecting to ${baseUrl} (Visit Purpose ID: ${defaultVp}) ...`);
    const headers = {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 BirmasAudit/2.0',
    };

    // 1. Fetch live branches from ESB
    let branches = [];
    try {
      const res = await fetch(`${baseUrl}/extv1/branch`, { headers, signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        branches = await res.json();
      }
    } catch (err) {
      console.warn('[Direct ESB Sync] Failed to fetch branches from ESB, using active branch list:', err.message);
    }

    if (!Array.isArray(branches) || branches.length === 0) {
      branches = [
        { branchCode: 'OUTS', branchName: 'Outlet Sudirman' },
        { branchCode: 'BRMT', branchName: 'Tebet' },
        { branchCode: 'BRMK', branchName: 'Kuningan' },
        { branchCode: 'BRMKG', branchName: 'Kelapa Gading' },
        { branchCode: 'BRMLB', branchName: 'Lebak Bulus' },
        { branchCode: 'BRMKW', branchName: 'Kwitang' },
        { branchCode: 'BBND', branchName: 'Bali Nusa Dua' },
      ];
    }

    console.log(`[Direct ESB Sync] Syncing ${branches.length} Birmas branches in SQLite...`);
    const branchMap = new Map();
    for (const b of branches) {
      const storeId = extractMatchedStoreId(b.branchCode) || extractMatchedStoreId(b.branchName) || 'birmas-kuningan';
      branchMap.set(b.branchCode, storeId);
    }

    // Preserve existing mapped barcodes in SQLite
    const existingProducts = db.getAllProducts();
    const barcodeMap = new Map();
    for (const p of existingProducts) {
      if (p.barcode) {
        barcodeMap.set(p.id, p.barcode);
        if (p.brand && p.varian) {
          const key = `${p.brand.toLowerCase()}-${p.varian.toLowerCase()}`;
          barcodeMap.set(key, p.barcode);
        }
      }
    }

    const productCatalog = new Map();
    let totalStockEntries = 0;

    // Helper to normalize ESB item titles and extract volume
    function normalizeMenu(rawName) {
      let name = (rawName || '').trim();
      name = name.replace(/^(\(\s*\d+\+\s*\)|\[\s*\d+\+\s*\])\s*/i, '');
      name = name.replace(/^\[[A-Za-z0-9_-]+\]\s*/, '');

      let volume = 330;
      const volMatch = name.match(/(\d+(?:\.\d+)?)\s*(ml|l|cl)/i);
      if (volMatch) {
        const val = parseFloat(volMatch[1]);
        const unit = volMatch[2].toLowerCase();
        volume = unit === 'l' ? val * 1000 : unit === 'cl' ? val * 10 : val;
      }

      let packageType = 'Botol';
      if (name.toLowerCase().includes('can') || name.toLowerCase().includes('kaleng')) {
        packageType = 'Kaleng';
      }

      const knownBrands = ['Bintang', 'Anker', 'Iceland', 'Albens', 'Orang Tua', 'Kulturale', 'Guinness', 'Prost', 'Siren', 'Vibe', 'Palapa', 'Red Bull', 'Kawa Kawa', 'Intisari', 'Atlas', 'Pu Tao Chee Chiew', 'Royal Brewhouse'];
      let brand = '';
      for (const b of knownBrands) {
        if (new RegExp(`\\b${b}\\b`, 'i').test(name)) {
          brand = b;
          break;
        }
      }
      if (!brand) {
        brand = name.split(/\s+/)[0] || 'Birmas';
        brand = brand.charAt(0).toUpperCase() + brand.slice(1).toLowerCase();
      }

      let varian = name;
      if (varian.toLowerCase().startsWith(brand.toLowerCase())) {
        varian = varian.slice(brand.length).trim();
      }
      if (!varian) varian = 'Standard';

      return { displayName: name, brand, varian, volume, packageType };
    }

    // 2. Fetch menu & stock per branch
    for (const b of branches) {
      try {
        let menuUrl = `${baseUrl}/extv1/menu?branchCode=${encodeURIComponent(b.branchCode)}&visitPurposeID=${defaultVp}`;
        let res = await fetch(menuUrl, { headers, signal: AbortSignal.timeout(20000) });
        if (!res.ok) {
          menuUrl = `${baseUrl}/extv1/menu?branchCode=${encodeURIComponent(b.branchCode)}&visitPurposeID=2`;
          res = await fetch(menuUrl, { headers, signal: AbortSignal.timeout(20000) });
        }
        if (!res.ok) continue;

        const categories = await res.json();
        if (!Array.isArray(categories)) continue;
        const storeId = branchMap.get(b.branchCode);

        for (const cat of categories) {
          for (const detail of (cat.menuCategoryDetails || [])) {
            for (const m of (detail.menus || [])) {
              const menuId = m.menuID;
              const rawName = (m.menuName || m.menuShortName || '').trim();
              if (!rawName) continue;

              const norm = normalizeMenu(rawName);
              const prodId = `esb-${menuId}`;
              const key = `${norm.brand.toLowerCase()}-${norm.varian.toLowerCase()}`;
              const barcode = barcodeMap.get(prodId) || barcodeMap.get(key) || null;
              const price = Number(m.sellPrice ?? m.price ?? 0);
              const qty = Number(m.qty ?? 0);

              if (!productCatalog.has(prodId)) {
                productCatalog.set(prodId, {
                  id: prodId,
                  barcode: barcode,
                  sku: String(m.menuCode || menuId),
                  brand: norm.brand,
                  varian: norm.varian,
                  productTitle: norm.displayName,
                  packageType: norm.packageType,
                  volume: norm.volume,
                  unitVolume: 'ml',
                  price: price,
                  wpStatus: 'publish',
                  lastUpdated: new Date().toISOString(),
                });
              }

              if (storeId) {
                db.setProductStock(storeId, prodId, qty);
                totalStockEntries++;
              }
            }
          }
        }
        console.log(`[Direct ESB Sync] Branch ${b.branchCode} (${b.branchName}) synced.`);
      } catch (err) {
        console.warn(`[Direct ESB Sync] Branch ${b.branchCode} sync error:`, err.message);
      }
    }

    // Save all deduplicated products into SQLite
    for (const prod of productCatalog.values()) {
      db.saveProduct(prod);
    }

    db.setConfig('last_esb_synced_at', new Date().toISOString());
    console.log(`[Direct ESB Sync] Success! Synced ${productCatalog.size} products & ${totalStockEntries} branch stocks.`);
    return {
      success: true,
      totalProducts: productCatalog.size,
      totalStockEntries,
      totalStores: branches.length,
    };
  } finally {
    isEsbSyncing = false;
  }
}

// ==========================================
// BIRMAS CENTRAL SERVER INVENTORY SYNC ENGINE
// Pulls directly from Birmas central server (which has permanent ESB API access)
// No session cookies or cURL required!
// ==========================================
const SALES_SYNC_INTERVAL_MS = 60 * 1000;
const salesSyncStatus = { state: 'idle', message: 'Not synced yet', lastAttemptAt: null, lastSyncedAt: null, lastCount: 0 };
let isSalesSyncing = false;

function getSalesSyncEndpoint() {
  const explicit = process.env.SALES_SYNC_URL || db.getConfig('sales_sync_url');
  if (explicit) return explicit;
  const base = String(process.env.BIRMAS_BACKEND_URL || db.getConfig('wp_url') || 'http://10.0.0.10').replace(/\/+$/, '');
  return `${base}/wp-json/api/v1/sales_report`;
}

// Pulls the rolling last-2-days window from the Birmas server and replaces it idempotently
export async function runSalesSync() {
  if (isSalesSyncing) return { ok: false, message: 'A sales sync is already running.' };
  isSalesSyncing = true;
  salesSyncStatus.lastAttemptAt = new Date().toISOString();
  try {
    const latest = salesDb.getLatestSalesDate(salesDb.getSalesDb());
    const from = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const fromDate = latest && latest < from ? latest : from;
    const url = new URL(getSalesSyncEndpoint());
    url.searchParams.set('from', fromDate);
    const headers = { accept: 'application/json', 'user-agent': 'BirmasSalesSync/1.0' };
    const token = process.env.BIRMAS_API_TOKEN || db.getConfig('birmas_server_token');
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(45000) });
    if (response.status === 404) {
      salesSyncStatus.state = 'unavailable';
      salesSyncStatus.message = 'The Birmas server has no sales endpoint yet (404). Add a sales_report route there, or push data to /api/sales/push.';
      return { ok: false, message: salesSyncStatus.message };
    }
    if (!response.ok) throw new Error(`Birmas server returned HTTP ${response.status}`);
    const body = await response.json();
    const rows = Array.isArray(body) ? body : (body.items || body.transactions || body.data || []);
    const count = rows.length ? salesDb.replaceLiveSalesWindow(salesDb.getSalesDb(), { fromDate, rows }) : 0;
    salesSyncStatus.state = 'ok';
    salesSyncStatus.lastSyncedAt = new Date().toISOString();
    salesSyncStatus.lastCount = count;
    salesSyncStatus.message = `Synced ${count} sales rows from ${fromDate}`;
    return { ok: true, message: salesSyncStatus.message, count };
  } catch (err) {
    salesSyncStatus.state = 'error';
    salesSyncStatus.message = err.message;
    return { ok: false, message: err.message };
  } finally {
    isSalesSyncing = false;
  }
}

let isBirmasServerSyncing = false;

const ALWAYS_INCLUDED_ESB_PRODUCTS = new Set(['GELAS CUP']);
const EXCLUDED_ESB_CATEGORIES = new Set(['LAIN-LAIN', 'LAIN LAIN', 'PERLENGKAPAN OUTLET', 'ELECTRONIC']);
const ESB_FEED_STORES = { BRMS: 'birmas-sudirman', BRMK: 'birmas-kuningan', BRMKW: 'birmas-kwitang', BRMN: 'birmas-nomadic', LR00: 'birmas-nomadic' };

export function isExcludedEsbProduct(name, category) {
  const n = String(name || '').trim().toUpperCase();
  if (n.startsWith('PROMO') && /\(?DRAFT\)?$/.test(n)) return true;
  if (ALWAYS_INCLUDED_ESB_PRODUCTS.has(n)) return false;
  return EXCLUDED_ESB_CATEGORIES.has(String(category || '').trim().toUpperCase());
}

// Pulls the ESB stock list through the Birmas server feed (exact ESB names, categories and quantities)
async function runEsbFeedSync() {
  const key = process.env.BIRMAS_STOCK_FEED_KEY;
  if (!key) return null;
  const base = String(process.env.BIRMAS_BACKEND_URL || db.getConfig('wp_url') || 'http://10.0.0.10').replace(/\/+$/, '').replace(/\/wp-json.*$/, '');
  const res = await fetch(`${base}/audit-stock-feed.php`, { headers: { 'X-Audit-Key': key, accept: 'application/json' }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`ESB stock feed returned HTTP ${res.status}`);
  const body = await res.json();
  if (!body.success || !Array.isArray(body.rows) || body.rows.length === 0) {
    throw new Error(`ESB stock feed incomplete: ${JSON.stringify(body.errors || {})}`);
  }

  const startedAt = new Date().toISOString();
  const norm = (v) => String(v || '').toUpperCase().replace(/\s+/g, ' ').trim();
  // Barcodes already on esb-* products are kept as-is; legacy erp-* barcodes are only
  // carried over (by name) to esb products that have none, never twice.
  const all = db.getAllProducts();
  const ownBarcode = new Map(all.filter((p) => p.id.startsWith('esb-') && p.barcode).map((p) => [p.id, p.barcode]));
  const usedBarcodes = new Set(ownBarcode.values());
  const legacy = new Map();
  const legacyIds = new Map();
  for (const p of all) {
    if (!p.id.startsWith('erp-')) continue;
    legacyIds.set(norm(p.productTitle), p.id);
    if (p.barcode && !usedBarcodes.has(p.barcode)) legacy.set(norm(p.productTitle), p.barcode);
  }
  const legacyBarcodeFor = (name) => {
    const n = norm(name);
    const found = legacy.get(n) || (() => {
      const close = [...legacy].filter(([k]) => k.startsWith(`${n} `) || n.startsWith(`${k} `));
      return close.length === 1 ? close[0][1] : null;
    })();
    if (!found || usedBarcodes.has(found)) return null;
    sqlite.prepare("UPDATE products SET barcode = NULL WHERE id LIKE 'erp-%' AND barcode = ?").run(found);
    usedBarcodes.add(found);
    return found;
  };

  let synced = 0;
  const sqlite = db.getDb();
  const feedStoreIds = new Set();
  sqlite.exec('BEGIN');
  try {
    const idBarcode = new Map();
    const migrated = [];
    for (const row of body.rows) {
      const storeId = ESB_FEED_STORES[row.branch];
      const name = norm(row.name);
      if (!storeId || !name || isExcludedEsbProduct(name, row.category)) continue;
      const category = norm(row.category) || 'BEVERAGE';
      const brand = norm(row.subCategory) || db.deriveProductBrand(name);
      const unit = norm(row.unit) || 'BOTOL';
      const id = `esb-${row.productId}`;
      db.saveProduct({
        id,
        barcode: (() => {
          if (!idBarcode.has(row.productId)) {
            idBarcode.set(row.productId, ownBarcode.has(id) ? null : legacyBarcodeFor(name));
            if (legacyIds.has(name)) migrated.push([legacyIds.get(name), id]);
          }
          return idBarcode.get(row.productId);
        })(),
        sku: `SKU-${row.productId}`,
        brand,
        varian: name.startsWith(brand) ? name.slice(brand.length).trim() || name : name,
        productTitle: name,
        category,
        subCategory: brand,
        defaultUnit: unit,
        packageType: /CAN|KALENG/.test(unit) ? 'Kaleng' : 'Botol',
        volume: parseInt((name.match(/(\d{2,4})\s*ML/) || [])[1], 10) || (name.includes('620') ? 620 : 330),
        unitVolume: 'ml',
        price: 0,
        wpStatus: 'publish',
        lastUpdated: startedAt,
      });
      db.setProductStock(storeId, id, Math.round(Number(row.stock) || 0));
      feedStoreIds.add(storeId);
      synced++;
    }
    // A feed that omits an outlet must not erase stock obtained from another source.
    db.pruneMissingFeedStocks(sqlite, startedAt, [...feedStoreIds]);
    for (const [oldId, newId] of migrated) {
      sqlite.prepare('UPDATE OR IGNORE audit_scans SET barcode = ? WHERE barcode = ?;').run(`id:${newId}`, `id:${oldId}`);
    }
    // Replace legacy rows only for outlets present in this feed.
    if (feedStoreIds.size) {
      sqlite.prepare(`DELETE FROM store_stocks WHERE product_id LIKE 'erp-%' AND store_id IN (${[...feedStoreIds].map(() => '?').join(',')})`).run(...feedStoreIds);
    }
    sqlite.prepare("DELETE FROM products WHERE id NOT IN (SELECT product_id FROM store_stocks) AND (id LIKE 'erp-%' OR id LIKE 'esb-%')").run();
    sqlite.exec('COMMIT');
  } catch (err) {
    sqlite.exec('ROLLBACK');
    throw err;
  }
  db.setConfig('last_birmas_server_synced_at', new Date().toISOString());
  try { captureStockSnapshot(db.getDb(), new Date(), { minimumSyncedAt: startedAt }); } catch (snapshotError) { console.warn('[Stock Snapshots] Capture failed:', snapshotError.message); }
  console.log(`[ESB Feed Sync] Synced ${synced} store stocks.`);
  return synced;
}

export async function runBirmasServerSync(options = {}) {
  if (isBirmasServerSyncing) {
    return { success: false, message: 'Birmas Central Server sync is already running in background' };
  }
  isBirmasServerSyncing = true;
  try {
    try {
      const feedCount = await runEsbFeedSync();
      if (feedCount) {
        return { success: true, message: `Synchronized ${feedCount} ESB store stocks via the Birmas server feed`, totalSyncedProducts: feedCount, source: 'esb_feed' };
      }
    } catch (feedErr) {
      console.warn(`[ESB Feed Sync] ${feedErr.message}; falling back to the WordPress product_stock API.`);
    }
    const rawBaseUrl = options.baseUrl || options.birmasServerUrl || process.env.BIRMAS_BACKEND_URL || db.getConfig('wp_url') || 'http://10.0.0.10';
    const baseUrl = String(rawBaseUrl).trim();
    const token = options.token || options.apiToken || options.birmasServerToken || process.env.BIRMAS_API_TOKEN || db.getConfig('birmas_server_token') || '';

    // Determine whether to append an endpoint path or use baseUrl directly
    // If the user specifies noEndpoint: true, or endpointPath: '', 'none', or 'direct', DO NOT append any endpoint.
    const explicitEndpoint = options.endpointPath !== undefined ? options.endpointPath : options.birmasServerEndpoint;
    let resolvedEndpoint = '';

    if (options.noEndpoint === true || explicitEndpoint === '' || explicitEndpoint === 'none' || explicitEndpoint === 'direct') {
      resolvedEndpoint = ''; // Do NOT add any endpoint
    } else if (typeof explicitEndpoint === 'string' && explicitEndpoint.trim()) {
      resolvedEndpoint = explicitEndpoint.trim();
    } else {
      // Check stored database config or environment variable
      const dbEndpoint = db.getConfig('birmas_server_endpoint', null);
      const envEndpoint = process.env.BIRMAS_ENDPOINT_PATH !== undefined ? process.env.BIRMAS_ENDPOINT_PATH : null;

      if (dbEndpoint === '' || dbEndpoint === 'none' || dbEndpoint === 'direct') {
        resolvedEndpoint = '';
      } else if (dbEndpoint) {
        resolvedEndpoint = dbEndpoint;
      } else if (envEndpoint === '' || envEndpoint === 'none' || envEndpoint === 'direct') {
        resolvedEndpoint = '';
      } else if (envEndpoint) {
        resolvedEndpoint = envEndpoint;
      } else {
        // If baseUrl already looks like a complete endpoint URL
        // (e.g. contains /extv1/, /visit-purpose, /wp-json/, .php, /api/, etc.)
        const lowerUrl = baseUrl.toLowerCase();
        const hasExistingRoute = 
          lowerUrl.includes('/extv1/') || 
          lowerUrl.includes('visit-purpose') || 
          lowerUrl.includes('/wp-json/') || 
          lowerUrl.includes('.php') || 
          lowerUrl.includes('/product_stocks');
          
        if (hasExistingRoute) {
          resolvedEndpoint = ''; // Do NOT add any endpoint! User provided a full URL!
        } else {
          resolvedEndpoint = '/wp-json/api/v1/product_stock';
        }
      }
    }

    let targetUrl = baseUrl.trim();
    if (resolvedEndpoint && resolvedEndpoint !== 'none' && resolvedEndpoint !== 'direct') {
      const cleanEndpoint = resolvedEndpoint.startsWith('/') ? resolvedEndpoint : `/${resolvedEndpoint}`;
      targetUrl = `${baseUrl.replace(/\/+$/, '')}${cleanEndpoint}`;
    }

    console.log(`[Birmas Server Sync] Connecting to: ${targetUrl} (Endpoint appended: ${resolvedEndpoint ? resolvedEndpoint : 'NONE (Direct URL)'}) ...`);

    const existingProducts = db.getAllProducts();
    const barcodeMap = new Map();
    for (const p of existingProducts) {
      if (p.barcode) {
        barcodeMap.set(p.id, p.barcode);
        if (p.productTitle) barcodeMap.set(p.productTitle.toLowerCase().trim(), p.barcode);
      }
    }

    // Only true single-shot ESB endpoints (visit-purpose lookup, /extv1/ menu dumps) return
    // everything in one response. A direct full URL to a WordPress product_stock(s) REST
    // endpoint still paginates like the auto-appended endpoint does — previously any direct
    // URL was treated as single-shot, so only the first page (e.g. ~14 products) was ever
    // fetched and the rest of the catalog was silently ignored.
    const isSingleShotEsbEndpoint = targetUrl.toLowerCase().includes('visit-purpose') || targetUrl.toLowerCase().includes('/extv1/');
    const PAGE_SIZE = 25;
    const maxPages = isSingleShotEsbEndpoint ? 1 : 100;

    let totalSyncedProducts = 0;
    let page = 1;
    let hasMore = true;
    let fetchFailed = false;
    const syncStartedAt = new Date().toISOString();
    const syncedStores = new Set();

    while (hasMore && page <= maxPages) {
      let url = targetUrl;
      if (!isSingleShotEsbEndpoint) {
        const sep = targetUrl.includes('?') ? '&' : '?';
        url = `${targetUrl}${sep}per_page=${PAGE_SIZE}&page=${page}&_fields=id,location,product_variant,stock,esb_menu_id,is_exist_in_esb`;
      }

      let items = [];
      let rawJson = null;

      try {
        const headers = {
          'user-agent': 'BirmasStockAudit/2.0',
          'accept': 'application/json',
        };
        if (token && token.trim()) {
          headers['authorization'] = `Bearer ${token.trim()}`;
        }

        const res = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(120000),
        });

        if (!res.ok) {
          let errMsg = `HTTP ${res.status} ${res.statusText || ''}`.trim();
          try {
            const errJson = await res.json();
            if (errJson && errJson.message) {
              errMsg = `${errJson.message} (HTTP ${res.status})`;
            }
          } catch {}
          console.warn(`[Birmas Server Sync] Response error from ${url}: ${errMsg}`);
          try { recordStockSnapshotStatus(db.getDb(), 'failed', errMsg); } catch (logError) { console.warn('[Stock Snapshot Log] Failed:', logError.message); }
          return {
            success: false,
            urlCalled: url,
            endpointUsed: resolvedEndpoint || '(Direct URL - No Endpoint Added)',
            error: `API error from ${url}: ${errMsg}`,
            message: `Remote server returned ${errMsg}. If this endpoint requires credentials, check your Bearer token or URL.`,
          };
        }

        rawJson = await res.json();
        if (Array.isArray(rawJson)) {
          items = rawJson;
        } else if (rawJson && Array.isArray(rawJson.data)) {
          items = rawJson.data;
        } else if (rawJson && Array.isArray(rawJson.products)) {
          items = rawJson.products;
        } else if (rawJson && Array.isArray(rawJson.stocks)) {
          items = rawJson.stocks;
        } else if (rawJson && Array.isArray(rawJson.items)) {
          items = rawJson.items;
        } else {
          items = [];
        }
      } catch (fetchErr) {
        console.warn(`[Birmas Server Sync] Request notice: ${fetchErr.message}. Utilizing existing database stock.`);
        try { recordStockSnapshotStatus(db.getDb(), 'failed', fetchErr.message); } catch (logError) { console.warn('[Stock Snapshot Log] Failed:', logError.message); }
        fetchFailed = true;
        break;
      }

      // 1. Detect if this is ESB Visit Purpose data
      const isVisitPurposeData = 
        targetUrl.toLowerCase().includes('visit-purpose') ||
        (Array.isArray(items) && items.length > 0 && items.some(x => x && (x.visitPurposeID !== undefined || x.visitPurposeName !== undefined || x.visit_purpose_name !== undefined))) ||
        (rawJson && (rawJson.visitPurposes || (Array.isArray(rawJson?.data) && rawJson.data.some(x => x && x.visitPurposeID !== undefined))));

      if (isVisitPurposeData) {
        const rawList = Array.isArray(items) && items.length > 0 ? items : (Array.isArray(rawJson?.data) ? rawJson.data : (Array.isArray(rawJson) ? rawJson : []));
        const vpList = rawList.map(vp => ({
          id: vp.visitPurposeID ?? vp.id ?? vp.code,
          name: vp.visitPurposeName ?? vp.name ?? vp.title ?? `Purpose ${vp.visitPurposeID}`,
          companyCode: vp.companyCode ?? vp.company_code ?? 'BRM',
          raw: vp,
        }));

        if (vpList.length > 0) {
          db.setVisitPurposes(vpList);
          console.log(`[Birmas Server Sync] Captured ${vpList.length} ESB Visit Purposes:`, vpList.map(v => `${v.name} (#${v.id})`).join(', '));
          
          return {
            success: true,
            isVisitPurposeData: true,
            urlCalled: targetUrl,
            endpointAdded: resolvedEndpoint ? resolvedEndpoint : 'None (Direct URL)',
            totalVisitPurposes: vpList.length,
            visitPurposes: vpList,
            message: `Retrieved ${vpList.length} ESB Visit Purposes (${vpList.map(v => `${v.name} [ID:${v.id}]`).join(', ')}) from ${targetUrl}`,
            guidance: 'Visit purposes represent order channels (e.g. Dine In, Take Away, Delivery), not inventory stocks. To fetch product stocks from ESB, connect to /extv1/menu with branchCode and visitPurposeID.',
          };
        }
      }

      // 2. Detect if this is ESB Branch data
      const isBranchData =
        targetUrl.toLowerCase().includes('/extv1/branch') ||
        (Array.isArray(items) && items.length > 0 && items.some(x => x && (x.branchCode !== undefined || x.branchName !== undefined)));

      if (isBranchData) {
        const branches = Array.isArray(items) ? items : (rawJson?.data || []);
        return {
          success: true,
          isBranchData: true,
          urlCalled: targetUrl,
          endpointAdded: resolvedEndpoint ? resolvedEndpoint : 'None (Direct URL)',
          totalBranches: branches.length,
          branches: branches,
          message: `Received ${branches.length} ESB Branches: ${branches.map(b => b.branchName || b.branchCode).join(', ')}.`,
          guidance: 'Branch list received. To pull inventory stock, connect to /extv1/menu for these branches.',
        };
      }

      // 3. Handle ESB Menu hierarchical category format if returned from /extv1/menu
      if (Array.isArray(rawJson) && rawJson.some(c => c && Array.isArray(c.menuCategoryDetails))) {
        for (const cat of rawJson) {
          for (const detail of (cat.menuCategoryDetails || [])) {
            for (const m of (detail.menus || [])) {
              const menuId = m.menuID;
              const prodName = (m.menuName || m.menuShortName || '').trim();
              if (!prodName) continue;

              const prodId = `esb-${menuId}`;
              const existingBarcode = barcodeMap.get(prodId) || barcodeMap.get(prodName.toLowerCase().trim()) || null;
              const price = Number(m.sellPrice ?? m.price ?? 0);
              const qty = Number(m.qty ?? 0);

              db.saveProduct({
                id: prodId,
                barcode: existingBarcode,
                sku: String(m.menuCode || menuId),
                brand: cat.categoryName || 'Birmas',
                varian: prodName,
                productTitle: prodName,
                category: cat.categoryName || 'BEVERAGE',
                subCategory: cat.categoryName || 'Craft Beer',
                defaultUnit: 'BOTOL',
                packageType: 'Botol',
                volume: 330,
                unitVolume: 'ml',
                price: price,
                wpStatus: 'publish',
                lastUpdated: new Date().toISOString(),
              });

              const defaultStore = db.getAllStores()[0]?.id || 'birmas-sudirman';
              db.setProductStock(defaultStore, prodId, qty);
              syncedStores.add(defaultStore);
              totalSyncedProducts++;
            }
          }
        }
        hasMore = false;
        break;
      }

      if (!Array.isArray(items) || items.length === 0) {
        hasMore = false;
        break;
      }

      for (const item of items) {
        const branchCode = String(item.location?.[0]?.branch_code_esb || '').toLowerCase();
        // Records without a linked outlet (location=false) must never fall back to a default store
        if (!branchCode || branchCode === 'behp') continue; // also skips the ESB test branch
        const storeId = (branchCode && BIRMAS_STORE_KEYWORD_MAP.find((m) => m.keywords.includes(branchCode))?.storeId)
          || extractMatchedStoreId(item) || db.resolveStoreIdForStock(item.store || item.store_name || item.storeName || item.branch || item.storeId || '');
        if (!storeId) continue;

        const pv = item.product_variant?.[0];
        const p = pv?.product?.[0];

        const variantSlug = String(pv?.post_name || '').replace(/-+/g, ' ').trim().toUpperCase();
        const prodName = (p?.post_title || variantSlug || item.product_name || item.productName || item.product_title || item.name || item.varian || '').trim();
        if (!prodName) continue;

        // Skip non-retail merchandise
        const categoryName = (p?.product_category?.post_title || item.category || 'BEVERAGE').toUpperCase();
        if (
          prodName.toLowerCase().includes('cleaner') ||
          prodName.toLowerCase().includes('router') ||
          prodName.toLowerCase().includes('es batu') ||
          prodName.toLowerCase().includes('gelas cup')
        ) {
          continue;
        }

        const esbId = item.esb_menu_id || item.id || prodName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const prodId = `erp-${esbId}`;
        const existingBarcode = barcodeMap.get(prodId) || barcodeMap.get(prodName.toLowerCase().trim()) || item.barcode || null;

        const brand = item.brand || db.deriveProductBrand(prodName);
        let varian = item.varian || prodName;
        if (varian.toLowerCase().startsWith(brand.toLowerCase())) {
          varian = varian.slice(brand.length).trim();
        }

        const price = parseFloat(pv?.regular_price ?? item.price ?? 0) || 0;
        const unit = pv?.variant || item.unit || item.defaultUnit || 'BOTOL';
        const stockQty = Math.round(Number(item.stock ?? item.stock_qty ?? item.stockQty ?? item.qty ?? 0) || 0);

        db.saveProduct({
          id: prodId,
          barcode: existingBarcode,
          sku: item.sku || `SKU-${esbId}`,
          brand: brand,
          varian: varian || prodName,
          productTitle: prodName,
          category: categoryName,
          subCategory: brand,
          defaultUnit: unit,
          packageType: unit.toLowerCase().includes('can') || unit.toLowerCase().includes('kaleng') ? 'Kaleng' : 'Botol',
          volume: parseInt(pv?.volume || item.volume) || (prodName.includes('620') ? 620 : 330),
          unitVolume: pv?.unit_volume || item.unitVolume || 'ml',
          price: price,
          wpStatus: 'publish',
          lastUpdated: new Date().toISOString(),
        });

        db.setProductStock(storeId, prodId, stockQty);
        syncedStores.add(storeId);
        totalSyncedProducts++;
      }

      if (items.length < PAGE_SIZE || isSingleShotEsbEndpoint) {
        hasMore = false;
        break;
      }

      page++;
      await new Promise((r) => setTimeout(r, 100));
    }

    // After a complete pull, drop stock rows the server no longer reports so stale imports can't linger
    if (totalSyncedProducts > 0 && !fetchFailed && !isSingleShotEsbEndpoint) {
      const pruned = db.pruneMissingFeedStocks(db.getDb(), syncStartedAt, [...syncedStores]);
      if (pruned) console.log(`[Birmas Server Sync] Removed ${pruned} stale stock rows.`);
    }

    if (totalSyncedProducts > 0) {
      db.setConfig('last_birmas_server_synced_at', new Date().toISOString());
      if (!fetchFailed) {
        try { captureStockSnapshot(db.getDb(), new Date(), { minimumSyncedAt: syncStartedAt }); } catch (snapshotError) { console.warn('[Stock Snapshots] Capture failed:', snapshotError.message); }
      } else {
        try { recordStockSnapshotStatus(db.getDb(), 'failed', 'Partial stock response; daily snapshot not captured.'); } catch (logError) { console.warn('[Stock Snapshot Log] Failed:', logError.message); }
      }
      console.log(`[Birmas Server Sync] Completed! Synced ${totalSyncedProducts} store stocks from ${targetUrl}.`);
    } else {
      try { recordStockSnapshotStatus(db.getDb(), 'no_data', 'The sync completed without stock records.'); } catch (logError) { console.warn('[Stock Snapshot Log] Failed:', logError.message); }
      console.log(`[Birmas Server Sync] Finished querying ${targetUrl}.`);
    }

    return {
      success: true,
      message: totalSyncedProducts > 0 
        ? `Successfully synchronized ${totalSyncedProducts} store stocks from ${targetUrl}`
        : `Connected to ${targetUrl}. No product stock records were returned. (Endpoint used: ${resolvedEndpoint || 'None'})`,
      totalSyncedProducts,
      urlCalled: targetUrl,
      endpointUsed: resolvedEndpoint || '(Direct URL - No Endpoint Added)',
      source: 'birmas_server',
    };
  } catch (err) {
    console.warn('[Birmas Server Sync Notice]:', err.message);
    try { recordStockSnapshotStatus(db.getDb(), 'failed', err.message); } catch (logError) { console.warn('[Stock Snapshot Log] Failed:', logError.message); }
    return { success: false, error: err.message };
  } finally {
    isBirmasServerSyncing = false;
  }
}

// ==========================================
// MY ESB ERP INVENTORY SYNC ENGINE
// Pulls directly from My ESB ERP (Stock Period List)
// ==========================================
let isErpSyncing = false;

const DEFAULT_ERP_COOKIE = process.env.ESB_COOKIE || '';
const DEFAULT_ERP_CSRF = 'YG3zBCat5kSNTL7OxAYsz9Az4Rt7B2fsyYtF8Y3WYCQsWZROfp-DAOsj3_2AZHyFkUWWLg1VLdTwyHTD55gnSg==';

export async function runDirectESBERPSync(options = {}) {
  if (isErpSyncing) {
    return { success: false, message: 'ERP Stock sync is already running in background' };
  }
  isErpSyncing = true;
  try {
    const savedCookie = db.getConfig('esb_erp_cookie');
    const savedCsrf = db.getConfig('esb_erp_csrf');
    const cookie = options.cookie || savedCookie || DEFAULT_ERP_COOKIE;
    const csrf = options.csrf || savedCsrf || DEFAULT_ERP_CSRF;

    if (options.cookie) db.setConfig('esb_erp_cookie', options.cookie);
    if (options.csrf) db.setConfig('esb_erp_csrf', options.csrf);

    const today = new Date().toISOString().split('T')[0];

    // The 4 official Birmas locations in ESB ERP
    const allBranches = [
      { branchId: 3, locationId: 5, storeId: 'birmas-kuningan', name: 'BIRMAS KUNINGAN' },
      { branchId: 2, locationId: 4, storeId: 'birmas-sudirman', name: 'BIRMAS SUDIRMAN' },
      { branchId: 5, locationId: 9, storeId: 'birmas-kwitang', name: 'BIRMAS KWITANG' },
      { branchId: 9, locationId: 17, storeId: 'birmas-lebak-bulus', name: 'BIRMAS LEBAK BULUS' },
    ];

    // Sync requested store or all 4 official locations
    const targetBranches = options.storeId && options.storeId !== 'all'
      ? allBranches.filter((b) => b.storeId === options.storeId)
      : allBranches;

    const existingProducts = db.getAllProducts();
    const barcodeMap = new Map();
    for (const p of existingProducts) {
      if (p.barcode) {
        barcodeMap.set(p.id, p.barcode);
        if (p.productTitle) barcodeMap.set(p.productTitle.toLowerCase().trim(), p.barcode);
      }
    }

    let totalSyncedProducts = 0;
    const sampleItems = [];

    // Filter out non-inventory outlet hardware/assets
    const excludedCategories = [
      'PERLENGKAPAN OUTLET',
      'ASSET',
      'NON DEPRECIATED ASSET',
      'ELECTRONIC',
      'RENOVATION',
      'TABLET',
      'KITCHENWARE AND SUPPLIES',
    ];

    let isSessionExpired = false;
    for (const b of targetBranches) {
      if (isSessionExpired) break;
      for (let page = 1; page <= 16; page++) {
        const url = `https://erp.esb.co.id/stock-period?StockCardForm%5BcategoryTypeID%5D%5B%5D=1&StockCardForm%5BbranchID%5D=${b.branchId}&StockCardForm%5BlocationID%5D%5B%5D=${b.locationId}&StockCardForm%5BstockDate%5D=${today}&_pjax=%23search-pjax&page=${page}`;
        let res;
        try {
          res = await fetch(url, {
            headers: {
              cookie,
              'x-csrf-token': csrf,
              'x-pjax': 'true',
              'x-pjax-container': '#search-pjax',
              'x-requested-with': 'XMLHttpRequest',
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/154.0.0.0',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(15000),
          });
        } catch (fetchErr) {
          console.warn(`[ESB ERP Sync] Network notice: ${fetchErr.message}`);
          break;
        }

        // Check if ERP session has expired or requires authentication (302 redirect)
        if (res.status === 302 || res.status === 401 || res.status === 403 || res.url.includes('/site/login')) {
          console.log('[ESB ERP Sync] Notice: ESB ERP session requires fresh credentials (HTTP 302 redirect). Preserving local SQLite database.');
          isSessionExpired = true;
          break;
        }

        if (!res.ok) {
          console.log(`[ESB ERP Sync] Page ${page} finished with status ${res.status}`);
          break;
        }

        const html = await res.text();
        const rows = html.match(/<tr[^>]*data-key[^>]*>[\s\S]*?<\/tr>/gi) || [];
        if (rows.length === 0) break;

        for (const r of rows) {
          const cells = [];
          for (const m of r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
            cells.push(m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
          }
          if (cells.length >= 10 && cells[0] !== '#') {
            const idMatch = r.match(/productID%22%3A(\d+)/i) || r.match(/"productID":(\d+)/i);
            const productId = idMatch ? idMatch[1] : `erp-${totalSyncedProducts + 1}`;
            const prodName = cells[3] || '';
            const prodCode = cells[4] || '';
            const category = cells[5] || '';
            const subCategory = cells[6] || '';
            const defaultUnit = cells[7] || '';
            const stockQty = parseFloat(cells[9]?.replace(/\./g, '').replace(',', '.')) || 0;
            const availableQty = parseFloat(cells[11]?.replace(/\./g, '').replace(',', '.')) || 0;
            const price = parseFloat(cells[12]?.replace(/\./g, '').replace(',', '.')) || 0;

            // Skip non-merchandise supplies
            if (
              excludedCategories.includes(category.toUpperCase()) ||
              prodName.toLowerCase().includes('cleaner') ||
              prodName.toLowerCase().includes('router') ||
              prodName.toLowerCase().includes('shovel')
            ) {
              continue;
            }

            const prodId = `erp-${productId}`;
            const existingBarcode = barcodeMap.get(prodId) || barcodeMap.get(prodName.toLowerCase().trim()) || null;

            let brand = subCategory || 'Birmas';
            let varian = prodName;
            if (varian.toLowerCase().startsWith(brand.toLowerCase())) {
              varian = varian.slice(brand.length).trim();
            }

            db.saveProduct({
              id: prodId,
              barcode: existingBarcode,
              sku: prodCode || `SKU-${productId}`,
              brand: brand,
              varian: varian || prodName,
              productTitle: prodName,
              category: category,
              subCategory: subCategory,
              defaultUnit: defaultUnit,
              packageType: defaultUnit === 'CAN' ? 'Kaleng' : 'Botol',
              volume: prodName.includes('620') ? 620 : 330,
              unitVolume: 'ml',
              price: price,
              wpStatus: 'publish',
              lastUpdated: new Date().toISOString(),
            });

            db.setProductStock(b.storeId, prodId, availableQty);
            totalSyncedProducts++;
            if (sampleItems.length < 5) {
              sampleItems.push({ id: prodId, name: prodName, availableQty, store: b.name });
            }
          }
        }
      }
      console.log(`[ESB ERP Sync] Finished location: ${b.name}`);
    }

    db.setConfig('last_esb_erp_synced_at', new Date().toISOString());
    console.log(`[ESB ERP Sync] Success! Synced ${totalSyncedProducts} items from 4 Birmas store locations.`);
    return {
      success: true,
      totalSyncedProducts,
      sampleItems,
      lastSyncedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.error('[ESB ERP Sync] Error:', err);
    return { success: false, message: err.message };
  } finally {
    isErpSyncing = false;
  }
}

const loginFails = new Map();

async function startServer() {
  const app = express();
  app.set('trust proxy', 'loopback');
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // No CORS headers: the dashboard is same-origin, and server-to-server pushes do not need them.
  // Every /api call needs a valid (1 hour) session token, except login/logout and the Birmas server push endpoints.
  const PUBLIC_API = new Set(['/api/auth/login', '/api/auth/logout', '/api/stock/push', '/api/sync/push', '/api/sales/push', '/api/esb/webhook']);
  app.use('/api', (req, res, next) => {
    const pubUrl = req.originalUrl.split('?')[0];
    if (PUBLIC_API.has(pubUrl)) {
      if (pubUrl.endsWith('/login') || pubUrl.endsWith('/logout')) return next();
      // Push endpoints: when any ingest token is configured it is mandatory
      const accepted = [process.env.STOCK_INGEST_TOKEN, db.getConfig('birmas_server_token')].map((t) => String(t || '').trim()).filter(Boolean);
      const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || String(req.headers['x-ingest-token'] || '').trim();
      const tokenOk = given && accepted.includes(given);
      const userSession = !tokenOk && pubUrl === '/api/sales/push' && /^Bearer\s+\S+$/i.test(req.headers.authorization || '')
        ? db.getAuthSession(given) : null;
      if (accepted.length) {
        if (!tokenOk && !userSession) return res.status(401).json({ success: false, error: 'Unauthorized' });
      }
      if (userSession && !['owner', 'admin', 'superadmin'].includes(userSession.role)) return res.status(403).json({ success: false, error: 'Access denied.' });
      if (userSession) req.authUser = userSession;
      return next();
    }
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    const session = match ? db.getAuthSession(match[1]) : null;
    if (!session) return res.status(401).json({ success: false, error: 'Session expired - please log in again.' });
    const url = req.originalUrl.split('?')[0];
    const isConfig = /^\/api\/(wordpress|esb|birmas)\/(config|erp-config)$/.test(url) && req.method !== 'GET';
    const salesOnly = url.startsWith('/api/sales') && session.role === 'auditor';
    const stockOnly = !url.startsWith('/api/sales') && session.role === 'admin' && !url.startsWith('/api/stores') && !url.startsWith('/api/account/');
    if (isConfig && !['superadmin', 'owner'].includes(session.role)) return res.status(403).json({ success: false, error: 'Superadmin only.' });
    const stockWork = session.role === 'superadmin' && req.method !== 'GET' && /^\/api\/(upload|products|audit\/(scan|adjust|reset|finalize|notes|session)|crew)(\/|$)/.test(url);
    if (stockWork) return res.status(403).json({ success: false, error: 'Access denied.' });
    if (url.startsWith('/api/crew') && process.env.NODE_ENV !== 'development') return res.status(404).json({ success: false, error: 'Crew workflows are not enabled in this environment.' });
    if (url.startsWith('/api/crew') && !['owner', 'crew'].includes(session.role)) return res.status(403).json({ success: false, error: 'Crew access only.' });
    if (session.role === 'crew' && url !== '/api/account/credentials') {
      const crewAllowed =
        (req.method === 'GET' && ['/api/stores', '/api/products', '/api/audit/state', '/api/audit/notes', '/api/audit/history', '/api/audit/esb-freshness'].includes(url)) ||
        (['GET', 'POST'].includes(req.method) && /^\/api\/audit\/session\/[^/]+\/lock$/.test(url)) ||
        (req.method === 'POST' && ['/api/audit/scan', '/api/audit/adjust', '/api/audit/finalize', '/api/products/match-barcode'].includes(url)) ||
        (req.method === 'PUT' && url === '/api/audit/notes') ||
        (req.method === 'DELETE' && (url === '/api/audit/notes' || /^\/api\/products\/[^/]+\/barcode$/.test(url))) ||
        url.startsWith('/api/crew/') || url === '/api/account/credentials';
      if (!crewAllowed) return res.status(403).json({ success: false, error: 'Crew accounts can only use their Stock Audit crew page.' });
      if (!session.storeId) return res.status(403).json({ success: false, error: 'Crew account has no assigned store.' });
      req.authUser = session;
      const pathStoreId = /^\/api\/audit\/session\/([^/]+)\/lock$/.exec(url)?.[1];
      if ([req.body?.storeId, req.query?.storeId, pathStoreId].some((id) => id && id !== session.storeId)) return res.status(403).json({ success: false, error: 'This crew account is assigned to another store.' });
      if (req.body && ['POST', 'PUT', 'PATCH'].includes(req.method) && !req.body.storeId) req.body.storeId = session.storeId;
      if (req.query && !req.query.storeId && ['GET', 'DELETE'].includes(req.method)) req.query.storeId = session.storeId;
      if (url.startsWith('/api/crew/allocations/')) {
        const allocation = db.getDb().prepare(`
          SELECT d.source_store_id AS sourceStoreId, a.dest_store_id AS destStoreId
          FROM crew_allocations a JOIN crew_deliveries d ON d.id = a.delivery_id
          WHERE a.id = ?
        `).get(Number(req.params?.id || url.split('/').at(-1)));
        const action = req.body?.action;
        const canSend = allocation?.sourceStoreId === session.storeId && action === 'sent';
        const canReceive = allocation?.destStoreId === session.storeId && action === 'received';
        if (!canSend && !canReceive) return res.status(403).json({ success: false, error: 'Only the sending crew can mark sent, and only the receiving crew can mark received.' });
      }
    }
    if (salesOnly || stockOnly) return res.status(403).json({ success: false, error: 'Access denied.' });
    req.authUser ||= session;
    next();
  });

  // Ensure SQLite tables are initialized
  initializeAccountManagement(db.getDb());
  registerAccountRoutes(app, db.getDb);

  // 1. Stores API (Unified for both Store Audit CCTV and Physical Stock Audit)
  app.get('/api/stores', (req, res) => {
    try {
      const cctvStores = storeAuditService.getCctvStores() || [];
      const stockStores = db.getAllStores() || [];

      const map = new Map();

      // First register all known store branches from stock database
      stockStores.forEach((s, idx) => {
        const cleanName = String(s.name || '').toLowerCase().replace(/^birmas\s+/i, '').trim();
        map.set(cleanName, {
          id: s.id,
          store_id: s.store_id || null,
          name: s.name,
          locationCode: s.locationCode || s.location_code || 'BRM',
          esbBranchCode: s.esbBranchCode || s.esb_branch_code || 'BRM',
        });
      });

      // Merge and update with CCTV audit store records
      cctvStores.forEach((cs, idx) => {
        const cleanCsName = String(cs.name || '').toLowerCase().replace(/^birmas\s+/i, '').trim();
        const existing = map.get(cleanCsName);
        if (existing) {
          existing.store_id = cs.store_id || existing.store_id;
          existing.name = cs.name;
        } else {
          map.set(cleanCsName, {
            id: `birmas-${cleanCsName.replace(/[^a-z0-9]/g, '-')}`,
            store_id: cs.store_id || null,
            name: cs.name,
            locationCode: `BRM-${cleanCsName.substring(0, 3).toUpperCase()}`,
            esbBranchCode: cleanCsName.toUpperCase(),
          });
        }
      });

      // Stores without a CCTV audit id get unique ids above the highest real one
      const all = Array.from(map.values());
      let nextId = Math.max(0, ...all.map((s) => Number(s.store_id) || 0)) + 1;
      all.forEach((s) => { if (!s.store_id) s.store_id = nextId++; });
      const activeRows = db.getDb().prepare(`SELECT store_id,
        MAX(CASE WHEN stock_qty <> 0 THEN 1 ELSE 0 END) AS hasStock,
        MAX(CASE WHEN observed_stock_qty IS NOT NULL AND last_synced IS NOT NULL THEN 1 ELSE 0 END) AS hasInventory
        FROM store_stocks GROUP BY store_id`).all();
      const inventoryIds = new Set(activeRows.filter((r) => r.hasInventory).map((r) => r.store_id));
      const stockedIds = new Set(activeRows.filter((r) => r.hasStock).map((r) => r.store_id));
      all.forEach((s) => { s.hasInventory = inventoryIds.has(s.id); s.hasStock = stockedIds.has(s.id); });
      const result = all.sort((a, b) => a.store_id - b.store_id);
      res.json(req.authUser?.role === 'crew'
        ? result.filter((store) => ['birmas-kuningan', 'birmas-kwitang', 'birmas-sudirman'].includes(store.id))
        : result);
    } catch (err) {
      console.warn('[/api/stores] Fallback error:', err.message);
      const stores = db.getAllStores();
      res.json(req.authUser?.role === 'crew'
        ? stores.filter((store) => ['birmas-kuningan', 'birmas-kwitang', 'birmas-sudirman'].includes(store.id))
        : stores);
    }
  });

  app.post('/api/stores', (req, res) => {
    const { name, locationCode, esbBranchCode } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'Store name is required' });
    }
    const id = req.body.id || `birmas-${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
    const newStore = {
      id,
      name,
      locationCode: locationCode || `BRM-${id.substring(7, 10).toUpperCase()}`,
      esbBranchCode: esbBranchCode || `ESB_${id.substring(7, 10).toUpperCase()}`,
    };
    db.saveStore(newStore);
    res.json({ success: true, store: newStore, stores: db.getAllStores() });
  });

  app.delete('/api/stores/:id', (req, res) => {
    const { id } = req.params;
    db.deleteStore(id);
    res.json({ success: true, stores: db.getAllStores() });
  });

  // 2. Products API
  app.get('/api/products', (req, res) => {
    const products = db.getAllProducts();
    if (req.authUser?.role === 'crew') {
      res.json(products.map((product) => ({
        ...product,
        stockByStore: Object.prototype.hasOwnProperty.call(product.stockByStore || {}, req.authUser.storeId)
          ? { [req.authUser.storeId]: Number(product.stockByStore[req.authUser.storeId]) || 0 } : {},
      })));
      return;
    }
    res.json(products);
  });

  // 3. Add or match new barcode
  app.post('/api/products/match-barcode', (req, res) => {
    try {
      const payload = req.body;
      if (!payload.barcode) {
        return res.status(400).json({ error: 'Barcode is required' });
      }

      const cleanBarcode = payload.barcode.trim();
      const all = db.getAllProducts();
      const targetTitle = (payload.productTitle || payload.varian || '').toLowerCase().trim();
      const existing = (payload.productId || payload.wpId)
        ? all.find(p => p.id === (payload.productId || payload.wpId))
        : (targetTitle ? all.find(p => (p.productTitle && p.productTitle.toLowerCase().trim() === targetTitle) || (p.varian && p.varian.toLowerCase().trim() === targetTitle)) : null);
      if (req.authUser?.role === 'crew') {
        if (!existing || !(Number(existing.stockByStore?.[req.authUser.storeId]) > 0)) {
          return res.status(403).json({ success: false, message: 'Product is not in stock at your store.' });
        }
        if (all.some((p) => p.id !== existing.id && p.barcode === cleanBarcode)) {
          return res.status(409).json({ success: false, message: 'Barcode is already assigned to another product.' });
        }
      }

      const productItem = {
        id: existing ? existing.id : (payload.wpId || `prod-${Date.now()}`),
        barcode: cleanBarcode,
        sku: existing?.sku || payload.sku || `SKU-${Date.now().toString().slice(-4)}`,
        brand: existing?.brand || payload.brand || 'Birmas',
        varian: existing?.varian || payload.varian || cleanBarcode,
        productTitle: existing?.productTitle || payload.productTitle || `${existing?.brand || payload.brand || 'Birmas'} ${existing?.varian || payload.varian || cleanBarcode}`,
        packageType: existing?.packageType || payload.packageType || 'Kaleng',
        volume: existing?.volume || payload.volume || 330,
        unitVolume: existing?.unitVolume || payload.unitVolume || 'ml',
        price: existing?.price !== undefined ? existing.price : (payload.price || 0),
        stockByStore: existing?.stockByStore || payload.stockByStore || {},
        wpStatus: 'publish',
        lastUpdated: new Date().toISOString(),
      };

      // A barcode can belong to only one product; moving it clears the old owner.
      db.getDb().prepare('UPDATE products SET barcode = NULL WHERE barcode = ? AND id <> ?;').run(cleanBarcode, productItem.id);
      db.saveProduct(productItem);

      // Preserve any counts already scanned under the synthetic `id:<productId>` key
      // (used before this product had a real barcode) by migrating them onto the
      // newly-assigned barcode.
      try {
        const sqliteDb = db.getDb();
        sqliteDb.prepare('UPDATE audit_scans SET barcode = ? WHERE barcode = ?;').run(cleanBarcode, `id:${productItem.id}`);
      } catch (_) {}

      res.json({
        success: true,
        message: `Barcode ${cleanBarcode} linked successfully to ${productItem.productTitle || productItem.varian}`,
        product: productItem,
      });
    } catch (err) {
      console.error('[Add/Change Barcode Error]:', err);
      const isReadonly = /readonly database/i.test(err.message || '');
      res.status(500).json({
        success: false,
        error: err.message,
        message: isReadonly
          ? 'Cannot save barcode: the database file or its folder is not writable by the server process. Run: ls -la data/ && whoami, then chown/chmod the "data" directory and data/birmas_audit.sqlite so the user running "node server.js" (or your process manager) can write to them.'
          : (err.message || 'Failed to save barcode'),
      });
    }
  });

  // Clear a product's barcode without deleting the product (some products have none)
  app.delete('/api/products/:id/barcode', (req, res) => {
    const sqliteDb = db.getDb();
    const prod = db.getAllProducts().find((p) => String(p.id) === String(req.params.id));
    if (!prod) return res.status(404).json({ success: false, message: 'Product not found' });
    if (req.authUser?.role === 'crew' && !(Number(prod.stockByStore?.[req.authUser.storeId]) > 0)) {
      return res.status(403).json({ success: false, message: 'Product is not in stock at your store.' });
    }
    sqliteDb.prepare('UPDATE products SET barcode = NULL WHERE id = ?;').run(prod.id);
    if (prod.barcode) {
      sqliteDb.prepare('UPDATE audit_scans SET barcode = ? WHERE barcode = ?;').run(`id:${prod.id}`, prod.barcode);
    }
    res.json({ success: true, message: 'Barcode cleared' });
  });

  app.delete('/api/products/match-barcode/:barcode', (req, res) => {
    const { barcode } = req.params;
    const all = db.getAllProducts();
    const prod = all.find(p => p.barcode === barcode);
    if (prod) {
      const sqliteDb = db.getDb();
      sqliteDb.prepare('DELETE FROM products WHERE id = ?;').run(prod.id);
      sqliteDb.prepare('DELETE FROM store_stocks WHERE product_id = ?;').run(prod.id);
    }
    res.json({ success: true, message: `Barcode ${barcode} removed from SQLite` });
  });

  // 4. Audit State per store
  app.get('/api/audit/state', (req, res) => {
    const stores = db.getAllStores();
    const storeId = req.authUser?.role === 'crew'
      ? req.authUser.storeId
      : (req.query.storeId) || (stores[0]?.id || 'birmas-sudirman');
    const scans = db.getScansByStore(storeId);
    
    // Calculate counts per barcode
    const counts = {};
    for (const s of scans) {
      counts[s.barcode] = (counts[s.barcode] || 0) + 1;
    }

    res.json({
      storeId,
      counts,
      scanLogs: scans,
      totalScans: scans.length,
    });
  });

  // 5. Send physical scan (also used by the per-row "+" button in the comparison
  // table, which may not have a real barcode yet - in that case the frontend sends
  // a synthetic `id:<productId>` key alongside productId so the product can still be
  // matched and counted individually instead of collapsing onto a shared empty key)
  // A locked store accepts no counting changes until Bertha unlocks it or the 3-day lock expires
  app.use(['/api/audit/scan', '/api/audit/adjust', '/api/audit/reset', '/api/audit/finalize', '/api/audit/notes'], (req, res, next) => {
    if (req.method === 'GET') return next();
    const stores = db.getAllStores();
    const storeId = req.body?.storeId || req.query?.storeId || (req.path.endsWith('/scan') || req.path.endsWith('/adjust') ? stores[0]?.id : '') || '';
    if (storeId && db.getSessionLockState(storeId).isLocked) {
      return res.status(423).json({ success: false, error: 'This audit session is locked. Only Bertha can unlock it, or it opens automatically after 3 days.' });
    }
    next();
  });
  app.post('/api/audit/scan', (req, res) => {
    const stores = db.getAllStores();
    const { barcode, productId, storeId = (stores[0]?.id || 'birmas-sudirman'), auditorName = 'Auditor' } = req.body;
    if (!barcode && !productId) {
      return res.status(400).json({ error: 'Barcode is required' });
    }

    const products = db.getAllProducts();
    let clean = (barcode || '').trim();
    const normCode = (v) => String(v || '').replace(/[^0-9A-Za-z]/g, '').replace(/^0+(?=.)/, '').toLowerCase();
    let product = clean ? products.find((p) => p.barcode === clean) : null;
    if (!product && clean && !clean.startsWith('id:')) {
      const want = normCode(clean);
      product = products.find((p) => p.barcode && normCode(p.barcode) === want) || null;
      if (product) clean = String(product.barcode).trim();
    }
    if (!product && productId) {
      product = products.find((p) => String(p.id) === String(productId));
      if (product && !clean) clean = `id:${product.id}`;
    }

    if (!product) {
      return res.status(404).json({
        success: false,
        message: `Barcode ${clean || barcode || ''} is not registered in the database.`,
        unknownBarcode: clean || barcode,
      });
    }

    const scans = db.getScansByStore(storeId);
    const currentCount = scans.filter(s => s.barcode === clean).length;
    const newCount = currentCount + 1;

    const scanEvent = {
      id: `scan-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      timestamp: new Date().toISOString(),
      barcode: clean,
      brand: product.brand,
      varian: product.varian,
      scanSequence: newCount,
      storeId,
      auditorName,
    };

    db.saveScan(scanEvent);

    const wpExpected = (product.stockByStore && product.stockByStore[storeId]) ?? 0;
    const discrepancy = newCount - wpExpected;

    res.json({
      success: true,
      message: `${product.brand} ${product.varian} counted (${newCount}/${wpExpected})`,
      product,
      scannedCount: newCount,
      wpExpected,
      discrepancy,
      status: discrepancy === 0 ? 'matched' : discrepancy < 0 ? 'missing' : 'surplus',
      scanEvent,
    });
  });

  // 6. Manual Adjust Count (barcode here may be a real barcode OR a synthetic
  // `id:<productId>` key for products that don't have a barcode assigned yet -
  // see scanKeyFor() in useAuditStore.js. Each product gets its own key so
  // adjusting one row's count never affects any other row.)
  app.post('/api/audit/adjust', (req, res) => {
    const { barcode, productId, storeId = 'birmas-sudirman', count, delta } = req.body;
    if (!barcode) return res.status(400).json({ error: 'Barcode required' });

    const scans = db.getScansByStore(storeId);
    const barcodeScans = scans.filter(s => s.barcode === barcode);
    const current = barcodeScans.length;
    
    let targetCount = current;
    if (typeof count === 'number') {
      targetCount = Math.max(0, count);
    } else if (typeof delta === 'number') {
      targetCount = Math.max(0, current + delta);
    }

    if (targetCount > current) {
      const diff = targetCount - current;
      const products = db.getAllProducts();
      const product = products.find(p => p.barcode === barcode) ||
        (productId ? products.find(p => String(p.id) === String(productId)) : null);
      for (let i = 0; i < diff; i++) {
        db.saveScan({
          storeId,
          barcode,
          brand: product?.brand || '',
          varian: product?.varian || '',
          scanSequence: current + i + 1,
          auditorName: 'Adjusted',
        });
      }
    } else if (targetCount < current) {
      const sqliteDb = db.getDb();
      const toDelete = current - targetCount;
      const scanIdsToDelete = barcodeScans.slice(0, toDelete).map(s => `'${s.id}'`).join(',');
      if (scanIdsToDelete) {
        sqliteDb.exec(`DELETE FROM audit_scans WHERE id IN (${scanIdsToDelete});`);
      }
    }

    res.json({ success: true, count: targetCount });
  });

  // 7. Reset audit for store
  app.post('/api/audit/reset', (req, res) => {
    const stores = db.getAllStores();
    const { storeId = (stores[0]?.id || 'birmas-sudirman') } = req.body;
    db.clearScansByStore(storeId);
    res.json({ success: true, message: `Physical count reset for ${storeId}` });
  });

  // 8. Finalize Audit
  app.post('/api/audit/finalize', (req, res) => {
    const audit = req.body;
    if (req.authUser?.role === 'crew') audit.pushedToWordPress = false;
    if (!audit.storeId) return res.status(400).json({ error: 'Store ID required' });

    const allItems = Array.isArray(audit.items) ? audit.items : (Array.isArray(audit.records) ? audit.records : []);
    const metrics = db.computeAuditMetrics(allItems);
    const num = (v, fallback) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
    const nowIso = new Date().toISOString();
    const totalScanned = num(audit.totalScanned, metrics.totalScanned);
    const missingCount = num(audit.missingCount, metrics.missingCount);
    // Keep only products that carry audit information (drop zero-stock/unscanned-zero rows) to keep the archive small
    const keptItems = allItems
      .filter((it) => (Number(it.wpExpectedQty) || 0) !== 0 || (Number(it.scannedCount) || 0) !== 0)
      .map((it) => ({
        wpId: it.wpId || it.productId || '',
        barcode: it.barcode || '',
        productTitle: it.productTitle || it.varian || '',
        varian: it.varian || '',
        brand: it.brand || it.subCategory || '',
        category: it.category || '',
        wpExpectedQty: Number(it.wpExpectedQty) || 0,
        scannedCount: Number(it.scannedCount) || 0,
        discrepancy: Number(it.discrepancy) || 0,
        status: it.status || '',
        ...(it.note ? { note: String(it.note) } : {}),
      }));

    const auditRecord = {
      id: audit.id || `audit-${Date.now()}`,
      storeId: audit.storeId,
      storeName: audit.storeName || 'Birmas Store',
      auditorName: audit.auditorName || 'Auditor',
      timestamp: nowIso,
      startedAt: audit.startedAt || null,
      completedAt: audit.completedAt || nowIso,
      totalItems: totalScanned,
      varianceCount: missingCount,
      totalExpected: num(audit.totalExpected, metrics.totalExpected),
      totalScanned,
      matchedCount: num(audit.matchedCount, metrics.matchedCount),
      missingCount,
      surplusCount: num(audit.surplusCount, metrics.surplusCount),
      accuracy: num(audit.accuracy, metrics.accuracy),
      notes: audit.notes ? String(audit.notes) : '',
      records: keptItems,
      items: keptItems,
    };

    db.saveAuditHistoryRecord(auditRecord);

    // Keep a queryable copy of the per-product notes written during this audit
    try {
      const sqlite = db.getDb();
      sqlite.exec('CREATE TABLE IF NOT EXISTS audit_history_notes (audit_id TEXT NOT NULL, product_id TEXT, product_name TEXT, barcode TEXT, scanned_qty INTEGER, esb_qty INTEGER, note TEXT NOT NULL, created_at TEXT);');
      const ins = sqlite.prepare('INSERT INTO audit_history_notes (audit_id, product_id, product_name, barcode, scanned_qty, esb_qty, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?);');
      for (const it of keptItems) {
        if (it && it.note) ins.run(auditRecord.id, String(it.wpId ?? it.productId ?? ''), String(it.productTitle || it.varian || ''), String(it.barcode || ''), num(it.scannedCount), num(it.wpExpectedQty), String(it.note), nowIso);
      }
    } catch (err) {
      console.warn('[Audit] could not save audit notes:', err.message);
    }

    // Update stock in SQLite if pushed
    if (audit.pushedToWordPress && audit.items) {
      const allProducts = db.getAllProducts();
      audit.items.forEach((item) => {
        const prod = allProducts.find((p) => p.barcode === item.barcode);
        if (prod) {
          db.setProductStock(audit.storeId, prod.id, item.scannedCount, { observed: false });
        }
      });
    }

    // Clear active scans for this store
    db.clearScansByStore(audit.storeId);

    res.json({
      success: true,
      message: 'Audit signed off and persisted in SQLite history',
      audit: auditRecord,
    });
  });

  // Per-product notes written by the auditor during a Stock Audit session
  const ensureNotesTable = () => db.getDb().exec(
    'CREATE TABLE IF NOT EXISTS audit_product_notes (store_id TEXT NOT NULL, product_id TEXT NOT NULL, note TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (store_id, product_id));'
  );
  app.get('/api/audit/notes', (req, res) => {
    ensureNotesTable();
    const rows = db.getDb().prepare('SELECT product_id, note FROM audit_product_notes WHERE store_id = ?;').all(String(req.query.storeId || ''));
    res.json({ success: true, notes: Object.fromEntries(rows.map((r) => [r.product_id, r.note])) });
  });
  app.put('/api/audit/notes', (req, res) => {
    ensureNotesTable();
    const { storeId, productId } = req.body || {};
    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (!storeId || !productId) return res.status(400).json({ success: false, error: 'storeId and productId are required' });
    if (!note) {
      db.getDb().prepare('DELETE FROM audit_product_notes WHERE store_id = ? AND product_id = ?;').run(storeId, String(productId));
    } else {
      db.getDb().prepare('INSERT OR REPLACE INTO audit_product_notes (store_id, product_id, note, updated_at) VALUES (?, ?, ?, ?);').run(storeId, String(productId), note, new Date().toISOString());
    }
    res.json({ success: true });
  });
  app.delete('/api/audit/notes', (req, res) => {
    ensureNotesTable();
    db.getDb().prepare('DELETE FROM audit_product_notes WHERE store_id = ?;').run(String(req.query.storeId || ''));
    res.json({ success: true });
  });

  // ESB freshness: when the ESB quantities last actually changed (not just when we last pulled them)
  app.get('/api/audit/esb-freshness', (req, res) => {
    const offset = Number(req.query.offset || 0);
    res.json({ success: true, ...db.getStockFreshness(String(req.query.storeId || ''), offset) });
  });

  // ---- Crew: deliveries that arrive at one store and are split across branches ----
  const ensureCrewTables = () => db.getDb().exec(`
    CREATE TABLE IF NOT EXISTS crew_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_store_id TEXT NOT NULL, arrived_on TEXT NOT NULL,
      note TEXT, created_by TEXT, created_at TEXT NOT NULL, source_esb_on TEXT
    );
    CREATE TABLE IF NOT EXISTS crew_delivery_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id INTEGER NOT NULL, product_id TEXT NOT NULL,
      product_name TEXT NOT NULL, qty_total REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS crew_allocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, line_id INTEGER NOT NULL, delivery_id INTEGER NOT NULL,
      dest_store_id TEXT NOT NULL, qty REAL NOT NULL, status TEXT NOT NULL DEFAULT 'planned',
      sent_on TEXT, received_on TEXT, source_esb_on TEXT, updated_by TEXT, updated_at TEXT
    );
  `);
  try { db.getDb().exec('ALTER TABLE crew_allocations ADD COLUMN sent_at TEXT;'); } catch (_) {}
  try { db.getDb().exec('ALTER TABLE crew_allocations ADD COLUMN received_at TEXT;'); } catch (_) {}
  const isoDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
  const todayJakarta = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);

  // Has ESB shown a stock increase for this store/product since the event date? (ESB entries are often 1-3 days late)
  const esbStockInSince = (storeId, productId, sinceDate) => {
    const row = db.getDb().prepare(
      'SELECT changed_at AS at, new_qty - old_qty AS delta FROM stock_changes WHERE store_id = ? AND product_id = ? AND new_qty > old_qty AND changed_at >= ? ORDER BY changed_at LIMIT 1'
    ).get(storeId, productId, `${sinceDate}T00:00:00`);
    return row || null;
  };
  const esbState = (storeId, productId, eventDate) => {
    if (!eventDate) return { state: 'not_yet' };
    const hit = esbStockInSince(storeId, productId, eventDate);
    if (hit) return { state: 'updated', at: hit.at, delta: hit.delta, lagDays: Math.max(0, daysBetween(eventDate, hit.at.slice(0, 10))) };
    const waiting = Math.max(0, daysBetween(eventDate, todayJakarta()));
    return { state: waiting > 3 ? 'overdue' : 'waiting', waitingDays: waiting };
  };

  const loadDeliveries = (storeId, viewer = null) => {
    ensureCrewTables();
    const sqlite = db.getDb();
    const ids = sqlite.prepare(
      'SELECT id FROM crew_deliveries WHERE source_store_id = ? OR id IN (SELECT delivery_id FROM crew_allocations WHERE dest_store_id = ?) ORDER BY arrived_on DESC, id DESC'
    ).all(storeId, storeId).map((r) => r.id);
    return ids.map((id) => {
      const d = sqlite.prepare('SELECT * FROM crew_deliveries WHERE id = ?').get(id);
      const lines = sqlite.prepare('SELECT * FROM crew_delivery_lines WHERE delivery_id = ? ORDER BY product_name').all(id).map((l) => {
        let allocationRows = sqlite.prepare('SELECT * FROM crew_allocations WHERE line_id = ? ORDER BY dest_store_id').all(l.id);
        if (viewer?.role === 'crew' && d.source_store_id !== viewer.storeId) {
          allocationRows = allocationRows.filter((a) => a.dest_store_id === viewer.storeId);
        }
        const allocs = allocationRows.map((a) => ({
          id: a.id, destStoreId: a.dest_store_id, qty: a.qty, status: a.status, sentOn: a.sent_on, receivedOn: a.received_on,
          sentAt: a.sent_at || null, receivedAt: a.received_at || null,
          sourceEsbOn: a.source_esb_on, destEsb: esbState(a.dest_store_id, l.product_id, a.received_on),
        }));
        const forOthers = allocs.reduce((sum, a) => sum + a.qty, 0);
        return {
          id: l.id, productId: l.product_id, productName: l.product_name, qtyTotal: l.qty_total,
          keepQty: l.qty_total - forOthers, sourceEsb: esbState(d.source_store_id, l.product_id, d.arrived_on), allocations: allocs,
        };
      });
      return {
        id: d.id, sourceStoreId: d.source_store_id, arrivedOn: d.arrived_on, note: d.note, createdBy: d.created_by,
        createdAt: d.created_at, lines,
      };
    });
  };

  app.get('/api/crew/deliveries', (req, res) => {
    const storeId = String(req.query.storeId || req.authUser?.storeId || '');
    if (req.authUser?.role === 'crew' && storeId !== req.authUser.storeId) {
      return res.status(403).json({ success: false, error: 'This crew account is assigned to another store.' });
    }
    res.json({ success: true, deliveries: loadDeliveries(storeId, req.authUser) });
  });

  app.post('/api/crew/deliveries', (req, res) => {
    ensureCrewTables();
    const sqlite = db.getDb();
    const { sourceStoreId, lines } = req.body || {};
    const arrivedOn = isoDate(req.body?.arrivedOn) || todayJakarta();
    if (req.authUser?.role === 'crew' && sourceStoreId !== req.authUser.storeId) {
      return res.status(403).json({ success: false, error: 'You can only record deliveries for your assigned store.' });
    }
    const stores = new Set(db.getAllStores().map((st) => st.id));
    if (!stores.has(sourceStoreId)) return res.status(400).json({ success: false, error: 'Choose the store the products arrived at.' });
    if (!Array.isArray(lines) || !lines.length) return res.status(400).json({ success: false, error: 'Add at least one product.' });
    for (const l of lines) {
      const total = Number(l.qtyTotal);
      const others = (l.allocations || []).reduce((sum, a) => sum + Number(a.qty || 0), 0);
      if (!l.productId || !(total > 0)) return res.status(400).json({ success: false, error: 'Every product needs a quantity above 0.' });
      if (others > total) return res.status(400).json({ success: false, error: `${l.productName || l.productId}: more is assigned to other stores than arrived.` });
      if (!db.getAllProducts().some((product) => product.id === String(l.productId))) {
        return res.status(400).json({ success: false, error: `Unknown product: ${l.productName || l.productId}.` });
      }
      for (const a of l.allocations || []) {
        if (Number(a.qty) > 0 && (!stores.has(a.destStoreId) || a.destStoreId === sourceStoreId)) {
          return res.status(400).json({ success: false, error: 'Invalid destination store.' });
        }
        if (req.authUser?.role === 'crew' && Number(a.qty) > 0 &&
          !['birmas-kuningan', 'birmas-kwitang', 'birmas-sudirman'].includes(a.destStoreId)) {
          return res.status(400).json({ success: false, error: 'Crew transfers are limited to Kuningan, Kwitang and Sudirman.' });
        }
      }
    }
    sqlite.exec('BEGIN');
    try {
      const d = sqlite.prepare('INSERT INTO crew_deliveries (source_store_id, arrived_on, note, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(sourceStoreId, arrivedOn, String(req.body?.note || '').slice(0, 300), req.authUser?.name || 'Crew', new Date().toISOString());
      const deliveryId = Number(d.lastInsertRowid);
      for (const l of lines) {
        const li = sqlite.prepare('INSERT INTO crew_delivery_lines (delivery_id, product_id, product_name, qty_total) VALUES (?, ?, ?, ?)')
          .run(deliveryId, String(l.productId), String(l.productName || l.productId).slice(0, 200), Number(l.qtyTotal));
        for (const a of l.allocations || []) {
          if (!(Number(a.qty) > 0)) continue;
          sqlite.prepare('INSERT INTO crew_allocations (line_id, delivery_id, dest_store_id, qty) VALUES (?, ?, ?, ?)')
            .run(Number(li.lastInsertRowid), deliveryId, a.destStoreId, Number(a.qty));
        }
      }
      sqlite.exec('COMMIT');
      res.json({ success: true, id: deliveryId });
    } catch (err) {
      sqlite.exec('ROLLBACK');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Move one store's share along: planned -> sent -> received (dates are entered by the crew, not guessed)
  app.patch('/api/crew/allocations/:id', (req, res) => {
    ensureCrewTables();
    const sqlite = db.getDb();
    const row = sqlite.prepare('SELECT * FROM crew_allocations WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ success: false, error: 'Not found.' });
    const action = String(req.body?.action || '');
    const date = isoDate(req.body?.date) || todayJakarta();
    const by = req.authUser?.name || 'Crew';
    const now = new Date().toISOString();
    if (action === 'sent') {
      if (row.status !== 'planned') return res.status(409).json({ success: false, error: 'Only a planned transfer can be marked sent.' });
      sqlite.prepare("UPDATE crew_allocations SET status = 'sent', sent_on = ?, sent_at = ?, updated_by = ?, updated_at = ? WHERE id = ?").run(date, now, by, now, row.id);
    } else if (action === 'received') {
      if (row.status !== 'sent') return res.status(409).json({ success: false, error: 'The sending crew must mark this transfer On the Way first.' });
      sqlite.prepare("UPDATE crew_allocations SET status = 'received', sent_on = COALESCE(sent_on, ?), sent_at = COALESCE(sent_at, ?), received_on = ?, received_at = ?, updated_by = ?, updated_at = ? WHERE id = ?").run(date, now, date, now, by, now, row.id);
    } else if (action === 'undo') {
      const back = row.status === 'received' ? 'sent' : 'planned';
      sqlite.prepare('UPDATE crew_allocations SET status = ?, received_on = NULL, received_at = NULL, sent_on = CASE WHEN ? = \'planned\' THEN NULL ELSE sent_on END, sent_at = CASE WHEN ? = \'planned\' THEN NULL ELSE sent_at END, updated_by = ?, updated_at = ? WHERE id = ?').run(back, back, back, by, now, row.id);
    } else if (action === 'source_esb_done') {
      sqlite.prepare('UPDATE crew_allocations SET source_esb_on = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(date, by, now, row.id);
    } else {
      return res.status(400).json({ success: false, error: 'Unknown action.' });
    }
    res.json({ success: true });
  });

  app.delete('/api/crew/deliveries/:id', (req, res) => {
    ensureCrewTables();
    const sqlite = db.getDb();
    const id = Number(req.params.id);
    if (req.authUser?.role === 'crew') {
      const delivery = sqlite.prepare('SELECT source_store_id FROM crew_deliveries WHERE id = ?').get(id);
      if (!delivery || delivery.source_store_id !== req.authUser.storeId) {
        return res.status(403).json({ success: false, error: 'Only the sending crew can delete this delivery.' });
      }
    }
    const received = sqlite.prepare("SELECT 1 FROM crew_allocations WHERE delivery_id = ? AND status <> 'planned' LIMIT 1").get(id);
    if (received) return res.status(409).json({ success: false, error: 'Some of this delivery was already sent, so it cannot be deleted.' });
    sqlite.prepare('DELETE FROM crew_allocations WHERE delivery_id = ?').run(id);
    sqlite.prepare('DELETE FROM crew_delivery_lines WHERE delivery_id = ?').run(id);
    sqlite.prepare('DELETE FROM crew_deliveries WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // Products that physically arrived at a store but have not shown up in ESB yet
  app.get('/api/crew/pending-esb', (req, res) => {
    const storeId = String(req.query.storeId || '');
    if (req.authUser?.role === 'crew' && storeId !== req.authUser.storeId) {
      return res.status(403).json({ success: false, error: 'This crew account is assigned to another store.' });
    }
    const out = {};
    for (const d of loadDeliveries(storeId, req.authUser)) {
      for (const l of d.lines) {
        if (d.sourceStoreId === storeId && l.sourceEsb.state !== 'updated') {
          out[l.productId] = { name: l.productName, qty: (out[l.productId]?.qty || 0) + l.qtyTotal };
        }
        for (const a of l.allocations) {
          if (a.destStoreId === storeId && a.status === 'received' && a.destEsb.state !== 'updated') {
            out[l.productId] = { name: l.productName, qty: (out[l.productId]?.qty || 0) + a.qty };
          }
        }
      }
    }
    res.json({ success: true, pending: out });
  });

  // 9. Audit History
  app.get('/api/audit/history', (req, res) => {
    const history = db.getAllAuditHistory();
    res.json(req.authUser?.role === 'crew' ? history.filter((record) => record.storeId === req.authUser.storeId) : history);
  });

  // Role is taken from the DB-backed session behind the Bearer token, never from client input
  const requireRole = (requiredRole) => (req, res, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    const session = match ? db.getAuthSession(match[1]) : null;
    if (!session) {
      return res.status(401).json({ success: false, error: 'Session expired - please log out and log in again to edit or remove.' });
    }
    if (session.role !== requiredRole && session.role !== 'owner') {
      return res.status(403).json({ success: false, error: `Only ${requiredRole === 'superadmin' ? 'Superadmin' : requiredRole} can perform this action.` });
    }
    req.authUser = session;
    next();
  };
  const requireSuperadmin = requireRole('superadmin');

  app.patch('/api/audit/history/:id', requireSuperadmin, (req, res) => {
    const { auditorName, notes, completedAt } = req.body || {};
    if (completedAt && Number.isNaN(new Date(completedAt).getTime())) {
      return res.status(400).json({ success: false, error: 'Invalid date' });
    }
    if (auditorName !== undefined && !String(auditorName).trim()) {
      return res.status(400).json({ success: false, error: 'Auditor name required' });
    }
    const ok = db.updateAuditHistoryRecord(req.params.id, {
      auditorName: auditorName !== undefined ? String(auditorName).trim() : undefined,
      notes,
      completedAt: completedAt ? new Date(completedAt).toISOString() : undefined,
    });
    if (!ok) return res.status(404).json({ success: false, error: 'Audit record not found' });
    res.json({ success: true, audit: db.getAllAuditHistory().find((a) => a.id === req.params.id) });
  });

  app.delete('/api/audit/history/:id', requireSuperadmin, (req, res) => {
    const ok = db.deleteAuditHistoryRecord(req.params.id);
    if (!ok) return res.status(404).json({ success: false, error: 'Audit record not found' });
    res.json({ success: true });
  });

  app.delete('/api/audit/history', (req, res) => {
    const sqliteDb = db.getDb();
    sqliteDb.exec('DELETE FROM audit_history;');
    res.json({ success: true, message: 'Audit history cleared in SQLite' });
  });

  // 10. WordPress / ESB Config
  app.get('/api/wordpress/config', (req, res) => {
    res.json(db.getWpConfig());
  });

  app.post('/api/wordpress/config', (req, res) => {
    if (req.body.wpUrl) db.setConfig('wp_url', req.body.wpUrl);
    if (req.body.customEndpointPath) db.setConfig('custom_endpoint_path', req.body.customEndpointPath);
    if (req.body.selectedStoreId) db.setConfig('selected_store_id', req.body.selectedStoreId);
    res.json({ success: true, config: db.getWpConfig() });
  });

  // 11. Sync data (ESB POS Exclusive)
  app.post('/api/wordpress/sync', async (req, res) => {
    try {
      const result = await runDirectESBSync();
      res.json({
        success: true,
        message: 'Synchronized live catalog from ESB POS',
        data: db.getAllProducts(),
        ...result,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 12. Cleanup legacy WordPress duplicates
  app.post('/api/esb/cleanup-duplicates', (req, res) => {
    try {
      const result = db.cleanupLegacyWordPressData();
      res.json({ success: true, message: 'Cleaned up duplicate WordPress data from database', ...result });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 13. Direct ESB Live Sync (POS Menu)
  app.post('/api/esb/sync-direct', async (req, res) => {
    try {
      const result = await runDirectESBSync();
      res.json({
        success: true,
        message: 'Successfully synchronized directly with ESB POS',
        ...result,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 13b. Direct My ESB ERP Inventory Stock Sync (Stock Period List)
  app.post('/api/esb/sync-erp', async (req, res) => {
    try {
      const result = await runDirectESBERPSync(req.body || {});
      res.json({
        success: true,
        message: `Successfully synchronized ${result.totalSyncedProducts || 0} real inventory items from My ESB ERP (Kuningan)`,
        ...result,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/esb/erp-config', (req, res) => {
    res.json({
      hasCustomCookie: !!db.getConfig('esb_erp_cookie'),
      lastSyncedAt: db.getConfig('last_esb_erp_synced_at') || null,
    });
  });

  app.post('/api/esb/erp-config', (req, res) => {
    let { cookie, csrf, rawCurl } = req.body;
    if (rawCurl) {
      // Auto-extract cookie from -b '...' or -H 'cookie: ...'
      const cookieMatch = rawCurl.match(/-b\s+['"]([^'"]+)['"]/i) || rawCurl.match(/-H\s+['"]cookie:\s*([^'"]+)['"]/i);
      if (cookieMatch) cookie = cookieMatch[1];
      // Auto-extract csrf token from -H 'x-csrf-token: ...'
      const csrfMatch = rawCurl.match(/x-csrf-token:\s*([^\s'"]+)/i);
      if (csrfMatch) csrf = csrfMatch[1];
    }
    if (cookie) db.setConfig('esb_erp_cookie', cookie);
    if (csrf) db.setConfig('esb_erp_csrf', csrf);
    res.json({
      success: true,
      message: 'Updated My ESB ERP session credentials',
      hasCookie: !!cookie,
      hasCsrf: !!csrf,
    });
  });

  // 13c. Birmas Central Server Sync (Permanent & No cURL needed)
  app.post('/api/birmas/sync', async (req, res) => {
    try {
      const result = await runBirmasServerSync(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/birmas/config', (req, res) => {
    const token = db.getConfig('birmas_server_token') || '';
    const rawUrl = db.getConfig('wp_url') || process.env.BIRMAS_BACKEND_URL || 'http://10.0.0.10';
    const dbEndpoint = db.getConfig('birmas_server_endpoint');
    const envEndpoint = process.env.BIRMAS_ENDPOINT_PATH;
    
    // Determine effective endpoint
    let effectiveEndpoint = '';
    let isNoEndpoint = false;
    
    if (dbEndpoint === '' || dbEndpoint === 'none' || dbEndpoint === 'direct') {
      effectiveEndpoint = '';
      isNoEndpoint = true;
    } else if (dbEndpoint) {
      effectiveEndpoint = dbEndpoint;
    } else if (envEndpoint === '' || envEndpoint === 'none' || envEndpoint === 'direct') {
      effectiveEndpoint = '';
      isNoEndpoint = true;
    } else if (envEndpoint) {
      effectiveEndpoint = envEndpoint;
    } else {
      const lower = rawUrl.toLowerCase();
      if (lower.includes('/extv1/') || lower.includes('visit-purpose') || lower.includes('/wp-json/') || lower.includes('.php')) {
        effectiveEndpoint = '';
        isNoEndpoint = true;
      } else {
        effectiveEndpoint = '/wp-json/api/v1/product_stock';
      }
    }

    res.json({
      birmasServerUrl: rawUrl,
      birmasServerEndpoint: effectiveEndpoint,
      noEndpoint: isNoEndpoint,
      hasToken: !!(token || process.env.BIRMAS_API_TOKEN),
      lastSyncedAt: db.getConfig('last_birmas_server_synced_at') || null,
      visitPurposes: db.getVisitPurposes(),
      lastVisitPurposesSyncedAt: db.getConfig('last_visit_purposes_synced_at') || null,
    });
  });

  app.post('/api/birmas/config', (req, res) => {
    if (req.body.birmasServerUrl !== undefined) {
      db.setConfig('wp_url', req.body.birmasServerUrl.trim());
    }
    if (req.body.birmasServerToken !== undefined) {
      db.setConfig('birmas_server_token', req.body.birmasServerToken.trim());
    }
    if (req.body.noEndpoint === true) {
      db.setConfig('birmas_server_endpoint', 'none');
    } else if (req.body.birmasServerEndpoint !== undefined) {
      const val = req.body.birmasServerEndpoint.trim();
      db.setConfig('birmas_server_endpoint', val === '' ? 'none' : val);
    }
    
    const dbEndpoint = db.getConfig('birmas_server_endpoint');
    const isNoEp = dbEndpoint === 'none' || dbEndpoint === '';
    res.json({
      success: true,
      birmasServerUrl: db.getConfig('wp_url'),
      birmasServerEndpoint: isNoEp ? '' : dbEndpoint,
      noEndpoint: isNoEp,
      hasToken: !!db.getConfig('birmas_server_token'),
      lastSyncedAt: db.getConfig('last_birmas_server_synced_at'),
      visitPurposes: db.getVisitPurposes(),
    });
  });

  app.get('/api/esb/visit-purposes', (req, res) => {
    res.json({
      success: true,
      visitPurposes: db.getVisitPurposes(),
      lastSyncedAt: db.getConfig('last_visit_purposes_synced_at') || null,
    });
  });

  // 13d. Direct Push API: Send stock payload directly from Birmas Backend to this Audit Server
  app.post(['/api/stock/push', '/api/sync/push'], (req, res) => {
    try {
      const payload = req.body;
      const items = Array.isArray(payload) ? payload : (payload.items || payload.data || payload.products || []);
      if (!items || items.length === 0) {
        return res.status(400).json({ success: false, error: 'Expected JSON array of product stock items' });
      }

      // Check optional token if configured
      const configuredToken = db.getConfig('birmas_server_token');
      if (configuredToken) {
        const auth = req.headers['authorization'] || '';
        const token = auth.replace(/^Bearer\s+/i, '').trim();
        if (token && token !== configuredToken.trim()) {
          return res.status(401).json({ success: false, error: 'Unauthorized: Invalid Bearer Token' });
        }
      }

      const allStores = db.getAllStores();
      let importedCount = 0;

      for (const item of items) {
        const rawStore = item.store || item.storeName || item.store_name || item.branch || item.storeId || allStores[0]?.id;
        const storeId = db.resolveStoreIdForStock(rawStore);
        const prodName = String(item.productName || item.product_name || item.productTitle || item.name || item.varian || '').trim();
        if (!prodName) continue;

        const barcode = (item.barcode && String(item.barcode).trim()) || null;
        const stockQty = Math.round(Number(item.stockQty ?? item.stock_qty ?? item.stock ?? item.qty ?? 0) || 0);
        const category = item.category || 'Craft Beer';
        const unit = item.unit || item.defaultUnit || 'Can';

        const slug = prodName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const productId = item.id || `prod-${slug}`;

        db.saveProduct({
          id: productId,
          barcode: barcode,
          sku: item.sku || `SKU-${slug.slice(0, 8).toUpperCase()}`,
          brand: item.brand || db.deriveProductBrand(prodName),
          varian: prodName,
          productTitle: prodName,
          category: category,
          subCategory: item.brand || db.deriveProductBrand(prodName),
          defaultUnit: unit,
          packageType: unit.toLowerCase().includes('botol') ? 'Botol' : 'Kaleng',
          volume: item.volume || 330,
          unitVolume: item.unitVolume || 'ml',
          price: item.price || 0,
          wpStatus: 'publish',
          lastUpdated: new Date().toISOString(),
        });

        db.setProductStock(storeId, productId, stockQty);
        importedCount++;
      }

      db.setConfig('last_birmas_server_synced_at', new Date().toISOString());

      res.json({
        success: true,
        message: `Successfully received and imported ${importedCount} items into audit database!`,
        importedCount,
        stores: allStores.map(s => s.name),
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 14. Instant Webhook from ESB / WordPress
  app.post('/api/esb/webhook', (req, res) => {
    const { location, variant_title, stock } = req.body;
    console.log('[ESB Webhook Received]:', req.body);

    if (variant_title) {
      const stores = db.getAllStores();
      const locKey = (location || '').toLowerCase();
      const targetStore = stores.find((s) => s.id === locKey || s.locationCode?.toLowerCase() === locKey || s.name.toLowerCase().includes(locKey));
      const storeId = targetStore ? targetStore.id : (stores[0]?.id || 'birmas-sudirman');

      const products = db.getAllProducts();
      const existing = products.find((p) => p.varian?.toLowerCase() === variant_title.toLowerCase() || p.productTitle === variant_title);
      if (existing) {
        db.setProductStock(storeId, existing.id, Number(stock) || 0);
      }
    }

    res.json({ success: true, receivedAt: new Date().toISOString() });
  });

  // 15. Push Endpoints: Birmas Server sends ESB sales and stock data directly to this dashboard
  app.post('/api/sales/push', (req, res) => {
    try {
      const body = req.body;
      const rawList = Array.isArray(body) ? body : (body.transactions || body.items || body.data || []);
      if (!Array.isArray(rawList) || rawList.length === 0) {
        return res.status(400).json({ success: false, message: 'No transactions found in request body' });
      }

      const fileId = body.fileId || `sfile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const filename = body.filename || `Sales_Recap_${new Date().toISOString().slice(0, 10)}.csv`;
      const chunkSize = Number(body.chunkSize) || 1500;
      const sourceRowOffset = Number(body.sourceRowOffset ?? (Number(body.chunkIndex) || 0) * chunkSize);
      const salesDatabase = salesDb.getSalesDb();
      const existingOwner = salesDatabase.prepare('SELECT uploaded_by, uploader_verified FROM sales_imports WHERE id = ?').get(fileId);
      const uploadedBy = existingOwner?.uploader_verified && req.authUser && ownsUsername(db.getDb(), req.authUser.userId, existingOwner.uploaded_by)
        ? existingOwner.uploaded_by : req.authUser?.username || 'Birmas server';
      const result = salesDb.insertSalesRows(salesDatabase, {
        fileId,
        filename,
        fileSize: body.fileSize || '',
        uploadedBy,
        uploaderVerified: !!req.authUser,
        sourceRowOffset,
        rows: rawList,
      });

      res.json({
        success: true,
        message: result.duplicate_count > 0
          ? `Saved ${rawList.length - result.duplicate_count} new sales record(s); skipped ${result.duplicate_count} row(s) already in the database.`
          : `Successfully received and saved ${rawList.length} sales records.`,
        count: rawList.length,
        rowCount: result.row_count,
        duplicateCount: result.duplicate_count,
        updatedCount: result.updated_count,
        restoredDateCount: result.restored_date_count,
        fileId,
        receivedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[Sales Push Error]:', err);
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Sales import metadata and clean-data CSV downloads
  app.get('/api/sales/files', (req, res) => {
    try {
      const files = salesDb.getSalesFiles();
      res.json({ success: true, files });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  function canWriteSalesArchive(sqlite, fileId, user) {
    const owner = sqlite.prepare('SELECT uploaded_by, uploader_verified FROM sales_imports WHERE id = ?').get(fileId);
    return !!owner?.uploader_verified && !!user && ownsUsername(db.getDb(), user.userId, owner.uploaded_by);
  }

  app.put('/api/sales/files/:id/archive/:index', express.raw({ type: 'application/octet-stream', limit: '1mb' }), (req, res) => {
    try {
      if (!/^(0|[1-9]\d*)$/.test(req.params.index)) throw new Error('Invalid archive chunk index.');
      const sqlite = salesDb.getSalesDb();
      if (!canWriteSalesArchive(sqlite, req.params.id, req.authUser)) return res.status(403).json({ success: false, error: 'Only the uploader can archive this import.' });
      salesDb.putSalesArchiveChunk(sqlite, req.params.id, Number(req.params.index), req.body);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/sales/files/:id/archive/complete', (req, res) => {
    try {
      const sqlite = salesDb.getSalesDb();
      if (!canWriteSalesArchive(sqlite, req.params.id, req.authUser)) return res.status(403).json({ success: false, error: 'Only the uploader can archive this import.' });
      salesDb.finishSalesArchive(sqlite, req.params.id, req.body?.byteLength, req.body?.chunkCount);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/files/:id/original', (req, res) => {
    try {
      const sqlite = salesDb.getSalesDb();
      const archive = salesDb.getSalesArchive(sqlite, req.params.id);
      if (!archive) return res.status(404).send('Original CSV is not available for this import.');
      const chunk = sqlite.prepare('SELECT content FROM sales_import_archive_chunks WHERE import_id = ? AND chunk_index = ?');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Length', archive.byte_length);
      res.setHeader('Content-Disposition', `attachment; filename="sales-original.csv"; filename*=UTF-8''${encodeURIComponent(archive.filename)}`);
      const stream = Readable.from((function* () {
        for (let index = 0; index < archive.chunk_count; index++) {
          const row = chunk.get(req.params.id, index);
          if (!row) throw new Error('Original CSV archive is incomplete.');
          yield Buffer.from(row.content);
        }
      })());
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch (err) {
      res.status(500).send(err.message);
    }
  });

  app.get('/api/sales/files/:id/download', (req, res) => {
    try {
      const file = salesDb.getSalesFileCsv(req.params.id);
      if (!file) {
        return res.status(404).send('Sales file not found');
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.send(file.content);
    } catch (err) {
      res.status(500).send(err.message);
    }
  });

  app.delete('/api/sales/files/:id', (req, res) => {
    try {
      const result = salesDb.deleteSalesFile(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });


  // ==========================================
  // Stock Period CSV Upload & History (strict ESB template: product name + stock qty only)
  // ==========================================

  app.post('/api/stock-period-csv/preview', upload.single('file'), (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: 'No CSV file was uploaded.' });
      }
      const text = req.file.buffer.toString('utf8');
      const parsed = stockPeriodCsv.parseStockPeriodCsvDetails(text);
      res.json({
        success: true,
        filename: req.file.originalname,
        recordCount: parsed.records.length,
        generatedAt: parsed.generatedAt,
        stockDate: parsed.stockDate,
        stores: parsed.stores,
        records: parsed.records,
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/stock-period-csv/uploads', upload.single('file'), (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: 'No CSV file was uploaded.' });
      }
      const csvContent = req.file.buffer.toString('utf8');
      const parsed = stockPeriodCsv.parseStockPeriodCsvDetails(csvContent);
      const uploadedBy = req.body.uploadedBy || 'Auditor';
      const saved = stockPeriodCsvStore.saveStockPeriodCsv(db.getDb(), {
        filename: req.file.originalname,
        uploadedBy,
        recordCount: parsed.records.length,
        generatedAt: parsed.generatedAt,
        stockDate: parsed.stockDate,
        stores: parsed.stores,
        records: parsed.records,
        csvContent,
      });
      res.json({ success: true, upload: saved });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/stock-period-csv/uploads', (req, res) => {
    try {
      const uploads = stockPeriodCsvStore.listStockPeriodCsvUploads(db.getDb());
      res.json({ success: true, uploads });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/stock-period-csv/uploads/latest', (req, res) => {
    try {
      const upload = stockPeriodCsvStore.getLatestStockPeriodCsvUpload(db.getDb());
      res.json({ success: true, upload: upload || null });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/stock-period-csv/uploads/:id/download', (req, res) => {
    try {
      const file = stockPeriodCsvStore.getStockPeriodCsvDownload(db.getDb(), req.params.id);
      if (!file) {
        return res.status(404).json({ success: false, error: 'Stock period CSV upload not found.' });
      }
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.send(file.csvContent);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/stock-period-csv/uploads/:id', (req, res) => {
    try {
      const upload = stockPeriodCsvStore.getStockPeriodCsvUploadData(db.getDb(), req.params.id);
      if (!upload) {
        return res.status(404).json({ success: false, error: 'Stock period CSV upload not found.' });
      }
      res.json({ success: true, upload });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/stock-period-csv/uploads/:id', (req, res) => {
    try {
      const deleted = stockPeriodCsvStore.deleteStockPeriodCsvUpload(db.getDb(), req.params.id);
      if (!deleted) {
        return res.status(404).json({ success: false, error: 'Stock period CSV upload not found.' });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Audit Session Lock & Approval Endpoints (Superadmin approval required to unlock)
  app.get('/api/audit/session/:storeId/lock', (req, res) => {
    try {
      const state = db.getSessionLockState(req.params.storeId);
      res.json({ success: true, ...state });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/audit/session/:storeId/lock', (req, res) => {
    try {
      const user = req.body?.user || 'Auditor';
      const result = db.setSessionLockState(req.params.storeId, true, user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/audit/session/:storeId/unlock', requireSuperadmin, (req, res) => {
    if (req.authUser.userId !== 'user-bertha') return res.status(403).json({ success: false, error: 'Only Bertha can unlock an audit session.' });
    try {
      const user = req.authUser.name || 'Bertha';
      const result = db.setSessionLockState(req.params.storeId, false, user);
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Store Audit API Endpoints
  app.get('/api/store-audit/dashboard-stores', (req, res) => {
    try {
      res.json(storeAuditService.getDashboardStoreData(req.query.year));
    } catch (err) {
      res.status(500).json({ stores: [], recentStoreIds: [], latestDataMonth: null });
    }
  });

  app.get('/api/categories', (req, res) => {
    try {
      const cats = storeAuditService.getCctvCategories();
      res.json(cats);
    } catch (err) {
      res.status(500).json([]);
    }
  });

  app.get('/api/criteria', (req, res) => {
    try {
      const crit = storeAuditService.getCctvCriteria(req.query);
      res.json(crit);
    } catch (err) {
      res.status(500).json([]);
    }
  });

  app.get('/api/category/:category/monthly', (req, res) => {
    try {
      const data = storeAuditService.getCategoryMonthly(req.params.category, req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ labels: [], datasets: [] });
    }
  });

  app.get('/api/category/:category/criterion/:criterion/monthly', (req, res) => {
    try {
      const data = storeAuditService.getCategoryCriterionMonthly(req.params.category, req.params.criterion, req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ labels: [], datasets: [] });
    }
  });

  app.get('/api/category/:category/passrate', (req, res) => {
    try {
      const data = storeAuditService.getCategoryPassrate(req.params.category, req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ labels: [], datasets: [] });
    }
  });

  app.get('/api/store/:storeId/passrate', (req, res) => {
    try {
      const data = storeAuditService.getStorePassrate(req.params.storeId, req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ labels: [], datasets: [] });
    }
  });

  app.get('/api/stores/:storeId/passrate', (req, res) => {
    try {
      const data = storeAuditService.getStorePassrate(req.params.storeId, req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ labels: [], datasets: [] });
    }
  });

  app.get('/api/passing-grades', (req, res) => {
    try {
      const grades = storeAuditService.getPassingGrades(req.query);
      res.json(grades);
    } catch (err) {
      res.status(500).json({});
    }
  });

  app.get('/api/drilldown', (req, res) => {
    try {
      const data = storeAuditService.getCctvDrilldown(req.query);
      res.json(data);
    } catch (err) {
      res.status(500).json({ infractions: [] });
    }
  });

  app.get('/api/months', (req, res) => {
    res.json([
      'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
      'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
    ]);
  });

  // Upload and process store audit CSV
  app.post('/api/upload', upload.single('file'), async (req, res) => {
    try {
      const { store, year, month, confirm } = req.body;
      const file = req.file;

      if (!file) {
        return res.status(400).json({
          status: 'error',
          errorType: 'EMPTY_FILE',
          message: 'No CSV file was uploaded. Please choose a valid audit CSV file.',
        });
      }

      const fileName = file.originalname || 'audit.csv';
      if (!fileName.toLowerCase().endsWith('.csv')) {
        return res.status(400).json({
          status: 'error',
          errorType: 'INVALID_FILE_TYPE',
          message: 'Invalid file format. Strictly .csv files are supported.',
        });
      }

      // Strictly limit allowed upload outlets to Sudirman, Kuningan, Kwitang
      const allowedStores = ['sudirman', 'kuningan', 'kwitang'];
      const rawStore = String(store || '').trim();
      const cleanInputStore = rawStore.toLowerCase().replace(/^birmas\s+/i, '').trim();

      if (!cleanInputStore || !allowedStores.includes(cleanInputStore)) {
        return res.status(400).json({
          status: 'error',
          errorType: 'UNSUPPORTED_OUTLET',
          message: 'Birmas Outlet is limited to only Sudirman, Kuningan, and Kwitang. Please choose one of these outlets.',
        });
      }

      // Canonical name for the store
      const canonicalStoreMap = {
        sudirman: 'Birmas Sudirman',
        kuningan: 'Birmas Kuningan',
        kwitang: 'Birmas Kwitang',
      };
      const storeName = canonicalStoreMap[cleanInputStore] || rawStore;
      let yr = year;
      let mo = month;

      if (!yr || !mo) {
        return res.status(400).json({
          status: 'error',
          errorType: 'MISSING_FIELDS',
          message: 'Please select store, audit year, and audit month before uploading.',
        });
      }

      // Extract outlet and month from uploaded CSV file (filename + first rows)
      const lowerName = fileName.toLowerCase();
      const fileTextSample = file.buffer ? file.buffer.toString('utf-8').slice(0, 4096).toLowerCase() : '';

      const outletKeywords = [
        { key: 'sudirman', name: 'Sudirman', official: 'Birmas Sudirman' },
        { key: 'kuningan', name: 'Kuningan', official: 'Birmas Kuningan' },
        { key: 'kwitang', name: 'Kwitang', official: 'Birmas Kwitang' },
        { key: 'kelapa gading', name: 'Kelapa Gading', official: 'Birmas Kelapa Gading' },
        { key: 'gading', name: 'Kelapa Gading', official: 'Birmas Kelapa Gading' },
        { key: 'lebak bulus', name: 'Lebak Bulus', official: 'Birmas Lebak Bulus' },
        { key: 'bulus', name: 'Lebak Bulus', official: 'Birmas Lebak Bulus' },
        { key: 'tebet', name: 'Tebet', official: 'Birmas Tebet' },
        { key: 'nomadic', name: 'Nomadic', official: 'Birmas Nomadic (Bandung)' },
        { key: 'bandung', name: 'Nomadic', official: 'Birmas Nomadic (Bandung)' },
        { key: 'nusa dua', name: 'Nusa Dua', official: 'Birmas Nusa Dua (Bali)' },
        { key: 'nusadua', name: 'Nusa Dua', official: 'Birmas Nusa Dua (Bali)' },
        { key: 'bali', name: 'Nusa Dua', official: 'Birmas Nusa Dua (Bali)' },
      ];

      let detectedFileOutlet = null;
      for (const o of outletKeywords) {
        if (lowerName.includes(o.key)) {
          detectedFileOutlet = o;
          break;
        }
      }
      if (!detectedFileOutlet) {
        for (const o of outletKeywords) {
          if (fileTextSample.includes(o.key)) {
            detectedFileOutlet = o;
            break;
          }
        }
      }

      const monthMap = {
        januari: 'Januari', january: 'Januari', jan: 'Januari',
        februari: 'Februari', february: 'Februari', feb: 'Februari',
        maret: 'Maret', march: 'Maret', mar: 'Maret',
        april: 'April', apr: 'April',
        mei: 'Mei', may: 'Mei',
        juni: 'Juni', june: 'Juni', jun: 'Juni',
        juli: 'Juli', july: 'Juli', jul: 'Juli',
        agustus: 'Agustus', august: 'Agustus', agu: 'Agustus', agt: 'Agustus', aug: 'Agustus',
        september: 'September', sep: 'September', sept: 'September',
        oktober: 'Oktober', october: 'Oktober', okt: 'Oktober', oct: 'Oktober',
        november: 'November', nov: 'November',
        desember: 'Desember', december: 'Desember', des: 'Desember', dec: 'Desember',
      };

      let detectedFileMonth = null;
      for (const [k, canonical] of Object.entries(monthMap)) {
        const regex = new RegExp(`(^|[^a-z0-9])${k}([^a-z0-9]|$)`, 'i');
        if (regex.test(lowerName)) {
          detectedFileMonth = canonical;
          break;
        }
      }
      if (!detectedFileMonth) {
        for (const [k, canonical] of Object.entries(monthMap)) {
          const regex = new RegExp(`(^|[^a-z0-9])${k}([^a-z0-9]|$)`, 'i');
          if (regex.test(fileTextSample)) {
            detectedFileMonth = canonical;
            break;
          }
        }
      }

      // Check if file belongs to an unsupported outlet
      if (detectedFileOutlet && !allowedStores.includes(detectedFileOutlet.key)) {
        return res.status(400).json({
          status: 'error',
          errorType: 'UNSUPPORTED_OUTLET',
          message: `The uploaded CSV file ("${fileName}") is for ${detectedFileOutlet.name}. Only Sudirman, Kuningan, and Kwitang outlets are supported.`,
        });
      }

      // Validate that file outlet and month match the user input
      const fileStoreKey = detectedFileOutlet ? detectedFileOutlet.key : null;
      const storeMismatch = fileStoreKey && cleanInputStore && (fileStoreKey !== cleanInputStore);

      const userMonthClean = String(mo || '').toLowerCase().trim();
      const fileMonthClean = detectedFileMonth ? detectedFileMonth.toLowerCase().trim() : null;
      const monthMismatch = fileMonthClean && userMonthClean && (fileMonthClean !== userMonthClean);

      if (storeMismatch && monthMismatch) {
        return res.status(400).json({
          status: 'error',
          errorType: 'MISMATCH_INPUT',
          message: `CSV file does not match selected outlet and month: The file ("${fileName}") is for ${detectedFileOutlet.name} (${detectedFileMonth}), but you selected ${storeName} (${mo}).`,
        });
      }

      if (storeMismatch) {
        return res.status(400).json({
          status: 'error',
          errorType: 'OUTLET_MISMATCH',
          message: `CSV file does not match selected outlet: The file ("${fileName}") is for ${detectedFileOutlet.name}, but you selected ${storeName}. Please select Birmas ${detectedFileOutlet.name} or upload the matching file.`,
        });
      }

      if (monthMismatch) {
        return res.status(400).json({
          status: 'error',
          errorType: 'MONTH_MISMATCH',
          message: `CSV file does not match selected month: The file ("${fileName}") is for ${detectedFileMonth}, but you selected ${mo}. Please select ${detectedFileMonth} or upload the matching file.`,
        });
      }

      const result = storeAuditService.processAuditUpload({
        storeName: storeName,
        year: parseInt(yr, 10),
        month: mo,
        fileName: fileName,
        fileBuffer: file.buffer,
        confirm: confirm === '1' || confirm === true,
      });

      if (!result.success && result.errorType) {
        return res.status(400).json(result);
      }

      res.json(result);
    } catch (err) {
      console.error('/api/upload error:', err);
      res.status(500).json({
        status: 'error',
        message: err.message || 'Failed to process audit upload.',
      });
    }
  });

  app.get('/api/uploaded-files', (req, res) => {
    try {
      const files = storeAuditService.getCctvUploadedFiles();
      res.json(files);
    } catch (err) {
      console.error('/api/uploaded-files error:', err);
      res.status(500).json([]);
    }
  });

  app.get('/api/download-audit-file', (req, res) => {
    try {
      const auditId = req.query.audit_id ? parseInt(req.query.audit_id, 10) : null;
      if (!auditId) {
        return res.status(400).send('audit_id is required');
      }

      const files = storeAuditService.getCctvUploadedFiles();
      const match = files.find((f) => f.audit_id === auditId);

      const indonesianMonths = [
        'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
        'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
      ];

      if (match) {
        const monthName = indonesianMonths[(match.month || 1) - 1] || 'Januari';
        const possiblePaths = [
          path.join(__dirname, 'audit_birmas', match.store_name || '', String(match.year), monthName, match.file_name),
          path.join(__dirname, 'audit_birmas', match.store_name || '', match.file_name),
          path.join(__dirname, 'audit_birmas', match.file_name),
        ];

        for (const p of possiblePaths) {
          if (fs.existsSync(p)) {
            return res.download(p, match.file_name || `Audit_${match.store_name}_${match.year}_${monthName}.csv`);
          }
        }
      }

      if (req.query.archiveOnly === '1') {
        return res.status(404).send('Original audit archive unavailable');
      }

      // If physical file is not on disk, generate CSV from SQLite scores
      const cctvDb = storeAuditService.getCctvDb();
      if (!cctvDb) {
        return res.status(404).send('Audit database not found');
      }

      const rows = cctvDb.prepare(`
        SELECT c.name AS criteria_name, c.category, c.passing_grade, sc.score
        FROM scores sc
        JOIN criteria c ON sc.criteria_id = c.criteria_id
        WHERE sc.audit_id = ?
        ORDER BY c.category, c.name
      `).all(auditId);

      if (!rows || rows.length === 0) {
        return res.status(404).send('No scores found for this audit ID');
      }

      let csvContent = 'Criteria,Category,Passing Grade,Score,Status\n';
      for (const r of rows) {
        const status = r.score >= r.passing_grade ? 'PASS' : 'FAIL';
        const cleanCrit = `"${(r.criteria_name || '').replace(/"/g, '""')}"`;
        const cleanCat = `"${(r.category || '').replace(/"/g, '""')}"`;
        csvContent += `${cleanCrit},${cleanCat},${r.passing_grade || ''},${r.score || ''},${status}\n`;
      }

      const dlFilename = match?.file_name || `Audit_Export_${auditId}.csv`;
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${dlFilename}"`);
      return res.send(csvContent);
    } catch (err) {
      console.error('/api/download-audit-file error:', err);
      res.status(500).send('Failed to generate audit download file');
    }
  });

  app.post('/api/stock/push', (req, res) => {
    try {
      const body = req.body;
      const rawList = Array.isArray(body) ? body : (body.stocks || body.items || body.products || []);

      if (!Array.isArray(rawList) || rawList.length === 0) {
        return res.status(400).json({ success: false, message: 'No stock items found in request body' });
      }

      console.log(`[Stock Push] Received ${rawList.length} stock items from Birmas server!`);

      let updatedCount = 0;
      for (const item of rawList) {
        const storeId = extractMatchedStoreId(item);
        if (!storeId) continue;

        if (item.product_id && item.stock !== undefined) {
          db.setProductStock(storeId, item.product_id, Number(item.stock) || 0);
          updatedCount++;
        } else if (item.product_variant || item.esb_menu_id || item.id) {
          const pv = item.product_variant?.[0];
          const esbId = item.esb_menu_id || item.id;
          const prodId = `erp-${esbId}`;
          const stockQty = parseFloat(item.stock) || 0;

          db.setProductStock(storeId, prodId, stockQty);
          updatedCount++;
        }
      }

      db.setConfig('last_stock_pushed_at', new Date().toISOString());

      res.json({
        success: true,
        message: `Successfully received and updated ${updatedCount} stock items!`,
        count: updatedCount,
        receivedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error('[Stock Push Error]:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 13. Auth endpoints
  app.get('/api/auth/signed-in-users', (req, res) => {
    if (req.authUser.userId !== 'user-bertha') return res.status(403).json({ success: false, error: 'Access denied.' });
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, users: db.getSignedInUsers() });
  });

  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password required' });
    }

    const cleanUser = username.trim().toLowerCase();
    const ip = req.ip || req.socket?.remoteAddress || '';
    const key = `${ip}|${cleanUser}`;
    const rec = loginFails.get(key);
    if (rec && rec.lockedUntil > Date.now()) {
      db.logLoginAttempt(cleanUser, ip, false, 'locked');
      return res.status(429).json({ success: false, message: 'Too many failed attempts. Try again in 15 minutes.' });
    }
    const user = db.getUserByUsername(cleanUser);

    if (!user || !db.verifyPassword(password, user.password)) {
      const r = rec && rec.lockedUntil <= Date.now() && rec.count < 5 ? rec : { count: 0, lockedUntil: 0 };
      r.count += 1;
      if (r.count >= 5) { r.lockedUntil = Date.now() + 15 * 60 * 1000; r.count = 0; }
      loginFails.set(key, r);
      db.logLoginAttempt(cleanUser, ip, false, 'bad_credentials');
      return res.status(401).json({ success: false, message: 'Invalid username or password' });
    }
    loginFails.delete(key);
    db.logLoginAttempt(cleanUser, ip, true, 'ok');

    const safeUser = { id: user.id, username: user.username, name: user.name, email: user.email, role: user.role, storeId: user.store_id || null };
    const token = db.createAuthSession(user);
    res.json({ success: true, message: `Welcome back, ${user.name}`, user: safeUser, token });
  });

  app.post('/api/auth/logout', (req, res) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (match) db.deleteAuthSession(match[1]);
    res.json({ success: true });
  });

  // 14. Sales Report Endpoints (ESB report-sales-recapitulation-detail)
  app.get('/api/sales/stores', (req, res) => {
    try {
      res.json({ success: true, stores: salesDb.getSalesStores() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/report', (req, res) => {
    try {
      const filters = {
        storeId: req.query.storeId,
        storeIds: req.query.storeIds,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        search: req.query.search,
        importId: req.query.importId,
        limit: req.query.limit,
        offset: req.query.offset,
      };
      res.json({ success: true, ...salesDb.getSalesReport(filters) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/summary', (req, res) => {
    try {
      const filters = {
        storeId: req.query.storeId,
        storeIds: req.query.storeIds,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        importId: req.query.importId,
      };
      const summary = salesDb.getSalesSummary(filters);
      res.json({ success: true, summary });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/top-products-by-category', (req, res) => {
    try {
      const filters = {
        storeId: req.query.storeId, storeIds: req.query.storeIds, startDate: req.query.startDate,
        endDate: req.query.endDate, importId: req.query.importId,
        category: req.query.category, categoryStore: req.query.categoryStore, rankBy: req.query.rankBy,
      };
      res.json({ success: true, rows: salesDb.getTopProductsPerCategory(filters) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/esb-analytics', (req, res) => {
    try {
      const { storeId, startDate, endDate } = req.query;
      if ((startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) ||
          (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) ||
          (startDate && endDate && startDate > endDate)) {
        return res.status(400).json({ success: false, error: 'Invalid date range.' });
      }
      res.json({ success: true, analytics: salesDb.getEsbAnalytics({ storeId, startDate, endDate }) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/time-series', (req, res) => {
    try {
      const filters = {
        storeId: req.query.storeId,
        storeIds: req.query.storeIds,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        importId: req.query.importId,
      };
      res.json({ success: true, timeSeries: salesDb.getSalesTimeSeries(filters) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/restock-planner', (req, res) => {
    if (!canAccessRestock(req.authUser)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const sqlite = db.getDb();
      ensureStockSnapshots(sqlite);
      const saved = db.getConfig('restock_planner_config', '');
      const config = saved ? validateRestockConfig(JSON.parse(saved)) : { settings: DEFAULT_RESTOCK_SETTINGS, occasions: [] };
      res.json({ success: true, ...getRestockPlanner(sqlite, salesDb.getSalesDb(), extractMatchedStoreId, undefined, config) });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/purchasing', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const sqlite = db.getDb();
      ensureStockSnapshots(sqlite);
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
      const planner = getPurchasingPlanner(sqlite, salesDb.getSalesDb(), extractMatchedStoreId, today, {
        historyStart: req.query.historyStart, historyEnd: req.query.historyEnd,
      });
      const rows = planner.rows.map(({ history, forecast, ...row }) => row);
      res.json({ success: true, ...planner, rows });
    } catch (err) {
      res.status(err.message.startsWith('Choose a valid sales history range') ? 400 : 500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/purchasing/product-details', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const storeId = String(req.query.storeId || '');
      const productId = String(req.query.productId || '');
      if (!storeId || !productId) return res.status(400).json({ success: false, error: 'A product and outlet are required.' });
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
      const planner = getPurchasingPlanner(db.getDb(), salesDb.getSalesDb(), extractMatchedStoreId, today, {
        historyStart: req.query.historyStart, historyEnd: req.query.historyEnd,
      });
      const row = planner.rows.find((item) => item.storeId === storeId && item.productId === productId);
      if (!row) return res.status(404).json({ success: false, error: 'Purchasing product not found.' });
      res.json({ success: true, row });
    } catch (err) {
      res.status(err.message.startsWith('Choose a valid sales history range') ? 400 : 500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/purchasing/holiday-forecast', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const storeId = String(req.query.storeId || '');
      const holidayId = Number(req.query.holidayId);
      if (!storeId || !Number.isInteger(holidayId) || holidayId < 1) {
        return res.status(400).json({ success: false, error: 'A valid outlet and holiday are required.' });
      }
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
      const planner = getPurchasingPlanner(db.getDb(), salesDb.getSalesDb(), extractMatchedStoreId, today, {
        historyStart: req.query.historyStart, historyEnd: req.query.historyEnd, holidayReferenceId: holidayId,
      });
      const holiday = planner.upcomingHolidays.find((item) => item.id === holidayId);
      if (!holiday) return res.status(404).json({ success: false, error: 'Upcoming holiday not found.' });
      if (!planner.rows.some((row) => row.storeId === storeId)) return res.status(404).json({ success: false, error: 'Purchasing outlet not found.' });
      const savedAdjustment = holiday.adjustments.find((item) => item.storeId === storeId)?.adjustmentPct ?? null;
      const rows = planner.rows.filter((row) => row.storeId === storeId && row.holidayReference?.qty !== 0).map((row) => {
        const period = row.forecast.filter((day) => day.date >= holiday.start_date && day.date <= holiday.end_date);
        const expectedDays = Math.round((Date.parse(`${holiday.end_date}T00:00:00Z`) - Date.parse(`${holiday.start_date}T00:00:00Z`)) / 86400000) + 1;
        return {
          productId: row.productId, productName: row.productName, productVariant: row.productVariant,
          baseUnit: row.baseUnit, purchasingUnit: row.purchasingUnit, conversionQty: row.conversionQty,
          reason: row.reason, historyReference: row.holidayReference, savedAdjustmentPct: savedAdjustment,
          forecastAvailable: period.length === expectedDays,
          normalDemand: period.length === expectedDays && period.every((day) => day.normalQty != null)
            ? period.reduce((sum, day) => sum + day.normalQty, 0) : null,
          adjustedDemand: period.length === expectedDays && period.every((day) => day.qty != null)
            ? period.reduce((sum, day) => sum + day.qty, 0) : null,
          maximumProjectedStock7: row.maximumProjectedStock7,
          recommendation7: row.recommendation7,
        };
      });
      res.json({ success: true, rows });
    } catch (err) {
      res.status(err.message.startsWith('Choose a valid sales history range') ? 400 : 500).json({ success: false, error: err.message });
    }
  });

  app.put('/api/purchasing/product-settings', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      savePurchasingProductSettings(db.getDb(), req.body || {});
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.put('/api/purchasing/settings', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try { res.json({ success: true, settings: savePurchasingSettings(db.getDb(), req.body || {}) }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.put('/api/purchasing/supplier', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      saveSupplierSettings(db.getDb(), req.body || {});
      if (req.body?.selected) savePurchasingProductSettings(db.getDb(), {
        storeId: req.body.storeId, productId: req.body.productId, supplier: req.body.supplierName,
      });
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.put('/api/purchasing/order-quantity', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    res.status(410).json({ success: false, error: 'Order quantities are calculated automatically and cannot be edited.' });
  });

  app.post('/api/purchasing/holidays', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try { res.json({ success: true, id: savePurchasingHoliday(db.getDb(), req.body || {}) }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.put('/api/purchasing/holidays/:id', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try { res.json({ success: true, id: savePurchasingHoliday(db.getDb(), { ...req.body, id: Number(req.params.id) }) }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.delete('/api/purchasing/holidays/:id', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      if (!deletePurchasingHoliday(db.getDb(), Number(req.params.id))) return res.status(404).json({ success: false, error: 'Holiday not found.' });
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.put('/api/purchasing/holiday-adjustment', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      saveHolidayAdjustment(db.getDb(), req.body || {});
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.post('/api/purchasing/history/import', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const result = insertPurchaseHistoryRows(db.getDb(), {
        importId: req.body?.importId, filename: req.body?.filename, fileSize: req.body?.fileSize,
        uploadedBy: req.authUser.username, rows: req.body?.rows,
      });
      res.json({ success: true, ...result });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  function canWritePurchaseArchive(sqlite, fileId, user) {
    const owner = sqlite.prepare('SELECT uploaded_by FROM purchasing_history_imports WHERE id=?').get(fileId);
    return !!owner && !!user && ownsUsername(db.getDb(), user.userId, owner.uploaded_by);
  }

  app.put('/api/purchasing/history/:id/archive/:index', express.raw({ type: 'application/octet-stream', limit: '1mb' }), (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      if (!canWritePurchaseArchive(db.getDb(), req.params.id, req.authUser)) return res.status(403).json({ success: false, error: 'Only the uploader can archive this import.' });
      if (!/^(0|[1-9]\d*)$/.test(req.params.index)) throw new Error('Invalid archive chunk index.');
      putPurchaseArchiveChunk(db.getDb(), req.params.id, Number(req.params.index), req.body);
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.post('/api/purchasing/history/:id/archive/complete', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      if (!canWritePurchaseArchive(db.getDb(), req.params.id, req.authUser)) return res.status(403).json({ success: false, error: 'Only the uploader can archive this import.' });
      finishPurchaseArchive(db.getDb(), req.params.id, req.body?.byteLength, req.body?.chunkCount);
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.get('/api/purchasing/history/imports', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try { res.json({ success: true, imports: listPurchaseHistoryImports(db.getDb()) }); }
    catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  app.delete('/api/purchasing/history', purchaseHistoryClearHandler(db.getDb));
  app.delete('/api/purchasing/history/:id', purchaseHistoryRemovalHandler(db.getDb));

  app.get('/api/purchasing/history/report', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      res.json({ success: true, ...getPurchaseHistoryReport(db.getDb(), {
        startDate: String(req.query.startDate || ''), endDate: String(req.query.endDate || ''), offset: Number(req.query.offset || 0),
      }) });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  app.get('/api/purchasing/history/:id/original', (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const sqlite = db.getDb();
      const archive = sqlite.prepare(`SELECT filename,archive_byte_length byteLength,archive_chunk_count chunkCount
        FROM purchasing_history_imports WHERE id=? AND archive_byte_length IS NOT NULL`).get(req.params.id);
      if (!archive) return res.status(404).send('Original purchase-history CSV is not available.');
      const chunks = sqlite.prepare('SELECT content FROM purchasing_history_archive_chunks WHERE import_id=? AND chunk_index=?');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Length', archive.byteLength);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(archive.filename)}`);
      const stream = Readable.from((function* () {
        for (let index = 0; index < archive.chunkCount; index++) {
          const row = chunks.get(req.params.id, index);
          if (!row) throw new Error('Original purchase-history archive is incomplete.');
          yield Buffer.from(row.content);
        }
      })());
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch (err) { res.status(500).send(err.message); }
  });

  app.put('/api/restock-planner/config', (req, res) => {
    if (!canAccessRestock(req.authUser)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      const config = validateRestockConfig(req.body);
      db.setConfig('restock_planner_config', JSON.stringify(config));
      res.json({ success: true, ...config });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/stock-compare', (req, res) => {
    try {
      const date = String(req.query.date || '').trim();
      const branch = String(req.query.store || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !branch) return res.status(400).json({ success: false, error: 'A store and business date are required.' });
      const storeId = extractMatchedStoreId(branch) || db.getAllStores().find((store) =>
        String(store.name).toLowerCase().replace(/[^a-z0-9]/g, '').includes(branch.toLowerCase().replace(/[^a-z0-9]/g, '')) ||
        branch.toLowerCase().replace(/[^a-z0-9]/g, '').includes(String(store.name).toLowerCase().replace(/[^a-z0-9]/g, '')))?.id;
      if (!storeId) return res.status(404).json({ success: false, error: 'No matching inventory store is configured for this sales branch.' });
      const sqlite = db.getDb();
      ensureStockSnapshots(sqlite);
      const nextDate = new Date(`${date}T00:00:00Z`);
      nextDate.setUTCDate(nextDate.getUTCDate() + 1);
      const followingDate = nextDate.toISOString().slice(0, 10);
      const snapshots = sqlite.prepare(`SELECT business_date, product_id, product_name, stock_qty, captured_at
        FROM stock_snapshots WHERE store_id = ? AND business_date IN (?, ?)`)
        .all(storeId, date, followingDate);
      const opening = snapshots.filter((row) => row.business_date === date);
      const closing = snapshots.filter((row) => row.business_date === followingDate);
      if (!opening.length) {
        const earliest = sqlite.prepare('SELECT MIN(business_date) AS d FROM stock_snapshots WHERE store_id = ?').get(storeId)?.d || null;
        return res.json({ success: true, needsSnapshots: true, collectingSince: earliest, requiredDates: [date], rows: [] });
      }
      const sales = salesDb.getSalesProductsByBusinessDate(date, branch);
      const normalize = (value) => String(value || '').toUpperCase().trim().replace(/[^A-Z0-9]/g, '');
      const editDistance = (a, b) => {
        const row = Array.from({ length: b.length + 1 }, (_, index) => index);
        for (let i = 1; i <= a.length; i++) {
          let previous = row[0]; row[0] = i;
          for (let j = 1; j <= b.length; j++) {
            const old = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
            previous = old;
          }
        }
        return row[b.length];
      };
      const stockNames = [...new Set(opening.map((row) => row.product_id))].map((id) => ({
        id,
        name: opening.find((row) => row.product_id === id)?.product_name || closing.find((row) => row.product_id === id)?.product_name || id,
        opening: opening.find((row) => row.product_id === id)?.stock_qty,
        closing: closing.find((row) => row.product_id === id)?.stock_qty,
      })).filter((stock) => Number(stock.opening) > 0);
      const used = new Set();
      const rows = sales.map((item) => {
        const name = normalize(item.menu);
        const candidates = stockNames.map((stock) => ({ stock, value: normalize(stock.name) }));
        let match = candidates.find((candidate) => candidate.value === name);
        if (!match) {
          const close = candidates.filter((candidate) => candidate.value.includes(name) || name.includes(candidate.value));
          if (close.length === 1) match = close[0];
        }
        if (!match) {
          const close = candidates.filter((candidate) => name.length >= 7 && candidate.value.length >= 7 && editDistance(name, candidate.value) <= 2);
          if (close.length === 1) match = close[0];
        }
        if (!match) return { product: item.menu, opening: null, sold: item.qty, expectedClosing: null, actualClosing: null, difference: null, status: 'unmatched', stockProduct: null };
        used.add(match.stock.id);
        const expectedClosing = Number(match.stock.opening || 0) - Number(item.qty || 0);
        const actualClosing = match.stock.closing == null ? null : Number(match.stock.closing);
        const difference = actualClosing == null ? null : actualClosing - expectedClosing;
        return { product: item.menu, stockProduct: match.stock.name, opening: Number(match.stock.opening || 0), sold: Number(item.qty || 0), expectedClosing, actualClosing, difference, status: difference === null ? 'unmatched' : difference === 0 ? 'matched' : difference > 0 ? 'Restocked' : 'Missing' };
      });
      for (const stock of stockNames) if (!used.has(stock.id)) rows.push({ product: stock.name, opening: Number(stock.opening || 0), sold: null, expectedClosing: null, actualClosing: stock.closing == null ? null : Number(stock.closing), difference: null, status: 'unmatched', stockProduct: stock.name });
      res.json({ success: true, needsSnapshots: false, storeId, rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete('/api/sales/clear', (req, res) => {
    try {
      const result = salesDb.clearSalesData();
      res.json(result);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/sales/sync-status', (req, res) => {
    res.json({ success: true, ...salesSyncStatus, intervalSeconds: SALES_SYNC_INTERVAL_MS / 1000, endpoint: getSalesSyncEndpoint() });
  });

  app.post('/api/sales/sync-birmas', async (req, res) => {
    const result = await runSalesSync();
    res.json({ success: result.ok, message: result.message, count: result.count || 0, status: salesSyncStatus });
  });

  // 15. Database health & system status
  app.get('/api/database/status', (req, res) => {
    const dbPath = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'birmas_audit.sqlite');
    const stats = fs.existsSync(dbPath) ? fs.statSync(dbPath) : null;
    const stores = db.getAllStores();
    const products = db.getAllProducts();
    const history = db.getAllAuditHistory();

    res.json({
      status: 'healthy',
      engine: 'SQLite (Relational Tables)',
      dbFile: dbPath,
      fileSizeKB: stats ? Math.round(stats.size / 1024) : 0,
      totalProducts: products.length,
      totalStores: stores.length,
      totalAuditsArchived: history.length,
      lastSaved: new Date().toISOString(),
      autoSyncEnabled: true,
      autoSyncIntervalSeconds: 30,
    });
  });

  // Handle any unmatched API routes with JSON 404, never letting it fall through to HTML
  app.all('/api/*', (req, res) => {
    res.status(404).json({ success: false, error: `API route not found: ${req.method} ${req.originalUrl}` });
  });

  // Vite Dev Middlewares or Production Static Serving
  const isProduction = process.env.NODE_ENV === 'production';
  const distHtmlPath = path.join(__dirname, 'dist', 'index.html');
  const hasDist = fs.existsSync(distHtmlPath);

  if (isProduction || (hasDist && process.env.NODE_ENV !== 'development')) {
    console.log('[Server] Serving production assets from ./dist');
    app.use(express.static(path.join(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(distHtmlPath);
    });
  } else {
    console.log('[Server] Starting Vite development middleware');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    app.use('*', async (req, res, next) => {
      if (req.originalUrl.startsWith('/api')) {
        return next();
      }
      try {
        const url = req.originalUrl;
        let template = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        if (vite && vite.ssrFixStacktrace) {
          vite.ssrFixStacktrace(e);
        }
        next(e);
      }
    });
  }

  // Express global error catching middleware
  app.use((err, req, res, next) => {
    console.error('[API Express Error]:', err.message);
    if (!res.headersSent) {
      res.status(err.status || 500).json({ success: false, error: err.message });
    }
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    runSalesSync();
    setInterval(runSalesSync, SALES_SYNC_INTERVAL_MS);
    console.log(`[Birmas Server] SQLite Tables Ready at http://localhost:${PORT}`);

    function runPurchasingWeeklyReview() {
      const now = new Date();
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(now);
      if (new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jakarta', weekday: 'short' }).format(now) !== 'Mon') return;
      try {
        const sqlite = db.getDb();
        ensurePurchasingSchema(sqlite);
        const previous = sqlite.prepare('SELECT status FROM purchasing_weekly_review_runs WHERE review_date=?').get(today);
        if (previous?.status === 'completed') return;
        const result = getPurchasingPlanner(sqlite, salesDb.getSalesDb(), extractMatchedStoreId, today);
        const status = result.reviewIsStale ? 'waiting_for_stock' : 'completed';
        recordPurchasingWeeklyReview(sqlite, {
          reviewDate: today, stockDate: result.reviewDate, status, rowCount: result.rows.length,
          reorderCount: result.rows.filter((row) => row.recommendation7?.calculatedQty > 0).length,
          error: result.reviewIsStale ? 'Waiting for the Monday inventory snapshot.' : null,
        });
      } catch (reviewError) {
        try { recordPurchasingWeeklyReview(db.getDb(), { reviewDate: today, status: 'failed', error: reviewError.message }); }
        catch (logError) { console.error('[Purchasing Weekly Review] Could not record failure:', logError.message); }
        console.error('[Purchasing Weekly Review] Failed:', reviewError.message);
      }
    }

    // Combined automatic sync routine:
    // 1. Primary: Pull from Birmas Central Server (https://admin.birmas.id) - Permanent & No cURL needed!
    // 2. Secondary fallback: My ESB ERP session if configured
    async function executePeriodicSync() {
      console.log('[Auto-Sync] Running scheduled 15-minute background inventory sync...');
      try {
        const birmasRes = await runBirmasServerSync();
        if (birmasRes.success && birmasRes.totalSyncedProducts > 0) {
          console.log(`[Auto-Sync] Successfully synchronized ${birmasRes.totalSyncedProducts} items from Birmas Central Server!`);
          return;
        }
      } catch (e) {
        console.warn('[Auto-Sync] Birmas Central Server sync notice:', e.message);
      }

      // Only attempt direct ESB ERP scrape if a custom session was actively saved by the user
      const customErpCookie = db.getConfig('esb_erp_cookie');
      if (customErpCookie) {
        try {
          console.log('[Auto-Sync] Executing configured ESB ERP session sync...');
          await runDirectESBERPSync({ storeId: 'all' });
        } catch (e) {
          console.warn('[Auto-Sync] ESB ERP notice:', e.message);
        }
      } else {
        console.log('[Auto-Sync] Local SQLite catalog and store stock records are up to date.');
      }
    }

    setTimeout(() => {
      executePeriodicSync();
    }, 3000);

    const intervalMins = parseInt(process.env.BIRMAS_SYNC_INTERVAL_MINUTES || '15', 10) || 15;
    const SYNC_INTERVAL_MS = intervalMins * 60 * 1000;
    setTimeout(runPurchasingWeeklyReview, 5000);
    setInterval(runPurchasingWeeklyReview, SYNC_INTERVAL_MS);
    setInterval(() => {
      executePeriodicSync();
    }, SYNC_INTERVAL_MS);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[CRITICAL] Port ${PORT} is already in use by another application!`);
      console.error(`Please ensure you launch with: PORT=3005 node server.js`);
    } else {
      console.error('[Server Error]:', err);
    }
  });
}

if (process.argv.includes('--sync-esb')) {
  console.log('[CLI] Connecting directly to ESB Production (core-api.esb.co.id)...');
  runDirectESBSync().then((res) => {
    const stores = db.getAllStores();
    const products = db.getAllProducts();
    console.log(`[CLI] Direct ESB Sync complete! Total products in SQLite: ${products.length}, Stores: ${stores.length}, Stock entries: ${res.totalStockEntries}`);
    process.exit(0);
  }).catch((err) => {
    console.error('[CLI] Direct ESB Sync failed:', err);
    process.exit(1);
  });
} else if (process.argv.includes('--sync')) {
  console.log('[CLI] Connecting directly to ESB to sync products into SQLite tables...');
  runDirectESBSync().then(() => {
    const stores = db.getAllStores();
    const products = db.getAllProducts();
    console.log(`[CLI] ESB Sync finished! Total products in SQLite: ${products.length}, Stores in SQLite: ${stores.length}`);
    process.exit(0);
  }).catch((err) => {
    console.error('[CLI] Sync failed:', err);
    process.exit(1);
  });
} else {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
