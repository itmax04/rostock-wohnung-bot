import { SEARCH } from './config.js';
import { loadLimit, euros, jobcenterCheck } from './filters.js';
import { phone, templates, week, explain } from './assist.js';
// Команды и кнопки Telegram (webhook).

import { SOURCES } from './sources.js';
import {
  STATUSES,
  loadMatches,
  saveMatches,
  loadAllMatches,
  sourceKeyOf,
  applyStatus,
  listingKeyboard,
} from './store.js';
import { loadProfile, saveProfile, parseProfile, buildLetter } from './letters.js';
import { call, sendText, answerCallback, editButtons, escapeHtml } from './telegram.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NO_REPLY_DAYS = 3;
const MESSAGE_LIMIT = 3800; // у Telegram лимит 4096 символов

const COMMANDS = [
  { command: 'possible', description: 'Варианты, где нужно уточнить условия' },
  { command: 'limit', description: 'Посмотреть или изменить порог Bruttokalt' },
  { command: 'call', description: 'Звонок арендодателю на немецком A2' },
  { command: 'texts', description: 'Шаблоны, документы и проверка заявки' },
  { command: 'week', description: 'Скорость и результаты за неделю' },
  { command: 'all', description: 'Все актуальные подходящие квартиры' },
  { command: 'stats', description: 'Статистика: отклики, ответы, просмотры' },
  { command: 'profile', description: 'Подпись для писем: имя, возраст, телефон' },
  { command: 'help', description: 'Что умеет бот' },
];

const ALIASES = {
  possible: ['/possible'],
  limit: ['/limit'],
  call: ['/call'],
  texts: ['/texts'],
  week: ['/week'],
  all: ['/all', 'все', '/все', 'всё', 'список'],
  stats: ['/stats', 'стат', '/стат', 'статистика'],
  profile: ['/profile', 'профиль', '/профиль'],
  help: ['/help', '/start', 'помощь', 'help'],
};

function commandOf(text) {
  const t = (text || '')
    .trim()
    .toLowerCase()
    .split(/[\s@;]/)[0];
  return Object.keys(ALIASES).find((cmd) => ALIASES[cmd].includes(t)) || null;
}

function berlinTime(ts) {
  return ts
    ? new Date(ts).toLocaleString('de-DE', {
        timeZone: 'Europe/Berlin',
        dateStyle: 'short',
        timeStyle: 'short',
      })
    : '—';
}

async function loadStates(env) {
  const states = {};
  for (const key of Object.keys(SOURCES)) states[key] = (await env.STATE.get(`state:${key}`, 'json')) || {};
  return states;
}

function isActive(match, states) {
  const seen = states[match.sourceKey]?.active?.[match.id];
  return Boolean(match.verified && !match.invalidSig && seen && Date.now() - seen < DAY);
}

function stars(score) {
  return score === 2 ? '⭐⭐' : score === 1 ? '⭐' : '▫️';
}

function factsOf(m) {
  return [
    m.rooms != null ? `${String(m.rooms).replace('.', ',')} Zi` : null,
    m.size != null ? `${String(m.size).replace('.', ',')} m²` : null,
    m.kalt != null
      ? `${m.kalt} € kalt`
      : m.warm != null
        ? `${m.warm} € gesamt`
        : m.unknownPrice
          ? m.unknownPrice + ' € (?)'
          : m.title,
  ]
    .filter(Boolean)
    .join(' · ');
}

function matchLine(m) {
  return (
    `${stars(m.score)} ${STATUSES[m.status]?.icon || '🆕'} ${m.jcIcon || ''} <b>${escapeHtml(factsOf(m))}</b>` +
    ` — ${escapeHtml(m.district || m.address || 'район?')}\n` +
    `    <a href="${escapeHtml(m.url)}">${escapeHtml(m.source)}</a> · найдено ${berlinTime(m.foundAt)}`
  );
}

