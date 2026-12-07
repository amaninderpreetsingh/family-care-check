// Reads and fills PriceFields.astro.
import { bill, share, type ShareDraft } from '../lib/store/session';
import { $, addYears, type Answers, form, pick, picked, type Problem } from './share-draft';

type Price = NonNullable<ShareDraft['price']>;

const MAX_DOLLARS = 100_000;

const rate = $('rate');
const per = $<HTMLSelectElement>('per');
const extra = $('extra');
const payer = $<HTMLSelectElement>('payer');
const increase = $('increase');
const unit = $<HTMLSelectElement>('unit');
// Only on the bill check.
const month = document.querySelector<HTMLSelectElement>('#month');
const year = document.querySelector<HTMLSelectElement>('#year');
if (year) addYears(year);

// Once the family changes a value, it is theirs, not the photo's.
for (const [field, inputs] of [['rate', [rate, per]], ['bill_month', [month, year]]] as const) {
  for (const input of inputs) {
    input?.addEventListener('input', () => {
      const { read } = bill.get();
      if (!read?.includes(field)) return;
      bill.update({ read: read.filter((other) => other !== field) });
      const note = form.querySelector<HTMLElement>(`[data-read="${field}"]`);
      if (note) note.hidden = true;
    });
  }
}

export function fillPrice({ facility, price }: Partial<ShareDraft>) {
  for (const choice of form.querySelectorAll<HTMLElement>('[data-kind]')) choice.hidden = choice.dataset.kind !== facility?.kind;
  pick('stay', price?.stay);
  rate.value = String(price?.rate?.amount ?? '');
  per.value = price?.rate?.per ?? '';
  extra.value = String(price?.extra_charges ?? '');
  payer.value = price?.who_paid ?? '';
  increase.value = String(price?.last_increase?.amount ?? '');
  unit.value = price?.last_increase?.unit ?? '';
  const [y = '', m = ''] = price?.bill_month?.split('-') ?? [];
  if (year) year.value = y;
  if (month) month.value = m;
}

/** `price` is {} when nothing is filled in. */
export function readPrice(): Answers & { price: Price } {
  const problems: Problem[] = [];
  const price: Price = {};

  /** undefined: blank, or not an amount. */
  function amount(input: HTMLInputElement, example: string): number | undefined {
    const text = input.value.replace(/[\s$%]/g, '');
    if (!text) return undefined;
    const value = /^(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(text) ? Number(text.replaceAll(',', '')) : NaN;
    if (value <= MAX_DOLLARS) return value;
    problems.push({ field: input.id, message: `Enter the amount as a number, like ${example}` });
    return undefined;
  }

  const stay = picked('stay') as Price['stay'];
  if (stay) price.stay = stay;

  const rateAmount = amount(rate, '410 or 5,250');
  if (rateAmount !== undefined) {
    if (per.value) price.rate = { amount: rateAmount, per: per.value as 'day' | 'month' };
    else problems.push({ field: 'per', message: 'Choose whether the rate is for a day or a month' });
  }

  const extraAmount = amount(extra, '150');
  if (extraAmount !== undefined) price.extra_charges = extraAmount;
  if (payer.value) price.who_paid = payer.value as NonNullable<Price['who_paid']>;

  const increaseAmount = amount(increase, '5');
  if (increaseAmount !== undefined) {
    if (unit.value) price.last_increase = { amount: increaseAmount, unit: unit.value as 'percent' | 'dollars' };
    else problems.push({ field: 'unit', message: 'Choose whether the increase is in percent or dollars' });
  }

  if (!month || !year) {
    const saved = share.get().price?.bill_month;
    if (saved) price.bill_month = saved;
  } else if (month.value && year.value) price.bill_month = `${year.value}-${month.value}`;
  else if (month.value || year.value) problems.push({ field: 'month', message: 'Choose both the month and the year of the bill' });

  return { price, fields: { price }, problems };
}
