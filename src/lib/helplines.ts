// California help lines. Read straight from the JSON, so facility pages need no content collection at runtime.
// tests/unit/content/helplines.test.ts checks every entry against the collection's schema.
import type { z } from 'astro/zod';
import type { schemas } from '../content.config';
import data from '../content/helplines/ca.json';

export type HelpLine = z.infer<typeof schemas.helplines>;

const lines = data as HelpLine[];

/** State and national lines, the most useful first. */
export const STATEWIDE = lines.filter((l) => l.counties === 'all');

/** County names without "County", in A to Z order. */
export const COUNTIES = [...new Set(lines.flatMap((l) => (l.counties === 'all' ? [] : l.counties)))].sort();

/** A county's own lines: HICAP, Ombudsman, Area Agency on Aging. Empty outside California. */
export const linesForCounty = (county: string) => lines.filter((l) => l.counties !== 'all' && l.counties.includes(county));