async function sendChunks(env, header, lines) {
  let chunk = header;
  for (const line of lines) {
    if (chunk.length + line.length + 2 > MESSAGE_LIMIT) {
      await sendText(env, chunk);
      chunk = '';
    }
    chunk += (chunk ? '\n\n' : '') + line;
  }
  if (chunk) await sendText(env, chunk);
}

async function commandPossible(env) {
  const [states, limit] = await Promise.all([loadStates(env), loadLimit(env)]);
  const items = Object.values(states)
    .filter((s) => s.limit === limit)
    .flatMap((s) => Object.values(s.possible || {}))
    .filter((m) => Date.now() - m.seen < DAY)
    .sort((a, b) => b.rank - a.rank || b.seen - a.seen);
  if (!items.length) return sendText(env, 'Сейчас нет вариантов на уточнение. Проверенные квартиры — /all.');
  const lines = items.map(
    (m) =>
      '🟡 <a href="' +
      escapeHtml(m.url) +
      '">' +
      escapeHtml(m.source) +
      '</a> · ' +
      escapeHtml(factsOf(m)) +
      (m.bulletin ? '' : '\n' + escapeHtml(m.title)) +
      '\n' +
      escapeHtml(m.reason),
  );
  return sendChunks(
    env,
    '<b>Требуют уточнения · ' + items.length + '</b>\nЗа последние сутки. Условия не подтверждены.',
    lines,
  );
}

async function commandLimit(env, text) {
  const arg = text.trim().split(/\s+/).slice(1).join(' ').toLowerCase();
  const usage = 'Например, <code>/limit 470,50</code> или <code>/limit reset</code> для сброса.';
  if (arg) {
    const limit = arg === 'reset' ? SEARCH.bruttokaltLimit : Number(arg.replace(',', '.'));
    if (arg !== 'reset' && (!/^\d{1,4}([,.]\d{1,2})?$/.test(arg) || limit <= 0))
      return sendText(env, 'Введите положительную сумму в евро без знака валюты. ' + usage);
    await env.STATE.put('search:bruttokalt', JSON.stringify(limit));
  }
  const current = await loadLimit(env);
  return sendText(
    env,
    'Порог Bruttokalt в месяц <b>' +
      euros(current) +
      '</b> (Kaltmiete + NK без отопления). Отопление проверяю отдельно.\n' +
      'Указывайте только порог без отопления. Это настройка поиска, решение принимает Jobcenter.\n' +
      (arg ? 'Списки обновятся при ближайших проверках.\n' : '') +
      usage,
  );
}

async function commandAll(env) {
  const limit = await loadLimit(env);
  const [all, states] = await Promise.all([loadAllMatches(env, Object.keys(SOURCES)), loadStates(env)]);
  const statusOrder = { viewing: 0, replied: 1, contacted: 2, new: 3 };
  const visible = all
    .filter((m) => m.status !== 'rejected' && isActive(m, states) && jobcenterCheck(m, limit).verified)
    .sort(
      (a, b) => b.rank - a.rank || statusOrder[a.status] - statusOrder[b.status] || b.foundAt - a.foundAt,
    );
  const rejected = all.filter((m) => m.status === 'rejected').length;
  const gone = all.filter((m) => m.status !== 'rejected' && !isActive(m, states)).length;

  if (visible.length === 0) {
    await sendText(
      env,
      '🏠 Сейчас подходящих актуальных квартир нет. Пришлю, когда появятся. Варианты на уточнение — /possible.',
    );
    return;
  }
  const footer = [];
  if (gone) footer.push(`${gone} скрыты или уже неактуальны`);
  if (rejected) footer.push(`${rejected} отмечены ❌`);
  const header =
    `🏠 <b>Актуальные квартиры: ${visible.length}</b>\n` +
    '⭐⭐ 2 комнаты + основной район · ⭐ одно из двух · ▫️ остальные\n' +
    '🆕 новая · ✉️ написал · 💬 ответил · 📅 просмотр' +
    (footer.length ? `\n<i>Скрыто: ${footer.join(', ')}</i>` : '');
  await sendChunks(env, header, visible.map(matchLine));
}

