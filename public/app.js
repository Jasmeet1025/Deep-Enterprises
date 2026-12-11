const app = document.getElementById('app');
const toastBox = document.getElementById('toast');
const state = { user: null, sites: [], site: null, date: today(), people: [], data: null, search: '' };

const CATEGORIES = ['Material', 'Tools', 'Labour', 'Food & stay', 'Fuel', 'Transport', 'Rent', 'Other'];
const STOCK = [['', 'Not in inventory'], ['consumable', 'Consumable'], ['asset', 'Asset']];

// ---- Helpers ----

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const rupees = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(n);
const showDay = (d) => d.split('-').reverse().join('/');
const round = (n, places = 2) => Math.round((n + Number.EPSILON) * 10 ** places) / 10 ** places;

// Builds elements. Text is always added as text, never as HTML.
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
const select = (props, options, value) => h('select', props, options.map(([v, label]) => {
  const option = h('option', { value: v }, label);
  option.selected = v === value;
  return option;
}));
const field = (label, input, cls) => h('label', { class: cls }, label, input);

let toastTimer;
function toast(message) {
  toastBox.textContent = message;
  toastBox.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastBox.classList.remove('show'), 4500);
}

async function api(method, path, body, retries = method === 'GET' ? 1 : 0) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body),
    });
  } catch {
    if (retries) return api(method, path, body, retries - 1);
    throw new Error('No connection. Check your internet and try again.');
  }
  const data = /json/.test(res.headers.get('content-type') ?? '') ? await res.json() : null;
  if (res.ok) return data;
  if (res.status === 401 && !path.startsWith('login')) {
    signedOut();
  }
  const err = new Error(data?.error ?? (res.status === 413 ? 'That photo is too large' : 'Something went wrong. Please try again.'));
  err.status = res.status;
  throw err;
}

// ---- Data ----

// Holds what the server sent for each site and date, so switching screens is instant.
// It lives in memory only and is cleared on sign-out.
const cache = new Map();
const cacheKey = (siteId, date) => `${siteId}|${date}`;
let dataVersion = 0;
let loadedAt = 0;
let lastToday = today();

const where = () => `site=${state.site?._id ?? localStorage.getItem('site') ?? ''}&date=${state.date}`;

function useData(data) {
  cache.set(cacheKey(data.siteId, data.date), data);
  Object.assign(state, {
    data, user: data.user, sites: data.sites, date: data.date,
    site: data.sites.find((s) => s._id === data.siteId) ?? null,
    people: data.summary?.people.map((p) => p.name) ?? [],
  });
}

async function load() {
  const version = ++dataVersion;
  const data = await api('GET', `data?${where()}`);
  if (version !== dataVersion) return false; // something newer was saved or opened meanwhile
  useData(data);
  loadedAt = Date.now();
  return true;
}

// Saves a change. The reply carries up-to-date data, so no second request is needed.
async function change(method, path, body) {
  const { result, data } = await api(method, `${path}${path.includes('?') ? '&' : '?'}fresh=1&${where()}`, body);
  dataVersion++;
  cache.clear();
  if (data) useData(data);
  else await load();
  return result;
}

// Shows another site or date: at once if already loaded, otherwise after one request.
async function open(siteId, date) {
  state.site = state.sites.find((s) => s._id === siteId) ?? state.site;
  state.date = date;
  if (state.site) localStorage.setItem('site', state.site._id);
  const known = cache.get(cacheKey(siteId, date));
  dataVersion++;
  if (known) useData(known);
  else state.data = null;
  render();
  if (!known) await loadAndRender();
}

async function loadAndRender() {
  try {
    if (await load()) render();
  } catch (err) {
    if (err.status !== 401) showLoadError(err);
  }
}

// Picks up other people's changes when the app is reopened, without interrupting a form.
async function refreshQuietly() {
  // An app left open overnight moves on to the new day, unless another date was chosen.
  if (!document.hidden && state.data && today() !== lastToday && !document.querySelector('dialog')) {
    const wasToday = state.date === lastToday;
    lastToday = today();
    if (wasToday) return open(state.site?._id, lastToday);
  }
  if (document.hidden || !state.user || !state.data || Date.now() - loadedAt < 60000 || document.querySelector('dialog')) return;
  loadedAt = Date.now();
  document.body.classList.add('updating');
  const version = ++dataVersion;
  try {
    const data = await api('GET', `data?${where()}`);
    if (version !== dataVersion || document.querySelector('dialog')) return;
    cache.clear();
    useData(data);
    render();
  } catch { /* keep showing what is already there */ } finally {
    document.body.classList.remove('updating');
  }
}
document.addEventListener('visibilitychange', refreshQuietly);

function signedOut() {
  dataVersion++;
  cache.clear();
  Object.assign(state, { user: null, sites: [], site: null, people: [], data: null, search: '' });
  document.querySelectorAll('dialog').forEach((d) => d.close());
  showLogin();
}

