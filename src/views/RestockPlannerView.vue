<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { Line } from 'vue-chartjs';
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronRight, Clock3, Search, SlidersHorizontal, UploadCloud, X } from 'lucide-vue-next';
import 'chart.js/auto';
import { authFetchJson, getAuthToken } from '../services/authFetch.js';
import { useAuth } from '../composables/useAuth.js';
import PurchasingHistoryUpload from '../components/PurchasingHistoryUpload.vue';
import { isReorderStockEligible, normalizePurchasingPreferences } from '../utils/purchasingPreferences.js';
import { useToast } from '../composables/useToast.js';
import { matchesRecommendationStatus, recommendationGroup, recommendationStatuses, sameUnit, unitConversionIssue } from '../utils/reorderDecision.js';
import { purchasingOverview } from '../utils/purchasingOverview.js';

const { currentUser } = useAuth();
const toast = useToast();
const activeNotices = new Set();
function startNotice(message) {
  const id = toast.loading(message);
  activeNotices.add(id);
  return id;
}
function finishNotice(id, message, failed = false) {
  toast.dismiss(id);
  activeNotices.delete(id);
  if (message) (failed ? toast.error : toast.success)(message);
}
const rangeLoading = ref(false);
const productSaving = ref(false);
let filterReady = false;
let filterNotice;
let filterTimer;
const empty = { rows: [], stores: [], holidays: [], holidayAnalysis: [], upcomingHolidays: [], imports: [], ambiguousMatches: [], settings: {} };
const data = ref({ ...empty });
const loading = ref(true);
const error = ref('');
const message = ref('');
const tab = ref('overview');
const storeFilter = ref('all');
const holidayStoreFilter = ref('all');
const statusFilter = ref('all');
const movementFilter = ref('all');
const productSearch = ref('');
const coverage = ref('7');
const sortMode = ref('urgent');
const historyStart = ref('');
const historyEnd = ref('');
const appliedRange = ref(null);
const rangeError = ref('');
const preferenceError = ref('');
const clockNow = ref(Date.now());
let clockTimer;
const page = ref(1);
const selected = ref(null);
const drawer = ref(null);
let returnFocus = null;
let previousRootInert = false;
let previousOverflow = '';
const detailTab = ref('overview');
const chartSeries = ref({ projected: true, actualSales: false, forecastSales: false, observed: false });
const planningColumns = [{ key: 'recommendation7', label: '7-day order', coverage: '7' }, { key: 'recommendation10', label: '10-day order', coverage: '10' }];
const columnVisible = (column) => coverage.value === 'both' || coverage.value === column.coverage;
const settingsOpen = ref(false);
const settingsDraft = ref({});
const settingsError = ref('');
const busy = ref(false);
const uploadOpen = ref(false);
const removalItem = ref(null);
const clearingHistory = ref(false);
const removalBusy = ref(false);
const removalError = ref('');
const removalConfirmation = ref('');
const removalDialog = ref(null);
let removalTrigger = null;
const selectedHolidayStore = ref('');
const selectedHolidayId = ref('');
const holidayForecastRows = ref([]);
const holidayForecastError = ref('');
const holidayForecastLoading = ref(false);
const holidayAdjustments = ref({});
const holidayDrafts = ref({});
const holidayAdjustmentError = ref('');
const holidayAdjustmentMessage = ref('');
const holidayNew = ref({ name: '', startDate: '', endDate: '', windowStart: '', windowEnd: '' });
const holidayError = ref('');
const productEdits = ref({});
const supplierEdit = ref({});
const manualSupplier = ref(false);
const MANUAL_OPTION = '__manual__';
const INPUT_HISTORY_LIMIT = 8;
const inputHistory = ref({});

function inputHistoryKey() { return `purchasing-input-history-v1:${currentUser.value?.id || 'user'}`; }
function loadInputHistory() {
  try { inputHistory.value = JSON.parse(localStorage.getItem(inputHistoryKey()) || '{}') || {}; } catch { inputHistory.value = {}; }
}
function rememberInputs(values) {
  const next = { ...inputHistory.value };
  for (const [field, raw] of Object.entries(values)) {
    const value = String(raw ?? '').trim();
    if (!value) continue;
    next[field] = [value, ...(next[field] || []).filter((item) => item !== value)].slice(0, INPUT_HISTORY_LIMIT);
  }
  inputHistory.value = next;
  try { localStorage.setItem(inputHistoryKey(), JSON.stringify(next)); } catch { /* history is a convenience only */ }
}
const suggestionsFor = (field) => inputHistory.value[field] || [];
const historyList = (key, saved) => [...new Set([...(data.value.historyOptions?.[key] || []), ...saved])].sort((x, y) => x.localeCompare(y));
const supplierOptions = computed(() => historyList('suppliers', (selected.value?.suppliers || []).map((item) => item.supplierName)));
const purchasingUnitOptions = ['BOTOL', 'CAN', 'CARTON', 'PACK', 'SLOP'];
const baseUnitOptions = ['BOTOL', 'CAN', 'PACK'];
const unitValue = (value, options) => {
  const trimmed = String(value || '').trim();
  return options.includes(trimmed.toUpperCase()) ? trimmed.toUpperCase() : trimmed;
};
const choiceFor = (field, manualRef, options) => computed({
  get: () => manualRef.value || (supplierEdit.value[field] && !options.value.includes(supplierEdit.value[field])) ? MANUAL_OPTION : supplierEdit.value[field] || '',
  set: (value) => {
    manualRef.value = value === MANUAL_OPTION;
    supplierEdit.value[field] = manualRef.value ? '' : value;
  },
});
const supplierChoice = choiceFor('supplierName', manualSupplier, supplierOptions);
const rememberProductInputs = () => rememberInputs({ minStock: productEdits.value.minStock, minStock10: productEdits.value.minStock10 });
const rememberSupplierInputs = () => rememberInputs({
  supplierName: manualSupplier.value ? supplierEdit.value.supplierName : '', leadDays: supplierEdit.value.leadDays, moq: supplierEdit.value.moq,
  conversionQty: supplierEdit.value.conversionQty,
});
const supplierError = ref('');
const productMessage = ref('');
const productError = ref('');
const purchaseImportError = ref('');
const detailError = ref('');
const detailLoading = ref(false);
let detailRequestId = 0;
let holidayForecastRequestId = 0;
const outletName = (name, id) => id === 'birmas-nomadic' ? 'Nomadic' : String(name || '').replace(/^birmas\s+/i, '').trim();

const stores = computed(() => {
  const map = new Map(data.value.rows.map((row) => [row.storeId, row.store]));
  for (const store of data.value.stores || []) if (store.id === 'birmas-nomadic') map.set(store.id, store.name);
  return [...map].map(([id, name]) => ({ id, name: outletName(name, id) })).sort((a, b) => a.name.localeCompare(b.name));
});
const storeDisplayName = (storeId) => stores.value.find((store) => store.id === storeId)?.name ||
  data.value.stores?.find((store) => store.id === storeId)?.name || storeId;
const productNames = computed(() => [...new Set(data.value.rows.map((row) => row.productName || row.product).filter(Boolean))]
  .sort((a, b) => a.localeCompare(b)));
const baseRows = computed(() => data.value.rows.filter((row) =>
  isReorderStockEligible(row) &&
  (storeFilter.value === 'all' || row.storeId === storeFilter.value) &&
  (movementFilter.value === 'all' || row.movement === movementFilter.value) &&
  `${row.productName || row.product || ''} ${row.productVariant || ''} ${row.sku || ''}`.toLowerCase().includes(productSearch.value.trim().toLowerCase())));
const groups = recommendationStatuses;
const groupPresentation = {
  Urgent: { icon: AlertTriangle, caption: 'Needs immediate attention', color: '#DC2626' },
  'Reorder Soon': { icon: Clock3, caption: 'Plan an upcoming order', color: '#D97706' },
  Healthy: { icon: CheckCircle2, caption: 'No immediate attention', color: '#059669' },
  'Data Issues': { icon: AlertCircle, caption: 'Review missing or uncertain data', color: '#64748B' },
};
const groupFor = (row) => recommendationGroup(row, coverage.value, data.value.today);
const overview = computed(() => purchasingOverview(data.value.rows, coverage.value, data.value.today));
const overviewPriority = computed(() => overview.value.priority.slice(0, 6));
const coverageColumns = computed(() => planningColumns.filter(columnVisible));
const donutCircumference = 2 * Math.PI * 42;
const donutSegments = computed(() => {
  let offset = 0;
  return groups.map((group) => {
    const length = overview.value.total ? overview.value.counts[group] / overview.value.total * donutCircumference : 0;
    const segment = { group, length, offset };
    offset += length;
    return segment;
  });
});
const filteredRows = computed(() => baseRows.value.filter((row) =>
  matchesRecommendationStatus(row, statusFilter.value, coverage.value, data.value.today)));
const rows = computed(() => [...filteredRows.value].sort((a, b) => {
  const groupPriority = groups.indexOf(groupFor(a)) - groups.indexOf(groupFor(b));
  if (groupPriority) return groupPriority;
  if (sortMode.value === 'urgent') {
    const urgency = (row) => row.recommendedReorderDate && row.recommendedReorderDate <= data.value.today ? 0 :
      row.daysLeft == null ? 2 : 1;
    const priority = urgency(a) - urgency(b);
    if (priority) return priority;
    const days = (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity);
    if (days) return days;
    const orderDate = (a.recommendedReorderDate || '9999-12-31').localeCompare(b.recommendedReorderDate || '9999-12-31');
    if (orderDate) return orderDate;
  }
  return (a.productName || a.product || '').localeCompare(b.productName || b.product || '', undefined, { sensitivity: 'base' }) || a.store.localeCompare(b.store);
}));
const pages = computed(() => Math.max(1, Math.ceil(rows.value.length / 30)));
const visibleRows = computed(() => rows.value.slice((page.value - 1) * 30, page.value * 30));
const visibleGroups = computed(() => groups.map((name) => ({ name, rows: visibleRows.value.filter((row) => groupFor(row) === name) })).filter((group) => group.rows.length));
const groupCounts = computed(() => Object.fromEntries(groups.map((group) => [group, baseRows.value.filter((row) => groupFor(row) === group).length])));
const badgeClass = (group) => ({ Urgent: 'bg-red-100 text-red-800', 'Reorder Soon': 'bg-orange-100 text-orange-800', Healthy: 'bg-green-50 text-green-800', 'Data Issues': 'bg-slate-100 text-slate-700' }[group]);
const holidayAnalysis = computed(() => data.value.holidayAnalysis.filter((row) =>
  holidayStoreFilter.value === 'all' || row.storeId === holidayStoreFilter.value)
  .sort((a, b) => b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name)));
const upcomingHolidays = computed(() => [...data.value.upcomingHolidays].sort((a, b) =>
  a.start_date.localeCompare(b.start_date) || a.name.localeCompare(b.name)));
const adjustmentHoliday = computed(() => upcomingHolidays.value.find((holiday) => String(holiday.id) === String(selectedHolidayId.value)));
const adjustmentOutlet = computed(() => stores.value.find((store) => store.id === selectedHolidayStore.value));
const selectedSavedAdjustment = computed(() => adjustmentHoliday.value?.adjustments?.find((item) => item.storeId === selectedHolidayStore.value) || null);
const importSummary = computed(() => {
  const imports = data.value.imports || [];
  return {
    files: imports.length,
    rows: imports.reduce((sum, item) => sum + (Number(item.rowCount) || 0), 0),
    duplicates: imports.reduce((sum, item) => sum + (Number(item.duplicateCount) || 0), 0),
    incomplete: imports.filter((item) => !item.archived).length,
  };
});
const number = (value, digits = 0) => value == null || !Number.isFinite(Number(value)) ? '—' :
  Number(value).toLocaleString('id-ID', { maximumFractionDigits: digits });
const money = (value) => value == null ? '—' : `Rp ${number(value)}`;
const historicalDifferenceClass = (value) => value == null || Number(value) === 0
  ? 'text-slate-600' : Number(value) > 0 ? 'text-green-700' : 'text-red-700';
