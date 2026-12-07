// Copies Tesseract.js's browser files into public/vendor/tesseract/ (gitignored),
// so on-device OCR never loads anything from a CDN. Runs before dev and build.
//
//   createWorker('eng', 1, {
//     workerPath: '/vendor/tesseract/worker.min.js',
//     corePath: '/vendor/tesseract',
//     langPath: '/vendor/tesseract',
//     workerBlobURL: false,
//   })
import { copyFileSync, mkdirSync } from 'node:fs';
import { basename } from 'node:path';

const root = new URL('../', import.meta.url);
const out = new URL('public/vendor/tesseract/', root);

mkdirSync(out, { recursive: true });
for (const file of [
  'tesseract.js/dist/worker.min.js',
  // The worker picks one core by what the browser supports. LSTM-only (mode 1).
  'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
  '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
]) {
  copyFileSync(new URL(`node_modules/${file}`, root), new URL(basename(file), out));
}