// Runs an action with its button disabled, so a double tap cannot repeat it.
const busy = (action) => async (event) => {
  event.preventDefault();
  const button = event.submitter ?? event.currentTarget;
  if (button.disabled) return;
  button.disabled = true;
  try { await action(event); } catch (err) { toast(err.message); } finally { button.disabled = false; }
};

// The form closes only once the screen behind it is up to date, so nobody can tap an outdated entry.
function openForm({ title, body, save, saveLabel = 'Save', remove }) {
  const dialog = h('dialog', { 'aria-label': title });
  const close = () => dialog.close();
  dialog.append(h('form', { onsubmit: busy(async () => { if ((await save()) !== false) { render(); close(); } }) },
    h('div', { class: 'row between' }, h('h2', null, title), h('button', { type: 'button', onclick: close }, 'Close')),
    body,
    h('div', { class: 'actions' },
      remove && h('button', { type: 'button', class: 'danger', onclick: busy(async () => { if ((await remove()) !== false) { render(); close(); } }) }, 'Delete'),
      h('button', { class: 'primary' }, saveLabel))));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const peopleList = () => h('datalist', { id: 'people' }, state.people.map((p) => h('option', { value: p })));

// ---- Sign in and layout ----

function showLogin() {
  const username = h('input', { autocomplete: 'username', autocapitalize: 'none', required: true });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  app.replaceChildren(h('div', { class: 'login' }, h('form', {
    class: 'card',
    onsubmit: busy(async () => {
      await change('POST', 'login', { username: username.value, password: password.value });
      loadedAt = Date.now();
      render();
    }),
  }, h('h1', null, 'Deep Enterprises'), field('Username', username), field('Password', password), h('button', { class: 'primary' }, 'Sign in'))));
}

const VIEWS = {
  overview: ['Overview', viewOverview, 'own'],
  bills: ['Bills', viewBills, 'own'],
  income: ['Income', viewIncome, 'own'],
  inventory: ['Inventory', viewInventory],
  sites: ['Sites', viewSites],
};
const allowedViews = () => Object.keys(VIEWS).filter((v) => v === 'sites' || (state.site && (VIEWS[v][2] !== 'own' || state.site.kind === 'own')));

function showLoadError(err) {
  const retry = h('button', { onclick: busy(async () => { await load(); render(); }) }, 'Try again');
  const box = h('div', { class: 'card' }, h('p', { class: 'bad' }, err.message), h('div', { class: 'row' }, retry));
  const main = app.querySelector('main');
  if (main) main.replaceChildren(box);
  else app.replaceChildren(h('div', { class: 'login' }, box));
}

// Draws the current screen from data already in memory.
function render() {
  if (!state.user) return showLogin();
  const views = allowedViews();
  const asked = location.hash.slice(2);
  const view = views.includes(asked) ? asked : views[0];

  const scroll = app.dataset.view === view ? scrollY : 0;
  app.dataset.view = view;
  app.replaceChildren(
    h('header', { class: 'top' },
      h('div', { class: 'bar' },
        state.sites.length
          ? select({ 'aria-label': 'Site', onchange: (e) => open(e.target.value, state.date) }, state.sites.map((s) => [s._id, s.name]), state.site?._id)
          : h('strong', null, 'Deep Enterprises'),
        h('button', { class: 'link', onclick: busy(async () => { await api('POST', 'logout'); signedOut(); }) }, 'Sign out')),
      h('nav', null, views.map((v) => h('a', { href: `#/${v}`, 'aria-current': v === view && 'page' }, VIEWS[v][0])))),
    h('main', null, state.data ? VIEWS[view][1](state.data) : h('p', { class: 'muted', role: 'status' }, 'Loading…')));
  scrollTo(0, scroll);
}
addEventListener('hashchange', render);

// ---- Overview ----

function viewOverview({ summary: s, bills }) {
  const owedTotal = round(s.people.reduce((sum, p) => sum + Math.max(p.owed, 0), 0));
  const tile = (label, value, cls) => h('div', null, h('span', { class: 'muted small' }, label), h('strong', { class: cls }, rupees(value)));
  return [
    h('div', { class: 'totals' },
      tile('Total spent', s.spent), tile('Received from client', s.received),
      tile(s.profit < 0 ? 'Loss so far' : 'Profit', s.profit, s.profit < 0 ? 'bad' : 'good'),
      tile('Cash left after paybacks', s.cash, s.cash < 0 ? 'bad' : '')),

    h('section', { class: 'card' },
      h('div', { class: 'row between' }, h('h2', null, 'Who needs to be paid back'),
        h('button', { class: 'primary', onclick: () => paybackForm(s) }, 'Record payback')),
      s.people.length ? h('div', { class: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Person'), h('th', { class: 'num' }, 'Paid for bills'), h('th', { class: 'num' }, 'Paid back'), h('th', { class: 'num' }, 'To be paid'))),
        h('tbody', null, s.people.map((p) => h('tr', null, h('td', null, p.name), h('td', { class: 'num' }, rupees(p.paid)), h('td', { class: 'num' }, rupees(p.repaid)),
          h('td', { class: 'num' }, p.owed < 0 ? h('span', { class: 'bad' }, `${rupees(-p.owed)} overpaid`) : h('strong', null, rupees(p.owed)))))),
        h('tfoot', null, h('tr', null, h('td', { colspan: 3 }, 'Total to be paid'), h('td', { class: 'num' }, rupees(owedTotal))))))
        : h('p', { class: 'muted' }, 'Add bills with who paid them, and the amounts will show here.')),

    s.incomplete.length > 0 && h('section', { class: 'card' }, h('h2', null, 'Bills with no payer recorded'),
      h('p', { class: 'muted small' }, 'These amounts are not in the list above until you say who paid.'),
      h('ul', { class: 'entries' }, s.incomplete.map((b) => h('li', null, h('button', { class: 'entry', onclick: () => billForm(bills.find((x) => x._id === b._id)) },
        h('span', null, `${showDay(b.date)} · ${b.vendor || b.ref || 'No shop name'}`), h('span', { class: 'num bad' }, `${rupees(b.missing)} missing`)))))),

    s.repayments.length > 0 && h('section', { class: 'card' }, h('h2', null, 'Paybacks made'),
      h('ul', { class: 'entries' }, s.repayments.map((r) => h('li', null, h('button', { class: 'entry', onclick: () => paybackForm(s, r) },
        h('span', null, `${showDay(r.date)} · ${r.person}`, r.notes && h('span', { class: 'muted' }, ` · ${r.notes}`)), h('span', { class: 'num' }, rupees(r.amount))))))),

    s.categories.length > 0 && h('section', { class: 'card' }, h('h2', null, 'Spending by category'),
      h('table', null, h('tbody', null, s.categories.map((c) => h('tr', null, h('td', null, c.name), h('td', { class: 'num' }, rupees(c.amount))))))),
  ];
}

function paybackForm(summary, entry) {
  const requestId = crypto.randomUUID();
  const owedTo = (name) => {
    const p = summary.people.find((x) => x.name.toLowerCase() === name.trim().replace(/\s+/g, ' ').toLowerCase());
    const before = entry && p && p.name.toLowerCase() === entry.person.toLowerCase() ? entry.amount : 0;
    return round((p?.owed ?? 0) + before);
  };
  const person = h('input', { list: 'people', required: true, value: entry?.person ?? '', oninput: show });
  const amount = h('input', { type: 'number', min: '0.01', step: '0.01', inputmode: 'decimal', required: true, value: entry?.amount ?? '' });
  const date = h('input', { type: 'date', required: true, value: entry?.date ?? today() });
  const notes = h('input', { value: entry?.notes ?? '', placeholder: 'UPI, cash…' });
  const hint = h('p', { class: 'muted small' });
  function show() { hint.textContent = person.value.trim() ? `To be paid: ${rupees(owedTo(person.value))}` : ''; }
  show();
  openForm({
    title: entry ? 'Edit payback' : 'Record payback',
    body: [peopleList(), h('div', { class: 'fields' }, field('Paid to', person), field('Amount (₹)', amount), field('Date', date), field('Notes', notes)), hint],
    save: async () => {
      const owed = owedTo(person.value);
      if (Number(amount.value) > owed && !confirm(`${person.value.trim()} is owed ${rupees(owed)}. Save ${rupees(Number(amount.value))} anyway?`)) return false;
      await change(entry ? 'PUT' : 'POST', entry ? `repayments/${entry._id}` : 'repayments',
        { siteId: state.site._id, person: person.value, amount: amount.value, date: date.value, notes: notes.value, requestId });
      toast('Payback saved');
    },
    remove: entry && (async () => {
      if (!confirm('Delete this payback?')) return false;
      await change('DELETE', `repayments/${entry._id}`);
    }),
  });
}

// ---- Bills ----

function viewBills({ bills }) {
  const results = h('ul', { class: 'entries' });
  const count = h('p', { class: 'muted small' });
  const show = (query) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = bills.filter((b) => {
      const all = [b.vendor, b.ref, b.category, b.notes, showDay(b.date), b.total, ...b.items.map((i) => i.name), ...b.payments.map((p) => p.person)].join(' ').toLowerCase();
      return words.every((w) => all.includes(w));
    });
    count.textContent = `${found.length} ${found.length === 1 ? 'bill' : 'bills'} · ${rupees(round(found.reduce((s, b) => s + b.total, 0)))}`;
    results.replaceChildren(...found.map((b) => {
      const missing = round(b.total - b.payments.reduce((s, p) => s + p.amount, 0));
      return h('li', null, h('button', { class: 'entry', onclick: () => billForm(b) },
        h('span', null, h('strong', null, b.vendor || b.category), ' ', b.noBill && h('span', { class: 'tag' }, 'No bill'), ' ', missing > 0 && h('span', { class: 'tag alert' }, 'Payer missing'),
          h('br'), h('span', { class: 'small' }, b.items.map((i) => i.name).join(', ')),
          h('br'), h('span', { class: 'muted small' }, `${showDay(b.date)}${b.payments.length ? ` · Paid by ${b.payments.map((p) => p.person).join(', ')}` : ''}${b.photoId ? ' · Photo' : ''}`)),
        h('span', { class: 'num' }, rupees(b.total))));
    }));
    if (!found.length) results.append(h('li', { class: 'muted' }, bills.length ? 'No bills match that search.' : 'No bills yet. Use “Add bill” to start.'));
  };
  show(state.search);
  return [h('section', { class: 'card' },
    h('div', { class: 'row between' }, h('h1', null, 'Bills'), h('div', { class: 'row' },
      bills.length > 0 && h('button', { onclick: billsPdfForm }, 'Download PDF'),
      h('button', { class: 'primary', onclick: () => billForm() }, 'Add bill'))),
    h('input', { type: 'search', placeholder: 'Search shop, item, person, date or amount', 'aria-label': 'Search bills', value: state.search, oninput: (e) => { state.search = e.target.value; show(state.search); } }),
    count, results)];
}

