// Simulates a whole past day minute by minute and prints every Telegram message the bot would send.
// Usage: node worker/test.mjs 2026-11-25
import { readFile } from 'node:fs/promises';
import { evaluate, dueAlerts, statusMessage, windows } from './src/logic.js';
import * as S from '../strategy.js';
const day = process.argv[2] || '2026-11-25';
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const cfg = { tz, risk: 50, pointValue: 17, currency: '€', offset: 0 };
const hist = JSON.parse(await readFile(new URL('../data/sessions.json', import.meta.url), 'utf8')).sessions;
const now0 = Date.now();
const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'xyz:XYZ100', interval: '5m', startTime: now0 - 18 * 864e5, endTime: now0 } }) });
const all = (await r.json()).map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c }));
const sent = new Set();
const start = Date.parse(day + 'T13:00:00Z'), end = Date.parse(day + 'T21:59:00Z');
console.log('timezone:', tz);
let maxMs = 0;
for (let now = start; now <= end; now += 60000) {
  const w = windows(now);
  const bars = all.filter((b) => b.t <= now && w.some(([a, z]) => b.t >= a && b.t <= z));
  const t0 = performance.now();
  const ev = evaluate({ now, bars, hist });
  maxMs = Math.max(maxMs, performance.now() - t0);
  for (const a of dueAlerts(ev, cfg, (k) => sent.has(k))) {
    sent.add(a.key);
    console.log(`\n----- ${new Date(now).toISOString().slice(11, 16)} UTC  [${a.key}]\n` + a.text.replace(/<\/?[bi]>/g, ''));
  }
  if (now === start + 60000 * 120) console.log('\n----- /status at', new Date(now).toISOString().slice(11, 16), 'UTC\n' + statusMessage(cfg, ev));
}
console.log('\nslowest evaluation:', maxMs.toFixed(1), 'ms');
