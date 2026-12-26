// Источники объявлений. Каждый возвращает массив объявлений в общем формате:
// { id, source, title, description, kalt, warm, size, rooms, address, lat, lon, url, image }

import { SEARCH } from './config.js';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export class SourceError extends Error {}
function requestSite(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(9000) });
}

function parseNumber(text) {
  if (text == null) return null;
  const m = String(text)
    .replace(/\./g, '')
    .match(/\d+(,\d+)?/);
  return m ? parseFloat(m[0].replace(',', '.')) : null;
}

// Обычная Zentralheizung не указывает, чем топят и где греют воду.
function energyInfo(fields, description = '') {
  const fuel =
    fields['Wesentliche Energieträger'] ||
    fields.Energieträger ||
    fields['Energiequelle'] ||
    fields.Heizungsart ||
    fields.Heizung ||
    '';
  const tokens = (s) =>
    s.match(/\b(?:fernw[aä]rme|erdgas|gasheizung|gasetagenheizung|heizöl|ölheizung|gas)\b/gi) || [];
  const explicit = tokens(fuel);
  const heatingType = (explicit.length ? explicit : tokens(description)).join(' ') || fuel || null;
  const water = fields.Warmwasser || fields.Warmwasserbereitung || fields.Warmwasserversorgung;
  const text = (water ? 'Warmwasser: ' + water + '. ' : '') + description;
  const local =
    /\b(?:durchlauferhitzer|warmwasserboiler|dezentrale[rs]? warmwasser)|warmwasser(?:bereitung|versorgung)?[\s:,-]*(?:dezentral|über (?:einen )?boiler)/i.test(
      text,
    );
  const central = /\bzentrale[rs]? warmwasser|warmwasser(?:bereitung|versorgung)?[\s:,-]*zentral\b/i.test(
    text,
  );
  return { heatingType, hotWater: local === central ? null : local ? 'local' : 'central' };
}

// --- ImmoScout24: мобильный API (тот же, что использует Fredy) ---

const IS24_URL =
  'https://api.mobile.immobilienscout24.de/search/list?searchType=region&realestatetype=apartmentrent' +
  '&geocodes=%2Fde%2Fmecklenburg-vorpommern%2Frostock' +
  `&price=-{max}.0&pricetype=rentpermonth&sorting=-firstactivation&pagenumber=1`;

export async function fetchImmoscout(page = 1, limit = SEARCH.bruttokaltLimit) {
  const r = await requestSite(
    IS24_URL.replace('{max}', Math.ceil(limit)).replace('pagenumber=1', 'pagenumber=' + page),
    {
      method: 'POST',
      headers: {
        'User-Agent': 'ImmoScout_28.1_26.5.2_._',
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ supportedResultListType: [], userData: {} }),
    },
  );
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
  const data = await r.json().catch(() => null);
  if (!data || !Array.isArray(data.resultListItems)) throw new SourceError('неожиданный ответ API');

  return data.resultListItems
    .filter((entry) => entry.type === 'EXPOSE_RESULT' && entry.item?.id)
    .map(({ item }) => {
      const values = (item.attributes || []).map((a) => a.value || '');
      return {
        id: `is24:${item.id}`,
        source: 'ImmoScout24',
        title: item.title || '',
        description: '',
        kalt: parseNumber(values.find((v) => v.includes('€'))),
        warm: null,
        size: parseNumber(values.find((v) => v.includes('m²'))),
        rooms: parseNumber(values.find((v) => v.includes('Zi'))),
        address: item.address?.line || '',
        lat: item.address?.lat ?? null,
        lon: item.address?.lon ?? null,
        url: `https://www.immobilienscout24.de/expose/${item.id}`,
        image: item.titlePicture?.full || null,
      };
    });
}

/**
 * Подробности из карточки ImmoScout24: Nebenkosten, Heizkosten, Gesamtmiete, залог, отопление, год постройки.
 * Вызывается только для новых объявлений, прошедших предварительный отбор.
 */
