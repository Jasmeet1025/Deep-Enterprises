import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';

// This font covers English and Hindi/Marathi, so item names print correctly in either.
const REGULAR = fileURLToPath(new URL('../assets/fonts/NotoSansDevanagari-Regular.ttf', import.meta.url));
const BOLD = fileURLToPath(new URL('../assets/fonts/NotoSansDevanagari-Bold.ttf', import.meta.url));

const MARGIN = 40;
const INK = '#1c2430';
const MUTED = '#5b6675';

const showDay = (d) => d.split('-').reverse().join('/');
const showQty = (n) => String(Math.round(n * 1000) / 1000);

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
    const doc = new PDFDocument({
      size: 'A4', margin: MARGIN, bufferPages: true, font: REGULAR,
      info: { Title: `Inventory ${site.name} ${date}`, Author: 'Deep Enterprises' },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('regular', REGULAR);
    doc.registerFont('bold', BOLD);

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
