// The owner can hide the state's own sentences for one item, as well as its AI summary.
import { createHash } from 'node:crypto';
import type { CheckedSummary, FacilityRecord } from '../models/pages';

export const STATE_TEXT_HIDDEN =
  'Part of this report was hidden by Family Care Check because it contained personal details. The full report is on the state’s website.';

const SUFFIX = '#state-text';
/** Matches every stateTextKey() in SQL. */
export const STATE_TEXT_LIKE = `%${SUFFIX}`;

/** Saved as its own ai_item suppression, next to the AI summary's. */
export const stateTextKey = (itemId: string) => itemId + SUFFIX;
export const itemOfKey = (key: string) => key.slice(0, -SUFFIX.length);

export const hidesStateText = (suppressed: string[], itemId: string) => suppressed.includes(stateTextKey(itemId));

// An AI item gets a new id when its report is summarized again. So each hide also saves which sentences the
// item cites, in a second suppression: the first one's object_id, then this and their hashes.
const SENTENCES = '#sentences:';

/** Lines of the state's forms that many items share, as letters and digits only. */
const FORM_LINE =
  /^(?:type[ab]|(?:un)?substantiated|unfounded|deficienc(?:y|ies)|underappeal|sectioncited|narrative|(?:investigation)?findings|planofcorrections?(?:pocs?)?|th(?:is|e)(?:requirement|regulation|standard|statute)(?:is|was)notmet(?:asevidencedby)?)?$/;

/**
 * By text, not by the sentence's number: a line the state adds to a report ("Under Appeal") moves every number.
 * `report` is an assisted living report's id, or a finding's source_url.
 */
export function citedSentences(report: string, { source_sentences }: Pick<CheckedSummary, 'source_sentences'>): string[] {
  const texts = source_sentences.map(({ text }) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''));
  const hashes = texts
    .filter((text) => !FORM_LINE.test(text))
    .map((text) => createHash('sha256').update(`${report}\n${text}`).digest('hex').slice(0, 16));
  return [...new Set(hashes)];
}

/** Every finding and report item, with its inspection's or report's id and the sentences it cites. */
export const citingItems = ({ inspections, rcfe_reports }: FacilityRecord) => [
  // A state inspection's id comes from one of its fines, which can change. The report's address doesn't.
  ...inspections.flatMap((i) => i.findings.map((item) => ({ report: i.id, item, sentences: citedSentences(item.source_url, item) }))),
  ...rcfe_reports.flatMap((r) => r.items.map((item) => ({ report: r.id, item, sentences: citedSentences(r.id, item) }))),
];

/** Changes when any sentence that these items cite does. */
export const citedFingerprint = (items: { sentences: string[] }[]) =>
  createHash('sha256').update([...new Set(items.flatMap((c) => c.sentences))].sort().join()).digest('hex').slice(0, 16);

/** What the second suppression's object_id starts with. `key` is an item's id or its stateTextKey(). */
export const sentencesPrefix = (key: string) => key + SENTENCES;
export const sentencesKey = (key: string, sentences: string[]) => sentencesPrefix(key) + sentences.toSorted().join(',');

/** From the saved object_ids: the id, and the stateTextKey(), of each item they hide on this page. */
export function hiddenItems(saved: string[], record: FacilityRecord): string[] {
  const ids = saved.filter((id) => !id.includes(SENTENCES));
  const summaries = new Set<string>();
  const stateText = new Set<string>();
  for (const id of saved) {
    const [key = '', sentences] = id.split(SENTENCES);
    for (const hash of sentences?.split(',') ?? []) (key.endsWith(SUFFIX) ? stateText : summaries).add(hash);
  }
  if (summaries.size + stateText.size === 0) return ids;
  const found = citingItems(record).flatMap(({ item, sentences }) => [
    ...(item.check === 'passed' && sentences.some((hash) => summaries.has(hash)) ? [item.id] : []),
    ...(sentences.some((hash) => stateText.has(hash)) ? [stateTextKey(item.id)] : []),
  ]);
  return [...new Set([...ids, ...found])];
}
