import type { Measure, Source, Sourced } from '../models/pages';
import { formatDate } from './freshness';

/** Formats a comparison number like the home's own: "$190" makes 187 "$187", "3.67" makes 4.1 "4.10". */
export function formatLike(n: number | null, { display, unit }: Pick<Measure, 'display' | 'unit'>): string {
  if (n === null) return 'Not available';
  const dollars = /^\$/.test(display) || /^(\$|dollar|usd)/i.test(unit);
  const percent = /%$/.test(display) || /^(%|percent)/i.test(unit);
  const decimals = /\d\.(\d+)/.exec(display)?.[1]?.length ?? 0;
  const text = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    // Rounding 0.07% to fit next to "22.7%" would change what it says.
    maximumFractionDigits: dollars ? decimals : Math.max(decimals, 2),
  });
  return `${n < 0 ? '−' : ''}${dollars ? '$' : ''}${text}${percent ? '%' : ''}`;
}

const origin = ({ source_id, as_of }: Sourced, sources: Source[]) =>
  `${sources.find((s) => s.id === source_id)?.name ?? source_id}, ${formatDate(as_of)}`;

/** The label with what the number counts: "Spent on nursing care, per patient per day". */
export function fullLabel({ label, unit }: Pick<Measure, 'label' | 'unit'>): string {
  const basis = unit.replace(/^(\$|%|percent\b|dollars\b|yes or no$)\s*/i, '');
  return basis ? `${label}, ${basis}` : label;
}

/** Row notes, each once, with the labels of the rows it belongs to. */
export function groupNotes(rows: Measure[]): { labels: string; note: string }[] {
  const notes = [...new Set(rows.flatMap((row) => row.note ?? []))];
  return notes.map((note) => ({ note, labels: rows.filter((row) => row.note === note).map((row) => row.label).join('; ') }));
}

/** "Source: Medicare (CMS), 1 November 2026." Names each source and date once. */
export function sourceLine(facts: Sourced[], sources: Source[]): string {
  const origins = [...new Set(facts.map((fact) => origin(fact, sources)))];
  return `${origins.length === 1 ? 'Source' : 'Sources'}: ${origins.join('; ')}.`;
}

/** "CA" becomes "California". Other states keep their code. */
export const stateLabel = (state: string) => (state.toUpperCase() === 'CA' ? 'California' : state.toUpperCase());
