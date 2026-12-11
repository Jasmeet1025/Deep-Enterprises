import { Binary } from 'mongodb';
import { changePassword, currentUser, login, logout } from './auth.js';
import { getDb } from './db.js';
import { HttpError, bad, day, id, list, money, number, oneOf, quantity, readJson, sendJson, text } from './http.js';
import { inventoryReport, writeBillsReport } from './pdf.js';
import { itemKey, matchList } from './stock.js';

const TYPES = ['consumable', 'asset'];
const PHOTO_TYPES = ['image/jpeg', 'image/png']; // the only kinds the PDF can show

// Run by "npm run db:setup", not on every request, because it is slow.
export function ensureIndexes(db) {
  const onePerRequest = { unique: true, partialFilterExpression: { requestId: { $type: 'string' } } };
  return Promise.all([
    db.collection('bills').createIndex({ requestId: 1 }, onePerRequest),
    db.collection('income').createIndex({ requestId: 1 }, onePerRequest),
    db.collection('repayments').createIndex({ requestId: 1 }, onePerRequest),
    db.collection('users').createIndex({ username: 1 }, { unique: true }),
    db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('loginFailures').createIndex({ at: 1 }, { expireAfterSeconds: 3600 }),
    db.collection('loginFailures').createIndex({ key: 1 }),
    db.collection('sites').createIndex({ key: 1 }, { unique: true }),
    db.collection('bills').createIndex({ siteId: 1, date: -1 }),
    db.collection('income').createIndex({ siteId: 1, date: -1 }),
    db.collection('repayments').createIndex({ siteId: 1, date: -1 }),
    db.collection('items').createIndex({ siteId: 1, key: 1 }, { unique: true }),
    db.collection('movements').createIndex({ siteId: 1, date: 1 }),
    db.collection('movements').createIndex({ itemId: 1 }),
    db.collection('movements').createIndex({ billId: 1 }),
    db.collection('movements').createIndex({ batchId: 1 }),
  ]);
}

// A form sends the same requestId each time Save is pressed. If the first reply was
// lost on a weak connection, the second press finds the saved entry instead of adding another.
const requestIdOf = (b) => text(b.requestId, 'Request', { max: 64 }) || null;
const alreadySaved = (db, collection, b) => {
  const requestId = requestIdOf(b);
  return requestId ? db.collection(collection).findOne({ requestId }) : null;
};

const inTransaction = (db, work) => db.client.withSession((session) => session.withTransaction(() => work(session)));

async function mustFind(db, collection, _id, label) {
  const doc = await db.collection(collection).findOne({ _id });
  if (!doc) throw new HttpError(404, `${label} not found`);
  return doc;
}

const siteFrom = (db, value) => mustFind(db, 'sites', id(value, 'Site'), 'Site');

// ---- Sites ----

const readSite = (b) => {
  const name = text(b.name, 'Site name', { required: true, max: 80 });
  const key = itemKey(name);
  if (!key) throw bad('Site name needs at least one letter or number');
  return { name, key, kind: oneOf(b.kind, ['own', 'tracked'], 'Site type') };
};

async function deleteSite(db, _id) {
  for (const c of ['bills', 'income', 'repayments', 'items', 'movements']) {
    if (await db.collection(c).findOne({ siteId: _id }, { projection: { _id: 1 } })) {
      throw bad('This site still has bills, income, paybacks or inventory. Delete those first.');
    }
  }
  await db.collection('sites').deleteOne({ _id });
}

// ---- Bills ----

