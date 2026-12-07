import { waitUntil } from 'cloudflare:workers';
import type { Email } from '../crypto/email';
import { env } from '../env';
import { reserveEmail } from '../guards/limits';
import { reportError } from '../observability/sentry';
import { emailCapAlert, type Message } from './templates';

const FROM = 'Family Care Check <no-reply@mail.familycarecheck.com>';

const OWNER = 'data@familycarecheck.com';

/** Today's emails are used up (`cap.emails`). */
export class EmailCapError extends Error {
  override name = 'EmailCapError';
}

/**
 * Takes one of today's emails, and alerts the owner when it was the last. sendEmail() does this itself.
 * Call it alone where not sending must look the same as sending. Throws EmailCapError.
 */
export async function takeEmail(): Promise<void> {
  const reserved = await reserveEmail();
  if (reserved === 'refused') throw new EmailCapError('Daily email cap reached');
  if (reserved === 'last') {
    waitUntil(
      deliver(OWNER, emailCapAlert(new URL('/admin', env.SITE_URL))).catch((error: unknown) =>
        reportError(error, { method: 'EMAIL', route: 'cap alert' }),
      ),
    );
  }
}

/**
 * Sends one email, or writes it to dev_outbox under FAKE_EXTERNALS.
 * Throws if it wasn't accepted, so never tell people to check their email after an error.
 */
export async function sendEmail(to: Email, message: Message): Promise<void> {
  await takeEmail();
  await deliver(to, message);
}

async function deliver(to: string, { subject, text, html }: Message): Promise<void> {
  if (env.FAKE_EXTERNALS) {
    await env.DB.prepare('INSERT INTO dev_outbox (to_email, subject, text, html) VALUES (?, ?, ?, ?)')
      .bind(to, subject, text, html)
      .run();
    return;
  }
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set');
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  // The status only: Resend's error text can quote the address.
  if (!response.ok) throw new Error(`Resend: HTTP ${response.status}`);
}
