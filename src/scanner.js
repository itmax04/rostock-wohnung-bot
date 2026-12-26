import { districtOf, rejectReason, priority, jobcenterCheck } from './filters.js';
import { listingKeyboard, loadMatches, saveMatches, toMatch } from './store.js';
import { loadProfile } from './letters.js';
import { call, sendListing, escapeHtml } from './telegram.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MAX_MESSAGES = 5;
const MAX_DETAILS = 6;
const amount = (l) => l.kalt ?? l.warm ?? l.unknownPrice;
const signature = (l) => [l.kalt, l.warm, l.unknownPrice, l.nk, l.title].join('|');

// Сохраняем очередь, даже если объявление уже ушло со страницы выдачи.
export async function scan(env, key, source, state, listings, now, format, correctionsOnly = false) {
  const matches = await loadMatches(env, key);
  const pending = (state.pending ||= {});
  const stats = state.stats;
  const skips = (stats.skips ||= {});
  const count = (reason) => {
    const group = reason.startsWith('стоп-') ? 'текст' : reason;
    skips[group] = (skips[group] || 0) + 1;
  };
  const last = state.active || {};
  const active = (state.active = {});
  for (const [id, ts] of Object.entries(last)) {
    if (correctionsOnly || (now - ts < DAY && !matches[id]?.bulletin)) active[id] = ts;
  }
  state.rejected = Object.fromEntries(Object.entries(state.rejected || {}).filter(([, v]) => v.until > now));
  let dirty = false;
  for (const [id, m] of Object.entries(matches)) {
    if (m.foundAt < now - 90 * DAY) {
      delete matches[id];
      dirty = true;
    }
  }
  for (const l of listings) {
    const id = l.id;
    if (!id || !/^https:\/\//i.test(l.url)) continue;
    if (pending[id]?.correction) continue;
    const previous = matches[id];
    const sig = signature(l);
    const reason = rejectReason(l);
    if (reason || state.rejected[id]?.sig === sig) {
      if (reason) count(reason);
      delete pending[id];
      delete active[id];
      continue;
    }
    active[id] = now;
    const cheaper = amount(l) != null && previous && amount(l) < (previous.listPrice ?? amount(previous));
    const reopened = l.bulletin && !last[id];
    if (
      previous &&
      !previous.invalidSig &&
      !previous.retryDetails &&
      !reopened &&
      (!cheaper || previous.status !== 'new')
    ) {
      delete pending[id];
      continue;
    }
    if (previous?.status === 'rejected') {
      delete pending[id];
      continue;
    }
    const old = pending[id];
    pending[id] = { listing: l, since: old?.since ?? now, sig, cheaper, tries: old?.tries || 0 };
  }

  const queue = Object.values(pending)
    .map((item) => {
      const l = item.listing;
      return {
        ...item,
        rank: item.correction
          ? 1000
          : priority(l, districtOf(l)).score +
            (l.rooms >= 1 && l.rooms < 3 ? 3 : 0) +
            Math.floor((now - item.since) / 600000) -
            item.tries,
      };
    })
    .sort((a, b) => b.rank - a.rank || a.since - b.since);
  let sent = 0,
    details = 0,
    attempts = 0,
    profile;
  for (const item of queue) {
    if (correctionsOnly && !item.correction) continue;
    let l = item.listing;
    const id = l.id;
    const old = matches[id];
    if ((now - item.since > DAY && !old?.retryDetails) || old?.status === 'rejected') {
      delete pending[id];
      continue;
    }
    if (attempts >= MAX_MESSAGES) break;
    if (!item.correction && source.enrich) {
      if (now < state.detailsPaused || details >= (source.maxDetails || MAX_DETAILS)) {
        if (old?.retryDetails) continue;
        l = { ...l, retryDetails: true };
      } else {
        details++;
        try {
          l = await source.enrich(l);
        } catch {
          l = { ...l, retryDetails: true };
        }
      }
    }
    if (l.blocked) state.detailsPaused = now + HOUR;
    const update = old?.retryDetails && old.msgId;
    const reject = item.correction || rejectReason(l);
    if (!item.correction && l.retryDetails && update && item.tries < 3) {
      pending[id].tries++;
      continue;
    }
    if (reject) {
      if (!item.correction) count(reject);
      if (update) {
        pending[id].correction = reject;
        attempts++;
        try {
          await call(env, 'editMessageText', {
            message_id: old.msgId,
            text:
              '⚠️ После проверки: ' +
              escapeHtml(reject) +
              '\n<a href="' +
              escapeHtml(l.url) +
              '">Проверить объявление</a>',
          });
        } catch (e) {
          if (!/message (?:is not modified|to edit not found)/i.test(e.message)) {
            pending[id].tries++;
            if (/429|too many requests/i.test(e.message)) break;
            continue;
          }
        }
        old.retryDetails = false;
        old.invalidSig = item.sig;
        dirty = true;
      }
      state.rejected[id] = { sig: item.sig, until: now + (key === 'kleinanzeigen' ? 6 : 1) * HOUR };
      delete pending[id];
      delete active[id];
      continue;
    }
    const district = districtOf(l);
    const m = toMatch(l, district, priority(l, district), jobcenterCheck(l), item.since);
    if (old && !l.bulletin)
      Object.assign(m, { events: old.events, status: old.status, foundAt: old.foundAt, markedAt: old.markedAt });
    m.listPrice = amount(item.listing);
    m.retryDetails = Boolean(l.retryDetails && item.tries < 3);
    if (profile === undefined) profile = await loadProfile(env);
    const reply_markup = listingKeyboard(id, l.url, m.status, profile, m, Boolean(env.AI));
    const text = (item.cheaper ? '📉 Цена снизилась\n' : '') + format(l, district);
    attempts++;
    try {
      if (update) {
        m.msgId = old.msgId;
        m.sentAt = old.sentAt;
        await call(env, 'editMessageText', {
          message_id: m.msgId,
          text,
          reply_markup,
          link_preview_options: { is_disabled: true },
        });
      } else {
        // Отправка текстом не ждёт загрузки картинки. Можно уточнить цену в том же сообщении.
        const quiet = l.rooms != null && (l.rooms < 1 || l.rooms >= 3);
        const result = await sendListing(env, text, null, reply_markup, quiet);
        m.msgId = result.result.message_id;
        m.sentAt = Date.now();
        sent++;
      }
    } catch (e) {
      pending[id].tries++;
      if (update && /message (?:is not modified|to edit not found)/i.test(e.message)) {
        old.retryDetails = false;
        dirty = true;
        delete pending[id];
      }
      if (/429|too many requests/i.test(e.message)) break;
      continue;
    }
    matches[id] = m;
    active[id] = now;
    dirty = true;
    if (m.retryDetails) pending[id].tries++;
    else delete pending[id];
  }
  if (dirty) await saveMatches(env, key, matches);
  stats.sent += sent;
  return { key, total: listings.length, sent, pending: Object.keys(pending).length };
}
