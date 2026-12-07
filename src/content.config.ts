// Content collections. A page or help line without its sources and review date fails the build.
import { defineCollection } from 'astro:content';
import { file, glob } from 'astro/loaders';
import { z } from 'astro/zod';

const text = z.string().trim().min(1);
const phone = z.string().regex(/^(\d{3}|(1-)?\d{3}-\d{3}-\d{4})$/, 'Write it like 1-800-434-0222, or 211');
const url = z.url({ protocol: /^https?$/ });

// YAML reads an unquoted date as a Date at midnight UTC. Pages get YYYY-MM-DD, so no
// time zone can move it to the day before.
const day = z.preprocess(
  (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : v),
  z.iso.date(),
);

const reviewed = {
  sources: z.array(z.object({ title: text, url })).min(1),
  last_reviewed: day,
};
const page = { title: text, description: text, ...reviewed };

const contact = z
  .object({ name: text, phone: phone.optional(), url: url.optional(), text })
  .refine((c) => c.phone || c.url, 'Needs a phone or a url');

export const schemas = {
  guides: z.object({
    ...page,
    /** null until a real person has reviewed it. */
    reviewer: z.object({ name: text, role: text }).nullable().default(null),
    /** Pages on this site. */
    related: z.array(z.object({ title: text, href: z.string().regex(/^\/(?!\/)/) })).default([]),
    /** Only the fall-safety guide may turn this on. */
    affiliate_allowed: z.boolean().default(false),
  }),

  // `today` and every `text` may hold inline HTML, such as <strong> and <a>.
  // The Markdown body is for extra sections.
  problems: z.object({
    ...page,
    /** Its place, title and text in the /something-wrong list. */
    order: z.int(),
    option: z.object({ title: text, text }),
    /** Who takes complaints: CDPH for nursing homes, Community Care Licensing for assisted living. */
    regulators: z.object({
      snf: contact.safeExtend({ agency: z.literal('cdph') }),
      rcfe: contact.safeExtend({ agency: z.literal('ccld') }),
    }),
    /** The Ombudsman, legal help and so on. */
    other_contacts: z.array(contact).default([]),
    today: z.array(text).min(1),
    steps: z.array(z.object({ title: text, text })).min(1),
    /** Plain text. The parts to fill in are in [brackets]. */
    letter: text,
  }),

  /** Pages show a Draft notice while legal_review is pending. */
  legal: z.object({ ...page, legal_review: z.enum(['pending', 'approved']) }),

  helplines: z.object({
    ...reviewed,
    name: text,
    kind: z.enum(['hicap', 'ombudsman', 'aaa', 'licensing', 'medi_cal', 'veterans', 'other']),
    phone,
    hours: text.optional(),
    text,
    /** County names without "County", or 'all' for a statewide or national line. */
    counties: z.union([z.literal('all'), z.array(text).min(1)]),
  }),
};

const markdown = (name: string) => glob({ base: `./src/content/${name}`, pattern: '*.md' });

export const collections = {
  guides: defineCollection({ loader: markdown('guides'), schema: schemas.guides }),
  problems: defineCollection({ loader: markdown('problems'), schema: schemas.problems }),
  legal: defineCollection({ loader: markdown('legal'), schema: schemas.legal }),
  helplines: defineCollection({ loader: file('src/content/helplines/ca.json'), schema: schemas.helplines }),
};
