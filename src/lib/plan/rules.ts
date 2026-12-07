// Turns the planner's answers into a plan: care level, cost, who pays and 7 steps.
// It says what a program covers and who decides, never whether someone qualifies.
// Every figure comes from src/data/plan/*.json, with its source and date.
import checklist from '../../data/plan/checklist.json';
import countyCosts from '../../data/plan/county-costs.json';
import mediCal from '../../data/plan/medi-cal.json';
import medicare from '../../data/plan/medicare.json';
import va from '../../data/plan/va.json';
import { PHONES } from '../../data/site';
import type { HelpNeed, PlanAnswers } from './types';

export interface Source {
  source_url: string;
  /** YYYY-MM-DD */
  as_of: string;
  verify_by: string;
  /** The owner must check this with the agency before launch. */
  verify_note?: string;
}

export interface CareLevel {
  id: 'rehab' | 'nursing_home' | 'memory_care' | 'assisted_living' | 'not_sure';
  title: string;
  why: string;
}

export interface PlanCost {
  /** The median listed charge for a day in a nursing home. Not a price. null outside California. */
  nursing_home: (Source & { value: number; year: number; area: string }) | null;
  /** null until a source is approved. */
  assisted_living: null;
  text: string;
}

export interface Payer {
  id: 'medicare' | 'medi_cal' | 'medicaid' | 'va' | 'ltc_insurance' | 'own_money';
  title: string;
  text: string[];
  sources: Source[];
}

export interface PlanStep {
  id: keyof typeof checklist;
  title: string;
  body: string[];
  items_label: string | null;
  items: string[];
  phone: { name: string; number: string; tel: string } | null;
}

export interface Plan {
  outside_ca: boolean;
  care_level: CareLevel;
  cost: PlanCost;
  who_pays: Payer[];
  steps: PlanStep[];
}

type Answers = Partial<PlanAnswers>;

/** What every section needs to know, worked out once. */
interface Context {
  answers: Answers;
  nursing: boolean;
  outside: boolean;
  askVa: boolean;
}

const ELDERCARE = { name: 'Eldercare Locator', number: '1-800-677-1116', tel: 'tel:+18006771116' };

const dollars = (n: number) => `$${n.toLocaleString('en-US')}`;

/** California ZIP codes start with 900 to 961. Without a full ZIP code we assume California. */
const isOutsideCa = (zip = '') => /^\d{5}/.test(zip) && (zip < '90000' || zip >= '96200');

function careLevel(help: HelpNeed[] = []): CareLevel {
  if (help.includes('rehab')) {
    const after = help.includes('nursing') ? ' Daily nursing care may still be needed afterwards.' : '';
    return {
      id: 'rehab',
      title: 'Short-term rehab in a nursing home',
      why: `Because of the hospital stay and the need for rehab.${after} A doctor should confirm.`,
    };
  }
  if (help.includes('nursing')) {
    return {
      id: 'nursing_home',
      title: 'Nursing home',
      why: "Because nursing care is needed every day. Assisted living usually can't give that. A doctor should confirm.",
    };
  }
  const walking = help.includes('walking')
    ? " Ask each place whether it can care for someone who can't walk without help."
    : '';
  if (help.includes('memory')) {
    return {
      id: 'memory_care',
      title: 'Assisted living with memory care',
      why: `Because of memory problems. A doctor should confirm.${walking}`,
    };
  }
  if (help.length) {
    return {
      id: 'assisted_living',
      title: 'Assisted living',
      why: `Because help is needed, but not nursing care every day. A doctor should confirm.${walking}`,
    };
  }
  return {
    id: 'not_sure',
    title: 'Ask a doctor what care is needed',
    why: "You haven't told us what help is needed.",
  };
}