function readBill(b) {
  const items = list(b.items, 'Items').map((i) => {
    const qty = number(i?.qty, 'Quantity', { above: true });
    const rate = number(i?.rate, 'Rate');
    const name = text(i.name, 'Item name', { required: true });
    const stock = oneOf(i.stock ?? '', ['', ...TYPES], 'Inventory type');
    if (stock && !itemKey(name)) throw bad('Item name needs at least one letter or number');
    return { name, unit: text(i.unit, 'Unit', { max: 30 }), qty, rate, amount: money(qty * rate), stock };
  });
  if (!items.length) throw bad('Add at least one item');
  const payments = list(b.payments ?? [], 'Payments', 20).map((p) => ({
    person: cleanPerson(p?.person),
    amount: money(number(p.amount, 'Amount paid', { above: true })),
  }));
  const total = money(items.reduce((sum, i) => sum + i.amount, 0));
  if (money(payments.reduce((sum, p) => sum + p.amount, 0)) > total) throw bad('Payments add up to more than the bill total');
  return {
    date: day(b.date),
    ref: text(b.ref, 'Reference', { max: 60 }),
    vendor: text(b.vendor, 'Shop'),
    category: text(b.category, 'Category', { max: 60 }) || 'Other',
    noBill: Boolean(b.noBill),
    notes: text(b.notes, 'Notes', { max: 1000 }),
    items, payments, total,
  };
}

function readPhoto(photo) {
  oneOf(photo?.type, PHOTO_TYPES, 'Photo type');
  if (typeof photo.data !== 'string') throw bad('Photo is not valid');
  const data = Buffer.from(photo.data, 'base64');
  if (!data.length || data.length > 3 * 1024 * 1024) throw bad('Photo must be smaller than 3 MB');
  return { contentType: photo.type, data: new Binary(data) };
}

// Items marked for inventory on a bill become stock-in entries tied to that bill,
// so editing or deleting the bill keeps the stock correct.
async function syncBillStock(db, session, bill) {
  await db.collection('movements').deleteMany({ billId: bill._id }, { session });
  for (const line of bill.items.filter((i) => i.stock)) {
    const key = itemKey(line.name);
    let item = await db.collection('items').findOne({ siteId: bill.siteId, $or: [{ key }, { aliases: key }] }, { session });
    if (!item) {
      item = { siteId: bill.siteId, name: line.name, key, type: line.stock, unit: line.unit, minQty: 0, aliases: [], createdAt: new Date() };
      await db.collection('items').insertOne(item, { session });
    }
    await db.collection('movements').insertOne({
      siteId: bill.siteId, itemId: item._id, date: bill.date, dir: 'in', qty: quantity(line.qty), kind: 'bill',
      billId: bill._id, batchId: null, person: '', note: bill.vendor ? `Bought: ${bill.vendor}` : 'Bought', createdAt: new Date(),
    }, { session });
  }
}

export async function saveBill(db, body, user, existing) {
  const site = await siteFrom(db, body.siteId);
  const fields = { ...readBill(body), siteId: site._id };
  const photo = body.photo ? readPhoto(body.photo) : null;
  return inTransaction(db, async (session) => {
    let photoId = existing?.photoId ?? null;
    if (photoId && (photo || body.removePhoto)) {
      await db.collection('photos').deleteOne({ _id: photoId }, { session });
      photoId = null;
    }
    if (photo) photoId = (await db.collection('photos').insertOne({ ...photo }, { session })).insertedId;

    const bill = { ...fields, photoId, updatedAt: new Date(), updatedBy: user.username };
    if (existing) {
      bill._id = existing._id;
      await db.collection('bills').updateOne({ _id: bill._id }, { $set: bill }, { session });
    } else {
      bill.createdAt = new Date();
      bill.requestId = requestIdOf(body);
      await db.collection('bills').insertOne(bill, { session });
    }
    await syncBillStock(db, session, bill);
    return bill;
  });
}

const deleteBill = (db, bill) => inTransaction(db, async (session) => {
  await db.collection('movements').deleteMany({ billId: bill._id }, { session });
  if (bill.photoId) await db.collection('photos').deleteOne({ _id: bill.photoId }, { session });
  await db.collection('bills').deleteOne({ _id: bill._id }, { session });
});

