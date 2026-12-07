// The link in the share email. Some mail programs open every link, so GET only leads to a
// page with a Confirm button, and the button's POST does the work.
import type { APIRoute } from 'astro';
import { peekMagicLink, redeemMagicLink } from '../../../lib/auth/magic';
import { confirmSubmission } from '../../../lib/share/spike';

const redirect = (status: 302 | 303, query: Record<string, string>) =>
  new Response(null, { status, headers: { Location: `/share/verified?${new URLSearchParams(query)}` } });

export const GET: APIRoute = ({ url }) => redirect(302, { t: url.searchParams.get('t') ?? '' });

export const POST: APIRoute = async ({ request }) => {
  const form = await request.formData().catch(() => null);
  const token = form?.get('t');
  const link = typeof token === 'string' ? await peekMagicLink(token, 'share') : null;
  if (typeof token !== 'string' || !link) return redirect(303, { done: 'expired' });
  // The link is used up last, so if saving fails the family can press Confirm again.
  const done = await confirmSubmission(link);
  await redeemMagicLink(token, 'share');
  return redirect(303, { done });
};
