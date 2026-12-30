/** The largest document anyone can upload. Keep in step with server/src/domain/uploadLimit.ts. */
export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

const LONG_SIDE = 2600;

/** Shrinks a large photo to a clear, readable JPEG. Anything else, or a photo that gains little, is sent as it is. */
async function shrinkPhoto(file: File): Promise<File> {
  if (file.size < 1024 * 1024 || !/\.(jpe?g|png|webp)$/i.test(file.name)) return file;
  try {
    const photo = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, LONG_SIDE / Math.max(photo.width, photo.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(photo.width * scale);
    canvas.height = Math.round(photo.height * scale);
    const draw = canvas.getContext('2d')!;
    draw.fillStyle = '#fff';
    draw.fillRect(0, 0, canvas.width, canvas.height);
    draw.imageSmoothingQuality = 'high';
    draw.drawImage(photo, 0, 0, canvas.width, canvas.height);
    photo.close();
    const smaller = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.85));
    if (!smaller || smaller.size > file.size * 0.8) return file;
    return new File([smaller], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

/** Reads a chosen file ready to send, shrinking large photos first. The server shrinks scanned PDFs. */
export async function readUpload(original: File): Promise<{ fileName: string; mimeType: string; contentBase64: string }> {
  const file = await shrinkPhoto(original);
  const contentBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${original.name}. Choose it again.`));
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.readAsDataURL(file);
  });
  return { fileName: file.name, mimeType: file.type || 'application/octet-stream', contentBase64 };
}
