'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { finalizeSnapshot } = require('../lib/ingest');
const searchIndex = require('../lib/searchindex');

const sample = require(path.join(__dirname, '..', 'sample-data', 'sample.json'));
const snap = finalizeSnapshot(sample.entities, { publicationId: 'test', retrievedAt: '2026-01-01T00:00:00Z' });
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'idx-')), 'index.bin');

const QUERIES = ['Northern Star Trading', 'Dmitri Ivanov', 'IVANOV, Dmitri Sergeyevich', 'NSTL', 'Nothern Star', 'Soe Win', 'Mohammed Ali', 'Игорь Иванов'];
const pool = (idx, q) => { const c = searchIndex.candidates(idx, q); return c && c.slice().sort((a, b) => a - b); };

test('a saved index loads back identical: same tables, same candidate pools', () => {
  const file = tmp();
  const built = searchIndex.build(snap.entities);
  searchIndex.save(built, snap, file);
  const loaded = searchIndex.load(snap, file);
  assert.ok(loaded, 'a matching file loads');
  assert.equal(loaded.n, built.n);
  for (const t of ['gram', 'idIdx', 'acr', 'bigram']) {
    assert.deepEqual([...loaded[t].slots], [...built[t].slots], `${t} keys`);
    assert.deepEqual(loaded[t].offsets, built[t].offsets, `${t} offsets`);
    assert.deepEqual(loaded[t].values, built[t].values, `${t} postings`);
    assert.deepEqual(loaded[t].lens, built[t].lens, `${t} lengths`);
  }
  for (const q of QUERIES) assert.deepEqual(pool(loaded, q), pool(built, q), q);
});

test('an index is never used for a snapshot or scorer it was not built for', () => {
  const file = tmp();
  searchIndex.save(searchIndex.build(snap.entities), snap, file);
  // A different build of the data.
  assert.equal(searchIndex.load(Object.assign({}, snap, { retrievedAt: '2026-01-02T00:00:00Z' }), file), null);
  // The same build with a party added or removed.
  assert.equal(searchIndex.load(Object.assign({}, snap, { entities: snap.entities.slice(1), count: snap.count - 1 }), file), null);
  // The same ids in another order: positions would point at the wrong parties.
  assert.equal(searchIndex.load(Object.assign({}, snap, { entities: snap.entities.slice().reverse() }), file), null);
});

test('a missing, truncated or corrupt index file means "build it", never a crash', () => {
  const file = tmp();
  assert.equal(searchIndex.load(snap, file), null);
  searchIndex.save(searchIndex.build(snap.entities), snap, file);
  const buf = fs.readFileSync(file);
  fs.writeFileSync(file, buf.subarray(0, Math.floor(buf.length / 2)));
  assert.equal(searchIndex.load(snap, file), null);
  fs.writeFileSync(file, Buffer.from('not an index'));
  assert.equal(searchIndex.load(snap, file), null);
});

// ---- recall: transliteration hits that share a single folded trigram --------
const { screenEntity } = require('../lib/matcher');
const party = (id, name, aliases) => ({
  id: String(id), type: 'Entity', authority: 'OFAC', list: 'SDN List', name, programs: [],
  names: [{ name, primary: true }, ...aliases.map((a) => ({ name: a, primary: false, type: 'a.k.a.' }))],
});

test('a transliteration-only hit is in the candidate pool, so the fast path equals a full scan', () => {
  // SHENZHEN folds to SINZIN and SINJIN to SININ: they share ONE trigram (~SIN),
  // which scores 0.95 — a hit — but is under the pool's overlap rule for a
  // query this long. The folded-token lane has to bring it in.
  const E = [
    party(1, 'KOREA SINJIN TRADING CORPORATION', ['SINJIN GENERAL TRADING CORPORATION']),
    party(2, 'ACME HOLDINGS LIMITED', []),
    party(3, 'MUNDIR EXPORTS LLC', []),
    party(4, 'BARI SHIPPING LTD', []),
  ];
  const idx = searchIndex.build(E);
  for (const [q, want] of [['SHENZHEN', 0], ['MUNDHIR', 2], ['BAHRAWI', 3]]) {
    const full = E.map((e, i) => (screenEntity(q, e, 0.95, null) ? i : -1)).filter((i) => i >= 0);
    const pool = searchIndex.candidates(idx, q) || E.map((_, i) => i);
    for (const i of full) assert.ok(pool.includes(i), `${q}: scored hit ${E[i].name} is not in the pool`);
    if (q === 'SHENZHEN') assert.deepEqual(full, [want], 'the case this test pins: a hit exists on a full scan');
  }
});

test('the folded lane keeps the pool small: a token that only shares common bigrams stays out', () => {
  // Same first letter would not be enough on its own: these share SI and IN with
  // the query's folded form but are not within an edit of it.
  const E = [party(1, 'SINJIN TRADING', []), ...['SINGAPORE', 'SILVINIA', 'SIRINGA', 'SINOPEC'].map((n, i) => party(10 + i, n, []))];
  const idx = searchIndex.build(E);
  const pool = searchIndex.candidates(idx, 'SHENZHEN');
  assert.ok(pool.includes(0));
  assert.ok(!pool.includes(1), 'SINGAPORE is not a near-fold of SHENZHEN');
});
