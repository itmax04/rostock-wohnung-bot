// Сначала исключаем известные нарушения, затем проверяем достаточность данных.
import {
  SEARCH,
  HEATING,
  PRIORITY_DISTRICTS,
  PRIORITY_ROOMS,
  ROSTOCK_ZIPS,
  BLACKLIST,
  SCAM_WORDS,
  SCAM_MIN_PRICE_PER_SQM,
} from './config.js';
import { DISTRICTS } from './districts.js';

function containsAny(text, words) {
  const lower = (text || '').toLowerCase();
  return words.find((w) => lower.includes(w.toLowerCase())) || null;
}

// Ray casting: точка [lon, lat] внутри многоугольника.
function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Цена, по которой отбираем: Kaltmiete, а если её нет — общая сумма. */
export function rentOf(listing) {
  return listing.kalt ?? listing.warm ?? null;
}

/**
 * Район для подписи: по координатам (границы OSM) или по адресу. Не используется для отбора.
 * @returns {string|null}
 */
export function districtOf(listing) {
  if (listing.lat != null && listing.lon != null) {
    const hit = DISTRICTS.find((d) => inRing([listing.lon, listing.lat], d.ring));
    if (hit) return hit.name;
  }
  // «18106 Rostock, Schmarl» → «Schmarl»; «18057 Kröpeliner-Tor-Vorstadt» → «Kröpeliner-Tor-Vorstadt»
  const parts = (listing.address || '').split(',').map((s) => s.replace(/\(.*?\)/g, '').trim());
  const last = parts[parts.length - 1] || '';
  const name = last
    .replace(/^\d{5}\s*/, '')
    .replace(/^Rostock\s*-?\s*/, '')
    .trim();
  return name && name !== 'Rostock' ? name : null;
}

/** Bruttokalt по данным объявления (Kaltmiete + Nebenkosten без отопления) или null, если NK неизвестны. */
export function bruttokaltOf(listing) {
  if (listing.kalt == null || listing.nk == null || listing.nkIncludesHeating) return null;
  return Math.round((listing.kalt + listing.nk) * 100) / 100;
}

export async function loadLimit(env) {
  return (await env.STATE.get('search:bruttokalt', 'json')) ?? SEARCH.bruttokaltLimit;
}

export const euros = (n) => n.toFixed(2).replace('.', ',') + ' €';
const cents = (n) => Math.round(n * 100);

function heatRange(l) {
  if (!(l.size > 0)) return null;
  const fuel = l.heatingType || '';
  const fuels = [
    /fernw[aä]rme/i.test(fuel) && 'Fernwärme',
    /\b(?:erdgas|gas)(?:heizung|etagenheizung)?\b/i.test(fuel) && 'Erdgas',
    /(?:heizöl|ölheizung|^öl$)/i.test(fuel) && 'Heizöl',
  ].filter(Boolean);
  if (fuels.length !== 1) return null;
  const rates = HEATING[fuels[0]];
  // Без сведений о воде подтвердить можно лишь сумму, проходящую при обоих вариантах.
  const rate = l.hotWater === 'central' || l.hotWater === 'local' ? rates[l.hotWater] : null;
  const monthly = (r) => Math.floor((l.size * r * 100) / 12 + 1e-7);
  return { min: monthly(rate ?? rates.local), max: monthly(rate ?? rates.central), fuel: fuels[0] };
}

function priceRejectReason(l, limit) {
  const brutto = bruttokaltOf(l);
  if (l.kalt > limit) return 'Kalt выше ориентира';
  if (brutto > limit) return 'Bruttokalt выше ориентира';
  const range = heatRange(l);
  const max =
    range?.max ??
    (l.size > 0
      ? Math.floor((l.size * Math.max(...Object.values(HEATING).map((r) => r.central)) * 100) / 12 + 1e-7)
      : null);
  if (max != null) {
    if (l.heating != null && cents(l.heating) > max) return 'отопление выше ориентира';
    if (l.warm != null && cents(l.warm) > cents(limit) + max) return 'Warmmiete выше ориентира';
    if (l.unknownPrice != null && cents(l.unknownPrice) > cents(limit) + max) return 'цена выше ориентира';
    if (l.warm != null && brutto != null && cents(l.warm) - cents(brutto) > max)
      return 'доплата сверх Bruttokalt выше ориентира';
  }
  return null;
}

