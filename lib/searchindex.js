'use strict';

/*
 * Character-trigram inverted index + exact identifier and acronym indexes, used
 * to prefilter candidates. Instead of scoring the query against all ~38k
 * entities (~2s), we score only entities that share enough trigrams with the
 * query (typically a few hundred), cutting search latency an order of magnitude.
 *
 * RECALL INVARIANT. Every scoring channel in lib/matcher that can reach the
 * 0.95 default threshold must be reproducible from this index, or the fast path
 * would silently return fewer hits than a full scan — a false negative, the
 * worst failure mode in screening. The three channels that do not follow from
 * raw character overlap are indexed explicitly:
 *   - transliteration variants → trigrams of the FOLDED form are indexed too,
 *     and matcher.tokenSim only applies the translit boost when the folded
 *     forms actually share a trigram (matcher.sharesFoldedGram);
 *   - acronyms/initialisms ("CCC" ↔ China Communications Construction Company,
 *     scores 0.97) share no trigrams with the name at all → a separate acronym
 *     index, consulted for short single-token queries;
 *   - exact identifier hits → the identifier index.
 * Metaphone tops out at 0.92, below the default floor, so a single-token
 * phonetic-only hit cannot clear it; in multi-token queries the other tokens
 * put the entity in the pool anyway.
 *
 * Anything below 0.95 (an analyst deliberately widening the net) full-scans in
 * server.js instead, so this invariant only has to hold at the default.
 * scripts/verify-recall.js checks fast-path == full-scan over a random sample.
 */

const { foldTranslit, foldTranslitRaw, idKey, tokens, nameKinds, queryVariants, searchableNames } = require('./matcher');

// Trigrams are far more selective than bigrams, so candidate pools stay small
// while near-identical (high-score) names still share almost all of them.
function trigrams(s) {
  const g = [];
  if (s.length < 3) { if (s.length >= 2) g.push(s); return g; }
  for (let i = 0; i < s.length - 2; i++) g.push(s.slice(i, i + 3));
  return g;
}

// Grams are built from the SCORER's tokens, not the raw name: tokens() drops
// legal-form and org descriptors (COMPANY, GROUP, INTERNATIONAL, OOO …), which
// contribute nothing to the score. Indexing them anyway inflated the query's
// gram count and with it the overlap floor, so "SA FALCON INTERNATIONAL GROUP"
// demanded far more overlap than the one token — FALCON — that actually scores.
// `fold` is the memoized foldTranslit for queries, which repeat, and the raw one
// while indexing, where every joined name is new: pushing 140k one-off names
// through the per-token memo only evicted the tokens searches actually reuse.
function gramSetOf(toks, fold = foldTranslit) {
  const n = toks.join('');
  const set = new Set();
  for (const g of trigrams(n)) set.add(g);
  for (const g of trigrams(fold(n))) set.add('~' + g); // namespaced folded grams
  return set;
}

// Bigrams of SHORT tokens, kept in their own index. On a short token a single
// transposition destroys every trigram — GHSAIR vs GHASIR share none — yet
// Jaro-Winkler scores it 0.96 and Dice scores KMK ↔ MKM a full 1.0. Bigrams
// survive both (GH, IR / KM, MK), so short tokens get a second, coarser lane.
// Two shared bigrams are required before a candidate is admitted, or common
// pairs like "AL" would pull in half the list.
const SHORT_TOKEN_MAX = 7;
const MIN_SHARED_BIGRAMS = 2;
// A single edit cannot move a token's length further than this, so tokens
// outside the window cannot reach 0.95 and need not be scored.
const MAX_LEN_DELTA = 1;

/*
 * Share of the query's trigrams a candidate must carry. The FLOOR of 1 is what
 * short queries need — "Soe Win" has so few trigrams that a strong match can
 * legitimately overlap on only one — but dropping the RATIO as well was
 * unnecessary and expensive: at 0.20 a "Sberbank" search scored 2,026 entities
 * where 0.25 scores 666 for exactly the same hits. Ratio and floor are separate
 * knobs and only the floor was doing recall work.
 */
