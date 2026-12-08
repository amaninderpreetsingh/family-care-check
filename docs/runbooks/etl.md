# ETL on the Mac

The Mac runs every data job under launchd. Each job has a plist in `etl/launchd/`, and `install.sh` installs them.

Commands here run in the live clone's `etl` folder.

## Schedule

Times are the Mac's own clock, so keep it on Pacific time.

| When | Job | What it does |
|---|---|---|
| Every 15 min (:04, :19, :34, :49) | `review_checks` * | Checks new reviews and replies, then publishes or holds them |
| 02:13 | `maintenance` * | Deletes what must go, backs up the work database |
| 03:11 | `review_summary` * | "What families say" summaries |
| 03:41 | `bill_extract` * | Reads bill photos for the moderator |
| Sun 03:53 | `pbj` | Medicare payroll staffing |
| 5 Oct 04:07, 04:19 | `zcta`, `places` | ZIP codes and California towns, once a year |
| Mon, Thu 04:41 | `cdph_sea` | State fines and citations |
| 05:17 | `cdss_rcfe` | Assisted living licenses |
| 06:07 | `cdss_reports` | Assisted living reports, up to 2 hours. Up to 10 while over 500 licenses wait |
| 06:23 | `cms_current` | Medicare's nursing home data |
| 06:37, 06:43 | `hcai`, `dhcs_alw` | Files from /admin/uploads |
| 06:51 | `crosswalk` | Ties each nursing home's ids together |
| Mon, Thu 06:57 | `chf_pdfs` | Reports behind the fines, up to 2 hours |
| 07:01 | `upload_status` * | Tells /admin/uploads what became of each file |
| 07:05 | `summarize` | AI summaries on this Mac, up to 500 reports |
| 07:13, 07:29 | `geocode`, `google_ids` | Map locations and Google place ids |
| 08:17 | `verify_summaries` | Checks the new summaries |
| 08:23, 08:37, 08:53 | `build_snf`, `build_rcfe`, `build_index` | Builds the pages |
| 09:10 | `publish` * | Sends changed pages to the live site, up to 25,000 items per UTC day |
| 09:43 | `spot_check` * | Picks the owner's daily sample |
| 10:30 | `freshness` * | Alerts the owner about late sources |

\* Gets `FCC_ENV=production` from its plist, so it can write to the live databases.

`cms_archive` isn't scheduled. It runs once, by hand.

A job that runs late doesn't hold up the next one. What it missed goes out the next day. The builders and `publish` can run while `cdss_reports` is still reading: each license is saved all at once, and one whose read fails keeps its last whole list.

## Set up once

1. Make a clone that is only for the live jobs, so your own branches never run in production. Keep it out of Documents, Desktop and Downloads, where macOS blocks background jobs.

   ```sh
   git clone https://github.com/amaninderpreetsingh/family-care-check.git ~/family-care-check-live
   cd ~/family-care-check-live/etl && uv sync
   ```

   The work database is `data/work/fcc.sqlite` in this clone. Don't delete the clone.

2. Fill in `~/.config/family-care-check/secrets.env`:

   | Name | For |
   |---|---|
   | `CLOUDFLARE_ACCOUNT_ID`, `CF_ETL_TOKEN`, `CF_ZONE_ID` | D1 and the cache |
   | `FCC_D1_PAGES_ID`, `FCC_D1_APP_ID` | The live databases |
   | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 |
   | `FCC_R2_RAW_BUCKET`, `FCC_R2_PRIVATE_BUCKET` | The live buckets. Without the first, jobs look for `fcc-raw-local` |
   | `GOOGLE_MAPS_SERVER_KEY` | `google_ids` |
   | `RESEND_API_KEY`, `FCC_ALERT_EMAIL` | Alerts |

3. Start Ollama with the model in `OLLAMA_MODEL` (default `qwen3.6:35b-a3b`). While it is down, reviews wait and no summaries are written.

4. Keep the Mac plugged in, logged in and awake, with the lid open:

   ```sh
   sudo pmset -c sleep 0
   ```

5. Do the first load below. Then install every job:

   ```sh
   launchd/install.sh
   ```

## First load

Don't install everything on day one: `freshness` would send an alert every day.

1. Run these by hand, in this order: `zcta`, `places`, `cms_current`, `cms_archive` (about 35 minutes), `cdph_sea`, `cdss_rcfe`, `crosswalk`, `geocode`, `pbj`.

   ```sh
   .venv/bin/python -m fcc_etl run zcta
   ```

2. Install the jobs that load data, and the nightly backup:

   ```sh
   launchd/install.sh maintenance cdss_rcfe cdss_reports cms_current cdph_sea crosswalk chf_pdfs geocode google_ids
   ```

   `cdss_reports` needs about 8 days and `chf_pdfs` about 6 runs. To speed up `chf_pdfs`, also run it by hand on other days. If the same license says "the list moved" every night, two of its reports probably share a title.

3. Build by hand: `verify_summaries`, `build_snf`, `build_rcfe`, `build_index`. An assisted living home gets a page once its reports are read.

4. Publish:

   ```sh
   FCC_ENV=production .venv/bin/python -m fcc_etl run publish
   ```

   D1's free plan allows 100,000 written rows a day, shared with the database that stores reviews. An item takes about 2.4, so `publish` stops at 25,000 items per UTC day, counted over all runs, and says how many it held back. A new facility page takes 3 to 5: to send over 15,000 new ones, lower `DAILY_ITEMS` in `publish.py` first. The day resets at 00:00 UTC. Search lists go out only after all the pages they link to.

