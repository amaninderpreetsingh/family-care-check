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
| Variable | `FCC_SITE_URL` | Optional. Only for the [preview on workers.dev](#preview-on-workersdev) |
| Variable | `FCC_INDEXING` | `off` (default), `facilities` or `all` |
| Variable | `PUBLIC_CF_ANALYTICS_TOKEN` | Optional |
| Variable | `PUBLIC_GOOGLE_MAPS_BROWSER_KEY` | Optional |

Environment secrets are safer: only a job that uses the `production` environment can read them.

The Worker's own secrets (`TURNSTILE_SECRET_KEY`, `EMAIL_HMAC_PEPPER` and so on, listed in `src/lib/env.ts`) are set with `wrangler secret put`. Deploys keep them.

Attach `familycarecheck.com` to the Worker in the Cloudflare dashboard, under Domains. Deploys leave it alone. The `workers.dev` address is off unless `FCC_SITE_URL` names it. Preview addresses are always off.

## Preview on workers.dev

Puts the site on `https://www.familycarecheck.workers.dev`, open to anyone with the link, until the domain is bought. Search engines are kept out whatever `FCC_INDEXING` says.

Cloudflare makes the address from the Worker's name, so the preview is its own Worker, called `www`. The domain uses `family-care-check`. Both use the same databases and buckets.

1. Add the hostname `www.familycarecheck.workers.dev` to the Turnstile widget. Without it, forms that check for a person can't be sent.
2. Set the address, with no slash at the end, then [deploy again](#deploy-again):

   ```sh
   gh variable set FCC_SITE_URL --env production --body https://www.familycarecheck.workers.dev
   ```

3. Secrets belong to one Worker name, so `www` starts with none. Put in every secret, and test a form:

   ```sh
   npx wrangler secret put TURNSTILE_SECRET_KEY --name www
   ```

   `EMAIL_HMAC_PEPPER` and `EMAIL_ENC_KEY` must be the same on both Workers. With a different key, stored email addresses can't be read. Leave out `CF_ZONE_ID`.

4. For `/admin` (untested until the owner sets it up): in Zero Trust, under Access > Applications, add a self-hosted application for only `www.familycarecheck.workers.dev/admin*`. Set the secrets `CF_ACCESS_AUD` to its tag and `CF_ACCESS_TEAM_DOMAIN` to the team domain. Until then `/admin` answers 403.

**Don't turn on Access in the Worker's own settings.** It puts the whole site behind a login.

Leave `CF_ZONE_ID` out of the Mac's `secrets.env` too. The data jobs then skip the cache purge, because `workers.dev` has no zone to purge. Its pages are cached all the same, so new data can take an hour to show, or a day in the sitemaps and the search index files. Deploying a new commit clears the cache.

Emails don't send until `mail.familycarecheck.com` is verified in Resend. People who save a plan or share a review see "We couldn’t send the email. Try again later."

**To switch to the domain:**

1. Change the variable, then [deploy again](#deploy-again). The preview stays up meanwhile:

   ```sh
   gh variable set FCC_SITE_URL --env production --body https://familycarecheck.com
   ```

2. Put every secret in again with `--name family-care-check`, now with `CF_ZONE_ID`. Use the same `EMAIL_HMAC_PEPPER` and `EMAIL_ENC_KEY`.
3. Make an Access application for `familycarecheck.com/admin*` and set `CF_ACCESS_AUD` to its tag.
4. Add `familycarecheck.com` to the Turnstile widget, and attach it to the Worker `family-care-check`.
5. Add `CF_ZONE_ID` to `secrets.env`. Without it, changed pages stay old in the cache for up to a day.
6. Once the domain works, delete the Worker `www` in the Cloudflare dashboard. Links to the preview stop working. Deleting it doesn't touch the databases or buckets.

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

During the [preview](#preview-on-workersdev), use `--name www`.

This puts the previous Worker version back. It does not undo migrations, and the next push to `main` deploys over it, so revert the bad commit too.

Cloudflare refuses to go back past a deploy that added or removed a Durable Object class (`[[migrations]]` in `wrangler.toml`). Revert the commit instead, but keep the class and its migration.

Migrations run before the new Worker is live, and they stay if the deploy then fails. Write each one so the old Worker still works with it: add first, remove in a later deploy.

If a migration damaged data, restore the database to a time before it. This also drops everything written since, including new reviews:

```sh
npx wrangler d1 time-travel info fcc-app-production --timestamp 2027-01-31T18:00:00Z
npx wrangler d1 time-travel restore fcc-app-production --timestamp 2027-01-31T18:00:00Z
```

## Adding a var or binding

A var, database or bucket added to `wrangler.toml` also needs its live value in `scripts/render-wrangler-config.mjs`. Until it has one, the deploy fails.

## The discharge lookup limit

`/api/discharge/match` allows each visitor 60 calls a minute. The Durable Object `MatchLimit` counts them, and deletes its count when the minute is over. If it fails, or the Free plan's daily Durable Object limits run out, lookups go ahead without a limit.

To check it live, send 80 calls at once. Expect 60 times `200` and 20 times `429`:

```sh
seq 80 | xargs -P 20 -I{} curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Origin: https://www.familycarecheck.workers.dev' -H 'Content-Type: application/json' --data '{"names":[]}' https://www.familycarecheck.workers.dev/api/discharge/match | sort | uniq -c
```