export async function enrichImmoscout(listing) {
  const id = listing.id.replace('is24:', '');
  const r = await requestSite(`https://api.mobile.immobilienscout24.de/expose/${id}`, {
    headers: { 'User-Agent': 'ImmoScout_28.1_26.5.2_._', Accept: 'application/json' },
  });
  if (!r.ok) return { ...listing, retryDetails: true, blocked: [403, 429].includes(r.status) };
  const data = await r.json().catch(() => null);
  if (!data?.sections?.length) return { ...listing, retryDetails: true };
  const fields = {};
  for (const section of data?.sections || []) {
    for (const a of section.attributes || []) {
      if (a.label && (a.text || a.value))
        fields[a.label.replace(/:$/, '').trim()] = String(a.text || a.value);
    }
  }
  const nkIncludesHeating = /^ja/i.test(fields['Heizkosten in Nebenkosten enthalten'] || '');
  const heatingText = fields['Heizkosten'] || '';
  const description = [fields['Objektbeschreibung'], fields['Ausstattung'], fields['Sonstiges']]
    .filter(Boolean)
    .join(' ')
    .slice(0, 2000);
  return {
    ...listing,
    nk: parseNumber(fields['Nebenkosten']),
    availableFrom: fields['Bezugsfrei ab'] || null,
    nkIncludesHeating,
    // «in Nebenkosten enthalten» и т.п. — суммы нет.
    heating: /\d/.test(heatingText) ? parseNumber(heatingText) : null,
    warm: parseNumber(fields['Gesamtmiete']) ?? listing.warm,
    deposit: fields['Kaution oder Genossenschaftsanteile'] || fields['Kaution'] || null,
    ...energyInfo(fields, description),
    yearBuilt: fields['Baujahr'] || null,
    description,
  };
}

// --- Kleinanzeigen: страница результатов поиска ---

const KA_URL =
  'https://www.kleinanzeigen.de/s-wohnung-mieten/rostock/anzeige:angebote/sortierung:neuste/' +
  `preis::{max}/c203l137`;

// Текст первого элемента внутри фрагмента HTML, который подходит под шаблон (например, «37 m² · 2 Zi.»).
// Ищем только между тегами: так дешевле, чем очищать весь HTML (на бесплатном тарифе 10 мс CPU).
function textMatching(fragment, pattern) {
  const m = fragment.match(new RegExp(`>\\s*(${pattern}[^<]*?)\\s*<`));
  return m ? m[1].replace(/&nbsp;|\s+/g, ' ').trim() : '';
}

/** Режет страницу на блоки <article data-adid=...> без регулярного выражения по всей странице. */
function splitArticles(html) {
  const articles = [];
  let pos = html.indexOf('data-adid="');
  while (pos !== -1) {
    const begin = html.lastIndexOf('<article', pos);
    const end = html.indexOf('</article>', pos);
    if (begin === -1 || end === -1) break;
    articles.push(html.slice(begin, end));
    pos = html.indexOf('data-adid="', end);
  }
  return articles;
}

// В выдаче частных объявлений цена без подписи может оказаться Warmmiete.
export function listingCosts(price, text) {
  const read = (label) =>
    parseNumber(
      text.match(
        new RegExp('(?:^|\\s)(?:' + label + ')\\s*[:=\\-]?\\s*(\\d{1,4}(?:,\\d{1,2})?)\\s*(?:€|EUR)', 'i'),
      )?.[1],
    );
  const warm =
    read('Warmmiete|Gesamtmiete|warm') ?? parseNumber(text.match(/(\d{2,4}(?:,\d+)?)\s*€\s*warm\b/i)?.[1]);
  const kalt = read('Kaltmiete|Grundmiete|Nettokaltmiete|kalt');
  const nk = read('Nebenkosten|NK|Betriebskosten');
  const heating = read('Heizkosten');
  const amount = parseNumber(price);
  const uncertain = kalt == null && warm == null;
  return {
    kalt,
    warm,
    nk,
    heating,
    unknownPrice: uncertain ? amount : null,
    nkIncludesHeating:
      nk != null &&
      !/(?:zzgl\.?|ohne|exkl\.?)\s*(?:Heizung|Heizkosten)/i.test(text) &&
      !(heating != null && warm != null && kalt != null && Math.abs(kalt + nk + heating - warm) < 0.01),
  };
}