// Shrinks a phone photo so it uploads quickly on a weak connection.
async function readPhoto(file) {
  let image;
  try { image = await createImageBitmap(file); } catch { throw new Error('That photo could not be opened. Use a JPG or PNG.'); }
  const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
  const canvas = h('canvas', { width: Math.round(image.width * scale), height: Math.round(image.height * scale) });
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return { type: 'image/jpeg', data: canvas.toDataURL('image/jpeg', 0.8).split(',')[1] };
}

function billForm(bill) {
  const requestId = crypto.randomUUID();
  const date = h('input', { type: 'date', required: true, value: bill?.date ?? today() });
  const vendor = h('input', { value: bill?.vendor ?? '', placeholder: 'Shop name' });
  const ref = h('input', { value: bill?.ref ?? '', placeholder: 'Optional' });
  const category = h('input', { list: 'categories', value: bill?.category ?? 'Material' });
  const noBill = h('input', { type: 'checkbox' });
  noBill.checked = bill?.noBill ?? false;
  const notes = h('textarea', { value: bill?.notes ?? '' });
  const totalText = h('strong');
  const unpaid = h('p', { class: 'small' });
  const lines = h('div', { class: 'card' });
  const payers = h('div', { class: 'card' });
  const photoInput = h('input', { type: 'file', accept: 'image/*' });
  const removePhoto = h('input', { type: 'checkbox' });

  const itemRows = [];
  const payRows = [];
  const total = () => round(itemRows.reduce((s, r) => s + round((Number(r.qty.value) || 0) * (Number(r.rate.value) || 0)), 0));
  const paid = () => round(payRows.reduce((s, r) => s + (Number(r.amount.value) || 0), 0));
  const update = () => {
    for (const r of itemRows) r.amount.textContent = rupees(round((Number(r.qty.value) || 0) * (Number(r.rate.value) || 0)));
    totalText.textContent = `Total ${rupees(total())}`;
    const gap = round(total() - paid());
    unpaid.className = `small ${gap ? 'bad' : 'good'}`;
    unpaid.textContent = gap > 0 ? `${rupees(gap)} has no payer yet` : gap < 0 ? `Payments are ${rupees(-gap)} more than the bill` : 'Fully accounted for';
  };

  const addItem = (i = {}) => {
    const r = {
      name: h('input', { required: true, value: i.name ?? '' }),
      qty: h('input', { type: 'number', min: '0.001', step: 'any', inputmode: 'decimal', required: true, value: i.qty ?? 1, oninput: update }),
      unit: h('input', { value: i.unit ?? 'Nos' }),
      rate: h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', required: true, value: i.rate ?? '', oninput: update }),
      stock: select({}, STOCK, i.stock ?? ''),
      amount: h('span', { class: 'num' }),
    };
    r.el = h('div', { class: 'line' }, field('Item', r.name, 'wide'), field('Qty', r.qty, 'third'), field('Unit', r.unit, 'third'), field('Rate (₹)', r.rate, 'third'),
      field('Inventory', r.stock, 'half'),
      h('div', { class: 'half row between' }, r.amount, h('button', { type: 'button', class: 'link danger', onclick: () => { itemRows.splice(itemRows.indexOf(r), 1); r.el.remove(); update(); } }, 'Remove')));
    itemRows.push(r);
    lines.insertBefore(r.el, lines.lastElementChild);
    update();
  };
  const addPayer = (p = {}) => {
    const r = {
      person: h('input', { list: 'people', required: true, value: p.person ?? '' }),
      amount: h('input', { type: 'number', min: '0.01', step: '0.01', inputmode: 'decimal', required: true, value: p.amount ?? (Math.max(round(total() - paid()), 0) || ''), oninput: update }),
    };
    r.el = h('div', { class: 'line' }, field('Paid by', r.person, 'half'), field('Amount (₹)', r.amount, 'half'),
      h('div', { class: 'wide row' }, h('button', { type: 'button', class: 'link danger', onclick: () => { payRows.splice(payRows.indexOf(r), 1); r.el.remove(); update(); } }, 'Remove')));
    payRows.push(r);
    payers.insertBefore(r.el, payers.lastElementChild);
    update();
  };

  lines.append(h('div', { class: 'row between' }, h('h3', null, 'Items'), totalText), h('button', { type: 'button', onclick: () => addItem() }, 'Add item'));
  payers.append(h('h3', null, 'Who paid'), unpaid, h('button', { type: 'button', onclick: () => addPayer() }, 'Add payer'));
  (bill?.items ?? [{}]).forEach(addItem);
  (bill?.payments ?? []).forEach(addPayer);

  openForm({
    title: bill ? 'Edit bill' : 'Add bill',
    body: [
      peopleList(), h('datalist', { id: 'categories' }, CATEGORIES.map((c) => h('option', { value: c }))),
      h('div', { class: 'fields' }, field('Date', date), field('Shop', vendor), field('Category', category), field('Reference', ref)),
      h('label', { class: 'check' }, noBill, 'There is no paper bill for this'),
      lines, payers, field('Notes', notes),
      bill?.photoId && h('a', { href: `/api/photos/${bill.photoId}`, target: '_blank', rel: 'noopener' }, h('img', { class: 'photo', src: `/api/photos/${bill.photoId}`, alt: 'Photo of the bill' })),
      bill?.photoId && h('label', { class: 'check' }, removePhoto, 'Remove this photo'),
      field(bill?.photoId ? 'Replace photo' : 'Photo of the bill', photoInput),
      bill && h('div', { class: 'row' }, h('button', { type: 'button', onclick: busy(() => downloadPdf(`bills-report?bill=${bill._id}`)) }, 'Download this bill as PDF')),
    ],
    save: async () => {
      const body = {
        requestId, siteId: state.site._id, date: date.value, vendor: vendor.value, ref: ref.value, category: category.value, noBill: noBill.checked, notes: notes.value,
        items: itemRows.map((r) => ({ name: r.name.value, qty: r.qty.value, unit: r.unit.value, rate: r.rate.value, stock: r.stock.value })),
        payments: payRows.map((r) => ({ person: r.person.value, amount: r.amount.value })),
        removePhoto: removePhoto.checked,
      };
      if (photoInput.files[0]) body.photo = await readPhoto(photoInput.files[0]);
      await change(bill ? 'PUT' : 'POST', bill ? `bills/${bill._id}` : 'bills', body);
      toast('Bill saved');
    },
    remove: bill && (async () => {
      if (!confirm(`Delete this ${rupees(bill.total)} bill? Its photo and the inventory it added will be deleted too.`)) return false;
      await change('DELETE', `bills/${bill._id}`);
      toast('Bill deleted');
    }),
  });
}

