import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const WORTH_SHRINKING = 2 * 1024 * 1024;
// The web server gives up on a request after 60 seconds.
const TIME_LIMIT_MS = 45_000;

export type StoredUpload = { bytes: Buffer; compressedFrom?: { bytes: number; sha256: string } };

function run(program: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, out) => (error ? reject(error) : resolve(out)));
  });
}

function jpegSize(jpeg: Buffer): { width: number; height: number; colours: number } {
  for (let at = 2; at + 9 < jpeg.length && jpeg[at] === 0xff; ) {
    const marker = jpeg[at + 1];
    if (marker >= 0xc0 && marker <= 0xc2) return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7), colours: jpeg[at + 9] };
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  throw Error('Not a readable JPEG page');
}

/** A PDF with one full-page JPEG per page, the long side the length of A4. */
export function pdfFromJpegs(pages: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (part: string | Buffer) => {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, body: string, stream?: Buffer) => {
    offsets[id] = length;
    add(`${id} 0 obj\n${body}\n`);
    if (stream) { add('stream\n'); add(stream); add('\nendstream\n'); }
    add('endobj\n');
  };
  add('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  pages.forEach((jpeg, i) => {
    const id = 3 + i * 3;
    const { width, height, colours } = jpegSize(jpeg);
    const scale = 842 / Math.max(width, height);
    const w = (width * scale).toFixed(2), h = (height * scale).toFixed(2);
    const draw = Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /P Do Q`);
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /P ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`);
    object(id + 1, `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${colours === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>`, jpeg);
    object(id + 2, `<< /Length ${draw.length} >>`, draw);
  });
  const start = length;
  add(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) add(`${String(offset).padStart(10, '0')} 00000 n \n`);
  add(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
  return Buffer.concat(parts);
}

async function shrinkScan(bytes: Buffer, deadline: number): Promise<Buffer | null> {
  const left = () => {
    const ms = deadline - Date.now();
    if (ms < 1000) throw Error('Out of time');
    return ms;
  };
  left();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mkash-upload-'));
  try {
    const source = path.join(dir, 'in.pdf');
    await fs.writeFile(source, bytes, { mode: 0o600 });
    const info = await run('pdfinfo', [source], left());
    const count = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
    if (!count || !/^Encrypted:\s+no/m.test(info)) return null;
    // Redrawing pages as pictures would lose real text, so only scans are shrunk.
    const text = await run('pdftotext', [source, '-'], left());
    if (text.split('\f').some((page) => page.replace(/\s/g, '').length > 100)) return null;
    await run('pdftoppm', ['-jpeg', '-jpegopt', 'quality=80', '-scale-to', '2000', source, path.join(dir, 'page')], left());
    const names = (await fs.readdir(dir)).filter((name) => name.endsWith('.jpg')).sort();
    if (names.length !== count) return null;
    return pdfFromJpegs(await Promise.all(names.map((name) => fs.readFile(path.join(dir, name)))));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Shrinks a large scanned PDF before it is stored. Signed, locked and text PDFs, and every other
 * kind of file, are kept exactly as sent, as is anything that cannot be shrunk well or in time.
 */
export async function compressUpload(bytes: Buffer): Promise<StoredUpload> {
  if (bytes.length < WORTH_SHRINKING || bytes.subarray(0, 5).toString() !== '%PDF-') return { bytes };
  if (bytes.includes('/ByteRange') || bytes.includes('/EmbeddedFile')) return { bytes };
  const deadline = Date.now() + TIME_LIMIT_MS;
  // One at a time, so several uploads together cannot tie up the server.
  const job = queue.then(() => shrinkScan(bytes, deadline)).catch(() => null);
  queue = job;
  const smaller = await job;
  if (!smaller || smaller.length > bytes.length * 0.8) return { bytes };
  return { bytes: smaller, compressedFrom: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
}