export async function fetchKleinanzeigen(page = 1, limit = SEARCH.bruttokaltLimit) {
  const searchUrl = KA_URL.replace('{max}', Math.max(SEARCH.discoveryMax, Math.ceil(limit)));
  const url = page === 1 ? searchUrl : searchUrl.replace('/c203l137', '/seite:' + page + '/c203l137');
  const r = await requestSite(url, {
    headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'de-DE,de;q=0.9' },
  });
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
  const html = await r.text();

  const articles = splitArticles(html);
  if (articles.length === 0) {
    // Страница пришла, но без объявлений: либо их правда нет, либо сменилась разметка.
    if (!html.includes('srchrslt'))
      throw new SourceError('страница без списка результатов (возможно, блокировка)');
    return [];
  }

  return articles.map((a) => {
    const adId = a.match(/data-adid="(\d+)"/)[1];
    const href = (a.match(/data-href="([^"]+)"/) || [])[1] || '';
    let ld = {};
    const ldStart = a.indexOf('application/ld+json">');
    if (ldStart !== -1) {
      const from = ldStart + 'application/ld+json">'.length;
      try {
        ld = JSON.parse(a.slice(from, a.indexOf('</script>', from)));
      } catch {}
    }
    const title = ld.title || decodeEntities(a.match(/<h[23][^>]*>[\s\S]*?<a[^>]*>([^<]*)<\/a>/)?.[1] || '');
    const description = ld.description || decodeEntities(a.match(/<\/h[23]>\s*<p[^>]*>([^<]*)/)?.[1] || '');
    const location = textMatching(a, '\\d{5}\\s');
    // Строка вида «37 m² · 2 Zi.» — начинается с числа (в отличие от заголовка).
    const sizeRooms = textMatching(a, '[\\d.,]+\\s*m²');
    const price = textMatching(a, '[\\d.,]+\\s*€');
    return {
      id: `ka:${adId}`,
      source: 'Kleinanzeigen',
      title,
      description,
      ...listingCosts(price, title + ' ' + description),
      publishedLabel: textMatching(a, '(?:Heute|Gestern),') || null,
      size: parseNumber(sizeRooms.split('·')[0]),
      rooms: parseNumber((sizeRooms.split('·')[1] || '').replace('Zi.', '')),
      address: location,
      lat: null,
      lon: null,
      url: `https://www.kleinanzeigen.de${href}`,
      image: ld.contentUrl || null,
    };
  });
}

// --- WIRO: внутренний запрос сайта wohnungssuche.wiro.de ---

