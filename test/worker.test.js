import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker, { SearchHub } from '../src/worker.js';
import bot, { CRON_TO_SOURCES, formatListing, runSource } from '../src/index.js';
import { SOURCES, listingCosts } from '../src/sources.js';
import { scan } from '../src/scanner.js';
import { listingKeyboard } from '../src/store.js';
import { handleUpdate } from '../src/commands.js';

const flat = (n) => ({
  id: 'ka:' + n,
  url: 'https://example.org/' + n,
  kalt: 410,
  size: 45,
  nk: 50,
  heating: 60,
  heatingType: 'Fernwärme',
  hotWater: 'central',
  rooms: 2,
  title: 'Wohnung',
  address: '18106 Rostock, Evershagen',
  source: 'Kleinanzeigen',
});
function setup(t) {
  const calls = [],
    data = new Map();
  const env = {
    TELEGRAM_CHAT_ID: '42',
    MAIL_SECRET: 'test-secret',
    WEBHOOK_SECRET: 'test-webhook',
    STATE: {
      async get(k, type) {
        const raw = data.get(k);
        return raw && type === 'json' ? JSON.parse(raw) : raw;
      },
      async put(k, v) {
        data.set(k, v);
      },
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.match(url, /^https:\/\/api.telegram.org\//);
    calls.push({ method: url.split('/').pop(), ...JSON.parse(opts.body) });
    return Response.json({ ok: true, result: { message_id: calls.length } });
  });
  const state = { stats: { sent: 0 } };
  const run = (items, source = {}, time = Date.now()) =>
    scan(env, 'kleinanzeigen', source, state, items, time, formatListing);
  return { env, calls, state, run, data };
}

test('Очередь доставляет остаток после ухода с первой страницы, без дублей', async (t) => {
  const { run, calls, state } = setup(t);
  const items = Array.from({ length: 8 }, (_, n) => flat(n));
  await run(items);
  assert.equal(calls.length, 5);
  assert.equal(Object.keys(state.pending).length, 3);
  await run([]);
  await run(items);
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map((c) => c.reply_markup.inline_keyboard[0][1].url)).size, 8);
});

test('После ошибки ждём exposé, затем одна отправка и сохранение статуса', async (t) => {
  const { run, calls, env } = setup(t);
  await run([flat(1)], {
    enrich() {
      throw Error('unavailable');
    },
  });
  assert.equal(calls.length, 0);
  await run([], { enrich: (l) => ({ ...l, nk: 50 }) });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /460,00/);
  await handleUpdate(env, {
    callback_query: { id: 'c', data: 'st:contacted:ka:1', message: { chat: { id: 42 }, message_id: 1 } },
  });
  await run([flat(1)], {}, Date.now() + 3600001);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1);
  assert.equal((await env.STATE.get('matches:kleinanzeigen', 'json'))['ka:1'].status, 'contacted');
});

