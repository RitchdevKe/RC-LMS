export function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (value: string | number) => {
    let text = String(value ?? '');
    // Stop a spreadsheet from running text as a formula.
    if (typeof value === 'string' && /^[\s]*[=+@-]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  const csv = [headers.map(esc).join(','), ...rows.map((row) => row.map(esc).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export type WebsiteEnquiry = { when: string; type: string; name: string; company: string; email: string; phone: string; message: string };

// The company test runs before the name test, so "Company name" is read as the company.
const COLUMNS: Array<[keyof WebsiteEnquiry, RegExp]> = [
  ['when', /when|date|created|submitted|time/i],
  ['email', /e-?mail/i],
  ['phone', /phone|mobile|^tel/i],
  ['company', /company|business|organi[sz]ation|employer/i],
  ['type', /type|product|service|interest|category/i],
  ['message', /message|comment|details|notes|description/i],
  ['name', /name|contact/i],
];

/** Reads the website's exported enquiries. Columns it does not know are kept inside the message. */
export function websiteEnquiries(rows: string[][]): WebsiteEnquiry[] {
  const headers = (rows[0] || []).map((h) => h.replace(/^\uFEFF/, '').trim());
  const used = new Set<keyof WebsiteEnquiry>();
  const map = headers.map((h) => {
    const hit = /^id$/i.test(h) ? undefined : COLUMNS.find(([key, test]) => !used.has(key) && test.test(h))?.[0];
    if (hit) used.add(hit);
    return hit;
  });
  if (!used.has('when') || !used.has('name') || !(used.has('email') || used.has('phone')))
    throw new Error('This file needs columns for the date, the name, and an email or phone number.');
  return rows.slice(1).map((cells) => {
    const out: WebsiteEnquiry = { when: '', type: '', name: '', company: '', email: '', phone: '', message: '' };
    const extra: string[] = [];
    headers.forEach((h, i) => {
      const value = (cells[i] || '').trim().replace(/^'(?=[=+@-])/, '');
      if (map[i]) out[map[i]!] = value;
      else if (value && !/^id$/i.test(h)) extra.push(`${h}: ${value}`);
    });
    const when = new Date(out.when);
    out.when = Number.isFinite(when.getTime()) ? when.toISOString() : '';
    out.message = [out.message, ...extra].filter(Boolean).join('\n').slice(0, 4000);
    return out;
  });
}
