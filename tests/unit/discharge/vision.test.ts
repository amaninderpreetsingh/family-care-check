import { expect, test } from 'vitest';
import { namesFrom, type TextLine } from '../../../src/lib/discharge/vision';

/** A line of 20px-high text. Two spaces make a wide gap, as between table columns. */
function line(text: string, confidence = 95): TextLine {
  let x = 0;
  const words = text.split('  ').flatMap((column) => {
    x += 60;
    return column.split(' ').map((word) => {
      const x0 = x;
      x += word.length * 10 + 6;
      return { text: word, confidence, bbox: { x0, y0: 0, x1: x - 6, y1: 20 } };
    });
  });
  return { words };
}
const names = (...lines: string[]) => namesFrom(lines.map((text) => line(text)));

test('takes the names and leaves the patient, headings, addresses and phones', () => {
  expect(
    names(
      'Skilled Nursing Facilities',
      'Patient: Mary Smith',
      'Please choose three places and tell us by noon.',
      '1. Westwood Post Acute',
      '1601 Petersen Ave',
      'San Jose, CA 95129',
      'Phone: (408) 253-7502',
      '2) Atria at Foster Square, 707 Thayer Ln, Foster City, CA 94404',
      '12 Oak St',
      '• ST. FRANCIS HEIGHTS (650) 755-9515',
    ),
  ).toEqual(['Westwood Post Acute', 'Atria at Foster Square', 'ST. FRANCIS HEIGHTS']);
});

test('takes one name from a table row, and both from a two-column list', () => {
  expect(names('Devonshire Oaks  3635 Jefferson Ave  Redwood City  (650) 366-9503')).toEqual(['Devonshire Oaks']);
  expect(names('Devonshire Oaks  Westwood Post Acute')).toEqual(['Devonshire Oaks', 'Westwood Post Acute']);
});

test('leaves out a line it could hardly read', () => {
  expect(namesFrom([line('Vista Manor', 30), line('Westwood Post Acute')])).toEqual(['Westwood Post Acute']);
});
