// Distance, US states, and which state a ZIP code is in.
export { milesBetween } from '../score/fit';

export const STATE_NAMES: Record<string, string> = {
  al: 'Alabama', ak: 'Alaska', az: 'Arizona', ar: 'Arkansas', ca: 'California', co: 'Colorado', ct: 'Connecticut',
  de: 'Delaware', dc: 'Washington, D.C.', fl: 'Florida', ga: 'Georgia', gu: 'Guam', hi: 'Hawaii', id: 'Idaho',
  il: 'Illinois', in: 'Indiana', ia: 'Iowa', ks: 'Kansas', ky: 'Kentucky', la: 'Louisiana', me: 'Maine',
  md: 'Maryland', ma: 'Massachusetts', mi: 'Michigan', mn: 'Minnesota', ms: 'Mississippi', mo: 'Missouri',
  mt: 'Montana', ne: 'Nebraska', nv: 'Nevada', nh: 'New Hampshire', nj: 'New Jersey', nm: 'New Mexico',
  ny: 'New York', nc: 'North Carolina', nd: 'North Dakota', oh: 'Ohio', ok: 'Oklahoma', or: 'Oregon',
  pa: 'Pennsylvania', pr: 'Puerto Rico', ri: 'Rhode Island', sc: 'South Carolina', sd: 'South Dakota',
  tn: 'Tennessee', tx: 'Texas', ut: 'Utah', vt: 'Vermont', va: 'Virginia', vi: 'U.S. Virgin Islands',
  wa: 'Washington', wv: 'West Virginia', wi: 'Wisconsin', wy: 'Wyoming',
};

/** "Reno, Nevada". The District's name already has its city in it. */
export const cityAndState = (city: string, state: string) => (state.startsWith(`${city}, `) ? state : `${city}, ${state}`);

// Each state from its first 3 ZIP digits up to the next entry. '--' is military mail.
const ZIP_STARTS = (
  '005ny 006pr 008vi 009pr 010ma 028ri 030nh 039me 050vt 055ma 056vt 060ct 070nj 090-- 100ny 150pa 197de 200dc 201va ' +
  '202dc 206md 220va 247wv 270nc 290sc 300ga 320fl 340-- 341fl 350al 370tn 386ms 398ga 400ky 430oh 460in 480mi 500ia ' +
  '530wi 550mn 569dc 570sd 580nd 590mt 600il 630mo 660ks 680ne 700la 716ar 730ok 733tx 734ok 750tx 800co 820wy 832id ' +
  '840ut 850az 870nm 885tx 889nv 900ca 962-- 967hi 969gu 970or 980wa 995ak'
).split(' ');

/** The state a 5-digit ZIP code is in, or null. */
export function zipState(zip: string): string | null {
  const prefix = zip.slice(0, 3);
  const state = ZIP_STARTS.findLast((entry) => entry.slice(0, 3) <= prefix)?.slice(3);
  return state && state in STATE_NAMES ? state : null;
}
