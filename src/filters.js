// Фильтры и оценки. Отбор: официальный порог Jobcenter (Bruttokalt ≤ 481,80 €), стоп-слова и город Росток.
// Район, комнаты и площадь на отбор не влияют — только на пометку приоритета.

import {
  SEARCH,
  JOBCENTER,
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

export function warmGuide(listing) {
  const type = Object.keys(JOBCENTER.heatingPerSqmYear).find((t) => (listing.heatingType || '').includes(t));
  const rate = JOBCENTER.heatingPerSqmYear[type] || JOBCENTER.defaultHeatingPerSqmYear;
  return SEARCH.bruttokaltLimit + ((listing.size || SEARCH.defaultArea) * rate) / 12;
}

function priceRejectReason(listing) {
  const limit = SEARCH.bruttokaltLimit;
  const brutto = bruttokaltOf(listing);
  if (brutto != null) return brutto > limit ? 'Bruttokalt выше ориентира' : null;
  if (listing.kalt != null) return listing.kalt > limit ? 'Kalt выше ориентира' : null;
  const total = listing.warm ?? listing.unknownPrice;
  if (total != null)
    return total > Math.max(SEARCH.discoveryMax, warmGuide(listing)) ? 'за пределами поиска' : null;
  return listing.allowNoPrice || SEARCH.allowUnknownPrice ? null : 'цена не указана';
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

export function rejectReason(listing) {
  if (listing.removed) return 'снято с публикации';
  if (SEARCH.moveBefore && moveIn(listing) >= SEARCH.moveBefore) return 'поздний въезд';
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
  return priceRejectReason(listing);
}

/**
 * Оценка по лимиту Jobcenter (Bruttokaltmiete = Kaltmiete + Nebenkosten без отопления).
 * @returns {{ icon: string, text: string }}
 */
export function jobcenterCheck(listing) {
  const limit = JOBCENTER.bruttokaltLimit;
  const limitText = `лимит ${limit.toFixed(2).replace('.', ',')} €`;

  const brutto = bruttokaltOf(listing);
  if (brutto != null) {
    const icon = brutto <= limit - 10 ? '🟢' : brutto <= limit ? '🟡' : '🔴';
    return {
      icon,
      text: `Bruttokalt ${brutto} € (Kalt ${listing.kalt} + NK ${listing.nk}, по объявлению) — ${limitText}`,
    };
  }

  if (listing.unknownPrice != null) {
    return { icon: '🟡', text: listing.unknownPrice + ' € в объявлении · уточните Kalt, NK и отопление' };
  }
  if (listing.warm != null) {
    const guide = warmGuide(listing);
    return {
      icon: '🟡',
      text: listing.warm + ' € warm · ориентир ≈ ' + Math.round(guide) + ' € · уточните разбивку',
    };
  }
  if (listing.kalt != null) {
    const left = (limit - listing.kalt).toFixed(2).replace('.', ',');
    return { icon: '🟡', text: 'На NK без отопления остаётся ' + left + ' € · уточните расходы' };
  }
  return { icon: '🟡', text: 'Уточните стоимость и расходы' };
}

/** Отопление против нормы Jobcenter: площадь × норма по виду отопления / 12. Null, если данных нет. */
export function heatingCheck(listing) {
  if (listing.heating == null || listing.nkIncludesHeating) return null;
  const type = Object.keys(JOBCENTER.heatingPerSqmYear).find((t) => (listing.heatingType || '').includes(t));
  const rate = type ? JOBCENTER.heatingPerSqmYear[type] : JOBCENTER.defaultHeatingPerSqmYear;
  if (!listing.size) return { icon: '🔥', text: `отопление ${listing.heating} €` };
  const norm = Math.round((listing.size * rate) / 12);
  const icon = listing.heating <= norm ? '✅' : '⚠️';
  return {
    icon,
    text: `отопление ${listing.heating} € — норма ≈${norm} € (${listing.size} м², ${type || 'вид не указан'})`,
  };
}

/**
 * Приоритет по вашим критериям: 2 комнаты и основной район. Влияет только на порядок и пометку.
 * @returns {{ score: number, label: string }} score 2 — оба критерия, 1 — один, 0 — ни одного.
 */
export function priority(listing, district) {
  const rooms = listing.rooms;
  const twoRooms = rooms != null && rooms >= PRIORITY_ROOMS && rooms < PRIORITY_ROOMS + 1;
  const mainDistrict = district != null && containsAny(district, PRIORITY_DISTRICTS) != null;
  const score = (twoRooms ? 1 : 0) + (mainDistrict ? 1 : 0);

  const roomsText = rooms == null ? 'комнаты не указаны' : `${String(rooms).replace('.', ',')} комн.`;
  const where = district || 'район не определён';
  if (score === 2) return { score, label: `⭐⭐ <b>ПРИОРИТЕТ:</b> 2 комнаты, основной район (${where})` };
  if (twoRooms) return { score, label: `⭐ 2 комнаты · ${where}` };
  if (mainDistrict) return { score, label: `⭐ Основной район (${where}) · ${roomsText}` };
  return { score, label: `${roomsText} · ${where}` };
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
