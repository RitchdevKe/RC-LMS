import { strToU8, zipSync } from 'fflate';

type Cell = string | number;
const xml = (s: string) =>
  s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// Inline strings preserve leading zeroes in identifiers and never execute as formulas.
export function workbook(name: string, rows: Cell[][]) {
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationships = (type: string, target: string) =>
    strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`,
    );
  const column = (n:number) => {
    let name='';
    while(n>0){n--;name=String.fromCharCode(65+n%26)+name;n=Math.floor(n/26);}
    return name;
  };
  const data = rows
    .map(
      (row, i) =>
        `<row r="${i + 1}">` +
        row
          .map((c,j) => {
            const ref=column(j+1)+(i+1);
            return typeof c==='number' ? `<c r="${ref}"><v>${c}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(c)}</t></is></c>`;
          })
          .join('') +
        '</row>',
    )
    .join('');
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ),
    '_rels/.rels': relationships('officeDocument', 'xl/workbook.xml'),
    'xl/workbook.xml': strToU8(
      `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="Records" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': relationships('worksheet', 'worksheets/sheet1.xml'),
    'xl/worksheets/sheet1.xml': strToU8(
      `<worksheet xmlns="${sheet}"><cols><col min="1" max="${rows[0].length}" width="24" customWidth="1"/></cols><sheetData>${data}</sheetData></worksheet>`,
    ),
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(
    new Blob([new Uint8Array(bytes)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
  );
  a.download = name + '.xlsx';
  a.hidden=true;
  document.body.appendChild(a);
  try { a.click(); }
  finally { a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000); }
}

export async function report(rows: Cell[][]) {
  const { jsPDF } = await import('jspdf');
  const { autoTable } = await import('jspdf-autotable');
  const pdf = new jsPDF({ orientation: 'landscape', format: 'a3' });
  pdf.text('MKASH   /   Salary advance transactions   /   KES', 12, 14);
  autoTable(pdf, {
    head: [rows[0]],
    body: rows.slice(1),
    startY: 20,
    styles: { fontSize: 7, overflow: 'linebreak' },
    headStyles: { fillColor: [4, 77, 191] },
  });
  pdf.save('transactions.pdf');
}