const GRAM_OVERLAP_RATIO = 0.25;
function bigramsOfShortToken(tok, max = SHORT_TOKEN_MAX, prefix = '') {
  if (tok.length < 3 || tok.length > max) return [];
  const out = [];
  for (let i = 0; i < tok.length - 1; i++) out.push(prefix + tok.slice(i, i + 2));
  return out;
}

/*
 * The same lane over TRANSLITERATION-FOLDED tokens.
 *
 * matcher.tokenSim lifts a pair to 0.95 — the default threshold — when their
 * folded forms are near-identical (Jaro-Winkler >= 0.95) and share a single
 * trigram. A hit made that way can share no more than one folded trigram: the
 * folded forms of SHENZHEN and SINJIN (SINZIN, SININ) share ~SIN and nothing
 * else, while the pool rule below asks for a quarter of ALL the query's
 * trigrams, raw ones included, so it asked for two and the pair was never
 * scored — a hit the full scan finds and the fast path lost.
 *
 * Folded tokens that near-identical are within about one edit of each other,
 * which is exactly what the bigram lane is for, so the lane runs over the
 * folded forms too, namespaced '~' so they cannot collide with raw bigrams.
 *
 * Measured over the pairs of corpus tokens the fold channel lifts to 0.95
 * (3,440 and 9,418 for two samples of the vocabulary), the pool rule misses
 * only about 2.5% of them — folded forms of 5-6 characters, where a single
 * shared trigram is a large share of the total, and a few of 9-10 with a swap
 * in the middle. Every one of them shares the folded token's FIRST letter and
 * at least 40% of its bigrams, so the lane asks for exactly that: the first
 * letter is part of the key, and the overlap is a share of the token's bigrams
 * (never fewer than two) rather than a fixed count. Unrestricted, the lane
 * pulled in every token that merely contains a common bigram like IN or SI and
 * grew the pool for "Shenzhen" from ~900 to ~8,500 entities; as written it is
 * ~2,000. (At 6 characters or fewer a Jaro-Winkler of 0.95 is not reachable
 * with a different first letter at all; beyond that it is, rarely — a leading
 * letter dropped — and those pairs share most of their trigrams, so the
 * ordinary rule already finds them.) Above FOLD_SHORT_MAX a single edit leaves
 * too many shared trigrams for the ratio rule to miss.
 */
const FOLD_SHORT_MAX = 10;
const FOLD_MIN_RATIO = 0.4; // share of the query token's bigrams a folded candidate must carry (observed minimum over real pairs: 0.4)
const foldedBigrams = (folded) => (folded.length >= 3 && folded.length <= FOLD_SHORT_MAX
  ? bigramsOfShortToken(folded, FOLD_SHORT_MAX, '~' + folded[0]) : []);

// Initials of a name's significant tokens — the key matcher.acronymScore
// compares a short single-token query against. Built from the same tokens() the
// scorer uses, so org descriptors are stripped identically.
function acronymOf(t) {
  if (t.length < 2 || t.length > 6) return '';
  const ac = t.map((x) => x[0]).join('');
  return ac.length >= 2 && ac.length <= 6 ? ac : '';
}

/*
 * Postings are stored CSR-style: one flat Int32Array of entity indices plus an
 * offset table, rather than a Map of per-key JavaScript arrays.
 *
 * Measured over the live 38k snapshot: 2.3M postings across 70k arrays cost
 * 36MB as arrays-of-arrays (16 bytes per posting once V8's per-array overhead
 * is counted) and 9MB flat. That 27MB is the difference between fitting in a
 * 512MB container and being OOM-killed mid-request, and the flat scan is also
 * faster — one sequential typed-array walk instead of chasing pointers.
 */
function toCsr(map, meta) {
  const slots = new Map();
  const offsets = new Int32Array(map.size + 1);
  let total = 0, i = 0;
  for (const [k, arr] of map) { slots.set(k, i); offsets[i] = total; total += arr.length; i++; }
  offsets[map.size] = total;
  const values = new Int32Array(total);
  const lens = meta ? new Uint8Array(total) : null;
  let p = 0;
  for (const arr of map.values()) {
    for (const v of arr) {
      if (lens) { values[p] = v & 0xffffff; lens[p] = v >>> 24; } else values[p] = v;
      p++;
    }
  }
  return { slots, offsets, values, lens };
}