5. Then build and publish every day, while `cdss_reports` works through the rest:

   ```sh
   launchd/install.sh build_snf build_rcfe build_index publish
   ```

   Homes read after 08:37 get their page the next morning.

6. Run `launchd/install.sh` once `publish` holds nothing back, `cdss_reports` and `chf_pdfs` have each worked once, and Ollama works.

## Day to day

**Did the jobs work?** A failed job exits with 1. Only late sources and a failed `maintenance` alert you, so look here now and then:

```sh
sqlite3 -box ../data/work/fcc.sqlite "SELECT job, max(started_at) AS last_run, status, substr(message, 1, 80) AS message FROM job_runs GROUP BY job ORDER BY status, job"
```

Times are UTC. The full output is in `~/Library/Logs/familycarecheck/<job>.log`. A job that crashed before it started is only there.

**Run one now**, the way launchd does:

```sh
launchctl kickstart gui/$(id -u)/com.familycarecheck.publish
```

**Stop one** until the next `install.sh`:

```sh
launchctl bootout gui/$(id -u)/com.familycarecheck.summarize
mv ~/Library/LaunchAgents/com.familycarecheck.summarize.plist ~/.Trash/
```

Do both. With only the first, the job comes back the next time you log in.

**Update the code:**

```sh
git pull && uv sync && launchd/install.sh
```

During the first load, name the jobs as in its steps 2 and 5, or this installs every job.

This restarts only jobs whose plist changed. A new file in `etl/fcc_etl/schema/` is applied by the next job that runs.

**The Mac was asleep or off.** After sleep, launchd starts every missed job at once, so pages may be built from yesterday's data. After a shutdown, missed jobs don't run. Daily jobs fix both the next morning. Run `pbj`, `cdph_sea`, `chf_pdfs`, `zcta` or `places` by hand if the Mac was off on their day: the last two would wait a year. To catch up today, wait until the jobs have finished, then run the chain in order:

```sh
for job in cdss_rcfe cms_current hcai dhcs_alw crosswalk upload_status geocode verify_summaries build_snf build_rcfe build_index publish spot_check; do
  FCC_ENV=production .venv/bin/python -m fcc_etl run $job || echo "FAILED: $job"
done
```

**Summaries are far behind.** `summarize` does 500 reports a day, the newest first. To work through the rest, stop the scheduled one as above, run it by hand without a limit, then run `install.sh`:

```sh
.venv/bin/python -m fcc_etl run summarize
```

**Every month:** add the new DHCS list in /admin/uploads, and the HCAI and CDPH files when there are new ones. `dhcs_alw` fails as a reminder when the last list is over 45 days old.

## When a job stops

These stops protect the live pages: the last good data stays up. Look at the source first, then clear the stop.

**`cdss_rcfe`: the row count moved more than 5%.** If the state's file looks right:

```sh
.venv/bin/python -m fcc_etl run cdss_rcfe --accept-row-count
```

**`cdph_sea`: the file has under 80% of the last one's rows.** This can happen when a year drops out of the state's 5-year window. If the file looks right, lower `MIN_SHARE` in `etl/fcc_etl/jobs/cdph_sea.py` to 0.7.

**`chf_pdfs`: "10 pages in a row had no PDF field".** Open a few of the pages its log names on Cal Health Find.

- They show a report: the state changed its pages, and `find_pdf` in `chf_pdfs.py` needs a fix. Don't clear the stop.
- They have none: mark them, and the next run goes on. Pages of penalties under a year old are looked at again after 30 days.

  ```sh
  sqlite3 -cmd ".timeout 60000" ../data/work/fcc.sqlite "UPDATE chf_pages SET status = 'no PDF online', problem = NULL WHERE status = 'failed' AND problem LIKE '%had no PDF field%'"
  ```

If this keeps happening with pages that really have no report, change the job to clear them by itself after 30 days.

**`google_ids`: homes skipped after an outage** or a bad key. To try them again:

```sh
sqlite3 -cmd ".timeout 60000" ../data/work/fcc.sqlite "DELETE FROM google_attempts WHERE result = 'skipped'"
```

**`publish`: "over the 400 MB limit".** Nothing was sent. PAGES is close to D1's free 500 MB, so pages have to get smaller first. Don't raise the limit.

**`review_checks`, `summarize`: HTTP 501 from Ollama.** This Ollama build can't do structured output with that model. Update Ollama, or set `OLLAMA_MODEL` to a GGUF model.

## Restore

Stop every job first with `launchd/install.sh --uninstall`. Run `launchd/install.sh` when you are done.

**PAGES, after a D1 Time Travel restore** ([deploy.md](deploy.md#roll-back)). The Mac still thinks the newer pages are live. Make it send them all again, 25,000 items a day:

```sh
sqlite3 ../data/work/fcc.sqlite "UPDATE page_outputs SET published_hash = NULL"
```

Pages that are already right cost no writes.

**APP, after a D1 Time Travel restore.** Move the old files out of `modlog/` in the RAW bucket, so the weekly export starts a new chain.

**The work database.** Never rebuild it from scratch: homes could get new ids, and your decisions in the admin queue would be lost. Restore a backup instead:

1. Download the newest `backups/fcc-{date}.sqlite.gz` from the PRIVATE bucket. There are 7.
2. Move `fcc.sqlite`, `fcc.sqlite-wal` and `fcc.sqlite-shm` out of `data/work/`.
3. Unzip the backup to `data/work/fcc.sqlite`.

If there is no backup and you have to rebuild, publish everything again. Old pages stay live, because `publish` never deletes.
