// Types for published data. Twin of contracts/pages.schema.json, which has the rules
// and the meaning of each field: change both together. null means we don't have it.

export type FacilityKind = 'snf' | 'rcfe';
export type FacilityScope = 'ca_full' | 'us_cms';
export type Robots = 'index' | 'noindex';
export type Tone = 'good' | 'caution' | 'serious' | 'info' | 'plain';
export type Outcome = 'upheld' | 'not_proven' | 'false';
/** Sources that list inspections, complaints or fines. Each needs a coverage window. */
export type RecordSourceId = 'cms' | 'cms_archive' | 'cdph' | 'chf' | 'cdss' | 'cdss_reports';
export type Anchor =
  | 'r-inspect'
  | 'r-fines'
  | 'r-complaints'
  | 'r-staff'
  | 'r-rehab'
  | 'r-money'
  | 'r-owner'
  | 'r-reports'
  | 'r-license'
  | 'report-card'
  | 'price';

/** A fact from one source. as_of is YYYY-MM-DD. */
export interface Sourced {
  source_id: string;
  as_of: string;
}
/** A fact from one or more sources. */
export interface MultiSourced {
  source_ids: string[];
  as_of: string;
}
export interface RecordSourced {
  source_id: RecordSourceId;
  as_of: string;
}

export interface Source {
  id: string;
  name: string;
  url: string;
  as_of: string;
  agency_date: string | null;
  fetched_at: string;
  /** null: never refreshes, so never out of date. */
  expected_days: number | null;
}

export interface Coverage {
  source: RecordSourceId;
  since: string;
  note: string | null;
}

export interface SourceSentence {
  id: string;
  text: string;
}
export interface Quote {
  text: string;
  sentence_id: string;
}

/** AI text exists only when check is 'passed'. Otherwise show source_sentences. */
export type CheckedSummary = { id: string; source_sentences: SourceSentence[] } & (
  | { check: 'passed'; plain: string; quotes: Quote[] }
  | { check: 'failed' | 'pending'; plain: null; quotes: [] }
);

export type Finding = CheckedSummary & {
  tag: string | null;
  tag_text: string | null;
  severity: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | null;
  source_url: string;
  in_current_source: boolean;
};

export interface Inspection extends RecordSourced {
  id: string;
  date: string;
  type: 'federal' | 'state' | 'fire';
  complaint: boolean;
  findings: Finding[];
  note: string | null;
}

export interface Fine extends RecordSourced {
  id: string;
  source: 'state' | 'federal';
  kind: 'fine' | 'payment_denial';
  class: string | null;
  amount: number | null;
  issued: string;
  reason: string | null;
  status: 'paid' | 'appealed' | 'open' | 'closed' | null;
  narrative_url: string | null;
}

export interface Complaints {
  available: boolean;
  url: string | null;
  note: string | null;
  items: (RecordSourced & { id: string; date: string; text: string; outcome: Outcome; source_url: string })[];
}

export interface RcfeReport extends RecordSourced {
  id: string;
  license: string;
  date: string;
  type: 'complaint' | 'annual' | 'incident' | 'other';
  items: (CheckedSummary & { outcome: Outcome | null; citation: 'type_a' | 'type_b' | null })[];
  fine_amount: number | null;
  source_url: string;
  in_current_source: boolean;
}

export interface LicenseCounts extends RecordSourced {
  license: string;
  type_a: number;
  type_b: number;
  /** null: we never read them. */
  published_reports: number | null;
  complaint_visits: number | null;
  allegations: number | null;
  upheld: number | null;
  not_proven: number | null;
  false: number | null;
}

export interface Measure extends Sourced {
  label: string;
  period: string;
  value: number | null;
  display: string;
  unit: string;
  state: number | null;
  us: number | null;
  county: number | null;
  adjusted: 'risk_adjusted' | 'raw' | null;
  verdict: 'better' | 'same' | 'worse' | null;
  note: string | null;
}

export interface Conflict {
  topic: string;
  values: (Sourced & { display: string; text: string })[];
  reason: string;
}

export interface Faq extends MultiSourced {
  q: string;
  a: string;
}

export interface Tile extends MultiSourced {
  id: string;
  title: string;
  number: string;
  number_label: string;
  verdict: string;
  badge: { tone: Tone; text: string };
  details: string | null;
  miss: (Sourced & { text: string }) | null;
  chart: { caption: string; unit: string; rows: { label: string; value: number; display: string }[] } | null;
}

export interface NearbyPlace extends MultiSourced {
  slug: string;
  name: string;
  type_line: string;
  distance_mi: number;
  headline: string;
  quality: number | null;
  stars: number | null;
}

/** A result card. */
export interface SearchIndexEntry {
  slug: string;
  name: string;
  kind: FacilityKind;
  scope: FacilityScope;
  lat: number | null;
  lng: number | null;
  city: string;
  zip: string;
  county: string;
  capacity: number | null;
  quality: number | null;
  stars: number | null;
  headline: string;
  headline_kind: Tone;
  type_line: string;
  flags: Record<'memory' | 'hospice' | 'non_ambulatory' | 'medicare' | 'medicaid' | 'alw', boolean | null>;
}

