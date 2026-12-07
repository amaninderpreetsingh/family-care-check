# Family Care Check

Plain-English records, costs and next steps for California nursing homes and assisted living.
An Astro 7 site on Cloudflare Workers Free (D1, R2), plus a Python ETL in `etl/`. **This repo is public.**

## Setup
```sh
npm ci && npx playwright install chromium   # Node version: .nvmrc
(cd etl && uv sync)                         # Python 3.12 in etl/.venv
cp .dev.vars.example .dev.vars              # placeholders, for npm run dev
```

## Commands
`$ORCH_PORT` sets the port for dev and e2e (default 4321). A taken port is an error.

| Command | What it does |
|---|---|
| `npm run dev` | Dev server, local D1 and R2 in `.wrangler/state` |
| `npm run seed` | Migrates and seeds the dev databases |
| `npm run e2e:serve` | Builds, then serves the real Worker with a fresh seeded database in `.wrangler/e2e` |
| `npm run check:size` | Worker bundle ≤3 MiB gzipped (after a build) |
| `bash scripts/verify-gates.sh` | Proves each gate fails on a planted error |
| `python -m fcc_etl run <job>` | Runs one ETL job (`list` shows them all) |

**Gates. All must pass:**
```sh
npm run typecheck
npm run lint
npm test
npm run build
npx playwright test        # starts e2e:serve itself; projects phone (390x844) and desktop (1440x900)
cd etl && pytest           # activate etl/.venv first, or use `uv run pytest`
```
CI also runs `ruff check` in `etl/`, gitleaks and `check:size`.

## Rules for every task
- **S1's config is frozen:** package.json, lockfiles, pyproject, and the astro, ts, eslint, stylelint, vitest, playwright, wrangler and CI files, and this file. Every dependency is already installed. If you need a change, stop and ask the manager.
- **Bindings, vars and secrets:** only `import { env } from` `src/lib/env.ts`. Never `cloudflare:workers` env, `Astro.locals.runtime`, `import.meta.env` or `process.env` in `src/`. Server code only; pass values to browser scripts through data attributes. `waitUntil` may come from `cloudflare:workers`.
- **zod is version 4.** In content collections import `z` from `astro/zod`.
- **Worker types:** import them, e.g. `import type { D1Database } from '@cloudflare/workers-types'`. They are not global.
- **No inline executable scripts**, so no `client:*` directives: Astro adds inline scripts for them, which the CSP blocks.
- **React** only in `src/components/islands/*.tsx`, never server-rendered. The `.astro` wrapper's own `<script>` mounts it when idle or visible: `import('../islands/X.tsx')`, then `createRoot(el).render(...)` from `react-dom/client`.
- **Prerender** content pages with `export const prerender = true`. They get their vars at build time.
- **URLs have no trailing slash:** link to `/plan`, not `/plan/`. While prerendering, `Astro.url.pathname` ends in `.html`, so pass `canonical` and the current nav item explicitly.

## Test budget (owner rule; overrides a task's own test list)
Test only crucial checks and user flows.
- **Always:**
  - the 6 gates
  - unit or worker tests for logic that can hurt users or the owner:
    - data accuracy: verification checks, the Devonshire 2023 G finding, the Atria owner-change link, crosswalk, small-home rule, scoring
    - privacy and security: prod guard, Access JWT, CSP and no inline scripts, magic tokens, email crypto, guards and caps, photo never uploaded
    - moderation: failed checks never publish, negativity never removes
    - publish safety: no deletes, size guard
  - the X1 journeys and the X2 sweep
