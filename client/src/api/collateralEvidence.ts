import { apiFetch } from './client';

export async function downloadCollateralEvidence(assetId: string, documentId: string): Promise<void> {
  const file = await apiFetch<{ fileBase64: string; fileName: string }>(`/credit/assets/${assetId}/documents/${documentId}/file`);
  const data = Uint8Array.from(atob(file.fileBase64), (ch) => ch.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = file.fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