/** Итоги за период: найдено, просмотрено вами, написано, ответы, просмотры, без ответа. */
export async function activitySummary(env, since) {
  const all = await loadAllMatches(env, Object.keys(SOURCES));
  const now = Date.now();
  const inPeriod = (ts) => ts != null && ts >= since;
  const count = (event) => all.filter((m) => inPeriod(m.events?.[event])).length;
  const total = (event) => all.filter((m) => m.events?.[event]).length;

  const found = all.filter((m) => inPeriod(m.foundAt));
  const byScore = [2, 1, 0].map((s) => found.filter((m) => m.score === s).length);
  const waiting = all
    .filter(
      (m) =>
        m.status === 'contacted' && m.events?.contacted && now - m.events.contacted > NO_REPLY_DAYS * DAY,
    )
    .sort((a, b) => a.events.contacted - b.events.contacted);
  const contactedTotal = total('contacted');
  const repliedTotal = total('replied');

  const lines = [
    `🔎 Найдено новых: <b>${found.length}</b>` +
      (found.length ? ` (⭐⭐ ${byScore[0]} · ⭐ ${byScore[1]} · ▫️ ${byScore[2]})` : ''),
    `👀 Просмотрено вами: <b>${count('seen')}</b>`,
    `✉️ Отправлено откликов: <b>${count('contacted')}</b> (всего: ${contactedTotal})`,
    `💬 Ответили: <b>${count('replied')}</b> (всего: ${repliedTotal}` +
      (contactedTotal ? `, ${Math.round((100 * repliedTotal) / contactedTotal)}% откликов` : '') +
      ')',
    `📅 Просмотров согласовано: <b>${count('viewing')}</b> (всего: ${total('viewing')})`,
    `❌ Не подходит: ${count('rejected')}`,
    `⏳ Без ответа больше ${NO_REPLY_DAYS} дней: <b>${waiting.length}</b>` +
      (waiting.length ? ' — стоит написать повторно или позвонить:' : ''),
  ];
  for (const m of waiting.slice(0, 5)) {
    const days = Math.floor((now - m.events.contacted) / DAY);
    lines.push(
      `    • <a href="${escapeHtml(m.url)}">${escapeHtml(factsOf(m))} — ${escapeHtml(m.district || '')}</a>, ${days} дн.`,
    );
  }
  if (waiting.length > 5) lines.push(`    … и ещё ${waiting.length - 5}`);
  return lines.join('\n');
}

async function commandStats(env) {
  const states = await loadStates(env);
  const lines = [
    '📊 <b>Статистика за последние 24 часа</b>',
    await activitySummary(env, Date.now() - DAY),
    '',
    '<b>Источники</b>',
  ];
  for (const [key, source] of Object.entries(SOURCES)) {
    const s = states[key] || {};
    const ok = s.lastOkAt && Date.now() - s.lastOkAt < 2 * HOUR;
    lines.push(
      `${ok ? '✅' : '❌'} ${source.name}: последняя проверка ${berlinTime(s.lastOkAt)}` +
        (s.lastError ? `\n    ошибка: ${escapeHtml(s.lastError)}` : ''),
    );
  }
  const skips = {};
  for (const state of Object.values(states)) {
    for (const [why, n] of Object.entries(state.stats?.skips || {})) skips[why] = (skips[why] || 0) + n;
  }
  if (Object.keys(skips).length)
    lines.push(
      'Отсев с последнего отчёта, включая повторы: ' +
        escapeHtml(
          Object.entries(skips)
            .map(([why, n]) => why + ' ' + n)
            .join(', '),
        ),
    );
  await sendChunks(env, '', lines);
}

