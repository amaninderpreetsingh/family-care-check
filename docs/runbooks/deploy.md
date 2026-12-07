# Deploy

Every push to `main` deploys itself once CI passes (`.github/workflows/deploy.yml`):

1. Stop if `main` already has a newer commit. That one deploys after its own CI run.
2. Render the live config from GitHub variables. A missing or placeholder value fails the run here.
3. Build, then check the config the build made.
4. Apply new D1 migrations to both databases.
5. Deploy the Worker.

## Set up once

Create the D1 databases `fcc-pages-production` and `fcc-app-production`, and the R2 buckets `fcc-raw-production` and `fcc-private-production`. A deploy never creates them.

In GitHub, create an environment called `production` and let only the `main` branch use it. Put these in the environment, or in the repository:

| Kind | Name | Value |
|---|---|---|
| Secret | `CLOUDFLARE_API_TOKEN` | Token with Workers Scripts edit, D1 edit and account read |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Account ID |
| Variable | `FCC_D1_PAGES_ID` | ID of `fcc-pages-production` |
| Variable | `FCC_D1_APP_ID` | ID of `fcc-app-production` |
| Variable | `PUBLIC_TURNSTILE_SITE_KEY` | Live site key (starts with `0x`) |
| Variable | `FCC_INDEXING` | `off` (default), `facilities` or `all` |
| Variable | `PUBLIC_CF_ANALYTICS_TOKEN` | Optional |
| Variable | `PUBLIC_GOOGLE_MAPS_BROWSER_KEY` | Optional |

Environment secrets are safer: only a job that uses the `production` environment can read them.

The Worker's own secrets (`TURNSTILE_SECRET_KEY`, `EMAIL_HMAC_PEPPER` and so on, listed in `src/lib/env.ts`) are set with `wrangler secret put`. Deploys keep them.

Attach `familycarecheck.com` to the Worker in the Cloudflare dashboard, under Domains. Deploys leave it alone. The `workers.dev` and preview addresses are switched off, because Cloudflare Access doesn't cover them.

## Dry run

```sh
gh workflow run deploy.yml --ref main -f dry_run=true
```

This does steps 1 to 3 and bundles the Worker. It never gets the Cloudflare token. Run it after changing a variable.

## Deploy again

A changed variable, such as `FCC_INDEXING`, goes live with the next deploy. To deploy the newest `main` now:

```sh
gh workflow run deploy.yml --ref main -f dry_run=false
```

It refuses if CI hasn't passed for that commit.

## Roll back

```sh
npx wrangler rollback --name family-care-check
```

This puts the previous Worker version back. It does not undo migrations, and the next push to `main` deploys over it, so revert the bad commit too.

Migrations run before the new Worker is live, and they stay if the deploy then fails. Write each one so the old Worker still works with it: add first, remove in a later deploy.

If a migration damaged data, restore the database to a time before it. This also drops everything written since, including new reviews:

```sh
npx wrangler d1 time-travel info fcc-app-production --timestamp 2027-01-31T18:00:00Z
npx wrangler d1 time-travel restore fcc-app-production --timestamp 2027-01-31T18:00:00Z
```

## Adding a var or binding

A var, database or bucket added to `wrangler.toml` also needs its live value in `scripts/render-wrangler-config.mjs`. Until it has one, the deploy fails.
