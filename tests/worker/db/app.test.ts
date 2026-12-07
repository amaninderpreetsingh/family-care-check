import { expect, test } from 'vitest';
import { getConfig } from '../../../src/lib/db/app';
import { env } from '../../../src/lib/env';
import { configSchemas, type ConfigKey } from '../../../src/lib/models/app';

test('the migration creates every app table', async () => {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
  expect(results.map((r) => r.name)).toEqual(
    expect.arrayContaining([
      'users_emails', 'magic_tokens',
      'reviews', 'price_reports', 'review_summaries', 'facility_contacts', 'facility_replies',
      'reports', 'correction_requests', 'suppressions', 'moderation_log',
      'web_review_cache', 'budget_counters', 'rate_limits',
      'saved_plans', 'disposable_domains', 'config', 'uploads', 'dev_outbox',
    ]),
  );
});

test('moderation_log rows can be added but never changed, deleted or replaced', async () => {
  const add = "INTO moderation_log (id, actor, object_type, object_id, action) VALUES (1, 'owner', 'review', '7', 'removed')";
  await env.DB.prepare(`INSERT ${add}`).run();
  await env.DB.prepare("INSERT INTO moderation_log (actor, object_type, object_id, action) VALUES ('owner', 'review', '8', 'held')").run();

  for (const sql of [
    "UPDATE moderation_log SET actor = 'nobody'",
    'DELETE FROM moderation_log',
    `INSERT OR REPLACE ${add.replace('owner', 'nobody')}`,
  ]) {
    await expect(env.DB.prepare(sql).run(), sql).rejects.toThrow('append-only');
  }
  const { results } = await env.DB.prepare('SELECT id, actor FROM moderation_log ORDER BY id').all();
  expect(results).toEqual([{ id: 1, actor: 'owner' }, { id: 2, actor: 'owner' }]);
});

test('a moderation_log id below 1 is refused, so it can’t block the rows that follow', async () => {
  const add = (id: string) =>
    env.DB.prepare(`INSERT INTO moderation_log (${id && 'id, '}actor, object_type, object_id, action) VALUES (${id && `${id}, `}'owner', 'review', '9', 'held')`).run();
  for (const id of ['-1', '0']) await expect(add(id)).rejects.toThrow('moderation_log ids start at 1');
  await add('');
  expect(await env.DB.prepare('SELECT min(id) > 0 AS ok FROM moderation_log').first('ok')).toBe(1);
});

test('a review can only be removed or hidden for a guideline reason, and being negative is not one', async () => {
  await env.DB.prepare(
    `INSERT INTO reviews (id, submission_id, facility_id, facility_slug, relationship, body)
     VALUES (1, 's1', 'f1', 'home-one', 'resident', 'The food was cold every day.')`,
  ).run();
  const remove = (reason: string | null) =>
    env.DB.prepare("UPDATE reviews SET status = 'removed', removal_reason = ? WHERE id = 1").bind(reason).run();
  await expect(remove(null)).rejects.toThrow('CHECK');
  await expect(remove('negative')).rejects.toThrow('CHECK');
  await remove('names');

  const hide = (reason: string) =>
    env.DB.prepare("INSERT INTO suppressions (facility_id, object_type, object_id, reason) VALUES ('f1', 'review', '1', ?)").bind(reason).run();
  await expect(hide('negative')).rejects.toThrow('CHECK');
  await hide('names');
});

test('config has the launch defaults, every row is valid, and edits apply at once', async () => {
  expect(await getConfig('cap.web_reviews')).toBe(300);
  expect(await getConfig('cap.discharge')).toBe(300);
  expect(await getConfig('cap.bills')).toBe(100);
  expect(await getConfig('limit.web_reviews.ip')).toEqual({ max: 10, per: 'day' });
  expect(await getConfig('limit.discharge.ip')).toEqual({ max: 5, per: 'hour' });
  expect(await getConfig('limit.share.ip')).toEqual({ max: 5, per: 'day' });
  expect(await getConfig('limit.share.email')).toEqual({ max: 3, per: 'day' });
  expect(await getConfig('limit.share.facility')).toEqual({ max: 20, per: 'day' });
  expect(await getConfig('spike')).toEqual({ max_24h: 3, min_count: 3, mean_multiple: 5, mean_days: 90 });
  expect(await getConfig('small_home')).toEqual({ max_beds: 6, min_reports: 3 });

  const { results } = await env.DB.prepare('SELECT key FROM config').all<{ key: ConfigKey }>();
  expect(results.map((r) => r.key).sort()).toEqual(Object.keys(configSchemas).sort());
  for (const { key } of results) await getConfig(key);

  await env.DB.prepare("UPDATE config SET value_json = '4' WHERE key = 'cap.bills'").run();
  expect(await getConfig('cap.bills')).toBe(4);
  await env.DB.prepare("DELETE FROM config WHERE key = 'cap.bills'").run();
  await expect(getConfig('cap.bills')).rejects.toThrow('cap.bills');
});
