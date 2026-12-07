// Makes an RS256 key pair: private JWK to the given file, public JWKS to stdout.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const file = process.argv[2];
if (!file) throw new Error('usage: node scripts/e2e-access-key.mjs <private-key-file>');

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const meta = { kid: 'e2e', alg: 'RS256', use: 'sig' };

mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ ...privateKey.export({ format: 'jwk' }), ...meta }), { mode: 0o600 });
console.log(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), ...meta }] }));