export function parseKaDetails(l, html) {
  if (!html.includes('id="viewad-title"')) return { ...l, retryDetails: true };
  const fields = {};
  for (const m of html.matchAll(
    /<li class="addetailslist--detail">\s*([^<]+)<span[^>]*>\s*([^<]+)<\/span>/g,
  )) {
    fields[m[1].trim()] = decodeEntities(m[2].trim());
  }
  const raw = html.match(/<p id="viewad-description-text"[^>]*>([\s\S]*?)<\/p>/)?.[1];
  const description = raw
    ? decodeEntities(raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')).slice(0, 3000)
    : l.description;
  const costs = listingCosts(null, description || '');
  const nk = parseNumber(fields.Nebenkosten) ?? costs.nk ?? l.nk;
  const heating = parseNumber(fields.Heizkosten) ?? costs.heating ?? l.heating;
  const warm = parseNumber(fields.Warmmiete) ?? costs.warm ?? l.warm;
  const amount = parseNumber(html.match(/id="viewad-price"[^>]*>([^<]+)/)?.[1]) ?? l.unknownPrice;
  // Вычитаем отопление только когда отдельные положительные суммы сходятся до цента.
  const base = parseNumber(fields.Kaltmiete) ?? costs.kalt ?? l.kalt;
  const candidate = base ?? amount;
  const split =
    [nk, heating, warm, candidate].every((v) => v > 0) &&
    Math.round((candidate + nk + heating) * 100) === Math.round(warm * 100);
  const kalt = split ? candidate : base;
  return {
    ...l,
    description,
    nk,
    heating,
    warm,
    kalt,
    unknownPrice: warm == null && kalt == null ? amount : null,
    nkIncludesHeating: !split,
    ...energyInfo(fields, description),
    rooms: parseNumber(fields.Zimmer) ?? l.rooms,
    size: parseNumber(fields.Wohnfläche) ?? l.size,
    availableFrom: fields['Verfügbar ab'] || l.availableFrom,
    deposit: fields['Kaution / Genoss.-Anteile'] || null,
  };
}

export async function enrichKleinanzeigen(l) {
  const url = new URL(l.url);
  if (url.origin !== 'https://www.kleinanzeigen.de' || !url.pathname.startsWith('/s-anzeige/')) return l;
  const r = await requestSite(url, { headers: { 'User-Agent': BROWSER_UA }, redirect: 'manual' });
  if (r.status === 404 || r.status === 410) return { ...l, removed: true };
  if (!r.ok) return { ...l, retryDetails: true, blocked: [403, 429].includes(r.status) };
  return parseKaDetails(l, await r.text());
}

export async function fetchWiro() {
  const page = await requestSite('https://wohnungssuche.wiro.de/wohnungsangebote/', {
    headers: { 'User-Agent': BROWSER_UA },
  });
  if (!page.ok) throw new SourceError(`HTTP ${page.status} (страница)`);
  const nonce = ((await page.text()).match(/"nonce":"([a-f0-9]+)"/) || [])[1];
  if (!nonce) throw new SourceError('не найден ключ nonce (сайт изменился?)');

  const r = await requestSite('https://wohnungssuche.wiro.de/wp-admin/admin-ajax.php', {
    method: 'POST',
    headers: { 'User-Agent': BROWSER_UA },
    body: new URLSearchParams({ action: 'res_filter_properties', nonce }),
  });
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
  const data = await r.json().catch(() => null);
  if (!data?.success || !Array.isArray(data.data)) throw new SourceError('неожиданный ответ');

  return data.data.map((w) => ({
    id: `wiro:${w.id}`,
    source: 'WIRO',
    title: w.title || '',
    description: '',
    kalt: null,
    warm:
      typeof (w.pauschalmiete || w.rent) === 'number'
        ? w.pauschalmiete || w.rent
        : localAmount(w.pauschalmiete || w.rent),
    size: w.area ? parseFloat(w.area) : null, // формат «46.19» с точкой
    rooms: w.rooms ? parseFloat(w.rooms) : null,
    address: [w.street, w.stadtteil].filter(Boolean).join(', '),
    lat: w.lat ? parseFloat(w.lat) : null,
    lon: w.lng ? parseFloat(w.lng) : null,
    url: w.permalink,
    image: w.thumbnail || null,
    availableFrom: w.available_date || null,
  }));
}

// --- Neue Rostocker Wohnungsgenossenschaft: список квартир на странице wohnungsangebote ---

const NR_BASE = 'https://www.neue-rostocker.de';

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** Пары «заголовок ячейки → значение» из таблиц карточки: <th>Zimmer</th><td>1</td>. */
function tableFields(fragment) {
  const fields = {};
  for (const m of fragment.matchAll(/<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/g)) {
    const key = m[1].replace(/<[^>]+>/g, '').trim();
    fields[key] = decodeEntities(m[2].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim();
  }
  return fields;
}

export async function fetchNeueRostocker() {
  const r = await requestSite(`${NR_BASE}/wohnungsangebote.html`, { headers: { 'User-Agent': BROWSER_UA } });
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
  const html = await r.text();
  if (!html.includes('tx_nrivmapi_apartmentlist'))
    throw new SourceError('нет списка квартир (сайт изменился?)');

  // Каждая квартира начинается с <h2><a href="...action%5D=show...object%5D=ID...">Район - Улица</a></h2>
  const heads = [
    ...html.matchAll(
      /<h2>\s*<a href="([^"]*action%5D=show[^"]*object%5D=(\d+)[^"]*)">([\s\S]*?)<\/a>\s*<\/h2>/g,
    ),
  ];
  return heads.map((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : html.indexOf('<!-- /row -->', m.index);
    const card = html.slice(m.index, end === -1 ? m.index + 6000 : end);
    const f = tableFields(card);
    const title = decodeEntities(m[3]).replace(/\s+/g, ' ').trim(); // «Dierkow - Kurt-Schumacher-Ring 69»
    const [district, street] = title.split(' - ').map((s) => s.trim());
    const image = (card.match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
    return {
      id: `nr:${m[2]}`,
      source: 'Neue Rostocker',
      title: `Wohnung ${title}`,
      description: '',
      kalt: parseNumber(f['Grundnutzungsgebühr']),
      nk: parseNumber(f['Nebenkosten']),
      heating: parseNumber(f['Heizkosten']),
      ...energyInfo(f),
      warm: parseNumber(f['Gesamtnutzungsgebühr']),
      size: parseNumber(f['Größe']),
      rooms: parseNumber(f['Zimmer']),
      address: street ? `${street}, Rostock, ${district}` : title,
      lat: null,
      lon: null,
      url: NR_BASE + decodeEntities(m[1]),
      image,
      availableFrom: f['Bezug'] || null,
      extra: f['Genossenschafts-Anteile'] ? `Genossenschaftsanteile: ${f['Genossenschafts-Anteile']}` : null,
    };
  });
}

// --- FIDES (Dierkow, Groß Klein, Schmarl): страница wohnungssuche ---
// Свободных квартир у FIDES почти никогда нет («Derzeit sind 0 freie Wohnungen verfügbar»), поэтому
// разметку карточки проверить не на чем. Если квартиры появятся, а разобрать их не удастся,
// бот всё равно пришлёт сообщение «у FIDES N свободных квартир» со ссылкой.

const FIDES_BASE = 'https://www.fides-wohnen.de';
// Только районы Ростока (без Lankow в Шверине): district[] 2 Dierkow, 3 Groß Klein, 4 Schmarl.
const FIDES_URL = `${FIDES_BASE}/wohnungen/wohnungssuche?square=0&room=0&price=0&district%5B%5D=2&district%5B%5D=3&district%5B%5D=4`;
const FIDES_NAV =
  /^\/wohnungen\/(wohnungssuche|wohnungsanfrage|wohnung-in-schwerin|wohnungen-in-rostock(\/wohnung-in-rostock-[a-z-]+)?)?$/;

export async function fetchFides() {
  const r = await requestSite(FIDES_URL, { headers: { 'User-Agent': BROWSER_UA } });
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
  const html = await r.text();
  const countMatch = html.match(/Derzeit sind (\d+) freie Wohnung/);
  if (!countMatch) throw new SourceError('не найден счётчик свободных квартир (сайт изменился?)');
  const count = parseInt(countMatch[1], 10);
  if (count === 0) return [];

  // Пробуем найти карточки: ссылки на страницы квартир внутри результатов поиска.
  const results = html.slice(html.indexOf('Derzeit sind'));
  const links = [...new Set([...results.matchAll(/href="(\/wohnungen\/[^"?#]+)"/g)].map((m) => m[1]))].filter(
    (href) => !FIDES_NAV.test(href),
  );
  const listings = links.map((href) => {
    const at = results.indexOf(`href="${href}"`);
    const around = results
      .slice(Math.max(0, at - 1500), at + 1500)
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
    return {
      id: `fides:${href}`,
      source: 'FIDES',
      allowNoPrice: true,
      title: decodeEntities(
        (around.match(/(\d[\d,]*\s*-?\s*Zimmer[^.€]{0,60})/) || [])[1] || 'Wohnung FIDES',
      ),
      description: '',
      kalt: parseNumber((around.match(/(\d[\d.]*,\d{2}|\d+)\s*(€|EUR)/) || [])[1]),
      warm: null,
      size: parseNumber((around.match(/(\d[\d,]*)\s*(m²|qm|m2)/) || [])[1]),
      rooms: parseNumber((around.match(/(\d)\s*-?\s*Zimmer/) || [])[1]),
      address: 'Rostock (FIDES)',
      lat: null,
      lon: null,
      url: FIDES_BASE + href,
      image: null,
    };
  });
  if (listings.length > 0) return listings;

  // Квартиры есть, но разобрать карточки не удалось — сообщаем о самом факте.
  return [
    {
      id: `fides:count:${count}`,
      bulletin: true,
      source: 'FIDES',
      allowNoPrice: true,
      title: `У FIDES ${count} ${count === 1 ? 'свободная квартира' : 'свободных квартир'} в Ростоке — посмотрите на сайте`,
      description: '',
      kalt: null,
      warm: null,
      size: null,
      rooms: null,
      address: 'Dierkow / Groß Klein / Schmarl',
      lat: null,
      lon: null,
      url: FIDES_URL,
      image: null,
    },
  ];
}

function localAmount(value) {
  if (value == null || value === '') return null;
  return /^\d+\.\d{1,2}$/.test(String(value)) ? Number(value) : parseNumber(value);
}

const UNION = 'https://union-rostock.de';
export async function fetchUnion() {
  const r = await requestSite(
    UNION +
      '/wp-admin/admin-ajax.php?action=emk_immosearch_api&endpoint=list&search=true&object_type=wohnung',
  );
  if (!r.ok) throw new SourceError('HTTP ' + r.status);
  const data = await r.json();
  if (!Array.isArray(data.list)) throw new SourceError('Не найден список WG UNION');
  return data.list
    .map((item) => {
      if (!/^\d+$/.test(String(item.id))) throw new SourceError('Новый формат ID WG UNION');
      return {
        id: 'union:' + item.id,
        source: 'WG UNION',
        title: item.headline || 'Wohnung',
        description: '',
        address: [item.adresse_strasse, item.region].filter(Boolean).join(', '),
        kalt: localAmount(item.miete_kalt_euro),
        rooms: localAmount(item.zimmer_anzahl),
        size: localAmount(item.wohnflaeche_qm),
        url: UNION + '/wohnglueck-finden/expose/?oid=' + item.id,
      };
    })
    .filter((item) => !/\bKessin\b/i.test(item.address));
}

// Страницы, на которых сейчас нет примера карточки. Сигнал о наличии, без выдуманных цен.
function bulletin(name, url, marker, empty, countPattern) {
  return {
    name,
    async fetch() {
      const r = await requestSite(url);
      if (!r.ok) throw new SourceError('HTTP ' + r.status);
      const html = await r.text();
      if (!marker.test(html)) throw new SourceError('Не найдена страница квартир');
      const count = countPattern ? html.match(countPattern)?.[1] : null;
      if (countPattern && count == null) throw new SourceError('Не найден счётчик');
      if (count === '0' || empty?.test(html)) return [];
      const key = Object.keys(SOURCES).find((k) => SOURCES[k].name === name);
      return [
        {
          id: key + ':notice:' + (count || 'new'),
          source: name,
          bulletin: true,
          url,
          title: count ? 'На сайте квартир: ' + count : 'Изменился список квартир, проверьте наличие',
          address: 'Rostock',
          description: '',
          allowNoPrice: true,
        },
      ];
    },
  };
}

export const SOURCES = {
  union: { name: 'WG UNION', fetch: fetchUnion },
  sued: bulletin(
    'WG Rostock-Süd',
    'https://www.wg-sued.de/wohnung-finden.html',
    /Wohnung(?:en)? gefunden/i,
    null,
    /class="count">\s*(\d+)\s*</,
  ),
  warnow: bulletin(
    'WG WARNOW',
    'https://wg-warnow.de/freie-wohnungen',
    /Freie Wohnungen/i,
    /keine offenen Wohnungsangebote/i,
  ),
  mowo: bulletin(
    'MoWo',
    'https://www.mowo.de/mietwohnung-in-rostock/',
    /Unser Mietwohnungs-Angebote/i,
    /keine aktuellen Wohnungsangebote/i,
  ),
  immoscout: { name: 'ImmoScout24', fetch: fetchImmoscout, enrich: enrichImmoscout, alertOnZero: true },
  kleinanzeigen: {
    name: 'Kleinanzeigen',
    fetch: fetchKleinanzeigen,
    enrich: enrichKleinanzeigen,
    maxDetails: 2,
    alertOnZero: true,
  },
  wiro: { name: 'WIRO', fetch: fetchWiro, alertOnZero: false },
  neuerostocker: { name: 'Neue Rostocker', fetch: fetchNeueRostocker, alertOnZero: false },
  fides: { name: 'FIDES', fetch: fetchFides, alertOnZero: false },
};
