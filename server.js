'use strict';

/*
 * Sanctions + export-control screening server (OFAC/EU/UN/UK + BIS/State).
 *
 *   node server.js            → live by default: serve cache instantly, refresh in background
 *   node server.js --demo     → offline: serve the fictional demo sample only
 *
 * Endpoints:
 *   GET  /healthz                        liveness + snapshot summary
 *   GET  /api/meta                       snapshot provenance + lists/programs + loading
 *   GET  /api/stats                      list composition, designation timeline, recent additions
 *   GET  /api/search?q=&authority=&list=&program=&threshold=&yob=&country=  screening
 *   GET  /api/graph/ego-network?id=&depth=   relationship ego-network
 *   GET  /api/networks                   every relationship network, largest first
 *   GET  /api/network?id=                one network: members and links
 *   GET  /api/ownership?id=              50% Rule: chains to a blocked owner
 *   GET  /api/entity?id=                 one party by id (permalink target)
 *   GET  /api/below-the-line?q=&threshold=   hit counts per threshold + the marginal hits
 *   GET  /api/changes                    parties added/removed by the last rebuild
 *   GET  /api/history?kind=&authority=&q=&bulk=&offset=&limit=   every rebuild's changes, newest first
 *   POST /api/refresh                    trigger a background live refresh (admin-gated)
 *
 * Public-facing hardening: security headers, per-IP rate limiting, input caps,
 * a short query-result cache, path-traversal-safe static serving, top-level
 * error handling (no crash on a bad request), and graceful shutdown. Terminate
 * TLS at a reverse proxy in front of this process.
 *
 * Compliance posture: results are ANALYSIS, not legal advice; the UI shows the
 * snapshot provenance so any determination is reproducible. Search queries are
 * never logged (they may contain personal names).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { refreshFeasibility } = require('./lib/memory');
const { screenEntity } = require('./lib/matcher');
const { finalizeSnapshot, readCache, staleAuthorities: staleAuthoritiesOf, EXPECTED_AUTHORITIES, CACHE_DIR } = require('./lib/ingest');
// Written by scripts/build-cache.js when it replaces the snapshot.
const CHANGES_PATH = path.join(CACHE_DIR, 'changes.json');
const { egoNetwork } = require('./lib/graph');
const { networkList, networkDetail, networkOf } = require('./lib/networks');
const { profile: ownershipProfile, summary: ownershipSummary, clusterOf: ownershipCluster } = require('./lib/ownership');
const { crossListing } = require('./lib/crosslist');
const history = require('./lib/history');
const { createLimiter, clientAddress } = require('./lib/ratelimit');
const { snapshotStats } = require('./lib/stats');
const searchIndex = require('./lib/searchindex');
const { expiredOn } = require('./lib/normalize');
const { securityHeaders, sendJson, encodeJson, sendEncoded, createStaticHandler } = require('./lib/http');

// ---- config (env-overridable) ----
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TTL_MS = Number(process.env.CACHE_TTL_MS) || 12 * 60 * 60 * 1000;
const DEMO_ONLY = process.argv.includes('--demo');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''; // if empty, manual /api/refresh is disabled
const TRUST_PROXY = process.env.TRUST_PROXY !== 'false';
// How many proxies in front of this process append to X-Forwarded-For. 1 for
// Render alone; 2 when Cloudflare (proxied DNS or the path Worker) sits in front
// of Render too. See clientIp.
const TRUST_PROXY_HOPS = Math.max(1, Math.floor(Number(process.env.TRUST_PROXY_HOPS)) || 1);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_Q = 120, MAX_FIELD = 80;
const MAX_RESULTS = 200; // top-scoring slice returned; payload reports the true total

const apiLimiter = createLimiter({ windowMs: 60000, max: Number(process.env.RATE_MAX) || 120 });
const searchLimiter = createLimiter({ windowMs: 60000, max: Number(process.env.SEARCH_RATE_MAX) || 30 });

let snapshot = loadSampleSnapshot();
let loading = false;
// Why the last refresh attempt did not run, when it was declined for memory.
// Surfaced through /api/meta: an operator looking at a stale snapshot should
// not have to read container logs to find out why it stopped updating.
let refreshBlocked = null;

function loadSampleSnapshot() {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-data', 'sample.json'), 'utf8'));
  return finalizeSnapshot(raw.entities, {
    source: 'DEMO / OFFLINE SAMPLE — fictional, not real sanctions data',
    publicationId: 'demo', retrievedAt: new Date().toISOString(), isLive: false,
  });
}

function startRefresh() {
  if (loading || DEMO_ONLY) return false;
  /*
   * Decline the refresh when the container cannot hold this process and the
   * worker at the same time.
   *
   * This is not a theoretical bound. The main process sits around 420MB once
   * the snapshot is parsed and the index is built; the worker is capped at
   * 300MB; the free tier is 512MB total. Starting it anyway got the container
   * OOM-killed, restarted into the same stale cache, and killed again — a loop
   * that could not break itself, because the refresh that would have fixed the
   * staleness was the thing doing the killing.
   *
   * Serving a snapshot that is a day old and saying so is a worse product and a
   * far better outcome than serving nothing.
   */
  const feasible = refreshFeasibility();
  if (!feasible.ok) {
    refreshBlocked = { reason: feasible.reason, limitMb: feasible.limitMb, rssMb: feasible.rssMb, at: new Date().toISOString() };
    console.warn(`Live refresh declined: ${feasible.reason}. Serving the bundled snapshot; the daily build is what updates it.`);
    return false;
  }
  refreshBlocked = null;
  loading = true;
  clearQueryCache();
  console.log('Live refresh started in background worker…');
  // Cap the worker heap so the fetch+parse GCs aggressively instead of pushing
  // the container over its memory limit (Render free = 512MB total).
  const w = new Worker(path.join(__dirname, 'lib', 'snapshot-worker.js'), {
    resourceLimits: { maxOldGenerationSizeMb: 300 },
  });
  w.on('message', (m) => {
    loading = false;
    if (m.ok) { const c = readCache(); if (c) { snapshot = c.snapshot; clearQueryCache(); warmIndex(); console.log(`Live snapshot ready: ${m.count} entities (pub ${m.publicationId}) in ${(m.ms / 1000).toFixed(0)}s`); } }
    else console.warn(`Live refresh failed: ${m.error}. Keeping current snapshot.`);
    w.terminate();
  });
  w.on('error', (e) => { loading = false; console.warn('Worker error:', e.message); });
  return true;
}

