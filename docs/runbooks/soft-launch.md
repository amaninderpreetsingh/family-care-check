# Soft launch

Puts the facility pages live and lets search engines in, with no promotion. Go in order. Steps 6, 8 and 9 are the launch checks: don't submit the sitemap until all three pass.

More detail: [deploy.md](deploy.md) for deploys, [etl.md](etl.md) for the data jobs.

## 1. Before the first deploy

- [ ] The domain is bought, and everything in [deploy.md, "Set up once"](deploy.md#set-up-once) is done. `FCC_INDEXING` is `off` or not set.
- [ ] `npx wrangler d1 list` shows the same two ids as the GitHub variables `FCC_D1_PAGES_ID` and `FCC_D1_APP_ID`.
- [ ] Bill photos expire after 30 days. The rule covers only `bills/`, because the same bucket holds the backups:

  ```sh
  npx wrangler r2 bucket lifecycle add fcc-private-production bills-30-days bills/ --expire-days 30
  npx wrangler r2 bucket lifecycle list fcc-private-production
  ```

- [ ] Cloudflare Email Routing sends data@familycarecheck.com to the owner's inbox. The owner chooses the address. Send a test email.
- [ ] Resend: click and open tracking are off for the sending domain.
- [ ] Google Cloud: Places UI Kit is on, and every Google API has a daily quota cap.
- [ ] `src/data/plan/va.json` has the VA rates for December 2026 to November 2027. It was written with the year before.
- [ ] Every number marked `"verify_by": "owner"` in `src/data/plan/*.json` still matches its `source_url`.

## 2. Deploy

Do a [dry run](deploy.md#dry-run), then deploy. The workflow applies the migrations before the new Worker goes live, which `0003_site_caps.sql` needs. If you ever deploy by hand, keep that order.

Then attach `familycarecheck.com` to the Worker, and add Cloudflare redirect rules from `http://` and `www.` to `https://familycarecheck.com`. Both of these should answer 301 with that address:

```sh
curl -sI http://familycarecheck.com/plan
curl -sI https://www.familycarecheck.com/plan
```

`https://familycarecheck.com/api/health` should say `"ok":true`.

## 3. Load the data

Set up the Mac and follow ["First load" in etl.md](etl.md#first-load), steps 1 to 3. `cdss_reports` alone needs about 16 nights.

Run `maintenance` once after the deploy, and once after each large load. It counts the bytes in R2 for the photo cap:

```sh
FCC_ENV=production .venv/bin/python -m fcc_etl run maintenance
```

The Python commands here run in the live clone's `etl` folder.

## 4. Publish in daily stages

Follow "First load", step 4: about 8,000 pages a day, and never over 80,000 rows written. D1's free plan stops at 100,000, and reviews may need the rest.

**After the first stage (required),** measure 20 facility pages. This is the first moment after the deploy when there are any. From the repo folder, after `npm ci` and `npx wrangler login`:

```sh
node scripts/cpu-probe.mjs --facilities
```

Write down the p50 and p95 of the "uncached" row:

| Date | Commit | p50 ms | p95 ms |
|---|---|---|---|
| | | | |

If the p95 is 10 ms or more, fix it before the next stage: see [Over the free limits](#over-the-free-limits).

When `publish` finishes by itself, do "First load", step 5. Then run `maintenance` again.

## 5. Check that a purge works

Nobody has tried this on the live site yet. Run the `curl` until it says `HIT`, then purge, wait 30 seconds and run it again:

```sh
curl -s -o /dev/null -D - https://familycarecheck.com/facility/devonshire-oaks-nursing-center-redwood-city-ca | grep -i x-fcc-cache
FCC_ENV=production .venv/bin/python -c 'from fcc_etl.jobs.publish import live; live()[2](["/facility/devonshire-oaks-nursing-center-redwood-city-ca"])'
```

- `MISS`: it works.
- Still `HIT`: purging by URL doesn't reach the Worker's cache. Stop and have `cacheKey()` in `src/lib/http/cache.ts` include `data_version` from the PAGES `meta` table, so each publish starts fresh. This is free. Until then a changed or hidden facility page can stay up for an hour.

## 6. CPU and request check (required, C123)

On the free plan a request gets 10 ms of CPU, and the site gets 100,000 requests a day. From the repo folder:

```sh
node scripts/cpu-probe.mjs
```

It sends 200 GET requests and reads their CPU times from the Worker's live log. It takes about 2 minutes.

- `PASS`: every kind of page has a p95 under 10 ms, and the daily estimate is under 80,000 requests.
- "No CPU time for…": the log missed some. Run it again. If all 200 are missing, look at one event from `npx wrangler tail family-care-check --format json`: Cloudflare may have renamed `cpuTime`.
- "status 503" for a sitemap or the search index, before any results: Cloudflare probably stopped that page for using too much CPU. Go to [Over the free limits](#over-the-free-limits).
- Any other `FAIL`: go to [Over the free limits](#over-the-free-limits).

The estimate is 2,000 visits a day, plus crawlers reading every page in the sitemaps once. A visit is 2 searches and 10 other requests. A search is up to 5: the page, its county's index and up to 3 neighbors. Once there is real traffic, use the real number: `--visits 500`.

**Expect trouble with some pages.** On 7 December 2026 we measured the local Worker with made-up data of about the real size. These are averages for the whole process. They include the local database, so the live numbers should be lower, but nobody knows by how much:

| Uncached page | CPU, at most |
|---|---|
| `/sitemaps/rcfe-1.xml` (5,000 homes) | 18.9 ms |
| Search for a ZIP code whose city has no page (reads all of Los Angeles County) | 12.9 ms |
| Nursing home page | 12.4 ms |
| `/places/tx` | 11.8 ms |
| Assisted living page | 10.7 ms |
| `/places/ca` | 8.6 ms |
| Search for a Los Angeles ZIP code | 8.4 ms |
| `/api/health`, which does almost nothing | 2.7 ms |

The probe doesn't cover the second row, because which ZIP codes those are depends on the data.

## 7. Open to search engines

Set the GitHub variable, then [deploy again](deploy.md#deploy-again):

```sh
gh variable set FCC_INDEXING --env production --body facilities
```

Leave out `--env production` if the variables are in the repository instead.

A deploy of the same commit keeps the old cached files: robots.txt for an hour, sitemaps for a day. So purge them:

```sh
FCC_ENV=production .venv/bin/python -c 'from fcc_etl.jobs.publish import live; live()[2](["/robots.txt", "/sitemap-index.xml", "/sitemaps/rcfe-1.xml", "/sitemaps/rcfe-2.xml", "/sitemaps/snf-ca.xml", "/sitemaps/places-1.xml"])'
```

Add any other file that the sitemap index lists.

If step 5 showed that purging doesn't work, push a new commit instead.

## 8. Smoke test (required, C122)

```sh
node scripts/prod-smoke.mjs
```

All five lines must say `ok`: home, one assisted living page, one nursing home page, robots.txt and the sitemap index. It only reads. Before step 7, the last two fail.

## 9. Google box (required)

Open a home that has a Google box on a phone and tap it. Google's rating should show. Check that the key works only on familycarecheck.com.

## 10. Submit the sitemap

In Google Search Console, verify the domain with a DNS TXT record and submit `https://familycarecheck.com/sitemap-index.xml`.

For the first two weeks, look at the Worker's requests and errors in the Cloudflare dashboard every day. Tell the owner if a day goes over 80,000 requests or shows "Exceeded CPU Limits".

**To close the site to search engines again,** set `FCC_INDEXING` to `off` and repeat step 7. Pages that Google already has take longer to go.

## Over the free limits

Tell the owner which pages are over and by how much. **The owner has decided to stay on the free plan (6 December 2026), so don't upgrade.** Make the pages lighter, then repeat step 6:

| Over | Free fix |
|---|---|
| `/sitemaps/*` | Lower `SITEMAP_SIZE` in `src/lib/db/pages.ts`, but keep it above the number of California nursing homes (about 1,200): `snf-ca.xml` is a single file, and the rest would drop out. 1,500 is safe. To go lower, first split `snf-ca` into numbered files, and update both scripts and step 7 |
| `/places/tx`, `/places/ca` | Split the page by county, or into numbered pages |
| Search | Put fewer homes in the page. The browser loads the rest anyway |
| Facility pages | First, cache more: a longer time in `ttl()` in `src/lib/http/cache.ts`, so fewer visits render the page (only if step 5 showed that purging works). Then trim the work in each render. Last, pre-build the California pages as static files |
| Requests a day | Serve `/data/index/*.json` as static files. Those don't count |

Workers Paid costs $5 a month and lifts both limits. It is the last resort and never automatic: if the free fixes fail, tell the owner, who alone can choose it.