const dateDisplay = (value) => value ? value.slice(0, 10).split('-').reverse().join('/') : '—';
const dayLabel = (days) => days == null ? '—' : `${number(days)} ${Number(days) === 1 ? 'day' : 'days'}`;
const readableDate = (value) => {
  if (!value) return '—';
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${value.slice(0, 10)}T00:00:00Z`));
};
const recommendationsFor = (row) => coverage.value === 'both'
  ? [{ label: '7d', value: row.recommendation7 }, { label: '10d', value: row.recommendation10 }]
  : coverage.value === '10'
    ? [{ label: '10d', value: row.recommendation10 }]
    : [{ label: '7d', value: row.recommendation7 }];
const issueReasons = (row) => {
  const reasons = [...new Set([
    row.reason,
    row.unitIssue,
    row.holidayConflict ? 'Resolve overlapping holiday adjustments before calculating an order.' : '',
  ].filter(Boolean))];
  if (!reasons.length && recommendationsFor(row).some((item) => !item.value)) {
    reasons.push('The precise cause is unavailable in existing diagnostics.');
  } else if (row.reason === 'The 7-day order recommendation could not be calculated.' && !row.unitIssue && !row.holidayConflict) {
    reasons.push('The precise cause is unavailable in existing diagnostics.');
  }
  return reasons;
};
const issueCorrection = (reason) => ({
  'Excluded category': 'Confirm the product category if it should be eligible.',
  'No recent Monday stock snapshot': 'Refresh the Monday stock snapshot.',
  'Product missing from Monday stock snapshot': 'Include this product in the Monday stock snapshot.',
  'Stock not synced since the Monday review': 'Sync outlet inventory after the Monday review.',
  'Sales name matches multiple stock products; recommendation unavailable': 'Resolve the ambiguous sales-to-product mapping.',
  'No exact product match in sales history': 'Align the sales name with the product or variant in inventory.',
  'No usable sales days in history window': 'Check the history period and available outlet sales records.',
  'Unit conversion needs review: identical units must have a conversion of 1.': 'Correct the unit conversion or use matching base and purchasing units.',
  'Resolve overlapping holiday adjustments before calculating an order.': 'Review and resolve overlapping holiday adjustment groups in Holiday Planning.',
  'The 7-day order recommendation could not be calculated.': 'A specific corrective action is unavailable from existing diagnostics.',
  'The precise cause is unavailable in existing diagnostics.': 'A specific corrective action is unavailable from existing diagnostics.',
}[reason] || 'A specific corrective action is unavailable from existing diagnostics.');
const needsOrder = (row) => recommendationsFor(row).some((item) => item.value?.calculatedQty > 0);
const qtyLabel = (row, recommendation) => {
  if (!recommendation) return '—';
  const quantity = recommendation.orderQty;
  const unit = row.purchasingUnit || 'Piece';
  return quantity > 0 ? `${number(quantity)} ${unit}` : 'No order';
};
function showRecommendations(status = 'all', store = 'all') {
  productSearch.value = '';
  movementFilter.value = 'all';
  storeFilter.value = store;
  statusFilter.value = status;
  tab.value = 'recommendations';
}
watch([storeFilter, statusFilter, movementFilter, productSearch, sortMode], () => { page.value = 1; });
watch(pages, (count) => { if (page.value > count) page.value = count; });
watch([storeFilter, statusFilter, movementFilter, productSearch, sortMode, coverage, holidayStoreFilter], () => {
  if (!filterReady || rangeLoading.value) return;
  if (filterNotice == null) filterNotice = startNotice('Updating filters…');
  clearTimeout(filterTimer);
  filterTimer = setTimeout(async () => {
    await nextTick();
    finishNotice(filterNotice, preferenceError.value || 'Filters updated.', !!preferenceError.value);
    filterNotice = undefined;
  }, 400);
});
watch([selectedHolidayStore, data], () => initializeHolidayAdjustments());
watch([selectedHolidayStore, selectedHolidayId, data, tab], loadHolidayForecast);
function loadProductForm(row) {
  if (!row) return;
  productMessage.value = '';
  productEdits.value = {
    movement: row.movementOverride || '',
    minStock: row.minStock ?? row.suggestedMinStock7 ?? '',
    minStock10: row.minStock10 ?? row.suggestedMinStock10 ?? '',
  };
  manualSupplier.value = false;
  supplierEdit.value = {
    supplierName: row.supplier?.supplierName || '',
    leadDays: row.supplier?.leadDays ?? '',
    moq: row.supplier?.moq ?? '',
    purchasingUnit: unitValue(row.supplier?.purchasingUnit || row.purchasingUnit, purchasingUnitOptions),
    conversionQty: row.supplier?.conversionQty || row.conversionQty || 1,
    baseUnit: unitValue(row.supplier?.baseUnit || row.baseUnit, baseUnitOptions),
  };
  productError.value = '';
  supplierError.value = '';
  formBaseline.value = formState();
}

let formProductKey = '';
const formBaseline = ref('');
const formState = () => JSON.stringify([productEdits.value, supplierEdit.value, manualSupplier.value]);
const formDirty = computed(() => !!selected.value && !!formBaseline.value && formState() !== formBaseline.value);
// Refreshes of the same product (e.g. details finishing loading) must not wipe what the user is typing.
watch(selected, (row) => {
  const key = row ? `${row.storeId}|${row.productId}` : '';
  if (key === formProductKey) return;
  formProductKey = key;
  loadProductForm(row);
});
watch(() => supplierEdit.value.supplierName, (name) => {
  const supplier = selected.value?.suppliers.find((item) => item.supplierName === name);
  if (!supplier) return;
  supplierEdit.value = {
    supplierName: name, leadDays: supplier.leadDays ?? '',
    moq: supplier.moq ?? '', purchasingUnit: unitValue(supplier.purchasingUnit || selected.value.purchasingUnit, purchasingUnitOptions),
    conversionQty: supplier.conversionQty || 1, baseUnit: unitValue(supplier.baseUnit || selected.value.baseUnit, baseUnitOptions),
  };
}, { flush: 'sync' });
function initializeHolidayAdjustments() {
  if (!selectedHolidayStore.value && stores.value.length) selectedHolidayStore.value = stores.value[0].id;
  if (!upcomingHolidays.value.some((holiday) => String(holiday.id) === selectedHolidayId.value)) {
    selectedHolidayId.value = upcomingHolidays.value.length ? String(upcomingHolidays.value[0].id) : '';
  }
  const next = {};
  for (const holiday of upcomingHolidays.value) {
    const adjustment = holiday.adjustments?.find((item) => item.storeId === selectedHolidayStore.value);
    next[holiday.id] = {
      adjustmentPct: adjustment?.adjustmentPct ?? '',
      combinedGroup: adjustment?.combinedGroup || '',
    };
  }
  holidayAdjustments.value = next;
  const edits = {};
  for (const holiday of data.value.holidays) edits[holiday.id] = {
    name: holiday.name, startDate: holiday.start_date, endDate: holiday.end_date,
    windowStart: holiday.window_start, windowEnd: holiday.window_end,
  };
  holidayDrafts.value = edits;
}

async function loadPurchasing() {
  const selectedKey = selected.value ? { storeId: selected.value.storeId, productId: selected.value.productId } : null;
  const result = await authFetchJson(`/api/purchasing${rangeQuery()}`);
  if (!['rows', 'holidays', 'holidayAnalysis', 'upcomingHolidays', 'imports', 'ambiguousMatches']
    .every((key) => Array.isArray(result[key])) || !result.settings ||
    result.rows.some((row) => !Array.isArray(row.suppliers) || !Array.isArray(row.holidayEvents))) {
    throw new Error('Purchasing server data is incompatible with this page. The server needs to be updated and restarted.');
  }
  data.value = result;
  settingsDraft.value = { ...result.settings };
  if (selectedKey) {
    const summary = data.value.rows.find((row) => row.storeId === selectedKey.storeId && row.productId === selectedKey.productId) || null;
    selected.value = summary;
    if (summary) await loadProductDetails(summary);
  }
  initializeHolidayAdjustments();
}

function rangeQuery() {
  return appliedRange.value ? `?${new URLSearchParams(appliedRange.value)}` : '';
}

async function applyRange() {
  if (rangeLoading.value) return;
  rangeError.value = '';
  if (!historyStart.value || !historyEnd.value || historyStart.value > historyEnd.value || historyEnd.value > data.value.today ||
      (Date.parse(`${historyEnd.value}T00:00:00Z`) - Date.parse(`${historyStart.value}T00:00:00Z`)) / 86400000 >= 730) {
    rangeError.value = 'Choose a valid date range of up to 730 days, ending no later than today.';
    toast.error(rangeError.value);
    return;
  }
  rangeLoading.value = true;
  const notice = startNotice('Updating sales date filter…');
  const previous = appliedRange.value;
  appliedRange.value = { historyStart: historyStart.value, historyEnd: historyEnd.value };
  try { await loadPurchasing(); page.value = 1; finishNotice(notice, 'Sales date filter updated.'); }
  catch (err) { appliedRange.value = previous; rangeError.value = err.message; finishNotice(notice, err.message, true); }
  finally { rangeLoading.value = false; }
}

function chooseRange(preset) {
  const today = new Date(`${data.value.today}T00:00:00Z`);
  if (preset === 'week') {
    today.setUTCDate(today.getUTCDate() - 1);
    historyEnd.value = today.toISOString().slice(0, 10);
    today.setUTCDate(today.getUTCDate() - 6);
    historyStart.value = today.toISOString().slice(0, 10);
  } else {
    historyStart.value = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    historyEnd.value = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0)).toISOString().slice(0, 10);
  }
  applyRange();
}

async function resetRange() {
  if (rangeLoading.value) return;
  rangeLoading.value = true;
  const notice = startNotice('Resetting filters…');
  appliedRange.value = null;
  historyStart.value = '';
  historyEnd.value = '';
  rangeError.value = '';
  try { await loadPurchasing(); page.value = 1; finishNotice(notice, 'Filters reset.'); }
  catch (err) { rangeError.value = err.message; finishNotice(notice, err.message, true); }
  finally { rangeLoading.value = false; }
}

async function resetFilters() {
  if (rangeLoading.value) return;
  clearTimeout(filterTimer);
  if (filterNotice != null) {
    finishNotice(filterNotice);
    filterNotice = undefined;
  }
  storeFilter.value = 'all';
  statusFilter.value = 'all';
  movementFilter.value = 'all';
  productSearch.value = '';
  coverage.value = '7';
  sortMode.value = 'urgent';
  await resetRange();
}

function preferenceKey() {
  return `purchasing-preferences-v1:${currentUser.value?.id || 'user'}`;
}

function savePreferences() {
  preferenceError.value = '';
  try {
    localStorage.setItem(preferenceKey(), JSON.stringify({
      store: storeFilter.value, status: statusFilter.value, movement: movementFilter.value,
      search: productSearch.value, coverage: coverage.value, sort: sortMode.value,
      ...appliedRange.value,
    }));
  } catch {
    preferenceError.value = 'Filters could not be saved in this browser.';
  }
}

// The last used filters are remembered automatically; the sales range is saved once applied.
watch([storeFilter, statusFilter, movementFilter, productSearch, coverage, sortMode, appliedRange], savePreferences, { deep: true });

function restorePreferences() {
  try {
    const raw = localStorage.getItem(preferenceKey());
    if (!raw) return;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
    const saved = normalizePurchasingPreferences(JSON.parse(raw), today);
    storeFilter.value = saved.store;
    statusFilter.value = saved.status;
    movementFilter.value = saved.movement;
    productSearch.value = saved.search;
    coverage.value = saved.coverage;
    sortMode.value = saved.sort;
    appliedRange.value = saved.range;
    historyStart.value = saved.range?.historyStart || '';
    historyEnd.value = saved.range?.historyEnd || '';
  } catch {
    preferenceError.value = 'Saved preferences could not be loaded.';
  }
}

function printSummary() {
  window.print();
}

async function loadProductDetails(row) {
  const requestId = ++detailRequestId;
  detailError.value = '';
  detailLoading.value = true;
  try {
    const params = new URLSearchParams({ storeId: row.storeId, productId: row.productId, ...(appliedRange.value || {}) });
    const result = await authFetchJson(`/api/purchasing/product-details?${params}`);
    if (requestId === detailRequestId && selected.value?.storeId === row.storeId && selected.value?.productId === row.productId) {
      selected.value = result.row;
    }
  } catch (err) {
    if (requestId === detailRequestId) detailError.value = err.message || 'Product details could not be loaded.';
  } finally {
    if (requestId === detailRequestId) detailLoading.value = false;
  }
}

function openDetails(row, trigger) {
  returnFocus = trigger || document.activeElement;
  detailTab.value = 'overview';
  chartSeries.value = { projected: true, actualSales: false, forecastSales: false, observed: false };
  selected.value = row;
  loadProductDetails(row);
  nextTick(() => drawer.value?.querySelector('[data-drawer-close]')?.focus());
}

function mayCloseDetails() {
  return !productSaving.value && (!formDirty.value || window.confirm('Discard unsaved product settings?'));
}

function closeDetails() {
  if (!mayCloseDetails()) return;
  selected.value = null;
  ++detailRequestId;
  nextTick(() => returnFocus?.isConnected && returnFocus.focus());
}

function drawerKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeDetails();
  } else if (event.key === 'Tab' && drawer.value) {
    const focusable = [...drawer.value.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.getClientRects().length);
    if (!focusable.length) { event.preventDefault(); drawer.value.focus(); return; }
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (!drawer.value.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
}

function protectUnsaved(event) {
  if (formDirty.value || productSaving.value) { event.preventDefault(); event.returnValue = ''; }
}
function handleDrawerOutsideKey(event) {
  if (selected.value && !drawer.value?.contains(event.target)) drawerKeydown(event);
}
onBeforeRouteLeave(() => !selected.value || mayCloseDetails());
watch(() => !!selected.value, (open) => {
  const root = document.getElementById('root');
  if (open) {
    previousRootInert = root?.inert || false;
    previousOverflow = document.documentElement.style.overflow;
    if (root) root.inert = true;
    document.documentElement.style.overflow = 'hidden';
  } else {
    if (root) root.inert = previousRootInert;
    document.documentElement.style.overflow = previousOverflow;
  }
});

async function loadHolidayForecast() {
  const requestId = ++holidayForecastRequestId;
  const storeId = selectedHolidayStore.value;
  const holidayId = selectedHolidayId.value;
  holidayForecastError.value = '';
  holidayForecastRows.value = [];
  holidayForecastLoading.value = tab.value === 'holiday-analysis' && !!storeId && !!holidayId;
  if (tab.value !== 'holiday-analysis' || !storeId || !holidayId) return;
  try {
    const params = new URLSearchParams({ storeId, holidayId, ...(appliedRange.value || {}) });
    const result = await authFetchJson(`/api/purchasing/holiday-forecast?${params}`);
    if (requestId === holidayForecastRequestId) holidayForecastRows.value = result.rows;
  } catch (err) {
    if (requestId === holidayForecastRequestId) holidayForecastError.value = err.message || 'Holiday forecasts could not be loaded.';
  } finally {
    if (requestId === holidayForecastRequestId) holidayForecastLoading.value = false;
  }
}

async function refresh() {
  error.value = '';
  try { await loadPurchasing(); }
  catch (err) { error.value = err.message || 'Purchasing data could not be loaded.'; }
}

async function downloadOriginal(file, excel = false) {
  try {
    purchaseImportError.value = '';
    const response = await fetch(`/api/purchasing/history/${encodeURIComponent(file.id)}/original`, {
      headers: { Authorization: `Bearer ${getAuthToken()}` },
    });
    if (!response.ok) throw new Error(`Original file download failed (HTTP ${response.status}).`);
    let blob;
    if (excel) {
      const { purchaseHistoryExcel } = await import('../utils/purchaseHistoryExcel.js');
      const workbook = await purchaseHistoryExcel(await response.arrayBuffer());
      blob = new Blob([workbook], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    } else {
      blob = await response.blob();
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = excel ? `${file.filename.replace(/\.csv$/i, '')}.xlsx` : file.filename; link.click();
    URL.revokeObjectURL(url);
  } catch (err) { purchaseImportError.value = err.message; }
}

async function purchaseImported() {
  await refresh();
}

function confirmHistoryRemoval(item, trigger) {
  removalTrigger = trigger;
  removalError.value = '';
  removalConfirmation.value = '';
  clearingHistory.value = !item;
  removalItem.value = item || { filename: '' };
  nextTick(() => removalDialog.value?.querySelector('[data-removal-focus]')?.focus());
}

function closeHistoryRemoval() {
  if (removalBusy.value) return;
  removalItem.value = null;
  nextTick(() => removalTrigger?.isConnected && removalTrigger.focus());
}

function historyRemovalKeydown(event) {
  if (event.key === 'Escape') { event.preventDefault(); closeHistoryRemoval(); return; }
  if (event.key !== 'Tab') return;
  const controls = [...removalDialog.value.querySelectorAll('input:not(:disabled),button:not(:disabled)')];
  if (!controls.length) { event.preventDefault(); return; }
  if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
  else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
}

async function removeHistory() {
  if (!removalItem.value || removalBusy.value || (clearingHistory.value && removalConfirmation.value !== 'DELETE')) return;
  removalBusy.value = true;
  removalError.value = '';
  try {
    const url = clearingHistory.value ? '/api/purchasing/history' : `/api/purchasing/history/${encodeURIComponent(removalItem.value.id)}`;
    await authFetchJson(url, {
      method: 'DELETE',
      ...(clearingHistory.value ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: removalConfirmation.value }) } : {}),
    });
    const cleared = clearingHistory.value;
    removalItem.value = null;
    toast.success(cleared ? 'Purchase history cleared.' : 'Purchase history import removed.');
    try { await loadPurchasing(); }
    catch (err) { error.value = err.message || 'History was removed, but Purchasing data could not be refreshed.'; }
  } catch (err) { removalError.value = err.message || 'Purchase history could not be removed.'; }
  finally { removalBusy.value = false; }
}

const minStockPayload = (value, suggested) => value === '' || value == null || Number(value) === suggested ? null : Number(value);
const minimumStockDescription = (value, suggested) => minStockPayload(value, suggested) === null
  ? suggested == null ? 'Automatic · no recommendation available' : `Automatic · suggested ${number(suggested)} ${selected.value?.baseUnit || ''}`
  : `Manual override · ${number(value)} ${selected.value?.baseUnit || ''}`;

async function saveProductDetails() {
  if (!selected.value || productSaving.value) return;
  productError.value = '';
  productMessage.value = '';
  supplierError.value = '';
  const row = selected.value;
  const hasSupplier = !!String(supplierEdit.value.supplierName || '').trim();
  const edit = supplierEdit.value;
  const supplierFieldsChanged = String(edit.leadDays ?? '') !== String(row.supplier?.leadDays ?? '') ||
    String(edit.moq ?? '') !== String(row.supplier?.moq ?? '') ||
    (edit.purchasingUnit || '') !== unitValue(row.supplier?.purchasingUnit || row.purchasingUnit, purchasingUnitOptions) ||
    (edit.baseUnit || '') !== unitValue(row.supplier?.baseUnit || row.baseUnit, baseUnitOptions) ||
    Number(edit.conversionQty) !== Number(row.supplier?.conversionQty || row.conversionQty || 1);
  if (!hasSupplier && supplierFieldsChanged) {
    productError.value = 'Select or enter a Supplier name to save lead time, MOQ and units — they are stored per supplier.';
    toast.error(productError.value);
    return;
  }
  if (hasSupplier) {
    const issue = unitConversionIssue(edit.purchasingUnit, edit.baseUnit, edit.conversionQty);
    if (issue) { productError.value = issue; toast.error(issue); return; }
  }
  const product = {
    storeId: row.storeId, productId: row.productId,
    minStock: minStockPayload(productEdits.value.minStock, row.suggestedMinStock7),
    minStock10: minStockPayload(productEdits.value.minStock10, row.suggestedMinStock10),
    movement: productEdits.value.movement || null,
    supplier: hasSupplier ? supplierEdit.value.supplierName : row.selectedSupplier || null,
  };
  productSaving.value = true;
  const notice = startNotice('Saving product details…');
  try {
    if (hasSupplier) {
      await authFetchJson('/api/purchasing/supplier', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeId: row.storeId, productId: row.productId,
          supplierName: supplierEdit.value.supplierName,
          leadDays: supplierEdit.value.leadDays === '' ? null : Number(supplierEdit.value.leadDays),
          moq: supplierEdit.value.moq === '' ? null : Number(supplierEdit.value.moq),
          purchasingUnit: supplierEdit.value.purchasingUnit,
          conversionQty: Number(supplierEdit.value.conversionQty),
          baseUnit: supplierEdit.value.baseUnit,
          selected: true,
        }),
      });
      rememberSupplierInputs();
    }
    await authFetchJson('/api/purchasing/product-settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(product),
    });
    rememberProductInputs();
    await loadPurchasing();
    loadProductForm(selected.value);
    productMessage.value = 'Product details saved.';
    finishNotice(notice, productMessage.value);
  } catch (err) { productError.value = err.message; finishNotice(notice, err.message, true); }
  finally {
    productSaving.value = false;
    await nextTick();
    if (selected.value && !drawer.value?.contains(document.activeElement)) {
      (drawer.value?.querySelector('[data-drawer-save]:not(:disabled)') || drawer.value?.querySelector('[data-drawer-close]'))?.focus();
    }
  }
}

async function saveSettings() {
  if (busy.value) return;
  busy.value = true;
  settingsError.value = '';
  const notice = startNotice('Saving forecast settings…');
  try {
    await authFetchJson('/api/purchasing/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settingsDraft.value),
    });
    await loadPurchasing();
    message.value = 'Purchasing settings saved.';
    finishNotice(notice, message.value);
  } catch (err) { settingsError.value = err.message; finishNotice(notice, err.message, true); }
  finally { busy.value = false; }
}

async function saveHoliday(holiday) {
  holidayError.value = '';
  const draft = holidayDrafts.value[holiday.id];
  const notice = startNotice('Saving holiday…');
  try {
    await authFetchJson(`/api/purchasing/holidays/${holiday.id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft),
    });
    await loadPurchasing();
    holidayError.value = '';
    finishNotice(notice, 'Holiday saved.');
  } catch (err) { holidayError.value = err.message; finishNotice(notice, err.message, true); }
}

