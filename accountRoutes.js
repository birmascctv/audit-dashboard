import {
  DEVELOPER_ID, listManagedUsers, createManagedUser, updateManagedRole,
  resetManagedPassword, changeOwnCredentials, developerNotifications,
} from './accountManagement.js';

export function registerAccountRoutes(app, getDb) {
  const attempts = new Map();
  function guard(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('origin');
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (parsed.host !== req.get('host') || parsed.protocol !== `${req.protocol}:`) return res.status(403).json({ success: false, error: 'Invalid request origin.' });
      } catch { return res.status(403).json({ success: false, error: 'Invalid request origin.' }); }
    }
    if (req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ success: false, error: 'Invalid request origin.' });
    if (req.method !== 'GET' && !req.is('application/json')) return res.status(415).json({ success: false, error: 'JSON is required.' });
    if (req.method !== 'GET' && !/\/notifications\/\d+\/read$/.test(req.path)) {
      const now = Date.now();
      for (const [key, record] of attempts) if (record.until <= now) attempts.delete(key);
      const keys = [`ip:${req.ip}`, `user:${req.authUser.userId}`];
      if (keys.some((key) => (attempts.get(key)?.count || 0) >= 15)) return res.status(429).json({ success: false, error: 'Too many account changes. Try again later.' });
      for (const key of keys) {
        const record = attempts.get(key) || { count: 0, until: now + 15 * 60 * 1000 };
        record.count++;
        attempts.set(key, record);
      }
    }
    next();
  }
  const developer = (req, res, next) => req.authUser.userId === DEVELOPER_ID
    ? next() : res.status(403).json({ success: false, error: 'Access denied.' });
  const handle = (fn) => (req, res) => {
    try { res.json({ success: true, ...fn(req) }); }
    catch (error) { res.status(error.status || 500).json({ success: false, error: error.status ? error.message : 'Account operation failed.' }); }
  };
  app.use('/api/account', guard);
  app.patch('/api/account/credentials', handle((req) => {
    changeOwnCredentials(getDb(), req.authUser.userId, req.body || {});
    return {};
  }));
  app.get('/api/account/users', developer, handle(() => ({ users: listManagedUsers(getDb()) })));
  app.post('/api/account/users', developer, handle((req) => ({ id: createManagedUser(getDb(), req.body || {}) })));
  app.patch('/api/account/users/:id/role', developer, handle((req) => {
    updateManagedRole(getDb(), req.params.id, req.body?.role);
    return {};
  }));
  app.post('/api/account/users/:id/password', developer, handle((req) => {
    resetManagedPassword(getDb(), req.authUser.userId, req.params.id, req.body || {});
    return {};
  }));
  app.get('/api/account/notifications', developer, handle(() => {
    const database = getDb();
    return {
      notifications: developerNotifications(database),
      unreadCount: database.prepare('SELECT COUNT(*) AS count FROM account_notifications WHERE read_at IS NULL').get().count,
    };
  }));
  app.post('/api/account/notifications/:id/read', developer, handle((req) => {
    getDb().prepare('UPDATE account_notifications SET read_at=COALESCE(read_at,?) WHERE id=?')
      .run(new Date().toISOString(), req.params.id);
    return {};
  }));
}
