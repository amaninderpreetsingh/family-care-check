import { expect, test } from 'vitest';
import janies from '../../../fixtures/pages/facilities/janies-home.json';
import type { PublicReview } from '../../../src/lib/db/reviews-read';
import type { FacilityPage } from '../../../src/lib/models/pages';
import { article, breadcrumbs, canonicalUrl, facilityPlace, organization } from '../../../src/lib/seo/jsonld';

const SITE = 'http://127.0.0.1:4321'; // SITE_URL in tests/setup/cloudflare-workers.ts
const facility = janies as unknown as FacilityPage;
const review = (ratings: PublicReview['ratings']) => ({ ratings });

test('canonical URLs are absolute, with no query, hash or trailing slash', () => {
  expect(canonicalUrl('/places/ca/foster-city/?sort=fit&utm_source=x#list')).toBe(`${SITE}/places/ca/foster-city`);
  expect(canonicalUrl('/?q=1')).toBe(`${SITE}/`);
});

test('organization, article and breadcrumbs', () => {
  expect(organization()).toMatchObject({ '@type': 'Organization', name: 'Family Care Check', url: `${SITE}/` });
  expect(article({ headline: 'Paying for care', path: '/guides/paying', dateModified: '2026-12-01' })).toMatchObject({
    '@type': 'Article',
    headline: 'Paying for care',
    url: `${SITE}/guides/paying`,
    dateModified: '2026-12-01',
    publisher: { '@type': 'Organization', name: 'Family Care Check' },
  });
  expect(breadcrumbs([{ name: 'Home', path: '/' }, { name: 'San Mateo County' }])).toEqual({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: `${SITE}/` },
      { '@type': 'ListItem', position: 2, name: 'San Mateo County' },
    ],
  });
});

test('a facility has its address and geo, and no geo when we have no location', () => {
  expect(facilityPlace(facility)).toEqual({
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: 'Janie’s Home',
    url: `${SITE}/facility/janies-home-foster-city-ca`,
    telephone: '+1 (650) 349-2943',
    address: {
      '@type': 'PostalAddress',
      streetAddress: '197 Flying Cloud Isle',
      addressLocality: 'Foster City',
      addressRegion: 'CA',
      postalCode: '94404',
      addressCountry: 'US',
    },
    geo: { '@type': 'GeoCoordinates', latitude: 37.56456, longitude: -122.26077 },
  });
  const unplaced = { ...facility, phone: null, address: { ...facility.address, lat: null, lng: null } };
  expect(Object.keys(facilityPlace(unplaced))).toEqual(['@context', '@type', 'name', 'url', 'address']);
});

test('a rating needs 3 of our own reviews with ratings, and each review counts once', () => {
  const two = [review({ care: 5, staff: 5, food: 2 }), review({ care: 1 })]; // 4 and 1
  expect(facilityPlace(facility, two)).not.toHaveProperty('aggregateRating');
  expect(facilityPlace(facility, [...two, review({})])).not.toHaveProperty('aggregateRating');
  expect(facilityPlace(facility, [...two, review({ safety: 3 }), review({})])).toHaveProperty('aggregateRating', {
    '@type': 'AggregateRating',
    ratingValue: 2.7,
    ratingCount: 3,
    bestRating: 5,
    worstRating: 1,
  });
});