// ---- Income ----

async function readIncome(db, b) {
  return {
    siteId: (await siteFrom(db, b.siteId))._id,
    date: day(b.date),
    from: text(b.from, 'Received from'),
    amount: money(number(b.amount, 'Amount', { above: true })),
    notes: text(b.notes, 'Notes', { max: 1000 }),
  };
}

// ---- Paybacks: money returned to people who paid for bills ----

const cleanPerson = (value) => text(value, 'Person', { required: true, max: 80 }).replace(/\s+/g, ' ');
const personKey = (name) => name.toLowerCase();

async function readRepayment(db, b) {
  return {
    siteId: (await siteFrom(db, b.siteId))._id,
    date: day(b.date),
    person: cleanPerson(b.person),
    amount: money(number(b.amount, 'Amount', { above: true })),
    notes: text(b.notes, 'Notes', { max: 1000 }),
  };
}

// ---- Inventory ----

// Stock is always worked out from the in/out entries, never stored separately,
// so correcting an old entry corrects every balance after it.
async function stockOn(db, siteId, date) {
  const [items, sums] = await Promise.all([
    db.collection('items').find({ siteId }).sort({ name: 1 }).toArray(),
    db.collection('movements').aggregate([
      { $match: { siteId, date: { $lte: date } } },
      { $addFields: {
        signed: { $cond: [{ $eq: ['$dir', 'in'] }, '$qty', { $multiply: ['$qty', -1] }] },
        today: { $and: [{ $eq: ['$date', date] }, { $ne: ['$kind', 'opening'] }] },
      } },
      { $group: {
        _id: '$itemId',
        opening: { $sum: { $cond: ['$today', 0, '$signed'] } },
        in: { $sum: { $cond: [{ $and: ['$today', { $eq: ['$dir', 'in'] }] }, '$qty', 0] } },
        out: { $sum: { $cond: [{ $and: ['$today', { $eq: ['$dir', 'out'] }] }, '$qty', 0] } },
        qty: { $sum: '$signed' },
      } },
    ]).toArray(),
  ]);
  const byItem = new Map(sums.map((s) => [String(s._id), s]));
  return items.map((i) => {
    const s = byItem.get(String(i._id)) ?? { opening: 0, in: 0, out: 0, qty: 0 };
    return {
      _id: i._id, name: i.name, type: i.type, unit: i.unit, minQty: i.minQty,
      opening: quantity(s.opening), in: quantity(s.in), out: quantity(s.out), qty: quantity(s.qty),
    };
  });
}

const movementsOn = (db, siteId, date) => db.collection('movements').aggregate([
  { $match: { siteId, date } },
  { $sort: { createdAt: 1, _id: 1 } },
  { $lookup: { from: 'items', localField: 'itemId', foreignField: '_id', as: 'item' } },
  { $set: { itemName: { $first: '$item.name' }, unit: { $first: '$item.unit' } } },
  { $unset: 'item' },
]).toArray();

function readItem(b) {
  const name = text(b.name, 'Item name', { required: true });
  const key = itemKey(name);
  if (!key) throw bad('Item name needs at least one letter or number');
  return {
    name, key,
    type: oneOf(b.type, TYPES, 'Item type'),
    unit: text(b.unit, 'Unit', { max: 30 }),
    minQty: number(b.minQty || 0, 'Low stock level'),
  };
}

async function createItem(db, b) {
  const site = await siteFrom(db, b.siteId);
  const item = { siteId: site._id, ...readItem(b), aliases: [], createdAt: new Date() };
  const opening = number(b.opening || 0, 'Opening quantity');
  const date = opening ? day(b.date) : null;
  return inTransaction(db, async (session) => {
    delete item._id; // the driver adds one, which must not survive a transaction retry
    await db.collection('items').insertOne(item, { session });
    if (opening) {
      await db.collection('movements').insertOne({
        siteId: site._id, itemId: item._id, date, dir: 'in', qty: quantity(opening), kind: 'opening',
        billId: null, batchId: null, person: '', note: 'Opening stock', createdAt: new Date(),
      }, { session });
    }
    return item;
  });
}

