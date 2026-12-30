import type { jsPDF as Doc } from 'jspdf';
import { barcode, type StatementModel } from './model';
import { instalmentStatus, type InstalmentRow } from '../InstalmentPlan';
import { formatKes } from '../../types';

type Rgb = [number, number, number];
const INK: Rgb = [15, 27, 61], MUTED: Rgb = [74, 88, 120], LINE: Rgb = [220, 228, 242], SOFT: Rgb = [247, 249, 254], WHITE: Rgb = [255, 255, 255];
const GOOD: Rgb = [18, 100, 48], BAD: Rgb = [180, 35, 24], NAVY: Rgb = [22, 46, 110], PALE: Rgb = [230, 238, 253];
// The PDF's built-in fonts cover Western characters only, so look-alikes are swapped for plain ones.
const safe = (s: string) => String(s).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\u2013/g, '-').replace(/[\u00a0\u202f]/g, ' ').replace(/ • /g, ' · ');

export async function picture(url: string) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, 900 / img.naturalWidth), canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  return { data: canvas.toDataURL('image/png'), ratio: canvas.width / canvas.height };
}

export async function statementPdf(m: StatementModel): Promise<Doc> {
  const [{ jsPDF }, { autoTable }, logo] = await Promise.all([import('jspdf'), import('jspdf-autotable'), picture(m.company.logo).catch(() => null)]);
  const doc = new jsPDF({ unit: 'pt', format: 'a4', compress: true });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), X = 40, R = W - X, FULL = R - X, FOOT = 46;
  const font = (size: number, bold = false) => doc.setFont('helvetica', bold ? 'bold' : 'normal').setFontSize(size);
  const say = (text: string, x: number, y: number, size: number, color: Rgb, bold = false, align: 'left' | 'right' | 'center' = 'left') => {
    font(size, bold);
    doc.setTextColor(...color);
    doc.text(safe(text), x, y, { align });
  };
  const wrap = (text: string, width: number, size: number, bold = false): string[] => { font(size, bold); return doc.splitTextToSize(safe(text), width); };
  const box = (x: number, y: number, w: number, h: number, fill: Rgb = WHITE, edge: Rgb = LINE) => {
    doc.setFillColor(...fill); doc.setDrawColor(...edge); doc.setLineWidth(0.7);
    doc.roundedRect(x, y, w, h, 6, 6, 'FD');
  };
  const pill = (x: number, y: number, w: number, h: number, fill: Rgb) => { doc.setFillColor(...fill); doc.roundedRect(x, y, w, h, h / 2, h / 2, 'F'); };
  const label = (text: string, x: number, y: number, color: Rgb = MUTED) => say(text.toUpperCase(), x, y, 7, color, true);

  // Header band. Drawn as shapes, so its colour prints whatever the printer settings.
  const TOP = 102, MID = TOP / 2;
  for (let i = 0; i < 160; i++) {
    const t = i / 159;
    doc.setFillColor(Math.round(22 - 21 * t), Math.round(46 + 27 * t), Math.round(110 + 87 * t));
    doc.rect((W * i) / 160, 0, W / 160 + 1, TOP, 'F');
  }
  doc.setFillColor(31, 157, 69);
  doc.rect(0, TOP, W, 3, 'F');
  let left = X;
  if (logo) {
    const own = m.company.logo.startsWith('data:'); // An uploaded logo may be dark, so it sits on white.
    const w = Math.min(own ? 80 : 122, 62 * logo.ratio), h = w / logo.ratio;
    if (own) { doc.setFillColor(...WHITE); doc.roundedRect(X, MID - h / 2 - 8, w + 16, h + 16, 8, 8, 'F'); }
    doc.addImage(logo.data, 'PNG', X + (own ? 8 : 0), MID - h / 2, w, h);
    left += w + (own ? 32 : 18);
  }
  const room = 372 - left;
  const name = wrap(m.company.name, room, 13, true).slice(0, 2), about = m.company.lines.flatMap((l) => wrap(l, room, 8)).slice(0, 5);
  let y = MID - (name.length * 15 + about.length * 11) / 2 + 11;
  for (const l of name) { say(l, left, y, 13, [123, 228, 149], true); y += 15; }
  for (const l of about) { say(l, left, y, 8, PALE); y += 11; }
  say(m.product.toUpperCase(), R, 27, 7.5, [189, 241, 197], true, 'right');
  say(m.combined ? 'ADVANCE STATEMENT' : 'LOAN STATEMENT', R, 46, m.combined ? 13 : 16, WHITE, true, 'right');
  say('As at ' + m.asOf, R, 60, 8.5, PALE, false, 'right');
  const tone = m.status.tone === 'good' ? GOOD : m.status.tone === 'bad' ? BAD : NAVY;
  font(7.5, true);
  const badge = doc.getTextWidth(m.status.text) + 20;
  pill(R - badge, 69, badge, 17, WHITE);
  say(m.status.text, R - badge / 2, 80.3, 7.5, tone, true, 'center');

  // Who it is for, and the statement details.
  y = TOP + 17;
  const half = (FULL - 14) / 2;
  const owner = wrap(m.owner, half - 28, 12.5, true), under = m.ownerLines.flatMap((l) => wrap(l, half - 28, 8.5));
  const details = m.details.map(([k, v]) => ({ k, lines: wrap(v, half - 104, 8.5, true) }));
  const tall = Math.max(36 + owner.length * 15 + under.length * 12, 32 + details.reduce((n, d) => n + d.lines.length * 13, 0));
  box(X, y, half, tall, SOFT);
  box(X + half + 14, y, half, tall, SOFT);
  label('Prepared for', X + 14, y + 18);
  label('Statement details', X + half + 28, y + 18);
  let a = y + 36, b = y + 34;
  for (const l of owner) { say(l, X + 14, a, 12.5, INK, true); a += 15; }
  for (const l of under) { say(l, X + 14, a, 8.5, MUTED); a += 12; }
  for (const d of details) {
    say(d.k, X + half + 28, b, 8.5, MUTED);
    for (const l of d.lines) { say(l, X + half + 104, b, 8.5, INK, true); b += 13; }
  }
  y += tall + 10;

  const mint: Rgb = [241, 252, 242], mintEdge: Rgb = [164, 224, 177], due = m.owing ? BAD : GOOD;
  const looks: Array<{ ink: Rgb; fill: Rgb; edge: Rgb }> = [{ ink: INK, fill: WHITE, edge: LINE }, { ink: NAVY, fill: [241, 246, 255], edge: [197, 214, 245] },
    { ink: GOOD, fill: mint, edge: mintEdge }, m.owing ? { ink: BAD, fill: [255, 245, 246], edge: [246, 196, 206] } : { ink: GOOD, fill: mint, edge: mintEdge }];
  const tile = (FULL - 30) / 4;
  m.tiles.forEach(([k, v], i) => {
    const x = X + i * (tile + 10), look = looks[i];
    box(x, y, tile, 46, look.fill, look.edge);
    label(k, x + 10, y + 17, i ? look.ink : MUTED);
    font(12.5, true);
    say(v, x + 10, y + 35, Math.min(12.5, (12.5 * (tile - 20)) / doc.getTextWidth(v)), look.ink, true);
  });
  y += 56;
  for (const bar of m.bars) {
    box(X, y, FULL, 45);
    label(bar.title, X + 14, y + 15);
    say(bar.right, R - 14, y + 15, 8.5, MUTED, false, 'right');
    pill(X + 14, y + 20, FULL - 28, 6, [230, 236, 247]);
    if (bar.pct) pill(X + 14, y + 20, Math.max(6, ((FULL - 28) * bar.pct) / 100), 6, bar.good ? [31, 157, 69] : [245, 158, 11]);
    say(bar.left, X + 14, y + 37, 8, INK, true);
    say(bar.note, R - 14, y + 37, 8, bar.good && m.owing ? BAD : MUTED, false, 'right');
    y += 52;
  }

  const right = { halign: 'right' as const };
  const body: any[] = [];
  for (const mth of m.months) {
    body.push([{ content: mth.name.toUpperCase(), colSpan: 6, styles: { fillColor: [238, 243, 253], textColor: NAVY, fontStyle: 'bold', fontSize: 7.5 } }]);
    for (const l of mth.lines) body.push([l.date, safe(l.text), safe(l.ref), { content: l.debit, styles: right }, { content: l.credit, styles: { ...right, textColor: GOOD } }, { content: l.balance, styles: { ...right, fontStyle: 'bold' } }]);
    if (mth.closing) body.push([{ content: 'Closing balance · ' + mth.name, colSpan: 5, styles: { fontStyle: 'bolditalic', textColor: MUTED } }, { content: mth.closing, styles: { ...right, fontStyle: 'bold' } }]);
  }
  if (!body.length) body.push([{ content: 'No posted activity on this loan yet.', colSpan: 6, styles: { halign: 'center', textColor: MUTED, cellPadding: 14 } }]);
  m.totals.forEach(([k, v], i) => body.push([{ content: k, colSpan: 4, styles: { fontStyle: 'bold', fillColor: SOFT, fontSize: 9 } }, { content: v, colSpan: 2, styles: { ...right, fontStyle: 'bold', fillColor: SOFT, fontSize: 9, textColor: i ? GOOD : INK } }]));
  const last = { fillColor: m.owing ? [255, 241, 243] : [227, 248, 231], textColor: due, fontStyle: 'bold', cellPadding: 10 };
  body.push([{ content: m.result[0].toUpperCase(), colSpan: 4, styles: { ...last, fontSize: 11 } }, { content: m.result[1], colSpan: 2, styles: { ...last, ...right, fontSize: 12 } }]);
  autoTable(doc, {
    startY: y + 2, margin: { left: X, right: X, top: 50, bottom: FOOT + 10 }, theme: 'plain', rowPageBreak: 'avoid', showHead: 'everyPage',
    head: [(m.combined ? ['REQUEST','ADVANCE / ACCOUNT','REFERENCES','ADVANCED','RECOVERED','DUE'] : ['DATE', 'DESCRIPTION', 'REFERENCE', 'CHARGED', 'PAID', 'BALANCE']).map((content, i) => ({ content, styles: i > 2 ? right : {} }))],
    body,
    headStyles: { fillColor: SOFT, textColor: MUTED, fontStyle: 'bold', fontSize: 7 },
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: { top: 5, bottom: 5, left: 6, right: 6 }, textColor: INK, lineColor: LINE, lineWidth: { bottom: 0.6 }, overflow: 'linebreak', valign: 'middle' },
    columnStyles: { 0: { cellWidth: 58 }, 2: { cellWidth: 101 }, 3: { cellWidth: 70 }, 4: { cellWidth: 74 }, 5: { cellWidth: 74 } },
  });
  y = (doc as any).lastAutoTable.finalY + 12;
  if (m.plan) {
    const kes = (cents: number) => formatKes(cents).slice(4), rows: InstalmentRow[] = m.plan.rows, fee = rows.some((r) => r.maintenanceCents), end = fee ? 9 : 8;
    if (y + 110 > H - FOOT - 8) { doc.addPage(); y = 54; }
    label('Monthly instalments (KES)', X, y + 8, NAVY);
    autoTable(doc, {
      startY: y + 15, margin: { left: X, right: X, top: 50, bottom: FOOT + 10 }, theme: 'plain', rowPageBreak: 'avoid', showHead: 'everyPage',
      head: [['#', 'DUE DATE', 'LOAN BALANCE', 'PRINCIPAL', 'INTEREST', ...(fee ? ['MAINT. FEE'] : []), 'EXPECTED', 'PAID', 'STILL DUE', 'STATUS'].map((content, i) => ({ content, styles: i > 1 && i < end ? right : {} }))],
      body: [...rows.map((r) => [String(r.instalmentNo), r.dueDate.split('-').reverse().join('/'), ...[r.openingBalanceCents, r.principalCents, r.interestCents - (r.maintenanceCents ?? 0), ...(fee ? [r.maintenanceCents ?? 0] : []), r.totalDueCents, r.paidCents, r.shortfallCents ?? 0].map((v) => ({ content: kes(v), styles: right })),
        { content: safe(instalmentStatus(r).text), styles: { textColor: r.status === 'PAID' ? GOOD : r.daysLate ? BAD : INK } }]),
        ['', 'Total', '', '', '', ...(fee ? [''] : []), ...[m.plan.totalExpectedCents, m.plan.totalPaidCents, m.plan.remainingCents].map((v) => ({ content: kes(v), styles: right })), ''].map((c: any) => (typeof c === 'string' ? { content: c, styles: { fontStyle: 'bold', fillColor: SOFT } } : { ...c, styles: { ...c.styles, fontStyle: 'bold', fillColor: SOFT } }))] as any,
      headStyles: { fillColor: SOFT, textColor: MUTED, fontStyle: 'bold', fontSize: 6.5 },
      styles: { font: 'helvetica', fontSize: 7.5, cellPadding: { top: 4, bottom: 4, left: 4, right: 4 }, textColor: INK, lineColor: LINE, lineWidth: { bottom: 0.6 }, valign: 'middle' },
      columnStyles: { 0: { cellWidth: 18 }, [end]: { cellWidth: fee ? 80 : 92 } },
    });
    y = (doc as any).lastAutoTable.finalY + 12;
  }
  const need = (h: number) => { if (y + h > H - FOOT - 8) { doc.addPage(); y = 54; } };
  for (const use of m.uses) {
    const lines = wrap(use, FULL, 8);
    need(lines.length * 11);
    for (const l of lines) { say(l, X, y + 6, 8, MUTED); y += 11; }
  }
  if (m.uses.length) y += 8;

  const codeW = 168, payW = FULL - codeW - 12;
  const lead = wrap(m.how.lead, payW - 28, 10.5, true), text = wrap(m.how.text, payW - 28, 8.5), ask = m.company.contact ? wrap('Questions? ' + m.company.contact, payW - 28, 8) : [];
  const h = Math.max(84, 44 + lead.length * 13 + (text.length + ask.length) * 11);
  need(h + 52);
  box(X, y, payW, h, SOFT);
  box(R - codeW, y, codeW, h);
  label(m.owing ? 'How to pay' : 'Account status', X + 14, y + 18);
  let p = y + 35;
  for (const l of lead) { say(l, X + 14, p, 10.5, m.owing ? NAVY : GOOD, true); p += 13; }
  for (const l of text) { say(l, X + 14, p, 8.5, INK); p += 11; }
  p += 4;
  for (const l of ask) { say(l, X + 14, p, 8, MUTED); p += 11; }
  const code = barcode(m.reference), unit = (codeW - 24) / code.width, mid = y + h / 2;
  say('STATEMENT REFERENCE', R - codeW / 2, mid - 26, 7, MUTED, true, 'center');
  doc.setFillColor(14, 31, 77);
  for (const [at, w] of code.bars) doc.rect(R - codeW + 12 + at * unit, mid - 18, w * unit, 34, 'F');
  say(m.reference, R - codeW / 2, mid + 28, 7, MUTED, false, 'center');
  y += h + 38;
  doc.setDrawColor(...LINE); doc.setLineWidth(1);
  doc.line(X, y, X + half, y);
  doc.line(X + half + 14, y, R, y);
  label('Prepared by · ' + m.company.name, X, y + 12);
  label('Received by · Customer', X + half + 14, y + 12);

  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    if (i > 1) {
      say(m.company.name, X, 30, 8.5, NAVY, true);
      const [who, more] = wrap(m.owner, 230, 8);
      say(`${who}${more ? '...' : ''} · ${m.combined ? m.reference : 'Loan account ' + m.account}`, R, 30, 8, MUTED, false, 'right');
      doc.setDrawColor(...LINE); doc.setLineWidth(0.7); doc.line(X, 38, R, 38);
    }
    if (m.status.tone !== 'plain') {
      doc.saveGraphicsState();
      doc.setGState(doc.GState({ opacity: 0.06 }));
      font(96, true);
      doc.setTextColor(...tone);
      const span = doc.getTextWidth(m.status.text), turn = (24 * Math.PI) / 180;
      doc.text(m.status.text, W / 2 - (span / 2) * Math.cos(turn), H * 0.6 + (span / 2) * Math.sin(turn), { angle: 24 });
      doc.restoreGraphicsState();
    }
    doc.setDrawColor(...LINE); doc.setLineWidth(0.7); doc.line(X, H - FOOT, R, H - FOOT);
    say(`Generated on ${m.asOf} · Computer generated, no signature required`, X, H - FOOT + 14, 7.5, MUTED);
    if (m.company.legal) say(m.company.legal, X, H - FOOT + 25, 7.5, MUTED);
    say(`Page ${i} of ${pages}`, R, H - FOOT + 14, 7.5, MUTED, false, 'right');
  }
  doc.setProperties({ title: m.file, author: m.company.name, subject: m.reference });
  return doc;
}
