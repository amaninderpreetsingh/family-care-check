// Links that can pay us. Only /discharge/going-home and the fall-safety guide may show them.
// We link to a kind of product, never a brand: the pages say what to look for.

/** The owner's Amazon Associates tag. OWNER_TAG is a placeholder until the account exists. */
const AMAZON_TAG: string = 'OWNER_TAG';

/** Amazon makes members say this. It isn't true until there is a real tag. */
export const AMAZON_NOTICE =
  AMAZON_TAG === 'OWNER_TAG' ? null : 'As an Amazon Associate we earn from qualifying purchases.';

const amazon = (search: string) =>
  `https://www.amazon.com/s?${new URLSearchParams({ k: search, tag: AMAZON_TAG })}`;

export const AFFILIATES = {
  'grab-bars': { label: 'See grab bars on Amazon', href: amazon('screw-in bathroom grab bar') },
  'bath-mat': { label: 'See non-slip bath mats on Amazon', href: amazon('non-slip rubber bath mat') },
  'night-light': { label: 'See night-lights on Amazon', href: amazon('automatic plug-in night light') },
  'shower-chair': { label: 'See shower chairs on Amazon', href: amazon('shower chair with back and arms') },
  'toilet-seat': { label: 'See raised toilet seats on Amazon', href: amazon('locking raised toilet seat with arms') },
} as const;

export type AffiliateId = keyof typeof AFFILIATES;
