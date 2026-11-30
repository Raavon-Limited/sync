/**
 * The site-wide next/image loader (next.config.ts -> images.loaderFile).
 *
 * WHY THERE IS NO VERCEL IMAGE OPTIMIZATION
 *   The default loader sends every <Image> through /_next/image, and each new
 *   size of each photo is one "transformation". The owner's Vercel Hobby plan
 *   allows 5,000 a month, SHARED by every project on the account, and once
 *   they run out any image that is not already cached stops loading: blank
 *   hostel cards and empty storefronts, with nothing in our code to show why.
 *   `minimumCacheTTL` only slowed the burn; it did not stop it.
 *
 * SO EVERY IMAGE IS SERVED AS THE FILE IT IS, which means the files have to be
 * a sensible size before anyone sees them:
 *   - uploads are shrunk in the browser before they are stored
 *     (src/lib/shrink-image.ts, src/modules/hostels/compress.ts)
 *   - bundled images in src/assets are WebP, at most 1600px on the long side
 *   - photos stored before this change: scripts/shrink-stored-images.mjs
 *
 * WHY `images.unoptimized` WAS NOT USED INSTEAD
 *   It switches the loader off altogether, including a `loader` prop on a
 *   single <Image>, so there would be nowhere to hook a smarter choice later.
 *
 * THE "#w=" FRAGMENT
 *   next/image warns in development when a loader ignores the width it asked
 *   for. A fragment never reaches the server, so the browser fetches (and
 *   caches) the same file for every width, and the warning stays quiet.
 */
import type { ImageLoaderProps } from 'next/image';

export default function imageLoader({ src, width }: ImageLoaderProps): string {
  return src.includes('#') ? src : `${src}#w=${width}`;
}