async function addHoliday() {
  holidayError.value = '';
  const notice = startNotice('Adding holiday…');
  try {
    await authFetchJson('/api/purchasing/holidays', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(holidayNew.value),
    });
    holidayNew.value = { name: '', startDate: '', endDate: '', windowStart: '', windowEnd: '' };
    await loadPurchasing();
    finishNotice(notice, 'Holiday added.');
  } catch (err) { holidayError.value = err.message; finishNotice(notice, err.message, true); }
}

async function removeHoliday(holiday) {
  if (!window.confirm(`Delete ${holiday.name}?`)) return;
  const notice = startNotice('Deleting holiday…');
  try {
    await authFetchJson(`/api/purchasing/holidays/${holiday.id}`, { method: 'DELETE' });
    await loadPurchasing();
    finishNotice(notice, 'Holiday deleted.');
  } catch (err) { holidayError.value = err.message; finishNotice(notice, err.message, true); }
}

async function saveAdjustment(holiday) {
  holidayAdjustmentError.value = '';
  holidayAdjustmentMessage.value = '';
  const draft = holidayAdjustments.value[holiday.id] || {};
  const notice = startNotice('Saving holiday adjustment…');
  try {
    await authFetchJson('/api/purchasing/holiday-adjustment', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        holidayId: holiday.id, storeId: selectedHolidayStore.value,
        adjustmentPct: draft.adjustmentPct === '' ? 0 : Number(draft.adjustmentPct),
        combinedGroup: draft.combinedGroup || '',
      }),
    });
    await loadPurchasing();
    holidayAdjustmentMessage.value = 'Holiday forecast adjustment saved. It affects demand, not the order quantity directly.';
    finishNotice(notice, holidayAdjustmentMessage.value);
  } catch (err) { holidayAdjustmentError.value = err.message; finishNotice(notice, err.message, true); }
}

const detailChart = computed(() => {
  if (!selected.value) return { labels: [], datasets: [] };
  const row = selected.value;
  const future = Array.isArray(row.forecast) ? row.forecast.slice(0, 14) : [];
  let stock = row.reviewStock == null ? NaN : Number(row.reviewStock);
  const projected = future.map((day) => {
    if (!Number.isFinite(stock) || day.qty == null) return null;
    const beforeDemand = Math.round(stock);
    stock = Math.max(0, stock - day.qty);
    return beforeDemand;
  });
  const actual = new Map((Array.isArray(row.history) ? row.history : []).map((item) => [item.date, item]));
  const forecast = new Map(future.map((item, index) => [item.date, { ...item, stock: projected[index] }]));
  const includeHistory = chartSeries.value.actualSales || chartSeries.value.observed;
  const labels = [...new Set([...(includeHistory ? actual.keys() : []), ...forecast.keys()])].sort();
  return {
    labels,
    datasets: [
      ...(chartSeries.value.actualSales ? [{ label: 'Actual sales', data: labels.map((date) => actual.get(date)?.qty ?? null), borderColor: '#64748b', yAxisID: 'sales', pointRadius: 1, spanGaps: false }] : []),
      ...(chartSeries.value.forecastSales ? [{ label: 'Forecast sales', data: labels.map((date) => forecast.get(date)?.qty ?? null), borderColor: '#9a3412', yAxisID: 'sales', borderDash: [6, 4], pointRadius: 1 }] : []),
      ...(chartSeries.value.observed ? [{ label: 'Observed stock', data: labels.map((date) => actual.get(date)?.stock == null ? null : Math.round(actual.get(date).stock)), borderColor: '#475569', yAxisID: 'stock', pointRadius: 2, spanGaps: false }] : []),
      ...(chartSeries.value.projected ? [{ label: 'Projected stock', data: labels.map((date) => forecast.get(date)?.stock ?? null), borderColor: '#0f766e', yAxisID: 'stock', borderDash: [6, 4], pointRadius: 1 }] : []),
    ],
  };
});
const hasSelectedChartSeries = computed(() => Object.values(chartSeries.value).some(Boolean));
const hasChartData = computed(() => detailChart.value.datasets.some((series) =>
  series.data.some((value) => value != null && Number.isFinite(Number(value)))));
const chartMarkers = {
  id: 'purchasingMarkers',
  afterDatasetsDraw(chart, _args, options) {
    const { ctx, chartArea, scales } = chart;
    for (const marker of options.markers || []) {
      const x = scales.x.getPixelForValue(marker.date);
      if (!Number.isFinite(x) || x < chartArea.left || x > chartArea.right) continue;
      ctx.save();
      ctx.strokeStyle = marker.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(x, chartArea.top); ctx.lineTo(x, chartArea.bottom); ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = '600 10px sans-serif';
      const width = ctx.measureText(marker.label).width + 8;
      const left = Math.min(Math.max(x - width / 2, chartArea.left), chartArea.right - width);
      ctx.fillStyle = marker.color;
      ctx.fillRect(left, chartArea.top, width, 16);
      ctx.fillStyle = '#fff';
      ctx.fillText(marker.label, left + 4, chartArea.top + 11);
      ctx.restore();
    }
  },
};
const detailChartOptions = computed(() => {
  const future = Array.isArray(selected.value?.forecast) ? selected.value.forecast.slice(0, 14) : [];
  const markers = [];
  for (const [key, date, label, color] of [
    ['order', selected.value?.recommendedReorderDate, 'Order by', '#b45309'],
    ['stockout', selected.value?.expectedStockoutDate, 'Stockout', '#b91c1c'],
  ]) {
    if (date && (key !== 'order' || needsOrder(selected.value)) && future.length && date >= future[0].date && date <= future[future.length - 1].date && detailChart.value.labels.includes(date)) {
      markers.push({ date, label, color });
    }
  }
  const showSales = chartSeries.value.actualSales || chartSeries.value.forecastSales;
  return {
    responsive: true, maintainAspectRatio: false, animation: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? false : undefined,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      purchasingMarkers: { markers },
      legend: { labels: { boxWidth: 14, color: '#334155', font: { size: 12 } } },
      tooltip: { callbacks: { title: (items) => readableDate(items[0]?.label) } },
    },
    scales: {
      x: { ticks: { maxTicksLimit: 7, maxRotation: 0, callback: function (value) { return dateDisplay(this.getLabelForValue(value)); } }, grid: { display: false } },
      sales: { display: showSales, position: 'left', beginAtZero: true, title: { display: true, text: `Sales / day (${selected.value?.baseUnit || 'units'})` } },
      stock: { position: showSales ? 'right' : 'left', beginAtZero: true, grid: { drawOnChartArea: !showSales, color: '#e2e8f0' }, ticks: { precision: 0 }, title: { display: true, text: `Stock (${selected.value?.baseUnit || 'units'})` } },
    },
  };
});

onMounted(async () => {
  window.addEventListener('beforeunload', protectUnsaved);
  document.addEventListener('keydown', handleDrawerOutsideKey);
  restorePreferences();
  loadInputHistory();
  await refresh();
  if (storeFilter.value !== 'all' && !stores.value.some((store) => store.id === storeFilter.value)) storeFilter.value = 'all';
  clockTimer = setInterval(() => { clockNow.value = Date.now(); }, 60000);
  loading.value = false;
  await nextTick();
  filterReady = true;
});
onUnmounted(() => {
  window.removeEventListener('beforeunload', protectUnsaved);
  document.removeEventListener('keydown', handleDrawerOutsideKey);
  if (selected.value) {
    const root = document.getElementById('root');
    if (root) root.inert = previousRootInert;
    document.documentElement.style.overflow = previousOverflow;
  }
  clearInterval(clockTimer);
  clearTimeout(filterTimer);
  for (const id of activeNotices) toast.dismiss(id);
  activeNotices.clear();
});
</script>