// Call `fn(entityIndex, tokenLength)` for every posting under `key`.
function eachPosting(csr, key, fn) {
  const slot = csr.slots.get(key);
  if (slot === undefined) return;
  const end = csr.offsets[slot + 1];
  for (let i = csr.offsets[slot]; i < end; i++) fn(csr.values[i], csr.lens ? csr.lens[i] : 0);
}

/*
 * Same index, built in slices with the event loop free between them.
 *
 * build() is one synchronous pass over every entity — about 1.8s here and
 * several times that on a small instance. Run during boot it blocks the process
 * outright, so incoming requests get no response at all and the platform proxy
 * answers 502: a cold start looks like an outage. Yielding every few thousand
 * entities costs a little throughput and buys the server the ability to say
 * "still loading" while it loads.
 *
 * The result is identical to build() — same passes, same order, only the
 * scheduling differs.
 */
const BUILD_CHUNK = 2000;

async function buildAsync(entities, onProgress) {
  let gram = new Map(), idIdx = new Map(), acr = new Map(), bigram = new Map();
  const push = (map, key, i) => { const a = map.get(key); if (a) a.push(i); else map.set(key, [i]); };

  for (let start = 0; start < entities.length; start += BUILD_CHUNK) {
    const end = Math.min(start + BUILD_CHUNK, entities.length);
    for (let i = start; i < end; i++) indexEntity(entities[i], i, { gram, idIdx, acr, bigram, push });
    if (typeof onProgress === "function") onProgress(end, entities.length);
    await new Promise((r) => setImmediate(r));
  }

  const index = {
    gram: toCsr(gram), idIdx: toCsr(idIdx), acr: toCsr(acr),
    bigram: toCsr(bigram, true),
    n: entities.length,
  };
  gram = idIdx = acr = bigram = null;
  return index;
}

// One entity's postings. Shared by build() and buildAsync() so the two can
// never drift — a difference between them would be a recall difference that
// only shows up on whichever path a given deployment happens to take.
function indexEntity(e, i, ctx) {
  const { gram, idIdx, acr, bigram, push } = ctx;
  const grams = new Set();
  const acronyms = new Set();
  const bigrams = new Set();
  // Exactly the name surface matcher.matchName scores against — including the
  // native-script forms. Deriving it from the same helper is what keeps the
  // recall invariant above true; iterating e.names here instead silently
  // excluded every native-script name from the prefilter.
  // Each name tokenized the way the scorer reads this record (matcher.nameKinds:
  // an individual's name as a person's, others as an organisation's, a record
  // of unknown kind both ways).
  for (const person of nameKinds(e)) for (const nm of searchableNames(e)) {
    // Tokenized once: grams, acronym and bigrams all derive from the same tokens.
    const toks = tokens(nm, person);
    for (const g of gramSetOf(toks, foldTranslitRaw)) grams.add(g);
    const ac = acronymOf(toks);
    if (ac) acronyms.add(ac);
    // Each bigram posting carries the LENGTH of the token it came from,
    // packed into the value's high byte. The typos this lane exists to catch
    // are one or two edits, which cannot change a token's length by more than
    // that, so a length-incompatible token can be rejected without ever
    // touching the entity — which is where the lane's cost was.
    for (const t of toks) {
      for (const b of bigramsOfShortToken(t)) bigrams.add(b + ' ' + t.length);
      const f = foldTranslitRaw(t);
      for (const b of foldedBigrams(f)) bigrams.add(b + ' ' + f.length);
    }
  }
  for (const g of grams) push(gram, g, i);
  for (const ac of acronyms) push(acr, ac, i);
  for (const bl of bigrams) {
    const cut = bl.lastIndexOf(' ');
    push(bigram, bl.slice(0, cut), (Number(bl.slice(cut + 1)) << 24) | i);
  }
  for (const id of e.identifiers || []) {
    const k = idKey(id.value);
    if (k && k.length >= 4) push(idIdx, k, i);
  }
}

