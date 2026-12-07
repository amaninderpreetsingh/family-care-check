// Every email we send. The text is fixed apart from the link: nothing a visitor
// typed goes in, so our forms can't be used to send someone else's message, and
// the inbox never shows which facility a person wrote about.

export interface Message {
  subject: string;
  text: string;
  html: string;
}

interface Parts {
  subject: string;
  intro: string;
  button: string;
  notes: string[];
}

function message(link: URL, { subject, intro, button, notes }: Parts): Message {
  const closing = [...notes, 'Family Care Check. Free help for families. We never sell your info.'];
  return {
    subject,
    text: [intro, `${button}:\n${link.href}`, ...closing].join('\n\n'),
    html: [
      '<!doctype html><html lang="en"><body style="font-family:sans-serif;font-size:16px;line-height:1.5">',
      `<p>${intro}</p>`,
      // A URL's href has no double quotes or angle brackets.
      `<p><a href="${link.href.replaceAll('&', '&amp;')}">${button}</a></p>`,
      ...closing.map((line) => `<p>${line}</p>`),
      '</body></html>',
    ].join('\n'),
  };
}

const ONE_USE = 'This link works once, for 30 minutes.';

export const shareEmail = (link: URL) =>
  message(link, {
    subject: 'Confirm your email to send your review',
    intro: 'Thank you for sharing your experience. Please confirm this is your email address.',
    button: 'Confirm and send my review',
    notes: [
      `${ONE_USE} We check every review against our guidelines before it is published. Your email is never shown.`,
      'Didn’t write a review? Ignore this email and nothing will be published.',
    ],
  });

export const facilityReplyEmail = (link: URL) =>
  message(link, {
    subject: 'Your link to reply to a review',
    intro: 'You can now post a public reply for your facility on Family Care Check.',
    button: 'Write a reply',
    notes: [
      `${ONE_USE} We check every reply against our guidelines before it is published.`,
      'Didn’t ask for this? Ignore this email.',
    ],
  });

/** For saved_plans links, which work until the plan expires. */
export const planEmail = (link: URL) =>
  message(link, {
    subject: 'Your saved care plan',
    intro: 'Here is the private link to your plan. No password needed.',
    button: 'Open my plan',
    notes: [
      'The link works for 180 days. Anyone who has it can open the plan, so share it only with people you trust.',
      'Didn’t save a plan? Ignore this email.',
    ],
  });

/** To the owner, when the site has used up the day's emails. */
export const emailCapAlert = (admin: URL) =>
  message(admin, {
    subject: 'The site reached its daily email limit',
    intro: 'The site can’t send more emails until midnight UTC. Until then, people can’t send reviews. This can be a busy day or someone abusing a form.',
    button: 'Open the admin page',
    notes: ['The limit is cap.emails in the config table. Resend’s free plan allows 100 emails a day.'],
  });

/** Goes out instead of shareEmail. The page shows the same text for both, so only the inbox's owner learns this. */
export const alreadyReviewedEmail = (guidelines: URL) =>
  message(guidelines, {
    subject: 'You already sent a review of this place',
    intro:
      'Someone used this email address to send a review. We didn’t save it, because you already sent a review of the same place in the last 12 months.',
    button: 'Read our review guidelines',
    notes: [
      'To change or remove your review, write to data@familycarecheck.com from this address.',
      'Didn’t write a new review? Ignore this email. Your first review stays as it is.',
    ],
  });
