/**
 * Shrinks the photos that were stored BEFORE uploads were shrunk in the
 * browser, and points the database at the smaller copies.
 *
 *   node scripts/shrink-stored-images.mjs           # dry run: reads only, writes nothing
 *   node scripts/shrink-stored-images.mjs --write   # make the copies and swap the links
 *
 * WHY THIS EXISTS
 *   The site no longer resizes images through Vercel (src/lib/image-loader.ts):
 *   every image is served as the stored file. New uploads are shrunk before they
 *   leave the browser (src/lib/shrink-image.ts), but the photos already in
 *   storage went up at camera size, so a storefront tile could still be a 3MB
 *   download. This makes a WebP copy of each, at most 1600px on the long side,
 *   and saves its link in place of the old one.
 *
 * WHAT IT NEVER DOES
 *   - Overwrite or delete an original. The copy is a NEW object next to it
 *     (`<name>-w1600.webp`, upsert off), so the old link keeps working for
 *     anything that still holds it: an email already sent, a cached page.
 *   - Change a row whose value moved on since it was read. Each update is
 *     conditional on the old link still being there.
 *   - Swap a link without a record of it. --write saves every planned change to
 *     backups/ BEFORE touching anything; that file is how to undo it.
 *   - Touch verification evidence (verification_visits photos and selfies, the
 *     private verification-docs bucket). Those are records of what an agent or
 *     applicant submitted, reviewed by staff only, and stay exactly as filed.
 *
 * Re-running is safe: links already pointing at a copy are skipped, and a copy
 * that already exists is reused rather than uploaded again.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';

// Load .env.local into process.env without a dependency (as seed-admins.ts).
for (const line of readFileSync(join(process.cwd(), '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVER_ROLE_KEY;
if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVER_ROLE_KEY in .env.local');
  process.exit(1);
}

const WRITE = process.argv.includes('--write');
const MAX_SIDE = 1600; // matches UPLOAD_MAX_SIDE in src/lib/shrink-image.ts
const QUALITY = 80;
/** Already this small and no wider than MAX_SIDE: a re-encode is not worth it. */
const SMALL_ENOUGH = 250 * 1024;
/** A copy must save at least this share of the bytes to be worth a swap. */
const MIN_SAVING = 0.2;

/** Every column that holds a public image link shown on the site. */
const COLUMNS = [
  ['articles', 'cover_url'],
  ['banners', 'image_url'],
  ['events', 'cover_url'],
  ['hostel_images', 'url'],
  ['hotspots', 'image_url'],
  ['listings', 'image_url'],
  ['order_items', 'image_url'],
  ['profiles', 'avatar_url'],
  ['services', 'image_url'],
  ['storefronts', 'image_url'],
  ['vendor_profiles', 'cover_url'],
  ['vendor_profiles', 'logo_url'],
];
const BUCKETS = ['public-media', 'listing-media'];
const PUBLIC_PREFIX = '/storage/v1/object/public/';
const COPY_SUFFIX = `-w${MAX_SIDE}.webp`;

