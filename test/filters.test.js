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
  assert.equal(rejectReason({ ...flat, availableFrom: 'März 2027' }), null);
  assert.equal(rejectReason({ ...flat, title: 'frei ab 01.04.2027' }), null);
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

test('При недорогой аренде проверяем отдельно отопление до цента и итог', () => {
  const base = { ...flat, size: 45, rooms: 2, nk: 50, heatingType: 'Fernwärme', hotWater: 'central' };
  assert.ok(rejectReason({ ...base, warm: 720, heating: 250 }));
  assert.equal(rejectReason({ ...base, warm: 548.75, heating: 78.75 }), null);
  assert.ok(rejectReason({ ...base, warm: 548.76, heating: 78.76 }));
  assert.ok(rejectReason({ ...base, hotWater: 'local', heating: 70 }));
  assert.equal(jobcenterCheck({ ...base, hotWater: null, heating: 70 }).icon, '🟡');
  assert.equal(jobcenterCheck({ ...base, heating: 70, warm: 545 }).icon, '🟡');
  assert.equal(jobcenterCheck({ ...base, heating: 70, warm: 540 }).icon, '🟢');
});

import { priority } from '../src/filters.js';
test('Только 1–2 комнаты, 30–55 м² и ранний въезд влияют на порядок', () => {
  for (const rooms of [0.5, 2.5, 3]) assert.ok(rejectReason({ ...flat, rooms }));
  assert.equal(rejectReason({ ...flat, rooms: 1, size: 60, availableFrom: 'April 2027' }), null);
  const rank = (x) => priority({ ...flat, rooms: 2, ...x }).rank;
  assert.ok(rank({}) > rank({ size: 60 }));
  assert.ok(rank({ availableFrom: 'Februar 2027' }) > rank({ availableFrom: 'März 2027' }));
  assert.ok(rank({}) > rank({ rooms: 1 }));
});
test('Kleinanzeigen — полная разбивка и нагрев воды в описании', () => {
  const l = { title: 'Wohnung', rooms: 2, size: 45, unknownPrice: 380 };
  const html =
    '<h1 id="viewad-title">Wohnung</h1><p id="viewad-description-text">Kaltmiete 380 € Nebenkosten 90 € Heizkosten 70 € Warmmiete 540 € Heizungsart: Fernwärme. Warmwasser: zentral</p>';
  assert.equal(jobcenterCheck(parseKaDetails(l, html)).verified, true);
  assert.ok(rejectReason(parseKaDetails(l, html.replace('zentral', 'dezentral'))));
  assert.equal(
    jobcenterCheck(parseKaDetails(l, html.replace('Fernwärme', 'Zentralheizung'))).verified,
    false,
  );
});
test('Неизвестная цена выше всех расчётных ориентиров исключается', () => {
  assert.ok(rejectReason({ size: 51.1, unknownPrice: 830 }));
});