function build(entities) {
  // Collected as arrays first, then flattened; the temporary maps are dropped
  // before returning so only the flat form is retained.
  let gram = new Map();   // trigram -> entity indices
  let idIdx = new Map();  // idKey -> entity indices
  let acr = new Map();    // acronym -> entity indices
  let bigram = new Map(); // bigram of a short token -> entity indices
  const push = (map, key, i) => { const a = map.get(key); if (a) a.push(i); else map.set(key, [i]); };

  const ctx = { gram, idIdx, acr, bigram, push };
  entities.forEach((e, i) => indexEntity(e, i, ctx));

  const index = {
    gram: toCsr(gram), idIdx: toCsr(idIdx), acr: toCsr(acr),
    bigram: toCsr(bigram, true), // carries token lengths
    n: entities.length,
  };
  gram = idIdx = acr = bigram = null;
  return index;
}

/*
 * Return the array of entity indices to score, or null to signal "full scan".
 *
 * The matcher scores a query as several token lists: read as a person's name
 * and as an organisation's (matcher.nameKinds decides which a record takes),
 * each with variants that read a misspelled descriptor or canonical word as a
 * typo (matcher.queryVariants). Every record any of them can reach must be a
 * candidate, so this is the union — and if any needs a full scan, so does the
 * query.
 */
function candidates(index, query) {
  const variants = [];
  const keys = new Set();
  for (const person of [false, true]) {
    for (const v of queryVariants(query, person)) {
      const k = v.join(' ');
      if (!keys.has(k)) { keys.add(k); variants.push(v); }
    }
  }
  if (variants.length === 1) return candidatesFor(index, query, variants[0]);
  const seen = new Set();
  const out = [];
  for (const qt of variants) {
    const c = candidatesFor(index, query, qt);
    if (!c) return null;
    for (const i of c) if (!seen.has(i)) { seen.add(i); out.push(i); }
  }
  return out;
}

function candidatesFor(index, query, qt) {
  // Same tokens gramSet indexes on, so the guard and the grams can't disagree.
  const n = qt.join('');
  if (n.length < 3) return null; // too short for trigrams → full scan
  const qg = gramSetOf(qt);
  if (!qg.size) return null;

  const counts = scratch(index.n, 'counts');
  const touched = [];
  for (const g of qg) {
    eachPosting(index.gram, g, (i) => { if (counts[i] === 0) touched.push(i); counts[i]++; });
  }
  // Share at least ~20% of the query's trigrams, plus the exact identifier and
  // acronym hits below, which share no name trigrams with the query at all.
  // The floor is 1, not 2: a short query ("Soe Win") has so few trigrams that a
  // strong token match can legitimately overlap on only one of them, and a
  // floor of 2 dropped those hits outright.
  const minShared = Math.max(1, Math.floor(qg.size * GRAM_OVERLAP_RATIO));
  const out = [];
  const inOut = scratch(index.n, 'inOut');
  for (const i of touched) if (counts[i] >= minShared) { out.push(i); inOut[i] = 1; }

  const add = (csr, key) => eachPosting(csr, key, (i) => { if (!inOut[i]) { out.push(i); inOut[i] = 1; } });

  // Exact identifier hits (an id-number query shares no name grams).
  const idk = idKey(query);
  if (idk && idk.length >= 4) add(index.idIdx, idk);

  // Acronym hits: "CCC" ↔ China Communications Construction Company scores 0.97
  // on a full scan but shares no trigram with the name it stands for.
  if (qt.length === 1 && qt[0].length >= 2 && qt[0].length <= 6) add(index.acr, qt[0]); // matcher.acronymScore preconditions

  // Short-token bigram lane (see bigramsOfShortToken). Counted in a reused
  // typed array rather than a per-query Map: the common bigrams have very long
  // posting lists, and a Map insert per posting was the lane's real cost.
  const bigramCounts = scratch(index.n, 'bigrams');
  const lane = (bg, tokenLength, minShared = MIN_SHARED_BIGRAMS) => {
    if (bg.length < MIN_SHARED_BIGRAMS) return;
    const seen = [];
    for (const b of bg) {
      eachPosting(index.bigram, b, (i, len) => {
        if (inOut[i] || Math.abs(len - tokenLength) > MAX_LEN_DELTA) return;
        if (bigramCounts[i] === 0) seen.push(i);
        bigramCounts[i]++;
      });
    }
    for (const i of seen) {
      if (bigramCounts[i] >= minShared && !inOut[i]) { out.push(i); inOut[i] = 1; }
      bigramCounts[i] = 0;
    }
  };
  for (const t of qt) {
    lane(bigramsOfShortToken(t), t.length);
    const f = foldTranslit(t);
    const fb = foldedBigrams(f);
    lane(fb, f.length, Math.max(MIN_SHARED_BIGRAMS, Math.floor(fb.length * FOLD_MIN_RATIO))); // see FOLD_SHORT_MAX
  }

  return out;
}

