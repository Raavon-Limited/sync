/**
 * Shrinking an uploaded image in the browser before it is stored.
 *
 * WHY EVERY PUBLIC UPLOAD GOES THROUGH THIS
 *   The site serves images as the files they are (no Vercel resizing, see
 *   ./image-loader.ts), so whatever is stored is what every visitor downloads.
 *   A 3MB phone photo as a 300px storefront tile is 3MB per visitor, on the
 *   mobile data most of them are on. Capping the long side at 1600px and
 *   saving as WebP usually lands a phone photo at 100-300KB.
 *
 * WHY THIS IS NOT ../modules/hostels/compress.ts
 *   That one re-encodes to JPEG, which is right for photos of rooms but turns
 *   the transparent corners of a logo black. This keeps transparency (WebP
 *   carries alpha) and is shared by the uploads that can be logos: vendor
 *   images, article covers, chat photos.
 *
 * IT NEVER BLOCKS AN UPLOAD
 *   Every path that cannot help returns the ORIGINAL file: a GIF (may be
 *   animated), an SVG, a format this browser cannot decode (HEIC in Chrome), a
 *   canvas that fails, or a re-encode that came out no smaller. A slow upload
 *   is a nuisance; a refused one is a vendor who cannot finish their listing.
 *   It is also a no-op outside a browser, so importing it from a module that
 *   the server also loads is harmless.
 */

/** The long edge a page ever shows an uploaded photo at. */
export const UPLOAD_MAX_SIDE = 1600;
/** Re-encode quality: clean for photos and logos at this scale. */
const QUALITY = 0.82;

/**
 * A smaller copy of `file` (WebP, long side at most `maxSide`), or `file`
 * itself when shrinking would not help or did not work. Never throws.
 */
export async function shrinkImage(
  file: File,
  { maxSide = UPLOAD_MAX_SIDE, quality = QUALITY }: { maxSide?: number; quality?: number } = {},
): Promise<File> {
  if (typeof document === 'undefined') return file;
  if (!file.type.startsWith('image/') || /gif|svg/.test(file.type)) return file;

  let bitmap: ImageBitmap;
  try {
    // from-image: a portrait phone photo stores its rotation as EXIF, and
    // without this it would be saved on its side.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return file;
  }

  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const toBlob = (type: string) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    let blob = await toBlob('image/webp');
    // Older Safari cannot encode WebP and silently hands back a PNG. Fall back
    // to PNG where the picture may be transparent (a logo), JPEG otherwise.
    if (!blob || blob.type !== 'image/webp') {
      blob = await toBlob(/png|webp|avif/.test(file.type) ? 'image/png' : 'image/jpeg');
    }
    // Keeping whichever is smaller means this can only ever help: an already
    // optimised small image can re-encode larger.
    if (!blob || blob.size >= file.size) return file;

    const ext = blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg';
    const name = `${file.name.replace(/\.[^./]+$/, '') || 'image'}.${ext}`;
    return new File([blob], name, { type: blob.type, lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    bitmap.close();
  }
}
