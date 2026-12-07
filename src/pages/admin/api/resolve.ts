// Closes one report or correction request from /admin/reports or /admin/corrections, or notes
// that the owner rechecked a changed report, or hides its new text. The middleware checks Access, and Astro refuses
// form posts from other sites.
import type { APIRoute } from 'astro';
import { hideRawText, recheckedStateText } from '../../../lib/admin/hide';
import { purgePages } from '../../../lib/admin/purge';
import { resolveCorrection, resolveReport } from '../../../lib/admin/queues';

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const queue = form?.get('queue');
  const id = Number(form?.get('id'));
  const action = form?.get('action');
  const note = form?.get('note');
  if (!Number.isSafeInteger(id) || id < 1) return new Response('Unknown item', { status: 400 });

  if (queue === 'state-text' && action === 'rechecked') {
    const query = new URLSearchParams({ did: action, result: await recheckedStateText(id, String(form?.get('seen'))) });
    return redirect(`/admin/reports?${query}`, 303);
  }
  if (queue === 'state-text' && action === 'hide') {
    const slugs = await hideRawText(id, String(form?.get('item')));
    const done = typeof slugs === 'string' ? slugs : await purgePages(slugs.map((slug) => `/facility/${slug}`));
    return redirect(`/admin/reports?${new URLSearchParams({ did: 'hide-state-text', result: done })}`, 303);
  }
  let result: string;
  if (queue === 'reports' && (action === 'close' || action === 'remove')) {
    result = await resolveReport(id, note, action === 'remove' ? String(form?.get('reason') ?? '') : null, form?.getAll('live').map(String));
  } else if (queue === 'corrections' && (action === 'corrected' || action === 'declined')) {
    result = await resolveCorrection(id, note, action);
  } else {
    return new Response('Unknown action', { status: 400 });
  }
  return redirect(`/admin/${queue}?${new URLSearchParams({ item: String(id), result })}`, 303);
};
