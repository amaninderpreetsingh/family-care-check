// Files the owner downloads by hand because a state site blocks our jobs. The jobs on the Mac read
// them from RAW (etl/fcc_etl/jobs/_uploads.py and crosswalk.py), and upload_status.py saves the result.
import { env } from '../env';
import { reserveStorage } from '../guards/limits';
import type { UploadRow } from '../models/app';
import { ownerLog } from './modlog';

/** Cloudflare refuses requests over 100 MB. */
export const MAX_MB = 95;

export const SOURCES: Record<UploadRow['source'], { label: string; types: string[] }> = {
  hcai: { label: 'State money report (HCAI)', types: ['xlsx'] },
  dhcs: { label: 'Assisted Living Waiver list (DHCS)', types: ['csv', 'xlsx'] },
  cdph_listing: { label: 'Nursing home listing (CDPH)', types: ['csv'] },
};

const isSource = (value: string | null): value is UploadRow['source'] => value !== null && Object.hasOwn(SOURCES, value);

/** An Excel file is a ZIP, so it starts with "PK". */
async function isZip(key: string): Promise<boolean> {
  const start = await env.RAW.get(key, { range: { offset: 0, length: 2 } });
  return (await start?.text()) === 'PK';
}

/**
 * Stores one file. Returns what to tell the owner if it was refused, or null.
 *
 * The body goes straight to R2: a Worker has neither the memory nor, on the Free plan, the CPU time to
 * hash 95 MB. The browser sends the SHA-256, and R2 refuses a file that doesn't match it.
 */
export async function saveUpload(request: Request): Promise<string | null> {
  const params = new URL(request.url).searchParams;
  const source = params.get('source');
  if (!isSource(source)) return 'Choose what the file is.';
  const filename = (params.get('name') ?? '').slice(-200);
  const type = /\.([a-z]+)$/i.exec(filename)?.[1]?.toLowerCase() ?? '';
  const { label, types } = SOURCES[source];
  const wrongType = `${label} must be ${types.map((t) => `.${t}`).join(' or ')}.`;
  if (!types.includes(type)) return wrongType;
  const size = Number(request.headers.get('Content-Length'));
  if (!request.body || !(size > 0)) return 'The file is empty.';
  if (size > MAX_MB * 1_000_000) return `The file is over ${MAX_MB} MB.`;
  const sha256 = params.get('sha256') ?? '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) return 'Its checksum is missing.';
  if (!(await reserveStorage(size))) return 'File storage is almost full.';

  const key = `uploads/${source}/${new Date().toISOString().slice(0, 10)}/${sha256}.${type}`;
  const stored = await env.RAW.put(key, request.body as unknown as Parameters<typeof env.RAW.put>[1], { sha256 });
  if ((await isZip(key)) !== (type === 'xlsx')) {
    await env.RAW.delete(key);
    return `${wrongType} This file’s content is something else.`;
  }
  await env.DB.batch([
    ownerLog({ objectType: 'upload', objectId: key, action: 'uploaded' }),
    // The same file again on the same day: the Mac tries it again, so it's waiting again.
    env.DB.prepare(
      `INSERT INTO uploads (source, r2_key, filename, sha256, size_bytes, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (r2_key) DO UPDATE SET filename = excluded.filename, uploaded_at = excluded.uploaded_at,
         status = 'uploaded', error = NULL, processed_at = NULL`,
      // R2's own time, because upload_status.py compares it with the time R2 gives the Mac.
    ).bind(source, key, filename, sha256, size, stored.uploaded.toISOString()),
  ]);
  return null;
}

export async function listUploads(): Promise<UploadRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM uploads ORDER BY uploaded_at DESC, id DESC LIMIT 50').all<UploadRow>();
  return results;
}
