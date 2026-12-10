'use strict';

/*
 * The UK Sanctions List (FCDO) → normalized records.
 * Source XML: https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml
 *
 * This replaced the OFSI Consolidated List (ConList.csv), which closed on
 * 28 January 2026: the old URL answers HTTP 409, and from then the UK
 * authority could only be carried forward from the last good build. The new
 * file is one <Designation> per designation, with the names, addresses,
 * documents and ship details as nested elements — where the CSV spread one
 * designation over a row per name variant and kept half of what it knew in a
 * free-text "Other Information" column. Everything the CSV's free text used to
 * carry (UN reference, statement of reasons, gender, phone, website, IMO number,
 * registration numbers) is a structured element now.
 *
 * Record ids stay "UK-<OFSI Group ID>" for the 5,133 designations that have
 * one, so the change history does not see the whole UK list leave and return;
 * the 1,342 that are new to the single list (no OFSI id) are "UK-<Unique ID>".
 * The Unique ID is a record attribute, not an identifier: it names the listing,
 * not the party, and counting it would make every UK record look identified.
 */

const { fetchText } = require('../fetch');
const { parse, child, children, text } = require('../xml');

const UK_URL = 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.xml';
const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const values = (node, container, item) => {
  const c = child(node, container);
  return c ? children(c, item).map((n) => clean(n.text)).filter(Boolean) : [];
};

/*
 * "The Russia (Sanctions) (EU Exit) Regulations 2019" → "Russia": the short
 * programme name the UK authority has always shown, so programme filters and
 * statistics keep meaning the same thing. The full regulation is kept on the
 * record as a legal authority.
 */
function programOf(regime) {
  let s = clean(regime);
  if (!s) return '';
  if (/^The Counter-Terrorism \(Sanctions\)/i.test(s)) return 'Counter-Terrorism (Domestic)';
  s = s.replace(/^Isil \(Da'esh\) and Al-Qaeda \(United Nations Sanctions\)/i, "ISIL (Da'esh) and Al-Qaida");
  return clean(s
    .replace(/^The\s+/i, '')
    .replace(/\s*\(EU Exit\)/i, '')
    .replace(/\s+Regulations\s+\d{4}$/i, '')
    .replace(/\s+Sanctions$/i, '')
    .replace(/\s*\(Sanctions\)/gi, '')
    .replace(/\s+Sanctions\)/g, ')'));
}

// "dd/mm/1945" is how the list writes a year it knows and a day it does not;
// lib/dates reads the 00/00/1945 form (year only) and 00/08/1945 (month only).
const dob = (s) => clean(s).replace(/\bdd\b/gi, '00').replace(/\bmm\b/gi, '00');

const NAME_TYPE_PRIMARY = /^primary name$/i;