/*
 * Reusable per-index scratch buffers. Three Int32Array(38066) allocations per
 * query is 450KB of short-lived garbage on the hottest path; candidates() is
 * synchronous and single-threaded, so the buffers can be cleared and reused.
 */
const scratchpads = new Map();
function scratch(n, name) {
  let byName = scratchpads.get(n);
  if (!byName) { byName = new Map(); scratchpads.set(n, byName); }
  let buf = byName.get(name);
  if (!buf) { buf = new Int32Array(n); byName.set(name, buf); }
  else buf.fill(0);
  return buf;
}

/*
 * A prebuilt index, so a cold start does not rebuild it.
 *
 * Building the index is ~2.7s of CPU over 38k entities — nearly 40% of a cold
 * start — and on a free instance that spins down after 15 idle minutes and
 * gets a fraction of a core, every visit after a quiet spell pays it again.
 * The data does not change between those starts, so the platform's build step
 * (scripts/build-index.js) writes the finished index to disk once and the
 * server loads it instead: a read and some typed-array views, with no
 * tokenizing, folding or counting.
 *
 * It is only ever used when it provably describes the snapshot in memory. The
 * file carries a fingerprint — the scorer's own source (matcher, this file,
 * the matching data and everything they read), the snapshot's build time and
 * count, and a hash of the entity ids in order — and a mismatch in any part
 * means "build it yourself", exactly as before. A stale or foreign file can
 * therefore cost a rebuild but never a wrong or missing hit; and a live refresh
 * that swaps the snapshot goes through the ordinary build path.
 *
 * Layout: 4-byte header length, JSON header, then each typed array padded to a
 * 4-byte boundary so it can be viewed in place. Keys are one newline-joined
 * string per table, in slot order (no token contains a newline: normalize
 * keeps only letters, digits and CJK).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INDEX_FORMAT = 1;
const CODE_FILES = ['matcher', 'searchindex', 'normalize', 'countries', 'vocab', 'dates'];

function fingerprint(snapshot) {
  const h = crypto.createHash('sha1');
  const root = path.join(__dirname, '..');
  for (const f of CODE_FILES) h.update(fs.readFileSync(path.join(__dirname, f + '.js')));
  try { h.update(fs.readFileSync(path.join(root, 'data', 'matching.json'))); } catch { /* none */ }
  h.update(`|${INDEX_FORMAT}|${snapshot.count}|${snapshot.retrievedAt}|${snapshot.publicationId}|`);
  for (const e of snapshot.entities) h.update(String(e.id) + ',');
  return h.digest('hex');
}

const TABLES = ['gram', 'idIdx', 'acr', 'bigram'];