// ---- helpers ----
function clientIp(req) {
  return clientAddress(req, { trustProxy: TRUST_PROXY, hops: TRUST_PROXY_HOPS });
}

/*
 * Authorities a complete snapshot carries, minus the ones this snapshot
 * actually has. Reported to the client so the UI can say WHICH lists are not
 * being screened right now — a screening tool that quietly covers less than it
 * claims is worse than one that is visibly down, because the user reads an
 * empty result as "clear" either way.
 *
 * Computed from the entities present rather than from the source log, so a
 * snapshot built before source tracking existed still reports its gaps.
 */
function missingAuthorities() {
  if (!snapshot.isLive) return [];
  const have = new Set(snapshot.authorities || []);
  return EXPECTED_AUTHORITIES.filter((a) => !have.has(a));
}

// Authorities lagging the snapshot itself; see lib/ingest.
function staleAuthorities() {
  return staleAuthoritiesOf(snapshot);
}

function meta() {
  const missing = missingAuthorities();
  return {
    source: snapshot.source, isLive: !!snapshot.isLive, loading,
    canRefresh: !!ADMIN_TOKEN && !DEMO_ONLY,
    publicationId: snapshot.publicationId, publishedDate: snapshot.publishedDate || '',
    publications: snapshot.publications || [],
    retrievedAt: snapshot.retrievedAt,
    count: snapshot.count, lists: snapshot.lists, programs: snapshot.programs, authorities: snapshot.authorities || [],
    missingAuthorities: missing,
    /*
     * When each authority's data was actually retrieved. One snapshot date
     * cannot describe a snapshot whose parts were fetched days apart, and after
     * carry-forward they routinely are: a source that is down contributes its
     * last good records rather than nothing, so the other authorities can still
     * publish on time.
     */
    authorityFreshness: snapshot.authorityFreshness || {},
    staleAuthorities: staleAuthorities(),
    // Set when the instance is too small to refresh at runtime. The snapshot is
    // still whatever the last build published — it just will not get newer here.
    refreshBlocked,
    snapshotAgeHours: snapshot.retrievedAt
      ? Math.round((Date.now() - Date.parse(snapshot.retrievedAt)) / 36e5) : null,
    // Why each one is missing, when the snapshot recorded it.
    // A source that succeeded overall but lost a list on the way (an OFAC list
    // carried forward) is a failure too, just a partial one.
    sourceFailures: (snapshot.sources || []).filter((s) => !s.ok || (s.failedLists && s.failedLists.length))
      .map((s) => ({ label: s.label, authorities: s.authorities, error: s.error, partial: !!s.ok })),
  };
}

// ---- search (with a result cache + candidate prefilter) ----
// The snapshot is immutable and only changes on a refresh, which clears this
// cache, so a longer TTL cannot serve stale results — and repeat traffic on the
// same handful of names is most of the load.
//
// Entries are the encoded response (lib/http encodeJson), not the payload
// objects: a 200-row result is ~50KB gzipped against several hundred KB as live
// objects, and a byte budget rather than an entry count keeps a run of broad
// queries ("Bank", "Muhammad") from filling the heap of a 512MB instance.
const queryCache = new Map(); // key -> { t, enc }
const QCACHE_TTL = 10 * 60 * 1000, QCACHE_MAX = 500, QCACHE_MAX_BYTES = 16 * 1048576;
let queryCacheBytes = 0;
function cacheQuery(key, enc) {
  const old = queryCache.get(key);
  if (old) { queryCacheBytes -= old.enc.bytes; queryCache.delete(key); }
  queryCache.set(key, { t: Date.now(), enc });
  queryCacheBytes += enc.bytes;
  while (queryCache.size > QCACHE_MAX || queryCacheBytes > QCACHE_MAX_BYTES) {
    const [k, v] = queryCache.entries().next().value;
    queryCache.delete(k); queryCacheBytes -= v.enc.bytes;
  }
}
function clearQueryCache() { queryCache.clear(); queryCacheBytes = 0; }

