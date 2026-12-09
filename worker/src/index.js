// Cloudflare Worker: checks the strategy every minute during the US session and sends Telegram alerts.
//   - scheduled(): runs every minute (cron), sends BUY/SELL/CLOSE messages to subscribers
//   - fetch(): Telegram webhook (/tg) for the /start /stop /status /help commands, plus /setup
import { evaluate, dueAlerts, statusMessage, HELP, windows } from './logic.js';

const HL = 'https://api.hyperliquid.xyz/info';
const COINS = ['xyz:XYZ100', 'flx:USA100'];

function config(env) {
  return {
    tz: env.TIMEZONE || 'UTC',
    risk: +env.RISK || 50,
    pointValue: +env.POINT_VALUE || 17,
    currency: env.CURRENCY || '€',
    offset: +env.XTB_OFFSET || 0,
  };
}

async function candles(coin, start, end) {
  const r = await fetch(HL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '5m', startTime: start, endTime: end } }),
  });
  if (!r.ok) throw new Error('HL ' + r.status);
  return (await r.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }));
}

async function fetchBars(now) {
  for (const coin of COINS) {
    try {
      const parts = await Promise.all(windows(now).map(([a, b]) => candles(coin, a, b)));
      const bars = [...new Map(parts.flat().map((b) => [b.t, b])).values()].sort((a, b) => a.t - b.t);
      if (bars.length > 20) return bars;
    } catch {}
  }
  return [];
}

async function fetchHistory(env) {
  const r = await fetch(env.HISTORY_URL, { cf: { cacheTtl: 1800, cacheEverything: true } });
  if (!r.ok) throw new Error('history ' + r.status);
  return (await r.json()).sessions || {};
}

async function state(env, now = Date.now()) {
  const [bars, hist] = await Promise.all([fetchBars(now), fetchHistory(env)]);
  return evaluate({ now, bars, hist });
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
}
const send = (env, chat, text) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true });

async function subscribers(env) { return JSON.parse((await env.KV.get('subs')) || '[]'); }

async function onCron(env) {
  const subs = await subscribers(env);
  if (!subs.length) return;
  const ev = await state(env);
  const cfg = config(env);
  const alerts = dueAlerts(ev, cfg, () => false);
  for (const a of alerts) {
    if (await env.KV.get('sent:' + a.key)) continue;
    await env.KV.put('sent:' + a.key, '1', { expirationTtl: 3 * 86400 });
    await Promise.all(subs.map((c) => send(env, c, a.text)));
  }
}

async function onTelegram(req, env) {
  if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_SECRET) return new Response('no', { status: 403 });
  const u = await req.json();
  const msg = u.message;
  if (!msg?.text) return new Response('ok');
  const chat = msg.chat.id;
  const cmd = msg.text.trim().split(/[\s@]/)[0].toLowerCase();
  const subs = await subscribers(env);
  if (cmd === '/start') {
    if (!subs.includes(chat)) { subs.push(chat); await env.KV.put('subs', JSON.stringify(subs)); }
    await send(env, chat, '✅ <b>Alerts are ON.</b> I\'ll message you when it\'s time to BUY, SELL or CLOSE.\n\n' + HELP);
  } else if (cmd === '/stop') {
    await env.KV.put('subs', JSON.stringify(subs.filter((c) => c !== chat)));
    await send(env, chat, '🔕 Alerts are OFF. Send /start to turn them back on.');
  } else if (cmd === '/status') {
    try { await send(env, chat, statusMessage(config(env), await state(env))); }
    catch (e) { await send(env, chat, '⚠️ Could not load prices right now: ' + e.message); }
  } else {
    await send(env, chat, HELP);
  }
  return new Response('ok');
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(onCron(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/tg' && req.method === 'POST') return onTelegram(req, env);
    if (url.pathname === '/setup' && url.searchParams.get('k') === env.TG_SECRET) {
      const r = await tg(env, 'setWebhook', { url: `${url.origin}/tg`, secret_token: env.TG_SECRET, allowed_updates: ['message'] });
      await tg(env, 'setMyCommands', { commands: [
        { command: 'status', description: 'What is happening right now' },
        { command: 'help', description: 'How the alerts work' },
        { command: 'start', description: 'Turn alerts on' },
        { command: 'stop', description: 'Turn alerts off' },
      ] });
      const me = await tg(env, 'getMe', {});
      return Response.json({ webhook: r, bot: me.result?.username });
    }
    return new Response('US100 alert bot is running.');
  },
};
