'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { supplement } = require('../lib/sources/eu-supplement');
const { parseAct } = require('../scripts/build-eu-supplement');
const { parseDateValue } = require('../lib/dates');

const row = (...cells) => `<tr>${cells.map((c) => `<td>${[].concat(c).map((p) => `<p class="x">${p}</p>`).join('')}</td>`).join('')}</tr>`;
const annex = (lead, rows) => `<p>ANNEX</p><p>${lead}</p>${rows}`;
const HEAD = row('', 'Name', 'Identifying information', 'Reasons', 'Date of listing');

test('an act is transcribed row by row, under its heading', () => {
  const e = parseAct(annex('are added', `<p>Persons</p><table>${HEAD}${row('‘1.', ['Ann B', 'Russian: Анн Б'], 'DOB: 1.2.1970', 'r', '17.12.2026')}</table>` +
    `<p>Entities</p><table>${HEAD}${row('‘7.', 'Acme A.Ş.', ['Address: X', 'Email: <a href="mailto:a@b.c">a@b.c</a>'], ['r1', 'r2'], '17.12.2026’')}</table>`));
  assert.deepEqual(e.map((x) => [x.no, x.type, x.listed]), [['1', 'Individual', '2026-12-17'], ['7', 'Entity', '2026-12-17']]);
  assert.deepEqual(e[1].info, ['Address: X', 'Email: a@b.c']);
  assert.equal(e[1].reasons, 'r1 r2');
});

test('an act that replaces or deletes entries is refused', () => {
  assert.throws(() => parseAct(annex('entries 1 and 3 are deleted', '')), /cannot be transcribed/);
});

test('2026/2829: all 161 listings load, with unique ids and readable birth dates', () => {
  const { records, warnings } = supplement([]);
  const act = records.filter((r) => r.id.startsWith('EU-OJ-2026-2829-'));
  assert.equal(act.filter((r) => r.type === 'Individual').length, 81);
  assert.equal(act.filter((r) => r.type === 'Entity').length, 80);
  assert.equal(new Set(act.map((r) => r.id)).size, 161);
  assert.match(warnings[0], /2026\/2829/);
  for (const r of act) for (const a of r.attributes) if (a.label === 'Date of Birth') assert.ok(parseDateValue(a.value), `${r.id} ${a.value}`);

  const turkis = act.find((r) => r.name === 'Turkis Enerji Sanayi ve Ticaret A.Ş.');
  assert.equal(turkis.datePublished, '2026-12-17');
  assert.ok(!turkis.attributes.some((a) => a.label === 'Status'));
  const opet = act.find((r) => /^Opet/.test(r.name));
  assert.match(opet.attributes.find((a) => a.label === 'Status').value, /SUSPENDED/);
});

test('once the file cites the act, the transcription is not used', () => {
  const { records, warnings } = supplement([{ legalAuthorities: ['Council Regulation 2026/2829 (OJ L202602829)'] }]);
  assert.deepEqual([records.length, warnings.length], [0, 0]);
});
