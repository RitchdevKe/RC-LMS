import path from 'node:path';

// Keep only the final path segment of a client-supplied file name (handling / and \),
// drop control characters, leading dots and anything outside a small safe set.
export function safeUploadName(raw: unknown, fallback = 'document'): string {
  const base = path.posix.basename(path.win32.basename(String(raw ?? '').trim()));
  const clean = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^A-Za-z0-9._\- ()]/g, '_')
    .replace(/^[.\s]+/, '')
    .slice(-150);
  return clean || fallback;
}
