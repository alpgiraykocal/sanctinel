'use strict';

/*
 * EU listings that are in force but not yet in the Commission's file.
 *
 * An EU asset freeze binds from publication in the Official Journal. The
 * consolidated file we screen against is a convenience copy the Commission
 * updates afterwards, and nothing says when: on 28 December 2026 it was still
 * the 16 December edition, so none of the 161 parties listed on 17 December by
 * Regulation 2026/2829 could be found here, while every build was green.
 *
 * data/eu-supplement.json holds such an act's entries, transcribed from the
 * Official Journal by scripts/build-eu-supplement.js. An act is used only while
 * the file carries no record citing it; from the build where it does, the file
 * wins and the transcription is ignored. (The act must then be deleted from
 * the JSON: a later amendment can replace the citation on every record, and
 * a forgotten transcription would bring back parties since delisted. While one
 * is in use the build ends red, which is the reminder.)
 */

const { canonicalCountry, countryCode } = require('../countries');

const ACTS = require('../../data/eu-supplement.json');

const iso = (s) => s.replace(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g, (_, d, m, y) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`);
// The country an address itself names, in whichever part; never inferred from a city.
const countryIn = (addr) => addr.split(',').map((p) => canonicalCountry(p)).reverse().find((c) => c && countryCode(c)) || '';
const splitList = (v) => v.split(/[;,]\s*/).map((x) => x.trim()).filter(Boolean);

// Name lines: a language or a.k.a. prefix, sometimes several names to a line,
// sometimes a former name in brackets, once an address run on to the end.
function namesOf(lines) {
  const out = [];
  const add = (s) => {
    const n = s.replace(/[;,\s]+$/, '').trim();
    if (n && !out.some((x) => x.toUpperCase() === n.toUpperCase())) out.push(n);
  };
  for (const line of lines) {
    const bare = line.replace(/\s+Address:.*$/, '').replace(/^(?:a\.k\.a\.?|[A-Z][a-z]+:)\s+/, '');
    for (const part of bare.split(/;\s+/)) {
      const former = part.match(/^(.*?)\s*\(formerly\s+(.+)\)$/);
      if (former) { add(former[1]); add(former[2]); } else add(part);
    }
  }
  return out;
}

// Identifying-information lines as label → value. A line with no label
// continues the one before it.
function fieldsOf(entry) {
  const out = [];
  const runOn = entry.names.map((n) => n.match(/\sAddress:\s*(.+)$/)).filter(Boolean).map((m) => `Address: ${m[1]}`);
  for (const line of [...entry.info, ...runOn]) {
    const m = /^https?:/i.test(line) ? null : line.match(/^([^:]{1,65}):\s*(.*)$/);
    if (m) out.push({ label: m[1].trim(), value: m[2].trim() });
    else if (!out.length) out.push({ label: 'Address', value: line }); // printed without its label once
    else out[out.length - 1].value = [out[out.length - 1].value, line].filter(Boolean).join(', ');
  }
  return out.filter((f) => f.value);
}

function toRecord(act, entry) {
  const names = namesOf(entry.names);
  const rec = {
    id: `EU-OJ-${act.act.replace('/', '-')}-${entry.type === 'Individual' ? 'P' : 'E'}${entry.no}`,
    authority: 'EU', list: 'EU Consolidated List', type: entry.type,
    name: names[0], title: '',
    programs: [act.programme], sanctionsTypes: ['Asset freeze'],
    legalAuthorities: [`Council Regulation ${act.act} (${act.url.replace(/^.*uri=OJ:/, 'OJ ').replace('_', '')})`],
    datePublished: entry.listed,
    names: names.map((name, i) => ({
      name, type: i ? 'a.k.a.' : 'Primary', primary: i === 0, lowQuality: false, script: 'Latin', native: '', parts: [],
    })),
    addresses: [], idDocuments: [], relationships: [], attributes: [], identifiers: [],
    remarks: [act.notes[entry.no], entry.reasons].filter(Boolean).join(' '),
  };
  const attr = (group, label, value) => rec.attributes.push({ group, label, value });
  attr('Program', 'Official Journal', act.url);
  attr('Program', 'Annex entry', entry.no);
  attr('Program', 'Source', "Transcribed from the Official Journal; not yet in the Commission's consolidated file");
  if (act.notes[entry.no]) attr('Program', 'Status', act.notes[entry.no]);

  const id = (type, value) => {
    rec.idDocuments.push({ type, number: value, issuingCountry: '', issueDate: '', expirationDate: '', status: '', note: '' });
    rec.identifiers.push({ type, value });
  };
  for (const { label, value } of fieldsOf(entry)) {
    if (/^(address|russian$)/i.test(label)) { // 'Russian:' here is the address in Russian
      for (const full of value.split(/;\s*/).filter(Boolean)) {
        if (!rec.addresses.some((a) => a.full === full)) rec.addresses.push({ full, country: countryIn(full) });
      }
    } else if (/^e-?mail/i.test(label)) {
      for (const v of splitList(value)) { attr('Digital & Contact', 'Email address', v); rec.identifiers.push({ type: 'Email', value: v }); }
    } else if (/^website/i.test(label)) for (const v of splitList(value)) attr('Digital & Contact', 'Website', v);
    else if (/^tel/i.test(label)) for (const v of splitList(value)) attr('Digital & Contact', 'Phone number', v);
    else if (/^functions?$/i.test(label)) { attr('Identity', 'Function', value); rec.title = rec.title || value; }
    else if (/^gender$/i.test(label)) attr('Identity', 'Gender', /^f/i.test(value) ? 'Female' : 'Male');
    else if (/^nationality$/i.test(label)) attr('Identity', 'Nationality', value);
    else if (/^dob$/i.test(label)) attr('Identity', 'Date of Birth', iso(value));
    else if (/^pob$/i.test(label)) attr('Identity', 'Place of Birth', value);
    else if (/^passport/i.test(label)) {
      const exp = value.match(/\(expiry date:\s*([^)]+)\)/);
      id('Passport', value.replace(/\s*\(.*$/, ''));
      if (exp) rec.idDocuments[rec.idDocuments.length - 1].expirationDate = iso(exp[1]);
    } else if (/\bsnils\b|\bnric\b/i.test(label)) id('National ID', value);
    else if (/^imo/i.test(label)) id('IMO', value);
    else if (/\binn\b|\btin\b|\btax\b/i.test(label)) id('Tax ID', value);
    else if (/^ogrn|^registration number/i.test(label)) id('Registration', value);
    else attr('Identity', label, iso(value));
  }
  return rec;
}

// The records to add to what the Commission's file gave, and what to say about it.
function supplement(recs, acts = ACTS) {
  const records = [], warnings = [];
  for (const act of acts) {
    const cited = `Regulation ${act.act} `;
    if (recs.some((r) => (r.legalAuthorities || []).some((l) => `${l} `.includes(cited)))) continue;
    records.push(...act.entries.map((e) => toRecord(act, e)));
    warnings.push(`the Commission's file does not carry Regulation ${act.act} yet; its ${act.entries.length} listings were added from the Official Journal (data/eu-supplement.json). ` +
      'Once the file has them, delete the act from that JSON.');
  }
  return { records, warnings };
}

module.exports = { supplement, toRecord };