function serialize(index, snapshot) {
  const parts = [];
  const meta = { format: INDEX_FORMAT, fingerprint: fingerprint(snapshot), n: index.n, tables: [] };
  let offset = 0;
  const push = (buf) => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) { parts.push(Buffer.alloc(pad)); offset += pad; }
    parts.push(buf); offset += buf.length;
    return offset - buf.length;
  };
  for (const name of TABLES) {
    const t = index[name];
    const keys = [...t.slots.keys()];
    for (const k of keys) if (k.includes('\n')) throw new Error(`index key contains a newline: ${JSON.stringify(k)}`);
    const keyBuf = Buffer.from(keys.join('\n'), 'utf8');
    const entry = { name, keys: keys.length, keyBytes: keyBuf.length, offsets: t.offsets.length, values: t.values.length, lens: t.lens ? t.lens.length : 0 };
    entry.keyAt = push(keyBuf);
    entry.offsetsAt = push(Buffer.from(t.offsets.buffer, t.offsets.byteOffset, t.offsets.byteLength));
    entry.valuesAt = push(Buffer.from(t.values.buffer, t.values.byteOffset, t.values.byteLength));
    if (t.lens) entry.lensAt = push(Buffer.from(t.lens.buffer, t.lens.byteOffset, t.lens.byteLength));
    meta.tables.push(entry);
  }
  // Length and checksum of the body: a file cut short or damaged must be
  // refused, not read as arrays of zeros that still carry the right fingerprint.
  const body = Buffer.concat(parts);
  meta.bodyBytes = body.length;
  meta.bodySha1 = crypto.createHash('sha1').update(body).digest('hex');
  const head = Buffer.from(JSON.stringify(meta), 'utf8');
  const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32LE(head.length, 0);
  // Body offsets are relative to the end of the header; pad so it starts aligned.
  const headPad = Buffer.alloc((4 - ((4 + head.length) % 4)) % 4);
  return Buffer.concat([lenBuf, head, headPad, body]);
}

// The index a serialized buffer holds and the fingerprint it was built for.
function deserialize(buf) {
  const headLen = buf.readUInt32LE(0);
  const meta = JSON.parse(buf.toString('utf8', 4, 4 + headLen));
  if (meta.format !== INDEX_FORMAT) return null;
  const bodyAt = 4 + headLen + ((4 - ((4 + headLen) % 4)) % 4);
  if (buf.length !== bodyAt + meta.bodyBytes) throw new Error('index file is the wrong size');
  if (crypto.createHash('sha1').update(buf.subarray(bodyAt)).digest('hex') !== meta.bodySha1) throw new Error('index file checksum mismatch');
  // Copy out of the file buffer: views into it would pin the whole file, and
  // Node's pooled Buffers are not guaranteed to start on a 4-byte boundary.
  const take = (Type, at, count) => {
    const bytes = count * Type.BYTES_PER_ELEMENT;
    const out = new Type(count);
    Buffer.from(out.buffer).set(buf.subarray(bodyAt + at, bodyAt + at + bytes));
    return out;
  };
  const index = { n: meta.n };
  for (const t of meta.tables) {
    const keys = t.keys ? buf.toString('utf8', bodyAt + t.keyAt, bodyAt + t.keyAt + t.keyBytes).split('\n') : [];
    const slots = new Map();
    for (let i = 0; i < keys.length; i++) slots.set(keys[i], i);
    index[t.name] = {
      slots,
      offsets: take(Int32Array, t.offsetsAt, t.offsets),
      values: take(Int32Array, t.valuesAt, t.values),
      lens: t.lens ? take(Uint8Array, t.lensAt, t.lens) : null,
    };
  }
  return { index, fingerprint: meta.fingerprint };
}

const DEFAULT_INDEX_FILE = process.env.INDEX_PATH || path.join(__dirname, '..', 'cache', 'index.bin');

function save(index, snapshot, file = DEFAULT_INDEX_FILE) {
  const buf = serialize(index, snapshot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', buf);
  fs.renameSync(file + '.tmp', file);
  return buf.length;
}

// The prebuilt index for exactly this snapshot and this scorer, or null.
function load(snapshot, file = DEFAULT_INDEX_FILE) {
  try {
    if (!fs.existsSync(file)) return null;
    const got = deserialize(fs.readFileSync(file));
    if (!got || got.index.n !== snapshot.entities.length) return null;
    return got.fingerprint === fingerprint(snapshot) ? got.index : null;
  } catch (e) {
    console.warn(`prebuilt index unusable (${e.message}) — building it`);
    return null;
  }
}

module.exports = { build, buildAsync, candidates, serialize, deserialize, save, load, fingerprint, DEFAULT_INDEX_FILE };
