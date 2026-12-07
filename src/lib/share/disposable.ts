import type { Email } from '../crypto/email';
import { env } from '../env';

/** True for a throwaway address, like x@mailinator.com or x@any.sub.mailinator.com. The ETL refreshes the list weekly. */
export async function isDisposable(email: Email): Promise<boolean> {
  const labels = email.slice(email.lastIndexOf('@') + 1).split('.');
  // The domain and each parent, down to the last two labels.
  const domains = labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
  // One JSON parameter: a long domain can have more labels than D1 allows parameters.
  const found = await env.DB.prepare(
    'SELECT 1 AS found FROM disposable_domains WHERE domain IN (SELECT value FROM json_each(?)) LIMIT 1',
  )
    .bind(JSON.stringify(domains))
    .first();
  return found !== null;
}
