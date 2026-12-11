// Adds a login, or resets the password of an existing one: npm.cmd run user:add
import { createInterface } from 'node:readline/promises';
import { ensureIndexes } from '../src/app.js';
import { checkNewPassword, cleanUsername, hashPassword } from '../src/auth.js';
import { closeDb, getDb } from '../src/db.js';

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  const username = cleanUsername(await rl.question('Username: '));
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new Error('Use 3 to 40 letters, numbers, dots or dashes');
  const name = (await rl.question('Full name: ')).trim() || username;
  const password = checkNewPassword(await rl.question('Password (10+ characters, shown as you type): '));

  const db = await getDb();
  await ensureIndexes(db);
  const passwordHash = await hashPassword(password);
  const result = await db.collection('users').updateOne(
    { username }, { $set: { name, passwordHash }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  if (!result.upsertedCount) {
    const user = await db.collection('users').findOne({ username });
    await db.collection('sessions').deleteMany({ userId: user._id });
  }
  console.log(result.upsertedCount ? `Created login "${username}"` : `Updated login "${username}"`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  rl.close();
  await closeDb();
}