- **Playwright:** at most one spec per page task: the happy path plus its key empty or error state, in both projects. No per-screen a11y specs (X2 covers axe, keyboard and 48px site-wide). No styleguide specs.
- **Unit tests:** only the ones that prove the task's criteria. Usually 1 file with at most 5–8 focused cases: the main behaviour plus the one or two failures that would hurt users or data. None for trivial getters, types, pure markup or CSS, no near-duplicates, and no re-testing another task's logic. Page tasks with no logic get no unit tests.
- **Skip:** snapshot and visual-diff suites, exhaustive edge-case matrices, tests of third-party libraries, the same test at several layers. Guides get schema and readability checks only.
- **While iterating,** run only your own specs. Run the full gates once before READY.
- **Review budget** (overrides the worker skill's review defaults):
  - One `reviewer` per round: `full` first, then `re-review` on the diff only. It flags over-testing as well as missing crucial tests.
  - At most 2 rounds. Still blocking after that: `BLOCKED:` to the manager.
  - `/code-review`: risky tasks only, once, in round 1, at effort `low`.
  - `adversarial`: only P1, C2, ML1, SH3, SH4, AD1, DP1 and J12, once, in the final round.
  - Prose and content tasks (G0–G4, IP2, HL1): one reviewer round and nothing else.
  - A kind of finding that repeats goes to the manager to decide.
  - Stop a round's agents, servers and shells before the next round.
- **Verifier:** only in the final check, not per task.

## Where things go
- **Global CSS:** `src/styles/global/NN-*.css`, loaded by glob in number order. `00-tokens.css` is `design/tokens.css` unchanged, plus one block at the end for dark theme with "More contrast". It wins over any size written elsewhere.
- **Component and page CSS:** `src/styles/components/*.css` and `src/styles/pages/*.css`, imported by the component or page. Copy rules verbatim from `mocks/components.css`. Tokens only: lint bans hex colours and gradients. The mocks' print rules use `#000` and `#fff`; write `black` and `white`.
- **Icons:** `<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-NAME"/></svg>`. The layouts include the sprite.
- **Between components** use data attributes and DOM events, not imports: `data-dialog="ID"`, `data-compare="slug"`, `data-acc-open="#anchor"`, and the `fcc:toast` event with `{detail:{message}}`.
- **Styleguide pages:** `src/pages/styleguide/<name>.astro` with `StyleguideLayout`. They return 404 in production.
- **Tests:**
  - `tests/unit/<area>/`: node, renders `.astro` with the Container API. No bindings.
  - `tests/worker/<area>/`: workerd, real local D1 and R2, migrations already applied.
  - `e2e/<area>/`: use `e2e/helpers/a11y.ts` and `layout.ts`.
  - `etl/tests/`
- **Migrations:** `migrations/pages/NNNN_*.sql` and `migrations/app/NNNN_*.sql`.
- **Seeds:** `scripts/seed/NN-*.mjs`, run in name order. The contract is at the top of `scripts/seed-local.mjs`. Fixtures go in `fixtures/pages/**` and `fixtures/app/*.sql`.
- **ETL jobs:** `etl/fcc_etl/jobs/<name>.py` with `run(ctx) -> JobResult`. Files starting with `_` are not jobs. Work-database schema: `etl/fcc_etl/schema/NNN_*.sql`.
- **One owner each:** header nav (D2), admin nav (AD1), static sitemap routes (SEO1), CSP hosts (P1).

## Good to know
- **Test doubles:** `FAKE_EXTERNALS=1` fakes outside services. Tests use the placeholders in `.dev.vars.example`, never real keys.
- **Admin e2e:** sign a test Access token (RS256, `kid` `e2e`) with the private JWK in `.wrangler/e2e/access-key.json`. The server makes a new pair on each start.
- **On-device OCR:** files are served from `/vendor/tesseract/`; the options are in `scripts/vendor-tesseract.mjs`. The CSP needs `worker-src 'self' blob:` and `'wasm-unsafe-eval'` in `script-src`.
- **Deploy builds:** set `FCC_WRANGLER_CONFIG` to the rendered config when running `npm run build`. Keep that file outside `dist/`, which the build empties. This way prerendered pages get the live `PUBLIC_*` values.
- **Python HTTPS:** use `requests` (certifi). This Mac's `urllib` has no CA certificates.

## Production safety
- Live resources are named `fcc-*-production`, local ones `fcc-*-local`.
- Vitest, Playwright and pytest refuse to start if an environment variable, `wrangler.toml`, `.dev.vars` or `.env` matches `/prod|production/i`. Fix the cause; don't loosen the guard.
- No secrets in git. Real keys live in `~/.config/family-care-check/secrets.env` (`FCC_SECRETS_FILE`), Wrangler secrets and GitHub secrets.

## Never
- Facility-paid referrals, lead fees, "Get pricing" calls to action, phone capture, fake urgency, ads or ad pixels.
- AI-look patterns: purple, gradients, Inter/Geist/Fraunces, cream with terracotta, pill heroes, 3-icon-card grids, glass, emoji icons, ALL-CAPS eyebrows, "→" in buttons, colour-only status, or stars, rings or donuts for our score.
- Scrape Google Maps, store or cache Google ratings or summaries, summarise Google reviews, or put Google content beside a non-Google map.
- Fetch cdph.ca.gov `/_vti_bin/`, `/_layouts/` or `/_catalogs/`, data.chhs.ca.gov `/api/` or `/datastore/`, or canhr.org. Respect robots.txt everywhere. No logins, CAPTCHA solving, bot-wall bypass or browser impersonation.
- Seed fake reviews in production, remove a review for being negative, show an email address, or store a discharge photo.
- Show a ✗ item from `data_coverage.md` as if we had it, compare risk-adjusted with raw rates, or give an eligibility verdict or medical or legal advice.
- Affiliate links anywhere except `/discharge/going-home` and the fall-safety guide, always disclosed.

## Reading list
These live outside this public repo. Your task brief gives their paths.
- **Design:** `design/HANDOFF.md`, `design/tokens.css`, `design/system/`, `design/design_research.md` §(g), `mocks/*.html`, `mocks/components.css`, `mocks/app.js`, `mocks/_build/*.py`
- **Product and data:** `product_plan.md`, `data_coverage.md` (must be honoured), `infra/infrastructure.md` §5–§10 and §16–§17
- **Example facilities:** `poc_devonshire_oaks.md`, `poc_westwood_post_acute.md`, `mock_report.md`
- **Data traps:** `ca-nursing-home-data-traps.md`, `ca-nursing-home-data-endpoints.md`, `aging-one-stop-shop.md`, `ui-not-ai-looking.md`

## Commits
No AI attribution lines (no `Co-Authored-By`, no "Generated with").
