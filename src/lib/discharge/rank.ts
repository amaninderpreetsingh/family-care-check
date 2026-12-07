// Puts the places on a hospital's list in order, with the reasons. Our own draft, not an official rating.
// /discharge/result explains this to families: change both together.
//
// Nursing homes get points. Anything we don't know is 0.
//   Medicare stars:    -2 (1 star) to +2 (5 stars)
//   serious problem:   -2 when the headline from its record is one
//   nurse time:        +1 or -1 when registered-nurse hours are 10% above or below average
//   rehab stays only:  Medicare's verdict against the national rate. Went home: +2 or -2.
//                      Back in hospital, and infections: +1 or -1 each.
// For rehab, a home not listed as taking Medicare goes last. A tie goes to more stars, then the hospital's order.
// Assisted living has our score instead of stars. The two can't be compared, so it is never in the same list.
import type { FacilityPage, Measure, NearbyPlace, SearchIndexEntry, Source } from '../models/pages';
import type { DischargeList } from '../store/session';

export type Stay = DischargeList['stay'];

type Row = Pick<Measure, 'label' | 'display' | 'value' | 'state' | 'us' | 'verdict'>;

/** What the ranking needs from a place's page. Never text from a report: the owner can hide that. */
export interface Facts {
  card: SearchIndexEntry;
  /** "San Jose", or "Reno, NV" outside California. */
  city: string;
  closed: boolean;
  phone: string | null;
  rehab: Row[];
  /** Registered-nurse hours. */
  nurse: Row | null;
  /** To ask the home, from its record. */
  question: string | null;
  nearby: Pick<NearbyPlace, 'slug' | 'name' | 'type_line' | 'distance_mi' | 'stars'>[];
  sources: Source[];
}

export interface Reason {
  kind: 'good' | 'caution' | 'serious' | 'info';
  text: string;
}
type Scored = Reason & { points: number };

export interface Ranked {
  facts: Facts;
  /** The best thing in its record. */
  plus: string;
  /** null: we found none. */
  concern: string | null;
  /** For rehab, when it isn't listed as taking Medicare or we don't know. Always show it. */
  medicare_warning: string | null;
  reasons: Reason[];
}

export interface Ranking {
  /** Nursing homes, best first. */
  homes: Ranked[];
  /** Assisted living, best score first. Empty for a rehab stay. */
  assisted: Ranked[];
  left_out: { name: string; why: string }[];
}

/** The labels come from etl/fcc_etl/build/snf.py. */
const REHAB = [
  { label: 'Went home or back to the community', short: 'Went home', points: 2, what: 'of its Medicare rehab patients went home.' },
  { label: 'Back in hospital within 30 days of leaving, preventable', short: 'Back in hospital', points: 1, what: 'were back in hospital within 30 days of leaving, for something preventable.' },
  { label: 'Infections that needed a hospital stay', short: 'Serious infections', points: 1, what: 'got an infection that needed a hospital stay.' },
];
const VERDICT = {
  better: { sign: 1, kind: 'good', text: 'better than' },
  same: { sign: 0, kind: 'info', text: 'about the same as' },
  worse: { sign: -1, kind: 'caution', text: 'worse than' },
} as const;

export function toFacts({ card, state, status, phone, record, know, nearby, sources }: FacilityPage): Facts {
  const row = ({ label, display, value, state, us, verdict }: Measure): Row => ({ label, display, value, state, us, verdict });
  const nurse = record.staffing?.rows.find(({ label }) => label === 'Registered nurse');
  return {
    card,
    city: state.toLowerCase() === 'ca' ? card.city : `${card.city}, ${state.toUpperCase()}`,
    closed: status === 'closed',
    phone,
    rehab: (record.rehab?.rows ?? []).filter(({ label }) => REHAB.some((r) => r.label === label)).map(row),
    nurse: nurse ? row(nurse) : null,
    question: know[0]?.question ?? null,
    nearby: nearby.map(({ slug, name, type_line, distance_mi, stars }) => ({ slug, name, type_line, distance_mi, stars })),
    sources: sources.filter(({ expected_days }) => expected_days !== null),
  };
}

/** A place's row in the rehab table. */
export const rehabCells = ({ rehab }: Facts) =>
  REHAB.map(({ label, short }) => {
    const row = rehab.find((r) => r.label === label);
    if (!row) return { short, text: 'Not available' };
    return { short, text: `${row.display}, ${row.verdict ? `${VERDICT[row.verdict].text} national` : 'not rated'}` };
  });

function rehabReasons({ rehab }: Facts): Scored[] {
  const found = REHAB.flatMap(({ label, points, what }): Scored[] => {
    const row = rehab.find((r) => r.label === label);
    if (!row) return [];
    if (!row.verdict) return [{ kind: 'info', points: 0, text: `${row.display} ${what} Medicare gives no verdict.` }];
    const { sign, kind, text } = VERDICT[row.verdict];
    return [{ kind, points: sign * points, text: `${row.display} ${what} Medicare rates this ${text} the national rate.` }];
  });
  return found.length > 0 ? found : [{ kind: 'info', points: 0, text: 'Medicare has no rehab results for it.' }];
}