// ---- Income ----

function viewIncome({ income: entries }) {
  return [h('section', { class: 'card' },
    h('div', { class: 'row between' }, h('h1', null, 'Income'), h('button', { class: 'primary', onclick: () => incomeForm() }, 'Add income')),
    h('p', { class: 'muted' }, `Total received: ${rupees(round(entries.reduce((s, i) => s + i.amount, 0)))}`),
    entries.length ? h('ul', { class: 'entries' }, entries.map((i) => h('li', null, h('button', { class: 'entry', onclick: () => incomeForm(i) },
      h('span', null, `${showDay(i.date)} · ${i.from || 'Payment'}`, i.notes && h('span', { class: 'muted' }, ` · ${i.notes}`)), h('span', { class: 'num' }, rupees(i.amount))))))
      : h('p', { class: 'muted' }, 'No payments from the client yet.'))];
}

function incomeForm(entry) {
  const requestId = crypto.randomUUID();
  const amount = h('input', { type: 'number', min: '0.01', step: '0.01', inputmode: 'decimal', required: true, value: entry?.amount ?? '' });
  const date = h('input', { type: 'date', required: true, value: entry?.date ?? today() });
  const from = h('input', { value: entry?.from ?? '', placeholder: 'Client name' });
  const notes = h('input', { value: entry?.notes ?? '', placeholder: 'Advance, final payment…' });
  openForm({
    title: entry ? 'Edit income' : 'Add income',
    body: h('div', { class: 'fields' }, field('Amount (₹)', amount), field('Date', date), field('Received from', from), field('Notes', notes)),
    save: async () => {
      await change(entry ? 'PUT' : 'POST', entry ? `income/${entry._id}` : 'income', { requestId, siteId: state.site._id, amount: amount.value, date: date.value, from: from.value, notes: notes.value });
      toast('Income saved');
    },
    remove: entry && (async () => {
      if (!confirm('Delete this income entry?')) return false;
      await change('DELETE', `income/${entry._id}`);
    }),
  });
}

