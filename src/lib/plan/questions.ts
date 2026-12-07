// The planner's 9 screens, in order. The wording is from the approved mocks.
import type { PlanAnswers } from './types';

export type Step = keyof PlanAnswers;
type ListStep = 'help' | 'coverage';
type ChoiceStep = Exclude<Step, ListStep | 'where'>;

interface Option<V> {
  value: V;
  label: string;
  hint?: string;
}

interface Base {
  /** "Question 5 of 6": the 4 money screens count as one. */
  number: number;
  part?: string;
  heading: string;
  hint?: string;
  /** The wording when the plan is for the person answering. */
  me?: { heading?: string; hint?: string };
}

export type Question =
  /** Pick one. `error` shows when nothing is picked. */
  | { [S in ChoiceStep]: Base & { step: S; kind: 'radio'; options: Option<PlanAnswers[S]>[]; error: string } }[ChoiceStep]
  /** Pick any number, or none. */
  | { [S in ListStep]: Base & { step: S; kind: 'checkbox'; options: Option<PlanAnswers[S][number]>[] } }[ListStep]
  | (Base & { step: 'where'; kind: 'where'; error: string });

export const MILES: PlanAnswers['where']['max_miles'][] = [5, 15, 30];

const NO_ANSWER = { value: 'no_answer', label: 'Prefer not to say' } as const;

export const QUESTIONS: Question[] = [
  {
    step: 'who',
    kind: 'radio',
    number: 1,
    heading: 'Who is this plan for?',
    options: [
      { value: 'me', label: 'Me' },
      { value: 'parent', label: 'My parent' },
      { value: 'spouse', label: 'My spouse or partner' },
      { value: 'other', label: 'Someone else' },
    ],
    error: 'Choose who this plan is for',
  },
  {
    step: 'where',
    kind: 'where',
    number: 2,
    heading: 'Where would care be?',
    hint: 'Where the person would live, not where you live.',
    me: { hint: 'Where you would like to live.' },
    error: 'Enter a 5-digit ZIP code, like 94404',
  },
  {
    step: 'help',
    kind: 'checkbox',
    number: 3,
    heading: 'What help is needed?',
    hint: 'Pick all that apply. Not sure? Leave this blank.',
    options: [
      { value: 'bathing', label: 'Help with bathing or dressing' },
      { value: 'medicines', label: 'Help with medicines' },
      { value: 'memory', label: 'Memory problems', hint: 'For example, getting lost or forgetting to eat' },
      { value: 'walking', label: "Can't walk without help" },
      { value: 'nursing', label: 'Needs nursing care every day', hint: 'For example, wound care or a feeding tube' },
      { value: 'rehab', label: 'Just had a hospital stay and needs rehab' },
    ],
  },
  {
    step: 'when',
    kind: 'radio',
    number: 4,
    heading: 'When is care needed?',
    options: [
      { value: 'planning', label: 'Planning ahead', hint: '6 months or more' },
      { value: 'months', label: 'In the next few months' },
      { value: 'weeks', label: 'Soon, within weeks' },
      { value: 'days', label: 'Within days' },
    ],
    error: 'Choose when care is needed',
  },
  {
    step: 'savings',
    kind: 'radio',
    number: 5,
    part: 'Money, part 1 of 4',
    heading: 'About how much is in savings?',
    hint: "Count bank accounts and investments. Don't count the home. A rough guess is fine.",
    options: [
      { value: 'under_2k', label: 'Under $2,000' },
      { value: '2k_50k', label: '$2,000 to $50,000' },
      { value: '50k_250k', label: '$50,000 to $250,000' },
      { value: 'over_250k', label: 'More than $250,000' },
      NO_ANSWER,
    ],
    error: 'Choose an amount, or “Prefer not to say”',
  },
  {
    step: 'income',
    kind: 'radio',
    number: 5,
    part: 'Money, part 2 of 4',
    heading: 'About how much money comes in each month?',
    hint: 'Social Security, pensions and other regular income, before tax.',
    options: [
      { value: 'under_2k', label: 'Under $2,000' },
      { value: '2k_4k', label: '$2,000 to $4,000' },
      { value: '4k_8k', label: '$4,000 to $8,000' },
      { value: 'over_8k', label: 'More than $8,000' },
      NO_ANSWER,
    ],
    error: 'Choose an amount, or “Prefer not to say”',
  },
  {
    step: 'home',
    kind: 'radio',
    number: 5,
    part: 'Money, part 3 of 4',
    heading: 'Do they own a home?',
    me: { heading: 'Do you own a home?' },
    options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }, NO_ANSWER],
    error: 'Choose an answer, or “Prefer not to say”',
  },
  {
    step: 'veteran',
    kind: 'radio',
    number: 5,
    part: 'Money, part 4 of 4',
    heading: 'Are they a veteran, or the spouse of one?',
    hint: 'Some veterans and spouses can get monthly help to pay for care.',
    me: { heading: 'Are you a veteran, or the spouse of one?' },
    options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }, { value: 'not_sure', label: 'Not sure' }, NO_ANSWER],
    error: 'Choose an answer, or “Prefer not to say”',
  },
  {
    step: 'coverage',
    kind: 'checkbox',
    number: 6,
    heading: 'What coverage do they have now?',
    hint: 'Pick all that apply. None? Leave this blank.',
    me: { heading: 'What coverage do you have now?' },
    options: [
      { value: 'medicare', label: 'Original Medicare', hint: 'The red, white and blue card' },
      { value: 'medicare_advantage', label: 'Medicare Advantage', hint: 'A private Medicare plan' },
      { value: 'medi_cal', label: 'Medi-Cal' },
      { value: 'ltc_insurance', label: 'Long-term care insurance' },
      { value: 'va', label: 'VA health care or benefits' },
      { value: 'not_sure', label: 'Not sure' },
    ],
  },
];
