import { week } from './assist.js';
import { receiveMail } from './mail.js';
import { scan } from './scanner.js';
import { SOURCES } from './sources.js';
import { loadLimit, euros, jobcenterCheck, heatingCheck, scamSignals, priority } from './filters.js';
import { sendText, sendListing, escapeHtml } from './telegram.js';
import { loadMatches, saveMatches, listingKeyboard } from './store.js';
import { syncCommands, handleUpdate, setupTelegram, activitySummary } from './commands.js';
import { ZERO_RESULTS_ALERT_HOURS, DAILY_REPORT_HOUR } from './config.js';

// Лёгкие сайты (WIRO, Neue Rostocker, FIDES) проверяются в одном запуске друг за другом.
export const CRON_TO_SOURCES = {
  '*/2 * * * *': ['immoscout'],
  '1-59/3 * * * *': ['kleinanzeigen'],
  '3-59/5 * * * *': ['wiro', 'fides', 'neuerostocker', 'union', 'sued', 'warnow', 'mowo'],
};
const HOURLY_SOURCES = new Set(['neuerostocker']);
const HOUR = 3600 * 1000;

function emptyState() {
  return {
    initialized: false,
    failCount: 0,
    errorAlerted: false,
    lastError: null,
    lastOkAt: null,
    zeroSince: null,
    zeroAlerted: false,
    active: {}, // подходящие объявления, которые источник показывает прямо сейчас
    rejected: {}, // причины отказа по деталям, с подписью объявления и сроком действия
    stats: { runs: 0, errors: 0, sent: 0, since: Date.now() },
  };
}

async function loadState(env, key) {
  const raw = await env.STATE.get(`state:${key}`, 'json');
  const state = { ...emptyState(), ...(raw || {}) };
  delete state.seen; // устаревшее поле прошлой версии
  return state;
}

function saveState(env, key, state) {
  return env.STATE.put(`state:${key}`, JSON.stringify(state));
}