function parseDesignation(node) {
  const uniqueId = text(node, 'UniqueID');
  const groupId = text(node, 'OFSIGroupID');
  const kind = text(node, 'IndividualEntityShip');

  // Names. Name1..Name6 are the parts in reading order; Name6 is the surname
  // (or the whole name of an organisation).
  const names = [];
  for (const n of children(child(node, 'Names') || { children: [] }, 'Name')) {
    const name = [1, 2, 3, 4, 5, 6].map((i) => clean(text(n, 'Name' + i))).filter(Boolean).join(' ');
    if (!name) continue;
    const type = clean(text(n, 'NameType'));
    names.push({ name, type, strength: clean(text(n, 'AliasStrength')), primary: NAME_TYPE_PRIMARY.test(type) });
  }
  const lead = names.find((n) => n.primary) || names[0];
  const name = lead ? lead.name : `UK ${uniqueId || groupId}`;

  const programs = [programOf(text(node, 'RegimeName'))].filter(Boolean);
  const sanctions = clean(text(node, 'SanctionsImposed')).split('|').map(clean).filter(Boolean);
  const rec = {
    id: 'UK-' + (groupId || uniqueId), authority: 'UK', list: 'UK Sanctions List',
    type: /^individual$/i.test(kind) ? 'Individual' : (/^ship$/i.test(kind) ? 'Vessel' : 'Entity'),
    title: values(node, 'Titles', 'Title').join(', '),
    programs,
    // What the list says is imposed, not a blanket "asset freeze": 687
    // designations carry no asset freeze (a travel ban, a shipping measure).
    sanctionsTypes: sanctions.length ? sanctions : ['Asset freeze'],
    legalAuthorities: ['UK Sanctions and Anti-Money Laundering Act 2018'].concat(clean(text(node, 'RegimeName')) ? [clean(text(node, 'RegimeName'))] : []),
    datePublished: clean(text(node, 'DateDesignated')),
    name,
    names: [], addresses: [], idDocuments: [], relationships: [], attributes: [], identifiers: [],
    remarks: clean(text(node, 'OtherInformation')),
  };

  const seenNames = new Set();
  const add = (n, primary) => {
    const key = n.name.toUpperCase();
    if (seenNames.has(key)) return;
    seenNames.add(key);
    rec.names.push({
      name: n.name, type: primary ? 'Primary' : (n.type || 'a.k.a.'), primary,
      lowQuality: /low/i.test(n.strength || ''), script: 'Latin', native: '', parts: [],
    });
  };
  if (lead) add(lead, true);
  else add({ name }, true);
  for (const n of names) if (n !== lead) add(n, false);

  // Names in the original script: the first on the primary name (where the
  // scorer and the record card already look for it), the rest as names of
  // their own, labelled with the script the list gives.
  const nonLatin = children(child(node, 'NonLatinNames') || { children: [] }, 'NonLatinName')
    .map((n) => ({ name: clean(text(n, 'NameNonLatinScript')), script: clean(text(n, 'NonLatinScriptType')) }))
    .filter((n) => n.name);
  nonLatin.forEach((n, i) => {
    if (i === 0) rec.names[0].native = n.name;
    else if (!seenNames.has(n.name.toUpperCase())) {
      seenNames.add(n.name.toUpperCase());
      rec.names.push({ name: n.name, type: 'Non-Latin script name', primary: false, lowQuality: false, script: n.script || 'Latin', native: '', parts: [] });
    }
  });

  const seenAttr = new Set();
  const push = (label, group, value) => {
    const v = clean(value);
    if (!v || seenAttr.has(label + '\u0000' + v)) return;
    seenAttr.add(label + '\u0000' + v);
    rec.attributes.push({ group, label, value: v });
  };
  const seenId = new Set();
  const identify = (type, value) => {
    const v = clean(value);
    if (!v || seenId.has(type + '\u0000' + v)) return;
    seenId.add(type + '\u0000' + v);
    rec.identifiers.push({ type, value: v });
  };

  // Where the designation sits on the list, and which UN listing it implements.
  push('UK Sanctions List Ref', 'Program', uniqueId);
  push('UN Ref', 'Program', text(node, 'UNReferenceNumber'));
  push('UK Statement of Reasons', 'Program', text(node, 'UKStatementofReasons'));
  push('Designation source', 'Program', clean(text(node, 'DesignationSource')).replace(/\|/g, ' and '));

  const ind = child(child(node, 'IndividualDetails') || { children: [] }, 'Individual');
  if (ind) {
    for (const d of values(ind, 'DOBs', 'DOB')) push('Date of Birth', 'Identity', dob(d));
    for (const loc of children(child(ind, 'BirthDetails') || { children: [] }, 'Location')) {
      push('Place of Birth', 'Identity', [text(loc, 'TownOfBirth'), text(loc, 'CountryOfBirth')].map(clean).filter(Boolean).join(', '));
    }
    for (const n of values(ind, 'Nationalities', 'Nationality')) push('Nationality', 'Identity', n);
    for (const p of values(ind, 'Positions', 'Position')) push('Position', 'Identity', p);
    for (const g of values(ind, 'Genders', 'Gender')) push('Gender', 'Identity', g.charAt(0).toUpperCase() + g.slice(1).toLowerCase());
    /*
     * Documents go on the record as documents, with the list's own description
     * of them ("issued on 7 August 2024, expires …") next to the number.
     */
    const document = (type, number, details) => {
      if (!number) return;
      identify(type, number);
      rec.idDocuments.push({ type, number, issuingCountry: '', issueDate: '', expirationDate: '', status: /\bexpired\b/i.test(details) ? 'expired' : '', note: details });
    };
    for (const p of children(child(ind, 'PassportDetails') || { children: [] }, 'Passport')) {
      document('Passport', clean(text(p, 'PassportNumber')), clean(text(p, 'PassportAdditionalInformation')));
    }
    for (const p of children(child(ind, 'NationalIdentifierDetails') || { children: [] }, 'NationalIdentifier')) {
      document('National ID', clean(text(p, 'NationalIdentifierNumber')), clean(text(p, 'NationalIdentifierAdditionalInformation')));
    }
  }

  const ent = child(child(node, 'EntityDetails') || { children: [] }, 'Entity');
  if (ent) {
    for (const t of values(ent, 'TypeOfEntities', 'TypeOfEntity')) push('Type of entity', 'Other', t);
    for (const t of values(ent, 'ParentCompanies', 'ParentCompany')) push('Parent company', 'Other', t);
    for (const t of values(ent, 'Subsidiaries', 'Subsidiary')) push('Subsidiaries', 'Other', t);
    for (const t of values(ent, 'BusinessRegistrationNumbers', 'BusinessRegistrationNumber')) {
      push('Business Reg No', 'Documents', t);
      identify('Business Registration Number', t);
    }
  }

  const ship = child(child(node, 'ShipDetails') || { children: [] }, 'Ship');
  if (ship) {
    for (const t of values(ship, 'IMONumbers', 'IMONumber')) identify('IMO', t.replace(/^IMO\s*/i, ''));
    for (const [container, item, label] of [
      ['CurrentOwnerOperators', 'CurrentOwnerOperator', 'Current owners'],
      ['PreviousOwnerOperators', 'PreviousOwnerOperator', 'Previous owners'],
      ['CurrentBelievedFlagOfShips', 'CurrentBelievedFlagOfShip', 'Flag of ship'],
      ['PreviousFlags', 'PreviousFlag', 'Previous flags'],
      ['TypeOfShipDetails', 'TypeOfShip', 'Type of ship'],
      ['TonnageOfShipDetails', 'TonnageOfShip', 'Tonnage of ship'],
      ['LengthOfShipDetails', 'LengthOfShip', 'Length of ship'],
      ['YearsBuilt', 'YearBuilt', 'Year built'],
    ]) for (const v of values(ship, container, item)) push(label, 'Vessel / Aircraft', v);
  }

  const seenAddr = new Set();
  for (const a of children(child(node, 'Addresses') || { children: [] }, 'Address')) {
    const country = clean(text(a, 'AddressCountry'));
    const full = [1, 2, 3, 4, 5, 6].map((i) => clean(text(a, 'AddressLine' + i))).concat([clean(text(a, 'AddressPostalCode')), country]).filter(Boolean).join(', ');
    if (full && !seenAddr.has(full)) { seenAddr.add(full); rec.addresses.push({ full, country }); }
  }

  for (const p of values(node, 'PhoneNumbers', 'PhoneNumber')) push('Phone number', 'Digital & Contact', p);
  for (const w of values(node, 'Websites', 'Website')) push('Website', 'Digital & Contact', w);
  for (const m of values(node, 'EmailAddresses', 'EmailAddress')) { push('Email address', 'Digital & Contact', m); identify('Email', m); }

  return rec;
}

