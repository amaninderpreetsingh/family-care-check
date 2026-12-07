// The owner can hide the state's own sentences for one item, as well as its AI summary.

export const STATE_TEXT_HIDDEN =
  'Part of this report was hidden by Family Care Check because it contained personal details. The full report is on the state’s website.';

const SUFFIX = '#state-text';
/** Matches every stateTextKey() in SQL. */
export const STATE_TEXT_LIKE = `%${SUFFIX}`;

/** Saved as its own ai_item suppression, next to the AI summary's. */
export const stateTextKey = (itemId: string) => itemId + SUFFIX;
export const itemOfKey = (key: string) => key.slice(0, -SUFFIX.length);

export const hidesStateText = (suppressed: string[], itemId: string) => suppressed.includes(stateTextKey(itemId));