async function deleteItem(db, _id, force) {
  const item = await mustFind(db, 'items', _id, 'Item');
  const fromBills = await db.collection('movements').countDocuments({ itemId: _id, kind: 'bill' });
  if (fromBills) throw bad('This item came from a bill. Edit that bill and set its inventory option to "Not in inventory" first.');
  const entries = await db.collection('movements').countDocuments({ itemId: _id });
  if (entries && !force) throw new HttpError(409, `"${item.name}" has ${entries} in/out entries, which will be deleted too.`);
  await inTransaction(db, async (session) => {
    await db.collection('movements').deleteMany({ itemId: _id }, { session });
    await db.collection('items').deleteOne({ _id }, { session });
  });
}

async function saveMovements(db, b, user) {
  const site = await siteFrom(db, b.siteId);
  const date = day(b.date);
  const batchId = text(b.batchId, 'Batch', { required: true, max: 64 });
  const person = text(b.person, 'Person', { max: 80 });
  const note = text(b.note, 'Note');
  const lines = list(b.lines, 'Lines').map((l) => ({
    dir: oneOf(l?.dir, ['in', 'out'], 'In/out'),
    qty: quantity(number(l.qty, 'Quantity', { above: true })),
    itemId: l.itemId ? id(l.itemId, 'Item') : null,
    newItem: l.itemId ? null : readItem({ ...l.newItem, minQty: 0 }),
    alias: l.itemId && l.writtenAs ? itemKey(text(l.writtenAs, 'Name')) : '',
  }));
  if (!lines.length) throw bad('Add at least one line');

  return inTransaction(db, async (session) => {
    // A double tap or a retry on a weak connection must not count twice.
    if (await db.collection('movements').findOne({ batchId }, { session })) return { saved: 0, repeated: true };
    const docs = [];
    for (const line of lines) {
      let itemId = line.itemId;
      if (itemId) {
        const item = await db.collection('items').findOne({ _id: itemId, siteId: site._id }, { session });
        if (!item) throw bad('One of the items no longer exists. Check the list again.');
        if (line.alias && line.alias !== item.key) {
          const taken = await db.collection('items').findOne(
            { siteId: site._id, _id: { $ne: itemId }, $or: [{ key: line.alias }, { aliases: line.alias }] }, { session });
          if (!taken) await db.collection('items').updateOne({ _id: itemId }, { $addToSet: { aliases: line.alias } }, { session });
        }
      } else {
        const same = await db.collection('items').findOne(
          { siteId: site._id, $or: [{ key: line.newItem.key }, { aliases: line.newItem.key }] }, { session });
        itemId = same?._id ?? (await db.collection('items').insertOne(
          { siteId: site._id, ...line.newItem, aliases: [], createdAt: new Date() }, { session })).insertedId;
      }
      docs.push({
        siteId: site._id, itemId, date, dir: line.dir, qty: line.qty, kind: 'manual',
        billId: null, batchId, person, note, createdAt: new Date(), createdBy: user.username,
      });
    }
    await db.collection('movements').insertMany(docs, { session });
    return { saved: docs.length };
  });
}

async function editableMovement(db, value) {
  const movement = await mustFind(db, 'movements', id(value), 'Entry');
  if (movement.kind === 'bill') throw bad('This entry came from a bill. Edit the bill instead.');
  return movement;
}

// ---- Totals ----

const entriesFor = (db, collection, siteId) => db.collection(collection).find({ siteId }).sort({ date: -1, _id: -1 }).toArray();

