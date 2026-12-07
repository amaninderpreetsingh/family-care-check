// Posts to /api/share from the last two steps. The email address is never kept in the browser.
import { $, form, showProblems } from './share-draft';

const SENT = 'fcc:v1:share-sent';

/** What the "Check your email" page needs once the draft is gone. */
interface Sent {
  submission_id: string;
  slug: string;
  name: string;
}

export function getSent(): Sent | null {
  try {
    return JSON.parse(sessionStorage.getItem(SENT) ?? 'null') as Sent | null;
  } catch {
    return null;
  }
}

export function keepSent(sent: Sent) {
  sessionStorage.setItem(SENT, JSON.stringify(sent));
}

/** The server, or the bot check, said no. The message is for the page. */
class Refused extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** A token works once. */
const resetTurnstile = () => (window as Window & { turnstile?: { reset(): void } }).turnstile?.reset();

/** The bot check can take a few seconds, or need a tap. */
async function turnstileToken(): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const token = form.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]')?.value;
    if (token) return token;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Refused('turnstile', 'We couldn’t check that you’re a person, not a robot. Wait a few seconds, then try again.');
}

/** Returns the submission's id. Throws unless the server accepted it. */
export async function post(body: FormData): Promise<string> {
  body.set('cf-turnstile-response', await turnstileToken());
  // A bill photo can take a while on a slow phone connection.
  const response = await fetch('/api/share', { method: 'POST', body, signal: AbortSignal.timeout(60_000) });
  resetTurnstile();
  if (response.ok) return ((await response.json()) as { submission_id: string }).submission_id;
  const { error = '', message } = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
  throw new Refused(error, message ?? 'Something went wrong on our side. Try again in a few minutes.');
}

/** On submit, runs `send` with the address in #email and shows what went wrong. `leaves`: a good send goes to another page. */
export function onSend(send: (email: string) => Promise<void>, { leaves = false } = {}) {
  const input = $('email');
  const status = $('sending');
  const failed = $('send-failed');
  const button = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
  let sent = false;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (status.textContent || sent) return;
    failed.hidden = true;
    const email = input.value.trim();
    const valid = email !== '' && input.validity.valid;
    showProblems(valid ? [] : [{ field: 'email', message: 'Enter an email address like name@example.com' }]);
    if (!valid) return;
    status.textContent = 'Sending…';
    try {
      await send(email);
      sent = button.disabled = leaves;
    } catch (error) {
      if (!(error instanceof Refused)) resetTurnstile();
      const { code, message } = error instanceof Refused ? error : { code: '', message: 'Check your connection, then try again.' };
      if (code === 'email' || code === 'disposable_email') showProblems([{ field: 'email', message }]);
      else {
        failed.querySelector('p')!.textContent = message;
        failed.hidden = false;
        failed.focus();
      }
    } finally {
      status.textContent = '';
    }
  });
  button.disabled = false;
}