function nurseReason({ nurse }: Facts): Scored {
  const average = nurse?.state ?? nurse?.us;
  if (!nurse || nurse.value === null || !average) return { kind: 'info', points: 0, text: 'We can’t compare its registered-nurse time.' };
  const than = `the ${nurse.state === null ? 'U.S.' : 'state'} average: ${nurse.display} hours per resident per day, compared with ${average.toFixed(2)}.`;
  const ratio = nurse.value / average;
  if (ratio >= 1.1) return { kind: 'good', points: 1, text: `More registered-nurse time than ${than}` };
  if (ratio <= 0.9) return { kind: 'caution', points: -1, text: `Less registered-nurse time than ${than}` };
  return { kind: 'info', points: 0, text: `Registered-nurse time is close to ${than}` };
}

function starsReason({ card: { stars } }: Facts): Scored {
  if (stars === null) return { kind: 'info', points: 0, text: 'It has no Medicare stars.' };
  return { kind: stars >= 4 ? 'good' : stars <= 2 ? 'caution' : 'info', points: stars - 3, text: `${stars} of 5 Medicare stars overall.` };
}

/** Says what a place takes, never whether someone qualifies. */
function payReason({ card: { scope, flags } }: Facts, stay: Stay): Reason {
  const program = stay === 'rehab' ? 'Medicare' : scope === 'ca_full' ? 'Medi-Cal' : 'Medicaid';
  const takes = stay === 'rehab' ? flags.medicare : flags.medicaid;
  if (takes) return { kind: 'info', text: `It takes ${program}.` };
  return { kind: 'caution', text: takes === false ? `It isn’t listed as taking ${program}.` : `We don’t know if it takes ${program}. Ask.` };
}

function headline({ card: { headline: text, headline_kind: kind } }: Facts): Scored {
  return { kind: kind === 'plain' ? 'info' : kind, points: kind === 'serious' ? -2 : 0, text: `${text}.` };
}

const isProblem = ({ kind }: Reason) => kind === 'serious' || kind === 'caution';
const plain = ({ kind, text }: Reason): Reason => ({ kind, text });

function rankHome(facts: Facts, stay: Stay) {
  const record = headline(facts);
  const pay = payReason(facts, stay);
  // In the order "Biggest plus" looks through them.
  const scored = [...(stay === 'rehab' ? rehabReasons(facts) : []), nurseReason(facts), record, starsReason(facts)];
  const noMedicare = stay === 'rehab' && facts.card.flags.medicare === false;
  const warning = stay === 'rehab' && !facts.card.flags.medicare ? pay.text : null;
  const problem = isProblem(record) ? record : scored.find(isProblem);
  const ranked: Ranked = {
    facts,
    plus: scored.find(({ kind }) => kind === 'good')?.text ?? 'None stands out in its public record.',
    concern: [warning, problem?.text].filter(Boolean).join(' ') || null,
    medicare_warning: warning,
    reasons: [record, ...scored.filter((reason) => reason !== record), pay].map(plain),
  };
  return { ranked, noMedicare, points: scored.reduce((sum, { points }) => sum + points, 0), stars: facts.card.stars ?? 0 };
}

function assistedHome(facts: Facts): Ranked {
  const { quality, flags } = facts.card;
  const record = plain(headline(facts));
  const score = quality === null ? 'Not enough data for our draft score.' : `Our draft quality score is ${quality} out of 100.`;
  const listed = [
    score,
    flags.memory && 'Memory care is listed on its license.',
    flags.hospice && 'Hospice care is listed on its license.',
    flags.alw && 'It takes Medi-Cal’s Assisted Living Waiver.',
  ].filter((text) => typeof text === 'string');
  return {
    facts,
    plus: listed[1] ?? 'None stands out in its public record.',
    concern: isProblem(record) ? record.text : null,
    medicare_warning: null,
    reasons: [record, ...listed.map((text): Reason => ({ kind: 'info', text }))],
  };
}

/** `places` come in the hospital's order. */
export function rank(places: Facts[], stay: Stay): Ranking {
  const open = places.filter(({ closed }) => !closed);
  const assisted = open.filter(({ card }) => card.kind === 'rcfe');
  const homes = open.filter(({ card }) => card.kind === 'snf').map((facts) => rankHome(facts, stay));
  homes.sort((a, b) => Number(a.noMedicare) - Number(b.noMedicare) || b.points - a.points || b.stars - a.stars);
  return {
    homes: homes.map(({ ranked }) => ranked),
    assisted: stay === 'rehab' ? [] : assisted.sort((a, b) => (b.card.quality ?? -1) - (a.card.quality ?? -1)).map(assistedHome),
    left_out: [
      ...places.filter(({ closed }) => closed).map(({ card }) => ({ name: card.name, why: 'public records say it has closed.' })),
      ...(stay === 'rehab' ? assisted : []).map(({ card }) => ({ name: card.name, why: 'assisted living doesn’t give rehab after a hospital stay.' })),
    ],
  };
}

const NEAR_MILES = 10;

/** Nursing homes close to one on the list, with 4 or 5 Medicare stars and more than the first choice has. At most 3. */
export function betterNearby({ homes }: Ranking) {
  const atLeast = Math.max(4, (homes[0]?.facts.card.stars ?? 0) + 1);
  const listed = homes.map(({ facts }) => facts.card.slug);
  const found = homes.flatMap(({ facts }) =>
    facts.nearby.flatMap(({ stars, ...place }) =>
      stars !== null && stars >= atLeast && place.distance_mi <= NEAR_MILES && !listed.includes(place.slug)
        ? [{ ...place, stars, from: facts.card.name }]
        : [],
    ),
  );
  found.sort((a, b) => b.stars - a.stars || a.distance_mi - b.distance_mi);
  return found.filter(({ slug }, i) => found.findIndex((other) => other.slug === slug) === i).slice(0, 3);
}
