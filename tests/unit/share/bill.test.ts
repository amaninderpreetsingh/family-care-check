import { expect, test } from 'vitest';
import { billFrom } from '../../../src/lib/share/bill';

const line = (text: string, confidence = 95) => ({
  words: text.split(' ').map((word) => ({ text: word, confidence, bbox: { x0: 0, y0: 0, x1: 0, y1: 0 } })),
});
const read = (...lines: string[]) => billFrom(lines.map((text) => line(text)));

test('reads a rate that says what it is for, and the bill date', () => {
  expect(read('Statement date: 11/01/2026', 'Monthly rent $5,250.00', 'Level 2 care fee $900.00', 'Total due $6,150.00')).toEqual({
    rate: { amount: 5250, per: 'month' },
    bill_month: '2026-11',
  });
  expect(read('Invoice date: March 3, 2026', 'Daily rate $412.50')).toEqual({
    rate: { amount: 412.5, per: 'day' },
    bill_month: '2026-03',
  });
});

test('takes the daily rate from days times rate only when the sum is right', () => {
  expect(read('Room and board 31 days @ 410.00 12,710.00')).toEqual({ rate: { amount: 410, per: 'day' } });
  expect(read('Room and board 31 days @ 470.00 12,710.00')).toEqual({});
});

test('leaves out anything unclear, so the family types it', () => {
  expect(read('Room and board 12,710.00')).toEqual({}); // for a month, or part of one?
  expect(read('Private room surcharge daily rate 50.00', 'Monthly rent credit 200.00')).toEqual({});
  expect(read('Daily rate 410.00', 'Daily rate 435.00')).toEqual({});
  expect(read('Daily rate 5,250.00')).toEqual({}); // probably for a month
  for (const other of ['Cable TV monthly fee 45.00', 'Wheelchair daily rate 8.00', 'Prorated monthly rent 2,625.00', 'Monthly rent 15 days 2,625.00']) {
    expect(read(other), other).toEqual({});
  }
  expect(read('Statement date 13/01/2026')).toEqual({});
  expect(billFrom([line('Monthly rent $5,250.00', 70)])).toEqual({});
});
