export function readRosterCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let quoteClosed = false;
  const endField = () => {
    fields.push(field.trim());
    field = '';
    quoteClosed = false;
  };
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (csv[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; quoteClosed = true; }
    } else if (c === ',') endField();
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && csv[i + 1] === '\n') i++;
      endField();
      if (fields.some(Boolean)) rows.push(fields);
      fields = [];
    } else if (c === '"' && !field && !quoteClosed) quoted = true;
    else if (c === '"' || (quoteClosed && !/\s/.test(c))) throw new Error('Invalid quoted CSV field.');
    else field += c;
  }
  if (quoted) throw new Error('Close the quoted CSV field before confirming.');
  endField();
  if (fields.some(Boolean)) rows.push(fields);
  return rows;
}
