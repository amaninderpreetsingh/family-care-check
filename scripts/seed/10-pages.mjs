// Loads fixtures/pages into PAGES. Shapes: contracts/pages.schema.json.
//   facilities/*.json  FacilityPage      search/*.json   SearchChunk
//   cities/*.json      CityPage          places/*.json   PlaceLookup[]
//   freshness.json     SourceFreshness[]
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export default async function seed({ env, root }) {
  const dir = join(root, 'fixtures/pages');
  const read = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const readAll = (pattern) => globSync(pattern, { cwd: dir }).sort().map(read);

  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const gzip = (value) => new Uint8Array(gzipSync(JSON.stringify(value)));

  const statements = [];
  const upsert = (table, key, row) => {
    const columns = Object.keys(row);
    statements.push(
      env.PAGES.prepare(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
         ON CONFLICT (${key}) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(', ')}`,
      ).bind(...Object.values(row)),
    );
  };

  for (const page of readAll('facilities/*.json')) {
    const { slug, facility_id, kind, scope, state, status, robots, name, data_changed_at } = page;
    upsert('facility_pages', 'slug', {
      slug, facility_id, kind, scope, state, status, robots, name, city: page.address.city, data_changed_at,
      hash: hash(page), card: JSON.stringify(page.card), model: gzip(page),
    });
  }
  for (const chunk of readAll('search/*.json')) {
    upsert('search_chunks', 'key', { key: chunk.key, hash: hash(chunk), json: gzip(chunk) });
  }
  for (const city of readAll('cities/*.json')) {
    const { state, slug, name, county, facility_count, robots, data_changed_at } = city;
    upsert('city_pages', 'key', {
      key: `${state}/${slug}`, state, slug, name, county, facility_count, robots, data_changed_at,
      hash: hash(city), model: gzip(city),
    });
  }
  for (const place of readAll('places/*.json').flat()) upsert('places_lookup', 'key', { ...place, hash: hash(place) });
  if (existsSync(join(dir, 'freshness.json'))) {
    for (const source of read('freshness.json')) upsert('source_freshness', 'source', source);
  }
  upsert('meta', 'key', { key: 'generated_at', value: new Date().toISOString() });
  upsert('meta', 'key', { key: 'data_version', value: '1' });

  await env.PAGES.batch(statements);
}
