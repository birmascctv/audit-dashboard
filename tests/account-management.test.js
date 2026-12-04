import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { hashPassword, verifyPassword } from '../db.js';
import {
  initializeAccountManagement, createManagedUser, updateManagedRole, changeOwnCredentials,
  resetManagedPassword, listManagedUsers, developerNotifications, ownsUsername, migrateDeveloper,
} from '../accountManagement.js';
import { registerAccountRoutes } from '../accountRoutes.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, name TEXT, role TEXT, store_id TEXT);
    CREATE TABLE auth_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT, role TEXT, expires_at TEXT);`);
  const insert = db.prepare('INSERT INTO users (id,username,password,name,role) VALUES (?,?,?,?,?)');
  insert.run('user-bertha', 'bertha', hashPassword('existing developer password'), 'Bertha', 'owner');
  insert.run('other', 'mia', hashPassword('existing other password'), 'Mia', 'admin');
  initializeAccountManagement(db);
  return db;
}

test('migration preserves identities, other credentials, historical ownership and invalidates developer sessions', () => {
  const db = fixture();
  try {
    db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('dev-token', 'user-bertha', 'owner', '2099');
    db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('other-token', 'other', 'admin', '2099');
    const before = db.prepare('SELECT * FROM users WHERE id=?').get('other');
    migrateDeveloper(db, 'new developer password');
    const dev = db.prepare('SELECT * FROM users WHERE id=?').get('user-bertha');
    assert.equal(dev.username, 'developer');
    assert.equal(dev.name, 'Bertha');
    assert.equal(dev.role, 'owner');
    assert.ok(verifyPassword('new developer password', dev.password));
    assert.deepEqual(db.prepare('SELECT * FROM users WHERE id=?').get('other'), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?').get('user-bertha').n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?').get('other').n, 1);
    initializeAccountManagement(db);
    assert.ok(ownsUsername(db, 'user-bertha', 'bertha'));
    assert.ok(ownsUsername(db, 'user-bertha', 'developer'));
    assert.equal(ownsUsername(db, 'user-bertha', 'BERTHA'), false);
    assert.throws(() => createManagedUser(db, { username: 'bertha', password: 'a secure password', confirmPassword: 'a secure password', role: 'admin' }), /reserved/);
    assert.equal(listManagedUsers(db).some((u) => 'password' in u), false);
  } finally { db.close(); }
});

test('developer migration rejects username conflicts without changing credentials or sessions', () => {
  const db = fixture();
  try {
    createManagedUser(db, { username: 'developer', password: 'a secure password', confirmPassword: 'a secure password', role: 'admin' });
    db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('dev-token', 'user-bertha', 'owner', '2099');
    assert.throws(() => migrateDeveloper(db, 'new developer password'), /use/);
    const user = db.prepare('SELECT * FROM users WHERE id=?').get('user-bertha');
    assert.equal(user.username, 'bertha');
    assert.ok(verifyPassword('existing developer password', user.password));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?').get('user-bertha').n, 1);
  } finally { db.close(); }
});

test('real authentication storage retains other credentials across migration and restart', { skip: process.getuid?.() !== 0 }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'account-auth-test-'));
  const env = { ...process.env, DATA_DIR: dir };
  const passwordFile = path.join(dir, 'password');
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { getDb, hashPassword, createAuthSession } from './db.js';
      const db = getDb();
      const insert = db.prepare('INSERT INTO users (id,username,password,name,role) VALUES (?,?,?,?,?)');
      insert.run('user-bertha', 'bertha', hashPassword('existing developer password'), 'Bertha', 'owner');
      insert.run('other', 'mia', hashPassword('existing other password'), 'Mia', 'admin');
      createAuthSession({id:'user-bertha',role:'owner'});
    `], { env, stdio: 'pipe' });
    writeFileSync(passwordFile, 'new developer password', { mode: 0o600 });
    execFileSync(process.execPath, ['scripts/migrate-developer.js', path.join(dir, 'birmas_audit.sqlite'), passwordFile], { env, stdio: 'pipe' });
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { getDb, getUserByUsername, verifyPassword, createAuthSession, getAuthSession } from './db.js';
      const db = getDb();
      const developer = getUserByUsername('developer');
      assert.equal(getUserByUsername('bertha'), undefined);
      assert.equal(developer.id, 'user-bertha');
      assert.ok(verifyPassword('new developer password', developer.password));
      const other = getUserByUsername('mia');
      assert.ok(verifyPassword('existing other password', other.password));
      const token = createAuthSession(other);
      assert.equal(getAuthSession(token).userId, 'other');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id='user-bertha'").get().n, 0);
    `], { env, stdio: 'pipe' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('credential changes verify password, preserve aliases, invalidate sessions and create notifications', () => {
  const db = fixture();
  try {
    db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('t', 'other', 'admin', '2099');
    assert.throws(() => changeOwnCredentials(db, 'other', { type: 'username', currentPassword: 'wrong', username: 'maria' }), /incorrect/);
    assert.throws(() => changeOwnCredentials(db, 'other', { type: 'username', currentPassword: 'existing other password', username: 'BERTHA' }), /use/);
    changeOwnCredentials(db, 'other', { type: 'username', currentPassword: 'existing other password', username: 'maria' });
    assert.ok(ownsUsername(db, 'other', 'mia'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?').get('other').n, 0);
    assert.equal(developerNotifications(db)[0].previousUsername, 'mia');
    assert.equal(developerNotifications(db)[0].newUsername, 'maria');
    assert.throws(() => changeOwnCredentials(db, 'other', { type: 'password', currentPassword: 'existing other password', password: 'new secure password', confirmPassword: 'bad' }), /confirmation/);
    changeOwnCredentials(db, 'other', { type: 'password', currentPassword: 'existing other password', password: 'new secure password', confirmPassword: 'new secure password' });
    assert.ok(verifyPassword('new secure password', db.prepare('SELECT password FROM users WHERE id=?').get('other').password));
    assert.equal(developerNotifications(db).length, 2);
    assert.ok(!JSON.stringify(developerNotifications(db)).includes('new secure password'));
  } finally { db.close(); }
});

test('role protection, password reset and transactional rollback', () => {
  const db = fixture();
  try {
    const id = createManagedUser(db, { username: 'newuser', password: 'a secure password', confirmPassword: 'a secure password', role: 'auditor' });
    assert.throws(() => updateManagedRole(db, 'user-bertha', 'admin'), /cannot be changed/);
    db.prepare('INSERT INTO auth_sessions VALUES (?,?,?,?)').run('t', id, 'auditor', '2099');
    updateManagedRole(db, id, 'admin');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?').get(id).n, 0);
    resetManagedPassword(db, 'user-bertha', id, { password: 'a newer password', confirmPassword: 'a newer password' });
    assert.ok(verifyPassword('a newer password', db.prepare('SELECT password FROM users WHERE id=?').get(id).password));
    db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON account_notifications BEGIN SELECT RAISE(ABORT, 'reject'); END");
    assert.throws(() => changeOwnCredentials(db, id, { type: 'username', currentPassword: 'a newer password', username: 'another' }));
    assert.equal(db.prepare('SELECT username FROM users WHERE id=?').get(id).username, 'newuser');
    assert.equal(ownsUsername(db, id, 'another'), false);
  } finally { db.close(); }
});

test('account routes enforce developer identity, origin, JSON and rate limits', async () => {
  const db = fixture();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.authUser = { userId: req.get('x-user') || 'other' }; next(); });
  registerAccountRoutes(app, () => db);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/account/users`)).status, 403);
    const users = await fetch(`${base}/api/account/users`, { headers: { 'x-user': 'user-bertha' } });
    assert.equal(users.status, 200);
    assert.equal(JSON.stringify(await users.json()).includes('scrypt$'), false);
    changeOwnCredentials(db, 'other', { type: 'username', currentPassword: 'existing other password', username: 'maria' });
    const notice = developerNotifications(db)[0];
    assert.equal((await fetch(`${base}/api/account/notifications/${notice.id}/read`, {
      method: 'POST', headers: { 'x-user': 'user-bertha', 'content-type': 'application/json' }, body: '{}',
    })).status, 200);
    assert.ok(developerNotifications(db)[0].readAt);
    assert.equal((await fetch(`${base}/api/account/credentials`, { method: 'PATCH', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/api/account/credentials`, { method: 'PATCH', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 400);
    assert.equal((await fetch(`${base}/api/account/credentials`, { method: 'PATCH', body: 'x' })).status, 415);
    for (let i = 0; i < 14; i++) {
      assert.equal((await fetch(`${base}/api/account/credentials`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400);
    }
    assert.equal((await fetch(`${base}/api/account/credentials`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 429);
  } finally { await new Promise((resolve) => server.close(resolve)); db.close(); }
});