// ---- Inventory ----

function viewInventory({ items, movements }) {
  const name = (i) => [i.name, ' ', i.qty < 0 ? h('span', { class: 'tag alert' }, 'Below zero') : i.minQty > 0 && i.qty <= i.minQty && h('span', { class: 'tag alert' }, 'Low')];
  const table = (type, title) => {
    const rows = items.filter((i) => i.type === type);
    return h('section', { class: 'card' }, h('h2', null, title),
      rows.length ? h('div', { class: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Item'), h('th', { class: 'num hide-small' }, 'Opening'), h('th', { class: 'num' }, 'In'), h('th', { class: 'num' }, 'Out'), h('th', { class: 'num' }, 'Balance'), h('th', null, h('span', { class: 'hide-small' }, 'Unit')))),
        h('tbody', null, rows.map((i) => h('tr', null, h('td', null, name(i)), h('td', { class: 'num hide-small' }, i.opening), h('td', { class: 'num' }, i.in || '–'), h('td', { class: 'num' }, i.out || '–'),
          h('td', { class: `num ${i.qty < 0 ? 'bad' : ''}` }, h('strong', null, i.qty), h('span', { class: 'muted small' }, ` ${i.unit}`)),
          h('td', { class: 'num' }, h('button', { class: 'link', 'aria-label': `Edit ${i.name}`, onclick: () => itemForm(i) }, 'Edit')))))))
        : h('p', { class: 'muted' }, 'None yet.'));
  };
  const dateInput = h('input', { type: 'date', value: state.date, onchange: (e) => { if (e.target.value) open(state.site._id, e.target.value); } });
  return [
    h('section', { class: 'card' },
      h('div', { class: 'row between' }, h('h1', null, 'Inventory'), field('Date', dateInput)),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: () => pasteForm(items) }, 'Paste list'),
        h('button', { onclick: () => itemForm() }, 'Add item'),
        h('button', { onclick: busy(() => downloadPdf(`report?site=${state.site._id}&date=${state.date}`)) }, 'Download PDF'))),
    h('section', { class: 'card' }, h('h2', null, `In and out on ${showDay(state.date)}`),
      movements.length ? h('ul', { class: 'entries' }, movements.map((m) => h('li', null, h('button', { class: 'entry', onclick: () => movementForm(m) },
        h('span', null, h('span', { class: 'tag' }, m.kind === 'opening' ? 'Opening' : m.dir === 'in' ? 'In' : 'Out'), ` ${m.itemName}`, (m.person || m.note) && h('span', { class: 'muted small' }, ` · ${[m.person, m.note].filter(Boolean).join(' · ')}`)),
        h('span', { class: 'num' }, `${m.dir === 'in' ? '+' : '−'}${m.qty} ${m.unit ?? ''}`)))))
        : h('p', { class: 'muted' }, 'Nothing recorded for this day.')),
    table('consumable', 'Consumables'), table('asset', 'Assets'),
  ];
}

