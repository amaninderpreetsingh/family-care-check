import { expect, test } from 'vitest';
import { schemas } from '../../../src/content.config';
import data from '../../../src/content/helplines/ca.json';
import { COUNTIES, linesForCounty, STATEWIDE } from '../../../src/lib/helplines';

const ALL_58 =
  'Alameda,Alpine,Amador,Butte,Calaveras,Colusa,Contra Costa,Del Norte,El Dorado,Fresno,Glenn,Humboldt,Imperial,Inyo,Kern,Kings,Lake,Lassen,Los Angeles,Madera,Marin,Mariposa,Mendocino,Merced,Modoc,Mono,Monterey,Napa,Nevada,Orange,Placer,Plumas,Riverside,Sacramento,San Benito,San Bernardino,San Diego,San Francisco,San Joaquin,San Luis Obispo,San Mateo,Santa Barbara,Santa Clara,Santa Cruz,Shasta,Sierra,Siskiyou,Solano,Sonoma,Stanislaus,Sutter,Tehama,Trinity,Tulare,Tuolumne,Ventura,Yolo,Yuba'.split(
    ',',
  );
const phones = (county: string, kind: string) =>
  linesForCounty(county)
    .filter((l) => l.kind === kind)
    .map((l) => l.phone);

// The build only logs a bad entry, so this test has to fail on one.
test('every entry is valid, with its source and review date', () => {
  const bad = data.filter((line) => !schemas.helplines.safeParse(line).success).map((line) => line.id);
  expect(bad).toEqual([]);
  expect(new Set(data.map((line) => line.id)).size).toBe(data.length);
});

test('each of the 58 counties has HICAP, an Ombudsman and an Area Agency on Aging', () => {
  expect(ALL_58).toHaveLength(58);
  expect(COUNTIES).toEqual(ALL_58);
  for (const county of ALL_58) {
    // The city of Los Angeles has its own Area Agency on Aging, apart from the county's.
    const aaa = county === 'Los Angeles' ? ['aaa', 'aaa'] : ['aaa'];
    expect(linesForCounty(county).map((l) => l.kind), county).toEqual(['hicap', 'ombudsman', ...aaa]);
  }
});

// Read from the Department of Aging's county pages on 7 December 2026.
test('a county gets its own numbers', () => {
  expect(phones('San Mateo', 'hicap')).toEqual(['650-627-9350']);
  expect(phones('San Mateo', 'ombudsman')).toEqual(['650-780-5707']);
  expect(phones('San Mateo', 'aaa')).toEqual(['844-868-0938']);
  expect(phones('Fresno', 'ombudsman')).toEqual(['559-224-9177']);
  expect(phones('Sierra', 'hicap')).toEqual(['530-258-6827']);
  expect(phones('Los Angeles', 'aaa')).toEqual(['626-414-6439', '213-482-7252']);
  expect(linesForCounty('Washoe')).toEqual([]);
});

test('lists the statewide lines', () => {
  expect(STATEWIDE.map((l) => l.phone)).toEqual(['1-800-434-0222', '1-800-231-4024', '1-844-538-8766', '1-800-677-1116', '211']);
});
