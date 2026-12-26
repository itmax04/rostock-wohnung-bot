import { districtOf, priority, jobcenterCheck, loadLimit, rejectReason } from './filters.js';
import { listingKeyboard, loadMatches, saveMatches, toMatch } from './store.js';
import { loadProfile } from './letters.js';
import { sendListing } from './telegram.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MAX_MESSAGES = 5;
const MAX_DETAILS = 6;
const amount = (l) => l.kalt ?? l.warm ?? l.unknownPrice;
const signature = (l) =>
  [
    l.kalt,
    l.warm,
    l.unknownPrice,
    l.nk,
    l.heating,
    l.heatingType,
    l.hotWater,
    l.rooms,
    l.size,
    l.availableFrom,
    l.title,
    l.description?.slice(0, 200),
  ].join('|');

// matches содержит только историю отправок. Очередь и неподтверждённые варианты
// храним отдельно, чтобы не смешивать их с откликами и не рассылать повторно.
export async function scan(env, key, source, state, listings, now, format, limit) {
  limit ??= await loadLimit(env);
  const matches = await loadMatches(env, key);
  const pending = (state.pending ||= {});
  state.possible ||= {};
  state.active ||= {};
  const skips = (state.stats.skips ||= {});
  const count = (reason) => {
    const group = reason.startsWith('стоп-') ? 'текст' : reason;
    skips[group] = (skips[group] || 0) + 1;
  };
  let dirty = false;
  for (const [id, m] of Object.entries(matches)) {
    if (m.foundAt < now - 90 * DAY) {
      delete matches[id];
      dirty = true;
    }
  }
  if (state.limit !== limit) {
    state.limit = limit;
    state.rejected = {};
    state.possible = {};
    state.active = {};
    // При смене порога повторно проверяем следующие выдачи. Историю не сбрасываем.
  }
  const hide = (id) => {
    delete state.active[id];
    delete state.possible[id];
    delete pending[id];
  };
  for (const [id, ts] of Object.entries(state.active)) if (now - ts >= DAY) delete state.active[id];
  for (const [id, m] of Object.entries(state.possible)) {
    if (now - m.seen >= DAY || m.bulletin) delete state.possible[id];
  }
  for (const [id, item] of Object.entries(pending)) {
    if (item.correction || now - item.since > DAY || matches[id]?.status === 'rejected') hide(id);
  }
  for (const [id, item] of Object.entries(state.rejected || {})) {
    if (now >= item.until) delete state.rejected[id];
  }
  state.rejected ||= {};
  for (const l of listings) {
    const id = l.id;
    if (!id || !/^https:\/\//i.test(l.url)) continue;
    const previous = matches[id];
    const sig = signature(l);
    const reason = rejectReason(l, limit);
    if (reason || previous?.status === 'rejected' || state.rejected[id]?.sig === sig) {
      if (reason) count(reason);
      hide(id);
      continue;
    }
    const cached = state.possible[id];
    if (cached?.sig === sig && now < cached.until && !pending[id]) {
      cached.seen = now;
      continue;
    }
    if (
      previous?.verified &&
      previous.sig === sig &&
      state.active[id] &&
      now - previous.checkedAt < HOUR &&
      !pending[id]
    ) {
      state.active[id] = now;
      continue;
    }
    const old = pending[id];
    if (cached?.sig !== sig) delete state.possible[id];
    delete state.active[id];
    pending[id] = { listing: l, since: old?.since ?? now, sig, tries: old?.sig === sig ? old.tries || 0 : 0 };
  }

  const queue = Object.values(pending)
    .map((item) => ({
      ...item,
      rank:
        priority(item.listing, districtOf(item.listing)).rank +
        Math.floor((now - item.since) / 180000) -
        item.tries,
    }))
    .sort((a, b) => b.rank - a.rank || a.since - b.since);
  let sent = 0,
    details = 0,
    attempts = 0,
    profile;
  for (const item of queue) {
    if (attempts >= MAX_MESSAGES) break;
    let l = item.listing;
    const id = l.id;
    const old = matches[id];
    if (source.enrich) {
      if (now < state.detailsPaused || details >= (source.maxDetails || MAX_DETAILS)) continue;
      details++;
      try {
        l = await source.enrich(l);
      } catch {
        l = { ...l, retryDetails: true };
      }
      if (l.blocked) state.detailsPaused = now + HOUR;
    }
    const jc = jobcenterCheck(l, limit);
    if (!jc.verified) {
      if (jc.rejected) {
        count(jc.text);
        state.rejected[id] = { sig: item.sig, until: now + (key === 'kleinanzeigen' ? 6 : 1) * HOUR };
        hide(id);
      } else {
        state.possible[id] = {
          id,
          sig: item.sig,
          seen: now,
          until: now + (l.retryDetails ? 15 * 60000 : HOUR),
          title: l.title.slice(0, 120),
          url: l.url,
          source: l.source,
          bulletin: l.bulletin,
          rooms: l.rooms,
          size: l.size,
          kalt: l.kalt,
          warm: l.warm,
          unknownPrice: l.unknownPrice,
          reason: jc.text,
          rank: priority(l, districtOf(l)).rank,
        };
        if (!l.retryDetails || ++pending[id].tries >= 3) delete pending[id];
      }
      continue;
    }

    const district = districtOf(l);
    const m = toMatch(l, district, priority(l, district), jc, item.since);
    if (old)
      Object.assign(m, {
        events: old.events,
        status: old.status,
        foundAt: old.foundAt,
        markedAt: old.markedAt,
        msgId: old.msgId,
        sentAt: old.sentAt,
      });
    m.listPrice = amount(item.listing);
    m.sig = item.sig;
    m.checkedAt = now;
    const cheaper =
      old && old.status === 'new' && m.listPrice != null && m.listPrice < (old.listPrice ?? amount(old));
    if (!old || old.invalidSig || cheaper) {
      if (profile === undefined) profile = await loadProfile(env);
      const keyboard = listingKeyboard(id, l.url, m.status, profile, m, Boolean(env.AI));
      const text = (cheaper ? '📉 Цена снизилась\n' : '') + format(l, district, limit);
      attempts++;
      try {
        const result = await sendListing(env, text, null, keyboard);
        m.msgId = result.result.message_id;
        m.sentAt = Date.now();
        sent++;
      } catch (e) {
        pending[id].tries++;
        if (/429|too many requests/i.test(e.message)) break;
        continue;
      }
    }
    matches[id] = m;
    dirty = true;
    state.active[id] = now;
    delete state.possible[id];
    delete pending[id];
  }
  if (dirty) await saveMatches(env, key, matches);
  state.stats.sent += sent;
  return { key, total: listings.length, sent, pending: Object.keys(pending).length };
}