<template>
  <div class="purchasing-page space-y-6">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <div><h1 class="purchasing-title">Purchasing</h1><p class="mt-1 text-sm text-slate-500">Weekly outlet and product-variant reorder recommendations · PO creation and tracking are out of scope.</p></div>
    </header>

    <p v-if="loading" role="status" class="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">Loading Purchasing data…</p>
    <p v-else-if="error" role="alert" class="rounded-xl border border-red-200 bg-red-50 p-5 text-sm text-red-800">Purchasing data could not be loaded. {{ error }}</p>
    <template v-else>
      <div class="flex flex-wrap gap-2 border-b border-slate-200">
        <button v-for="item in [{id:'overview',label:'Overview'},{id:'recommendations',label:'Recommendations'},{id:'holiday-analysis',label:'Holiday Planning'},{id:'settings',label:'Settings'},{id:'history',label:'Purchase History'}]" :key="item.id" class="border-b-2 px-3 py-2 text-sm font-bold" :class="tab === item.id ? 'border-teal-700 text-teal-800' : 'border-transparent text-slate-500'" :aria-current="tab === item.id ? 'page' : undefined" @click="tab = item.id">{{ item.label }}</button>
      </div>
      <p v-if="message" role="status" class="rounded-lg bg-green-50 p-3 text-sm text-green-800">{{ message }}</p>
      <p v-if="data.snapshotSync?.status === 'failed'" role="alert" class="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">Latest stock sync failed ({{ data.snapshotSync.businessDate }}): {{ data.snapshotSync.error }}</p>
      <p v-else-if="data.snapshotSync?.status === 'no_data'" role="alert" class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">Latest inventory sync returned no stock data ({{ data.snapshotSync.businessDate }}): {{ data.snapshotSync.error }}</p>
      <p v-if="data.weeklyReview && tab !== 'overview'" class="text-xs text-slate-500">Scheduled Monday review: {{ data.weeklyReview.reviewDate }} · {{ data.weeklyReview.status }}<span v-if="data.weeklyReview.error"> · {{ data.weeklyReview.error }}</span></p>
      <p v-if="data.reviewIsStale" role="alert" class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">No stock snapshot from Monday within the last 7 days. Order recommendations are withheld until fresh Monday inventory is available.</p>

      <template v-if="tab === 'overview'">
        <section class="purchasing-filter-panel flex flex-wrap items-end justify-between gap-4">
          <div><h2 class="purchasing-section-title">Inventory overview</h2><p class="mt-1 text-[13px] text-slate-600">Monday stock: {{ dateDisplay(data.reviewDate) }} · Review: {{ data.weeklyReview?.status || 'Unavailable' }}<span v-if="data.weeklyReview?.reviewDate"> ({{ dateDisplay(data.weeklyReview.reviewDate) }})</span><span v-if="data.weeklyReview?.error"> · {{ data.weeklyReview.error }}</span> · Sales: {{ dateDisplay(data.historyStart) }}–{{ dateDisplay(data.historyEnd) }}</p><p class="mt-1 text-[13px] text-slate-600">{{ overview.total }} eligible product / outlet combinations. Shortcuts clear search and movement filters.</p></div>
          <fieldset class="purchasing-filter-label"><legend>Planning coverage</legend><div class="purchasing-coverage"><button v-for="item in [{value:'7',label:'7 days'},{value:'10',label:'10 days'},{value:'both',label:'Compare'}]" :key="item.value" type="button" :class="{ 'purchasing-coverage-active': coverage === item.value }" :aria-pressed="coverage === item.value" @click="coverage = item.value">{{ item.label }}</button></div></fieldset>
        </section>
        <section class="grid grid-cols-2 gap-4 xl:grid-cols-4" aria-label="All eligible recommendation statuses">
          <button v-for="group in groups" :key="group" type="button" class="purchasing-kpi text-left" @click="showRecommendations(group)">
            <span class="flex items-center justify-between gap-2"><span class="purchasing-kpi-label">{{ group }}</span><component :is="groupPresentation[group].icon" :size="19" :style="{ color: groupPresentation[group].color }" aria-hidden="true" /></span>
            <span class="purchasing-kpi-value" :style="{ color: groupPresentation[group].color }">{{ overview.counts[group] }}</span><span class="purchasing-caption">{{ groupPresentation[group].caption }}</span>
          </button>
        </section>
        <section class="grid gap-4 xl:grid-cols-2">
          <div class="purchasing-filter-panel">
            <h2 class="purchasing-section-title">Inventory health</h2><p class="mt-1 text-[13px] text-slate-500">Distribution of eligible product / outlet combinations.</p>
            <div class="purchasing-health-layout mt-4">
              <svg class="purchasing-donut" viewBox="0 0 120 120" role="img" :aria-label="`${overview.total} eligible product / outlet combinations; status counts and percentages are listed alongside.`">
                <circle cx="60" cy="60" r="42" fill="none" stroke="#e2e8f0" stroke-width="12" />
                <circle v-for="segment in donutSegments" :key="segment.group" cx="60" cy="60" r="42" fill="none" :stroke="groupPresentation[segment.group].color" stroke-width="12" :stroke-dasharray="`${segment.length} ${donutCircumference - segment.length}`" :stroke-dashoffset="-segment.offset" transform="rotate(-90 60 60)" />
                <text x="60" y="58" text-anchor="middle" class="purchasing-donut-total">{{ overview.total }}</text>
                <text x="60" y="74" text-anchor="middle" class="purchasing-donut-caption">eligible</text>
              </svg>
              <dl class="purchasing-health-legend"><div v-for="group in groups" :key="group" class="flex items-center justify-between gap-4"><dt class="inline-flex items-center gap-2"><span class="h-2.5 w-2.5 shrink-0 rounded-full" :style="{ background: groupPresentation[group].color }" aria-hidden="true"></span>{{ group }}</dt><dd class="whitespace-nowrap font-semibold tabular-nums">{{ overview.counts[group] }} <span class="font-normal text-slate-600">({{ overview.total ? number(overview.counts[group] / overview.total * 100, 1) : '0' }}%)</span></dd></div></dl>
            </div>
            <p v-if="!overview.total" class="mt-3 text-sm text-slate-600">No eligible products available.</p>
          </div>
          <div class="purchasing-filter-panel">
            <h2 class="purchasing-section-title">Outlets</h2><p class="mt-1 text-[13px] text-slate-500">Select an outlet to review its recommendations.</p><p v-if="overview.outlets.length" class="mt-1 text-xs text-slate-600 sm:hidden">Scroll the table sideways to see all columns.</p>
            <div v-if="overview.outlets.length" class="mt-3 overflow-x-auto"><table class="purchasing-outlets-table"><thead><tr><th scope="col">Outlet</th><th v-for="group in groups" :key="group" scope="col">{{ group }}</th><th scope="col">Total</th></tr></thead><tbody><tr v-for="outlet in overview.outlets" :key="outlet.id"><th scope="row"><button type="button" class="purchasing-outlet-button" @click="showRecommendations('all', outlet.id)">{{ outletName(outlet.name, outlet.id) }}</button><span class="mt-1 flex h-1.5 overflow-hidden rounded-full bg-slate-100" aria-hidden="true"><span v-for="group in groups" :key="group" :style="{ width: `${outlet.counts[group] / outlet.total * 100}%`, background: groupPresentation[group].color }"></span></span></th><td v-for="group in groups" :key="group" :style="{ color: groupPresentation[group].color }">{{ outlet.counts[group] }}</td><td class="font-semibold">{{ outlet.total }}</td></tr></tbody></table></div>
            <p v-else class="mt-4 text-sm text-slate-500">No eligible outlet products available.</p>
          </div>
        </section>
        <section class="purchasing-filter-panel">
          <header class="flex flex-wrap items-center justify-between gap-3"><div><h2 class="purchasing-section-title">Priority products</h2><p class="mt-1 text-[13px] text-slate-500">Showing up to six urgent products. Incoming orders are not included.</p><p v-if="overviewPriority.length" class="mt-1 text-xs text-slate-600 sm:hidden">Scroll the table sideways to see all columns.</p></div><button type="button" class="purchasing-secondary-button" @click="showRecommendations()">View all recommendations</button></header>
          <div v-if="overviewPriority.length" class="mt-3 overflow-x-auto">
            <table class="purchasing-priority-table" :aria-colcount="5 + coverageColumns.length">
              <colgroup><col style="width:32%"><col style="width:12%"><col style="width:10%"><col style="width:14%"><col v-for="column in planningColumns" :key="column.key" class="purchasing-coverage-col" :style="{ width: columnVisible(column) ? (coverage === 'both' ? '10%' : '20%') : '0%' }"><col style="width:12%"></colgroup>
              <thead><tr><th scope="col">Product / Outlet</th><th scope="col" class="text-right">Monday stock</th><th scope="col" class="text-right">Runway</th><th scope="col">Order by</th><th v-for="column in planningColumns" :key="column.key" scope="col" class="purchasing-coverage-cell text-right" :class="{ 'purchasing-coverage-cell-hidden': !columnVisible(column) }" :aria-hidden="!columnVisible(column)" :aria-colindex="columnVisible(column) ? (column.coverage === '10' && coverage === 'both' ? 6 : 5) : undefined"><span class="purchasing-coverage-content">{{ column.label }}</span></th><th scope="col" :aria-colindex="5 + coverageColumns.length"><span class="sr-only">Details</span></th></tr></thead>
              <tbody><tr v-for="row in overviewPriority" :key="`${row.storeId}-${row.productId}`" tabindex="0" @click="openDetails(row, $event.currentTarget)" @keydown.enter.self.prevent="openDetails(row, $event.currentTarget)" @keydown.space.self.prevent="openDetails(row, $event.currentTarget)">
                <td><strong>{{ row.productName || row.product }}</strong><span class="block text-xs text-slate-600">{{ outletName(row.store,row.storeId) }}</span></td><td class="text-right tabular-nums">{{ number(row.reviewStock) }}<span v-if="row.reviewStock != null">{{ ' ' + row.baseUnit }}</span></td><td class="text-right tabular-nums">{{ dayLabel(row.daysLeft) }}</td>
                <td><span>{{ needsOrder(row) ? readableDate(row.recommendedReorderDate) : '—' }}</span><span v-if="needsOrder(row) && row.recommendedReorderDate && row.recommendedReorderDate < data.today" class="purchasing-overdue">Overdue</span><span v-else-if="needsOrder(row) && row.recommendedReorderDate === data.today" class="purchasing-today">Today</span></td>
                <td v-for="column in planningColumns" :key="column.key" class="purchasing-coverage-cell text-right tabular-nums" :class="{ 'purchasing-coverage-cell-hidden': !columnVisible(column) }" :aria-hidden="!columnVisible(column)" :aria-colindex="columnVisible(column) ? (column.coverage === '10' && coverage === 'both' ? 6 : 5) : undefined"><span class="purchasing-coverage-content"><template v-if="row[column.key]?.orderQty > 0"><strong>{{ number(row[column.key].orderQty) }}</strong><span class="purchasing-unit">{{ row.purchasingUnit || 'Piece' }}</span></template><span v-else class="text-slate-600">{{ row[column.key] ? 'No order' : 'Unavailable' }}</span></span></td>
                <td :aria-colindex="5 + coverageColumns.length"><button type="button" class="purchasing-details-button" @click.stop="openDetails(row, $event.currentTarget)">Details <ChevronRight :size="15" aria-hidden="true" /></button></td>
              </tr></tbody>
            </table>
          </div>
          <p v-else class="mt-4 text-sm text-slate-500">No urgent products in the current planning coverage.</p>
        </section>
      </template>
      <template v-else-if="tab === 'recommendations'">
        <section class="grid grid-cols-2 gap-4 xl:grid-cols-4" aria-label="Recommendation status">
          <button v-for="group in groups" :key="group" type="button" class="purchasing-kpi text-left" :class="{ 'purchasing-kpi-selected': statusFilter === group }" :aria-pressed="statusFilter === group" @click="statusFilter = statusFilter === group ? 'all' : group">
            <span class="flex items-center justify-between gap-2"><span class="purchasing-kpi-label">{{ group }}</span><component :is="groupPresentation[group].icon" :size="19" :style="{ color: groupPresentation[group].color }" aria-hidden="true" /></span>
            <span class="purchasing-kpi-value" :style="{ color: groupPresentation[group].color }">{{ groupCounts[group] }}</span>
            <span class="purchasing-caption">{{ groupPresentation[group].caption }}</span>
          </button>
        </section>
        <section class="purchasing-filter-panel space-y-4">
          <div class="grid gap-3 sm:grid-cols-3">
            <label class="purchasing-filter-label">Search product<span class="purchasing-search"><Search :size="17" aria-hidden="true" /><input v-model="productSearch" list="purchasing-product-list" type="search" placeholder="Search or select a product"><datalist id="purchasing-product-list"><option v-for="name in productNames" :key="name" :value="name" /></datalist></span></label>
            <label class="purchasing-filter-label">Outlet<select v-model="storeFilter" aria-label="Outlet"><option value="all">All outlets</option><option v-for="store in stores" :key="store.id" :value="store.id">{{ store.name }}</option></select></label>
            <label class="purchasing-filter-label">Status<select v-model="statusFilter" aria-label="Status"><option value="all">All statuses</option><option v-for="status in groups" :key="status">{{ status }}</option></select></label>
          </div>
          <div class="flex flex-wrap items-start gap-3 text-[13px] text-slate-500">
          <details class="purchasing-more-filters">
            <summary><SlidersHorizontal :size="15" aria-hidden="true" /> More filters</summary>
            <div class="mt-3 flex flex-wrap items-end gap-3">
              <label class="purchasing-filter-label">Movement<select v-model="movementFilter"><option value="all">All movement</option><option>Fast Moving</option><option>Slow Moving</option><option>Unknown</option></select></label>
              <label class="purchasing-filter-label">Sort within status<select v-model="sortMode"><option value="urgent">Most urgent</option><option value="product">Product A–Z</option></select></label>
              <form class="flex flex-wrap items-end gap-2" @submit.prevent="applyRange">
                <label class="purchasing-filter-label">Sales from<input v-model="historyStart" type="date" :max="data.today" required></label>
                <label class="purchasing-filter-label">Sales to<input v-model="historyEnd" type="date" :max="data.today" required></label>
                <button :disabled="rangeLoading" class="purchasing-primary-button">{{ rangeLoading ? 'Updating…' : 'Apply range' }}</button>
                <button type="button" :disabled="rangeLoading" class="purchasing-secondary-button" @click="chooseRange('week')">Last 7 days</button>
                <button type="button" :disabled="rangeLoading" class="purchasing-secondary-button" @click="chooseRange('month')">Last month</button>
              </form>
            </div>
            <p class="mt-3 text-xs text-slate-500">Last 7 days ends yesterday; last month is the previous calendar month. Days without outlet sales records, holiday windows and observed zero-stock days are excluded.</p>
          </details>
            <span class="py-2">Monday: {{ data.reviewDate || 'missing' }} · Sales: {{ dateDisplay(data.historyStart) }}–{{ dateDisplay(data.historyEnd) }}<span v-if="movementFilter !== 'all'"> · {{ movementFilter }}</span><span v-if="sortMode === 'product'"> · Product A–Z</span></span>
            <button type="button" :disabled="rangeLoading" class="purchasing-secondary-button ml-auto" @click="resetFilters">Reset filters</button>
          </div>
          <p v-if="rangeError" role="alert" class="text-xs text-red-700">{{ rangeError }}</p>
          <p v-if="preferenceError" role="alert" class="text-xs text-red-700">{{ preferenceError }}</p>
        </section>
        <p v-if="storeFilter === 'birmas-nomadic' && !data.rows.some(row => row.storeId === 'birmas-nomadic')" role="status" class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">No Nomadic inventory products are available for recommendations. Check the inventory feed.</p>
        <section class="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <header class="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 p-5"><div><h2 class="purchasing-section-title">Reorder recommendations</h2><p class="mt-1 text-[13px] text-slate-500">Review urgent products first. Quantities are recommendations, not purchase orders.</p></div><div class="flex flex-wrap items-end gap-3"><fieldset class="purchasing-filter-label"><legend>Planning coverage</legend><div class="purchasing-coverage"><button v-for="item in [{value:'7',label:'7 days'},{value:'10',label:'10 days'},{value:'both',label:'Compare'}]" :key="item.value" type="button" :class="{ 'purchasing-coverage-active': coverage === item.value }" :aria-pressed="coverage === item.value" @click="coverage = item.value">{{ item.label }}</button></div></fieldset><button type="button" class="purchasing-secondary-button" @click="printSummary">Print summary</button></div></header>
          <details class="mx-5 mt-3 text-[13px]">
            <summary class="purchasing-calculation-summary">How calculations work</summary>
            <ol class="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
              <li>1. Start with Monday stock</li>
              <li>2. Forecast demand</li>
              <li>3. Apply lead time and coverage</li>
              <li>4. Apply MOQ and units</li>
              <li>5. Recommend quantity</li>
            </ol>
          </details>
          <p class="px-5 py-3 text-[13px] text-slate-500">Recommendations use Monday stock. Incoming orders are not included.</p>
          <div class="hidden overflow-x-auto md:block">
            <table class="purchasing-table purchasing-recommendations-table" :aria-colcount="8 + coverageColumns.length">
              <colgroup><col style="width: 19%"><col style="width: 7%"><col style="width: 8%"><col style="width: 10%"><col style="width: 12%"><col style="width: 7%"><col style="width: 10%"><col v-for="column in planningColumns" :key="column.key" class="purchasing-coverage-col" :style="{ width: columnVisible(column) ? (coverage === 'both' ? '9%' : '18%') : '0%' }"><col style="width: 9%"></colgroup>
              <thead><tr><th scope="col">Product / Outlet</th><th scope="col">Movement</th><th scope="col" class="text-right">Monday stock</th><th scope="col">Status</th><th scope="col">Last PO</th><th scope="col" class="text-right">Runway</th><th scope="col">Order by</th><th v-for="column in planningColumns" :key="column.key" scope="col" class="purchasing-coverage-cell text-right" :class="{ 'purchasing-coverage-cell-hidden': !columnVisible(column) }" :aria-hidden="!columnVisible(column)" :aria-colindex="columnVisible(column) ? (column.coverage === '10' && coverage === 'both' ? 9 : 8) : undefined"><span class="purchasing-coverage-content">{{ column.label }}</span></th><th scope="col" :aria-colindex="8 + coverageColumns.length"><span class="sr-only">Details</span></th></tr></thead>
              <tbody v-for="group in visibleGroups" :key="group.name">
                <tr class="purchasing-group-row"><th scope="rowgroup" :colspan="8 + coverageColumns.length" :aria-colspan="8 + coverageColumns.length">{{ group.name }} <span>· {{ groupCounts[group.name] }}</span></th></tr>
                <tr v-for="row in group.rows" :key="`${row.storeId}-${row.productId}`" class="purchasing-product-row" tabindex="0" @click="openDetails(row, $event.currentTarget)" @keydown.enter.self.prevent="openDetails(row, $event.currentTarget)" @keydown.space.self.prevent="openDetails(row, $event.currentTarget)">
                  <td><strong class="font-semibold">{{ row.productName || row.product }}</strong><span class="block text-[13px] text-slate-500">{{ outletName(row.store,row.storeId) }}</span></td>
                  <td class="text-slate-600">{{ row.movement }}</td>
                  <td class="text-right tabular-nums">{{ number(row.reviewStock) }}<span v-if="row.reviewStock != null">{{ ' ' + row.baseUnit }}</span></td>
                  <td><span class="purchasing-status" :class="badgeClass(group.name)">{{ group.name }}</span><span v-if="group.name === 'Data Issues'" class="mt-1 block text-xs font-normal text-slate-600">{{ issueReasons(row).join(' · ') }}</span></td>
                  <td><template v-if="row.lastPo"><strong class="block tabular-nums">{{ readableDate(row.lastPo.date) }}</strong><span class="block text-xs text-slate-600">{{ number(row.lastPo.quantity) }} {{ row.lastPo.unit }}</span></template><span v-else class="text-xs text-slate-600">{{ row.lastPoStatus === 'none' ? 'No PO history' : 'Unavailable' }}</span></td>
                  <td class="text-right font-semibold tabular-nums">{{ dayLabel(row.daysLeft) }}</td>
                  <td class="tabular-nums">{{ needsOrder(row) ? readableDate(row.recommendedReorderDate) : '—' }}<span v-if="needsOrder(row) && row.recommendedReorderDate && row.recommendedReorderDate < data.today" class="purchasing-overdue">Overdue</span><span v-else-if="needsOrder(row) && row.recommendedReorderDate === data.today" class="purchasing-today">Today</span></td>
                  <td v-for="column in planningColumns" :key="column.key" class="purchasing-coverage-cell text-right tabular-nums" :class="{ 'purchasing-coverage-cell-hidden': !columnVisible(column) }" :aria-hidden="!columnVisible(column)" :aria-colindex="columnVisible(column) ? (column.coverage === '10' && coverage === 'both' ? 9 : 8) : undefined"><span class="purchasing-coverage-content"><template v-if="row[column.key]?.orderQty > 0"><strong>{{ number(row[column.key].orderQty) }}</strong><span class="purchasing-unit">{{ row.purchasingUnit || 'Piece' }}</span></template><span v-else class="text-slate-600">{{ row[column.key] ? 'No order' : 'Unavailable' }}</span></span></td>
                  <td :aria-colindex="8 + coverageColumns.length"><button type="button" class="purchasing-details-button" @click.stop="openDetails(row, $event.currentTarget)">Details <ChevronRight :size="15" aria-hidden="true" /></button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-for="group in visibleGroups" :key="group.name" class="md:hidden">
            <h3 class="purchasing-mobile-group">{{ group.name }} <span>· {{ groupCounts[group.name] }}</span></h3>
            <div class="grid gap-2 p-3">
              <article v-for="row in group.rows" :key="`${row.storeId}-${row.productId}`" class="rounded-lg border border-slate-200 p-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700" tabindex="0" @click="openDetails(row, $event.currentTarget)" @keydown.enter.self.prevent="openDetails(row, $event.currentTarget)" @keydown.space.self.prevent="openDetails(row, $event.currentTarget)">
                <div class="flex items-start justify-between gap-2"><div><h4 class="font-bold">{{ row.productName || row.product }}</h4><p class="text-xs text-slate-500">{{ outletName(row.store,row.storeId) }}</p></div><span class="shrink-0 rounded-full px-2 py-1 text-xs font-bold" :class="badgeClass(group.name)">{{ group.name }}</span></div>
                <p class="mt-2 text-[13px] text-slate-600">{{ row.movement }} · Monday stock: {{ number(row.reviewStock) }}<span v-if="row.reviewStock != null">{{ ' ' + row.baseUnit }}</span></p>
                <p v-if="group.name === 'Data Issues'" class="mt-2 text-xs text-slate-600">{{ issueReasons(row).join(' · ') }}</p>
                <div class="mt-3 flex flex-wrap justify-between gap-3 text-sm"><div><span class="block text-xs text-slate-500">Last PO</span><strong v-if="row.lastPo" class="block">{{ readableDate(row.lastPo.date) }}</strong><span v-if="row.lastPo" class="block text-xs text-slate-600">{{ number(row.lastPo.quantity) }} {{ row.lastPo.unit }}</span><span v-else class="text-slate-600">{{ row.lastPoStatus === 'none' ? 'No PO history' : 'Unavailable' }}</span></div><div v-for="column in coverageColumns" :key="column.key"><span class="block text-xs text-slate-500">{{ column.label }}</span><strong v-if="row[column.key]?.orderQty > 0">{{ qtyLabel(row, row[column.key]) }}</strong><span v-else class="text-slate-600">{{ row[column.key] ? 'No order' : 'Unavailable' }}</span></div><div><span class="block text-xs text-slate-500">Runway</span><strong>{{ dayLabel(row.daysLeft) }}</strong></div><div><span class="block text-xs text-slate-500">Order by</span><strong>{{ needsOrder(row) ? readableDate(row.recommendedReorderDate) : '—' }}</strong><span v-if="needsOrder(row) && row.recommendedReorderDate && row.recommendedReorderDate < data.today" class="purchasing-overdue">Overdue</span><span v-else-if="needsOrder(row) && row.recommendedReorderDate === data.today" class="purchasing-today">Today</span></div></div>
                <button type="button" class="purchasing-details-button mt-3" @click.stop="openDetails(row, $event.currentTarget)">Details <ChevronRight :size="15" aria-hidden="true" /></button>
              </article>
            </div>
          </div>
          <p v-if="!visibleRows.length" role="status" class="p-10 text-center text-sm text-slate-500">No products match these filters. Try changing or resetting your filters.</p>
          <footer class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 p-4 text-[13px] text-slate-600"><span>{{ rows.length }} outlet/products · Page {{ page }} of {{ pages }}</span><div class="flex gap-2"><button class="purchasing-secondary-button" :disabled="page <= 1" @click="page--">Previous</button><button class="purchasing-secondary-button" :disabled="page >= pages" @click="page++">Next</button></div></footer>
        </section>
      </template>

      <template v-else-if="tab === 'holiday-analysis'">
        <section class="purchasing-filter-panel space-y-4">
          <header><h2 class="purchasing-section-title">Upcoming holiday planning</h2><p class="mt-1 text-[13px] text-slate-600">Review saved holiday demand adjustments and their forecast impact by outlet. Historical sales are shown separately below.</p></header>
          <div v-if="upcomingHolidays.length" class="grid gap-3 sm:grid-cols-2">
            <label class="purchasing-filter-label">Occasion<select v-model="selectedHolidayId"><option v-for="holiday in upcomingHolidays" :key="holiday.id" :value="String(holiday.id)">{{ holiday.name }} · {{ dateDisplay(holiday.start_date) }}</option></select></label>
            <label class="purchasing-filter-label">Outlet<select v-model="selectedHolidayStore"><option v-for="store in stores" :key="store.id" :value="store.id">{{ store.name }}</option></select></label>
          </div>
          <div v-if="adjustmentHoliday" class="purchasing-holiday-summary">
            <div><p class="purchasing-drawer-eyebrow">Selected occasion</p><h3>{{ adjustmentHoliday.name }}</h3><p class="mt-1 text-sm text-slate-600">{{ adjustmentOutlet?.name || selectedHolidayStore }}</p></div>
            <dl class="purchasing-holiday-facts">
              <div><dt>Holiday dates</dt><dd>{{ dateDisplay(adjustmentHoliday.start_date) }}{{ adjustmentHoliday.end_date !== adjustmentHoliday.start_date ? ` – ${dateDisplay(adjustmentHoliday.end_date)}` : '' }}</dd></div>
              <div><dt>Sales window</dt><dd>{{ dateDisplay(adjustmentHoliday.window_start) }} – {{ dateDisplay(adjustmentHoliday.window_end) }}</dd></div>
              <div class="purchasing-holiday-saved"><dt>Saved expected adjustment</dt><dd>{{ selectedSavedAdjustment?.adjustmentPct == null ? 'Not set' : `${number(selectedSavedAdjustment.adjustmentPct)}%` }}</dd></div>
              <div><dt>Overlap group</dt><dd>{{ selectedSavedAdjustment?.combinedGroup || 'None' }}</dd></div>
            </dl>
          </div>
          <p v-if="!upcomingHolidays.length" class="rounded-lg bg-slate-50 p-4 text-sm text-slate-600">No upcoming holiday planning records are available.</p>
        </section>
        <section v-if="adjustmentHoliday" class="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <header class="purchasing-table-heading"><div><h2 class="purchasing-section-title">Forecast impact · {{ adjustmentHoliday.name }}</h2><p class="mt-1 text-[13px] text-slate-600">Historical reference values describe the most recent comparable sales window. A projected maximum assumes the existing 7-day recommendation arrives; it is not an order or confirmed incoming stock.</p></div><p class="shrink-0 text-sm font-semibold text-slate-700">{{ adjustmentOutlet?.name || selectedHolidayStore }}</p></header>
          <p v-if="holidayForecastLoading" role="status" class="p-5 text-sm text-slate-600">Loading forecast impact…</p>
          <p v-else-if="holidayForecastError" role="alert" class="p-5 text-sm text-red-700">{{ holidayForecastError }}</p>
          <div v-else class="overflow-x-auto">
            <table class="purchasing-data-table purchasing-impact-table">
              <thead><tr><th scope="col">Product</th><th scope="col">History ref.</th><th scope="col" class="text-right">Normal demand</th><th scope="col" class="text-right">Adjusted demand</th><th scope="col" class="text-right">Max projected stock</th><th scope="col" class="text-right">Order qty</th></tr></thead>
              <tbody><tr v-for="row in holidayForecastRows" :key="row.productId">
                <th scope="row"><strong>{{ row.productName }}</strong><span v-if="row.productVariant" class="block text-xs text-slate-600">{{ row.productVariant }}</span><span v-if="row.reason" class="block text-xs text-amber-700">{{ row.reason }}</span></th>
                <td><template v-if="row.historyReference?.qty != null"><strong>{{ number(row.historyReference.qty,2) }} {{ row.baseUnit }}</strong><span class="block text-xs text-slate-600">{{ money(row.historyReference.revenue) }} · {{ dateDisplay(row.historyReference.windowStart) }}–{{ dateDisplay(row.historyReference.windowEnd) }}</span></template><span v-else class="text-slate-600">Unavailable / no comparable reference</span></td>
                <td class="text-right tabular-nums"><template v-if="row.forecastAvailable && row.normalDemand != null">{{ number(row.normalDemand,2) }}<span class="purchasing-unit">{{ row.baseUnit }} / holiday</span></template><span v-else class="text-slate-600">{{ row.forecastAvailable ? 'Unavailable' : 'Outside forecast horizon' }}</span></td>
                <td class="text-right tabular-nums"><template v-if="row.forecastAvailable && row.adjustedDemand != null">{{ number(row.adjustedDemand,2) }}<span class="purchasing-unit">{{ row.baseUnit }} / holiday</span></template><span v-else class="text-slate-600">{{ row.forecastAvailable ? 'Unavailable' : 'Outside forecast horizon' }}</span></td>
                <td class="text-right tabular-nums"><template v-if="row.maximumProjectedStock7 != null">{{ number(row.maximumProjectedStock7) }}<span class="purchasing-unit">{{ row.baseUnit }}</span></template><span v-else class="text-slate-600">Unavailable</span></td>
                <td class="text-right tabular-nums"><template v-if="row.recommendation7?.orderQty > 0"><strong>{{ number(row.recommendation7.orderQty) }}</strong><span class="purchasing-unit">{{ row.purchasingUnit || 'Piece' }}</span></template><span v-else class="text-slate-600">{{ row.recommendation7 ? 'No order' : 'Unavailable' }}</span></td>
              </tr><tr v-if="!holidayForecastRows.length"><td colspan="6" class="p-8 text-center text-slate-600">No products with sales or available references for this occasion.</td></tr></tbody>
            </table>
          </div>
          <p class="border-t border-slate-200 px-4 py-3 text-xs text-slate-600">Saved expected adjustment applies to forecast demand, not directly to the order quantity. Overlapping adjustments are only added when explicitly assigned to the same group.</p>
        </section>
        <details class="purchasing-disclosure" open>
          <summary>Historical holiday analysis</summary>
          <div class="mt-3 space-y-3"><div><p class="text-[13px] text-slate-600">Historical windows and baselines are separate from future forecast adjustments. Individual holiday totals may overlap; combined entries count each sales date once.</p><p class="mt-1 text-[13px] text-slate-600">Difference = (holiday window sales − normal baseline) ÷ normal baseline × 100. The baseline uses matching weekdays over the preceding {{ data.settings.historyWeeks }} weeks, excluding holiday windows and days without sales records.</p></div>
            <label class="purchasing-filter-label max-w-xs">Outlet<select v-model="holidayStoreFilter"><option value="all">All outlets</option><option v-for="store in stores" :key="store.id" :value="store.id">{{ store.name }}</option></select></label>
            <div class="overflow-x-auto"><table class="purchasing-data-table purchasing-history-table"><thead><tr><th scope="col">Holiday</th><th scope="col">Outlet</th><th scope="col">Holiday dates</th><th scope="col">Sales window</th><th scope="col" class="text-right">Total sales</th><th scope="col">Class</th><th scope="col" class="text-right">Normal baseline</th><th scope="col" class="text-right">Difference</th></tr></thead><tbody>
              <tr v-for="item in holidayAnalysis" :key="item.id"><th scope="row">{{ item.name }}<span v-if="item.combined" class="purchasing-tag">Combined</span></th><td>{{ storeDisplayName(item.storeId) }}</td><td>{{ dateDisplay(item.startDate) }}{{ item.endDate !== item.startDate ? ` – ${dateDisplay(item.endDate)}` : '' }}</td><td>{{ dateDisplay(item.windowStart) }} – {{ dateDisplay(item.windowEnd) }}</td><td class="text-right tabular-nums">{{ money(item.totalSales) }}</td><td>{{ item.classification }}</td><td class="text-right tabular-nums">{{ money(item.normalBaseline) }}</td><td class="text-right tabular-nums" :class="historicalDifferenceClass(item.differencePct)">{{ item.differencePct == null ? 'Unavailable' : `${Number(item.differencePct) > 0 ? '+' : ''}${number(item.differencePct,1)}%` }}</td></tr>
              <tr v-if="!holidayAnalysis.length"><td colspan="8" class="p-8 text-center text-slate-600">No holiday sales in the selected outlet scope.</td></tr>
            </tbody></table></div>
          </div>
        </details>
      </template>

      <template v-else-if="tab === 'settings'">
        <details class="purchasing-disclosure" open>
          <summary>Forecast settings</summary>
          <div class="mt-3"><p class="text-[13px] text-slate-600">Sales history excludes configured holiday windows and observed zero-stock dates. Movement classifications can be overridden per product.</p>
            <form class="purchasing-settings-form" @submit.prevent="saveSettings">
              <label>Sales history (weeks)<input v-model.number="settingsDraft.historyWeeks" type="number" min="1" max="52" step="1"></label>
              <label>Fast-moving cutoff (units/week)<input v-model.number="settingsDraft.fastMovingThreshold" type="number" min="0" max="100000" step="1"></label>
              <label>Default supplier lead time (days)<input v-model.number="settingsDraft.defaultLeadDays" type="number" min="1" max="365" step="1"></label>
              <label>Overstock threshold (days)<input v-model.number="settingsDraft.overstockDays" type="number" min="1" max="365" step="1"></label>
              <p v-if="settingsError" role="alert" class="text-sm text-red-700 sm:col-span-2 lg:col-span-4">{{ settingsError }}</p>
              <button :disabled="busy" class="purchasing-primary-button">{{ busy ? 'Saving…' : 'Save forecast settings' }}</button>
            </form>
          </div>
        </details>
        <details class="purchasing-disclosure">
          <summary>Holiday calendar and sales windows</summary>
          <div class="mt-3 space-y-4"><div><p class="text-[13px] text-slate-600">Edit holiday dates and sales windows, or add future occasions. Overlapping windows are reported as combined periods.</p>
            <form class="purchasing-settings-form purchasing-calendar-form" @submit.prevent="addHoliday">
              <label>Occasion<input v-model.trim="holidayNew.name" required maxlength="120"></label>
              <label>Start date<input v-model="holidayNew.startDate" type="date" required></label>
              <label>End date<input v-model="holidayNew.endDate" type="date" required></label>
              <label>Window start (optional)<input v-model="holidayNew.windowStart" type="date"></label>
              <label>Window end (optional)<input v-model="holidayNew.windowEnd" type="date"></label>
              <button class="purchasing-primary-button">Add holiday</button>
            </form>
            <p v-if="holidayError" role="alert" class="mt-3 text-sm text-red-700">{{ holidayError }}</p>
          </div>
          <div class="max-h-[32rem] overflow-auto"><table class="purchasing-data-table purchasing-calendar-table"><thead><tr><th scope="col">Occasion</th><th scope="col">Start</th><th scope="col">End</th><th scope="col">Window start</th><th scope="col">Window end</th><th scope="col">Actions</th></tr></thead><tbody>
            <tr v-for="holiday in data.holidays" :key="holiday.id"><th scope="row"><input v-model.trim="holidayDrafts[holiday.id].name" :aria-label="`Occasion name for ${holiday.name}`"></th><td><input v-model="holidayDrafts[holiday.id].startDate" type="date" :aria-label="`Start date for ${holiday.name}`"></td><td><input v-model="holidayDrafts[holiday.id].endDate" type="date" :aria-label="`End date for ${holiday.name}`"></td><td><input v-model="holidayDrafts[holiday.id].windowStart" type="date" :aria-label="`Sales window start for ${holiday.name}`"></td><td><input v-model="holidayDrafts[holiday.id].windowEnd" type="date" :aria-label="`Sales window end for ${holiday.name}`"></td><td class="whitespace-nowrap"><button type="button" class="purchasing-table-action" @click="saveHoliday(holiday)">Save</button><button type="button" class="purchasing-table-action purchasing-danger-action" @click="removeHoliday(holiday)">Delete</button></td></tr>
            <tr v-if="!data.holidays.length"><td colspan="6" class="p-6 text-center text-slate-600">No holidays in the calendar.</td></tr>
          </tbody></table></div></div>
        </details>
        <details class="purchasing-disclosure">
          <summary>Outlet-specific holiday forecast adjustments</summary>
          <div class="mt-3 space-y-3"><p class="text-[13px] text-slate-600">Adjustments apply only to forecast demand for the selected outlet. Give overlapping occasions the same group only when their adjustments should be added; otherwise overlaps are blocked.</p>
            <label class="purchasing-filter-label max-w-xs">Outlet for adjustments<select v-model="selectedHolidayStore"><option v-for="store in stores" :key="store.id" :value="store.id">{{ store.name }}</option></select></label>
            <div class="overflow-x-auto"><table class="purchasing-data-table purchasing-adjustment-table"><thead><tr><th scope="col">Occasion</th><th scope="col">Holiday dates</th><th scope="col">Sales window</th><th scope="col">Expected adjustment %</th><th scope="col">Combined group</th><th scope="col">Action</th></tr></thead><tbody>
              <tr v-for="holiday in upcomingHolidays" :key="holiday.id"><th scope="row">{{ holiday.name }}</th><td>{{ dateDisplay(holiday.start_date) }}{{ holiday.end_date !== holiday.start_date ? ` – ${dateDisplay(holiday.end_date)}` : '' }}</td><td>{{ dateDisplay(holiday.window_start) }} – {{ dateDisplay(holiday.window_end) }}</td><td><input v-model="holidayAdjustments[holiday.id].adjustmentPct" type="number" min="-100" max="500" step="any" :aria-label="`Expected demand adjustment for ${holiday.name}`"></td><td><input v-model.trim="holidayAdjustments[holiday.id].combinedGroup" type="text" maxlength="120" placeholder="Optional overlap group" :aria-label="`Combined group for ${holiday.name}`"></td><td><button type="button" class="purchasing-table-action" @click="saveAdjustment(holiday)">Save adjustment</button></td></tr>
              <tr v-if="!upcomingHolidays.length"><td colspan="6" class="p-6 text-center text-slate-600">Add a holiday to configure future adjustments.</td></tr>
            </tbody></table></div>
            <p v-if="holidayAdjustmentError" role="alert" class="text-sm text-red-700">{{ holidayAdjustmentError }}</p><p v-if="holidayAdjustmentMessage" role="status" class="text-sm text-green-700">{{ holidayAdjustmentMessage }}</p>
          </div>
        </details>
      </template>

      <template v-else>
        <section class="purchasing-filter-panel space-y-4">
          <header class="flex flex-wrap items-center justify-between gap-3"><div><h2 class="purchasing-section-title">Purchase history files</h2><p class="mt-1 text-[13px] text-slate-600">Historical purchase references only; this list does not track open orders, receipts, or incoming stock.</p></div><div class="flex flex-wrap gap-3"><button type="button" class="purchasing-secondary-button purchasing-danger-action" @click="confirmHistoryRemoval(null, $event.currentTarget)">Clear all purchase history</button><button type="button" class="purchasing-primary-button" @click="uploadOpen = true"><UploadCloud :size="16" aria-hidden="true" />Upload purchase history CSV</button></div></header>
          <dl class="grid grid-cols-2 gap-3 xl:grid-cols-4" aria-label="Purchase history import summary">
            <div class="purchasing-import-metric"><dt>CSV files</dt><dd>{{ number(importSummary.files) }}</dd></div>
            <div class="purchasing-import-metric"><dt>Rows saved</dt><dd>{{ number(importSummary.rows) }}</dd></div>
            <div class="purchasing-import-metric"><dt>Duplicates skipped</dt><dd>{{ number(importSummary.duplicates) }}</dd></div>
            <div class="purchasing-import-metric"><dt>Archive status</dt><dd>{{ importSummary.incomplete ? `${number(importSummary.incomplete)} incomplete` : 'Complete' }}</dd></div>
          </dl>
          <p v-if="purchaseImportError" role="alert" class="text-sm text-red-700">{{ purchaseImportError }}</p>
          <div class="overflow-x-auto"><table class="purchasing-data-table purchasing-import-table"><thead><tr><th scope="col">File</th><th scope="col">Uploaded</th><th scope="col">Uploaded by</th><th scope="col" class="text-right">Rows saved</th><th scope="col" class="text-right">Duplicates</th><th scope="col">Original CSV</th><th scope="col">Actions</th></tr></thead><tbody>
            <tr v-for="item in data.imports" :key="item.id"><th scope="row"><strong>{{ item.filename }}</strong><span class="block text-xs text-slate-600">{{ item.fileSize ? `${number(item.fileSize / 1024, 1)} KB` : 'CSV import' }}</span></th><td>{{ item.uploadedAt ? `${dateDisplay(item.uploadedAt.slice(0, 10))} ${item.uploadedAt.slice(11, 16)}` : '—' }}</td><td>{{ item.uploadedBy || '—' }}</td><td class="text-right tabular-nums">{{ number(item.rowCount) }}</td><td class="text-right tabular-nums">{{ number(item.duplicateCount) }}</td><td><template v-if="item.archived"><button type="button" class="purchasing-table-action" @click="downloadOriginal(item)">Download original <ChevronRight :size="14" aria-hidden="true" /></button><button type="button" class="purchasing-table-action mt-1" @click="downloadOriginal(item, true)">Download Excel (.xlsx) <ChevronRight :size="14" aria-hidden="true" /></button></template><span v-else class="purchasing-archive-incomplete">Archive incomplete</span></td><td><button type="button" class="purchasing-table-action purchasing-danger-action" :disabled="!item.canRemove" @click="confirmHistoryRemoval(item, $event.currentTarget)">Remove</button><span v-if="!item.canRemove" class="mt-1 block text-xs text-slate-600">Import ownership cannot be verified.</span></td></tr>
            <tr v-if="!data.imports.length"><td colspan="7" class="p-8 text-center text-slate-600">No purchase-history CSVs uploaded yet.</td></tr>
          </tbody></table></div>
        </section>
      </template>
    </template>

    <Teleport to="body">
      <section v-if="tab === 'recommendations' && !loading && !error" class="purchasing-print">
        <h1>Purchasing recommendations</h1>
        <p>As of {{ dateDisplay(data.today) }} · Monday stock {{ dateDisplay(data.reviewDate) }} · Sales {{ dateDisplay(data.historyStart) }}–{{ dateDisplay(data.historyEnd) }}</p>
        <p>Outlet: {{ storeFilter === 'all' ? 'All' : (stores.find(store => store.id === storeFilter)?.name || storeFilter) }} · Status: {{ statusFilter }} · Movement: {{ movementFilter }} · Search: {{ productSearch || 'All' }} · Coverage: {{ coverage === 'both' ? '7 and 10 days' : `${coverage} days` }} · {{ rows.length }} products</p>
        <p>System recommendations only. Monday stock is the order baseline; incoming orders are not included.</p>
        <table>
          <thead><tr><th>Product / outlet</th><th>Status</th><th>Current / Mon</th><th>Sales / day</th><th>Order by / days left</th><th v-for="column in coverageColumns" :key="column.key" class="purchasing-print-quantity">{{ column.label }}</th></tr></thead>
          <tbody>
            <tr v-for="row in rows" :key="`${row.storeId}-${row.productId}`">
              <td>{{ row.productName || row.product }}<br>{{ outletName(row.store,row.storeId) }}</td>
              <td>{{ groupFor(row) }}<span v-if="row.reason"><br>{{ row.reason }}</span></td>
              <td>{{ number(row.currentStock) }} / {{ number(row.reviewStock) }}</td>
              <td>{{ number(row.avgDaily) }}</td>
              <td>{{ readableDate(row.recommendedReorderDate) }}<span v-if="row.recommendedReorderDate && row.recommendedReorderDate < data.today" class="purchasing-overdue">Overdue</span><span v-else-if="row.recommendedReorderDate === data.today" class="purchasing-today">Today</span><br>{{ dayLabel(row.daysLeft) }}</td>
              <td v-for="column in coverageColumns" :key="column.key" class="purchasing-print-quantity"><template v-if="row[column.key]?.orderQty > 0"><strong>{{ number(row[column.key].orderQty) }}</strong><span class="purchasing-unit">{{ row.purchasingUnit || 'Piece' }}</span></template><span v-else>{{ row[column.key] ? 'No order' : 'Unavailable' }}</span></td>
            </tr>
            <tr v-if="!rows.length"><td :colspan="5 + coverageColumns.length">No products match these filters.</td></tr>
          </tbody>
        </table>
      </section>
    </Teleport>
    <Teleport to="body">
      <Transition name="purchasing-pop">
        <div v-if="selected" class="fixed inset-0 z-[210] flex justify-end bg-slate-950/50" @click.self="closeDetails" @keydown="drawerKeydown">
          <section ref="drawer" role="dialog" aria-modal="true" aria-labelledby="purchasing-detail-title" tabindex="-1" class="purchasing-drawer">
            <header class="purchasing-drawer-header">
              <div class="flex items-start justify-between gap-4"><div><p class="purchasing-drawer-eyebrow">Product details</p><h2 id="purchasing-detail-title">{{ selected.productName || selected.product }}</h2><p class="mt-1 text-sm text-slate-600">{{ selected.productVariant || selected.sku || 'No variant identifier' }} · {{ outletName(selected.store,selected.storeId) }} · {{ selected.movement }}</p></div><button data-drawer-close type="button" :disabled="productSaving" class="purchasing-drawer-close" aria-label="Close details" @click="closeDetails"><X :size="20" aria-hidden="true" /></button></div>
              <nav class="purchasing-drawer-tabs" :data-active="detailTab" aria-label="Product detail sections"><button v-for="item in [{id:'overview',label:'Overview'},{id:'forecast',label:'Forecast'},{id:'settings',label:'Settings'}]" :key="item.id" type="button" :class="{ 'purchasing-drawer-tab-active': detailTab === item.id }" :aria-current="detailTab === item.id ? 'page' : undefined" @click="detailTab = item.id">{{ item.label }}</button></nav>
            </header>
            <div class="purchasing-drawer-content">
              <p v-if="detailLoading" role="status" class="mb-4 text-sm text-slate-600">Loading product history and forecast…</p>
              <p v-if="detailError" role="alert" class="mb-4 text-sm text-red-700">{{ detailError }}</p>
              <section v-if="detailTab === 'overview'" id="detail-overview" aria-label="Product overview" class="space-y-4">
                <fieldset class="purchasing-filter-label"><legend>Planning coverage</legend><div class="purchasing-coverage"><button v-for="item in [{value:'7',label:'7 days'},{value:'10',label:'10 days'},{value:'both',label:'Compare'}]" :key="item.value" type="button" :class="{ 'purchasing-coverage-active': coverage === item.value }" :aria-pressed="coverage === item.value" @click="coverage = item.value">{{ item.label }}</button></div></fieldset>
                <div class="purchasing-drawer-card"><div class="flex flex-wrap items-center justify-between gap-2"><h3>Recommended action</h3><span class="purchasing-status" :class="badgeClass(groupFor(selected))">{{ groupFor(selected) }}</span></div>
                  <div class="mt-3 grid gap-3" :class="coverage === 'both' ? 'grid-cols-2' : 'grid-cols-1'"><div v-for="column in coverageColumns" :key="column.key" class="purchasing-action-card"><p class="text-xs font-semibold text-slate-600">{{ column.coverage }}-day coverage</p><template v-if="selected[column.key]?.orderQty > 0"><p class="purchasing-action-value">{{ number(selected[column.key].orderQty) }}</p><p class="text-xs text-slate-600">{{ selected.purchasingUnit || 'Piece' }}</p></template><p v-else class="mt-2 text-sm font-semibold text-slate-600">{{ selected[column.key] ? 'No order' : 'Unavailable' }}</p></div></div>
                  <p class="mt-3 text-sm text-slate-600">{{ selected.reason || (recommendationsFor(selected).some(entry => !entry.value) ? 'The recommendation is unavailable for this coverage; review the forecast and data.' : needsOrder(selected) ? 'Forecast demand exceeds the available Monday stock for the selected coverage.' : 'The forecast does not currently indicate a positive order quantity.') }}</p>
                  <p v-if="selected.lowData" class="mt-2 text-xs text-slate-600">Limited sales history; review the forecast before acting.</p>
                </div>
                <div><h3 class="purchasing-drawer-heading">Stock condition</h3><dl class="mt-2 grid grid-cols-2 gap-3"><div v-for="item in [{label:'Current stock',value:number(selected.currentStock) + (selected.currentStock == null ? '' : ' ' + selected.baseUnit),alert:selected.currentStock != null && Number(selected.currentStock) === 0},{label:'Monday stock',value:number(selected.reviewStock) + (selected.reviewStock == null ? '' : ' ' + selected.baseUnit),alert:selected.reviewStock != null && Number(selected.reviewStock) === 0},{label:'Stock runway',value:dayLabel(selected.daysLeft),alert:groupFor(selected) === 'Urgent'},{label:'Expected stockout',value:readableDate(selected.expectedStockoutDate)}]" :key="item.label" class="purchasing-metric"><dt>{{ item.label }}</dt><dd :class="{ 'text-red-700': item.alert }">{{ item.value }}</dd></div></dl></div>
                <div v-if="groupFor(selected) === 'Data Issues'" class="purchasing-drawer-card">
                  <h3>Data issues and suggested actions</h3>
                  <ul class="mt-2 space-y-3 text-sm"><li v-for="reason in issueReasons(selected)" :key="reason"><p class="font-medium text-slate-800">{{ reason }}</p><p class="mt-1 text-slate-600"><strong>Suggested action:</strong> {{ issueCorrection(reason) }}</p></li></ul>
                </div>
                <div class="purchasing-drawer-info-rows"><dl>
                  <div class="purchasing-drawer-info-row"><dt>Order deadline</dt><dd><strong>{{ needsOrder(selected) ? readableDate(selected.recommendedReorderDate) : '—' }}</strong><span v-if="needsOrder(selected) && selected.recommendedReorderDate && selected.recommendedReorderDate < data.today" class="purchasing-overdue">Overdue</span><span v-else-if="needsOrder(selected) && selected.recommendedReorderDate === data.today" class="purchasing-today">Today</span></dd></div>
                  <div class="purchasing-drawer-info-row"><dt>Last PO</dt><dd v-if="selected.lastPo"><strong>{{ selected.lastPo.number || 'Unavailable' }} · {{ selected.lastPo.supplier || 'Unavailable' }}</strong><span>{{ readableDate(selected.lastPo.date) }} · {{ number(selected.lastPo.quantity) }} {{ selected.lastPo.unit || '' }}</span></dd><dd v-else>{{ selected.lastPoStatus === 'none' ? 'No PO history' : 'Unavailable' }}</dd></div>
                </dl><p class="mt-1 text-xs text-slate-600">Historical reference only; this PO is not incoming stock.</p></div>
                <p class="text-xs text-slate-600">Runway and recommended quantity are based on Monday stock; current stock is shown for comparison. Incoming orders are not included.</p>
              </section>
              <section v-if="detailTab === 'forecast'" id="detail-forecast" aria-label="Product forecast" class="space-y-4">
                <div><h3 class="purchasing-drawer-heading">Forecast and stock</h3><p class="mt-1 text-xs text-slate-600">Forecast sales reduce Monday stock; incoming stock is not assumed.</p></div>
                <dl class="grid grid-cols-2 gap-3"><div class="purchasing-metric"><dt>Average daily sales</dt><dd>{{ number(selected.avgDaily, 2) }}<span v-if="selected.avgDaily != null">{{ ' ' + selected.baseUnit + ' / day' }}</span></dd></div><div class="purchasing-metric"><dt>Usable sales days</dt><dd>{{ number(selected.usableDays) }}</dd></div></dl>
                <p class="text-xs text-slate-600">Sales history: {{ readableDate(data.historyStart) }} – {{ readableDate(data.historyEnd) }}</p>
                <fieldset class="purchasing-chart-toggles"><legend>Chart series</legend><label v-for="series in [{key:'projected',label:'Projected stock'},{key:'actualSales',label:'Actual sales'},{key:'forecastSales',label:'Forecast sales'},{key:'observed',label:'Observed stock'}]" :key="series.key"><input v-model="chartSeries[series.key]" type="checkbox"> {{ series.label }}</label></fieldset>
                <p v-if="detailLoading" class="purchasing-chart-state">Loading forecast data…</p>
                <p v-else-if="detailError" class="purchasing-chart-state">Forecast unavailable because product details could not be loaded.</p>
                <p v-else-if="!hasSelectedChartSeries" class="purchasing-chart-state">Select at least one chart series.</p>
                <p v-else-if="!hasChartData" class="purchasing-chart-state">No data is available for the selected chart series.</p>
                <div v-else class="purchasing-chart"><Line :data="detailChart" :options="detailChartOptions" :plugins="[chartMarkers]" aria-label="Stock and sales forecast chart" /></div>
                <div class="purchasing-drawer-card"><h3>Holiday adjustments</h3><p v-if="!selected.holidayEvents.length" class="mt-2 text-sm text-slate-600">None applied.</p><p v-for="holiday in selected.holidayEvents" :key="holiday.id" class="mt-2 text-sm text-slate-600">{{ holiday.name }}: {{ holiday.adjustmentPct > 0 ? '+' : '' }}{{ number(holiday.adjustmentPct) }}% ({{ readableDate(holiday.start_date) }} – {{ readableDate(holiday.end_date) }})</p><p v-if="selected.holidayConflict" class="mt-2 text-sm text-red-700">Overlapping holiday adjustments need review.</p></div>
                <details class="purchasing-drawer-details"><summary>Show calculation details</summary><div v-for="entry in recommendationsFor(selected)" :key="entry.label" class="mt-2 text-sm"><strong>{{ entry.label }}</strong><p>Forecast through lead time: {{ number(entry.value?.demandDuringLead,2) }} · Coverage demand: {{ number(entry.value?.coverageDemand,2) }} · Target: {{ number(entry.value?.orderUpTo,2) }} {{ selected.baseUnit }}</p><p>MOQ: {{ selected.supplier?.moq == null ? 'not set' : number(selected.supplier.moq) + ' ' + selected.purchasingUnit }}<span v-if="!sameUnit(selected.purchasingUnit, selected.baseUnit)"> · 1 {{ selected.purchasingUnit }} = {{ number(selected.conversionQty) }} {{ selected.baseUnit }}</span></p></div></details>
              </section>
              <section v-if="detailTab === 'settings'" id="detail-settings" aria-label="Product settings" class="space-y-4">
                <div><h3 class="purchasing-drawer-heading">Product settings</h3><p class="mt-1 text-xs text-slate-600">Applies only to this product and outlet. Typed values are remembered as suggestions.</p></div>
                <fieldset :disabled="productSaving" class="space-y-4 disabled:opacity-50">
                  <div class="purchasing-drawer-card"><h3>Inventory settings</h3><p class="mt-1 text-xs text-slate-600">Minimum stock defaults to the recommendation; clear a value to return to automatic.</p><div class="purchasing-form-grid">
                    <label>Movement classification<select v-model="productEdits.movement"><option value="">Automatic ({{ selected.movement }})</option><option>Fast Moving</option><option>Slow Moving</option></select></label>
                    <label>Minimum stock · 7-day<input v-model="productEdits.minStock" list="hist-minStock" type="number" min="0"><span class="purchasing-min-stock-description">{{ minimumStockDescription(productEdits.minStock, selected.suggestedMinStock7) }}</span></label>
                    <label>Minimum stock · 10-day<input v-model="productEdits.minStock10" list="hist-minStock10" type="number" min="0"><span class="purchasing-min-stock-description">{{ minimumStockDescription(productEdits.minStock10, selected.suggestedMinStock10) }}</span></label>
                  </div></div>
                  <div class="purchasing-drawer-card"><h3>Supplier settings</h3><p class="mt-1 text-xs text-slate-600">Choose a supplier from purchase history or enter one manually. The default lead time applies when none is set.</p><div class="purchasing-form-grid">
                    <label>Supplier name<select v-model="supplierChoice"><option value="">Select supplier…</option><option v-for="name in supplierOptions" :key="name" :value="name">{{ name }}</option><option :value="MANUAL_OPTION">Enter manually…</option></select><input v-if="supplierChoice === MANUAL_OPTION" v-model.trim="supplierEdit.supplierName" list="hist-supplierName" maxlength="200" placeholder="Type supplier name"></label>
                    <label>Supplier lead time (days)<input v-model="supplierEdit.leadDays" list="hist-leadDays" type="number" min="1" max="365"></label>
                    <label>Minimum order quantity (supplier units)<input v-model="supplierEdit.moq" list="hist-moq" type="number" min="0" step="any"></label>
                  </div></div>
                  <div class="purchasing-drawer-card"><h3>Purchasing units</h3><p class="mt-1 text-xs text-slate-600">Verify the conversion against the supplier's packaging. MOQ is a minimum, not a pack size.</p><div class="purchasing-form-grid">
                    <label>Purchasing unit<select v-model="supplierEdit.purchasingUnit"><option value="">Select unit…</option><option v-if="supplierEdit.purchasingUnit && !purchasingUnitOptions.includes(supplierEdit.purchasingUnit)" :value="supplierEdit.purchasingUnit" disabled>Current: {{ supplierEdit.purchasingUnit }} (not in list)</option><option v-for="unit in purchasingUnitOptions" :key="unit" :value="unit">{{ unit }}</option></select></label>
                    <label>Base unit<select v-model="supplierEdit.baseUnit" aria-label="Base unit"><option value="">Select base unit…</option><option v-if="supplierEdit.baseUnit && !baseUnitOptions.includes(supplierEdit.baseUnit)" :value="supplierEdit.baseUnit" disabled>Current: {{ supplierEdit.baseUnit }} (not in list)</option><option v-for="unit in baseUnitOptions" :key="unit" :value="unit">{{ unit }}</option></select></label>
                    <label>Base units per purchasing unit<input v-model="supplierEdit.conversionQty" list="hist-conversionQty" type="number" min="0.0001" step="any"></label>
                  </div>
                    <p v-if="supplierEdit.purchasingUnit && supplierEdit.baseUnit && supplierEdit.conversionQty !== '' && Number(supplierEdit.conversionQty) > 0" class="mt-3 text-sm font-semibold text-slate-700">1 {{ supplierEdit.purchasingUnit }} = {{ number(supplierEdit.conversionQty, 4) }} {{ supplierEdit.baseUnit }}</p>
                    <p v-if="!sameUnit(supplierEdit.purchasingUnit, supplierEdit.baseUnit) && supplierEdit.purchasingUnit && supplierEdit.baseUnit && Number(supplierEdit.conversionQty) === 1" class="mt-2 text-xs text-amber-700">Please verify that one purchasing unit contains one base unit.</p>
                    <p v-if="selected.unitIssue" role="alert" class="mt-2 text-xs text-red-700">{{ selected.unitIssue }} Set the conversion to 1 after checking the units.</p><button v-if="sameUnit(supplierEdit.purchasingUnit, supplierEdit.baseUnit) && Number(supplierEdit.conversionQty) !== 1" type="button" class="purchasing-secondary-button mt-2" @click="supplierEdit.conversionQty = 1">Use conversion 1</button>
                    <details v-if="selected.historyUnitReviews?.length" class="purchasing-drawer-details mt-3"><summary>{{ selected.historyUnitReviews.length }} historical unit conversion(s) to review</summary><p class="mt-1">Identical units have a conversion other than 1. Historical records remain unchanged; verify against the original purchase files.</p><ul class="mt-2 max-h-40 overflow-auto"><li v-for="(record, index) in selected.historyUnitReviews" :key="index">{{ record.purchaseDate }} · {{ record.purchaseNumber }} · {{ record.branch }} · 1 {{ record.purchasingUnit }} = {{ record.conversionQty }} {{ record.baseUnit }}</li></ul></details>
                  </div>
                  <datalist v-for="field in ['minStock','minStock10','supplierName','leadDays','moq','conversionQty']" :id="`hist-${field}`" :key="field"><option v-for="value in suggestionsFor(field)" :key="value" :value="value" /></datalist>
                </fieldset>
              </section>
            </div>
            <footer v-if="detailTab === 'settings'" class="purchasing-drawer-footer"><div><p v-if="productError" role="alert" class="text-xs text-red-700">{{ productError }}</p><p v-if="productMessage" role="status" class="text-xs text-green-700">{{ productMessage }}</p></div><button data-drawer-save :disabled="productSaving" class="purchasing-primary-button" @click="saveProductDetails">{{ productSaving ? 'Saving…' : 'Save product details' }}</button></footer>
          </section>
        </div>
      </Transition>
    </Teleport>
    <Teleport to="body">
      <div v-if="removalItem" class="purchasing-removal-overlay" @click.self="closeHistoryRemoval" @keydown="historyRemovalKeydown">
        <section ref="removalDialog" role="dialog" aria-modal="true" aria-labelledby="purchase-removal-title" aria-describedby="purchase-removal-description" class="purchasing-removal-dialog">
          <h2 id="purchase-removal-title" class="purchasing-section-title">{{ clearingHistory ? 'Clear all purchase history?' : 'Remove purchase history?' }}</h2>
          <p v-if="clearingHistory" id="purchase-removal-description" class="mt-3 text-sm text-slate-700">All imported purchase records, CSV archives and duplicate tracking will be deleted. Overlapping records may be removed and CSVs may need to be reuploaded. Saved product and supplier settings, stock and sales are kept.</p>
          <p v-else id="purchase-removal-description" class="mt-3 text-sm text-slate-700"><strong>{{ removalItem.filename }}</strong> · {{ number(removalItem.rowCount) }} imported rows. The original CSV and its identifiable records will be deleted. Overlapping records may be removed and CSVs may need to be reuploaded. Saved settings are kept.</p>
          <label v-if="clearingHistory" class="mt-3 block text-sm font-medium text-slate-700">Type DELETE to confirm<input v-model="removalConfirmation" data-removal-focus class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" autocomplete="off"></label>
          <p v-if="removalError" role="alert" class="mt-3 text-sm text-red-700">{{ removalError }}</p>
          <p v-if="removalBusy" role="status" class="mt-3 text-sm text-slate-600">Removing purchase history…</p>
          <div class="mt-5 flex justify-end gap-3"><button :data-removal-focus="clearingHistory ? undefined : ''" type="button" class="purchasing-secondary-button" :disabled="removalBusy" @click="closeHistoryRemoval">Cancel</button><button type="button" class="purchasing-removal-confirm" :disabled="removalBusy || (clearingHistory && removalConfirmation !== 'DELETE')" @click="removeHistory">{{ clearingHistory ? 'Clear all' : 'Remove' }}</button></div>
        </section>
      </div>
    </Teleport>
    <PurchasingHistoryUpload :is-open="uploadOpen" @close="uploadOpen = false" @imported="purchaseImported" />
  </div>
