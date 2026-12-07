import type { Email } from '../crypto/email';
import { env } from '../env';
import type { Message } from './templates';

const FROM = 'Family Care Check <no-reply@mail.familycarecheck.com>';

/**
 * Sends one email, or writes it to dev_outbox under FAKE_EXTERNALS.
 * Throws if it wasn't accepted, so never tell people to check their email after an error.
 */
export async function sendEmail(to: Email, { subject, text, html }: Message): Promise<void> {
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