function planCost({ answers, nursing, outside }: Context): PlanCost {
  const start = nursing ? '' : "Prices for assisted living aren't public. ";
  if (outside) {
    return {
      nursing_home: null,
      assisted_living: null,
      text: `${start}We only have nursing home charges for California. Ask each place for its price in writing.`,
    };
  }
  const county = answers.where?.county;
  const counties: Partial<Record<string, typeof countyCosts.state>> = countyCosts.counties;
  const own = county ? counties[county] : undefined;
  const area = own ? `${county} County` : 'California';
  const figure = (own ?? countyCosts.state).nursing_home;
  const missing = own ? '' : " We don't have a county figure here yet.";
  return {
    nursing_home: { ...figure, area },
    assisted_living: null,
    text: `${start}The typical listed charge at nursing homes in ${area} was ${dollars(figure.value)} a day in ${figure.year}. That's not a price.${missing}`,
  };
}

function medicarePayer({ coverage }: Answers): Payer {
  const { covered_days, full_days, hospital_days, daily_share } = medicare;
  const shares = daily_share.map((s) => `${dollars(s.value)} a day in ${s.year}`).join(' and ');
  const text = [
    "Medicare doesn't pay for assisted living or long-term care in a nursing home. It still pays for doctors, hospital care and hospice.",
    `It can pay for up to ${covered_days.value} days of skilled care or rehab in a nursing home in each benefit period, usually after at least ${hospital_days.value} days in a row as a hospital inpatient. Time under observation doesn't count.`,
    `With Original Medicare, the first ${full_days.value} days cost nothing once the hospital deductible is paid. After that the patient's share is ${shares}, up to day ${covered_days.value}.`,
  ];
  if (coverage?.includes('medicare_advantage')) {
    text.push('Medicare Advantage plans set their own costs, networks and approvals. Call the plan before choosing a place.');
  }
  return { id: 'medicare', title: 'Medicare', text, sources: [covered_days, full_days, hospital_days, ...daily_share] };
}

function waiverText(county: string | null | undefined): string {
  let where = 'It only runs in some counties.';
  if (county) {
    where = mediCal.waiver.counties.includes(county)
      ? `It runs in ${county} County.`
      : `${county} County isn't on the state's list for it.`;
  }
  return `In assisted living, Medi-Cal's Assisted Living Waiver can pay for care, but not rent, at homes that take it. ${where} There is a waiting list.`;
}

function mediCalPayer({ answers, nursing }: Context): Payer {
  const { asset_limit_one: one, asset_limit_each_more: more, look_back_months: lookBack, waiver } = mediCal;
  const { coverage, savings, home, where } = answers;
  const text = ['Medi-Cal can pay for nursing home care. Only the county can decide who qualifies.'];
  if (!nursing) text.push(waiverText(where?.county));
  text.push(
    `Medi-Cal has a savings limit: ${dollars(one.value)} for one person, plus ${dollars(more.value)} for each other person in the household. Some married couples can keep more.`,
  );
  if (savings === '50k_250k') {
    text.push('The savings range you chose is partly under and partly over the limit for one person. Ask the county early.');
  }
  if (savings === 'over_250k') {
    text.push('The savings range you chose is over the limit for one person. Ask the county or an elder-law attorney before spending savings.');
  }
  if (home !== 'no') {
    text.push("The home someone lives in, or plans to return to, usually doesn't count. Other homes do.");
  }
  text.push(
    `For nursing home care, the county can look at money or property given away in the last ${lookBack.value} months, but not during ${lookBack.not_counted}. Talk to an elder-law attorney before giving anything away.`,
  );
  if (coverage?.includes('medi_cal')) {
    text.push('Already on Medi-Cal? Tell the county before a move, and ask what the monthly share of cost would be.');
  }
  return { id: 'medi_cal', title: 'Medi-Cal', text, sources: nursing ? [one, more, lookBack] : [one, more, lookBack, waiver] };
}

function vaPayer(): Payer {
  const { veteran_alone_year: veteran, surviving_spouse_year: spouse } = va;
  return {
    id: 'va',
    title: 'VA Aid and Attendance',
    text: [
      'This is a monthly payment for some wartime veterans and surviving spouses who need help with daily care. Only the VA can decide who qualifies.',
      `From ${veteran.period}, the most it paid was ${dollars(veteran.value)} a year for a veteran with no dependents, and ${dollars(spouse.value)} a year for a surviving spouse with no dependents. Other income lowers it. The amounts change each December.`,
    ],
    sources: [veteran, spouse],
  };
}

