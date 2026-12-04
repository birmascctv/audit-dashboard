import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeAccountManagement, migrateDeveloper } from '../accountManagement.js';

const [databasePath, passwordPath] = process.argv.slice(2);
if (!databasePath || !passwordPath || !path.isAbsolute(databasePath) || !path.isAbsolute(passwordPath)) {
  throw new Error('Provide absolute database and password-file paths.');
}
if (!fs.statSync(databasePath).isFile()) throw new Error('Database file is required.');
const fd = fs.openSync(passwordPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
let password;
try {
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) || stat.size > 1024) throw new Error('Password file must be root-owned and inaccessible to group and others.');
  password = fs.readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
} finally {
  fs.closeSync(fd);
}
const database = new DatabaseSync(databasePath, { open: true });
try {
  database.exec('PRAGMA busy_timeout = 5000');
  initializeAccountManagement(database);
  migrateDeveloper(database, password);
  console.log('Developer account updated; existing sessions invalidated.');
} finally {
  database.close();
}