const months = [
  'januar',
  'februar',
  'märz',
  'april',
  'mai',
  'juni',
  'juli',
  'august',
  'september',
  'oktober',
  'november',
  'dezember',
];
export function moveIn(l) {
  const text = (l.title || '') + '\n' + (l.description || '');
  const raw =
    l.availableFrom ||
    text.match(
      /(?:\bab\b|verfügbar ab|bezugsfrei ab|zum)\s*:?\s*(\d{1,2}\.\s*\d{1,2}\.\s*20\d\d|[a-zä]+ 20\d\d)/i,
    )?.[1];
  if (typeof raw !== 'string' || /früher|nach vereinbarung|oder eher/i.test(text)) return null;
  const m = raw.trim().match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(20\d{2})/);
  const month = raw
    .trim()
    .toLowerCase()
    .match(/^([a-zä]+) (20\d\d)$/);
  if (month && months.includes(month[1]))
    return month[2] + '-' + String(months.indexOf(month[1]) + 1).padStart(2, '0') + '-01';
  if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  return raw.match(/^20\d\d-\d\d-\d\d/)?.[0] || null;
}

export function rejectReason(listing, limit = SEARCH.bruttokaltLimit) {
  if (listing.removed) return 'снято с публикации';
  if (listing.rooms != null && (listing.rooms < SEARCH.minRooms || listing.rooms > SEARCH.maxRooms))
    return 'число комнат';
  const text = [listing.title, listing.description]
    .filter(Boolean)
    .join('\n')
    .replace(
      /\b(?:kein(?:e|en|er)?|ohne|nicht)\s+(?:eine?\s+)?(?:wohnungstausch|tauschwohnung|tauschangebot|wg[- ]zimmer|wohngemeinschaft|ferienwohnung|zwischenmiete|monteure?|nur für (?:senioren|studenten|studierende))\b/gi,
      '',
    );
  const bad = containsAny(text, BLACKLIST);
  if (bad) return 'стоп-слово «' + bad + '»';
  const wbs = text
    .replace(/\(WBS\)/gi, ' ')
    .replace(/\bwird\s+(?:dringend\s+)?benötigt/gi, 'benötigt')
    .replace(
      /\b(?:kein(?:e|en)?|ohne)\s+(?:wbs|wohnberechtigungsschein)\b|\b(?:wbs|wohnberechtigungsschein)\s*(?:ist|wird|:)?\s*nicht\s+(?:notwendig|erforderlich|nötig|benötigt)/gi,
      '',
    );
  if (
    SEARCH.requireNoWbs &&
    /\b(?:nur\s+mit|ausschließlich mit|benötigen (?:sie )?(?:einen )?)\s*(?:wbs|wohnberechtigungsschein)\b|\b(?:wbs|wohnberechtigungsschein)[\s:-]*(?:ist\s+)?(?:zwingend\s+)?(?:erforderlich|notwendig|pflicht|nötig|voraussetzung|benötigt|ja\b)/i.test(
      wbs,
    )
  )
    return 'нужен WBS';
  const rent = rentOf(listing) ?? listing.unknownPrice;
  if (rent != null && rent > 0 && rent < 100) return 'возможно посуточно';
  const zip = (listing.address || '').match(/\b\d{5}\b/)?.[0];
  if (zip && !ROSTOCK_ZIPS.includes(zip)) return 'вне Ростока';
  return priceRejectReason(listing, limit);
}