</template>

<style scoped>
.purchasing-page{background:#f5f7fa;color:#0f172a}
.purchasing-page :is(input,select,textarea){border-color:#e2e8f0}
.purchasing-page :is(.border,.border-t,.border-b):not([class*="border-slate-"]):not([class*="border-red-"]):not([class*="border-amber-"]):not([class*="border-teal-"]):not([class*="border-transparent"]){border-color:#e2e8f0}
.purchasing-title{font-size:28px;font-weight:700;line-height:1.2;letter-spacing:-.02em}
.purchasing-section-title{font-size:18px;font-weight:600;line-height:1.4}
.purchasing-kpi{min-width:0;border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:18px;transition:border-color .15s,box-shadow .15s}
.purchasing-kpi:hover{border-color:#94a3b8}
.purchasing-kpi-selected{border-color:#007c78;box-shadow:0 0 0 2px #007c78;background:#f0fdfa}
.purchasing-kpi-label{font-size:14px;font-weight:600;line-height:20px}
.purchasing-kpi-value{display:block;margin-top:12px;font-size:32px;font-weight:700;line-height:36px;font-variant-numeric:tabular-nums}
.purchasing-caption{display:block;margin-top:4px;color:#64748b;font-size:13px;line-height:18px}
.purchasing-filter-panel{min-width:0;border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:20px}
.purchasing-filter-label{display:block;min-width:0;color:#475569;font-size:13px;font-weight:500;line-height:18px}
.purchasing-filter-label :is(input,select){display:block;width:100%;height:40px;margin-top:6px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;padding:0 12px;color:#0f172a;font-size:14px;font-weight:400}
.purchasing-search{position:relative;display:block}
.purchasing-search svg{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:#64748b;pointer-events:none}
.purchasing-search input{padding-left:36px}
.purchasing-coverage{position:relative;display:flex;width:max-content;height:40px;margin-top:6px;padding:3px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc}
.purchasing-coverage::before{position:absolute;top:3px;bottom:3px;left:3px;width:calc((100% - 6px)/3);border-radius:6px;background:#007c78;content:'';transition:transform 280ms ease-out}
.purchasing-coverage:has(button:nth-child(2).purchasing-coverage-active)::before{transform:translateX(100%)}
.purchasing-coverage:has(button:nth-child(3).purchasing-coverage-active)::before{transform:translateX(200%)}
.purchasing-coverage button{position:relative;flex:0 0 70px;min-width:70px;padding:0 8px;border-radius:6px;color:#475569;font-size:13px;font-weight:600;transition:color 280ms ease-out}
.purchasing-coverage .purchasing-coverage-active{color:white}
.purchasing-secondary-button,.purchasing-primary-button{display:inline-flex;min-height:40px;align-items:center;justify-content:center;gap:4px;border:1px solid #e2e8f0;border-radius:8px;background:white;padding:0 12px;color:#334155;font-size:13px;font-weight:600}
.purchasing-secondary-button:hover,.purchasing-details-button:hover{background:#f8fafc}
.purchasing-primary-button{border-color:#007c78;background:#007c78;color:white}
.purchasing-secondary-button:disabled,.purchasing-primary-button:disabled{opacity:.45}
.purchasing-more-filters summary{display:inline-flex;min-height:36px;cursor:pointer;align-items:center;gap:6px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;padding:0 12px;color:#475569;font-size:13px;font-weight:600;list-style:none}
.purchasing-more-filters summary::-webkit-details-marker{display:none}
.purchasing-calculation-summary{display:inline-flex;min-height:32px;align-items:center;cursor:pointer;border-radius:6px;padding:0 8px;color:#007c78;font-size:13px;font-weight:600}
.purchasing-calculation-summary:hover{background:#f8fafc}
.purchasing-disclosure{border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:16px 20px}
.purchasing-disclosure>summary{display:flex;min-height:28px;cursor:pointer;align-items:center;color:#0f172a;font-size:16px;font-weight:600;list-style:none}
.purchasing-disclosure>summary::-webkit-details-marker{display:none}
.purchasing-disclosure>summary::before{margin-right:10px;color:#007c78;content:'+';font-size:18px;font-weight:500;line-height:1}
.purchasing-disclosure[open]>summary::before{content:'−'}
.purchasing-settings-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:16px}
.purchasing-settings-form label{min-width:0;color:#475569;font-size:13px;font-weight:500;line-height:18px}
.purchasing-settings-form :is(input,select){display:block;width:100%;height:40px;margin-top:6px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;padding:0 10px;color:#0f172a;font-size:14px}
.purchasing-calendar-form{grid-template-columns:repeat(2,minmax(0,1fr));border-radius:8px;background:#f8fafc;padding:12px}
.purchasing-settings-form .purchasing-primary-button{justify-self:start}
.purchasing-holiday-summary{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);align-items:center;gap:20px;border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:18px}
.purchasing-holiday-summary h3{margin-top:4px;font-size:18px;font-weight:600}
.purchasing-holiday-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.purchasing-holiday-facts dt{color:#64748b;font-size:12px}
.purchasing-holiday-facts dd{margin-top:3px;color:#0f172a;font-size:14px;font-weight:600}
.purchasing-table-heading{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px;border-bottom:1px solid #e2e8f0;padding:18px 20px}
.purchasing-data-table{width:100%;border-collapse:collapse;text-align:left;font-size:13px;line-height:19px}
.purchasing-data-table :is(th,td){border-bottom:1px solid #e2e8f0;padding:11px 12px;vertical-align:top}
.purchasing-data-table thead th{position:sticky;top:0;z-index:1;background:#f8fafc;color:#475569;font-size:12px;font-weight:600;line-height:18px;white-space:nowrap}
.purchasing-data-table tbody th{color:#0f172a;font-weight:600}
.purchasing-data-table tbody tr:hover{background:#f8fafc}
.purchasing-impact-table{min-width:1020px}
.purchasing-history-table{min-width:1000px}
.purchasing-calendar-table{min-width:940px}
.purchasing-adjustment-table{min-width:920px}
.purchasing-import-table{min-width:780px}
.purchasing-data-table :is(input,select){height:36px;border:1px solid #e2e8f0;border-radius:7px;background:#fff;padding:0 8px;color:#0f172a;font-size:13px}
.purchasing-calendar-table input[type="text"]{min-width:160px}
.purchasing-calendar-table input[type="date"]{min-width:132px}
.purchasing-adjustment-table input[type="number"]{width:120px}
.purchasing-adjustment-table input[type="text"]{width:180px}
.purchasing-table-action{display:inline-flex;min-height:32px;align-items:center;gap:3px;border-radius:6px;padding:0 8px;color:#007c78;font-size:13px;font-weight:600}
.purchasing-table-action:hover{background:#f0fdfa}
.purchasing-danger-action{color:#b91c1c}
.purchasing-danger-action:disabled{color:#94a3b8;cursor:not-allowed}
.purchasing-removal-overlay{position:fixed;inset:0;z-index:210;display:flex;align-items:center;justify-content:center;background:#0f172a99;padding:16px}
.purchasing-removal-dialog{width:100%;max-width:480px;border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:20px;box-shadow:0 24px 48px #0f172a33}
.purchasing-removal-confirm{min-height:40px;border-radius:8px;background:#b91c1c;padding:0 16px;color:#fff;font-size:13px;font-weight:600}
.purchasing-removal-confirm:disabled{opacity:.5}
.purchasing-archive-incomplete{color:#b45309;font-size:12px;font-weight:600}
.purchasing-tag{display:inline-block;margin-left:6px;border-radius:9999px;background:#f1f5f9;padding:2px 7px;color:#475569;font-size:11px;font-weight:600}
.purchasing-import-metric{min-width:0;border:1px solid #e2e8f0;border-radius:10px;background:#fff;padding:14px 16px}
.purchasing-import-metric dt{color:#64748b;font-size:12px;font-weight:500}
.purchasing-import-metric dd{margin-top:4px;color:#0f172a;font-size:20px;font-weight:700;line-height:26px;font-variant-numeric:tabular-nums}
.purchasing-health-layout{display:flex;align-items:center;gap:24px}
.purchasing-donut{width:148px;height:148px;flex:none}
.purchasing-donut-total{fill:#0f172a;font-size:23px;font-weight:700}
.purchasing-donut-caption{fill:#475569;font-size:10px}
.purchasing-health-legend{display:grid;flex:1;gap:10px;color:#334155;font-size:13px}
.purchasing-outlets-table,.purchasing-priority-table{width:100%;border-collapse:collapse;text-align:left;font-size:14px;line-height:20px}
.purchasing-outlets-table{min-width:530px;font-size:13px}
.purchasing-priority-table{min-width:760px;table-layout:fixed}
.purchasing-filter-panel .overflow-x-auto{contain:paint}
.purchasing-outlets-table :is(th,td),.purchasing-priority-table :is(th,td){padding:10px 8px}
.purchasing-outlets-table thead th,.purchasing-priority-table thead th{background:#f8fafc;color:#475569;font-size:12px;font-weight:600;line-height:18px}
.purchasing-outlets-table thead th:not(:first-child),.purchasing-outlets-table td{text-align:right}
.purchasing-outlets-table tbody tr,.purchasing-priority-table tbody tr{border-top:1px solid #e2e8f0}
.purchasing-outlets-table tbody th{width:30%;font-weight:500}
.purchasing-outlets-table td{font-variant-numeric:tabular-nums}
.purchasing-outlet-button{border-radius:4px;color:#007c78;font-weight:600;text-align:left}
.purchasing-outlet-button:hover{text-decoration:underline}
.purchasing-priority-table tbody tr{cursor:pointer}
.purchasing-priority-table tbody tr:hover{background:#f8fafc}
.purchasing-priority-table tbody td:first-child{width:30%}
.purchasing-coverage-col{transition:width 280ms ease-out}
.purchasing-coverage-cell{overflow:hidden;transition:padding 280ms ease-out}
.purchasing-coverage-content{display:block;min-width:0;white-space:nowrap;transition:opacity 280ms ease-out,transform 280ms ease-out,visibility 0s}
.purchasing-coverage-cell-hidden{padding-left:0!important;padding-right:0!important}
.purchasing-coverage-cell-hidden .purchasing-coverage-content{opacity:0;transform:translateX(8px);visibility:hidden;transition:opacity 280ms ease-out,transform 280ms ease-out,visibility 0s 280ms}
.purchasing-unit,.purchasing-overdue,.purchasing-today{display:block;font-size:12px;line-height:16px}
.purchasing-unit,.purchasing-today{color:#475569;font-weight:400}
.purchasing-overdue{color:#b91c1c;font-weight:600}
.purchasing-table{width:100%;min-width:1050px;table-layout:fixed;border-collapse:collapse;text-align:left;font-size:14px;line-height:20px}
.purchasing-recommendations-table{min-width:1280px}
.purchasing-table thead th{position:sticky;top:0;z-index:1;background:#f8fafc;color:#64748b;font-size:12px;font-weight:600;line-height:18px}
.purchasing-table :is(th,td){padding:12px}
.purchasing-group-row th,.purchasing-mobile-group{border-top:1px solid #e2e8f0;background:#f8fafc;color:#334155;font-size:13px;font-weight:600}
.purchasing-group-row span,.purchasing-mobile-group span{color:#64748b;font-weight:400}
.purchasing-product-row{height:64px;border-top:1px solid #e2e8f0;cursor:pointer}
.purchasing-product-row:hover{background:#f8fafc}
.purchasing-product-row td{overflow-wrap:anywhere}
.purchasing-status{display:inline-block;border-radius:9999px;padding:4px 8px;font-size:12px;font-weight:600;line-height:18px;white-space:nowrap}
.purchasing-details-button{display:inline-flex;align-items:center;gap:2px;border-radius:6px;padding:6px;color:#007c78;font-size:13px;font-weight:600}
.purchasing-mobile-group{padding:10px 16px}
.purchasing-drawer{display:flex;width:100%;max-width:680px;height:100%;flex-direction:column;background:#fff;color:#0f172a;box-shadow:0 20px 40px #0f172a33}
.purchasing-drawer-header{flex:none;border-bottom:1px solid #e2e8f0;padding:24px 24px 0;background:#fff}
.purchasing-drawer-eyebrow{color:#64748b;font-size:12px;font-weight:600}
.purchasing-drawer-header h2{margin-top:4px;font-size:20px;font-weight:700;line-height:1.3}
.purchasing-drawer-close{display:grid;width:36px;height:36px;flex:none;place-items:center;border:1px solid #e2e8f0;border-radius:8px;color:#475569}
.purchasing-drawer-close:hover{background:#f8fafc}
.purchasing-drawer-close:disabled{opacity:.5}
.purchasing-drawer-tabs{position:relative;display:flex;margin-top:16px}
.purchasing-drawer-tabs::after{position:absolute;bottom:0;left:0;width:33.333%;height:2px;background:#007c78;content:'';transition:transform 280ms ease-out}
.purchasing-drawer-tabs[data-active="forecast"]::after{transform:translateX(100%)}
.purchasing-drawer-tabs[data-active="settings"]::after{transform:translateX(200%)}
.purchasing-drawer-tabs button{flex:1;padding:12px 4px;color:#64748b;font-size:14px;font-weight:600;transition:color 280ms ease-out}
.purchasing-drawer-tabs .purchasing-drawer-tab-active{color:#007c78}
.purchasing-drawer-content{min-height:0;flex:1;overflow-y:auto;padding:20px 24px}
.purchasing-drawer-footer{display:flex;flex:none;align-items:center;justify-content:space-between;gap:12px;border-top:1px solid #e2e8f0;background:#fff;padding:12px 24px}
.purchasing-drawer-card{border:1px solid #e2e8f0;border-radius:12px;background:#fff;padding:16px}
.purchasing-drawer-card h3,.purchasing-drawer-heading{font-size:16px;font-weight:600;line-height:24px}
.purchasing-drawer-info-rows dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.purchasing-drawer-info-row{display:flex;min-width:0;align-items:flex-start;justify-content:space-between;gap:12px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;padding:10px 12px}
.purchasing-drawer-info-row dt{flex:none;color:#64748b;font-size:12px;font-weight:600}
.purchasing-drawer-info-row dd{min-width:0;color:#0f172a;font-size:13px;font-variant-numeric:tabular-nums;text-align:right}
.purchasing-drawer-info-row dd strong,.purchasing-drawer-info-row dd span{display:block;overflow-wrap:anywhere}
.purchasing-drawer-info-row dd span{margin-top:2px;color:#64748b;font-size:12px}
.purchasing-min-stock-description{display:block;margin-top:5px;color:#64748b;font-size:12px;font-weight:400;line-height:16px}
.purchasing-action-card,.purchasing-metric{min-width:0;border-radius:8px;background:#f8fafc;padding:12px}
.purchasing-action-value{margin-top:4px;color:#007c78;font-size:28px;font-weight:700;line-height:34px;font-variant-numeric:tabular-nums}
.purchasing-metric dt{color:#64748b;font-size:12px;line-height:18px}
.purchasing-metric dd{margin-top:4px;font-size:15px;font-weight:600;line-height:22px;font-variant-numeric:tabular-nums}
.purchasing-chart-toggles{display:flex;flex-wrap:wrap;gap:8px 14px;color:#334155;font-size:13px}
.purchasing-chart-toggles legend{margin-bottom:8px;color:#475569;font-size:12px;font-weight:600}
.purchasing-chart-toggles input{accent-color:#007c78}
.purchasing-chart{position:relative;height:300px;min-width:0;border:1px solid #e2e8f0;border-radius:10px;padding:8px}
.purchasing-chart-state{border:1px dashed #cbd5e1;border-radius:10px;padding:24px;color:#475569;text-align:center;font-size:13px}
.purchasing-drawer-details{border-radius:8px;background:#f8fafc;padding:12px;color:#475569;font-size:13px}
.purchasing-drawer-details summary{cursor:pointer;color:#007c78;font-weight:600}
.purchasing-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}
.purchasing-form-grid label{min-width:0;color:#475569;font-size:13px;font-weight:600;line-height:18px}
.purchasing-form-grid :is(input,select){display:block;width:100%;height:40px;margin-top:6px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;padding:0 10px;color:#0f172a;font-size:14px;font-weight:400}
.purchasing-drawer :is(button,input,select,summary):focus-visible{outline:2px solid #007c78;outline-offset:2px}
.purchasing-pop-enter-active,.purchasing-pop-leave-active{transition:opacity 280ms ease-out}
.purchasing-pop-enter-from,.purchasing-pop-leave-to{opacity:0}
.purchasing-pop-enter-from > section,.purchasing-pop-leave-to > section{transform:translateX(100%)}
.purchasing-pop-enter-active > section,.purchasing-pop-leave-active > section{transition:transform 280ms ease-out}
@media (max-width:400px){.purchasing-health-layout{gap:12px}.purchasing-donut{width:120px;height:120px}}
@media (max-width:640px){.purchasing-holiday-summary{grid-template-columns:1fr}.purchasing-holiday-facts{gap:10px}.purchasing-disclosure{padding:14px}.purchasing-calendar-form{grid-template-columns:1fr}}
@media (min-width:768px){.purchasing-settings-form{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1280px){.purchasing-settings-form{grid-template-columns:repeat(4,minmax(0,1fr))}.purchasing-calendar-form{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:520px){.purchasing-drawer-info-rows dl{grid-template-columns:1fr}}
@media (max-width:380px){.purchasing-form-grid{grid-template-columns:1fr}.purchasing-drawer-header{padding:18px 16px 0}.purchasing-drawer-content{padding:16px}.purchasing-drawer-footer{padding:12px 16px}}
@media (prefers-reduced-motion:reduce){.purchasing-coverage::before,.purchasing-coverage button,.purchasing-coverage-col,.purchasing-coverage-cell,.purchasing-coverage-content,.purchasing-drawer-tabs::after,.purchasing-drawer-tabs button,.purchasing-pop-enter-active,.purchasing-pop-leave-active,.purchasing-pop-enter-active > section,.purchasing-pop-leave-active > section{transition:none!important}}
</style>

<style>
.purchasing-print { display: none; }
@media print {
  body:has(.purchasing-print) > :not(.purchasing-print) { display: none !important; }
  body > .purchasing-print { display: block; color: #000; font: 10px sans-serif; }
  .purchasing-print h1 { font-size: 18px; font-weight: bold; margin-bottom: 8px; }
  .purchasing-print p { margin: 4px 0; }
  .purchasing-print table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  .purchasing-print th, .purchasing-print td { border: 1px solid #777; padding: 5px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
  .purchasing-print .purchasing-print-quantity { text-align: right; font-variant-numeric: tabular-nums; }
  .purchasing-print thead { display: table-header-group; }
  .purchasing-print tr { break-inside: avoid; }
}
</style>