// Expects entries newest first.
function summarise(bills, income, repayments) {
  const people = new Map();
  const personFor = (name) => {
    const key = personKey(name);
    if (!people.has(key)) people.set(key, { name, paid: 0, repaid: 0 });
    return people.get(key);
  };
  const categories = {};
  const incomplete = [];
  let spent = 0;
  for (const bill of bills.toReversed()) {
    spent += bill.total;
    categories[bill.category] = (categories[bill.category] ?? 0) + bill.total;
    let paid = 0;
    for (const p of bill.payments) {
      personFor(p.person).paid += p.amount;
      paid += p.amount;
    }
    const missing = money(bill.total - paid);
    if (missing > 0) incomplete.push({ _id: bill._id, date: bill.date, vendor: bill.vendor, ref: bill.ref, total: bill.total, missing });
  }
  const received = money(income.reduce((sum, i) => sum + i.amount, 0));
  let repaid = 0;
  for (const r of repayments) {
    personFor(r.person).repaid += r.amount;
    repaid += r.amount;
  }
  return {
    spent: money(spent), received, repaid: money(repaid),
    profit: money(received - spent), // a payback settles a bill already counted, so it is not a cost
    cash: money(received - repaid),
    billCount: bills.length,
    people: [...people.values()]
      .map((p) => ({ name: p.name, paid: money(p.paid), repaid: money(p.repaid), owed: money(p.paid - p.repaid) }))
      .sort((a, b) => b.owed - a.owed),
    categories: Object.entries(categories).map(([name, amount]) => ({ name, amount: money(amount) })).sort((a, b) => b.amount - a.amount),
    incomplete, repayments,
  };
}

// Everything the screens need, in one reply, so moving between them needs no more requests.
async function snapshot(db, user, siteValue, dateValue) {
  const date = day(dateValue);
  const sites = await db.collection('sites').find().sort({ kind: 1, name: 1 }).toArray();
  const site = sites.find((s) => String(s._id) === siteValue) ?? sites[0] ?? null;
  const data = { user: { username: user.username, name: user.name }, sites, siteId: site?._id ?? null, date };
  if (!site) return data;
  const [bills, income, repayments, items, movements] = await Promise.all([
    entriesFor(db, 'bills', site._id), entriesFor(db, 'income', site._id), entriesFor(db, 'repayments', site._id),
    stockOn(db, site._id, date), movementsOn(db, site._id, date),
  ]);
  return { ...data, bills, income, items, movements, summary: summarise(bills, income, repayments) };
}

// ---- PDF downloads ----

const fileSafe = (name) => name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');

function pdfHeaders(res, filename) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
  res.setHeader('Cache-Control', 'no-store');
}

async function billsReport(db, res, query) {
  const loadPhoto = async (_id) => {
    const photo = await db.collection('photos').findOne({ _id });
    return photo ? Buffer.from(photo.data.buffer) : null;
  };
  if (query.get('bill')) {
    const bill = await mustFind(db, 'bills', id(query.get('bill')), 'Bill');
    const site = await mustFind(db, 'sites', bill.siteId, 'Site');
    pdfHeaders(res, ['Bill', bill.date, fileSafe(bill.vendor || bill.category)].filter(Boolean).join('-'));
    return writeBillsReport(res, { site, bills: [bill], loadPhoto });
  }

  const site = await siteFrom(db, query.get('site'));
  const from = query.get('from') ? day(query.get('from'), 'From date') : '';
  const to = query.get('to') ? day(query.get('to'), 'To date') : '';
  if (from && to && from > to) throw bad('The From date is after the To date');
  const [all, repayments] = await Promise.all([entriesFor(db, 'bills', site._id), entriesFor(db, 'repayments', site._id)]);
  const bills = all.filter((b) => (!from || b.date >= from) && (!to || b.date <= to));
  if (!bills.length) throw bad('There are no bills in that period');
  const allBills = !from && !to;
  const show = (d) => d.split('-').reverse().join('/');
  const { people, incomplete } = summarise(bills, [], allBills ? repayments : []);
  pdfHeaders(res, ['Bills', fileSafe(site.name) || 'site', from && `from-${from}`, to && `to-${to}`].filter(Boolean).join('-'));
  return writeBillsReport(res, {
    site, bills: bills.toReversed(), loadPhoto,
    overview: {
      allBills, people, incomplete,
      period: allBills ? 'All dates' : [from && `from ${show(from)}`, to && `to ${show(to)}`].filter(Boolean).join(' '),
    },
  });
}