// Candidate index, rebuilt whenever the snapshot object changes.
let index = null, indexedSnapshot = null;
function ensureIndex() {
  if (indexedSnapshot !== snapshot) {
    const t = Date.now();
    index = searchIndex.build(snapshot.entities);
    indexedSnapshot = snapshot;
    console.log(`Search index built: ${snapshot.count} entities in ${Date.now() - t}ms`);
  }
  return index;
}

// Build it off the back of boot instead of inside the first search: it takes
// ~1.5s over 38k entities, and making the first visitor of a cold instance pay
// for that is most of why the app feels slow after a restart.
//
// Deliberately delayed rather than immediate: parsing the cached snapshot
// leaves ~200MB of short-lived garbage, and building the index on top of it
// before that is collected pushes peak memory up on a small container. A few
// seconds later the heap has settled and the build costs only what it keeps.
const INDEX_WARM_DELAY_MS = 4000;
function warmIndex() {
  setTimeout(() => {
    try { ensureIndex(); } catch (e) { console.warn('index warm-up failed:', e.message); }
    warmDerived(snapshot);
  }, INDEX_WARM_DELAY_MS).unref();
}

/*
 * Build the per-snapshot structures every search result reads — the ownership
 * graph and clusters, the cross-listing groups — and the insights aggregate,
 * one per turn of the event loop, right after the snapshot is ready.
 *
 * Each is built lazily on first use anyway and kept for the snapshot's life, so
 * warming changes when the work happens, never how much is held. Left lazy, it
 * all landed on the first search of a cold instance, which took ~1.4s against
 * ~0.15s for the next one.
 */
async function warmDerived(snap) {
  const first = snap.entities.length ? snap.entities[0].id : null;
  if (first == null) return;
  const steps = [
    () => ownershipSummary(snap.entities, first),
    () => ownershipCluster(snap.entities, first),
    () => crossListing(snap.entities, first),
  ];
  for (const step of steps) {
    await new Promise((r) => setImmediate(r));
    if (snapshot !== snap) return; // superseded by a refresh
    try { step(); } catch (e) { console.warn('warm-up step failed:', e.message); }
  }
  /*
   * The two page-level aggregates, later. A search needs the ownership and
   * cross-listing structures above; only the Insights and Networks pages need
   * these, and a cold instance on a fraction of a core has the visitor who woke
   * it waiting on its CPU. Left for after the first requests have been served —
   * still before anyone opens those pages in the ordinary case, and computed on
   * demand if they do first.
   */
  setTimeout(() => {
    if (snapshot !== snap) return;
    for (const step of [() => snapshotStats(snap), () => networkList(snap.entities)]) {
      try { step(); } catch (e) { console.warn('warm-up step failed:', e.message); }
    }
  }, LATE_WARM_DELAY_MS).unref();
}
const LATE_WARM_DELAY_MS = 30000;

/*
 * Below-the-line testing.
 *
 * Tuning a match threshold without seeing what falls just under it is exactly
 * the practice regulators criticise: the false-positive side of the trade costs
 * review time, but the false-negative side is a strict-liability violation, so
 * a threshold change has to be justified by looking at the hits it would drop.
 * The app told analysts to do this ("below-the-line testing required before any
 * production change") while giving them no way to actually do it.
 *
 * One full scan at the slider's floor produces both halves of the answer: a
 * count at every step, and the actual records sitting between the floor and the
 * active threshold. It is deliberately a separate, opt-in request — the default
 * search stays on the recall-safe fast index, and this one cannot use it.
 */
/*
 * The lowest threshold the routine search path will accept.
 *
 * Below 0.95 the candidate index is not recall-safe, so /api/search falls back
 * to scoring every record — and at 38,210 records that does not fit. Measured
 * on the deployed instance, awake and loaded: the first full-scan query answers
 * 200 and the second is answered by a dead container. Restoring the BIS and
 * State lists grew the snapshot 20% and took the free tier past what it can do.
 *
 * So the slider stops at the point where the fast path is provably complete.
 * The capability that needs to go below it is threshold tuning, and that still
 * exists — see belowTheLine, which is opt-in, single-shot, and now declines
 * rather than dying when the instance cannot afford the scan.
 */
const MIN_SEARCH_THRESHOLD = 0.95;

// Headroom one full scan needs. Smaller than a refresh worker's, because the
// scan allocates transiently rather than holding a second snapshot.
const SCAN_HEADROOM_MB = 160;

const BTL_FLOOR = 0.8;      // how far below the line the tuning scan reaches
const BTL_STEP = 0.01;
const BTL_MAX_MARGINAL = 50;
const BTL_MAX_PREFIX = 25;

/*
 * What kind of identifier the query looks like.
 *
 * A vessel screened by IMO that returns nothing reads as "not listed". The
 * truth may be that the snapshot carries an IMO for 41 of 31,954 parties, which
 * is a completely different statement. Naming the interpretation and its
 * coverage turns a silent miss into a fact the user can act on.
 */
function identifierShape(q) {
  const raw = q.trim();
  const bare = raw.replace(/[^A-Za-z0-9]/g, '');
  if (/^IMO/i.test(raw) && /^\d{7}$/.test(bare.replace(/^IMO/i, ''))) return 'IMO';
  if (/^\d{7}$/.test(bare)) return 'IMO';
  if (/^\d{9}$/.test(bare)) return 'MMSI';
  if (/^0x[a-fA-F0-9]{40}$/.test(raw)) return 'Digital currency address';
  if (/^[13bA-Za-z][a-km-zA-HJ-NP-Z0-9]{25,60}$/.test(raw) && /\d/.test(raw) && /[A-Z]/.test(raw) && /[a-z]/.test(raw)) return 'Digital currency address';
  return null;
}

