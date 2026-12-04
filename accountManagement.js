import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword } from './db.js';

export const DEVELOPER_ID = 'user-bertha';
export const ACCOUNT_ROLES = ['owner', 'superadmin', 'admin', 'auditor'];

export function initializeAccountManagement(db) {
  const columns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  if (!columns.includes('credential_changed_at')) db.exec('ALTER TABLE users ADD COLUMN credential_changed_at TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS account_notifications (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    change_type TEXT NOT NULL, previous_username TEXT, new_username TEXT,
    created_at TEXT NOT NULL, read_at TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS account_username_history (
    username TEXT PRIMARY KEY COLLATE NOCASE, user_id TEXT NOT NULL
  )`);
  const add = db.prepare('INSERT OR IGNORE INTO account_username_history (username, user_id) VALUES (?, ?)');
  for (const user of db.prepare('SELECT id, username FROM users').all()) {
    add.run(user.username, user.id);
    if (!ownsUsername(db, user.id, user.username)) throw new Error('Ambiguous account username history.');
  }
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function usernameValue(value) {
  if (typeof value !== 'string') fail('Username is required.');
  const name = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,49}$/.test(name)) fail('Username must be 3–50 characters: letters, numbers, dots, underscores or hyphens.');
  return name;
}

function passwordValue(value, confirmation) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 128 || value !== value.trim()) {
    fail('Password must be 12–128 characters without leading or trailing spaces.');
  }
  if (value !== confirmation) fail('Password confirmation does not match.');
  return value;
}

function roleValue(role) {
  if (!ACCOUNT_ROLES.includes(role)) fail('Select a supported role.');
  return role;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function userById(db, id) {
  const user = db.prepare('SELECT id, username, password, role FROM users WHERE id = ?').get(id);
  if (!user) fail('User not found.', 404);
  return user;
}

function ensureUnique(db, username, id = '') {
  if (db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE AND id <> ?').get(username, id)) {
    fail('Username is already in use.', 409);
  }
  const prior = db.prepare('SELECT user_id FROM account_username_history WHERE username = ? COLLATE NOCASE').get(username);
  if (prior && prior.user_id !== id) fail('Username is reserved for an existing account.', 409);
}

export function ownsUsername(db, id, username) {
  return !!db.prepare('SELECT 1 FROM account_username_history WHERE username = ? COLLATE BINARY AND user_id = ?').get(username, id);
}

function invalidate(db, id) {
  db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
}

function notify(db, userId, actorId, type, previous, next, now) {
  db.prepare('INSERT INTO account_notifications (user_id,actor_id,change_type,previous_username,new_username,created_at) VALUES (?,?,?,?,?,?)')
    .run(userId, actorId, type, previous ?? null, next ?? null, now);
}

export function listManagedUsers(db) {
  return db.prepare('SELECT id,username,role,store_id AS storeId,credential_changed_at AS credentialChangedAt FROM users ORDER BY username COLLATE NOCASE').all();
}

export function createManagedUser(db, input) {
  const username = usernameValue(input.username);
  const password = passwordValue(input.password, input.confirmPassword);
  const role = roleValue(input.role);
  const hash = hashPassword(password);
  return transaction(db, () => {
    ensureUnique(db, username);
    const id = randomUUID();
    db.prepare('INSERT INTO users (id,username,password,name,role,credential_changed_at) VALUES (?,?,?,?,?,?)')
      .run(id, username, hash, username, role, new Date().toISOString());
    db.prepare('INSERT INTO account_username_history (username,user_id) VALUES (?,?)').run(username, id);
    return id;
  });
}

export function updateManagedRole(db, id, role) {
  roleValue(role);
  return transaction(db, () => {
    const user = userById(db, id);
    if (id === DEVELOPER_ID && role !== user.role) fail('Developer access cannot be changed.');
    if (role !== user.role) {
      db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id);
      invalidate(db, id);
    }
  });
}

export function resetManagedPassword(db, actorId, id, input) {
  const hash = hashPassword(passwordValue(input.password, input.confirmPassword));
  return transaction(db, () => {
    const user = userById(db, id);
    const now = new Date().toISOString();
    db.prepare('UPDATE users SET password=?, credential_changed_at=? WHERE id=?').run(hash, now, id);
    notify(db, id, actorId, 'password_reset', user.username, user.username, now);
    invalidate(db, id);
  });
}

export function changeOwnCredentials(db, id, input) {
  if (!['username', 'password'].includes(input.type)) fail('Invalid change type.');
  const current = userById(db, id);
  if (typeof input.currentPassword !== 'string' || !verifyPassword(input.currentPassword, current.password)) fail('Current password is incorrect.', 403);
  const username = input.type === 'username' ? usernameValue(input.username) : current.username;
  const hash = input.type === 'password' ? hashPassword(passwordValue(input.password, input.confirmPassword)) : current.password;
  if (input.type === 'username' && username === current.username) fail('Enter a different username.');
  return transaction(db, () => {
    const latest = userById(db, id);
    if (latest.password !== current.password || latest.username !== current.username) fail('Account changed; please sign in again.', 409);
    ensureUnique(db, username, id);
    const now = new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO account_username_history (username,user_id) VALUES (?,?)').run(username, id);
    db.prepare('UPDATE users SET username=?,password=?,credential_changed_at=? WHERE id=?').run(username, hash, now, id);
    notify(db, id, id, input.type, current.username, username, now);
    invalidate(db, id);
  });
}

export function migrateDeveloper(db, password) {
  const hash = hashPassword(passwordValue(password, password));
  return transaction(db, () => {
    const user = userById(db, DEVELOPER_ID);
    if (user.username !== 'bertha') fail('Expected the original developer account.');
    ensureUnique(db, 'developer', DEVELOPER_ID);
    const now = new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO account_username_history (username,user_id) VALUES (?,?)').run('developer', DEVELOPER_ID);
    db.prepare('UPDATE users SET username=?,password=?,credential_changed_at=? WHERE id=?').run('developer', hash, now, DEVELOPER_ID);
    notify(db, DEVELOPER_ID, DEVELOPER_ID, 'username', user.username, 'developer', now);
    invalidate(db, DEVELOPER_ID);
  });
}

export function developerNotifications(db) {
  return db.prepare('SELECT id,user_id AS userId,actor_id AS actorId,change_type AS changeType,previous_username AS previousUsername,new_username AS newUsername,created_at AS createdAt,read_at AS readAt FROM account_notifications ORDER BY id DESC LIMIT 100').all();
}