async function downloadPdf(path) {
  toast('Preparing the PDF…');
  let res;
  let file;
  try {
    res = await fetch(`/api/${path}`);
    if (res.ok) file = await res.blob();
  } catch {
    throw new Error('The download was interrupted. Please try again.');
  }
  if (res.status === 401) return signedOut();
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? 'The PDF could not be made. Please try again.');
  const url = URL.createObjectURL(file);
  const filename = res.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'Deep-Enterprises.pdf';
  h('a', { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast('PDF downloaded');
}

function billsPdfForm() {
  const from = h('input', { type: 'date' });
  const to = h('input', { type: 'date' });
  openForm({
    title: 'Download bills as PDF', saveLabel: 'Download PDF',
    body: [h('p', null, 'One PDF with a summary, then each bill with its items, who paid and its photo.'),
      h('div', { class: 'fields' }, field('From', from), field('To', to)),
      h('p', { class: 'muted small' }, 'Leave both dates empty to get every bill.')],
    save: () => downloadPdf(`bills-report?site=${state.site._id}&from=${from.value}&to=${to.value}`),
  });
}

function pasteForm(items) {
  // The balance shown must be for the chosen day, which is what `items` holds.
  const byId = new Map(items.map((i) => [i._id, i]));
  const batchId = crypto.randomUUID();
  const list = h('textarea', { rows: 9, placeholder: 'OUT\nWelding rod - 2\nGloves - 5\n\nIN\nCement - 10 bags' });
  const dir = select({}, [['out', 'Out (used or issued)'], ['in', 'In (received)']], 'out');
  const person = h('input', { placeholder: 'Optional' });
  const preview = h('div', { class: 'card', hidden: true });
  let rows = [];

  const refresh = () => {
    const running = new Map(items.map((i) => [i._id, i.qty]));
    for (const r of rows) {
      const item = byId.get(r.item.value);
      const qty = Number(r.qty.value) || 0;
      r.newFields.hidden = r.item.value !== 'new';
      r.newName.required = r.item.value === 'new';
      r.qty.required = r.item.value !== 'skip';
      r.note.className = 'wide small muted';
      if (item) {
        const have = running.get(item._id);
        const then = round(have + (r.dir.value === 'in' ? qty : -qty), 3);
        running.set(item._id, then);
        r.note.textContent = `Have ${have}, after ${then} ${item.unit}`;
        if (then < 0) { r.note.className = 'wide small bad'; r.note.textContent += ' (more than you have)'; }
      } else r.note.textContent = r.item.value === 'new' ? 'Will be added as a new item' : r.item.value === 'skip' ? 'Will not be saved' : 'Choose which item this is';
    }
  };

  const check = async () => {
    const found = await api('POST', 'match', { siteId: state.site._id, text: list.value, dir: dir.value });
    if (!found.length) throw new Error('No items found in that list');
    rows = found.map((l) => {
      const suggested = new Set(l.suggestions.map((s) => s.itemId));
      const others = items.filter((i) => !suggested.has(i._id));
      const r = {
        line: l,
        item: h('select', { required: true, onchange: refresh },
          h('option', { value: '' }, 'Choose…'),
          l.suggestions.length > 0 && h('optgroup', { label: 'Looks like' }, l.suggestions.map((s) => h('option', { value: s.itemId }, s.name))),
          h('optgroup', { label: 'Or' }, h('option', { value: 'new' }, 'Add as new item'), h('option', { value: 'skip' }, 'Skip this line')),
          others.length > 0 && h('optgroup', { label: 'All items' }, others.map((i) => h('option', { value: i._id }, i.name)))),
        dir: select({ onchange: refresh }, [['out', 'Out'], ['in', 'In']], l.dir),
        qty: h('input', { type: 'number', min: '0.001', step: 'any', inputmode: 'decimal', value: l.qty ?? '', oninput: refresh }),
        newName: h('input', { value: l.name }), newUnit: h('input', { value: l.unit || 'Nos' }), newType: select({}, STOCK.slice(1), 'consumable'),
        note: h('p'),
      };
      r.item.value = l.itemId ?? (l.status === 'new' ? 'new' : '');
      r.newFields = h('div', { class: 'wide fields' }, field('New item name', r.newName), field('Unit', r.newUnit), field('Type', r.newType));
      r.el = h('div', { class: 'line' }, h('p', { class: 'wide' }, h('span', { class: 'muted small' }, 'You wrote: '), l.raw),
        field('Item', r.item, 'wide'), field('In or out', r.dir, 'half'), field('Qty', r.qty, 'half'), r.newFields, r.note);
      return r;
    });
    refresh();
    preview.replaceChildren(h('h3', null, 'Check before saving'), ...rows.map((r) => r.el));
    preview.hidden = false;
    saveButton.textContent = `Save to ${showDay(state.date)}`;
    preview.scrollIntoView({ block: 'start' });
  };
  const reset = () => { rows = []; preview.hidden = true; preview.replaceChildren(); saveButton.textContent = 'Check list'; };
  list.addEventListener('input', reset);
  dir.addEventListener('change', reset);

  const dialog = openForm({
    title: `Paste list for ${showDay(state.date)}`, saveLabel: 'Check list',
    body: [field('One item per line', list), h('div', { class: 'fields' }, field('Lines without IN or OUT are', dir), field('Given to / received by', person)), preview],
    save: async () => {
      if (!rows.length) { await check(); return false; }
      const lines = rows.filter((r) => r.item.value !== 'skip').map((r) => ({
        dir: r.dir.value, qty: r.qty.value,
        ...(r.item.value === 'new'
          ? { newItem: { name: r.newName.value, unit: r.newUnit.value, type: r.newType.value } }
          : { itemId: r.item.value, writtenAs: r.line.name }),
      }));
      if (!lines.length) throw new Error('Every line is set to skip');
      await change('POST', 'movements', { siteId: state.site._id, date: state.date, batchId, person: person.value, lines });
      toast(`${lines.length} ${lines.length === 1 ? 'entry' : 'entries'} saved`);
      return true;
    },
  });
  const saveButton = dialog.querySelector('.actions .primary');
}

function itemForm(item) {
  const batchId = crypto.randomUUID();
  const name = h('input', { required: true, value: item?.name ?? '' });
  const type = select({}, STOCK.slice(1), item?.type ?? 'consumable');
  const unit = h('input', { value: item?.unit ?? 'Nos' });
  const minQty = h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: item?.minQty || '', placeholder: 'Optional' });
  const opening = h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', placeholder: '0' });
  const counted = h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', placeholder: String(item?.qty ?? '') });
  openForm({
    title: item ? 'Edit item' : 'Add item',
    body: [h('div', { class: 'fields' }, field('Name', name), field('Type', type), field('Unit', unit), field('Warn when at or below', minQty),
      item ? field(`Correct the count on ${showDay(state.date)}`, counted) : field(`Quantity you have on ${showDay(state.date)}`, opening)),
    item && h('p', { class: 'muted small' }, `The balance is ${item.qty} ${item.unit}. Fill in the count only if the real number is different.`)],
    save: async () => {
      const fields = { siteId: state.site._id, name: name.value, type: type.value, unit: unit.value, minQty: minQty.value };
      if (!item) await change('POST', 'items', { ...fields, opening: opening.value, date: state.date });
      else {
        await change('PUT', `items/${item._id}`, fields);
        const difference = counted.value === '' ? 0 : round(Number(counted.value) - item.qty, 3);
        if (difference) {
          await change('POST', 'movements', { siteId: state.site._id, date: state.date, batchId, note: 'Count corrected',
            lines: [{ itemId: item._id, dir: difference > 0 ? 'in' : 'out', qty: Math.abs(difference) }] });
        }
      }
      toast('Item saved');
    },
    remove: item && (async () => {
      if (!confirm(`Delete "${item.name}"?`)) return false;
      try { await change('DELETE', `items/${item._id}`); } catch (err) {
        if (err.status !== 409) throw err;
        if (!confirm(`${err.message} Delete anyway?`)) return false;
        await change('DELETE', `items/${item._id}?force=1`);
      }
      toast('Item deleted');
    }),
  });
}