// How many parties in this snapshot carry each identifier type. Memoized per
// snapshot object; a refresh swaps the array and the cache falls away with it.
let idCoverageFor = null, idCoverageCache = null;
function identifierCoverage() {
  if (idCoverageFor !== snapshot.entities) {
    const counts = new Map();
    for (const e of snapshot.entities) {
      const seen = new Set();
      for (const id of e.identifiers || []) {
        const t = String(id.type || '').trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    idCoverageCache = counts;
    idCoverageFor = snapshot.entities;
  }
  return idCoverageCache;
}

/*
 * The scan runs in slices with the event loop free between them, the way
 * searchindex.buildAsync builds the index. It used to run in one synchronous
 * pass — 2 to 7 seconds on the free tier during which the process answered
 * nobody, every other visitor's search included. A worker thread would need
 * its own copy of the snapshot, ~250MB that a 512MB instance does not have;
 * yielding costs nothing. One scan at a time (see the route): two interleaved
 * scans would each take twice as long and hold twice the transient memory.
 */
const BTL_SLICE = 1500;
let btlRunning = false;

async function belowTheLine(params) {
  const q = (params.get('q') || '').trim().slice(0, MAX_Q);
  const listFilter = (params.get('list') || '').slice(0, MAX_FIELD);
  const programFilter = (params.get('program') || '').slice(0, MAX_FIELD);
  const authorityFilter = (params.get('authority') || '').slice(0, MAX_FIELD);
  const parsed = Number((params.get('threshold') || '').trim());
  const active = Number.isFinite(parsed) ? Math.min(1, Math.max(BTL_FLOOR, parsed)) : 0.95;
  const yob = /^\d{4}$/.test(params.get('yob') || '') ? params.get('yob') : '';
  const country = (params.get('country') || '').trim().slice(0, MAX_FIELD);
  const mods = (yob || country) ? { yob, country } : null;

  if (!q) return { query: q, active, floor: BTL_FLOOR, steps: [], marginal: [], marginalCount: 0, snapshot: meta() };

  const buckets = new Map();  // threshold step -> number of hits at or above it
  const marginal = [];
  let marginalCount = 0;

  /*
   * Literal "starts with", collected in the same pass.
   *
   * The scorer has no prefix channel — "Gazpr" scores nothing against GAZPROM
   * because a truncated token is not a near-miss under any of its similarity
   * measures — yet typing half a company name is what people actually do. This
   * is deliberately a plain string test rather than a new scoring channel: it
   * stays outside the score, so it cannot disturb the threshold or the
   * candidate index's recall invariant, and it is labelled as what it is.
   */
  const prefixQ = q.trim().toUpperCase();
  const usePrefix = /^[^\s]+$/.test(prefixQ) && prefixQ.length >= 3;
  const prefixHits = [];
  let prefixCount = 0;
  const startsWithQuery = (name) => {
    const n = String(name || '').toUpperCase();
    if (n.startsWith(prefixQ)) return true;
    // A token boundary inside the name, so "GAZPR" reaches
    // "PUBLIC JOINT STOCK COMPANY GAZPROM NEFT".
    const at = n.indexOf(prefixQ);
    return at > 0 && /[^A-Z0-9]/.test(n[at - 1]);
  };

  // Pinned for the whole scan: a refresh that swaps `snapshot` between slices
  // must not leave half the counts from one list and half from another.
  const scanned = snapshot;
  const entities = scanned.entities;
  for (let i = 0; i < entities.length; i++) {
    if (i && i % BTL_SLICE === 0) await new Promise((r) => setImmediate(r));
    const e = entities[i];
    if (authorityFilter && e.authority !== authorityFilter) continue;
    if (listFilter && !(e.lists || [e.list]).includes(listFilter)) continue;
    if (programFilter && !e.programs.includes(programFilter)) continue;

    if (usePrefix) {
      const names = (e.names && e.names.length) ? e.names : [{ name: e.name }];
      const hit = names.find((n) => startsWithQuery(n.name));
      if (hit) {
        prefixCount++;
        if (prefixHits.length < BTL_MAX_PREFIX) {
          prefixHits.push({
            id: e.id, name: e.name, authority: e.authority, list: e.list, lists: e.lists || [e.list],
            type: e.type, matchedName: hit.name, datePublished: e.datePublished,
          });
        }
      }
    }

    const m = screenEntity(q, e, BTL_FLOOR, mods);
    if (!m) continue;
    // One score, counted into every step it clears — so the counts are a real
    // cumulative curve, not independent re-runs that could disagree.
    for (let t = BTL_FLOOR; t <= 1.0001; t += BTL_STEP) {
      const step = Number(t.toFixed(2));
      if (m.score >= step) buckets.set(step, (buckets.get(step) || 0) + 1);
    }
    if (m.score < active) {
      marginalCount++;
      if (marginal.length < BTL_MAX_MARGINAL) {
        marginal.push({
          id: e.id, name: e.name, authority: e.authority, list: e.list, lists: e.lists || [e.list],
          type: e.type, programs: e.programs, sanctionsTypes: e.sanctionsTypes || [],
          datePublished: e.datePublished, attributes: e.attributes, addresses: e.addresses,
          names: e.names,
          score: m.score, matchType: m.matchType, matchedName: m.matchedName,
          matchedField: m.matchedField, explain: m.explain || '',
        });
      }
    }
  }

  const steps = [];
  for (let t = BTL_FLOOR; t <= 1.0001; t += BTL_STEP) {
    const step = Number(t.toFixed(2));
    steps.push({ threshold: step, count: buckets.get(step) || 0 });
  }
  marginal.sort(rankResults);
  prefixHits.sort((a, b) => String(a.name).localeCompare(String(b.name)));

  // If the query reads as an identifier, say so and say how much of the
  // snapshot could possibly have answered it.
  const shape = identifierShape(q);
  const coverage = identifierCoverage();
  const identifier = shape ? {
    shape,
    carriers: coverage.get(shape) || 0,
    total: scanned.count,
    // Every identifier type present, so "we hold almost no IMOs" is visible
    // rather than inferred.
    types: [...coverage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([type, n]) => ({ type, count: n })),
  } : null;

  return {
    query: q, active, floor: BTL_FLOOR, steps,
    marginal, marginalCount, truncated: marginalCount > marginal.length,
    prefix: prefixHits, prefixCount, prefixTruncated: prefixCount > prefixHits.length,
    identifier,
    snapshot: meta(),
  };
}

/*
 * Rank hits that score identically.
 *
 * A single-token query against a multi-token name is capped at exactly 0.96 by
 * the scorer, so a surname search flattens: "Putin" returns 16 hits of which 15
 * score 0.96, sorting by score alone does nothing, and the order falls out of
 * whatever the scan produced. Vladimir Putin came third, behind two of his
 * daughters matched on their PUTINA aliases.
 *
 * One tiebreak is real evidence: a hit on the party's own primary name is
 * stronger than a hit on an alias, so primaries come first.
 *
 * Beyond that the tie is genuine and the ordering must not pretend otherwise.
 * Every 0.96 hit for "Putin" is a three-token name matching on one token; the
 * differences left — 21 characters versus 29, a patronymic spelled -itj rather
 * than -ich — are not relevance, and sorting on them manufactures a ranking a
 * reader will believe. So the remaining order is by id: arbitrary, but stable
 * and reproducible, which is what matters when a result gets cited later.
 *
 * The honest half of this fix is `topScoreTies` below, which lets the UI say
 * the leaders are indistinguishable and point at what actually separates them.
 *
 * Scores are untouched — this only orders ties, so nothing crosses the
 * threshold that did not before.
 */
function rankResults(a, b) {
  // A lapsed restriction (an expired BIS denial order) ranks below every live
  // one: it is history, not an obligation, and must not head a result list
  // that a reviewer reads top-down. See lib/normalize lapsedDenial.
  if (!a.expired !== !b.expired) return a.expired ? 1 : -1;
  if (b.score !== a.score) return b.score - a.score;
  const primary = (r) => (r.matchedField === 'primary name' ? 0 : 1);
  if (primary(a) !== primary(b)) return primary(a) - primary(b);
  return String(a.id).localeCompare(String(b.id));
}

// The search response, encoded once and served from the cache on a repeat.
function searchEncoded(params) {
  const parsed = searchParams(params);
  if (!parsed.q) return encodeJson(search(parsed));
  const cached = queryCache.get(parsed.key);
  if (cached && Date.now() - cached.t < QCACHE_TTL) return cached.enc;
  const enc = encodeJson(search(parsed));
  cacheQuery(parsed.key, enc);
  return enc;
}

function searchParams(params) {
  const q = (params.get('q') || '').trim().slice(0, MAX_Q);
  const listFilter = (params.get('list') || '').slice(0, MAX_FIELD);
  const programFilter = (params.get('program') || '').slice(0, MAX_FIELD);
  const authorityFilter = (params.get('authority') || '').slice(0, MAX_FIELD);
  // Number(), not `parseFloat(...) || 0.95`: threshold=0 is falsy, so the old
  // form turned "widen the net as far as it goes" into the NARROWEST setting.
  const rawThreshold = (params.get('threshold') || '').trim();
  const parsedThreshold = rawThreshold === '' ? NaN : Number(rawThreshold);
  const threshold = Number.isFinite(parsedThreshold)
    ? Math.min(1, Math.max(MIN_SEARCH_THRESHOLD, parsedThreshold)) : 0.95;
  const yob = /^\d{4}$/.test(params.get('yob') || '') ? params.get('yob') : '';
  const country = (params.get('country') || '').trim().slice(0, MAX_FIELD);
  const mods = (yob || country) ? { yob, country } : null;
  const key = `${snapshot.publicationId}|${q}|${listFilter}|${programFilter}|${authorityFilter}|${threshold}|${yob}|${country}`;
  return { q, listFilter, programFilter, authorityFilter, threshold, mods, key };
}

function search({ q, listFilter, programFilter, authorityFilter, threshold, mods }) {
  if (!q) return { query: q, threshold, count: 0, results: [], snapshot: meta() };

  // At the default threshold the candidate index is recall-safe: every channel
  // that can reach 0.95 is reproducible from it (see the invariant in
  // lib/searchindex, checked by scripts/verify-recall.js). Below the default —
  // an analyst deliberately widening the net — we scan the full list, because
  // no cheap index covers what the scorer will accept down there.
  ensureIndex();
  const cand = threshold >= 0.95 ? searchIndex.candidates(index, q) : null;
  const pool = cand ? cand.map((i) => snapshot.entities[i]) : snapshot.entities;

  const results = [];
  for (const e of pool) {
    if (authorityFilter && e.authority !== authorityFilter) continue;
    // Membership, not primary label: an entity on both the Consolidated List
    // and the CMIC list must be reachable through either filter.
    if (listFilter && !(e.lists || [e.list]).includes(listFilter)) continue;
    if (programFilter && !e.programs.includes(programFilter)) continue;
    const m = screenEntity(q, e, threshold, mods);
    if (!m) continue;
    results.push({
      id: e.id, name: e.name, authority: e.authority, list: e.list, lists: e.lists || [e.list], type: e.type, title: e.title,
      programs: e.programs, sanctionsTypes: e.sanctionsTypes || (e.sanctionsType ? [e.sanctionsType] : []),
      legalAuthorities: e.legalAuthorities || [], datePublished: e.datePublished,
      names: e.names, addresses: e.addresses, idDocuments: e.idDocuments || [],
      relationships: e.relationships || [], attributes: e.attributes, identifiers: e.identifiers, remarks: e.remarks,
      score: m.score, matchType: m.matchType, matchedName: m.matchedName, matchedField: m.matchedField,
      explain: m.explain || '', corroborated: !!m.corroborated, conflict: !!m.conflict,
      expired: expiredOn(e),
      // 50 Percent Rule lead: does this party's ownership chain reach a blocked
      // person, and are there several of them (the aggregate case). Null when
      // there is nothing to report, so the row stays quiet unless it matters.
      derivative: ownershipSummary(snapshot.entities, e.id),
      // Which ownership structure this party belongs to. A 67-hit result set is
      // a different amount of work depending on whether it is 67 companies or
      // one group — and the count alone never says which.
      cluster: ownershipCluster(snapshot.entities, e.id),
      // The same real party listed by another authority. Four authorities
      // designate independently, so one shipowner can occupy four rows under
      // four spellings — and a reviewer who cannot see that counts four parties
      // and works four times. Null unless somebody else lists them.
      crossListed: crossListing(snapshot.entities, e.id),
    });
  }
  results.sort(rankResults);
  // `count` is every hit above the threshold; `results` is the top slice. The
  // UI must show the former and say when it is showing fewer — an analyst who
  // reads "200 matches" when 573 cleared the threshold has been misinformed.
  // How many hits share the top score. A surname query flattens everything to
  // one value, and a reader takes the first row for the best answer unless told
  // the leaders are indistinguishable — so tell them, and say what separates
  // them (date of birth, nationality, the corroborating-identifier inputs).
  const live = results.filter((r) => !r.expired);
  const topScore = live.length ? live[0].score : (results.length ? results[0].score : 0);
  const topScoreTies = (live.length ? live : results).filter((r) => r.score === topScore).length;

  const payload = {
    query: q, threshold, count: results.length,
    returned: Math.min(results.length, MAX_RESULTS), truncated: results.length > MAX_RESULTS,
    topScore, topScoreTies,
    results: results.slice(0, MAX_RESULTS), snapshot: meta(),
  };
  return payload;
}

// ---- static (path-traversal safe, cached, gzip) — see lib/http ----
const serveStatic = createStaticHandler(PUBLIC_DIR);

// ---- request router ----
function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const ip = clientIp(req);

  // Liveness, not readiness: the process is up and answering even while the
  // snapshot parses, which is exactly what a platform health check should see
  // so it does not kill a container mid-boot. `booting` reports the difference.
  if (p === '/healthz') return sendJson(res, 200, { status: 'ok', booting, live: !!snapshot.isLive, loading, entities: booting ? 0 : snapshot.count });

  if (p.startsWith('/api/')) {
    const rl = apiLimiter.check(ip);
    if (!rl.ok) return sendJson(res, 429, { error: 'rate limit exceeded' }, { 'Retry-After': String(rl.retryAfter) });

    /*
     * Until the snapshot is parsed, `snapshot` still holds the fictional sample
     * data the process starts with. Screening against that and returning it as
     * a result would be far worse than a short wait, so say plainly that the
     * data is not ready and let the client retry.
     */
    if (booting) {
      return sendJson(res, 503, {
        error: 'snapshot still loading — the server is starting up',
        booting: true,
      }, { 'Retry-After': '5' });
    }

    // Read-only endpoints: GET and HEAD only, uniformly.
    const readOnly = req.method === 'GET' || req.method === 'HEAD';

    if (p === '/api/meta') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, meta(), null, req);
    }

    // Aggregate list composition + most-recent designations. Memoized per
    // snapshot in lib/stats, so this is a map lookup after the first call.
    if (p === '/api/stats') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const s = snapshotStats(snapshot);
      return sendJson(res, 200, Object.assign({ loading }, s), null, req);
    }

    if (p === '/api/search') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const sr = searchLimiter.check(ip);
      if (!sr.ok) return sendJson(res, 429, { error: 'search rate limit exceeded' }, { 'Retry-After': String(sr.retryAfter) });
      return sendEncoded(res, 200, searchEncoded(url.searchParams), null, req);
    }

    /*
     * One party by id — the record behind a permalink.
     *
     * A search URL is not a stable reference to a hit: it re-runs the matcher,
     * so the same link resolves to a different set as the snapshot moves or the
     * threshold changes, and it can never point at one party unambiguously.
     * A compliance file needs to cite the record, not the query that found it.
     */
    if (p === '/api/entity') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const id = (url.searchParams.get('id') || '').slice(0, 40);
      if (!/^[\w:.-]+$/.test(id)) return sendJson(res, 400, { error: 'invalid id' });
      const e = snapshot.entities.find((x) => String(x.id) === id);
      if (!e) return sendJson(res, 404, { error: 'not found in this snapshot' });
      return sendJson(res, 200, {
        entity: Object.assign({}, e, {
          lists: e.lists || [e.list],
          derivative: ownershipSummary(snapshot.entities, e.id),
          // Every other listing of this party, with what justifies the link.
          // On the entity itself, not beside it, because the permalink page
          // renders the record through the same builder the result card uses.
          crossListed: crossListing(snapshot.entities, e.id),
          // The relationship network this party belongs to, if any (lib/networks).
          network: networkOf(snapshot.entities, e.id),
        }),
        ownership: ownershipProfile(snapshot.entities, e.id),
        snapshot: meta(),
      }, null, req);
    }

    // Full derivative-blocking profile for one party: the ownership chains that
    // reach a blocked person, plus its own subsidiaries and control-only links.
    if (p === '/api/ownership') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const id = (url.searchParams.get('id') || '').slice(0, 40);
      if (!/^[\w:.-]+$/.test(id)) return sendJson(res, 400, { error: 'invalid id' });
      const prof = ownershipProfile(snapshot.entities, id);
      if (!prof) return sendJson(res, 404, { error: 'entity not found in snapshot' });
      prof.snapshot = meta();
      return sendJson(res, 200, prof, null, req);
    }

    /*
     * What the last snapshot rebuild added and removed.
     *
     * Computed at build time (scripts/build-cache.js) because a removal cannot
     * be derived from the current snapshot — a delisted party simply is not
     * there. Additions alone would be half the picture, and the missing half is
     * the one that lets a firm release blocked funds.
     */
    if (p === '/api/changes') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      try {
        const raw = fs.readFileSync(CHANGES_PATH, 'utf8');
        return sendJson(res, 200, Object.assign(JSON.parse(raw), { snapshot: meta() }), null, req);
      } catch {
        return sendJson(res, 200, { unavailable: true, snapshot: meta() }, null, req);
      }
    }

    /*
     * Every build's additions and removals, newest first — so "when was this
     * party delisted?" is still answerable after the next build overwrites
     * changes.json. See lib/history.
     */
    if (p === '/api/history') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const sp = url.searchParams;
      const kind = ['added', 'removed'].includes(sp.get('kind')) ? sp.get('kind') : '';
      const builds = history.readHistory();
      const out = history.events(builds, {
        kind,
        authority: (sp.get('authority') || '').slice(0, MAX_FIELD),
        q: (sp.get('q') || '').slice(0, MAX_Q),
        bulk: sp.get('bulk') !== '0',
        offset: Math.max(0, Math.min(1e6, parseInt(sp.get('offset'), 10) || 0)),
        limit: Math.max(1, Math.min(500, parseInt(sp.get('limit'), 10) || 100)),
      });
      return sendJson(res, 200, Object.assign({ summary: history.summary(builds), bulkThreshold: history.BULK_THRESHOLD }, out, { snapshot: meta() }), null, req);
    }

    // Full scan by design; shares the tighter search rate limit.
    if (p === '/api/below-the-line') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const sr = searchLimiter.check(ip);
      if (!sr.ok) return sendJson(res, 429, { error: 'search rate limit exceeded' }, { 'Retry-After': String(sr.retryAfter) });
      /*
       * One full scan over every record. That is the point of the feature and
       * it is what the instance cannot always afford, so ask before running it
       * rather than being OOM-killed halfway through and taking the whole
       * service down with it. On an instance with room this never fires.
       */
      const room = refreshFeasibility(SCAN_HEADROOM_MB, 'a full scan');
      if (!room.ok) {
        return sendJson(res, 503, {
          error: 'below-the-line testing needs a full scan of every record, and this instance does not have the memory for one right now',
          reason: room.reason,
        }, { 'Retry-After': '120' }, req);
      }
      if (btlRunning) {
        return sendJson(res, 503, { error: 'another below-the-line scan is running — try again in a few seconds' }, { 'Retry-After': '5' }, req);
      }
      btlRunning = true;
      belowTheLine(url.searchParams)
        .then((out) => sendJson(res, 200, out, null, req))
        .catch((e) => { console.error('below-the-line error:', e && e.stack || e); if (!res.headersSent) sendJson(res, 500, { error: 'internal error' }); })
        .finally(() => { btlRunning = false; });
      return;
    }

    if (p === '/api/graph/ego-network') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const id = (url.searchParams.get('id') || '').slice(0, 40);
      const depth = Math.min(3, Math.max(1, parseInt(url.searchParams.get('depth')) || 2));
      if (!/^[\w:.-]+$/.test(id)) return sendJson(res, 400, { error: 'invalid id' });
      const g = egoNetwork(snapshot.entities, id, depth);
      if (!g) return sendJson(res, 404, { error: 'entity not found in snapshot' });
      g.snapshot = meta();
      return sendJson(res, 200, g, null, req);
    }

    /*
     * The networks the published relationships form (lib/networks): the list,
     * and one network with every member and link. Both are computed once per
     * snapshot; these are lookups.
     */
    if (p === '/api/networks') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      return sendJson(res, 200, Object.assign(networkList(snapshot.entities), { snapshot: meta() }), null, req);
    }

    if (p === '/api/network') {
      if (!readOnly) return sendJson(res, 405, { error: 'method not allowed' });
      const id = (url.searchParams.get('id') || '').slice(0, 48);
      if (!/^[\w:.-]+$/.test(id)) return sendJson(res, 400, { error: 'invalid id' });
      const n = networkDetail(snapshot.entities, id);
      if (!n) return sendJson(res, 404, { error: 'network not found in this snapshot' });
      n.snapshot = meta();
      return sendJson(res, 200, n, null, req);
    }

    if (p === '/api/refresh') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      if (DEMO_ONLY) return sendJson(res, 200, { ok: false, error: 'server started with --demo (offline)', meta: meta() });
      if (!ADMIN_TOKEN) return sendJson(res, 403, { ok: false, error: 'manual refresh disabled (auto-refreshes on a schedule)', meta: meta() });
      const tok = url.searchParams.get('token') || req.headers['x-admin-token'] || '';
      if (tok !== ADMIN_TOKEN) return sendJson(res, 401, { ok: false, error: 'unauthorized', meta: meta() });
      // The manual path is subject to the same memory guard as the automatic
      // one — an admin holding a token cannot make the container bigger, and a
      // refresh started here would OOM-kill it exactly the same way.
      if (!startRefresh()) {
        return sendJson(res, 503, {
          ok: false,
          error: refreshBlocked ? `refresh declined: ${refreshBlocked.reason}` : 'a refresh is already running',
          meta: meta(),
        });
      }
      return sendJson(res, 200, { ok: true, loading: true, meta: meta() });
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, securityHeaders()); return res.end('Method not allowed'); }
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  res.on('finish', () => {
    // Access log WITHOUT query string (queries may contain personal names).
    const p = (req.url || '').split('?')[0];
    console.log(`${clientIp(req)} ${req.method} ${p} ${res.statusCode} ${Date.now() - started}ms`);
  });
  try { handle(req, res); }
  catch (e) {
    console.error('handler error:', e && e.stack || e);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  }
});

