// Closes one report or correction request from /admin/reports or /admin/corrections. The
// middleware checks Access, and Astro refuses form posts from other sites.
import type { APIRoute } from 'astro';
import { resolveCorrection, resolveReport } from '../../../lib/admin/queues';

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const queue = form?.get('queue');
  const id = Number(form?.get('id'));
  const action = form?.get('action');
  const note = form?.get('note');
  if (!Number.isSafeInteger(id) || id < 1) return new Response('Unknown item', { status: 400 });

  let result: string;
  if (queue === 'reports' && (action === 'close' || action === 'remove')) {
    result = await resolveReport(id, note, action === 'remove' ? String(form?.get('reason') ?? '') : null);
  } else if (queue === 'corrections' && (action === 'corrected' || action === 'declined')) {
    result = await resolveCorrection(id, note, action);
  } else {
    return new Response('Unknown action', { status: 400 });
  }
  return redirect(`/admin/${queue}?${new URLSearchParams({ item: String(id), result })}`, 303);
};
