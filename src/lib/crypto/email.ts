// Email addresses are stored only as an HMAC (to find a person again) and as
// AES-GCM ciphertext (to write to them). Never log, show or store the address itself.
import { z } from 'zod';
import { env } from '../env';

/**
 * One plain address, trimmed and lowercased. Everything below takes only its output,
 * so a person always gets the same HMAC and a form can't slip in a second recipient.
 */
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email()).brand<'Email'>();
export type Email = z.output<typeof emailSchema>;

const IV_BYTES = 12;

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** users_emails.email_hmac. Also the key for per-email rate limits. */
export async function hashEmail(email: Email): Promise<string> {
  // Without the pepper anyone could reverse the hashes by trying known addresses.
  if (!env.EMAIL_HMAC_PEPPER) throw new Error('EMAIL_HMAC_PEPPER is not set');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(env.EMAIL_HMAC_PEPPER),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(email))));
}

async function encryptionKey(usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const raw = fromBase64(env.EMAIL_ENC_KEY ?? '');
  // AES would also accept a shorter, weaker key.
  if (raw.length !== 32) throw new Error('EMAIL_ENC_KEY is not 32 bytes');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

/** users_emails.email_ciphertext: base64 of a fresh random IV, then the ciphertext. */
export async function encryptEmail(email: Email): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = new TextEncoder().encode(email);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await encryptionKey('encrypt'), data);
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(sealed)));
}

/** Only for sending to a stored address. Throws if the ciphertext was changed. */
export async function decryptEmail(ciphertext: string): Promise<Email> {
  const bytes = fromBase64(ciphertext);
  const iv = bytes.slice(0, IV_BYTES);
  const key = await encryptionKey('decrypt');
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, bytes.slice(IV_BYTES));
  return new TextDecoder().decode(data) as Email;
}
