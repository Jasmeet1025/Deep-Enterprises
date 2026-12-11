// Runs against a separate database that is deleted afterwards. It never touches real data.
process.env.MONGODB_DB = 'deep_enterprises_test';

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

const { ensureIndexes, handle } = await import('../src/app.js');
const { hashPassword } = await import('../src/auth.js');
const { closeDb, getDb } = await import('../src/db.js');

const PASSWORD = 'test-password-only';
const DATE = '2026-12-01';
let db;
let server;
let base;
let cookie = '';
let site;

async function call(method, path, body, { auth = true } = {}) {
  const res = await fetch(`${base}/api/${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { cookie } : {}) },
    body: body && JSON.stringify(body),
  });
  const json = /json/.test(res.headers.get('content-type') ?? '');
  return { status: res.status, headers: res.headers, data: json ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

async function ok(method, path, body) {
  const res = await call(method, path, body);
  assert.equal(res.status, 200, `${method} ${path}: ${JSON.stringify(res.data)}`);
  return res.data;
}

const data = (date = DATE) => ok('GET', `data?site=${site._id}&date=${date}`);
const summary = async () => (await data()).summary;
const stock = async (date = DATE) => Object.fromEntries((await data(date)).items.map((i) => [i.name, i.qty]));
const bill = (over = {}) => ({
  siteId: site._id, date: DATE, vendor: 'Shop', category: 'Material',
  items: [{ name: 'Welding Rod', unit: 'Nos', qty: 4, rate: 25, stock: 'consumable' }, { name: 'Petrol', qty: 1, rate: 100, stock: '' }],
  payments: [{ person: 'Asha', amount: 150 }], ...over,
});

before(async () => {
  db = await getDb();
  assert.equal(db.databaseName, 'deep_enterprises_test');
  await db.dropDatabase();
  await ensureIndexes(db);
  await db.collection('users').insertOne({ username: 'tester', name: 'Tester', passwordHash: await hashPassword(PASSWORD) });
  server = createServer(handle).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await call('POST', 'login', { username: 'Tester', password: PASSWORD });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  cookie = res.headers.get('set-cookie').split(';')[0];
  site = await ok('POST', 'sites', { name: 'Test Site', kind: 'own' });
});

after(async () => {
  server?.close();
  if (db?.databaseName === 'deep_enterprises_test') await db.dropDatabase();
  await closeDb();
});

test('everything except login needs a login', async () => {
  for (const [method, path] of [
    ['GET', `data?site=${site._id}&date=${DATE}`], ['POST', `bills?fresh=1&site=${site._id}&date=${DATE}`], ['GET', `report?site=${site._id}&date=${DATE}`],
    ['GET', `bills-report?site=${site._id}`], ['GET', `bills-report?bill=${site._id}`], ['GET', `photos/${site._id}`], ['DELETE', `sites/${site._id}`], ['POST', 'bills'], ['POST', 'movements'],
    ['POST', 'repayments'], ['POST', 'match'], ['POST', 'password'],
  ]) {
    assert.equal((await call(method, path, method === 'POST' ? {} : undefined, { auth: false })).status, 401, `${method} ${path}`);
  }
  assert.equal((await call('POST', 'login', { username: 'tester', password: 'wrong' })).status, 401);
  assert.equal((await call('POST', 'login', { username: { $ne: null }, password: 'wrong' })).status, 401);
});

test('bills keep stock correct when edited and deleted', async () => {
  const saved = await ok('POST', 'bills', bill());
  assert.equal(saved.total, 200);
  assert.deepEqual(await stock(), { 'Welding Rod': 4 });

  const edited = bill();
  edited.items[0].qty = 6;
  await ok('PUT', `bills/${saved._id}`, edited);
  assert.deepEqual(await stock(), { 'Welding Rod': 6 });

  await ok('DELETE', `bills/${saved._id}`);
  assert.deepEqual(await stock(), { 'Welding Rod': 0 });
});

test('rejects payments above the total and invalid input', async () => {
  assert.equal((await call('POST', 'bills', bill({ payments: [{ person: 'Asha', amount: 201 }] }))).status, 400);
  assert.equal((await call('POST', 'bills', bill({ items: [] }))).status, 400);
  assert.equal((await call('POST', 'bills', bill({ date: '2026-02-31' }))).status, 400);
  assert.equal((await call('GET', 'data?date[$ne]=1')).status, 400);
});

test('paybacks reduce what is owed but not profit', async () => {
  const saved = await ok('POST', 'bills', bill());
  await ok('POST', 'income', { siteId: site._id, date: DATE, from: 'Client', amount: 1000 });
  const before = await summary();
  assert.deepEqual(before.people, [{ name: 'Asha', paid: 150, repaid: 0, owed: 150 }]);
  assert.equal(before.profit, 800);
  assert.equal(before.incomplete[0].missing, 50);

  const payback = await ok('POST', 'repayments', { siteId: site._id, date: DATE, person: ' asha ', amount: 100 });
  const then = await summary();
  assert.deepEqual(then.people, [{ name: 'Asha', paid: 150, repaid: 100, owed: 50 }]);
  assert.deepEqual([then.spent, then.profit, then.cash], [200, 800, 900]);

  await ok('PUT', `repayments/${payback._id}`, { siteId: site._id, date: DATE, person: 'Asha', amount: 150 });
  assert.equal((await summary()).people[0].owed, 0);
  await ok('DELETE', `repayments/${payback._id}`);
  await ok('DELETE', `bills/${saved._id}`);
});

test('a pasted list updates stock once, remembers wording, and corrects later balances', async () => {
  const cement = await ok('POST', 'items', { siteId: site._id, name: 'Cement bag', type: 'consumable', unit: 'Bag', opening: 20, date: DATE });
  const [line] = await ok('POST', 'match', { siteId: site._id, text: 'cement bg grey - 3', dir: 'out' });
  assert.equal(line.itemId, null);

  const body = { siteId: site._id, date: '2026-12-02', batchId: 'batch-1', lines: [{ itemId: cement._id, dir: 'out', qty: 3, writtenAs: 'cement bg grey' }] };
  assert.equal((await ok('POST', 'movements', body)).saved, 1);
  assert.equal((await ok('POST', 'movements', body)).repeated, true);
  assert.equal((await stock())['Cement bag'], 20);
  assert.equal((await stock('2026-12-02'))['Cement bag'], 17);
  assert.equal((await ok('POST', 'match', { siteId: site._id, text: 'Cement bg grey - 3', dir: 'out' }))[0].itemId, cement._id);

  const { movements } = await data('2026-12-02');
  await ok('PUT', `movements/${movements[0]._id}`, { date: '2026-12-02', dir: 'out', qty: 5 });
  assert.equal((await stock('2026-12-05'))['Cement bag'], 15);

  assert.equal((await call('DELETE', `items/${cement._id}`)).status, 409);
  await ok('DELETE', `items/${cement._id}?force=1`);
  assert.equal('Cement bag' in (await stock('2026-12-05')), false);
});

test('photos need a login and the report is a PDF', async () => {
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const saved = await ok('POST', 'bills', bill({ photo: { type: 'image/png', data: pixel } }));
  assert.equal((await call('GET', `photos/${saved.photoId}`)).headers.get('content-type'), 'image/png');
  assert.equal((await call('GET', `photos/${saved.photoId}`, undefined, { auth: false })).status, 401);
  assert.equal((await call('POST', 'bills', bill({ photo: { type: 'image/svg+xml', data: pixel } }))).status, 400);

  const pdf = await call('GET', `report?site=${site._id}&date=${DATE}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-');
  await ok('DELETE', `bills/${saved._id}`);
  assert.equal((await call('GET', `photos/${saved.photoId}`)).status, 404);
});

