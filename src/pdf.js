import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

// This font covers English and Hindi/Marathi, so item names print correctly in either.
const REGULAR = fileURLToPath(new URL('../assets/fonts/NotoSansDevanagari-Regular.ttf', import.meta.url));
const BOLD = fileURLToPath(new URL('../assets/fonts/NotoSansDevanagari-Bold.ttf', import.meta.url));

const MARGIN = 40;
const INK = '#1c2430';
const MUTED = '#5b6675';
const BRAND = '#14557b';

const showDay = (d) => d.split('-').reverse().join('/');
const showQty = (n) => String(Math.round(n * 1000) / 1000);
const rupees = (n) => `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(n)}`;

function newDocument(title, options = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, font: REGULAR, info: { Title: title, Author: 'Deep Enterprises' }, ...options });
  doc.registerFont('regular', REGULAR);
  doc.registerFont('bold', BOLD);
  return doc;
}

function drawTable(doc, columns, rows, emptyText) {
  const right = doc.page.width - MARGIN;
  const bottom = () => doc.page.height - MARGIN - 20;

  const drawRow = (cells, { header = false } = {}) => {
    doc.font(header ? 'bold' : 'regular').fontSize(9);
    const heights = columns.map((c, i) => doc.heightOfString(cells[i] || ' ', { width: c.width - 10 }));
    const height = Math.max(...heights) + 8;
    if (!header && doc.y + height > bottom()) {
      doc.addPage();
      drawRow(columns.map((c) => c.label), { header: true });
      doc.font('regular').fontSize(9);
    }
    const y = doc.y;
    if (header) doc.rect(MARGIN, y, right - MARGIN, height).fill('#e9edf2');
    let x = MARGIN;
    columns.forEach((c, i) => {
      doc.fillColor(INK).text(cells[i] || '', x + 5, y + 4, { width: c.width - 10, align: c.align ?? 'left' });
      x += c.width;
    });
    doc.moveTo(MARGIN, y + height).lineTo(right, y + height).lineWidth(0.5).strokeColor('#cfd6de').stroke();
    doc.x = MARGIN;
    doc.y = y + height;
  };

  if (!rows.length) {
    doc.font('regular').fontSize(9).fillColor(MUTED).text(emptyText, MARGIN);
    return;
  }
  if (doc.y + 60 > bottom()) doc.addPage();
  drawRow(columns.map((c) => c.label), { header: true });
  rows.forEach((r) => drawRow(r));
}

function heading(doc, title) {
  if (doc.y > doc.page.height - 130) doc.addPage();
  doc.moveDown(1);
  doc.font('bold').fontSize(12).fillColor(INK).text(title, MARGIN);
  doc.moveDown(0.3);
}

export function inventoryReport({ site, date, stock, movements }) {
  return new Promise((resolve, reject) => {
    const doc = newDocument(`Inventory ${site.name} ${date}`, { bufferPages: true });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('bold').fontSize(16).fillColor(INK).text('Daily inventory report');
    doc.font('regular').fontSize(10).fillColor(MUTED).text(`${site.name}   |   ${showDay(date)}   |   Deep Enterprises`);

    const moveColumns = [
      { label: 'Item', width: 215 }, { label: 'Qty', width: 60, align: 'right' },
      { label: 'Unit', width: 60 }, { label: 'Person / note', width: 180 },
    ];
    const moveRows = (dir) => movements
      .filter((m) => m.dir === dir && m.kind !== 'opening')
      .map((m) => [m.itemName, showQty(m.qty), m.unit, [m.person, m.note].filter(Boolean).join(' - ')]);

    heading(doc, 'In');
    drawTable(doc, moveColumns, moveRows('in'), 'Nothing came in on this day.');
    heading(doc, 'Out');
    drawTable(doc, moveColumns, moveRows('out'), 'Nothing went out on this day.');

    const stockColumns = [
      { label: 'Item', width: 215 }, { label: 'Unit', width: 60 },
      { label: 'Opening', width: 60, align: 'right' }, { label: 'In', width: 55, align: 'right' },
      { label: 'Out', width: 55, align: 'right' }, { label: 'Balance', width: 70, align: 'right' },
    ];
    for (const [type, title] of [['consumable', 'Current inventory: consumables'], ['asset', 'Current inventory: assets']]) {
      heading(doc, title);
      const rows = stock
        .filter((i) => i.type === type)
        .map((i) => [i.name, i.unit, showQty(i.opening), showQty(i.in), showQty(i.out), showQty(i.qty)]);
      drawTable(doc, stockColumns, rows, 'No items.');
    }

    const { count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0; // stops the footer from starting a new page
      doc.font('regular').fontSize(8).fillColor(MUTED)
        .text(`Page ${i + 1} of ${count}`, MARGIN, doc.page.height - 30, { width: doc.page.width - 2 * MARGIN, align: 'right' });
    }
    doc.end();
  });
}

// ---- Bills ----

function banner(doc, title, right) {
  const width = doc.page.width;
  doc.rect(0, 0, width, 74).fill(BRAND);
  doc.fillColor('#fff').font('bold').fontSize(17).text('Deep Enterprises', MARGIN, 15, { lineBreak: false });
  doc.font('regular').fontSize(10).text(title, MARGIN, 43, { width: width - 2 * MARGIN - 150, height: 16, ellipsis: true });
  doc.font('bold').fontSize(15).text(right, width - MARGIN - 150, 26, { width: 150, align: 'right', lineBreak: false });
  doc.fillColor(INK);
  doc.x = MARGIN;
  doc.y = 92;
}