async function commandProfile(env, text) {
  const hasArgs = text.trim().split(/\s+/).length > 1 || text.includes(';');
  if (!hasArgs) {
    const p = await loadProfile(env);
    await sendText(
      env,
      (p
        ? `👤 <b>Подпись сейчас:</b> ${escapeHtml(p.name)}${p.age ? `, ${escapeHtml(p.age)} лет` : ''}${p.phone ? `, ${escapeHtml(p.phone)}` : ', без телефона'}` +
          (p.extra ? `\nДополнительно: ${escapeHtml(p.extra)}` : '') +
          '\n\nЧтобы изменить, отправьте заново:\n'
        : '👤 <b>Подпись для писем ещё не задана.</b> Отправьте одним сообщением:\n') +
        '<code>/profile Имя Фамилия; возраст; телефон; дополнительно</code>\n\n' +
        'Например: <code>/profile Max Mustermann; 25; +49 151 12345678; Ich bin Nichtraucher und habe keine Haustiere</code>\n' +
        '«Дополнительно» — по желанию, на немецком. Указывайте только правду.',
    );
    return;
  }
  const profile = parseProfile(text);
  if (!profile) {
    await sendText(
      env,
      '⚠️ Не понял. Формат: <code>/profile Имя Фамилия; возраст; телефон</code> (возраст и телефон — по желанию)',
    );
    return;
  }
  await saveProfile(env, profile);
  await sendText(
    env,
    `✅ Подпись сохранена: ${escapeHtml(profile.name)}${profile.phone ? `, ${escapeHtml(profile.phone)}` : ''}. Теперь письма будут подписаны.`,
  );
}

async function commandHelp(env) {
  await sendText(
    env,
    '🤖 <b>Rostock Wohnung Bot</b>\n' +
      `Круглосуточно проверяю ${Object.values(SOURCES)
        .map((x) => x.name)
        .join(', ')} ` +
      'и присылаю только проверенные по расходам варианты на 1–2 комнаты. В приоритете 2 комнаты, 30–55 м² и въезд до весны. Решение принимает Jobcenter.\n\n' +
      '<b>Команды</b>\n' +
      '/all — все актуальные квартиры («все»)\n' +
      '/possible — предложения с неполными данными за сутки\n' +
      '/limit — порог Bruttokalt без отопления и его изменение\n' +
      '/stats — статистика за сутки и работа источников («стат»)\n' +
      '/profile — подпись для писем: имя, возраст, телефон\n' +
      '/week — результаты по источникам\n/call — звонок A2\n/texts — документы и шаблоны\n/help — эта подсказка\n\n' +
      '<b>Кнопки под квартирой</b>\n' +
      '⚡ Скопировать отклик — вставьте его на сайте, проверьте и отправьте сами.\n✍️ Письмо — готовое письмо на немецком: нажмите на текст, чтобы скопировать, затем «🔗 Открыть» и вставьте в форму\n' +
      '✉️ Написал → 💬 Ответил → 📅 Просмотр, ❌ Не подходит — отмечайте прогресс. Повторное нажатие отменяет отметку.\n\n' +
      'Каждый вечер в 21:00 — итоги дня и напоминание, кто не ответил больше 3 дней.',
  );
}

async function sendLetter(env, match, sourceKey, matches) {
  const profile = await loadProfile(env);
  const letter = buildLetter(match, profile);
  const header = `✍️ <b>Письмо: ${escapeHtml(factsOf(match))} — ${escapeHtml(match.district || match.address || '')}</b>`;
  const warn = letter.missingProfile
    ? '\n⚠️ Подпись не задана — замените [Ihr Name] и [Telefon] или задайте один раз: /profile\n'
    : '';
  await sendText(
    env,
    `${header}${warn}\nНажмите на текст ниже — он скопируется:\n<pre>${escapeHtml(letter.de)}</pre>\n` +
      `<blockquote expandable>🇷🇺 Перевод:\n${escapeHtml(letter.ru)}</blockquote>`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔗 Открыть объявление', url: match.url }],
          [{ text: '✉️ Отправил', callback_data: `st:contacted:${match.id}` }],
        ],
      },
    },
  );
  match.events = match.events || {};
  if (!match.events.seen) {
    match.events.seen = Date.now();
    await saveMatches(env, sourceKey, matches);
  }
}