export function jobcenterCheck(l, limit = SEARCH.bruttokaltLimit) {
  const pending = (text) => ({ icon: '🟡', text, verified: false });
  const reason = rejectReason(l, limit);
  if (reason) return { icon: '🔴', text: reason, rejected: true, verified: false };
  if (l.bulletin) return pending('Есть изменения на сайте, проверьте квартиры');
  if (l.retryDetails) return pending('Детали пока недоступны');
  const brutto = bruttokaltOf(l);
  if (brutto == null || !(l.kalt > 0 && l.nk >= 0))
    return pending(
      l.kalt != null
        ? 'Уточните NK без отопления, на них остаётся ' + euros(limit - l.kalt)
        : 'Нужны Kaltmiete и NK без отопления',
    );
  if (!(l.rooms > 0)) return pending('Уточните число комнат');
  if (!(l.size > 0)) return pending('Уточните площадь');
  if (!(l.heating > 0)) return pending('Уточните сумму отопления');
  if (l.warm != null && cents(l.warm) !== cents(brutto) + cents(l.heating))
    return pending('Расходы не совпадают с Warmmiete');
  const range = heatRange(l);
  if (!range) return pending('Уточните источник отопления');
  if (cents(l.heating) > range.min) return pending('Уточните способ нагрева воды');
  return {
    icon: '🟢',
    verified: true,
    text:
      'Bruttokalt ' +
      euros(brutto) +
      ' из ' +
      euros(limit) +
      ' (Kalt ' +
      euros(l.kalt) +
      ' + NK ' +
      euros(l.nk) +
      ')',
  };
}

export function heatingCheck(l) {
  const range = heatRange(l);
  if (!range || !(l.heating > 0)) return null;
  const water =
    l.hotWater === 'central'
      ? 'центральная ГВС'
      : l.hotWater === 'local'
        ? 'индивидуальная ГВС'
        : 'нагрев воды неизвестен, взят меньший порог';
  return {
    icon: cents(l.heating) <= range.min ? '✅' : '⚠️',
    text:
      'Отопление ' +
      euros(l.heating) +
      ' из ' +
      euros(range.min / 100) +
      ' (' +
      range.fuel +
      ', ' +
      water +
      ')',
  };
}

/**
 * Приоритет по вашим критериям: 2 комнаты и основной район. Влияет только на порядок и пометку.
 * @returns {{ score: number, rank: number, label: string }} score 2 — оба критерия, 1 — один, 0 — ни одного.
 */
export function priority(listing, district) {
  const rooms = listing.rooms;
  const twoRooms = rooms != null && rooms >= PRIORITY_ROOMS && rooms < PRIORITY_ROOMS + 1;
  const mainDistrict = district != null && containsAny(district, PRIORITY_DISTRICTS) != null;
  const score = (twoRooms ? 1 : 0) + (mainDistrict ? 1 : 0);

  const date = moveIn(listing);
  const early = date
    ? date < SEARCH.moveBefore
    : /\b(?:sofort|ab sofort)\b/i.test(listing.availableFrom || listing.title + ' ' + listing.description);
  const preferredArea = listing.size >= SEARCH.preferredMinArea && listing.size <= SEARCH.preferredMaxArea;
  const rank = (twoRooms ? 8 : 0) + (early ? 4 : 0) + (preferredArea ? 2 : 0) + (mainDistrict ? 1 : 0);
  const roomsText = rooms == null ? 'комнаты не указаны' : `${String(rooms).replace('.', ',')} комн.`;
  const where = district || 'район не определён';
  if (score === 2)
    return { score, rank, label: `⭐⭐ <b>ПРИОРИТЕТ:</b> 2 комнаты, основной район (${where})` };
  if (twoRooms) return { score, rank, label: `⭐ 2 комнаты · ${where}` };
  if (mainDistrict) return { score, rank, label: `⭐ Основной район (${where}) · ${roomsText}` };
  return { score, rank, label: `${roomsText} · ${where}` };
}

/** Список предупреждений о возможном мошенничестве. */
export function scamSignals(listing) {
  const signals = [];
  const word = containsAny(`${listing.title} ${listing.description}`, SCAM_WORDS);
  if (word) signals.push(`в тексте «${word}»`);
  if (listing.kalt != null && listing.size) {
    const perSqm = listing.kalt / listing.size;
    if (perSqm < SCAM_MIN_PRICE_PER_SQM)
      signals.push(`очень дёшево: ${perSqm.toFixed(2).replace('.', ',')} €/м²`);
  }
  return signals;
}
