// The buttons on /admin/facility-contacts. The middleware checks Access, and Astro refuses
// form posts from other sites.
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { findPage } from '../../../lib/admin/hide';
import { emailSchema } from '../../../lib/crypto/email';
import { addContact, getContact, newCode, revokeContact, sendLink, verifyContact } from '../../../lib/replies';

/** "{contact id}.{code}", until the browser closes. In the URL, the code would end up in logs. */
export const CODE_COOKIE = 'fcc-contact-code';

const newContact = z.object({
  // A page's address, or just its slug.
  facility: z.string().transform((text) => /([^/?#\s]+)\/*(?:[?#].*)?$/.exec(text.trim())?.[1] ?? ''),
  name: z.string().trim().min(1).max(100),
  role: z.string().trim().max(100).transform((text) => text || null),
});

export const POST: APIRoute = async ({ request, redirect, cookies }) => {
  const form = await request.formData().catch(() => null);
  const field = (name: string) => String(form?.get(name) ?? '');

  const back = (result: string, id?: number) => {
    const query = new URLSearchParams({ ...(id && { contact: String(id) }), result });
    return redirect(`/admin/facility-contacts?${query}`, 303);
  };
  const showCode = async (id: number) => {
    const code = await newCode(id);
    if (!code) return back('not_waiting', id);
    const secure = new URL(request.url).protocol === 'https:';
    cookies.set(CODE_COOKIE, `${id}.${code}`, { path: '/admin', httpOnly: true, sameSite: 'strict', secure });
    return back('code', id);
  };

  const action = field('action');
  if (action === 'add') {
    const parsed = newContact.safeParse({ facility: field('facility'), name: field('name'), role: field('role') });
    if (!parsed.success) return back('invalid');
    const page = await findPage(parsed.data.facility);
    if (!page) return back('no_facility');
    return showCode(await addContact(page, parsed.data.name, parsed.data.role));
  }

  const contact = await getContact(Number(field('id')));
  if (!contact) return new Response('Unknown contact', { status: 404 });
  const reviewId = Number(field('review'));
  switch (action) {
    case 'code':
      return showCode(contact.id);
    case 'verify': {
      const email = emailSchema.safeParse(field('email'));
      if (!email.success) return back('bad_email', contact.id);
      const code = field('code').replace(/\s/g, '');
      return back(await verifyContact(contact, { code, email: email.data, reviewId }), contact.id);
    }
    case 'send':
      return back(await sendLink(contact.id, reviewId), contact.id);
    case 'revoke':
      await revokeContact(contact);
      return back('revoked', contact.id);
    default:
      return new Response('Unknown action', { status: 400 });
  }
};