function pageNumber(doc, number) {
  const { x, y } = doc;
  const { bottom } = doc.page.margins;
  doc.page.margins.bottom = 0; // stops the footer from starting a new page
  doc.font('regular').fontSize(8).fillColor(MUTED)
    .text(`Page ${number}`, MARGIN, doc.page.height - 30, { width: doc.page.width - 2 * MARGIN, align: 'right' });
  doc.page.margins.bottom = bottom;
  doc.x = x;
  doc.y = y;
}

function drawPhoto(doc, photo) {
  const title = 'Photo of the bill';
  try {
    const image = doc.openImage(photo);
    const width = doc.page.width - 2 * MARGIN;
    const space = () => doc.page.height - MARGIN - 20 - doc.y;
    const wanted = image.height * (width / image.width) + 40; // with its heading
    if (space() < Math.min(wanted, 340)) doc.addPage();
    heading(doc, title);
    doc.image(image, MARGIN, doc.y, { fit: [width, space()], align: 'center' });
  } catch {
    heading(doc, title);
    doc.font('regular').fontSize(9).fillColor(MUTED).text('Photo could not be shown.', MARGIN);
  }
}

async function drawBill(doc, site, bill, loadPhoto) {
  banner(doc, [site.name, showDay(bill.date), bill.ref].filter(Boolean).join('   |   '), rupees(bill.total));
  doc.font('bold').fontSize(14).text(bill.vendor || bill.category, MARGIN);
  doc.font('regular').fontSize(10).fillColor(MUTED)
    .text([bill.vendor && bill.category, bill.noBill && 'No paper bill'].filter(Boolean).join('   |   ') || ' ');

  heading(doc, 'Items');
  drawTable(doc, [
    { label: 'Item', width: 235 }, { label: 'Qty', width: 55, align: 'right' }, { label: 'Unit', width: 60 },
    { label: 'Rate', width: 75, align: 'right' }, { label: 'Amount', width: 90, align: 'right' },
  ], [
    ...bill.items.map((i) => [i.name, showQty(i.qty), i.unit, rupees(i.rate), rupees(i.amount)]),
    ['Total', '', '', '', rupees(bill.total)],
  ]);

  heading(doc, 'Paid by');
  const missing = bill.total - bill.payments.reduce((sum, p) => sum + p.amount, 0);
  drawTable(doc, [{ label: 'Person', width: 350 }, { label: 'Amount', width: 165, align: 'right' }], [
    ...bill.payments.map((p) => [p.person, rupees(p.amount)]),
    ...(missing > 0.004 ? [['Payer not recorded', rupees(missing)]] : []),
  ], 'Nobody recorded.');

  if (bill.notes) {
    heading(doc, 'Notes');
    doc.font('regular').fontSize(10).fillColor(INK).text(bill.notes, MARGIN);
  }
  if (bill.photoId) drawPhoto(doc, await loadPhoto(bill.photoId));
}

// Writes straight to the reply and loads one photo at a time, because the finished
// file can be larger than Vercel allows for a reply sent in one piece.
// `overview` adds a first page with totals; without it only the bills are printed.
export async function writeBillsReport(output, { site, bills, overview, loadPhoto }) {
  const doc = newDocument(`Bills ${site.name}`, { autoFirstPage: false });
  let pages = 0;
  doc.on('pageAdded', () => pageNumber(doc, ++pages));
  doc.pipe(output);
  const done = finished(output, { readable: false });
  done.catch(() => {}); // reported by the await below

  if (overview) {
    doc.addPage();
    const total = bills.reduce((sum, b) => sum + b.total, 0);
    banner(doc, `${site.name}   |   Bills   |   ${overview.period}`, rupees(total));
    doc.font('regular').fontSize(10).fillColor(MUTED).text(`${bills.length} ${bills.length === 1 ? 'bill' : 'bills'}, ${rupees(total)} in total`, MARGIN);

    heading(doc, overview.allBills ? 'Who needs to be paid back' : 'Who paid for these bills');
    const missing = overview.incomplete.reduce((sum, b) => sum + b.missing, 0);
    if (overview.allBills) {
      drawTable(doc, [
        { label: 'Person', width: 215 }, { label: 'Paid for bills', width: 100, align: 'right' },
        { label: 'Paid back', width: 100, align: 'right' }, { label: 'To be paid', width: 100, align: 'right' },
      ], [
        ...overview.people.map((p) => [p.name, rupees(p.paid), rupees(p.repaid), p.owed < 0 ? `${rupees(-p.owed)} overpaid` : rupees(p.owed)]),
        ...(missing ? [['Payer not recorded', rupees(missing), '', '']] : []),
      ], 'No payments recorded.');
    } else {
      drawTable(doc, [{ label: 'Person', width: 350 }, { label: 'Paid', width: 165, align: 'right' }], [
        ...overview.people.map((p) => [p.name, rupees(p.paid)]),
        ...(missing ? [['Payer not recorded', rupees(missing)]] : []),
      ], 'No payments recorded.');
    }

    heading(doc, 'List of bills');
    drawTable(doc, [
      { label: 'Date', width: 65 }, { label: 'Shop', width: 170 }, { label: 'Paid by', width: 130 },
      { label: 'Photo', width: 50 }, { label: 'Amount', width: 100, align: 'right' },
    ], bills.map((b) => [showDay(b.date), b.vendor || b.category, b.payments.map((p) => p.person).join(', ') || 'Not recorded', b.photoId ? 'Yes' : b.noBill ? 'No bill' : 'No', rupees(b.total)]),
    'No bills in this period.');
  }

  for (const bill of bills) {
    if (output.destroyed) break; // the download was cancelled
    doc.addPage();
    await drawBill(doc, site, bill, loadPhoto);
  }
  doc.end();
  await done;
}
