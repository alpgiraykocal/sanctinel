'use strict';

/*
 * Transcribe the entries an EU act ADDS to an asset-freeze annex into
 * data/eu-supplement.json, from the Official Journal text itself.
 *
 *   node scripts/build-eu-supplement.js 32026R2829 UKR
 *
 * For the days when an act is in force and the Commission's consolidated file
 * does not carry it yet — see lib/sources/eu-supplement.js. Only for acts whose
 * annex adds entries: one that replaces or deletes them needs a person, and is
 * refused here.
 *
 * Read from the Publications Office (EUR-Lex itself answers scripts with a
 * bot challenge). Rows are kept as published; interpretation happens at load.
 */

const fs = require('fs');
const path = require('path');
const { fetchText } = require('../lib/fetch');

const OUT = path.join(__dirname, '..', 'data', 'eu-supplement.json');

const decode = (s) => s.replace(/<[^>]+>/g, '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

function parseAct(html) {
  const body = html.slice(html.search(/>\s*ANNEX\s*</));
  const text = decode(body);
  if (/\b(is|are) (deleted|replaced)\b/.test(text.slice(0, 1500))) throw new Error('this annex replaces or deletes entries; it cannot be transcribed as additions');
  const entries = [];
  let section = '';
  // Headings and rows, in document order: the heading says which list a row is in.
  for (const m of body.matchAll(/<tr[\s>][\s\S]*?<\/tr>|<p[^>]*>\s*(?:<span[^>]*>)?\s*(?:[A-Z]\.\s*)?(Persons|Entities)\b[\s\S]*?<\/p>/g)) {
    if (m[1]) { section = m[1]; continue; }
    const cells = [...m[0].matchAll(/<td[\s>][\s\S]*?<\/td>/g)]
      .map((c) => [...c[0].matchAll(/<p[\s>][\s\S]*?<\/p>/g)].map((p) => decode(p[0])).filter(Boolean));
    if (cells.length !== 5) continue;
    const no = (cells[0][0] || '').replace(/[^\d]/g, '');
    if (!no) continue; // header row
    const d = (cells[4][0] || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
    if (!section || !cells[1].length || !d) throw new Error(`entry ${no}: unreadable row`);
    entries.push({
      no, type: section === 'Persons' ? 'Individual' : 'Entity',
      listed: `${d[3]}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}`,
      names: cells[1], info: cells[2], reasons: cells[3].join(' '),
    });
  }
  return entries;
}

async function main() {
  const [celex, programme] = process.argv.slice(2);
  const m = /^3(\d{4})R(\d{4})$/.exec(celex || '');
  if (!m || !programme) { console.error('usage: build-eu-supplement.js <CELEX, e.g. 32026R2829> <programme, e.g. UKR>'); process.exit(2); }
  const act = `${m[1]}/${Number(m[2])}`;
  const oj = `L_${m[1]}0${m[2]}`;
  const file = process.env.ACT_HTML; // an already-downloaded copy
  const html = file ? fs.readFileSync(file, 'utf8')
    : await fetchText(`https://publications.europa.eu/resource/celex/${celex}`, { headers: { Accept: 'application/xhtml+xml', 'Accept-Language': 'eng' } });
  const entries = parseAct(html);
  if (!entries.length) throw new Error('no entries found');

  const all = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : [];
  const prev = all.find((a) => a.act === act);
  const next = { act, programme, url: `https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=OJ:${oj}`, notes: (prev && prev.notes) || {}, entries };
  const out = all.filter((a) => a.act !== act).concat(next).sort((a, b) => a.act.localeCompare(b.act));
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`${act}: ${entries.length} entries (${entries.filter((e) => e.type === 'Individual').length} persons)`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { parseAct };