test('Отказ после временной ошибки проходит без Telegram', async (t) => {
  const { run, calls, state } = setup(t);
  await run([flat(1)], { enrich: (l) => ({ ...l, retryDetails: true }) });
  await run([flat(1)], { enrich: (l) => ({ ...l, nk: 150 }) });
  assert.equal(calls.length, 0);
  assert.equal(Object.keys(state.active).length, 0);
  assert.deepEqual(state.possible, {});
});
test('Сигнал о числе квартир виден только в возможных до исчезновения', async (t) => {
  const { run, calls, state } = setup(t);
  const items = [{ ...flat(1), bulletin: true }];
  await run(items);
  assert.ok(state.possible['ka:1']);
  await run([]);
  assert.deepEqual(state.possible, {});
  await run(items);
  assert.ok(state.possible['ka:1']);
  assert.equal(calls.length, 0);
});
test('Сниженная цена приходит один раз', async (t) => {
  const { run, calls } = setup(t);
  await run([flat(1)]);
  await run([{ ...flat(1), kalt: 390 }]);
  await run([{ ...flat(1), kalt: 390 }]);
  assert.equal(calls.length, 2);
  assert.match(calls.at(-1).text, /снизилась/);
});
test('Запрет площадки включает паузу', async (t) => {
  const { env } = setup(t);
  const f = t.mock.method(SOURCES.wiro, 'fetch', async () => {
    throw Error('HTTP 403');
  });
  await runSource(env, 'wiro');
  assert.equal((await runSource(env, 'wiro')).paused, true);
  assert.equal(f.mock.calls.length, 1);
});
test('Раздельная и неизвестная цена Kleinanzeigen', () => {
  assert.equal(listingCosts('500 €', 'Wohnung').unknownPrice, 500);
  const l = listingCosts('500 €', 'Kaltmiete 350 € NK: 80 € Heizkosten: 70 € Warmmiete 500 €');
  assert.deepEqual([l.kalt, l.nk, l.heating, l.warm, l.nkIncludesHeating], [350, 80, 70, 500, false]);
});
test('Текст без выдуманной подписи и лимит Telegram', () => {
  for (const name of [null, 'Emma', 'a'.repeat(150)]) {
    const k = listingKeyboard('ka:1', 'https://example.org', 'new', { name });
    const text = k.inline_keyboard[0][0].copy_text.text;
    assert.ok(text.length <= 256 && !/Jobcenter|undefined|null/.test(text));
  }
});
test('Фильтр почты не принимает чужой домен за WIRO', () => {
  const script = readFileSync('mail/Code.gs', 'utf8');
  const f = vm.runInNewContext(script + '\nclassify');
  assert.equal(f('Info <x@wiro.de>', 'Exposé').org, 'wiro');
  assert.equal(f('x@notwiro.de', 'Exposé').org, 'other');
  assert.equal(f('x@offers.wiro.de', 'Besichtigung').kind, 'visit');
});
test('Почта требует отдельного секрета, не пересылает текст и не дублирует', async (t) => {
  const { env, calls } = setup(t);
  const send = (id, token = 'test-secret') =>
    bot.fetch(
      new Request('https://example.org/mail', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ id, kind: 'visit', org: 'wiro', text: 'PRIVATE' }),
      }),
      env,
    );
  assert.equal((await send('abcdef12', 'wrong')).status, 403);
  assert.equal((await send('bad-link')).status, 400);
  await send('abcdef12');
  await send('abcdef12');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE/);
});
test('Закрытые маршруты и чужой Telegram', async (t) => {
  const { env, calls } = setup(t);
  for (const path of ['/internal/cron', '/telegram', '/mail', '/setup', '/run']) {
    assert.equal(
      (await worker.fetch(new Request('https://example.org' + path, { method: 'POST' }), env)).status,
      403,
    );
  }
  await handleUpdate(env, { message: { chat: { id: 43 }, text: '/call' } });
  assert.equal(calls.length, 0);
});
test('Импорт старого KV, два параллельных запроса, продолжение после перезапуска', async (t) => {
  const { env, data, calls } = setup(t);
  data.set('profile', JSON.stringify({ name: 'old' }));
  const store = new Map();
  const ctx = { storage: { get: (k) => store.get(k), put: (k, v) => store.set(k, v) } };
  const hub = new SearchHub(ctx, env);
  const req = (text) =>
    new Request('https://example.org/telegram', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'test-webhook' },
      body: JSON.stringify({ message: { chat: { id: 42 }, text } }),
    });
  await Promise.all([hub.fetch(req('/profile')), hub.fetch(req('/profile Name; 24'))]);
  await new SearchHub(ctx, env).fetch(req('/profile'));
  assert.match(calls[0].text, /old/);
  assert.match(calls[2].text, /Name/);
  assert.equal(JSON.parse(data.get('profile')).name, 'old');
});
test('Единственный отчёт в 21:00 и соответствие расписаний', async (t) => {
  const { env, calls } = setup(t);
  const toml = readFileSync('wrangler.toml', 'utf8');
  for (const cron of Object.keys(CRON_TO_SOURCES)) assert.ok(toml.includes('"' + cron + '"'));
  t.mock.method(SOURCES.immoscout, 'fetch', async () => []);
  for (const minute of [0, 2, 4, 6, 8])
    await bot.scheduled({ cron: '*/2 * * * *', scheduledTime: Date.UTC(2026, 11, 26, 20, minute) }, env);
  assert.equal(calls.filter((c) => c.text.includes('Итоги дня')).length, 1);
});
test('После исправления цены в деталях карточка снова приходит', async (t) => {
  const { run, calls } = setup(t);
  const now = Date.now();
  await run([flat(2)], { enrich: (l) => ({ ...l, retryDetails: true }) }, now);
  await run([flat(2)], { enrich: (l) => ({ ...l, nk: 150 }) }, now + 2000);
  await run([flat(2)], { enrich: (l) => ({ ...l, nk: 50 }) }, now + 7 * 3600000);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /460/);
});
test('Ошибка Telegram при отправке проверенного варианта сохраняет очередь', async (t) => {
  const { run, state, calls } = setup(t);
  globalThis.fetch.mock.mockImplementationOnce(async () =>
    Response.json({ ok: false, description: 'Too Many Requests' }),
  );
  await run([flat(1)]);
  assert.ok(state.pending['ka:1']);
  await run([]);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /460/);
});
test('В Gmail учитывается следующая страница, курсор после успешной отправки', () => {
  const script = readFileSync('mail/Code.gs', 'utf8');
  const props = {
    SINCE: '10',
    MAIL_URL: 'https://bot.example.workers.dev/mail',
    MAIL_SECRET: 'x'.repeat(32),
  };
  const pages = [],
    sent = [];
  const ctx = {
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => props[k],
        setProperty: (k, v) => {
          props[k] = v;
        },
      }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    UrlFetchApp: {
      fetch: (url, opts) => {
        sent.push(JSON.parse(opts.payload).id);
        return { getResponseCode: () => 200, getContentText: () => 'ok' };
      },
    },
    Gmail: {
      Users: {
        Messages: {
          list: (me, params) => {
            pages.push(params.q);
            return params.pageToken
              ? { messages: [{ id: '11111111' }] }
              : { messages: [{ id: '22222222' }], nextPageToken: 'more' };
          },
          get: () => ({ payload: { headers: [] } }),
        },
      },
    },
  };
  vm.runInNewContext(script + '\ncheckRostock()', ctx);
  assert.equal(pages.length, 2);
  assert.match(pages[0], /after:10 /);
  assert.deepEqual(sent, ['11111111', '22222222']);
  assert.ok(Number(props.SINCE) > 10);
});
test('Квартиры за пределами 1–2 комнат исключаются. Актуальные получают звук', async (t) => {
  const { run, calls } = setup(t);
  await run([{ ...flat(1), rooms: 3 }, flat(2)]);
  assert.deepEqual(
    calls.map((c) => c.disable_notification),
    [false],
  );
});
test('При блокировке деталей очередь ждёт без отправки', async (t) => {
  const { run, calls } = setup(t);
  let requests = 0;
  await run([flat(1), flat(2)], {
    enrich: (l) => {
      requests++;
      return { ...l, retryDetails: true, blocked: true };
    },
  });
  assert.equal(requests, 1);
  assert.equal(calls.length, 0);
});
test('Недельный отчёт, подсказки A2 и шаблоны доступны владельцу', async (t) => {
  const { env, calls } = setup(t);
  for (const text of ['/week', '/call', '/texts'])
    await handleUpdate(env, { message: { chat: { id: 42 }, text } });
  assert.match(calls[0].text, /7 дней/);
  assert.match(calls[1].text, /langsamer/);
  assert.match(calls[2].text, /Mietangebot/);
});
test('Почта не сдвигает курсор после ошибки доставки', () => {
  const script = readFileSync('mail/Code.gs', 'utf8');
  const props = {
    SINCE: '10',
    MAIL_URL: 'https://bot.example.workers.dev/mail',
    MAIL_SECRET: 'x'.repeat(32),
  };
  const ctx = {
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => props[k],
        setProperty: (k, v) => {
          props[k] = v;
        },
      }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 503 }) },
    Gmail: {
      Users: {
        Messages: {
          list: () => ({ messages: [{ id: '11111111' }] }),
          get: () => ({ payload: { headers: [] } }),
        },
      },
    },
  };
  assert.throws(() => vm.runInNewContext(script + '\ncheckRostock()', ctx), /подключение/);
  assert.equal(props.SINCE, '10');
});
test('Старая очередь исправлений не рассылает предупреждения и не теряет историю', async (t) => {
  const { run, calls, env, state } = setup(t);
  const old = { ...flat(1), retryDetails: true, foundAt: Date.now(), status: 'contacted', msgId: 9 };
  await env.STATE.put('matches:kleinanzeigen', JSON.stringify({ 'ka:1': old }));
  state.pending = { 'ka:1': { listing: flat(1), since: Date.now(), correction: 'поздний въезд' } };
  await run([]);
  await run([flat(1)]);
  assert.equal(calls.length, 0);
  assert.equal((await env.STATE.get('matches:kleinanzeigen', 'json'))['ka:1'].status, 'contacted');
  assert.equal(state.pending['ka:1'], undefined);
});
test('Детали, отклонённые после сбоя, не оставляют карточку в Telegram', async (t) => {
  const { run, calls } = setup(t);
  await run([flat(1)], {
    enrich: () => {
      throw Error('offline');
    },
  });
  await run([flat(1)], { enrich: (l) => ({ ...l, warm: 720, nk: 70, heating: 240 }) });
  assert.equal(calls.length, 0);
});
test('Список возможных отдельно от /all, настройка только владельцем и сброс', async (t) => {
  const { run, calls, state, env } = setup(t);
  const cmd = async (text, id = 42) => {
    await handleUpdate(env, { message: { chat: { id }, text } });
    return calls.at(-1)?.text;
  };
  await run([{ ...flat(7), heating: null }, flat(8)]);
  await env.STATE.put('state:kleinanzeigen', JSON.stringify(state));
  assert.match(await cmd('/possible'), /example.org\/7/);
  assert.doesNotMatch(calls.at(-1).text, /example.org\/8/);
  assert.match(await cmd('/all'), /example.org\/8/);
  assert.doesNotMatch(calls.at(-1).text, /example.org\/7/);
  await cmd('/limit 300', 43);
  assert.match(await cmd('/limit'), /481,80/);
  assert.match(await cmd('/limit 450,50'), /450,50/);
  await cmd('/limit -20');
  assert.match(await cmd('/limit'), /450,50/);
  assert.doesNotMatch(await cmd('/all'), /example.org\/8/);
  assert.doesNotMatch(await cmd('/possible'), /example.org\/7/);
  assert.match(await cmd('/limit reset'), /481,80/);
});