function whoPays(context: Context): Payer[] {
  const { answers, outside, askVa } = context;
  const payers = [medicarePayer(answers)];
  if (outside) {
    payers.push({
      id: 'medicaid',
      title: 'Medicaid',
      text: ['Medicaid can pay for nursing home care. Each state has its own rules, and only the state can decide who qualifies.'],
      sources: [],
    });
  } else {
    payers.push(mediCalPayer(context));
  }
  if (askVa) payers.push(vaPayer());
  if (answers.coverage?.includes('ltc_insurance')) {
    payers.push({
      id: 'ltc_insurance',
      title: 'Long-term care insurance',
      text: ['Ask the insurance company what the policy covers, how long the wait is before it pays, and which places it accepts.'],
      sources: [],
    });
  }
  payers.push({
    id: 'own_money',
    title: answers.who === 'me' ? 'Your own money' : 'Their own money',
    text: ['Savings, monthly income, and sometimes the sale of a home. Get advice before selling a home.'],
    sources: [],
  });
  return payers;
}

/** Medicare or Medi-Cal questions come up unless other coverage and large savings rule out both. */
const needsCounselor = ({ coverage = [], savings }: Answers) =>
  savings !== 'over_250k' || !coverage.length || coverage.some((c) => c !== 'ltc_insurance' && c !== 'va');

function step(id: PlanStep['id'], changes: Partial<PlanStep> = {}): PlanStep {
  const { title, body, items_label, items } = checklist[id];
  return { id, title, body, items_label, items, phone: null, ...changes };
}

function counselorStep(first: boolean, outside: boolean): PlanStep {
  if (outside) {
    return step('counselor', {
      title: first ? 'Talk to a free counselor first' : 'Talk to a free counselor',
      body: [
        "Every state has free Medicare counselors who don't sell anything. The Eldercare Locator can tell you the local number.",
      ],
      phone: ELDERCARE,
    });
  }
  return step('counselor', {
    title: first ? checklist.counselor.title_first : checklist.counselor.title,
    phone: { name: 'HICAP', ...PHONES.hicap },
  });
}

function planSteps({ answers, nursing, outside, askVa }: Context): PlanStep[] {
  const medicaid = outside ? 'Medicaid' : 'Medi-Cal';
  const ask = [`The ${outside ? 'state' : 'county'} ${medicaid} office`, 'An elder-law attorney'];
  if (askVa) ask.push('A county veterans service office, about Aid and Attendance');
  if (answers.coverage?.includes('ltc_insurance')) ask.push('The long-term care insurance company');

  const costs = nursing
    ? [
        'The daily rate, and what it leaves out',
        'What Medicare or the health plan will pay, and for how long',
        `What happens if ${medicaid} starts paying later`,
      ]
    : [
        'Base monthly rent',
        'Care-level fee, and what moves someone to a higher level',
        'Memory-care add-on',
        'Move-in or community fee',
        'How much the price went up each year',
      ];

  const first = needsCounselor(answers);
  const counselor = counselorStep(first, outside);
  const doctor = step('doctor', outside ? { body: ['Ask the doctor what help is needed each day.'] } : {});
  const papers = step('papers', { items: checklist.papers.items.map((item) => item.replace('Medi-Cal', medicaid)) });
  return [
    ...(first ? [counselor, doctor, papers] : [doctor, papers, counselor]),
    step('pay', { items: ask }),
    step('shortlist'),
    step('visit'),
    step('costs', { items: costs }),
  ];
}

export function buildPlan(answers: Answers): Plan {
  const care_level = careLevel(answers.help);
  const context: Context = {
    answers,
    nursing: care_level.id === 'rehab' || care_level.id === 'nursing_home',
    outside: isOutsideCa(answers.where?.zip),
    askVa: answers.veteran !== 'no' || Boolean(answers.coverage?.includes('va')),
  };
  return {
    outside_ca: context.outside,
    care_level,
    cost: planCost(context),
    who_pays: whoPays(context),
    steps: planSteps(context),
  };
}
