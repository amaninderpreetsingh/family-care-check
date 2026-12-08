// The Worker's entry (`main` in wrangler.toml). Durable Object classes must be exported here.
import { handle } from '@astrojs/cloudflare/handler';

export { MatchLimit } from './lib/guards/match-limit';
export default { fetch: handle };