/*
 * One <Designation> at a time. The file is 22MB; parsing it whole builds a tree
 * of every element of every record at once, which is a large share of what a
 * 512MB instance has when the live refresh runs. A block is a few hundred
 * nodes, parsed and dropped.
 */
function parseXml(xml) {
  const out = [];
  const OPEN = '<Designation>', CLOSE = '</Designation>';
  let i = xml.indexOf(OPEN);
  while (i !== -1) {
    const end = xml.indexOf(CLOSE, i);
    if (end === -1) break;
    const node = parse(xml.slice(i, end + CLOSE.length)).children.find((c) => c.tag === 'Designation');
    if (node) out.push(parseDesignation(node));
    i = xml.indexOf(OPEN, end);
  }
  /*
   * Two designations can share one OFSI group id (11 do: one person or company
   * designated under two regimes). Records are keyed by id and a repeat would
   * be merged away — a designation lost from the snapshot. The first keeps the
   * group id, as before; later ones fall back to their own Unique ID.
   */
  const seen = new Set();
  for (const r of out) {
    if (seen.has(r.id)) r.id = 'UK-' + r.attributes.find((a) => a.label === 'UK Sanctions List Ref').value;
    seen.add(r.id);
  }
  return out;
}

async function fetchUK() {
  const xml = await fetchText(UK_URL, { timeout: 180000 });
  const recs = parseXml(xml);
  // The list has ~6,500 designations; a fraction of that is a truncated or
  // wrong document, not a short list.
  if (recs.length < 2000) throw new Error(`UK: only ${recs.length} designations parsed`);
  return recs;
}

module.exports = { fetchUK, parseXml, programOf, UK_URL };