async function handleCallback(env, query) {
  const [prefix, ...rest] = (query.data || '').split(':');
  const status = prefix === 'st' ? rest.shift() : null;
  const listingId = rest.join(':');
  const sourceKey = sourceKeyOf(listingId);
  if (
    !['st', 'lt', 'a2', 'ai'].includes(prefix) ||
    (prefix === 'st' && !Object.hasOwn(STATUSES, status)) ||
    !sourceKey
  ) {
    await answerCallback(env, query.id, 'Неизвестная кнопка');
    return;
  }
  const matches = await loadMatches(env, sourceKey);
  const match = matches[listingId];
  if (!match || match.invalidSig) {
    await answerCallback(env, query.id, 'Эта квартира уже удалена из памяти бота');
    return;
  }

  if (prefix === 'ai') {
    await answerCallback(env, query.id, 'Анализирую…').catch(() => {});
    return explain(env, match);
  }
  if (prefix === 'a2') {
    await answerCallback(env, query.id, 'Звонок A2').catch(() => {});
    return sendText(env, escapeHtml(match.address || match.title) + '\n' + phone);
  }
  if (prefix === 'lt') {
    await answerCallback(env, query.id, 'Готовлю письмо…').catch(() => {});
    await sendLetter(env, match, sourceKey, matches);
    return;
  }

  const newStatus = applyStatus(match, status, Date.now());
  if (status === 'contacted') match.markedAt = newStatus === status ? Date.now() : null;
  await saveMatches(env, sourceKey, matches);
  await answerCallback(env, query.id, `Статус: ${STATUSES[newStatus].label}`).catch(() => {});

  // Обновляем кнопки под сообщением о квартире (даже если нажали «Отправил» под письмом).
  const keyboard = listingKeyboard(
    listingId,
    match.url,
    newStatus,
    await loadProfile(env),
    match,
    Boolean(env.AI),
  );
  const chatId = query.message?.chat?.id;
  const pressedOnListing = query.message && (!match.msgId || query.message.message_id === match.msgId);
  if (pressedOnListing) await editButtons(env, chatId, query.message.message_id, keyboard).catch(() => {});
  if (match.msgId && query.message?.message_id !== match.msgId) {
    await editButtons(env, env.TELEGRAM_CHAT_ID, match.msgId, keyboard).catch(() => {});
  }
}

/** Обработка одного обновления от Telegram. Отвечаем только владельцу бота. */
export async function handleUpdate(env, update) {
  const chatId = String(update.message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? '');
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) return;

  if (update.callback_query) return handleCallback(env, update.callback_query);

  const text = update.message?.text || '';
  const cmd = commandOf(text);
  if (cmd === 'possible') return commandPossible(env);
  if (cmd === 'limit') return commandLimit(env, text);
  if (cmd === 'call') return sendText(env, phone);
  if (cmd === 'texts') return sendText(env, templates);
  if (cmd === 'week') return week(env);
  if (cmd === 'all') return commandAll(env);
  if (cmd === 'stats') return commandStats(env);
  if (cmd === 'profile') return commandProfile(env, text);
  if (cmd === 'help') return commandHelp(env);
  if (text) return sendText(env, 'Не понял команду. Напишите /help');
}

/** Подключить webhook и меню команд. Вызывается через /setup. */
export async function setupTelegram(env, origin) {
  const webhook = await call(
    env,
    'setWebhook',
    {
      url: `${origin}/telegram`,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    },
    { withChat: false },
  );
  const commands = await call(env, 'setMyCommands', { commands: COMMANDS }, { withChat: false });
  return { webhook: webhook.ok, commands: commands.ok };
}

// Обновляем только меню при смене команд, сохраняя webhook и входящую очередь.
export async function syncCommands(env) {
  const version = JSON.stringify(COMMANDS);
  if ((await env.STATE.get('menu:commands')) === version) return;
  await call(env, 'setMyCommands', { commands: COMMANDS }, { withChat: false });
  const { result } = await call(env, 'getMyCommands', {}, { withChat: false });
  if (!COMMANDS.every((c) => result?.some((r) => r.command === c.command && r.description === c.description)))
    throw Error('Меню Telegram не подтверждено');
  await env.STATE.put('menu:commands', version);
  console.log('Telegram menu verified', COMMANDS.length);
}
