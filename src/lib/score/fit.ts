// Fit and Match, 0 to 100. Quality comes from the ETL and is never worked out here.
// /how-we-score explains this formula to families: change both together.
//
//   Fit   = round(50 x care + 25 x distance + 25 x who pays)
//   Match = round(0.5 x Quality + 0.5 x Fit). With no Quality score, Match = Fit.
//
// Each part runs from 0 (doesn't fit) to 1 (fits). Anything we don't know is 0.5.
//   care:     the need it meets worst, so one unmet need isn't averaged away
//   distance: 1 next door, 0.5 at the miles they chose, 0 at twice that
//   who pays: whether it takes what would pay for this stay
import type { HelpNeed, PlanAnswers } from '../plan/types';

/** The parts of a SearchIndexEntry that Fit reads. A null flag means unknown. */
export interface FitEntry {
  kind: 'snf' | 'rcfe';
  scope: 'ca_full' | 'us_cms';
  lat: number | null;
  lng: number | null;
  quality: number | null;
  flags: Record<'memory' | 'hospice' | 'non_ambulatory' | 'medicare' | 'medicaid' | 'alw', boolean | null>;
}

export interface FitReason {
  part: 'care' | 'distance' | 'pay' | 'quality';
  /** null: we don't know. */
  met: boolean | null;
  text: string;
}

export interface FitResult {
  fit: number;
  quality: number | null;
  match: number;
  reasons: FitReason[];
}

type Part = FitReason & { value: number };

const part = (name: FitReason['part'], met: boolean | null, text: string): Part => ({
  part: name,
  met,
  text,
  value: met === null ? 0.5 : Number(met),
});

/** Straight-line miles. */
export function milesBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((bLat - aLat) * rad) / 2) ** 2 +
    Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function listed(met: boolean | null, kind: FitEntry['kind'], what: string, ask: string): Part {
  const where = kind === 'rcfe' ? 'on its license' : 'in its public record';
  if (met) return part('care', true, `${what} is listed ${where}.`);
  if (met === false) return part('care', false, `${what} isn't listed ${where}. ${ask}`);
  return part('care', null, `We don't know if it offers ${what.toLowerCase()}. ${ask}`);
}

function need(help: HelpNeed, { kind, flags }: FitEntry): Part | null {
  const snf = kind === 'snf';
  switch (help) {
    case 'memory':
      return listed(flags.memory, kind, 'Memory care', 'Ask whether it can care for memory problems.');
    case 'hospice':
      return listed(flags.hospice, kind, 'Hospice care', 'Ask whether someone on hospice can live there.');
    case 'walking':
      if (snf) return part('care', true, "Nursing homes care for people who can't walk without help.");
      if (flags.non_ambulatory) return part('care', true, "Its license allows people who can't walk without help.");
      return flags.non_ambulatory === false
        ? part('care', false, "Its license doesn't allow people who can't walk without help.")
        : part('care', null, "Ask whether it can care for someone who can't walk without help.");
    case 'nursing':
      return snf
        ? part('care', true, 'Nursing homes give nursing care every day.')
        : part('care', false, "Assisted living usually can't give nursing care every day.");
    case 'rehab':
      return snf
        ? part('care', true, 'Nursing homes give rehab after a hospital stay.')
        : part('care', false, "Assisted living doesn't give rehab after a hospital stay.");
    default: // bathing, medicines: both kinds of place help with these
      return null;
  }
}

function careParts(help: HelpNeed[] | undefined, entry: FitEntry): Part[] {
  if (!help?.length) return [part('care', null, "You haven't told us what help is needed.")];
  const parts = help.map((h) => need(h, entry)).filter((p) => p !== null);
  if (entry.kind === 'snf' && help.every((h) => h === 'bathing' || h === 'medicines' || h === 'memory')) {
    parts.push(part('care', null, 'A nursing home may be more care than needed. Ask a doctor.'));
  }
  return parts.length ? parts : [part('care', true, 'Assisted living helps with daily needs like bathing and medicines.')];
}

function distancePart(where: PlanAnswers['where'] | undefined, { lat, lng }: FitEntry): Part {
  if (where?.lat == null || where.lng == null || lat === null || lng === null) {
    return part('distance', null, "We couldn't work out how far away it is.");
  }
  const miles = milesBetween(where.lat, where.lng, lat, lng);
  const shown = Math.round(miles);
  const near = shown <= where.max_miles;
  const about = shown < 1 ? 'Less than 1 mile' : `About ${shown} ${shown === 1 ? 'mile' : 'miles'}`;
  return {
    part: 'distance',
    met: near,
    text: `${about} away in a straight line${near ? '' : `, farther than the ${where.max_miles} miles you chose`}.`,
    value: Math.max(0, 1 - miles / (2 * where.max_miles)),
  };
}

// Says what a place takes, never whether someone qualifies.
function payPart({ help, coverage = [], savings }: Partial<PlanAnswers>, { kind, scope, flags }: FitEntry): Part {
  const advantage = coverage.includes('medicare_advantage');
  if (kind === 'snf' && help?.includes('rehab') && (advantage || coverage.includes('medicare'))) {
    if (flags.medicare === false) {
      return part('pay', false, "It isn't listed as taking Medicare, so Medicare may not pay for rehab here.");
    }
    if (flags.medicare === null) return part('pay', null, 'Ask whether it takes Medicare for rehab.');
    return advantage
      ? part('pay', null, "It takes Medicare. Ask whether it's in the Medicare Advantage plan's network.")
      : part('pay', true, 'It takes Medicare, which can pay for a short rehab stay.');
  }

  const insured = coverage.includes('ltc_insurance');
  if (coverage.includes('medi_cal') || (!insured && (savings === 'under_2k' || savings === '2k_50k'))) {
    const takes = kind === 'snf' ? flags.medicaid : flags.alw;
    const program =
      kind === 'rcfe' ? "Medi-Cal's Assisted Living Waiver" : scope === 'ca_full' ? 'Medi-Cal' : 'Medicaid';
    const decides = scope === 'ca_full' ? 'the county' : 'the state Medicaid office';
    if (takes) return part('pay', true, `It takes ${program}. Only ${decides} can say who qualifies.`);
    if (takes === false) return part('pay', false, `It isn't listed as taking ${program}.`);
    return part('pay', null, `Ask whether it takes ${program}.`);
  }
  if (savings === '50k_250k' || savings === 'over_250k') {
    return part('pay', true, 'Ask for the full price in writing.');
  }
  if (insured) return part('pay', null, 'Ask the insurance company whether the policy covers this place.');
  return part('pay', null, "We don't know who would pay. Ask what it costs and what it takes.");
}

export function scoreFit(answers: Partial<PlanAnswers>, entry: FitEntry): FitResult {
  const care = careParts(answers.help, entry);
  const distance = distancePart(answers.where, entry);
  const pay = payPart(answers, entry);
  const fit = Math.round(50 * Math.min(...care.map((p) => p.value)) + 25 * distance.value + 25 * pay.value);
  const { quality } = entry;

  const reasons = [...care, distance, pay].map(({ part, met, text }): FitReason => ({ part, met, text }));
  if (quality === null) {
    reasons.push({ part: 'quality', met: null, text: 'No quality score yet, so this match is based on fit only.' });
  }
  return { fit, quality, match: quality === null ? fit : Math.round(0.5 * quality + 0.5 * fit), reasons };
}
