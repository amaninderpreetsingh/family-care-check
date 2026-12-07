// Sends unhandled server errors to Sentry. An event is made from the error, the
// method and the route pattern only, never the URL, body, headers or IP address.
// The error's own text is scrubbed.
import { waitUntil } from 'cloudflare:workers';
import { env } from '../env';

/** Removes personal details that an error message may quote. Removing too much is fine. */
export function scrubText(text: string): string {
  // Cut first: the patterns below are slow on long text. The last word goes too,
  // because half an email address no longer looks like one.
  const short = text.length > 1000 ? text.slice(0, 1000).replace(/\S*$/, '') : text;
  return (
    short
      // JSON.parse errors quote the request body.
      .replace(/".*/s, '"[text]"')
      .replace(/\?[^\s')]+/g, '?[query]')
      .replace(/[^\s'<>(),;:=/]+(@|%40)[^\s'<>(),;:/]+/gi, '[email]')
      .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '[ip]')
      .replace(/[\da-f]*:[\da-f]*:[\da-f:]*/gi, '[ip]')
      .replace(/[\w-]{20,}/g, (word) => (/\d/.test(word) ? '[token]' : word))
  );
}

function stackFrames({ stack = '', message }: Error) {
  // The stack starts with the message, which could have lines that look like frames.
  return [...stack.replace(message, () => '').matchAll(/^\s+at (?:(.+?) \()?([^\s()]+):(\d+):(\d+)\)?$/gm)]
    .map(([, name, filename, line, column]) => ({
      function: name,
      filename,
      lineno: Number(line),
      colno: Number(column),
      in_app: true,
    }))
    .reverse();
}

export function reportError(thrown: unknown, { method, route }: { method: string; route: string }): void {
  const error = thrown instanceof Error ? thrown : new Error('Something that is not an Error was thrown');
  const transaction = `${method} ${route}`;
  const value = scrubText(error.message);
  const frames = stackFrames(error);
  console.error(transaction, `${error.name}: ${value}`, JSON.stringify(frames.slice(-5)));

  if (!env.SENTRY_DSN || env.FAKE_EXTERNALS) return;
  const dsn = new URL(env.SENTRY_DSN);
  const event = {
    event_id: crypto.randomUUID().replaceAll('-', ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level: 'error',
    environment: env.ENVIRONMENT,
    release: env.CACHE_VERSION,
    transaction,
    sdk: { name: 'fcc', version: '1', settings: { infer_ip: 'never' } },
    exception: { values: [{ type: error.name, value, stacktrace: { frames } }] },
  };
  const envelope = [{ event_id: event.event_id }, { type: 'event' }, event].map((part) => JSON.stringify(part));
  waitUntil(
    fetch(`${dsn.origin}/api${dsn.pathname}/envelope/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=fcc/1, sentry_key=${dsn.username}`,
      },
      body: envelope.join('\n'),
      signal: AbortSignal.timeout(5000),
    }).then(
      (response) => response.body?.cancel(),
      () => console.error('sentry: send failed'),
    ),
  );
}
