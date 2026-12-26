// Для отдельного ящика. Расширенный сервис Gmail v1, только просмотр.
// Фильтр Gmail помечает жилищную переписку ярлыком Rostock.
const senders = {
  'wiro.de': 'wiro',
  'tag-wohnen.de': 'tag',
  'union-rostock.de': 'union',
  'fides-wohnen.de': 'fides',
  'grandcityproperty.de': 'gcp',
  'kuk-objektservice.de': 'kk',
  'hausverwaltung-buelow.de': 'buelow',
  'axel-buelow@t-online.de': 'buelow',
  'wg-warnow.de': 'warnow',
  'wgmarienehe.de': 'marienehe',
  'neue-rostocker.de': 'nr',
  'bg-neptun.de': 'neptun',
  'die-erfolgsmakler.de': 'ls',
  'brumbergimmobilien.de': 'brumberg',
  'wg-sued.de': 'sued',
  'heimstaden.com': 'heimstaden',
  'immofair-rostock.de': 'immofair',
  'wgsh.de': 'wgsh',
  'mowo.de': 'mowo',
  'bera-immobilien.de': 'bera',
  'immobilien-rostock-mv.de': 'buechel',
  'immowelt.de': 'immowelt',
  'immobilienscout24.de': 'scout',
  'kleinanzeigen.de': 'ka',
  'wohnungshelden.de': 'portal',
  'immomio.com': 'portal',
};
function classify(from, subject) {
  const address = ((from.match(/<([^<>]+)>/) || [])[1] || from).trim().toLowerCase();
  const domain = address.split('@').pop();
  const key = Object.keys(senders).find((k) => address === k || domain === k || domain.endsWith('.' + k));
  const kind = /besichtigung|terminvorschlag/i.test(subject)
    ? 'visit'
    : /verlänger|weiterhin|bestätig|aktualisier/i.test(subject)
      ? 'renew'
      : /angebot|expos[eé]|immobilie|treffer|wohnungsvorschlag/i.test(subject)
        ? 'offer'
        : 'other';
  return { org: key ? senders[key] : 'other', kind: kind };
}

function startRostock() {
  const props = PropertiesService.getScriptProperties();
  if (
    !/^https:\/\/[a-z0-9.-]+\.workers\.dev\/mail$/i.test(props.getProperty('MAIL_URL') || '') ||
    (props.getProperty('MAIL_SECRET') || '').length < 32
  )
    throw Error('Проверьте MAIL_URL и MAIL_SECRET');
  if (!props.getProperty('SINCE')) props.setProperty('SINCE', String(Math.floor(Date.now() / 1000)));
  if (!ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'checkRostock'))
    ScriptApp.newTrigger('checkRostock').timeBased().everyMinutes(1).create();
}

function checkRostock() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const p = PropertiesService.getScriptProperties();
    const url = p.getProperty('MAIL_URL');
    if (
      (p.getProperty('MAIL_SECRET') || '').length < 32 ||
      !/^https:\/\/[a-z0-9.-]+\.workers\.dev\/mail$/i.test(url || '') ||
      !p.getProperty('SINCE')
    )
      throw Error('Запустите startRostock');
    const since = Number(p.getProperty('SINCE'));
    const until = Math.floor(Date.now() / 1000);
    const ids = JSON.parse(p.getProperty('SENT') || '[]');
    const items = [];
    let pageToken;
    do {
      const params = {
        q: 'label:Rostock -in:sent -in:drafts after:' + since + ' before:' + until,
        maxResults: 100,
      };
      if (pageToken) params.pageToken = pageToken;
      const page = Gmail.Users.Messages.list('me', params);
      items.push(...(page.messages || []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    let sent = 0;
    for (const item of items.reverse()) {
      if (ids.includes(item.id)) continue;
      const headers =
        Gmail.Users.Messages.get('me', item.id, { format: 'metadata', metadataHeaders: ['From', 'Subject'] })
          .payload.headers || [];
      const header = (n) => (headers.find((h) => h.name.toLowerCase() === n) || {}).value || '';
      const data = classify(header('from'), header('subject'));
      data.id = item.id;
      const res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        followRedirects: false,
        headers: { Authorization: 'Bearer ' + p.getProperty('MAIL_SECRET') },
        payload: JSON.stringify(data),
        muteHttpExceptions: true,
      });
      if (res.getResponseCode() !== 200 || res.getContentText() !== 'ok')
        throw Error('Проверьте подключение почты');
      ids.push(item.id);
      p.setProperty('SENT', JSON.stringify(ids.slice(-250)));
      if (++sent === 20) {
        const cursor = Math.floor(
          Number(
            Gmail.Users.Messages.get('me', item.id, { format: 'minimal', fields: 'internalDate' }).internalDate,
          ) / 1000,
        );
        if (cursor) p.setProperty('SINCE', String(Math.max(since, cursor - 1)));
        return;
      }
    }
    p.setProperty('SINCE', String(Math.max(since, until - 900)));
  } finally {
    lock.releaseLock();
  }
}