// ---- Routing ----

async function route(db, req, res, method, parts, query, context) {
  const [resource, key] = parts;
  const is = (m, r, hasKey = false) => method === m && resource === r && Boolean(key) === hasKey && parts.length <= 2;

  if (is('POST', 'login')) {
    context.user = await login(db, req, res, await readJson(req));
    return { ok: true };
  }
  if (is('POST', 'logout')) { await logout(db, req, res); return { ok: true }; }

  const user = await currentUser(db, req);
  if (!user) throw new HttpError(401, 'Please sign in');
  context.user = user;

  if (is('GET', 'data')) return snapshot(db, user, query.get('site'), query.get('date'));
  if (is('POST', 'password')) { await changePassword(db, req, user, await readJson(req)); return { ok: true }; }

  if (is('POST', 'sites')) {
    const site = { ...readSite(await readJson(req)), createdAt: new Date() };
    await db.collection('sites').insertOne(site);
    return site;
  }
  if (is('PUT', 'sites', true)) {
    const site = await siteFrom(db, key);
    await db.collection('sites').updateOne({ _id: site._id }, { $set: readSite(await readJson(req)) });
    return { ok: true };
  }
  if (is('DELETE', 'sites', true)) { await deleteSite(db, (await siteFrom(db, key))._id); return { ok: true }; }

  if (is('POST', 'bills')) {
    const b = await readJson(req);
    return (await alreadySaved(db, 'bills', b)) ?? saveBill(db, b, user);
  }
  if (is('PUT', 'bills', true)) {
    return saveBill(db, await readJson(req), user, await mustFind(db, 'bills', id(key), 'Bill'));
  }
  if (is('DELETE', 'bills', true)) { await deleteBill(db, await mustFind(db, 'bills', id(key), 'Bill')); return { ok: true }; }

  if (is('GET', 'photos', true)) {
    const photo = await mustFind(db, 'photos', id(key), 'Photo');
    res.setHeader('Content-Type', photo.contentType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.end(Buffer.from(photo.data.buffer));
    return undefined;
  }

  if (is('POST', 'income')) {
    const b = await readJson(req);
    const before = await alreadySaved(db, 'income', b);
    if (before) return before;
    const entry = { ...(await readIncome(db, b)), requestId: requestIdOf(b), createdAt: new Date(), createdBy: user.username };
    await db.collection('income').insertOne(entry);
    return entry;
  }
  if (is('PUT', 'income', true)) {
    const entry = await mustFind(db, 'income', id(key), 'Income');
    await db.collection('income').updateOne({ _id: entry._id }, { $set: await readIncome(db, await readJson(req)) });
    return { ok: true };
  }
  if (is('DELETE', 'income', true)) { await db.collection('income').deleteOne({ _id: id(key) }); return { ok: true }; }

  if (is('POST', 'repayments')) {
    const b = await readJson(req);
    const before = await alreadySaved(db, 'repayments', b);
    if (before) return before;
    const entry = { ...(await readRepayment(db, b)), requestId: requestIdOf(b), createdAt: new Date(), createdBy: user.username };
    await db.collection('repayments').insertOne(entry);
    return entry;
  }
  if (is('PUT', 'repayments', true)) {
    const entry = await mustFind(db, 'repayments', id(key), 'Payback');
    await db.collection('repayments').updateOne({ _id: entry._id }, { $set: await readRepayment(db, await readJson(req)) });
    return { ok: true };
  }
  if (is('DELETE', 'repayments', true)) { await db.collection('repayments').deleteOne({ _id: id(key) }); return { ok: true }; }

  if (is('POST', 'items')) return createItem(db, await readJson(req));
  if (is('PUT', 'items', true)) {
    const item = await mustFind(db, 'items', id(key), 'Item');
    const fields = readItem(await readJson(req));
    const update = { $set: fields };
    // Keep matching the old name in pasted lists after a rename.
    if (fields.key !== item.key) update.$addToSet = { aliases: item.key };
    await db.collection('items').updateOne({ _id: item._id }, update);
    return { ok: true };
  }
  if (is('DELETE', 'items', true)) { await deleteItem(db, id(key), query.get('force') === '1'); return { ok: true }; }

  if (is('POST', 'match')) {
    const b = await readJson(req);
    const site = await siteFrom(db, b.siteId);
    const items = await db.collection('items').find({ siteId: site._id }).toArray();
    const lines = matchList(text(b.text, 'List', { required: true, max: 20000 }), oneOf(b.dir, ['in', 'out'], 'In/out'), items);
    if (lines.length > 300) throw bad('That list is too long. Split it into parts.');
    return lines;
  }
  if (is('POST', 'movements')) return saveMovements(db, await readJson(req), user);
  if (is('PUT', 'movements', true)) {
    const movement = await editableMovement(db, key);
    const b = await readJson(req);
    await db.collection('movements').updateOne({ _id: movement._id }, { $set: {
      date: day(b.date),
      dir: movement.kind === 'opening' ? 'in' : oneOf(b.dir, ['in', 'out'], 'In/out'),
      qty: quantity(number(b.qty, 'Quantity', { above: true })),
      person: text(b.person, 'Person', { max: 80 }),
      note: text(b.note, 'Note'),
    } });
    return { ok: true };
  }
  if (is('DELETE', 'movements', true)) {
    await db.collection('movements').deleteOne({ _id: (await editableMovement(db, key))._id });
    return { ok: true };
  }

  if (is('GET', 'report')) {
    const site = await siteFrom(db, query.get('site'));
    const date = day(query.get('date'));
    const [stock, movements] = await Promise.all([stockOn(db, site._id, date), movementsOn(db, site._id, date)]);
    const pdf = await inventoryReport({ site, date, stock, movements });
    pdfHeaders(res, `Inventory-${fileSafe(site.name) || 'site'}-${date}`);
    res.end(pdf);
    return undefined;
  }
  if (is('GET', 'bills-report')) return billsReport(db, res, query);

  throw new HttpError(404, 'Not found');
}

export async function handle(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    // On Vercel the rewrite in vercel.json passes the path as a query value.
    const path = url.searchParams.get('__path') ?? url.pathname.replace(/^\/api\/?/, '');
    const db = await getDb();
    const context = {};
    const query = url.searchParams;
    const result = await route(db, req, res, req.method, path.split('/').filter(Boolean), query, context);
    if (result === undefined) return;
    if (query.get('fresh') !== '1') return sendJson(res, 200, result);
    // The change is already saved, so a failure here must not look like a failed save.
    const data = await snapshot(db, context.user, query.get('site'), query.get('date')).catch((err) => {
      console.error(err);
      return null;
    });
    sendJson(res, 200, { result, data });
  } catch (err) {
    if (res.headersSent) {
      // Part of a PDF has already gone out. Cut it off so it is not mistaken for a complete file.
      console.error(err);
      res.destroy();
      return;
    }
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
    if (err?.code === 11000 && err.keyPattern?.requestId) return sendJson(res, 409, { error: 'This was already saved. Close the form to see it.' });
    if (err?.code === 11000) return sendJson(res, 400, { error: 'Something with that name already exists' });
    console.error(err);
    sendJson(res, 500, { error: 'Something went wrong. Please try again.' });
  }
}