export interface FacilityRecord {
  inspections: Inspection[];
  fines: Fine[];
  complaints: Complaints;
  staffing: { rows: Measure[]; conflicts: Conflict[]; note: string | null } | null;
  rehab: { rows: Measure[]; note: string | null } | null;
  money: {
    year: number;
    rows: Measure[];
    payer_mix: (Sourced & { label: string; percent: number })[];
    note: string | null;
  } | null;
  owners: (Sourced & { name: string; role: string; percent: number | null; since: string | null })[];
  rcfe_reports: RcfeReport[];
  citations: LicenseCounts | null;
}

export interface FacilityPage {
  v: 1;
  slug: string;
  facility_id: string;
  kind: FacilityKind;
  scope: FacilityScope;
  state: string;
  status: 'open' | 'closed' | 'pending' | 'probation';
  robots: Robots;
  data_changed_at: string;
  name: string;
  type_line: string;
  address: { street: string; city: string; zip: string; county: string; lat: number | null; lng: number | null };
  phone: string | null;
  capacity: number | null;
  small_home: boolean;
  identity: Sourced;
  ids: Record<'ccn' | 'facid' | 'hcai' | 'cdss_license' | 'google_place_id', string | null>;
  certs: Sourced & { medicare: boolean | null; medicaid: boolean | null; alw: boolean | null };
  care:
    | (Sourced & {
        dementia: boolean | null;
        hospice: number | boolean | null;
        nonambulatory: number | boolean | null;
        bedridden: number | boolean | null;
        note: string | null;
      })
    | null;
  license:
    | (Sourced & { licensee: string; manager: string | null; licensed_on: string | null; note: string | null })
    | null;
  owner_change:
    | (Sourced & { other_slug: string; other_license: string; date: string; note: string | null } & (
          | { role: 'new'; other_citations: LicenseCounts }
          | { role: 'previous'; other_citations: LicenseCounts | null }
        ))
    | null;
  closed_on: string | null;
  card: SearchIndexEntry;
  score: MultiSourced & { reasons: string[] } & (
      | { status: 'scored'; quality: number }
      | { status: 'not_enough_data' | 'not_scored'; quality: null }
    );
  stars:
    | (Sourced & { overall: number | null; inspection: number | null; staffing: number | null; qm: number | null })
    | null;
  bottom_line: MultiSourced & { text: string };
  /** Exactly 4. */
  facts: (Sourced & { label: string; value: string; note: string | null })[];
  /** Exactly 3. */
  know: (MultiSourced & { lead: string; text: string | null; anchor: Anchor; question: string })[];
  questions_more: string[];
  call_first: string[];
  tiles: Tile[];
  record: FacilityRecord;
  cost: {
    /** Exactly 5. */
    ask_items: string[];
    county_range: (Sourced & { low: number; high: number; per: 'day' | 'month' }) | null;
  } & (
    | { kind: 'listed_charge'; listed_charge: Sourced & { amount: number; year: number } }
    | { kind: 'not_public'; listed_charge: null }
  );
  cant_tell: { lead: string; text: string | null }[];
  faq: Faq[];
  /** At most 3. */
  nearby: NearbyPlace[];
  concern: { regulator: 'cdph' | 'ccld' | 'state'; complaint_url: string; county: string };
  sources: Source[];
  coverage: Coverage[];
}

export interface SearchChunk {
  v: 1;
  key: string;
  state: string;
  county: string | null;
  neighbors: string[];
  items: SearchIndexEntry[];
  sources: Source[];
}

export interface CityPage {
  v: 1;
  state: string;
  slug: string;
  name: string;
  county: string;
  lat: number;
  lng: number;
  robots: Robots;
  data_changed_at: string;
  chunk_key: string;
  facility_count: number;
  items: SearchIndexEntry[];
  faq: Faq[];
  sources: Source[];
}

export interface PlaceLookup {
  key: string;
  kind: 'city' | 'zip';
  norm: string;
  label: string;
  city: string;
  city_slug: string | null;
  state: string;
  county: string;
  lat: number;
  lng: number;
  chunk_key: string;
  facility_count: number;
}

export interface SourceFreshness {
  source: string;
  name: string;
  url: string;
  expected_days: number;
  as_of: string | null;
  last_success_at: string | null;
  last_checked_at: string;
  status: 'ok' | 'late' | 'failed';
  note: string | null;
}

export interface SpotCheckItem {
  id: string;
  sample_date: string;
  kind: 'summary' | 'review';
  reason: 'sample' | 'reported';
  facility_slug: string;
  item_id: string;
  text: string;
  quotes: Quote[];
  source_sentences: SourceSentence[];
  source_url: string | null;
  checks: { name: string; passed: boolean }[];
}
