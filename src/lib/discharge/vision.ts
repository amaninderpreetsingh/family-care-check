/** How sure Tesseract must be, out of 100: of the whole photo, and of each name. */
const MIN_PAGE = 75;
const MIN_NAME = 60;
/** Longer than any phone should need, so the page never waits for ever. */
const TIMEOUT_MS = 120_000;

/** One line of text, as Tesseract reports it. */
export interface TextLine {
  words: { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }[];
}

const STREET = /\b(st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pl|place|hwy|highway|pkwy|parkway|real)\.?$/i;
/** A table border, street number, ZIP code or phone number, or the label before one: the name has ended. */
const DETAILS = /(^|\s)(\||\(?\d{2}|(p\.?\s?o\.? box|ph|phone|tel|telephone|fax|address)\b).*$/i;
const CITY = /^([\w.'’-]+ ){0,2}[\w.'’-]+,? (CA|Calif|California)$/i;
const HEADING = /[:@?]|\b(facilities|nursing homes|list|name|patient|medicare|discharge|case manager|county$|rating|stars|page|your?|https?|www)\b/i;
const SMALL_WORD = /^(a|an|and|at|by|de|del|for|in|la|las|los|of|on|the)$/;

/** The place's name at the start of this text, without its list number, address or phone. */
function nameIn(text: string): string | null {
  const listed = text.replace(/^[^A-Za-z0-9]*(\d{1,3}\s*[.):-]\s*)?[^A-Za-z0-9]*/, '');
  const unnumbered = listed.replace(/^\d{1,2}\s+/, '');
  const start = unnumbered.replace(DETAILS, '').replace(/[^A-Za-z0-9.)]+$/, '');
  if (unnumbered !== listed && STREET.test(start)) return null; // "12 Oak St", not the 12th place
  if (CITY.test(start) || HEADING.test(start)) return null;
  const name = start.split(',')[0]!.trim();
  const words = name.split(/\s+/).filter((word) => /[A-Za-z]{2}/.test(word));
  // Two words or more, each with a capital: not a sentence, and not a lone city or stray mark.
  return words.length > 1 && words.every((word) => /^[^a-z]*[A-Z]/.test(word) || SMALL_WORD.test(word)) ? name : null;
}

/** Splits a line at its wide gaps, so a table gives one piece per column. */
function columns({ words }: TextLine): TextLine['words'][] {
  const height = Math.max(...words.map(({ bbox }) => bbox.y1 - bbox.y0));
  const pieces: TextLine['words'][] = [];
  let end = -Infinity;
  for (const word of words) {
    if (word.bbox.x0 - end > height * 1.2) pieces.push([]);
    pieces.at(-1)!.push(word);
    end = word.bbox.x1;
  }
  return pieces;
}

export function namesFrom(lines: TextLine[]): string[] {
  return lines.flatMap((line) => {
    const found = columns(line).flatMap((words) => {
      const name = nameIn(words.map((word) => word.text).join(' '));
      const sure = words.reduce((sum, word) => sum + word.confidence, 0) / words.length;
      return name && sure >= MIN_NAME ? [name] : [];
    });
    // Beside an address or phone, the other columns are cities and so on, not more places.
    return line.words.some((word) => /\d{3}/.test(word.text)) ? found.slice(0, 1) : found;
  });
}

/** The text in a photo, read on this device only. Throws if that fails. */
export async function readPage(photo: Blob) {
  const { createWorker } = await import('tesseract.js');
  let fail!: (reason: unknown) => void;
  // createWorker itself never settles if the language file doesn't load.
  const failed = new Promise<never>((_, reject) => (fail = reject));
  const timer = setTimeout(() => fail(new Error('OCR took too long')), TIMEOUT_MS);
  // Everything comes from this site: see scripts/vendor-tesseract.mjs.
  const starting = createWorker('eng', 1, {
    workerPath: '/vendor/tesseract/worker.min.js',
    corePath: '/vendor/tesseract',
    langPath: '/vendor/tesseract',
    workerBlobURL: false,
    errorHandler: fail,
  });
  try {
    const worker = await Promise.race([starting, failed]);
    const { data } = await Promise.race([worker.recognize(photo, { rotateAuto: true }, { blocks: true }), failed]);
    return data;
  } finally {
    clearTimeout(timer);
    void starting.then((worker) => worker.terminate()).catch(() => {});
  }
}

/**
 * Reads the place names in a photo of the hospital's list, on this device only:
 * the photo is never uploaded. null: couldn't read it.
 */
export async function readNames(photo: Blob): Promise<string[] | null> {
  try {
    const { blocks, confidence } = await readPage(photo);
    if (confidence < MIN_PAGE) return null;
    const names = namesFrom((blocks ?? []).flatMap((block) => block.paragraphs.flatMap((p) => p.lines)));
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}