// A picture of random dots, which cannot be compressed, to make a realistically large file.
function noisePng(size) {
  const chunk = (type, body) => {
    const head = Buffer.concat([Buffer.from(type), body]);
    const out = Buffer.alloc(head.length + 8);
    out.writeUInt32BE(body.length, 0);
    head.copy(out, 4);
    out.writeUInt32BE(crc32(head), head.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: size }, () => Buffer.concat([Buffer.from([0]), randomBytes(size * 3)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

test('bills PDF: all, by date and single, with large and damaged photos', async () => {
  const pages = (pdf) => pdf.data.toString('latin1').match(/\/Type \/Page\b/g).length;
  const photo = { type: 'image/png', data: noisePng(850).toString('base64') };
  const ids = [];
  for (const over of [
    { photo, vendor: 'सीमेंट शॉप' }, { photo, date: '2026-12-03' }, { photo, date: '2026-12-04' },
    { photo: { type: 'image/jpeg', data: Buffer.from('not a picture').toString('base64') }, date: '2026-12-05' },
  ]) ids.push((await ok('POST', 'bills', bill(over)))._id);

  const all = await call('GET', `bills-report?site=${site._id}`);
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('content-disposition'), 'attachment; filename="Bills-Test-Site.pdf"');
  assert.ok(all.data.length > 4.5 * 1024 * 1024, `only ${all.data.length} bytes`);
  assert.ok(all.data.subarray(-10).toString().includes('%%EOF'));
  assert.equal(pages(all), 5);

  assert.equal(pages(await call('GET', `bills-report?site=${site._id}&from=2026-12-03&to=2026-12-04`)), 3);
  assert.equal(pages(await call('GET', `bills-report?bill=${ids[0]}`)), 1);
  assert.equal((await call('GET', `bills-report?site=${site._id}&from=2027-01-01`)).status, 400);
  assert.equal((await call('GET', `bills-report?site=${site._id}&from=2026-12-04&to=2026-12-01`)).status, 400);
  assert.equal((await call('GET', `bills-report?bill=${site._id}`)).status, 404);
  for (const _id of ids) await ok('DELETE', `bills/${_id}`);
});

test('a save returns the same data as a fresh load, and a repeated save adds nothing', async () => {
  const view = `fresh=1&site=${site._id}&date=${DATE}`;
  const body = bill({ requestId: 'press-1' });
  const first = await ok('POST', `bills?${view}`, body);
  assert.deepEqual(first.data, await data());
  assert.equal(first.data.bills.length, 1);
  const second = await ok('POST', `bills?${view}`, body);
  assert.equal(second.result._id, first.result._id);
  assert.equal(second.data.bills.length, 1);
  const together = await Promise.all([1, 2, 3].map(() => call('POST', 'income', { siteId: site._id, date: DATE, amount: 7, requestId: 'press-2' })));
  assert.ok(together.every((r) => [200, 409].includes(r.status)));
  const entries = (await data()).income.filter((i) => i.amount === 7);
  assert.equal(entries.length, 1);
  await ok('DELETE', `income/${entries[0]._id}`);
  const after = await ok('DELETE', `bills/${first.result._id}?${view}`);
  assert.equal(after.data.bills.length, 0);
  assert.equal((await call('POST', `login?${view}`, { username: 'tester', password: 'wrong' })).status, 401);
  assert.equal((await ok('POST', `login?${view}`, { username: 'tester', password: PASSWORD })).data.user.username, 'tester');
});

test('works with the request format Vercel uses', async () => {
  // Vercel parses the body first, and vercel.json passes the path as ?__path=
  const vercel = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    url.searchParams.set('__path', url.pathname.replace('/api/', ''));
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    Object.defineProperty(req, 'body', { get: () => body });
    req.url = `/api/index${url.search}`;
    return handle(req, res);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => vercel.once('listening', resolve));
  const local = base;
  base = `http://127.0.0.1:${vercel.address().port}`;
  try {
    const entry = await ok('POST', 'income', { siteId: site._id, date: DATE, from: 'Client', amount: 5 });
    assert.ok((await data()).income.some((i) => i._id === entry._id));
    await ok('DELETE', `income/${entry._id}`);
  } finally {
    base = local;
    vercel.close();
  }
});

test('a site with data cannot be deleted, and password changes work', async () => {
  assert.equal((await call('DELETE', `sites/${site._id}`)).status, 400);
  assert.equal((await call('POST', 'password', { current: 'wrong', next: 'another-password' })).status, 400);
  await ok('POST', 'password', { current: PASSWORD, next: 'another-password' });
  assert.equal((await call('POST', 'login', { username: 'tester', password: PASSWORD })).status, 401);
});
