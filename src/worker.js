import bot from './index.js';

// Один объект для приватного бота. В ожидании сети Workers допускает чередование событий.
// Очередь сохраняет порядок чтения/изменения/записи и освобождается даже после ошибки.
export class SearchHub {
  constructor(ctx, env) {
    this.tail = Promise.resolve();
    this.env = {
      ...env,
      STATE: {
        async get(key, type) {
          let raw = await ctx.storage.get(key);
          if (raw === undefined && env.STATE) {
            raw = await env.STATE.get(key);
            if (raw != null) await ctx.storage.put(key, raw);
          }
          return raw == null ? null : type === 'json' ? JSON.parse(raw) : raw;
        },
        put: (key, value) => ctx.storage.put(key, value),
      },
    };
  }

  fetch(request) {
    const task = this.tail.then(async () => {
      if (new URL(request.url).pathname === '/internal/cron') {
        await bot.scheduled(await request.json(), this.env);
        return new Response('ok');
      }
      return bot.fetch(request, this.env);
    });
    this.tail = task.catch(() => {});
    return task;
  }
}

function hub(env) {
  return env.SEARCH_HUB.get(env.SEARCH_HUB.idFromName('private'));
}

export default {
  async scheduled({ cron, scheduledTime }, env) {
    const r = await hub(env).fetch('https://internal/internal/cron', {
      method: 'POST',
      body: JSON.stringify({ cron, scheduledTime }),
    });
    if (!r.ok) throw new Error('Ошибка планировщика');
  },
  fetch(request, env) {
    const url = new URL(request.url);
    const admin =
      ['/setup', '/run'].includes(url.pathname) && env.RUN_KEY && url.searchParams.get('key') === env.RUN_KEY;
    const telegram =
      url.pathname === '/telegram' &&
      request.method === 'POST' &&
      env.WEBHOOK_SECRET &&
      request.headers.get('X-Telegram-Bot-Api-Secret-Token') === env.WEBHOOK_SECRET;
    const mail =
      url.pathname === '/mail' &&
      request.method === 'POST' &&
      env.MAIL_SECRET &&
      request.headers.get('Authorization') === 'Bearer ' + env.MAIL_SECRET;
    if (admin || telegram || mail) return hub(env).fetch(request);
    return new Response('Rostock Wohnung Bot', { status: url.pathname === '/' ? 200 : 403 });
  },
};