function movementForm(m) {
  if (m.kind === 'bill') return toast('This came from a bill. Edit the bill to change it.');
  const date = h('input', { type: 'date', required: true, value: m.date });
  const dir = select({ disabled: m.kind === 'opening' }, [['out', 'Out'], ['in', 'In']], m.dir);
  const qty = h('input', { type: 'number', min: '0.001', step: 'any', inputmode: 'decimal', required: true, value: m.qty });
  const person = h('input', { value: m.person });
  const note = h('input', { value: m.note });
  openForm({
    title: m.itemName,
    body: h('div', { class: 'fields' }, field('Date', date), field('In or out', dir), field('Qty', qty), field('Person', person), field('Note', note)),
    save: async () => {
      await change('PUT', `movements/${m._id}`, { date: date.value, dir: dir.value, qty: qty.value, person: person.value, note: note.value });
      toast('Entry saved');
    },
    remove: async () => {
      if (!confirm('Delete this entry?')) return false;
      await change('DELETE', `movements/${m._id}`);
    },
  });
}

// ---- Sites and password ----

function viewSites() {
  const current = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { type: 'password', autocomplete: 'new-password', minlength: 10, required: true });
  return [
    h('section', { class: 'card' },
      h('div', { class: 'row between' }, h('h1', null, 'Sites'), h('button', { class: 'primary', onclick: () => siteForm() }, 'Add site')),
      h('ul', { class: 'entries' }, state.sites.map((s) => h('li', null, h('button', { class: 'entry', onclick: () => siteForm(s) },
        h('strong', null, s.name), h('span', { class: 'muted small' }, s.kind === 'own' ? 'Bills, income and inventory' : 'Inventory only')))))),
    h('section', { class: 'card' }, h('h2', null, 'Change password'), h('form', { class: 'fields', onsubmit: busy(async (e) => {
      const form = e.target;
      await api('POST', 'password', { current: current.value, next: next.value });
      form.reset();
      toast('Password changed');
    }) }, field('Current password', current), field('New password (10+ characters)', next), h('button', { class: 'primary' }, 'Change password'))),
  ];
}

function siteForm(site) {
  const name = h('input', { required: true, value: site?.name ?? '' });
  const kind = select({}, [['tracked', 'Inventory only'], ['own', 'Our work: bills, income and inventory']], site?.kind ?? 'tracked');
  openForm({
    title: site ? 'Edit site' : 'Add site',
    body: h('div', { class: 'fields' }, field('Site name', name), field('What to track', kind)),
    save: async () => {
      await change(site ? 'PUT' : 'POST', site ? `sites/${site._id}` : 'sites', { name: name.value, kind: kind.value });
    },
    remove: site && (async () => {
      if (!confirm(`Delete ${site.name}?`)) return false;
      await change('DELETE', `sites/${site._id}`);
    }),
  });
}

// ---- Start ----

navigator.serviceWorker?.register('/sw.js').catch(() => {}); // only makes later visits open faster
app.replaceChildren(h('div', { class: 'login' }, h('p', { class: 'muted', role: 'status' }, 'Opening Deep Enterprises…')));
await loadAndRender();
