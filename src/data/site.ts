// Facts and wording every page shares. The header menu is registered here too.

export const SITE_NAME = 'Family Care Check';

export const PHONES = {
  /** HICAP, the free state help line in the header. */
  hicap: { number: '1-800-434-0222', tel: 'tel:+18004340222' },
  /** Long-term care Ombudsman CRISISline, 24 hours. */
  ombudsman: { number: '1-800-231-4024', tel: 'tel:+18002314024' },
} as const;

/** Footer, home and score notes. */
export const INDEP = "No ads. Facilities don't pay us. We never ask for your phone number. Rankings aren't for sale.";
/** Beside every place a family contacts a facility. */
export const TRUST_LINE = 'No sign-up. We never sell your info. No facility will call you.';
export const FOOTER_TRUST = ['Not paid by facilities', 'Not medical or legal advice'] as const;
export const FOOTER_PRIVACY = 'No tracking. No cookies. No ads.';

export const DEFAULT_DESCRIPTION =
  "Free help for California families choosing a nursing home or assisted living, from the state's own records.";

export const NAV = [
  { href: '/plan', label: 'Make a care plan' },
  { href: '/search', label: 'Look up a place' },
  { href: '/urgent', label: 'Urgent help and hospital discharge' },
  { href: '/something-wrong', label: "Something's wrong at a facility" },
  { href: '/guides', label: 'Guides' },
  { href: '/help-lines', label: 'Free help lines' },
  { href: '/share', label: 'Share your experience' },
  { href: '/how-we-score', label: 'How we score' },
  { href: '/data-we-use', label: "What we can and can't tell you" },
] as const;

export type NavHref = (typeof NAV)[number]['href'];

export const FOOTER_LINKS = [
  { href: '/how-we-score', label: 'How we score' },
  { href: '/help-lines', label: 'All free help lines' },
  { href: '/data-we-use', label: "What we can and can't tell you" },
  { href: '/review-guidelines', label: 'Review guidelines' },
  // Not in the mocks: a live site needs these on every page.
  { href: '/about', label: 'About us' },
  { href: '/privacy', label: 'Privacy' },
  { href: '/terms', label: 'Terms' },
] as const;