server.requestTimeout = 15000;
server.headersTimeout = 10000;

// Never let one bad request take the process down.
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.stack || e));

function shutdown(sig) {
  console.log(`${sig} received — shutting down.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/*
 * Boot without blocking the first requests.
 *
 * The port used to open and then, in the same tick, readCache() gunzipped and
 * parsed a ~5MB snapshot and warmIndex() built the trigram index — ten to
 * twenty seconds of synchronous work on a small instance. Connections were
 * accepted during it and answered by nobody, so the platform proxy gave up and
 * returned 502: a cold start looked like an outage, on a free tier that cold
 * starts on every visit after fifteen idle minutes.
 *
 * Deferring the heavy work by one tick lets the server answer while it loads.
 * `booting` makes it answer HONESTLY — /healthz stays 200 because the process
 * is alive, but the screening endpoints return 503 rather than quietly
 * screening against the fictional sample data that `snapshot` still holds at
 * this point. A search that silently ran against sample data would be the worst
 * possible way to lose this race.
 */
let booting = !DEMO_ONLY;

server.listen(PORT, HOST, () => {
  console.log(`Sanctions screening on http://${HOST}:${PORT}  (live=${!DEMO_ONLY}, admin-refresh=${ADMIN_TOKEN ? 'on' : 'off'})`);
  if (DEMO_ONLY) {
    console.log(`Snapshot: ${snapshot.source} (${snapshot.count} entities)`);
    warmIndex();
    return;
  }
  console.log('Loading snapshot…');
  setImmediate(async () => {
    // readCache is one unavoidable synchronous gunzip + parse (~0.7s here); the
    // index is the larger cost (~1.8s) and is built in slices so the process
    // can answer "still loading" throughout instead of going silent.
    const cached = readCache();
    if (cached) { snapshot = cached.snapshot; console.log(`Loaded cached snapshot: ${snapshot.source} (${snapshot.count} entities)`); }
    const t = Date.now();
    // The index the build step wrote for exactly this snapshot, when there is
    // one (lib/searchindex "A prebuilt index"); otherwise build it, as ever.
    const prebuilt = cached ? searchIndex.load(snapshot) : null;
    index = prebuilt || await searchIndex.buildAsync(snapshot.entities);
    indexedSnapshot = snapshot;
    console.log(`Search index ${prebuilt ? 'loaded (prebuilt)' : 'built'}: ${snapshot.count} entities in ${Date.now() - t}ms`);
    booting = false;
    console.log(`Ready: ${snapshot.source} (${snapshot.count} entities)`);
    warmDerived(snapshot);
    const stale = !cached || cached.ageMs > TTL_MS;
    if (stale) startRefresh();
    else console.log(`Cache fresh (${(cached.ageMs / 3600000).toFixed(1)}h old) — no refresh needed.`);
  });
});
