/**
 * Every fixed page search engines may list, for /sitemaps/static.xml. Add new ones here.
 * Not here: noindex pages, anything robots.txt blocks (such as the /plan/ questions),
 * and guides, facilities and cities, which have sitemaps of their own.
 */
export const STATIC_ROUTES = [
  '/',
  '/places/ca',
  '/plan',
  '/urgent',
  '/discharge',
  '/discharge/going-home',
  '/something-wrong',
  '/something-wrong/being-asked-to-leave',
  '/something-wrong/care-problems',
  '/something-wrong/abuse-or-neglect',
  '/something-wrong/billing',
  '/guides',
  '/help-lines',
  '/how-we-score',
  '/data-we-use',
  '/about',
  '/about/data',
  '/review-guidelines',
  '/corrections',
  '/privacy',
  '/terms',
] as const;
