// The planner's answers. Each key is the question's path: /plan/who, /plan/where and so on.

export type HelpNeed =
  | 'bathing'
  | 'medicines'
  | 'memory'
  | 'walking' // can't walk without help
  | 'nursing' // nursing care every day
  | 'rehab' // after a hospital stay
  | 'hospice'; // scored by Fit, but not a choice on the approved /plan/help screen

export type Coverage = 'medicare' | 'medicare_advantage' | 'medi_cal' | 'ltc_insurance' | 'va' | 'not_sure';

export interface PlanAnswers {
  who: 'me' | 'parent' | 'spouse' | 'other';
  /** lat, lng and county come from /api/search/resolve. null: not found. */
  where: {
    zip: string;
    max_miles: 5 | 15 | 30;
    lat: number | null;
    lng: number | null;
    county: string | null;
  };
  help: HelpNeed[];
  when: 'planning' | 'months' | 'weeks' | 'days';
  /** Not counting the home. */
  savings: 'under_2k' | '2k_50k' | '50k_250k' | 'over_250k' | 'no_answer';
  /** Each month, before tax. */
  income: 'under_2k' | '2k_4k' | '4k_8k' | 'over_8k' | 'no_answer';
  /** Owns a home. */
  home: 'yes' | 'no' | 'no_answer';
  /** A veteran, or the spouse of one. */
  veteran: 'yes' | 'no' | 'not_sure' | 'no_answer';
  coverage: Coverage[];
}
