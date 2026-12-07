import { env } from '../env';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** The form field that the Turnstile widget adds. */
export const TURNSTILE_FIELD = 'cf-turnstile-response';

/** True only when Cloudflare confirms the token. A timeout or an outage counts as a no. */
export async function verifyTurnstile(token: unknown): Promise<boolean> {
  // Real tokens are at most 2,048 characters.
  if (typeof token !== 'string' || token === '' || token.length > 2048) return false;
  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return false;
    const result = (await response.json()) as { success?: unknown } | null;
    return result?.success === true;
  } catch {
    return false;
  }
}