const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const host = new URL(url).host;
const fmt = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(2)}MB` : `${Math.round(b / 1024)}KB`);

/** { bucket, path } for one of our own public objects, else null. */
function ownObject(link) {
  try {
    const u = new URL(link);
    if (u.host !== host || !u.pathname.startsWith(PUBLIC_PREFIX)) return null;
    const rest = decodeURIComponent(u.pathname.slice(PUBLIC_PREFIX.length));
    const bucket = rest.slice(0, rest.indexOf('/'));
    if (!BUCKETS.includes(bucket)) return null;
    return { bucket, path: rest.slice(bucket.length + 1) };
  } catch {
    return null;
  }
}

// 1. Every row that holds one of our image links.
const refs = []; // { table, column, id, link, bucket, path }
for (const [table, column] of COLUMNS) {
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from(table)
      .select(`id, ${column}`)
      .not(column, 'is', null)
      .range(from, from + 999);
    if (error) {
      console.error(`Could not read ${table}.${column}:`, error.message);
      process.exit(1);
    }
    for (const row of data) {
      const obj = ownObject(row[column]);
      if (obj) refs.push({ table, column, id: row.id, link: row[column], ...obj });
    }
    if (data.length < 1000) break;
  }
}

// 2. Decide, per stored object, whether a smaller copy is worth making.
const plans = new Map(); // "bucket/path" -> { bucket, path, copyPath, before, after, webp } | { skip }
for (const ref of refs) {
  const id = `${ref.bucket}/${ref.path}`;
  if (plans.has(id)) continue;
  if (ref.path.endsWith(COPY_SUFFIX)) {
    plans.set(id, { skip: 'already a copy' });
    continue;
  }
  const { data: blob, error } = await db.storage.from(ref.bucket).download(ref.path);
  if (error || !blob) {
    plans.set(id, { skip: `could not download (${error?.message ?? 'empty'})` });
    continue;
  }
  if (!/^image\/(jpeg|png|webp|avif)$/.test(blob.type)) {
    plans.set(id, { skip: `not a photo (${blob.type || 'unknown type'})` });
    continue;
  }
  const input = Buffer.from(await blob.arrayBuffer());
  const meta = await sharp(input).metadata();
  const longest = Math.max(meta.width ?? 0, meta.height ?? 0);
  if (input.length <= SMALL_ENOUGH && longest <= MAX_SIDE) {
    plans.set(id, { skip: 'already small', before: input.length });
    continue;
  }
  const webp = await sharp(input)
    .rotate() // EXIF orientation, so a portrait phone photo is not saved on its side
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: QUALITY, alphaQuality: 100, effort: 6 })
    .toBuffer();
  if (webp.length > input.length * (1 - MIN_SAVING)) {
    plans.set(id, { skip: 'a copy would barely be smaller', before: input.length });
    continue;
  }
  const copyPath = ref.path.replace(/\.[^./]+$/, '') + COPY_SUFFIX;
  plans.set(id, {
    bucket: ref.bucket,
    path: ref.path,
    copyPath,
    before: input.length,
    after: webp.length,
    longest,
    webp,
  });
}

// 3. Report.
const changes = refs
  .map((ref) => ({ ref, plan: plans.get(`${ref.bucket}/${ref.path}`) }))
  .filter(({ plan }) => plan && !plan.skip)
  .map(({ ref, plan }) => ({
    table: ref.table,
    column: ref.column,
    id: ref.id,
    old: ref.link,
    new: db.storage.from(plan.bucket).getPublicUrl(plan.copyPath).data.publicUrl,
  }));

const worth = [...plans.values()].filter((p) => !p.skip);
const skipped = [...plans.values()].filter((p) => p.skip);
for (const p of worth)
  console.log(`  ${p.bucket}/${p.path}  ${fmt(p.before)} (${p.longest}px) -> ${fmt(p.after)}`);
const reasons = {};
for (const p of skipped) reasons[p.skip] = (reasons[p.skip] ?? 0) + 1;
const perColumn = {};
for (const c of changes)
  perColumn[`${c.table}.${c.column}`] = (perColumn[`${c.table}.${c.column}`] ?? 0) + 1;
const before = worth.reduce((s, p) => s + p.before, 0);
const after = worth.reduce((s, p) => s + p.after, 0);

console.log(`
${refs.length} image links found in ${COLUMNS.length} columns, pointing at ${plans.size} stored files.
${worth.length} files worth a smaller copy: ${fmt(before)} -> ${fmt(after)}.
${skipped.length} left as they are: ${JSON.stringify(reasons)}
${changes.length} rows would change: ${JSON.stringify(perColumn)}`);

if (!WRITE) {
  console.log('\nDry run: nothing was uploaded or changed. Run again with --write to apply.');
  process.exit(0);
}

// 4. Apply: backup first, then copies, then links.
mkdirSync('backups', { recursive: true });
const backupFile = join(
  'backups',
  `shrink-stored-images-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
writeFileSync(backupFile, JSON.stringify(changes, null, 2) + '\n');
console.log(`\nBackup of every planned link change: ${backupFile}`);

const uploaded = new Set();
for (const p of worth) {
  const { error } = await db.storage
    .from(p.bucket)
    .upload(p.copyPath, p.webp, { contentType: 'image/webp', upsert: false });
  // An existing copy is one an earlier run made: reuse it.
  if (error && !/exists|duplicate/i.test(error.message)) {
    console.error(
      `Copy of ${p.bucket}/${p.path} did not upload, its links stay as they are:`,
      error.message,
    );
    continue;
  }
  uploaded.add(db.storage.from(p.bucket).getPublicUrl(p.copyPath).data.publicUrl);
}

let swapped = 0;
for (const c of changes) {
  if (!uploaded.has(c.new)) continue;
  const { data, error } = await db
    .from(c.table)
    .update({ [c.column]: c.new })
    .eq('id', c.id)
    .eq(c.column, c.old)
    .select('id');
  if (error) console.error(`${c.table} ${c.id}: link not changed:`, error.message);
  else if (!data?.length) console.log(`${c.table} ${c.id}: changed since it was read, left alone`);
  else swapped++;
}
console.log(`${uploaded.size} copies in place, ${swapped} of ${changes.length} links swapped.`);
