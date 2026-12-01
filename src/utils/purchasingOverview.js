import { isReorderStockEligible } from './purchasingPreferences.js';
import { recommendationGroup, recommendationStatuses } from './reorderDecision.js';

export function purchasingOverview(rows, coverage, today) {
  const counts = Object.fromEntries(recommendationStatuses.map((status) => [status, 0]));
  const outlets = new Map();
  const priority = [];
  let total = 0;
  for (const row of rows) {
    if (!isReorderStockEligible(row)) continue;
    const status = recommendationGroup(row, coverage, today);
    counts[status]++;
    total++;
    if (!outlets.has(row.storeId)) outlets.set(row.storeId, {
      id: row.storeId, name: row.store, total: 0,
      counts: Object.fromEntries(recommendationStatuses.map((group) => [group, 0])),
    });
    const outlet = outlets.get(row.storeId);
    outlet.counts[status]++;
    outlet.total++;
    if (status === 'Urgent') priority.push(row);
  }
  priority.sort((a, b) => {
    const urgency = (row) => row.recommendedReorderDate && row.recommendedReorderDate <= today ? 0 : row.daysLeft == null ? 2 : 1;
    return urgency(a) - urgency(b) ||
      (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) ||
      (a.recommendedReorderDate || '9999-12-31').localeCompare(b.recommendedReorderDate || '9999-12-31') ||
      (a.productName || a.product || '').localeCompare(b.productName || b.product || '', undefined, { sensitivity: 'base' }) ||
      a.store.localeCompare(b.store);
  });
  return { total, counts, outlets: [...outlets.values()].sort((a, b) => a.name.localeCompare(b.name)), priority };
}
