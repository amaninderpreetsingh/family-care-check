// Canonical URLs, and schema.org objects for BaseLayout's jsonLd prop.
import { INDEP, SITE_NAME } from '../../data/site';
import type { PublicReview } from '../db/reviews-read';
import { env } from '../env';
import type { FacilityPage } from '../models/pages';

const CONTEXT = { '@context': 'https://schema.org' };

/** The one public URL of a page: absolute, with no query, hash or trailing slash. */
export function canonicalUrl(path: string): string {
  const { origin, pathname } = new URL(path, env.SITE_URL);
  return origin + (pathname.replace(/\/+$/, '') || '/');
}

const publisher = () => ({ '@type': 'Organization', name: SITE_NAME, url: canonicalUrl('/') });

/** BaseLayout already puts this on every page. */
export const organization = () => ({
  ...CONTEXT,
  ...publisher(),
  description: `Free help for California families choosing a nursing home or assisted living, from public records. ${INDEP}`,
});

/** dateModified is YYYY-MM-DD, the same date the page shows. */
export const article = ({ headline, path, dateModified }: { headline: string; path: string; dateModified: string }) => ({
  ...CONTEXT,
  '@type': 'Article',
  headline,
  url: canonicalUrl(path),
  dateModified,
  publisher: publisher(),
});

/** From Home to this page. A step without a page of its own has no path. */
export const breadcrumbs = (steps: { name: string; path?: string }[]) => ({
  ...CONTEXT,
  '@type': 'BreadcrumbList',
  itemListElement: steps.map(({ name, path }, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    name,
    ...(path && { item: canonicalUrl(path) }),
  })),
});

const MIN_REVIEWS = 3;
const mean = (numbers: number[]) => numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

/** Each review counts once, as the average of the things it rated. */
function aggregateRating(reviews: Pick<PublicReview, 'ratings'>[]) {
  const rated = reviews.map((r) => Object.values(r.ratings)).filter((values) => values.length > 0);
  if (rated.length < MIN_REVIEWS) return undefined;
  return {
    '@type': 'AggregateRating',
    ratingValue: Math.round(mean(rated.map(mean)) * 10) / 10,
    ratingCount: rated.length,
    bestRating: 5,
    worstRating: 1,
  };
}

/**
 * A facility. reviews are getFacilityReviews().reviews: our own published ones, which
 * already follow the small-home rule. Never pass anything from Google.
 */
export function facilityPlace(
  { slug, name, state, phone, address }: Pick<FacilityPage, 'slug' | 'name' | 'state' | 'phone' | 'address'>,
  reviews: Pick<PublicReview, 'ratings'>[] = [],
) {
  const { street, city, zip, lat, lng } = address;
  const rating = aggregateRating(reviews);
  return {
    ...CONTEXT,
    '@type': 'LocalBusiness',
    name,
    url: canonicalUrl(`/facility/${slug}`),
    ...(phone && { telephone: `+1 ${phone}` }),
    address: {
      '@type': 'PostalAddress',
      streetAddress: street,
      addressLocality: city,
      addressRegion: state.toUpperCase(),
      postalCode: zip,
      addressCountry: 'US',
    },
    ...(lat !== null && lng !== null && { geo: { '@type': 'GeoCoordinates', latitude: lat, longitude: lng } }),
    ...(rating && { aggregateRating: rating }),
  };
}
