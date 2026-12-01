import { canAccessPurchasing } from './src/utils/purchasingAccess.js';
import { clearPurchaseHistory, removePurchaseHistoryImport } from './purchasingStore.js';

export function purchaseHistoryRemovalHandler(getDb) {
  return (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    try {
      if (!removePurchaseHistoryImport(getDb(), req.params.id)) return res.status(404).json({ success: false, error: 'Purchase history import not found.' });
      res.json({ success: true });
    } catch (err) { res.status(409).json({ success: false, error: err.message }); }
  };
}

export function purchaseHistoryClearHandler(getDb) {
  return (req, res) => {
    if (!canAccessPurchasing(req.authUser?.userId)) return res.status(403).json({ success: false, error: 'Access denied.' });
    if (req.body?.confirmation !== 'DELETE') return res.status(400).json({ success: false, error: 'Type DELETE to confirm.' });
    try {
      clearPurchaseHistory(getDb());
      res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  };
}
