// Saves one daily cap from the form on /admin. The middleware checks Access, and Astro
// refuses form posts from other sites.
import type { APIRoute } from 'astro';
import { isFeature, parseCap, setCap } from '../../../lib/admin/costs';

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const feature = form?.get('feature');
  if (!isFeature(feature)) return new Response('Unknown feature', { status: 400 });
  const cap = parseCap(form?.get('cap'));
  if (cap === null) return redirect(`/admin?invalid=${feature}#caps`, 303);
  await setCap(feature, cap);
  return redirect(`/admin?saved=${feature}#caps`, 303);
};
