// Fails if the built Worker is over 3 MiB gzipped (the Workers Free limit).
// Run `npm run build` first.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const LIMIT = 3 * 1024 * 1024;
const out = mkdtempSync(join(tmpdir(), 'fcc-worker-'));

try {
  // --dry-run bundles exactly what a deploy would upload, without uploading it.
  execFileSync(
    'node_modules/.bin/wrangler',
    ['deploy', '--dry-run', '--outdir', out, '--config', 'dist/server/wrangler.json'],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter(
    (f) => f.isFile() && !f.name.endsWith('.map') && f.name !== 'README.md',
  );
  if (files.length === 0) throw new Error('wrangler produced no Worker files');

  const size = files.reduce((sum, f) => sum + gzipSync(readFileSync(join(f.parentPath, f.name))).length, 0);
  console.log(`Worker: ${(size / 1024).toFixed(0)} KiB gzipped in ${files.length} files (limit ${LIMIT / 1024} KiB)`);
  if (size > LIMIT) {
    console.error('Worker bundle is over the limit.');
    process.exitCode = 1;
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
