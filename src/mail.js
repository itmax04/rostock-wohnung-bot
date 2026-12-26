import { sendText, escapeHtml } from './telegram.js';

export const organizations = {
  wiro: 'WIRO',
  tag: 'TAG Wohnen',
  union: 'WG UNION',
  fides: 'FIDES',
  gcp: 'GCP',
  kk: 'K&K',
  buelow: 'Axel Bülow',
  warnow: 'WG WARNOW',
  marienehe: 'WG Marienehe',
  nr: 'Neue Rostocker',
  neptun: 'BG Neptun',
  ls: 'LS-Immobilien',
  brumberg: 'Brumberg',
  sued: 'WG Rostock-Süd',
  heimstaden: 'Heimstaden',
  immofair: 'ImmoFair',
  wgsh: 'WG Schiffahrt-Hafen',
  mowo: 'MoWo',
  bera: 'BERA',
  buechel: 'Büchel',
  immowelt: 'Immowelt',
  scout: 'ImmoScout24',
  ka: 'Kleinanzeigen',
  portal: 'Жилищный портал',
  other: 'Почта с меткой Rostock',
};

const types = {
  visit: '📅 Возможно, приглашение на просмотр',
  offer: '🏠 Возможное предложение',
  renew: '⏳ Проверьте срок заявки',
  other: '📬 Новое письмо',
};

export async function receiveMail(request, env) {
  if (!env.MAIL_SECRET || request.headers.get('Authorization') !== 'Bearer ' + env.MAIL_SECRET)
    return new Response('forbidden', { status: 403 });
  const data = await request.json().catch(() => null);
  if (
    !data ||
    typeof data.id !== 'string' ||
    !/^[a-f0-9]{8,32}$/.test(data.id) ||
    typeof data.org !== 'string' ||
    typeof data.kind !== 'string' ||
    !Object.hasOwn(organizations, data.org) ||
    !Object.hasOwn(types, data.kind)
  )
    return new Response('bad input', { status: 400 });
  const recent = (await env.STATE.get('mail:recent', 'json')) || [];
  if (!recent.includes(data.id)) {
    await sendText(
      env,
      types[data.kind] +
        ' · <b>' +
        escapeHtml(organizations[data.org]) +
        '</b>\nПроверьте отправителя и условия в Gmail.',
      {
        reply_markup: {
          inline_keyboard: [[{ text: 'Открыть Gmail', url: 'https://mail.google.com/mail/#all/' + data.id }]],
        },
      },
    );
    await env.STATE.put('mail:recent', JSON.stringify([data.id, ...recent.slice(0, 499)]));
  }
  return new Response('ok');
}