test('Проверка перед отправкой, приоритет, обновление цены и персонального порога без дублей', async (t) => {
  const { run, env, calls } = setup(t);
  const early = { ...flat(2), availableFrom: 'Februar 2027' };
  const late = { ...flat(1), availableFrom: 'Mai 2027', size: 60 };
  const queue = [late, early, { ...flat(3), rooms: 1 }];
  await run(queue, { maxDetails: 1, enrich: (l) => l });
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /example.org\/2/);
  await run(queue);
  assert.equal(calls.length, 3);
  assert.match(calls[1].text, /example.org\/1/);
  await handleUpdate(env, { message: { chat: { id: 42 }, text: '/limit 455' } });
  await run(queue);
  await handleUpdate(env, { message: { chat: { id: 42 }, text: '/limit reset' } });
  await run(queue);
  assert.equal(calls.filter((c) => c.reply_markup).length, 3);
});

test('Меню обновляется и сверяется один раз без смены webhook', async (t) => {
  const { env, calls } = setup(t);
  env.TELEGRAM_TOKEN = 'test';
  t.mock.method(SOURCES.immoscout, 'fetch', async () => []);
  globalThis.fetch.mock.mockImplementation(async (url, opts) => {
    const method = url.split('/').pop();
    calls.push({ method, ...JSON.parse(opts.body) });
    return Response.json({ ok: true, result: method === 'getMyCommands' ? calls[0].commands : true });
  });
  for (let i = 0; i < 2; i++)
    await bot.scheduled({ cron: '*/2 * * * *', scheduledTime: Date.UTC(2026, 11, 26, 12, i * 2) }, env);
  assert.deepEqual(
    calls.map((c) => c.method),
    ['setMyCommands', 'getMyCommands'],
  );
  for (const cmd of ['limit', 'possible', 'all', 'help'])
    assert.ok(calls[0].commands.some((c) => c.command === cmd));
});
