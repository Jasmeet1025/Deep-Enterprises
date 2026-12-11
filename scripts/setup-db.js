// Creates the database indexes. Safe to run again: npm.cmd run db:setup
import { ensureIndexes } from '../src/app.js';
import { closeDb, getDb } from '../src/db.js';

try {
  const db = await getDb();
  await ensureIndexes(db);
  console.log(`Database "${db.databaseName}" is ready`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await closeDb();
}
