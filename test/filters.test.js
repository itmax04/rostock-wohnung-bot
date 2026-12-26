import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rejectReason, jobcenterCheck } from '../src/filters.js';
const flat = { kalt: 420, size: 40, title: 'Wohnung', address: '18055 Rostock' };
for (const description of [
  '',
  'Kein Wohnungstausch',
  'Auch für Senioren geeignet',
  'WBS nicht erforderlich',
  'Kein WBS nötig',
  'auch ohne Wohnberechtigungsschein',
  'Keine Tauschwohnung',
  'Nicht nur für Studenten',
]) {
  test('Пропустить: ' + (description || 'нет NK'), () =>
    assert.equal(rejectReason({ ...flat, description }), null),
  );
}
for (const description of [
  'WBS erforderlich',
  'nur mit Wohnberechtigungsschein',
  'Wohnungstausch',
  'Nur für Senioren',
  'Tauschwohnung',
  'WG-Zimmer',
]) {
  test('Исключить: ' + description, () => assert.ok(rejectReason({ ...flat, nk: 50, description })));
}
test('цена с отоплением требует уточнения', () => {
  assert.equal(rejectReason({ warm: 565, size: 50 }), null);
  assert.equal(jobcenterCheck({ warm: 500 }).icon, '🟡');
  assert.equal(rejectReason({ ...flat, nk: 61.8 }), null);
  assert.ok(rejectReason({ ...flat, nk: 62 }));
  assert.match(jobcenterCheck(flat).text, /61,80/);
});
import { parseKaDetails } from '../src/sources.js';
test('Поздний въезд, неизвестный срок и гибкая дата', () => {
  assert.ok(rejectReason({ ...flat, availableFrom: 'März 2027' }));
  assert.ok(rejectReason({ ...flat, title: 'frei ab 01.04.2027' }));
  assert.equal(rejectReason({ ...flat, title: 'frei ab 01.04.2027 oder früher' }), null);
  assert.equal(rejectReason({ ...flat, availableFrom: 'Februar 2027' }), null);
});
test('Варианты требования WBS', () => {
  for (const description of ['WBS wird benötigt.', 'Ein Wohnberechtigungsschein (WBS) ist erforderlich.'])
    assert.ok(rejectReason({ ...flat, description }));
  assert.equal(rejectReason({ ...flat, description: 'WBS wird nicht benötigt.' }), null);
});
test('Kleinanzeigen — проверка сумм и отдельного отопления', () => {
  const field = (k, v) => '<li class="addetailslist--detail">' + k + '<span>' + v + ' €</span></li>';
  const html =
    '<h1 id="viewad-title">Wohnung</h1><h2 id="viewad-price">440 €</h2>' +
    field('Nebenkosten', 60) +
    field('Heizkosten', 110) +
    field('Warmmiete', 610);
  const l = parseKaDetails({ unknownPrice: 440 }, html);
  assert.equal(l.warm, 610);
  assert.equal(l.kalt, 440);
  assert.ok(rejectReason(l));
  assert.equal(rejectReason(parseKaDetails({ unknownPrice: 440 }, html.replace('110 €', '0 €'))), null);
});
