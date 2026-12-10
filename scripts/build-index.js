'use strict';

/*
 * Write the prebuilt search index (cache/index.bin) for the snapshot on disk.
 *
 *   node scripts/build-index.js
 *
 * Run by the platform's build step (render.yaml), so the file exists in every
 * deploy and a cold start loads it instead of rebuilding it. See "A prebuilt
 * index" in lib/searchindex: the file is only used when its fingerprint matches
 * the snapshot and the scorer, so running this is an optimisation and never a
 * requirement — it exits 0 whenever it cannot produce one, so a failure here
 * can never fail a deploy.
 */

const { readCache } = require('../lib/ingest');
const searchIndex = require('../lib/searchindex');

try {
  const cached = readCache();
  if (!cached) { console.log('build-index: no snapshot on disk — nothing to index.'); process.exit(0); }
  const t = Date.now();
  const index = searchIndex.build(cached.snapshot.entities);
  const bytes = searchIndex.save(index, cached.snapshot);
  console.log(`build-index: ${cached.snapshot.count} entities, ${(bytes / 1e6).toFixed(1)}MB written to ${searchIndex.DEFAULT_INDEX_FILE} in ${Date.now() - t}ms`);
} catch (e) {
  console.warn(`build-index: skipped (${e.message})`);
}