function berlinHourMinute(date = new Date()) {
  const parts = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parseInt(parts.find((p) => p.type === t).value, 10);
  return { hour: get('hour'), minute: get('minute') };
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

export function formatListing(listing, district, limit) {
  if (listing.bulletin) return '🔔 <b>' + escapeHtml(listing.source) + '</b>\n' + escapeHtml(listing.title);

  const jc = jobcenterCheck(listing, limit);
  const scam = scamSignals(listing);
  const facts = [
    listing.rooms != null ? `${String(listing.rooms).replace('.', ',')} Zi.` : null,
    listing.size != null ? `${String(listing.size).replace('.', ',')} m²` : null,
    listing.kalt != null
      ? `${listing.kalt} € kalt`
      : listing.warm != null
        ? `${listing.warm} € gesamt`
        : null,
  ].filter(Boolean);

  const lines = [
    escapeHtml(priority(listing, district).label).replace('&lt;b&gt;', '<b>').replace('&lt;/b&gt;', '</b>'),
    '🔎 ' +
      escapeHtml(listing.source) +
      (listing.publishedLabel ? ' · ' + escapeHtml(listing.publishedLabel) : ''),
    `${jc.icon} <b>${escapeHtml(facts.join(' · ') || listing.title)}</b>`,
    escapeHtml(listing.title.slice(0, 150)),
    jc.verified ? '✅ Проходит фильтр расходов. Решение принимает Jobcenter.' : '',
    `📍 ${escapeHtml(listing.address || 'адрес не указан')}`,
    `💶 ${escapeHtml(jc.text)}`,
  ];
  const heat = heatingCheck(listing);
  if (heat) lines.push(`${heat.icon} ${escapeHtml(heat.text)}`);
  if (jc.verified) lines.push('🧾 Всего с отоплением ' + euros(listing.kalt + listing.nk + listing.heating));
  const building = [listing.yearBuilt ? `Baujahr ${listing.yearBuilt}` : null, listing.heatingType].filter(
    Boolean,
  );
  if (building.length) lines.push(`🏗 ${escapeHtml(building.join(' · '))}`);
  if (listing.deposit) lines.push(`🔑 Kaution/Anteile: ${escapeHtml(listing.deposit)} (уточните условия)`);
  if (listing.availableFrom) lines.push(`📅 свободна с ${escapeHtml(listing.availableFrom)}`);

  if (listing.extra) lines.push(`ℹ️ ${escapeHtml(listing.extra)}`);
  for (const s of scam) lines.push(`⚠️ <b>Осторожно:</b> ${escapeHtml(s)}`);
  lines.push(`🔗 <a href="${escapeHtml(listing.url)}">Открыть на ${escapeHtml(listing.source)}</a>`);
  return lines.filter(Boolean).join('\n');
}

export async function runSource(env, key, page = 1) {
  const source = SOURCES[key];
  const state = await loadState(env, key);
  const now = Date.now();
  if (now < state.nextTry) return { key, paused: true };
  const limit = await loadLimit(env);
  state.stats.runs += 1;

  let listings;
  try {
    listings = await source.fetch(page, limit);
  } catch (e) {
    state.failCount += 1;
    state.stats.errors += 1;
    state.nextTry =
      now +
      (/403|429/.test(e.message) ? HOUR : Math.min(HOUR, 120000 * 2 ** Math.min(state.failCount - 1, 5)));
    state.lastError = /^HTTP \d+/.test(String(e.message))
      ? String(e.message).slice(0, 80)
      : 'Источник недоступен или изменил формат';
    // Одна ошибка бывает случайно, сообщаем со второй подряд.
    if (state.failCount >= 2 && !state.errorAlerted) {
      await sendText(
        env,
        `⚠️ <b>${source.name}: сбой проверки</b>\n${escapeHtml(state.lastError)}\n` +
          'Остальные источники работают. Бот продолжает пробовать по расписанию.',
      ).catch(() => {});
      state.errorAlerted = true;
    }
    await saveState(env, key, state);
    return { key, error: state.lastError };
  }

  if (state.errorAlerted) {
    await sendText(env, `✅ <b>${source.name} снова работает.</b>`).catch(() => {});
  }
  state.nextTry = 0;
  state.failCount = 0;
  state.errorAlerted = false;
  state.lastError = null;
  state.lastOkAt = now;

  // Подозрительная тишина: источник отвечает, но долго без единого объявления.
  if (!listings.length && source.alertOnZero && page === 1) {
    state.zeroSince = state.zeroSince || now;
    if (!state.zeroAlerted && now - state.zeroSince > ZERO_RESULTS_ALERT_HOURS * HOUR) {
      await sendText(
        env,
        `⚠️ <b>${source.name}: уже ${ZERO_RESULTS_ALERT_HOURS} ч ни одного объявления.</b>\n` +
          'Возможно, сайт изменился или блокирует запросы. Стоит проверить.',
      ).catch(() => {});
      state.zeroAlerted = true;
    }
  } else if (listings.length > 0) {
    if (state.zeroAlerted)
      await sendText(env, `✅ <b>${source.name}: объявления снова приходят.</b>`).catch(() => {});
    state.zeroSince = null;
    state.zeroAlerted = false;
  }

  const result = await scan(env, key, source, state, listings, now, formatListing, limit);
  await saveState(env, key, state);
  return result;
}

/**
 * Разово: заново прислать актуальные квартиры (проходящие текущий порог) с новыми кнопками.
 * Нужно после обновления кнопок, чтобы у старых сообщений появилось «✍️ Письмо».
 */
async function resendActive(env) {
  const limit = await loadLimit(env);
  let sent = 0;
  await sendText(
    env,
    '🔄 <b>Обновил кнопки.</b> Присылаю актуальные квартиры заново — теперь с кнопкой «✍️ Письмо».',
  );
  for (const key of Object.keys(SOURCES)) {
    const state = await loadState(env, key);
    const matches = await loadMatches(env, key);
    const list = Object.values(matches)
      .filter(
        (m) =>
          m.status !== 'rejected' && state.active?.[m.id] && m.verified && jobcenterCheck(m, limit).verified,
      )
      .sort((a, b) => b.score - a.score);
    for (const m of list) {
      const listing = { ...m, title: m.title, description: '', image: null };
      const res = await sendListing(
        env,
        formatListing(listing, m.district, limit),
        null,
        listingKeyboard(m.id, m.url, m.status, null, m),
      );
      m.msgId = res?.result?.message_id ?? m.msgId;
      sent += 1;
    }
    if (list.length) await saveMatches(env, key, matches);
  }
  return { resent: sent };
}

async function dailyReport(env) {
  const lines = [
    '📊 <b>Итоги дня</b>',
    await activitySummary(env, Date.now() - 24 * HOUR),
    '',
    '<b>Работа бота</b>',
  ];
  let allOk = true;
  for (const key of Object.keys(SOURCES)) {
    const state = await loadState(env, key);
    const ok = state.lastOkAt && Date.now() - state.lastOkAt < 2 * HOUR;
    // Известная блокировка с облака — не считаем это поломкой бота.
    const knownBlock = !ok && HOURLY_SOURCES.has(key) && String(state.lastError).includes('403');
    if (knownBlock) {
      lines.push(`⛔ <b>${SOURCES[key].name}</b>: сайт не пускает облачные серверы, пробую раз в час.`);
      state.stats = { runs: 0, errors: 0, sent: 0, since: Date.now() };
      await saveState(env, key, state);
      continue;
    }
    allOk = allOk && ok;
    lines.push(
      `${ok ? '✅' : '❌'} <b>${SOURCES[key].name}</b>: проверок ${state.stats.runs}, ` +
        `ошибок ${state.stats.errors}, прислано ${state.stats.sent}. ` +
        `Последняя успешная: ${berlinTime(state.lastOkAt)}`,
    );
    state.stats = { runs: 0, errors: 0, sent: 0, since: Date.now() };
    await saveState(env, key, state);
  }
  lines.push(allOk ? 'Всё работает, бот продолжает следить 24/7.' : '⚠️ Есть проблемы, см. выше.');
  await sendText(env, lines.join('\n'));
}

export default {
  async scheduled(event, env) {
    const keys = CRON_TO_SOURCES[event.cron] || [];
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    for (const key of keys) {
      if (HOURLY_SOURCES.has(key) && minute !== 3) continue;
      const slot = { union: 3, sued: 8, warnow: 13, mowo: 18 }[key];
      if (slot && minute % 20 !== slot) continue;
      try {
        await runSource(env, key);
        if ((key === 'immoscout' && minute === 12) || (key === 'kleinanzeigen' && minute === 25)) {
          await runSource(env, key, 2);
        }
      } catch (e) {
        console.error('source run failed', key, e);
      }
    }

    // Отчёт отправляет запуск ImmoScout24 в начале нужного часа.
    if (keys.includes('immoscout')) {
      if (env.TELEGRAM_TOKEN) await syncCommands(env).catch(() => console.error('Telegram menu sync failed'));
      const { hour, minute } = berlinHourMinute(new Date(event.scheduledTime));
      if (hour === DAILY_REPORT_HOUR && minute === 0) {
        await dailyReport(env);
        if (new Date(event.scheduledTime).getUTCDay() === 0) await week(env);
      }
    }
  },

  // /telegram — webhook для команд и кнопок (проверяется секрет, который знает только Telegram).
  // /setup?key=<RUN_KEY> — один раз подключить webhook и меню команд.
  // /run?key=<RUN_KEY>&source=<источник>|report — ручной запуск для проверки.
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/mail' && request.method === 'POST') return receiveMail(request, env);
    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (
        !env.WEBHOOK_SECRET ||
        request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET
      ) {
        return new Response('forbidden', { status: 403 });
      }
      try {
        await handleUpdate(env, await request.json());
      } catch (e) {
        console.error('telegram update failed', e);
      }
      // Всегда 200, иначе Telegram будет повторять то же обновление.
      return new Response('ok');
    }

    const authorized = env.RUN_KEY && url.searchParams.get('key') === env.RUN_KEY;
    if (url.pathname === '/setup' && authorized) {
      return Response.json(await setupTelegram(env, url.origin));
    }
    if (url.pathname !== '/run' || !authorized) {
      return new Response('Rostock Wohnung Bot', { status: 200 });
    }
    const which = url.searchParams.get('source');
    if (which === 'resend') return Response.json(await resendActive(env));
    if (which === 'report') {
      await dailyReport(env);
      return Response.json({ report: 'sent' });
    }
    const keys = which ? [which] : Object.keys(SOURCES);
    const results = [];
    for (const key of keys) {
      if (!Object.hasOwn(SOURCES, key))
        return Response.json({ error: `unknown source ${key}` }, { status: 400 });
      results.push(await runSource(env, key));
    }
    return Response.json(results);
  },
};
